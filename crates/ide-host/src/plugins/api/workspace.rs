//! [`PluginWorkspace`] implementation over the desktop host's open projects.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ide_core::ipc_path::to_ipc;
use ide_core::{CancellationToken, TextEdit};
use ide_plugin::HostError;
use parking_lot::Mutex;

use super::{PluginWorkspace, failed};

/// [`PluginWorkspace`] over the desktop host's open projects.
pub struct HostWorkspace(pub std::sync::Weak<crate::Host>);

impl HostWorkspace {
    fn project_for(&self, client: Option<&str>, root: &Path) -> Option<Arc<crate::project::Project>> {
        let host = self.0.upgrade()?;
        client
            .and_then(|w| host.project(w).ok())
            .filter(|p| p.root == root)
            .or_else(|| host.windows_for_root(root).first().and_then(|w| host.project(w).ok()))
            // A project window group's member root: its files belong to the
            // group's project, like everywhere else in the editor.
            .or_else(|| {
                host.projects()
                    .into_iter()
                    .find(|p| crate::project::workspace_member_roots(&p.root).iter().any(|m| m.as_path() == root))
            })
    }
    fn projects(&self) -> Vec<Arc<crate::project::Project>> {
        self.0.upgrade().map(|h| h.projects()).unwrap_or_default()
    }

    /// The open project whose workspace group contains `root` (the group root
    /// itself matches `p.root == root` and needs no member lookup).
    pub(super) fn project_covering(&self, root: &Path) -> Option<Arc<crate::project::Project>> {
        self.projects_covering(root).next()
    }

    fn projects_covering<'a>(&self, root: &'a Path) -> impl Iterator<Item = Arc<crate::project::Project>> + 'a {
        self.projects().into_iter().filter(move |p| {
            p.root == root || crate::project::workspace_member_roots(&p.root).iter().any(|m| m.as_path() == root)
        })
    }

    /// The project holding an open document at `path`, and its id.
    fn open_document(&self, path: &Path) -> Option<(Arc<crate::project::Project>, ide_core::DocId)> {
        self.projects().into_iter().find_map(|p| p.documents.by_path(path).map(|doc| (p, doc)))
    }

    fn read_effective_settings<R>(
        &self,
        root: Option<&Path>,
        read: impl FnOnce(&ide_core::settings::Settings) -> R,
    ) -> Option<R> {
        let host = self.0.upgrade()?;
        let Some(root) = root else {
            return Some(host.global_settings.read_effective(read));
        };
        let projects = host.projects();
        if let Some(project) = projects.iter().find(|project| project.root == root) {
            return Some(project.settings.read_effective(read));
        }
        if let Some(project) = projects
            .iter()
            .find(|project| crate::project::workspace_member_roots(&project.root).iter().any(|member| member == root))
        {
            return Some(project.settings.read_effective(read));
        }
        Some(host.global_settings.read_effective(read))
    }
}

fn plugin_path_file_name(path: &str) -> Option<&str> {
    if path.is_empty() || path.contains('\0') {
        return None;
    }
    let name = path.rsplit(['/', '\\']).next()?;
    (!name.is_empty() && name != "." && name != "..").then_some(name)
}

fn detect_plugin_language(registry: &ide_language::LanguageRegistry, file_name: &str) -> Option<String> {
    let classifier = registry.name_classifier();
    let language = classifier.detect_name(file_name)?;
    (language != &ide_core::LanguageId::plain_text()).then(|| language.to_string())
}

