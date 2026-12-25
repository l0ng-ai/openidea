//! Give tsserver a project for unopened sources, without creating a config file.
use crate::LspManager;
use crate::server::{Running, Server};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

pub type ExcludesFn = dyn Fn() -> Vec<String> + Send + Sync;
const COMMAND: &str = "typescript.tsserverRequest";
const LIMIT: usize = 10_000;
const SCAN_LIMIT: usize = 100_000;
/// tsserver turns its language service off past 20 MiB of JavaScript in a project.
const SCRIPT_BYTES_LIMIT: u64 = 16 << 20;
/// What contributed JavaScript may add to [`SCRIPT_BYTES_LIMIT`] while staying under tsserver's limit.
pub const LIBRARY_SCRIPT_BYTES_LIMIT: u64 = 4 << 20;
const REFRESH_DELAY: Duration = Duration::from_millis(300);
/// Bounds the loading phase reported after registering a project.
const LOADING_LIMIT: Duration = Duration::from_secs(60);
const TIMEOUT: Duration = Duration::from_secs(15);

/// Files outside the sources that trees without `tsconfig.json` / `jsconfig.json` know, and how
/// they are checked: one contributor's part ([`LspManager::set_script_libraries`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScriptLibraries {
    /// Absolute `.d.ts` / `.js` files.
    pub files: Vec<PathBuf>,
    /// TypeScript's own libraries as file names ([`script_lib_file`]) instead of the target's,
    /// which include the DOM.
    pub lib: Vec<String>,
    /// Files without `import` / `export` share one global scope.
    pub shared_globals: bool,
}

/// What was last registered with an instance.
#[derive(Default)]
pub(crate) struct State {
    generation: u64,
    files: Vec<PathBuf>,
    libraries: Vec<PathBuf>,
    options: Value,
}

/// The file of a `compilerOptions.lib` name (`ES2020`, `dom.iterable`): tsserver resolves names
/// only in configuration files. `None` for a name TypeScript never had.
pub fn script_lib_file(name: &str) -> Option<String> {
    let name = name.to_ascii_lowercase();
    let (base, part) = name.split_once('.').map_or((name.as_str(), None), |(base, part)| (base, Some(part)));
    let base = match base {
        "es6" => "es2015",
        "es7" => "es2016",
        base => base,
    };
    let known = matches!(base, "es5" | "esnext" | "dom" | "webworker" | "scripthost" | "decorators")
        || base.strip_prefix("es20").is_some_and(|y| y.len() == 2 && y.bytes().all(|b| b.is_ascii_digit()));
    let part_ok = part.is_none_or(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase()));
    (known && part_ok).then(|| match part {
        Some(part) => format!("lib.{base}.{part}.d.ts"),
        None => format!("lib.{base}.d.ts"),
    })
}

/// Existing files of `libraries`, sorted; JavaScript only up to [`LIBRARY_SCRIPT_BYTES_LIMIT`].
fn library_files(libraries: &ScriptLibraries) -> Vec<PathBuf> {
    let mut script_bytes = 0;
    let files: BTreeSet<&PathBuf> = libraries.files.iter().collect();
    files
        .into_iter()
        .filter(|path| {
            let Some(meta) = std::fs::metadata(path).ok().filter(|m| m.is_file()) else { return false };
            if !path.extension().and_then(|s| s.to_str()).is_some_and(is_script) {
                return true;
            }
            if script_bytes + meta.len() > LIBRARY_SCRIPT_BYTES_LIMIT {
                tracing::warn!("{}: left out, script libraries exceed their size limit", path.display());
                return false;
            }
            script_bytes += meta.len();
            true
        })
        .cloned()
        .collect()
}

/// What an inferred project assumes, so sharing a project changes no diagnostics, with what
/// `libraries` asks for.
fn compiler_options(paths: &BTreeMap<String, Vec<String>>, libraries: &ScriptLibraries) -> Value {
    let mut options = json!({ "allowJs": true, "target": "ES2022", "module": "ESNext",
        "moduleResolution": "Node", "allowNonTsExtensions": true, "jsx": "preserve",
        "allowSyntheticDefaultImports": true, "strictNullChecks": true,
        "strictFunctionTypes": true,
        "moduleDetection": if libraries.shared_globals { "legacy" } else { "force" } });
    // Absolute targets need no `baseUrl` (deprecated in TypeScript 6).
    if !paths.is_empty() {
        options["paths"] = json!(paths);
    }
    if !libraries.lib.is_empty() {
        options["lib"] = json!(libraries.lib);
    }
    options
}