impl PluginWorkspace for HostWorkspace {
    fn database_host(&self) -> Option<Arc<crate::Host>> {
        self.0.upgrade()
    }
    fn language_for_path(&self, client: Option<&str>, root: Option<&Path>, path: &str) -> Option<String> {
        let host = self.0.upgrade()?;
        let file_name = plugin_path_file_name(path)?;
        let project = match root {
            // Only the open projects in memory: unlike `project_for`, this never reads
            // workspace metadata from disk for an arbitrary path.
            Some(root) => client
                .and_then(|client| host.project(client).ok())
                .filter(|project| project.root == root)
                .or_else(|| host.windows_for_root(root).first().and_then(|window| host.project(window).ok()))
                .or_else(|| {
                    host.projects()
                        .into_iter()
                        .filter(|project| {
                            project.root == root
                                || root.starts_with(&project.root)
                                || project.attached_roots().iter().any(|member| member == root)
                        })
                        .max_by_key(|project| project.root.components().count())
                }),
            None => client.and_then(|client| host.project(client).ok()),
        };
        if let Some(project) = project {
            return detect_plugin_language(&project.languages, file_name);
        }
        let files = host.global_settings.read_effective(|settings| settings.files.clone());
        let types = ide_language::FileTypes::from_settings(&files, None);
        // Per-file overrides are path-based and never affect filename-only detection.
        if types.associations.is_empty() && types.custom.is_empty() {
            return detect_plugin_language(&host.languages, file_name);
        }
        let registry = host.languages.fork();
        registry.set_file_types(types);
        detect_plugin_language(&registry, file_name)
    }
    fn run_configuration(&self, client: &str, plugin: &str, config: &str) -> Result<ide_run::RunConfig, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let prefix = format!("{}{}:", ide_run::EXTERNAL_PREFIX, plugin);
        let id = if config.starts_with(&prefix) { config.to_owned() } else { format!("{prefix}{config}") };
        let project = host.project(client).map_err(failed)?;
        project.require_trust().map_err(failed)?;
        let plugins = host.plugin_host().ok_or(HostError::Cancelled)?;
        let mut detected = plugins.run_detection().detect(&project.root).into_iter().find(|c| c.id == id);
        if detected.is_none() && !plugins.on_plugin_thread(plugin) {
            plugins.refresh_plugin_run_configurations(plugin, &project.root);
            detected = plugins.run_detection().detect(&project.root).into_iter().find(|c| c.id == id);
        }
        let detected = detected.ok_or_else(|| HostError::NotFound("no owned run configuration with this id".into()))?;
        let mut config = ide_run::load_user_configs(&project.root)
            .map_err(failed)?
            .into_iter()
            .find(|c| c.id == id)
            .unwrap_or(detected);
        ide_sdk::apply::apply_to_run_configs(
            std::slice::from_mut(&mut config),
            &project.root,
            &project.settings.effective(),
        );
        if config.debug_adapter.is_none()
            && let Some(language) = config.extras.params.get(crate::plugins::run_detectors::DEBUG_LANGUAGE)
        {
            config.debug_adapter = project
                .languages
                .get(&ide_core::LanguageId::new(language.as_str()))
                .and_then(|l| l.debugger)
                .map(|d| d.adapter);
        }
        if config.debug_adapter.is_none()
            && !config.extras.params.contains_key(crate::plugins::run_detectors::DEBUG_ATTACH)
        {
            let cwd = config.cwd.as_ref().map(|p| p.as_ref()).unwrap_or(&project.root);
            config.debug_adapter =
                config.args.iter().map(|arg| cwd.join(arg)).filter(|path| path.is_file()).find_map(|path| {
                    let language = project.languages.detect(&path, None);
                    project.languages.get(&language)?.debugger.map(|d| d.adapter)
                });
        }
        Ok(config)
    }

    fn fork_agent_session(&self, client: &str, agent: &str, session_id: &str, cwd: &Path) -> Result<String, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = host.project(client).map_err(failed)?;
        project.require_trust().map_err(failed)?;
        crate::ai_policy::require(&project.root).map_err(failed)?;
        // Scans the recorded transcripts on disk; plugin calls already run off the UI thread.
        Ok(project.agents.fork_session(agent, session_id, cwd).map_err(failed)?.id)
    }

    fn start_agent_task(
        &self,
        client: &str,
        provider: &str,
        prompt: &str,
        fork: Option<(&str, &Path)>,
    ) -> Result<String, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = host.project(client).map_err(failed)?;
        project.require_trust().map_err(failed)?;
        crate::ai_policy::require(&project.root).map_err(failed)?;
        if let Some((session_id, cwd)) = fork {
            // The fork path validates the recording and builds the invocation itself.
            return Ok(project.agents.fork_session(provider, session_id, cwd).map_err(failed)?.id);
        }
        let request = ide_agent::NewAgentTask {
            prompt: ide_agent::AgentPrompt { text: prompt.to_owned(), ..Default::default() },
            provider: provider.to_owned(),
            isolation: ide_agent::Isolation::Local,
            // Unsent: the prompt only names the task; the user reviews it in the Agents window and sends.
            idle: true,
            ..Default::default()
        };
        Ok(host.runtime.block_on(project.agents.create(request)).map_err(failed)?.id)
    }

    fn agent_usage_limits(
        &self,
        client: Option<&str>,
        provider: &str,
    ) -> Result<Vec<ide_plugin::AgentUsageLimit>, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let convert = |limits: Vec<ide_agent::AgentLimit>| -> Vec<ide_plugin::AgentUsageLimit> {
            limits
                .into_iter()
                .map(|l| ide_plugin::AgentUsageLimit {
                    window: l.window,
                    used_percent: l.used_percent,
                    resets_ms: l.resets_ms,
                })
                .collect()
        };
        if let Some(client) = client {
            let Ok(project) = host.project(client) else {
                return Ok(Vec::new());
            };
            return Ok(convert(project.agents.usage_limits(provider)));
        }
        for project in host.projects() {
            let limits = project.agents.usage_limits(provider);
            if !limits.is_empty() {
                return Ok(convert(limits));
            }
        }
        Ok(Vec::new())
    }

    fn ai_complete(
        &self,
        service: &str,
        model: &str,
        protocol: ide_plugin::AiProtocol,
        prompt: &str,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<String, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let Some(project) = host.projects().into_iter().next() else {
            return Err(HostError::NotFound("no project is open".into()));
        };
        let (service, model) =
            project.agents.model_of_service(service, model, super::ai_protocol(protocol)).map_err(failed)?;
        host.runtime
            .block_on(super::bounded(cancel, Instant::now() + timeout, service.complete(&model, prompt)))
            .map_err(failed)
    }

    fn buffer_text_in(&self, client: Option<&str>, path: &Path) -> Option<String> {
        client
            .and_then(|w| self.0.upgrade()?.project(w).ok()?.documents.text_of(path))
            .or_else(|| self.buffer_text(path))
    }
    fn document_in(&self, client: &str, path: &Path) -> Option<(u64, String)> {
        let project = self.0.upgrade()?.project(client).ok()?;
        let doc = project.documents.by_path(path)?;
        let snapshot = project.documents.snapshot(doc).ok()?;
        Some((u64::from(snapshot.version), snapshot.text))
    }
    fn open_editors(&self, client: &str) -> Result<Vec<ide_plugin::OpenEditor>, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = host.project(client).map_err(failed)?;
        let active = host.mcp_reports.focused(client).map(|e| e.path.into_path_buf());
        Ok(host
            .mcp_reports
            .editors(&[client.into()])
            .into_iter()
            .map(|path| {
                let language = project
                    .languages
                    .detect(&path, project.documents.text_of(&path).as_deref().and_then(|t| t.lines().next()));
                ide_plugin::OpenEditor {
                    active: active.as_ref() == Some(&path),
                    dirty: project
                        .documents
                        .by_path(&path)
                        .is_some_and(|doc| project.documents.is_dirty(doc).unwrap_or(false)),
                    language: language.to_string(),
                    path: to_ipc(&path),
                }
            })
            .collect())
    }
    fn search_text(
        &self,
        client: Option<&str>,
        root: &Path,
        query: ide_plugin::TextQuery,
        limit: u32,
        cancel: &CancellationToken,
    ) -> Result<ide_plugin::TextSearch, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = self.project_for(client, root).ok_or_else(|| HostError::NotFound("project closed".into()))?;
        // Matches must land in the project root or, for a project window group,
        // in any of its members.
        let mut roots = vec![root.to_path_buf()];
        roots.extend(crate::project::workspace_member_roots(root));
        if limit == 0 {
            return Ok(ide_plugin::TextSearch::default());
        }
        let mut query = ide_search::SearchQuery {
            pattern: query.pattern,
            is_regex: query.regex,
            case_sensitive: query.case_sensitive,
            whole_word: query.whole_word,
            include: query.include,
            exclude: query.exclude,
            scope: ide_search::SearchScope::Project,
            max_matches: limit.min(10_000).saturating_add(1),
            context: Default::default(),
            include_excluded: false,
            skip_large_files: false,
        };
        query.exclude.extend(project.search_excludes());
        let files = Mutex::new(Vec::new());
        let summary = crate::ops::search::search_project(&project, &host.syntax(), &query, cancel, &|file| {
            files.lock().push(file)
        })
        .map_err(failed)?;
        if summary.cancelled || cancel.is_cancelled() {
            return Err(HostError::Cancelled);
        }
        let mut out = ide_plugin::TextSearch { matches: Vec::new(), limit_hit: summary.limit_hit };
        let mut bytes = 0usize;
        for file in files.into_inner() {
            if cancel.is_cancelled() {
                return Err(HostError::Cancelled);
            }
            // Restrict project.read to the project root and its workspace
            // members, including symlink targets.
            let Ok(path) = ide_plugin::resolve_in_roots(&roots, &to_ipc(&file.path.0)) else {
                continue;
            };
            let text = project.documents.text_of(&path).or_else(|| {
                let loaded = project.documents.load_file_bounded(&path, ide_plugin::MAX_READ_BYTES as usize).ok()?;
                (!loaded.binary && !loaded.too_large)
                    .then(|| ide_text::normalize_line_endings(&loaded.text).into_owned())
            });
            let Some(text) = text else {
                out.limit_hit = true;
                continue;
            };
            let doc = ide_text::Document::new(&text);
            for (start, end) in ide_search::match_ranges(&text, &query).map_err(failed)? {
                if out.matches.len() >= limit as usize {
                    out.limit_hit = true;
                    return Ok(out);
                }
                let range = ide_core::Range::new(doc.byte_to_pos(start), doc.byte_to_pos(end));
                let line = text[..start].rfind('\n').map_or(0, |i| i + 1);
                let end_line = text[start..].find('\n').map_or(text.len(), |i| start + i);
                let preview = text[line..end_line].trim_end_matches('\r');
                let mut cut = preview.len().min(4096);
                while !preview.is_char_boundary(cut) {
                    cut -= 1;
                }
                let preview = &preview[..cut];
                bytes += preview.len() + path.as_os_str().len() + 64;
                if bytes > 4 << 20 {
                    out.limit_hit = true;
                    return Ok(out);
                }
                out.matches.push(ide_plugin::TextMatch {
                    location: ide_plugin::Location { path: path.clone(), range },
                    line: preview.into(),
                });
            }
        }
        Ok(out)
    }
    fn problems(&self, client: &str, path: Option<&Path>) -> Result<Vec<ide_plugin::FileProblems>, HostError> {
        // The host records every `Diagnostics` event it emits (language servers,
        // builds, spelling, plugin providers), so this sees a file's problems
        // whatever window opened it — not just the ones its UI reported.
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        host.project(client).map_err(failed)?;
        let problems = match path {
            Some(path) => host.diagnostics.problems_for(path),
            None => host.diagnostics.problems(),
        };
        Ok(problems
            .into_iter()
            .map(|(file, source, diagnostics)| ide_plugin::FileProblems { path: to_ipc(&file), source, diagnostics })
            .collect())
    }

    fn projects(&self) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> = HostWorkspace::projects(self)
            .iter()
            .flat_map(|p| std::iter::once(p.root.clone()).chain(crate::project::workspace_member_roots(&p.root)))
            .collect();
        roots.sort();
        roots.dedup();
        roots
    }

    fn member_roots(&self, root: &Path) -> Vec<PathBuf> {
        crate::project::workspace_member_roots(root)
    }

    fn buffer_text(&self, path: &Path) -> Option<String> {
        HostWorkspace::projects(self).iter().find_map(|p| p.documents.text_of(path))
    }

    fn buffer_dirty(&self, path: &Path) -> bool {
        let Some((project, doc)) = self.open_document(path) else { return false };
        project.documents.is_dirty(doc).unwrap_or(false)
    }

    fn indexed_files(&self, root: &Path, matches: &dyn Fn(&Path) -> bool, limit: usize) -> Option<Vec<PathBuf>> {
        // The index covering `root`: the project rooted there, or the workspace
        // group project whose member it is (a member's files are in the group's).
        HostWorkspace::project_covering(self, root)?.index.files_matching(root, matches, limit)
    }

    fn indexed_files_until(
        &self,
        root: &Path,
        name_matches: &dyn Fn(&str) -> bool,
        matches: &dyn Fn(&Path) -> bool,
        limit: usize,
        stopped: &dyn Fn() -> bool,
    ) -> ide_index::FilesMatch {
        let Some(project) = HostWorkspace::project_covering(self, root) else {
            return ide_index::FilesMatch::Empty;
        };
        project.index.files_matching_until(root, name_matches, matches, limit, &stopped)
    }

    fn symbols(
        &self,
        root: &Path,
        query: &str,
        limit: usize,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<Vec<ide_plugin::SymbolInfo>, HostError> {
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        let stopped = || cancel.is_cancelled() || Instant::now() >= deadline;
        let interrupted = || {
            if cancel.is_cancelled() {
                HostError::Cancelled
            } else {
                HostError::Failed("symbol search timed out".into())
            }
        };
        // The symbols of the requested root and, for a project window group, of
        // its members (a member's symbols are in the group's index).
        let members = crate::project::workspace_member_roots(root);
        let in_scope = |path: &Path| path.starts_with(root) || members.iter().any(|m| path.starts_with(m));
        let symbols = project
            .index
            .find_symbols_until(query, ide_index::SymbolFilter::All, limit.min(1000), &in_scope, &stopped)
            .ok_or_else(interrupted)?;
        let mut out = Vec::new();
        for s in symbols {
            if stopped() {
                return Err(interrupted());
            }
            out.push(ide_plugin::SymbolInfo {
                name: s.name,
                kind: serde_json::to_value(s.kind)
                    .ok()
                    .and_then(|k| k.as_str().map(str::to_owned))
                    .unwrap_or_else(|| "unknown".into()),
                container: s.container,
                location: ide_plugin::Location { path: s.path.0, range: s.range },
            });
        }
        if stopped() {
            return Err(interrupted());
        }
        Ok(out)
    }

    fn document(&self, path: &Path) -> Option<(u64, String)> {
        let (project, doc) = self.open_document(path)?;
        let snap = project.documents.snapshot(doc).ok()?;
        Some((u64::from(snap.version), snap.text))
    }

    fn apply_edits(&self, path: &Path, version: u64, edits: &[TextEdit], background: bool) -> Result<u64, HostError> {
        let (project, doc) =
            self.open_document(path).ok_or_else(|| HostError::NotFound(format!("{} is not open", path.display())))?;
        let version = u32::try_from(version).map_err(|_| HostError::Stale)?;
        let applied = if background {
            project.documents.apply_background_edits_at(doc, version, edits)
        } else {
            project.documents.apply_edits_at(doc, version, edits)
        };
        match applied {
            Ok(Some(v)) => Ok(u64::from(v)),
            Ok(None) => Err(HostError::Stale),
            Err(e) if e.kind == ide_core::error::ErrorKind::InvalidInput => Err(HostError::Invalid(e.message)),
            Err(e) => Err(HostError::Failed(e.message)),
        }
    }

    fn lsp_request(
        &self,
        root: &Path,
        server: &str,
        method: &str,
        params: Option<serde_json::Value>,
        notify: bool,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<serde_json::Value, HostError> {
        use ide_core::error::ErrorKind;
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        let result = if notify {
            project.lsp.server_notify(root, server, method, params).map(|()| serde_json::Value::Null)
        } else {
            host.runtime.block_on(project.lsp.server_request(root, server, method, params, cancel, timeout))
        };
        result.map_err(|e| match e.kind {
            // A server that stopped while the request was on its way is as absent as one never started.
            ErrorKind::NotFound | ErrorKind::Unavailable => HostError::NotFound(e.message),
            ErrorKind::InvalidInput => HostError::Invalid(e.message),
            ErrorKind::Cancelled => HostError::Cancelled,
            _ => HostError::Failed(e.message),
        })
    }

    fn build_graph(&self, root: &Path) -> Result<crate::plugins::BuildGraph, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        crate::ops::build::analyzed_dependencies(&project, &host.config_dir, root).map_err(failed)
    }

    fn maven_models(&self, root: &Path) -> Result<Vec<(PathBuf, ide_build::MavenModel, Option<PathBuf>)>, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        crate::ops::build::maven_models(&project, &host.config_dir, root).map_err(failed)
    }

    fn sdks(&self, root: &Path, kind: Option<&str>) -> Result<Vec<ide_plugin::SdkInfo>, HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        let settings = project.settings.effective();
        crate::plugins::build_graph::discover_sdks(&host, &project.root, &settings, kind)
    }

    fn set_project_structure(
        &self,
        plugin: &str,
        root: &Path,
        structure: ide_core::settings::ProjectStructureSettings,
    ) -> Result<(), HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = self
            .projects()
            .into_iter()
            .find(|p| p.root == root && !p.light)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        if project.settings.set_contribution(plugin, structure) {
            crate::ops::project::apply_contributed_structure(&host, &project);
        }
        Ok(())
    }

    fn set_script_libraries(
        &self,
        plugin: &str,
        root: &Path,
        libraries: ide_lsp::ScriptLibraries,
    ) -> Result<(), HostError> {
        let project = self
            .projects()
            .into_iter()
            .find(|p| p.root == root && !p.light)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        project.lsp.set_script_libraries(plugin, libraries);
        Ok(())
    }

    fn retain_script_libraries(&self, plugin: &str, keep: &dyn Fn(&Path) -> bool) {
        for project in self.projects() {
            if !keep(&project.root) {
                project.lsp.set_script_libraries(plugin, Default::default());
            }
        }
    }

    fn clear_project_structure(&self, plugin: &str) {
        let Some(host) = self.0.upgrade() else { return };
        for project in self.projects() {
            if project.settings.set_contribution(plugin, Default::default()) {
                crate::ops::project::apply_contributed_structure(&host, &project);
            }
        }
    }

    fn artifacts(&self, root: &Path) -> Result<Vec<ide_plugin::ArtifactInfo>, HostError> {
        let project = HostWorkspace::project_covering(self, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        let settings = project.settings.effective();
        let model = crate::ops::build::load(&crate::ops::build::workspace::window_scope(&project));
        Ok(crate::plugins::build_graph::discover_artifacts(&project.root, &model, &settings))
    }

    fn trusted(&self, root: &Path) -> bool {
        // A workspace member is as trusted as the group's project it was opened with.
        // A root can also be open in a LightEdit window. A root-only callback
        // cannot borrow the trust of a different window on the same directory.
        let mut projects = self.projects_covering(root).peekable();
        projects.peek().is_some()
            && projects.all(|p| {
                !p.light
                    && p.is_trusted()
                    && (p.root == root || p.member_trust.read().get(root).copied().unwrap_or(false))
            })
    }

    fn open_project_roots(&self) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> =
            self.projects().into_iter().filter(|p| !p.light && p.is_trusted()).map(|p| p.root.clone()).collect();
        roots.sort();
        roots.dedup();
        roots.into_iter().filter(|r| self.trusted(r)).collect()
    }

    fn invalidate_run_configs(&self, root: &Path) {
        for project in self.projects_covering(root) {
            project.run_configs_flight.invalidate();
        }
    }

    fn repositories(&self, root: &Path) -> Result<ide_vcs::Repos, HostError> {
        Ok(self
            .project_covering(root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?
            .repos())
    }

    fn git_comparison_project(&self, window: &str) -> Result<(PathBuf, ide_vcs::Repos, CancellationToken), HostError> {
        let host = self.0.upgrade().ok_or(HostError::Cancelled)?;
        let project = host.project(window).map_err(|error| HostError::NotFound(error.message))?;
        if !project.is_trusted() {
            return Err(HostError::Denied("the project is not trusted".into()));
        }
        if !project.git_enabled() {
            return Err(HostError::NotFound("Git integration is disabled".into()));
        }
        Ok((project.root.clone(), project.repos(), project.closed.clone()))
    }

    fn git_executable(&self, root: &Path) -> Option<PathBuf> {
        HostWorkspace::project_covering(self, root)?.git_executable()
    }

    fn git_enabled(&self, root: &Path) -> bool {
        match HostWorkspace::project_covering(self, root) {
            Some(project) => project.git_enabled(),
            None => self.0.upgrade().is_none_or(|host| host.global_settings.read_effective(|s| s.vcs.git.enabled)),
        }
    }

    fn vcs_backend_at(&self, client: Option<&str>, root: &Path) -> Option<Arc<dyn ide_vcs::Backend>> {
        let host = self.0.upgrade()?;
        let project = host.project(client?).ok()?;
        if !project.is_trusted() {
            return None;
        }
        let root = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        // Only the invoking window's project: another project's exclusive working copy is not
        // this window's to commit, and a nested backend does not guess a parent selection.
        project.backend_at(Some(&root))
    }

    fn vcs_mark_resolved(&self, client: Option<&str>, root: &Path, path: &Path) -> Result<PathBuf, HostError> {
        let project = self
            .project_for(client, root)
            .ok_or_else(|| HostError::NotFound("the project is no longer open".into()))?;
        if !project.is_trusted() {
            return Err(HostError::Denied("the project is not trusted".into()));
        }
        // `path` is a real path; the repositories know the file under the project root.
        let path = ide_core::canonicalize(&project.root)
            .ok()
            .and_then(|real| Some(project.root.join(path.strip_prefix(real).ok()?)))
            .unwrap_or_else(|| path.to_path_buf());
        crate::ops::vcs::commands::mark_conflict_resolved(&project, &path).map_err(|e| match e.kind {
            ide_core::error::ErrorKind::InvalidInput => HostError::Invalid(e.message),
            ide_core::error::ErrorKind::Unavailable => HostError::NotFound(e.message),
            _ => failed(e.message),
        })?;
        Ok(path)
    }

    fn project_of(&self, window: &str) -> Option<PathBuf> {
        self.0.upgrade()?.project(window).ok().map(|p| p.root.clone())
    }

    fn project_windows(&self, root: &Path) -> Vec<String> {
        let Some(host) = self.0.upgrade() else { return Vec::new() };
        let mut windows = host.windows_for_root(root);
        host.mcp_reports.most_recently_focused_first(&mut windows);
        windows
    }

    fn publish_diagnostics(
        &self,
        source: &str,
        path: &Path,
        items: Vec<ide_core::Diagnostic>,
    ) -> Result<(), HostError> {
        // Any open project may publish problems for any file: annotations follow the
        // file, not the window (an editor can show a file outside every project root).
        let projects = HostWorkspace::projects(self);
        let project = projects
            .iter()
            .filter(|p| path.starts_with(&p.root))
            .max_by_key(|p| p.root.as_os_str().len())
            // A project window group's member files report through the group's project.
            .or_else(|| {
                projects
                    .iter()
                    .find(|p| crate::project::workspace_member_roots(&p.root).iter().any(|m| path.starts_with(m)))
            })
            .or_else(|| projects.first())
            .ok_or_else(|| HostError::NotFound("no project is open".into()))?;
        project.sink.emit(ide_core::IdeEvent::Diagnostics {
            path: path.to_path_buf().into(),
            source: format!("plugin:{source}"),
            items,
        });
        Ok(())
    }

    fn vcs_encoding(&self, path: &Path) -> ide_vcs::TextEncoding {
        HostWorkspace::projects(self)
            .into_iter()
            .filter(|p| path.starts_with(&p.root))
            .max_by_key(|p| p.root.as_os_str().len())
            .or_else(|| {
                HostWorkspace::projects(self)
                    .into_iter()
                    .find(|p| crate::project::workspace_member_roots(&p.root).iter().any(|m| path.starts_with(m)))
            })
            .and_then(|p| p.vcs_encoding(path, None).ok())
            .unwrap_or_else(|| encoding_rs::UTF_8.into())
    }

    fn plugin_settings(&self, plugin: &str, root: Option<&Path>) -> serde_json::Map<String, serde_json::Value> {
        self.read_effective_settings(root, |settings| settings.plugins.get(plugin).cloned().unwrap_or_default())
            .unwrap_or_default()
    }

    fn plugin_setting(&self, plugin: &str, root: Option<&Path>, key: &str) -> Option<serde_json::Value> {
        self.read_effective_settings(root, |settings| {
            settings.plugins.get(plugin).and_then(|entries| entries.get(key)).cloned()
        })
        .flatten()
    }
}