fn supported(server: &Server, run: &Running) -> bool {
    server.config.tsserver_project
        && run
            .caps
            .read()
            .raw
            .pointer("/executeCommandProvider/commands")
            .and_then(Value::as_array)
            .is_some_and(|commands| commands.iter().any(|c| c.as_str() == Some(COMMAND)))
}

fn configured(dir: &Path) -> bool {
    ["tsconfig.json", "jsconfig.json"].iter().any(|name| dir.join(name).is_file())
}

fn is_script(ext: &str) -> bool {
    matches!(ext, "js" | "jsx" | "mjs" | "cjs")
}

fn is_source(ext: &str) -> bool {
    is_script(ext) || matches!(ext, "ts" | "tsx" | "mts" | "cts")
}

/// All-or-nothing at the caps: a partial project could displace an inferred
/// project while omitting some of its files. Configured trees stay with tsserver.
fn source_files(
    root: &Path,
    exclude_root: &Path,
    excludes: Vec<String>,
    extra: &[String],
    limit: usize,
) -> Vec<PathBuf> {
    if root.ancestors().any(configured) {
        return Vec::new();
    }
    let mut ignores = ignore::gitignore::GitignoreBuilder::new(exclude_root);
    for pattern in excludes {
        if ignores.add_line(None, &pattern).is_err() {
            return Vec::new();
        }
    }
    let Ok(ignores) = ignores.build() else { return Vec::new() };
    let mut walk = ignore::WalkBuilder::new(root);
    walk.require_git(ide_core::ignored::inside_git_repo(root)).follow_links(false).filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy();
        !matches!(name.as_ref(), "node_modules" | "dist" | "build" | "out" | "coverage" | "target" | ".git")
            && !ignores.matched_path_or_any_parents(path, entry.file_type().is_some_and(|t| t.is_dir())).is_ignore()
    });
    let mut files = Vec::new();
    let mut script_bytes = 0;
    for (visited, entry) in walk.build().enumerate() {
        // Do not claim a tree is config-less if we could not inspect it fully.
        let Ok(entry) = entry else { return Vec::new() };
        if visited >= SCAN_LIMIT {
            return Vec::new();
        }
        if entry.file_type().is_some_and(|t| t.is_dir()) && configured(entry.path()) {
            return Vec::new();
        }
        let ext = entry.path().extension().and_then(|s| s.to_str()).unwrap_or_default();
        let plugin = extra.iter().any(|e| e == ext);
        if entry.file_type().is_some_and(|t| t.is_file()) && (is_source(ext) || plugin) {
            if is_script(ext) || plugin {
                script_bytes += entry.metadata().map_or(0, |m| m.len());
                if script_bytes > SCRIPT_BYTES_LIMIT {
                    tracing::debug!("external TypeScript project exceeds its script size; retaining inferred projects");
                    return Vec::new();
                }
            }
            files.push(entry.into_path());
            if files.len() > limit {
                tracing::debug!("external TypeScript project exceeds {limit} files; retaining inferred projects");
                return Vec::new();
            }
        }
    }
    files.sort();
    files
}

fn project_name(server: &Server) -> PathBuf {
    server.root.join(".openidea-external-project")
}

async fn request(run: &Running, command: &str, args: Value) -> bool {
    send(run, command, args, false, TIMEOUT).await
}

/// `is_async`: a command tsserver answers with events, such as `geterr` (vtsls returns once
/// they all arrived).
async fn send(run: &Running, command: &str, args: Value, is_async: bool, timeout: Duration) -> bool {
    let request = run.peer.request::<_, Value>(
        "workspace/executeCommand",
        json!({
            "command": COMMAND,
            "arguments": [command, args, { "isAsync": is_async, "expectsResult": true }]
        }),
        None,
    );
    match tokio::time::timeout(timeout, request).await {
        Ok(Ok(result)) if is_async || result.get("success").and_then(Value::as_bool) == Some(true) => true,
        result => {
            tracing::debug!("tsserver {command}: {result:?}");
            false
        }
    }
}

impl LspManager {
    pub fn set_project_excludes_hook(&self, hook: Box<ExcludesFn>) {
        *self.excludes_hook.write() = Some(Arc::from(hook));
    }

    /// Replaces what `source` contributes to the trees of this project without `tsconfig.json` /
    /// `jsconfig.json`, and applies it to the running servers; the default value removes it.
    pub fn set_script_libraries(&self, source: &str, libraries: ScriptLibraries) {
        {
            let mut all = self.script_libraries.lock();
            if all.get(source).map_or(libraries == ScriptLibraries::default(), |old| *old == libraries) {
                return;
            }
            if libraries == ScriptLibraries::default() {
                all.remove(source);
            } else {
                all.insert(source.to_owned(), libraries);
            }
        }
        for server in self.external_project_servers() {
            self.queue_external_refresh(server);
        }
    }

    /// The contributions of every source as one.
    pub fn script_libraries(&self) -> ScriptLibraries {
        let all = self.script_libraries.lock();
        let lib: BTreeSet<&String> = all.values().flat_map(|l| &l.lib).collect();
        ScriptLibraries {
            files: all.values().flat_map(|l| &l.files).cloned().collect(),
            lib: lib.into_iter().cloned().collect(),
            shared_globals: all.values().any(|l| l.shared_globals),
        }
    }

    fn external_project_servers(&self) -> Vec<Arc<Server>> {
        self.servers.lock().iter().filter(|s| s.config.tsserver_project).cloned().collect()
    }

    pub(crate) async fn refresh_external_project(&self, server: &Arc<Server>, run: &Running) {
        if !supported(server, run) {
            return;
        }
        let mut state = server.external_project.lock().await;
        if state.generation != run.generation {
            *state = State { generation: run.generation, ..State::default() };
            server.external_diagnostics.store(false, Ordering::Release);
        }
        let extras = server.effective_config().tsserver_project_extras;
        let root = server.root.clone();
        let exclude_root = self.project_root_for(&root);
        let hook = self.excludes_hook.read().clone();
        let extensions = extras.extensions.clone();
        let contributed = self.script_libraries();
        let options = compiler_options(&extras.paths, &contributed);
        let (files, libraries) = tokio::task::spawn_blocking(move || {
            let files = source_files(&root, &exclude_root, hook.map(|h| h()).unwrap_or_default(), &extensions, LIMIT);
            // Libraries alone make no project.
            let libraries = if files.is_empty() { Vec::new() } else { library_files(&contributed) };
            (files, libraries)
        })
        .await
        .unwrap_or_default();
        let libraries_changed = state.libraries != libraries || state.options != options;
        if state.files == files && (files.is_empty() || !libraries_changed) {
            return;
        }
        if files.is_empty() {
            if request(run, "closeExternalProject", json!({ "projectFileName": project_name(server) })).await {
                *state = State { generation: run.generation, ..State::default() };
                // Keep suppressing delayed diagnostics for unopened files from this instance.
            }
            return;
        }
        server.external_diagnostics.store(true, Ordering::Release);
        let roots: BTreeSet<&PathBuf> = files.iter().chain(&libraries).collect();
        let roots: Vec<_> = roots.into_iter().map(|p| json!({ "fileName": p })).collect();
        if request(
            run,
            "openExternalProject",
            json!({ "projectFileName": project_name(server), "rootFiles": roots, "options": options }),
        )
        .await
        {
            tracing::debug!(
                "{}: registered {} external project files at {}",
                server.name,
                files.len(),
                server.root.display()
            );
            if state.files.is_empty() {
                self.await_external_project(server, run.generation, files[0].clone());
            } else if libraries_changed {
                self.recheck_external_project(server, run);
            }
            *state = State { generation: run.generation, files, libraries, options };
        }
    }

    /// Re-registers config-less projects after sources or configurations changed on disk.
    pub fn project_files_changed<'a>(&self, paths: impl IntoIterator<Item = &'a PathBuf>) {
        let paths: Vec<&PathBuf> = paths.into_iter().collect();
        for server in self.external_project_servers() {
            let extensions = server.effective_config().tsserver_project_extras.extensions;
            let relevant = paths.iter().any(|p| {
                p.extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|ext| is_source(ext) || extensions.iter().any(|e| e == ext))
                    || p.file_name().is_some_and(|n| n == "tsconfig.json" || n == "jsconfig.json")
            });
            if relevant {
                self.queue_external_refresh(server);
            }
        }
    }

    fn queue_external_refresh(&self, server: Arc<Server>) {
        if server.external_refresh_queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let me = self.me.clone();
        self.runtime.spawn(async move {
            tokio::time::sleep(REFRESH_DELAY).await;
            // One that starts may have read the libraries and sources before this change.
            let run = server.wait_ready(LOADING_LIMIT).await;
            server.external_refresh_queued.store(false, Ordering::Release);
            if let (Some(me), Some(run)) = (me.upgrade(), run) {
                me.refresh_external_project(&server, &run).await;
            }
        });
    }

    /// Asks for the diagnostics of the open files again: tsserver reports none on its own when a
    /// registration changes what files see.
    fn recheck_external_project(&self, server: &Arc<Server>, run: &Running) {
        let files: Vec<PathBuf> = self
            .docs
            .lock()
            .values()
            .filter(|d| d.servers.iter().any(|a| a.server.id == server.id))
            .map(|d| d.path.clone())
            .collect();
        if files.is_empty() {
            return;
        }
        let run = run.clone();
        self.runtime.spawn(async move {
            send(&run, "geterr", json!({ "files": files, "delay": 0 }), true, LOADING_LIMIT).await;
        });
    }

    /// vtsls answers requests from its single-file syntax server until the semantic server
    /// reports a project loaded or diagnostics; a project registered this way reports no
    /// loading, so the first usage counts would all be zero. Until the diagnostics of an open
    /// file arrive, the server is loading: empty answers are incomplete and asked again.
    fn await_external_project(&self, server: &Arc<Server>, generation: u64, fallback: PathBuf) {
        server.external_loading.store(generation, Ordering::Release);
        server.set_loading(&self.sink, true);
        let (me, server) = (self.me.clone(), server.clone());
        self.runtime.spawn(async move {
            // Documents are (re)opened once the instance is ready. An unopened file has no
            // project in tsserver until one of its files is opened: no diagnostics come.
            if let Some(run) = server.wait_ready(LOADING_LIMIT).await.filter(|r| r.generation == generation)
                && let Some(file) = me.upgrade().map(|me| {
                    me.docs
                        .lock()
                        .values()
                        .find(|d| d.servers.iter().any(|a| a.server.id == server.id))
                        .map_or(fallback, |d| d.path.clone())
                })
            {
                send(&run, "geterr", json!({ "files": [file], "delay": 0 }), true, LOADING_LIMIT).await;
            }
            if server.external_loading.compare_exchange(generation, 0, Ordering::AcqRel, Ordering::Acquire).is_ok()
                && let Some(me) = me.upgrade()
            {
                server.set_loading(&me.sink, false);
            }
        });
    }

    pub(crate) async fn close_external_project(&self, server: &Server, run: &Running) {
        let mut state = server.external_project.lock().await;
        if state.generation == run.generation && !state.files.is_empty() {
            request(run, "closeExternalProject", json!({ "projectFileName": project_name(server) })).await;
            *state = State { generation: run.generation, ..State::default() };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str) {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    #[test]
    fn selects_sources_honouring_ignores_exclusions_and_roots() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for path in [
            "a.ts",
            "src/b.js",
            "src/c.tsx",
            "readme.md",
            "node_modules/n.ts",
            "dist/d.js",
            "excluded/e.ts",
            "ignored/i.ts",
            "other/f.py",
        ] {
            write(root, path);
        }
        std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
        assert_eq!(
            source_files(root, root, vec!["excluded".into()], &[], LIMIT),
            vec![root.join("a.ts"), root.join("src/b.js"), root.join("src/c.tsx")]
        );
        assert!(source_files(root, root, vec![], &[], 1).is_empty());
        std::fs::File::create(root.join("large.js")).unwrap().set_len(SCRIPT_BYTES_LIMIT + 1).unwrap();
        assert!(source_files(root, root, vec![], &[], LIMIT).is_empty());
        std::fs::remove_file(root.join("large.js")).unwrap();
        std::fs::File::create(root.join("large.ts")).unwrap().set_len(SCRIPT_BYTES_LIMIT + 1).unwrap();
        assert_eq!(source_files(root, root, vec!["excluded".into()], &[], LIMIT).len(), 4);
        std::fs::remove_file(root.join("large.ts")).unwrap();
        assert_eq!(source_files(&root.join("src"), root, vec![], &[], LIMIT).len(), 2);
    }

    #[test]
    fn plugin_extensions_join_the_sources() {
        let dir = tempfile::tempdir().unwrap();
        for path in ["src/main.js", "src/App.vue", "src/page.svelte"] {
            write(dir.path(), path);
        }
        assert_eq!(source_files(dir.path(), dir.path(), vec![], &[], LIMIT), vec![dir.path().join("src/main.js")]);
        assert_eq!(
            source_files(dir.path(), dir.path(), vec![], &["vue".into()], LIMIT),
            vec![dir.path().join("src/App.vue"), dir.path().join("src/main.js")]
        );
        std::fs::File::create(dir.path().join("src/Big.vue")).unwrap().set_len(SCRIPT_BYTES_LIMIT + 1).unwrap();
        assert!(source_files(dir.path(), dir.path(), vec![], &["vue".into()], LIMIT).is_empty());
    }

    #[test]
    fn lib_names_become_file_names() {
        for (name, file) in [
            ("ES2020", "lib.es2020.d.ts"),
            ("es6", "lib.es2015.d.ts"),
            ("DOM.Iterable", "lib.dom.iterable.d.ts"),
            ("esnext", "lib.esnext.d.ts"),
        ] {
            assert_eq!(script_lib_file(name).as_deref(), Some(file));
        }
        for name in ["", "es", "ES20", "node", "../dom", "dom.", "dom./x", "es2020.d.ts"] {
            assert_eq!(script_lib_file(name), None, "{name}");
        }
    }

    #[test]
    fn missing_and_oversized_libraries_are_left_out() {
        let dir = tempfile::tempdir().unwrap();
        for path in ["b.d.ts", "a.js"] {
            write(dir.path(), path);
        }
        let path = |name: &str| dir.path().join(name);
        std::fs::File::create(path("large.js")).unwrap().set_len(LIBRARY_SCRIPT_BYTES_LIMIT + 1).unwrap();
        std::fs::File::create(path("large.d.ts")).unwrap().set_len(LIBRARY_SCRIPT_BYTES_LIMIT + 1).unwrap();
        let files = ["b.d.ts", "a.js", "b.d.ts", "gone.d.ts", "large.js", "large.d.ts"].map(path).to_vec();
        let libraries = ScriptLibraries { files, ..Default::default() };
        assert_eq!(library_files(&libraries), ["a.js", "b.d.ts", "large.d.ts"].map(path));
    }

    #[test]
    fn options_change_only_with_a_contribution() {
        let options = compiler_options(&BTreeMap::new(), &ScriptLibraries::default());
        assert_eq!((&options["moduleDetection"], options.get("lib")), (&json!("force"), None));
        let libraries =
            ScriptLibraries { lib: vec!["lib.es2020.d.ts".into()], shared_globals: true, ..Default::default() };
        let options = compiler_options(&BTreeMap::new(), &libraries);
        assert_eq!((&options["moduleDetection"], &options["lib"]), (&json!("legacy"), &json!(["lib.es2020.d.ts"])));
    }

    #[test]
    fn root_ancestor_and_nested_configs_keep_existing_projects() {
        for name in ["tsconfig.json", "jsconfig.json"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            write(root, "a.ts");
            write(root, "pkg/b.js");
            assert_eq!(source_files(root, root, vec![], &[], LIMIT).len(), 2);
            write(root, &format!("pkg/{name}"));
            assert!(source_files(root, root, vec![], &[], LIMIT).is_empty());
            std::fs::remove_file(root.join("pkg").join(name)).unwrap();
            write(root, name);
            assert!(source_files(root, root, vec![], &[], LIMIT).is_empty());
            assert!(source_files(&root.join("pkg"), root, vec![], &[], LIMIT).is_empty());
        }
    }

    #[test]
    fn additions_deletions_and_renames_change_membership() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "a.js");
        let first = source_files(dir.path(), dir.path(), vec![], &[], LIMIT);
        write(dir.path(), "b.ts");
        assert_eq!(source_files(dir.path(), dir.path(), vec![], &[], LIMIT).len(), 2);
        std::fs::rename(dir.path().join("b.ts"), dir.path().join("b.txt")).unwrap();
        assert_eq!(source_files(dir.path(), dir.path(), vec![], &[], LIMIT), first);
        std::fs::remove_file(dir.path().join("a.js")).unwrap();
        assert!(source_files(dir.path(), dir.path(), vec![], &[], LIMIT).is_empty());
    }
}
