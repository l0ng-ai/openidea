use crate::LanguageConfig;
use crate::plugin_point::PluginLanguages;
use ide_core::settings::{CustomFileType, FileSettings, FileTypeAssociation};
use ide_core::{IdeError, IdeResult, LanguageId};
use parking_lot::RwLock;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

/// Built-in definitions, embedded at compile time. Add new languages here.
const BUILTIN: &[(&str, &str)] = &[
    ("arduino", include_str!("../../../languages/arduino.toml")),
    ("arkts", include_str!("../../../languages/arkts.toml")),
    ("asciidoc", include_str!("../../../languages/asciidoc.toml")),
    ("astro", include_str!("../../../languages/astro.toml")),
    ("asm", include_str!("../../../languages/asm.toml")),
    ("axaml", include_str!("../../../languages/axaml.toml")),
    ("bat", include_str!("../../../languages/bat.toml")),
    ("blade", include_str!("../../../languages/blade.toml")),
    ("c", include_str!("../../../languages/c.toml")),
    ("cfml", include_str!("../../../languages/cfml.toml")),
    ("cfscript", include_str!("../../../languages/cfscript.toml")),
    ("clojure", include_str!("../../../languages/clojure.toml")),
    ("cmake", include_str!("../../../languages/cmake.toml")),
    ("cpp", include_str!("../../../languages/cpp.toml")),
    ("csharp", include_str!("../../../languages/csharp.toml")),
    ("css", include_str!("../../../languages/css.toml")),
    ("d", include_str!("../../../languages/d.toml")),
    ("dart", include_str!("../../../languages/dart.toml")),
    ("diff", include_str!("../../../languages/diff.toml")),
    ("django-html", include_str!("../../../languages/django-html.toml")),
    ("dockerfile", include_str!("../../../languages/dockerfile.toml")),
    ("dotenv", include_str!("../../../languages/dotenv.toml")),
    ("ejs", include_str!("../../../languages/ejs.toml")),
    ("elixir", include_str!("../../../languages/elixir.toml")),
    ("erb", include_str!("../../../languages/erb.toml")),
    ("erlang", include_str!("../../../languages/erlang.toml")),
    ("fish", include_str!("../../../languages/fish.toml")),
    ("freemarker", include_str!("../../../languages/freemarker.toml")),
    ("fsharp", include_str!("../../../languages/fsharp.toml")),
    ("fsharp-signature", include_str!("../../../languages/fsharp-signature.toml")),
    ("gitattributes", include_str!("../../../languages/gitattributes.toml")),
    ("gdscript", include_str!("../../../languages/gdscript.toml")),
    ("gdshader", include_str!("../../../languages/gdshader.toml")),
    ("gleam", include_str!("../../../languages/gleam.toml")),
    ("go", include_str!("../../../languages/go.toml")),
    ("gotmpl", include_str!("../../../languages/gotmpl.toml")),
    ("gohtml", include_str!("../../../languages/gohtml.toml")),
    ("gherkin", include_str!("../../../languages/gherkin.toml")),
    ("gomod", include_str!("../../../languages/gomod.toml")),
    ("gowork", include_str!("../../../languages/gowork.toml")),
    ("godot-resource", include_str!("../../../languages/godot-resource.toml")),
    ("graphql", include_str!("../../../languages/graphql.toml")),
    ("groovy", include_str!("../../../languages/groovy.toml")),
    ("gsp", include_str!("../../../languages/gsp.toml")),
    ("haskell", include_str!("../../../languages/haskell.toml")),
    ("hcl", include_str!("../../../languages/hcl.toml")),
    ("helm-template", include_str!("../../../languages/helm-template.toml")),
    ("hlsl", include_str!("../../../languages/hlsl.toml")),
    ("html", include_str!("../../../languages/html.toml")),
    ("http", include_str!("../../../languages/http.toml")),
    ("ignore", include_str!("../../../languages/ignore.toml")),
    ("ini", include_str!("../../../languages/ini.toml")),
    ("java", include_str!("../../../languages/java.toml")),
    ("jinja", include_str!("../../../languages/jinja.toml")),
    ("jinja-html", include_str!("../../../languages/jinja-html.toml")),
    ("javascript", include_str!("../../../languages/javascript.toml")),
    ("javascriptreact", include_str!("../../../languages/javascriptreact.toml")),
    ("json", include_str!("../../../languages/json.toml")),
    ("jsonc", include_str!("../../../languages/jsonc.toml")),
    ("jsonl", include_str!("../../../languages/jsonl.toml")),
    ("jsp", include_str!("../../../languages/jsp.toml")),
    ("julia", include_str!("../../../languages/julia.toml")),
    ("kotlin", include_str!("../../../languages/kotlin.toml")),
    ("latex", include_str!("../../../languages/latex.toml")),
    ("less", include_str!("../../../languages/less.toml")),
    ("log", include_str!("../../../languages/log.toml")),
    ("lua", include_str!("../../../languages/lua.toml")),
    ("makefile", include_str!("../../../languages/makefile.toml")),
    ("markdown", include_str!("../../../languages/markdown.toml")),
    ("mdx", include_str!("../../../languages/mdx.toml")),
    ("nix", include_str!("../../../languages/nix.toml")),
    ("objective-c", include_str!("../../../languages/objective-c.toml")),
    ("objective-cpp", include_str!("../../../languages/objective-cpp.toml")),
    ("ocaml", include_str!("../../../languages/ocaml.toml")),
    ("ocaml-interface", include_str!("../../../languages/ocaml-interface.toml")),
    ("odin", include_str!("../../../languages/odin.toml")),
    ("perl", include_str!("../../../languages/perl.toml")),
    ("php", include_str!("../../../languages/php.toml")),
    ("plaintext", include_str!("../../../languages/plaintext.toml")),
    ("powershell", include_str!("../../../languages/powershell.toml")),
    ("prisma", include_str!("../../../languages/prisma.toml")),
    ("properties", include_str!("../../../languages/properties.toml")),
    ("proto", include_str!("../../../languages/proto.toml")),
    ("python", include_str!("../../../languages/python.toml")),
    ("r", include_str!("../../../languages/r.toml")),
    ("razor", include_str!("../../../languages/razor.toml")),
    ("restructuredtext", include_str!("../../../languages/restructuredtext.toml")),
    ("ruby", include_str!("../../../languages/ruby.toml")),
    ("rust", include_str!("../../../languages/rust.toml")),
    ("sass", include_str!("../../../languages/sass.toml")),
    ("scala", include_str!("../../../languages/scala.toml")),
    ("scss", include_str!("../../../languages/scss.toml")),
    ("shaderlab", include_str!("../../../languages/shaderlab.toml")),
    ("shellscript", include_str!("../../../languages/shellscript.toml")),
    ("slint", include_str!("../../../languages/slint.toml")),
    ("sql", include_str!("../../../languages/sql.toml")),
    ("svelte", include_str!("../../../languages/svelte.toml")),
    ("strings", include_str!("../../../languages/strings.toml")),
    ("swift", include_str!("../../../languages/swift.toml")),
    ("t4", include_str!("../../../languages/t4.toml")),
    // Before `terraform`: the later definition wins, so a user's terraform.toml that lists `tftest.hcl` keeps it.
    ("terraform-deploy", include_str!("../../../languages/terraform-deploy.toml")),
    ("terraform-mock", include_str!("../../../languages/terraform-mock.toml")),
    ("terraform-search", include_str!("../../../languages/terraform-search.toml")),
    ("terraform-stack", include_str!("../../../languages/terraform-stack.toml")),
    ("terraform-test", include_str!("../../../languages/terraform-test.toml")),
    ("terraform", include_str!("../../../languages/terraform.toml")),
    ("terraform-vars", include_str!("../../../languages/terraform-vars.toml")),
    ("textproto", include_str!("../../../languages/textproto.toml")),
    ("toml", include_str!("../../../languages/toml.toml")),
    ("twig", include_str!("../../../languages/twig.toml")),
    ("typescript", include_str!("../../../languages/typescript.toml")),
    ("typescriptreact", include_str!("../../../languages/typescriptreact.toml")),
    ("typst", include_str!("../../../languages/typst.toml")),
    ("vue", include_str!("../../../languages/vue.toml")),
    ("wgsl", include_str!("../../../languages/wgsl.toml")),
    ("xcconfig", include_str!("../../../languages/xcconfig.toml")),
    ("xml", include_str!("../../../languages/xml.toml")),
    ("unity-yaml", include_str!("../../../languages/unity-yaml.toml")),
    ("uss", include_str!("../../../languages/uss.toml")),
    ("uxml", include_str!("../../../languages/uxml.toml")),
    ("yaml", include_str!("../../../languages/yaml.toml")),
    ("zig", include_str!("../../../languages/zig.toml")),
];

pub struct LanguageRegistry {
    /// Built-in definitions and the user's `languages/*.toml`.
    base: Vec<LanguageConfig>,
    /// Languages of enabled plugins, shared by every fork; `base` wins on id clashes.
    plugins: OnceLock<Arc<PluginLanguages>>,
    plugin_filter: Option<Arc<PluginFilter>>,
    state: RwLock<Arc<State>>,
    file_types: RwLock<FileTypes>,
}

type PluginFilter = dyn Fn(&str) -> bool + Send + Sync;

/// Maximum filename byte length lowercased on the stack by [`NameClassifier`].
const MAX_STACK_NAME_LEN: usize = 128;

/// Calls `f` with `name` ASCII-lowercased, using a stack buffer for short ASCII names.
fn with_ascii_lowercase<R>(name: &str, f: impl FnOnce(&str) -> R) -> R {
    if name.len() <= MAX_STACK_NAME_LEN && name.is_ascii() {
        let mut buf = [0u8; MAX_STACK_NAME_LEN];
        for (dst, &src) in buf.iter_mut().zip(name.as_bytes()) {
            *dst = src.to_ascii_lowercase();
        }
        f(std::str::from_utf8(&buf[..name.len()]).unwrap_or_default())
    } else {
        f(&name.to_ascii_lowercase())
    }
}

/// Lightweight filename-to-language classifier backed by a snapshot of [`LanguageRegistry`]'s
/// precomputed lookup tables (including user File Types and plugin languages).
///
/// Creating one clones a single `Arc`; lookups perform no disk I/O and avoid heap allocations
/// for typical ASCII filenames.
#[derive(Clone)]
pub struct NameClassifier {
    state: Arc<State>,
}

impl NameClassifier {
    /// Detects the language of `file_name` by exact filename, filename glob, or longest matching
    /// compound extension, case-insensitively for filenames and extensions. Returns `None` when
    /// no definition matches (plain text / unknown).
    pub fn detect_name(&self, file_name: &str) -> Option<&LanguageId> {
        let (t, languages) = (&self.state.tables, &self.state.languages);
        if let Some(i) = with_ascii_lowercase(file_name, |lower| {
            t.by_name
                .get(lower)
                .copied()
                .or_else(|| t.name_globs.iter().find(|(p, _)| wildcard_match(p, lower)).map(|(_, i)| *i))
        }) {
            return Some(&languages[i].id);
        }
        if !file_name.contains('.') {
            return None;
        }
        with_ascii_lowercase(file_name, |lower| Self::detect_ext(t, languages, lower))
    }

    fn detect_ext<'a>(t: &Tables, languages: &'a [LanguageConfig], lower: &str) -> Option<&'a LanguageId> {
        let mut rest = lower;
        while let Some(dot) = rest.find('.') {
            rest = &rest[dot + 1..];
            if let Some(&i) = t.by_ext.get(rest) {
                return Some(&languages[i].id);
            }
        }
        None
    }
}

/// The effective definitions and their lookup tables (the user's file types applied).
struct State {
    languages: Vec<LanguageConfig>,
    tables: Tables,
    /// [`PluginLanguages::revision`] they were built from.
    plugins_revision: u64,
}

/// The user's file type associations (Settings › Editor › File Types) and
/// per-file overrides (Override File Type), resolved for one project.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileTypes {
    /// Language id → patterns added to / removed from its definition.
    pub associations: BTreeMap<String, FileTypeAssociation>,
    /// Language id → a file type the user defined.
    pub custom: BTreeMap<String, CustomFileType>,
    /// Absolute path → language id.
    pub overrides: HashMap<PathBuf, LanguageId>,
}

impl FileTypes {
    /// From `files.fileTypes` / `files.fileTypeOverrides`; relative override paths resolve against `root`.
    pub fn from_settings(files: &FileSettings, root: Option<&Path>) -> Self {
        let overrides = files
            .file_type_overrides
            .iter()
            .filter(|(_, lang)| !lang.trim().is_empty())
            .filter_map(|(path, lang)| {
                let p = Path::new(path.as_str());
                let abs = if p.is_absolute() { p.to_path_buf() } else { root?.join(p) };
                Some((abs, LanguageId::new(lang.trim())))
            })
            .collect();
        Self { associations: files.file_types.clone(), custom: files.custom_file_types.clone(), overrides }
    }
}

#[derive(Default)]
struct Tables {
    by_ext: HashMap<String, usize>,
    /// Lower-cased file names, for case-insensitive matching.
    by_name: HashMap<String, usize>,
    /// Lower-cased file-name patterns with wildcards, e.g. `Dockerfile.*`, `tsconfig.*.json`; the user's first.
    name_globs: Vec<(String, usize)>,
    /// Interpreter names of user hashbang patterns.
    hashbangs: Vec<(String, usize)>,
    first_line: Vec<(regex_lite::Regex, usize)>,
    overrides: HashMap<PathBuf, usize>,
    /// Extensions the user's File Types associate.
    user_exts: HashSet<String>,
}

/// How a file name pattern is looked up.
enum Pattern<'a> {
    /// `*.ext` (lower-cased).
    Ext(String),
    Name(&'a str),
    Glob(&'a str),
}

fn classify(pattern: &str) -> Pattern<'_> {
    let wild = |s: &str| s.contains(['*', '?']);
    match pattern.strip_prefix("*.") {
        Some(ext) if !ext.is_empty() && !wild(ext) => Pattern::Ext(ext.to_ascii_lowercase()),
        _ if wild(pattern) => Pattern::Glob(pattern),
        _ => Pattern::Name(pattern),
    }
}

impl Tables {
    fn build(languages: &[LanguageConfig], file_types: &FileTypes) -> Self {
        let mut t = Tables::default();
        let index_of = |id: &str| languages.iter().position(|l| l.id.as_str() == id);
        let removed = |l: &LanguageConfig, pattern: &str| {
            file_types.associations.get(l.id.as_str()).is_some_and(|a| {
                a.removed_patterns.iter().any(|r| r.trim() == pattern || r.trim().eq_ignore_ascii_case(pattern))
            })
        };
        let mut builtin_globs = Vec::new();
        for (i, l) in languages.iter().enumerate() {
            for ext in &l.extensions {
                if !removed(l, &format!("*.{ext}")) {
                    t.by_ext.insert(ext.to_ascii_lowercase(), i);
                }
            }
            for name in l.filenames.iter().filter(|n| !removed(l, n)) {
                if name.contains(['*', '?']) {
                    builtin_globs.push((name.clone(), i));
                } else {
                    t.by_name.insert(name.to_ascii_lowercase(), i);
                }
            }
            if let Some(pattern) = l.first_line.as_deref() {
                match regex_lite::Regex::new(pattern) {
                    Ok(re) => t.first_line.push((re, i)),
                    Err(e) => tracing::warn!("language {}: invalid first-line pattern: {e}", l.id),
                }
            }
        }
        // The user's patterns win over the definitions'.
        let mut user_globs = Vec::new();
        for (id, assoc) in &file_types.associations {
            let Some(i) = index_of(id) else { continue };
            for pattern in assoc.patterns.iter().map(|p| p.trim()).filter(|p| !p.is_empty()) {
                match classify(pattern) {
                    Pattern::Ext(ext) => {
                        t.user_exts.insert(ext.clone());
                        t.by_ext.insert(ext, i);
                    }
                    Pattern::Name(name) => {
                        t.by_name.insert(name.to_ascii_lowercase(), i);
                    }
                    Pattern::Glob(glob) => user_globs.push((glob.to_owned(), i)),
                }
            }
            for h in assoc.hashbangs.iter().map(|h| h.trim()).filter(|h| !h.is_empty()) {
                t.hashbangs.push((h.to_owned(), i));
            }
        }
        // More specific (longer) patterns first: `tsconfig.*.json` before `*.json`-like ones.
        user_globs.sort_by_key(|(p, _): &(String, usize)| std::cmp::Reverse(p.len()));
        builtin_globs.sort_by_key(|(p, _): &(String, usize)| std::cmp::Reverse(p.len()));
        t.name_globs =
            user_globs.into_iter().chain(builtin_globs).map(|(pattern, i)| (pattern.to_ascii_lowercase(), i)).collect();
        t.overrides =
            file_types.overrides.iter().filter_map(|(p, id)| Some((p.clone(), index_of(id.as_str())?))).collect();
        t
    }
}

/// Whether the `#!` line runs `interpreter` (`#!/usr/bin/env node`, `#!/bin/node -x` for `node`).
fn hashbang_runs(line: &str, interpreter: &str) -> bool {
    let Some(rest) = line.strip_prefix("#!") else { return false };
    rest.split(|c: char| c.is_whitespace() || c == '/').any(|token| token == interpreter)
}

impl LanguageRegistry {
    /// Loads the built-in definitions plus `*.toml` overrides from `user_dir`
    /// (a user file with the same `id` replaces the built-in one).
    pub fn load(user_dir: Option<&Path>) -> IdeResult<Self> {
        let mut configs = Vec::new();
        for (name, src) in BUILTIN {
            configs.push(parse(src).map_err(|e| IdeError::internal(format!("languages/{name}.toml: {e}")))?);
        }
        if let Some(dir) = user_dir.filter(|d| d.is_dir()) {
            for entry in std::fs::read_dir(dir)?.flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "toml") {
                    match std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|s| parse(&s)) {
                        Ok(cfg) => configs.push(cfg),
                        Err(e) => tracing::warn!("ignoring {}: {e}", path.display()),
                    }
                }
            }
        }
        Ok(Self::from_configs(configs))
    }

    /// Builds a registry from explicit configs; later entries override earlier ones by id.
    pub fn from_configs(configs: Vec<LanguageConfig>) -> Self {
        let mut languages: Vec<LanguageConfig> = Vec::new();
        for cfg in configs {
            match languages.iter_mut().find(|l| l.id == cfg.id) {
                Some(existing) => *existing = cfg,
                None => languages.push(cfg),
            }
        }
        let tables = Tables::build(&languages, &FileTypes::default());
        let state = State { languages: languages.clone(), tables, plugins_revision: 0 };
        Self {
            base: languages,
            plugins: OnceLock::new(),
            plugin_filter: None,
            state: RwLock::new(Arc::new(state)),
            file_types: RwLock::default(),
        }
    }

    /// Adds the languages of enabled plugins (once, before projects fork the
    /// registry). They follow the store: installing, disabling or changing a
    /// grant takes effect on the next lookup in every fork.
    pub fn attach_plugins(&self, plugins: Arc<PluginLanguages>) {
        if self.plugins.set(plugins).is_err() {
            tracing::warn!("plugin languages are already attached");
        }
    }

    /// A registry with the same definitions and no user file types (one per project).
    pub fn fork(&self) -> Self {
        let mut fork = Self::from_configs(self.base.clone());
        fork.plugin_filter = self.plugin_filter.clone();
        if let Some(p) = self.plugins.get() {
            let _ = fork.plugins.set(p.clone());
        }
        fork
    }

    /// A project fork that excludes disabled plugins when rebuilding its language tables.
    pub fn fork_for_plugins(&self, enabled: impl Fn(&str) -> bool + Send + Sync + 'static) -> Self {
        let mut fork = self.fork();
        fork.plugin_filter = Some(Arc::new(enabled));
        fork
    }

    /// The current effective state, rebuilt when the plugin languages changed.
    fn state(&self) -> Arc<State> {
        let Some(plugins) = self.plugins.get() else { return self.state.read().clone() };
        let revision = plugins.revision();
        {
            let state = self.state.read();
            if state.plugins_revision == revision {
                return state.clone();
            }
        }
        let file_types = self.file_types.read();
        let mut state = self.state.write();
        if state.plugins_revision != revision {
            *state = Arc::new(self.build(&file_types, Some(revision)));
        }
        state.clone()
    }

    fn build(&self, file_types: &FileTypes, revision: Option<u64>) -> State {
        let mut languages = self.base.clone();
        let mut plugins_revision = 0;
        if let Some(plugins) = self.plugins.get() {
            plugins_revision = revision.unwrap_or_else(|| plugins.revision());
            // A plugin adds languages; it can't take over a built-in or user
            // definition's id, extensions or file names (File Types can).
            let base_ext: std::collections::HashSet<String> =
                self.base.iter().flat_map(|l| &l.extensions).map(|e| e.to_ascii_lowercase()).collect();
            let base_names: std::collections::HashSet<String> =
                self.base.iter().flat_map(|l| &l.filenames).map(|n| n.to_ascii_lowercase()).collect();
            let base_globs: Vec<String> = self
                .base
                .iter()
                .flat_map(|l| &l.filenames)
                .filter(|n| n.contains(['*', '?']))
                .map(|n| n.to_ascii_lowercase())
                .collect();
            for mut cfg in plugins.effective_for(|id| self.plugin_filter.as_ref().is_none_or(|enabled| enabled(id))) {
                if languages.iter().any(|l| l.id == cfg.id) {
                    continue;
                }
                cfg.extensions.retain(|e| !base_ext.contains(&e.to_ascii_lowercase()));
                cfg.filenames.retain(|n| {
                    let lower = n.to_ascii_lowercase();
                    !base_names.contains(&lower)
                        && (n.contains(['*', '?']) || !base_globs.iter().any(|glob| wildcard_match(glob, &lower)))
                });
                languages.push(cfg);
            }
            // `languageServers` entries append after the definition's own servers,
            // which win on name clashes; they go through the same settings and
            // enabled-toggle path (`ide_sdk::apply::language_servers`).
            let contributed =
                plugins.effective_servers_for(|id| self.plugin_filter.as_ref().is_none_or(|enabled| enabled(id)));
            if !contributed.is_empty() {
                let mut by_language: std::collections::HashMap<String, Vec<crate::LanguageServerConfig>> =
                    std::collections::HashMap::new();
                for (server, ids) in contributed {
                    for id in ids {
                        by_language.entry(id).or_default().push(server.clone());
                    }
                }
                for cfg in &mut languages {
                    if let Some(servers) = by_language.get(&cfg.id.to_string()) {
                        let own: std::collections::HashSet<String> =
                            cfg.language_servers.iter().map(|s| s.name.clone()).collect();
                        cfg.language_servers.extend(servers.iter().filter(|s| !own.contains(&s.name)).cloned());
                    }
                }
            }
        }
        for (id, custom) in &file_types.custom {
            if !languages.iter().any(|l| l.id.as_str() == id) {
                languages.push(custom_language(id, custom));
            }
        }
        let tables = Tables::build(&languages, file_types);
        State { languages, tables, plugins_revision }
    }

    /// A copy with the same definitions and file types (to compare detection before / after a change).
    pub fn snapshot(&self) -> Self {
        let copy = self.fork();
        copy.set_file_types(self.file_types.read().clone());
        copy
    }

    /// Applies the user's file types; returns whether they changed.
    pub fn set_file_types(&self, file_types: FileTypes) -> bool {
        let mut current = self.file_types.write();
        if *current == file_types {
            return false;
        }
        let state = self.build(&file_types, None);
        *self.state.write() = Arc::new(state);
        *current = file_types;
        true
    }

    /// Lightweight filename-only classifier using the current effective language tables
    /// (including user File Types and enabled plugins) without cloning definitions.
    pub fn name_classifier(&self) -> NameClassifier {
        NameClassifier { state: self.state() }
    }

    /// Built-in, user and plugin definitions.
    pub fn all(&self) -> Vec<LanguageConfig> {
        self.state().languages.clone()
    }

    pub fn get(&self, id: &LanguageId) -> Option<LanguageConfig> {
        self.state().languages.iter().find(|l| &l.id == id).cloned()
    }

    /// The `languageId` the server named `server` is told for a `language`
    /// document: its `language-id` there, else the language's own id.
    pub fn server_language_id(&self, language: &LanguageId, server: &str) -> String {
        let state = self.state();
        state
            .languages
            .iter()
            .find(|l| &l.id == language)
            .and_then(|l| l.language_servers.iter().find(|s| s.name == server))
            .and_then(|s| s.language_id.clone())
            .unwrap_or_else(|| language.as_str().to_owned())
    }

    /// The `framework-ui-modes` mode of a `language` file at `path`: the first
    /// whose root marker is in a directory above it, up to `project_root` (any
    /// directory without one: loose files). `None` keeps the language's own
    /// `ui-mode`.
    pub fn framework_ui_mode(&self, language: &LanguageId, path: &Path, project_root: Option<&Path>) -> Option<String> {
        let state = self.state();
        let cfg = state.languages.iter().find(|l| &l.id == language)?;
        let path = &*crate::project_spelling(path, |p| project_root.is_none_or(|root| p.starts_with(root)));
        cfg.framework_ui_modes
            .iter()
            .find(|f| crate::marked_root(project_root, path, &f.root_markers).is_some())
            .map(|f| f.ui_mode.clone())
    }

    /// Creating or removing `path` can change a file's `framework_ui_mode` or its
    /// language (`framework-files`): it is a framework's root marker.
    pub fn is_framework_marker(&self, path: &Path) -> bool {
        let state = self.state();
        let modes = state.languages.iter().flat_map(|l| &l.framework_ui_modes).map(|f| &f.root_markers);
        let files = state.languages.iter().flat_map(|l| &l.framework_files);
        let files = files.flat_map(|f| [&f.root_markers, &f.exclude_markers]);
        modes.chain(files).flatten().any(|m| crate::markers::is_marker_path(path, m))
    }

    /// Editing `path` in place can change a file's language: a `framework-files` marker
    /// that reads its content (`requirements*.txt::flask`).
    pub fn is_content_marker(&self, path: &Path) -> bool {
        let state = self.state();
        let files = state.languages.iter().flat_map(|l| &l.framework_files);
        files
            .flat_map(|f| f.root_markers.iter().chain(&f.exclude_markers))
            .any(|m| m.contains("::") && crate::markers::is_marker_path(path, m))
    }

    /// Detects by Override File Type, exact file name, then file-name pattern
    /// (`Dockerfile.*`), then extension (longest compound first, e.g. `d.ts`),
    /// then hashbang / first line and toolchain headers; falls back to plaintext. The user's patterns
    /// win over the definitions'.
    pub fn detect(&self, path: &Path, first_line: Option<&str>) -> LanguageId {
        let state = self.state();
        let (t, languages) = (&state.tables, &state.languages);
        if !t.overrides.is_empty()
            && let Some(&i) = t.overrides.get(path)
        {
            return languages[i].id.clone();
        }
        let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        if let Some(i) = with_ascii_lowercase(file_name, |lower| {
            t.by_name
                .get(lower)
                .copied()
                .or_else(|| t.name_globs.iter().find(|(p, _)| wildcard_match(p, lower)).map(|(_, i)| *i))
        }) {
            return languages[i].id.clone();
        }
        let user_ext = !t.user_exts.is_empty()
            && with_ascii_lowercase(file_name, |lower| {
                lower.match_indices('.').any(|(dot, _)| t.user_exts.contains(&lower[dot + 1..]))
            });
        let framework_language = |root_marker_in_parent| {
            languages.iter().find(|l| {
                l.framework_files
                    .iter()
                    .filter(|f| !(user_ext && is_nearest(f)))
                    .any(|f| f.root_marker_in_parent == root_marker_in_parent && is_framework_file(f, path))
            })
        };
        if let Some(l) = framework_language(true).or_else(|| framework_language(false)) {
            return l.id.clone();
        }
        let ext = with_ascii_lowercase(file_name, |lower| {
            let mut rest = lower;
            while let Some(dot) = rest.find('.') {
                rest = &rest[dot + 1..];
                if let Some(&i) = t.by_ext.get(rest) {
                    return Some(i);
                }
            }
            None
        });
        if let Some(i) = ext {
            return languages[i].id.clone();
        }
        if let Some(line) = first_line {
            if let Some((_, i)) = t.hashbangs.iter().find(|(h, _)| hashbang_runs(line, h)) {
                return languages[*i].id.clone();
            }
            if let Some((_, i)) = t.first_line.iter().find(|(re, _)| re.is_match(line)) {
                return languages[*i].id.clone();
            }
        }
        if is_cpp_toolchain_header(path, file_name)
            && let Some(cpp) = languages.iter().find(|l| l.id.as_str() == "cpp")
        {
            return cpp.id.clone();
        }
        LanguageId::plain_text()
    }
}

/// A user-defined file type as a language; the UI highlights its keywords from the settings.
fn custom_language(id: &str, custom: &CustomFileType) -> LanguageConfig {
    let delimiter = |s: &str| Some(s.trim().to_owned()).filter(|s| !s.is_empty());
    LanguageConfig {
        id: LanguageId::new(id),
        name: custom.name.clone(),
        extensions: Vec::new(),
        filenames: Vec::new(),
        first_line: None,
        line_comment: delimiter(&custom.line_comment),
        block_comment: delimiter(&custom.block_comment_start).zip(delimiter(&custom.block_comment_end)),
        indent: None,
        ui_mode: None,
        framework_ui_modes: Vec::new(),
        framework_files: Vec::new(),
        tree_sitter: None,
        injections: false,
        language_servers: Vec::new(),
        debugger: None,
        formatter: None,
        scratch_template: None,
        rainbow_brackets: Default::default(),
        editing: Default::default(),
    }
}

fn is_cpp_toolchain_header(path: &Path, name: &str) -> bool {
    if name.is_empty() || !name.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_') {
        return false;
    }
    let named = |dir: &Path, expected: &str| {
        dir.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.eq_ignore_ascii_case(expected))
    };
    path.ancestors().skip(1).any(|dir| {
        // libstdc++ and libc++ use include/c++; MSVC uses MSVC/<version>/include.
        (named(dir, "c++") && dir.parent().is_some_and(|parent| named(parent, "include")))
            || (named(dir, "include") && dir.parent().and_then(Path::parent).is_some_and(|p| named(p, "MSVC")))
    })
}

/// `path` has a listed extension and lies under a matching folder with a root marker.
fn is_framework_file(files: &crate::FrameworkFiles, path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else { return false };
    if !files.extensions.iter().any(|e| e.eq_ignore_ascii_case(ext)) {
        return false;
    }
    let mut folders =
        path.ancestors().skip(1).filter(|dir| dir.file_name().is_some_and(|name| name == files.folder.as_str()));
    if files.root_marker_in_parent {
        folders
            .filter_map(Path::parent)
            .any(|parent| crate::marked_root(Some(parent), parent, &files.root_markers).is_some())
    } else if is_nearest(files) {
        folders.next().is_some_and(|folder| nearest_declares(files, folder))
    } else {
        folders.next().is_some_and(|folder| crate::marked_root(None, folder, &files.root_markers).is_some())
    }
}

fn is_nearest(files: &crate::FrameworkFiles) -> bool {
    !files.exclude_markers.is_empty() || !files.stop_markers.is_empty()
}

/// The nearest directory from `folder` up with an exclude, root or stop marker has a root marker.
fn nearest_declares(files: &crate::FrameworkFiles, folder: &Path) -> bool {
    let home = std::env::home_dir();
    let has = |dir: &Path, markers: &[String]| markers.iter().any(|m| crate::markers::has_marker(dir, m));
    for dir in folder.ancestors().take_while(|dir| Some(*dir) != home.as_deref()) {
        if has(dir, &files.exclude_markers) {
            return false;
        }
        if has(dir, &files.root_markers) {
            return true;
        }
        if has(dir, &files.stop_markers) {
            return false;
        }
    }
    false
}

/// `*` matches any (possibly empty) run of characters, `?` exactly one; everything else is literal.
pub fn wildcard_match(pattern: &str, name: &str) -> bool {
    if pattern.is_ascii() && name.is_ascii() {
        return wildcard_match_bytes(pattern.as_bytes(), name.as_bytes());
    }
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    let (mut pi, mut ni) = (0, 0);
    // Position after the last `*` and the name position it is matched up to.
    let mut star: Option<(usize, usize)> = None;
    while ni < n.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi + 1, ni));
            pi += 1;
        } else if let Some((sp, sn)) = star {
            pi = sp;
            ni = sn + 1;
            star = Some((sp, sn + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == '*')
}

/// ASCII fast path of [`wildcard_match`]: bytes are characters, so `?` matches exactly one byte.
fn wildcard_match_bytes(p: &[u8], n: &[u8]) -> bool {
    let (mut pi, mut ni) = (0, 0);
    // Position after the last `*` and the name position it is matched up to.
    let mut star: Option<(usize, usize)> = None;
    while ni < n.len() {
        if pi < p.len() && (p[pi] == b'?' || p[pi] == n[ni]) {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star = Some((pi + 1, ni));
            pi += 1;
        } else if let Some((sp, sn)) = star {
            pi = sp;
            ni = sn + 1;
            star = Some((sp, sn + 1));
        } else {
            return false;
        }
    }
    p[pi..].iter().all(|&c| c == b'*')
}

fn parse(src: &str) -> Result<LanguageConfig, String> {
    toml::from_str(src).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    /// `name`s exported by `@codemirror/language-data` or built into `src/editor/core/cm/languages.ts`
    /// (the UI resolves `ui-mode` against these).
    const UI_MODES: &[&str] = &[
        "AsciiDoc",
        "Batch",
        "C",
        "C++",
        "CQL",
        "CSS",
        "Go",
        "Go HTML Template",
        "Go Template",
        "HTML",
        "Java",
        "JavaScript",
        "Jinja",
        "Jinja HTML",
        "JSON",
        "JSX",
        "LESS",
        "Liquid",
        "MariaDB SQL",
        "Markdown",
        "MS SQL",
        "MySQL",
        "PHP",
        "PLSQL",
        "PostgreSQL",
        "Python",
        "Rust",
        "Sass",
        "SCSS",
        "SQL",
        "SQLite",
        "TSX",
        "TypeScript",
        "WebAssembly",
        "XML",
        "YAML",
        "APL",
        "PGP",
        "ASN.1",
        "Asterisk",
        "Brainfuck",
        "Cobol",
        "C#",
        "Django Template",
        "Clojure",
        "ClojureScript",
        "Closure Stylesheets (GSS)",
        "CMake",
        "CoffeeScript",
        "Common Lisp",
        "Cypher",
        "Cython",
        "Crystal",
        "D",
        "Dart",
        "diff",
        "Dockerfile",
        "DTD",
        "Dylan",
        "EBNF",
        "ECL",
        "edn",
        "Eiffel",
        "Elm",
        "Erlang",
        "Esper",
        "Factor",
        "FCL",
        "Forth",
        "Fortran",
        "F#",
        "Gas",
        "Gherkin",
        "Groovy",
        "Haskell",
        "Haxe",
        "Helm Template",
        "HLSL",
        "HXML",
        "HTTP",
        "IDL",
        "JSON-LD",
        "Julia",
        "Kotlin",
        "LiveScript",
        "Log",
        "Lua",
        "mIRC",
        "Mathematica",
        "Modelica",
        "MUMPS",
        "Mbox",
        "Nginx",
        "NSIS",
        "NTriples",
        "Objective-C",
        "Objective-C++",
        "OCaml",
        "Octave",
        "Oz",
        "Pascal",
        "Perl",
        "Pig",
        "PowerShell",
        "Properties files",
        "ProtoBuf",
        "Protobuf Text Format",
        "Pug",
        "Puppet",
        "Q",
        "R",
        "RPM Changes",
        "RPM Spec",
        "reStructuredText",
        "Ruby",
        "SAS",
        "Scala",
        "Scheme",
        "ShaderLab",
        "Shell",
        "Sieve",
        "Smalltalk",
        "Solr",
        "SML",
        "SPARQL",
        "Spreadsheet",
        "Squirrel",
        "Stylus",
        "Swift",
        "sTeX",
        "LaTeX",
        "SystemVerilog",
        "Tcl",
        "Textile",
        "TiddlyWiki",
        "Tiki wiki",
        "TOML",
        "Troff",
        "TTCN",
        "TTCN_CFG",
        "Turtle",
        "Typst",
        "Web IDL",
        "VB.NET",
        "VBScript",
        "Velocity",
        "Verilog",
        "VHDL",
        "XQuery",
        "Yacas",
        "Z80",
        "MscGen",
        "Xù",
        "MsGenny",
        "Vue",
        "Angular Template",
        "Angular TypeScript",
        "Thymeleaf",
        "EJS",
        "ERB",
        "T4",
        "Blade",
        "Twig",
        "JSP",
        "GSP",
        "Razor",
        "FreeMarker",
        "Astro",
        "Svelte",
        "GoMod",
    ];

    fn reg() -> LanguageRegistry {
        LanguageRegistry::load(None).unwrap()
    }

    fn detect(reg: &LanguageRegistry, path: &str) -> String {
        reg.detect(Path::new(path), None).0
    }

    /// The .NET files get their SchemaStore schemas in the JSON server (#7729).
    #[test]
    fn dotnet_json_files_have_schemas() {
        let registry = LanguageRegistry::load(None).unwrap();
        for (path, url) in [
            ("app/global.json", "https://json.schemastore.org/global.json"),
            ("app/Properties/launchSettings.json", "https://json.schemastore.org/launchsettings.json"),
        ] {
            let language = registry.detect(Path::new(path), None);
            let config = registry.get(&language).unwrap();
            let settings = config.language_servers[0].settings.as_ref().unwrap();
            let name = Path::new(path).file_name().unwrap().to_str().unwrap();
            let schema = settings["json"]["schemas"].as_array().unwrap().iter().find(|s| s["fileMatch"][0] == name);
            assert_eq!(schema.unwrap()["url"], url, "{path}");
        }
    }

    #[test]
    fn unity_assembly_definitions_get_schemas() {
        let registry = LanguageRegistry::load(None).unwrap();
        for (path, pattern) in [("Assets/Core/Game.asmdef", "*.asmdef"), ("Assets/Ref.asmref", "*.asmref")] {
            let language = registry.detect(Path::new(path), None);
            assert_eq!(language.as_str(), "jsonc", "{path}");
            let config = registry.get(&language).unwrap();
            let settings = config.language_servers[0].settings.as_ref().unwrap();
            let schema = settings["json"]["schemas"].as_array().unwrap().iter().find(|s| s["fileMatch"][0] == pattern);
            assert!(schema.unwrap()["schema"]["properties"].is_object(), "{path}");
        }
    }

    #[test]
    fn unity_yaml_is_highlighting_only() {
        let reg = reg();
        let language = reg.get(&LanguageId::new("unity-yaml")).unwrap();
        assert_eq!(language.ui_mode.as_deref(), Some("YAML"));
        assert!(language.tree_sitter.is_none());
        assert!(language.language_servers.is_empty(), "Unity YAML must not start the generic YAML server");
        for path in [
            "Assets/Scenes/Main.unity",
            "Assets/Scenes/Main.scene",
            "Assets/Data/Hero.asset",
            "Assets/Prefabs/Player.prefab",
            "Assets/UI/Theme.mat",
            "Assets/Anim/Idle.anim",
            "Assets/Anim/Idle.controller",
            "Assets/Anim/Idle.overrideController",
            "Assets/Config/lighting.lighting",
            "Assets/Config/Default.shadervariants",
        ] {
            assert_eq!(detect(&reg, path), "unity-yaml", "{path}");
        }
    }

    #[test]
    fn jsonl_is_highlighting_only() {
        let reg = reg();
        let jsonl = reg.get(&LanguageId::new("jsonl")).unwrap();
        assert_eq!(jsonl.ui_mode.as_deref(), Some("JSON"));
        assert_eq!(jsonl.tree_sitter.as_deref(), Some("json"));
        assert!(jsonl.language_servers.is_empty(), "JSONL must not start the strict JSON server");
        for path in ["events.jsonl", "logs/rollout.ndjson", "trace.JSONL"] {
            assert_eq!(detect(&reg, path), "jsonl", "{path}");
        }
        // Plain JSON files still keep validation and their schemas.
        let json = reg.get(&LanguageId::new("json")).unwrap();
        assert!(!json.language_servers.is_empty());
        assert!(json.language_servers.iter().any(|s| s.name == "vscode-json-language-server"));
        assert_eq!(detect(&reg, "package.json"), "json");
        assert_eq!(detect(&reg, "Assets/Core/Game.asmdef"), "jsonc");
    }

    #[test]
    fn ui_toolkit_languages_are_built_in() {
        let reg = reg();
        let uss = reg.get(&LanguageId::new("uss")).unwrap();
        assert_eq!(uss.ui_mode.as_deref(), Some("CSS"));
        assert_eq!(uss.line_comment.as_deref(), Some("//"));
        assert!(uss.language_servers.is_empty(), "USS must not start a CSS server");
        assert_eq!(uss.tree_sitter, None);

        let uxml = reg.get(&LanguageId::new("uxml")).unwrap();
        assert_eq!(uxml.ui_mode.as_deref(), Some("XML"));
        assert_eq!(uxml.tree_sitter.as_deref(), Some("xml"));
        assert!(uxml.language_servers.is_empty(), "UXML must not start the generic XML server");

        assert_eq!(detect(&reg, "Assets/UI/Theme.uss"), "uss");
        assert_eq!(detect(&reg, "Assets/UI/Window.uxml"), "uxml");
    }

    #[test]
    fn builtins_parse_and_detect() {
        let reg = reg();
        assert_eq!(detect(&reg, "src/main.rs"), "rust");
        assert_eq!(detect(&reg, "a/b.TS"), "typescript");
        for path in ["guide.adoc", "guide.asciidoc", "GUIDE.ADOC"] {
            assert_eq!(detect(&reg, path), "asciidoc");
        }
        let asciidoc = reg.get(&LanguageId::new("asciidoc")).unwrap();
        assert_eq!(asciidoc.ui_mode.as_deref(), Some("AsciiDoc"));
        assert_eq!(asciidoc.line_comment.as_deref(), Some("//"));
        for path in ["guide.rst", "README.RST"] {
            assert_eq!(detect(&reg, path), "restructuredtext");
        }
        let rst = reg.get(&LanguageId::new("restructuredtext")).unwrap();
        assert_eq!(rst.ui_mode.as_deref(), Some("reStructuredText"));
        assert_eq!(rst.line_comment.as_deref(), Some(".."));
        assert_eq!(reg.detect(Path::new("script"), Some("#!/usr/bin/env python3")).as_str(), "python");
        assert_eq!(detect(&reg, "README"), "plaintext");
        assert_eq!(detect(&reg, "unknown.zzz"), "plaintext");
        assert_eq!(reg.get(&LanguageId::new("bat")).unwrap().line_comment.as_deref(), Some("@REM"));
        let json = reg.get(&LanguageId::new("json")).unwrap();
        assert_eq!(json.line_comment.as_deref(), Some("//"));
        assert_eq!(json.block_comment, Some(("/*".to_owned(), "*/".to_owned())));
        let rust = reg.get(&LanguageId::new("rust")).unwrap();
        assert_eq!(rust.language_servers[0].name, "rust-analyzer");
    }

    #[test]
    fn detects_extensionless_cpp_toolchain_headers() {
        let reg = reg();
        for path in [
            "/usr/include/c++/13/vector",
            "/sdk/usr/include/c++/v1/__algorithm/copy",
            "C:/Program Files/LLVM/include/c++/v1/iostream",
            "C:/Program Files/Microsoft Visual Studio/VC/Tools/MSVC/14.40.33807/include/vector",
        ] {
            assert_eq!(detect(&reg, path), "cpp", "{path}");
        }
        assert_eq!(detect(&reg, "/project/vector"), "plaintext");
        assert_eq!(detect(&reg, "/project/include/vector"), "plaintext");
        assert_eq!(detect(&reg, "/usr/include/c++/13/README"), "plaintext");
    }

    #[test]
    fn detects_cpp_header_signatures_outside_toolchain_trees() {
        let reg = reg();
        for line in [
            "// <vector> -*- C++ -*-",
            "// The -*- C++ -*- standard stream header.",
            "/* -*- mode: c++; tab-width: 4 -*- */",
            "// vector standard header",
            "// cstdint standard header (core)",
        ] {
            assert_eq!(reg.detect(Path::new("/copied/headers/vector"), Some(line)).as_str(), "cpp", "{line}");
        }

        for line in [
            "// -*- C -*-",
            "// -*- Objective-C++ -*-",
            "Emacs uses -*- C++ -*- mode markers.",
            "// vector internal header",
            "1.2.3",
        ] {
            assert_eq!(reg.detect(Path::new("/project/include/vector"), Some(line)).as_str(), "plaintext", "{line}");
        }

        assert_eq!(reg.detect(Path::new("/usr/include/c++/13/vector"), Some("/* Copyright */")).as_str(), "cpp");
        assert_eq!(
            reg.detect(Path::new("/usr/include/c++/13/vector"), Some("#!/usr/bin/env python3")).as_str(),
            "python"
        );
        assert_eq!(reg.detect(Path::new("compat.h"), Some("// -*- C++ -*-")).as_str(), "c");
    }

    #[test]
    fn razor_shares_the_csharp_roslyn_server() {
        let reg = reg();
        let razor = reg.get(&LanguageId::new("razor")).unwrap();
        assert_eq!(razor.ui_mode.as_deref(), Some("Razor"));
        assert_eq!(razor.block_comment, Some(("@*".to_owned(), "*@".to_owned())));
        assert!(razor.debugger.is_some(), "breakpoints go into views");
        // One instance per project serves both: the server keys instances by name and root,
        // and the first file opened decides its configuration.
        let csharp = reg.get(&LanguageId::new("csharp")).unwrap();
        let roslyn = |cfg: &crate::LanguageConfig| {
            cfg.language_servers.iter().find(|s| s.name == "roslyn-language-server").cloned().unwrap()
        };
        let (a, b) = (roslyn(&razor), roslyn(&csharp));
        assert_eq!(
            (&a.command, &a.args, &a.root_markers, &a.settings),
            (&b.command, &b.args, &b.root_markers, &b.settings)
        );
        assert!(!razor.language_servers.iter().any(|s| s.name == "csharp-ls"), "csharp-ls has no Razor");
    }

    #[test]
    fn rainbow_bracket_nodes_reach_the_ui() {
        let reg = reg();
        let tsx = reg.get(&LanguageId::new("typescriptreact")).unwrap();
        assert_eq!(tsx.rainbow_brackets.angle, ["TypeArgList", "TypeParamList"]);
        assert!(tsx.rainbow_brackets.tags.iter().any(|t| t == "JSXOpenTag"));
        let info = crate::LanguageInfo::from(&reg.get(&LanguageId::new("html")).unwrap());
        assert_eq!(info.rainbow_brackets.tags, ["OpenTag", "CloseTag", "SelfClosingTag"]);
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["rainbowBrackets"]["tags"][0], "OpenTag");
        // Definitions without the table, as most are, get none.
        assert_eq!(reg.get(&LanguageId::new("python")).unwrap().rainbow_brackets, Default::default());
    }

    #[test]
    fn alternative_servers_are_fallbacks() {
        let reg = reg();
        for (lang, servers) in [
            ("python", vec!["basedpyright", "pyright", "ty", "pyrefly"]),
            ("typescript", vec!["vtsls", "web-ls", "typescript-language-server"]),
            ("java", vec!["java-analyzer", "jdtls", "kmp-lsp"]),
            ("kotlin", vec!["kotlin-lsp", "kotlin-language-server", "kmp-lsp"]),
        ] {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let got: Vec<(&str, bool)> = cfg
                .language_servers
                .iter()
                .filter(|s| !s.require_root_marker && s.features.is_empty())
                .map(|s| (s.name.as_str(), s.fallback))
                .collect();
            let expected: Vec<(&str, bool)> = servers.iter().enumerate().map(|(i, name)| (*name, i > 0)).collect();
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn java_analyzer_does_not_fill_empty_files() {
        let reg = reg();
        let java = reg.get(&LanguageId::new("java")).unwrap();
        let analyzer = java.language_servers.iter().find(|s| s.name == "java-analyzer").unwrap();
        assert_eq!(
            analyzer
                .initialization_options
                .as_ref()
                .and_then(|v| v.get("newFileTemplate"))
                .and_then(toml::Value::as_bool),
            Some(false)
        );
    }

    #[test]
    fn angular_server_joins_typescript_and_html_in_angular_projects() {
        let reg = reg();
        let names = |lang: &str| -> Vec<String> {
            reg.get(&LanguageId::new(lang)).unwrap().language_servers.iter().map(|s| s.name.clone()).collect()
        };
        // After the TypeScript fallback (an available server before it would hide
        // it); before the HTML server (hover, rename and symbols take the first).
        assert_eq!(
            names("typescript"),
            [
                "vtsls",
                "web-ls",
                "typescript-language-server",
                "angular-language-server",
                "oxlint",
                "eslint",
                "biome",
                "tailwindcss-language-server"
            ]
        );
        assert_eq!(
            names("html"),
            [
                "angular-language-server",
                "vscode-html-language-server",
                "web-ls",
                "eslint",
                "tailwindcss-language-server"
            ]
        );
        for lang in ["typescript", "html"] {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let angular = cfg.language_servers.iter().find(|s| s.name == "angular-language-server").unwrap();
            assert!(angular.require_root_marker && !angular.fallback, "{lang}");
            assert_eq!(angular.root_markers, ["angular.json", "node_modules/@angular/core"], "{lang}");
        }
    }

    #[test]
    fn jsp_uses_the_web_project_root_inside_a_git_repository() {
        let reg = reg();
        let jsp = reg.get(&LanguageId::new("jsp")).unwrap();
        let [server] = jsp.language_servers.as_slice() else { panic!("expected one JSP server") };
        assert_eq!(server.command, "openidea-jsp-lsp");
        assert_eq!(server.args, ["--stdio"]);
        assert!(!server.require_root_marker);

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir(root.join(".git")).unwrap();
        for marker in ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"] {
            let web = root.join(format!("web-{marker}"));
            std::fs::create_dir(&web).unwrap();
            std::fs::write(web.join(marker), "").unwrap();
            let found = crate::marked_root(Some(root), &web.join("view.jsp"), &server.root_markers);
            assert_eq!(found, Some(web), "{marker}");
        }
    }

    #[test]
    fn oxlint_serves_js_files_only_below_its_config() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("apps/web/src")).unwrap();
        std::fs::write(root.join("apps/web/.oxlintrc.json"), "{}").unwrap();
        for lang in ["javascript", "javascriptreact", "typescript", "typescriptreact", "vue", "svelte", "astro"] {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let oxlint = cfg.language_servers.iter().find(|s| s.name == "oxlint").unwrap();
            assert_eq!((oxlint.command.as_str(), oxlint.args.as_slice()), ("oxlint", ["--lsp".to_string()].as_slice()));
            assert!(oxlint.require_root_marker && !oxlint.fallback, "{lang}");
            let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &oxlint.root_markers);
            assert_eq!(served("apps/web/src/main.ts"), Some(root.join("apps/web")), "{lang}");
            assert_eq!(served("apps/api/main.ts"), None, "{lang}");
        }
    }

    #[test]
    fn biome_lints_files_below_its_config_or_installation() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["apps/web/src", "apps/admin/node_modules/@biomejs/biome", "apps/api"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("apps/web/biome.jsonc"), "{}").unwrap();
        for lang in
            ["javascript", "javascriptreact", "typescript", "typescriptreact", "json", "jsonc", "css", "graphql"]
        {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let biome = cfg.language_servers.iter().find(|s| s.name == "biome").unwrap();
            assert_eq!(
                (biome.command.as_str(), biome.args.as_slice()),
                ("biome", ["lsp-proxy".to_string()].as_slice())
            );
            assert!(biome.require_root_marker && !biome.fallback, "{lang}");
            // Reformat Code runs `biome format`: the server's formatting would race the language's own.
            assert_eq!(biome.features, ["code-action", "diagnostics"], "{lang}");
            let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &biome.root_markers);
            assert_eq!(served("apps/web/src/main.ts"), Some(root.join("apps/web")), "{lang}");
            assert_eq!(served("apps/admin/main.ts"), Some(root.join("apps/admin")), "{lang}");
            assert_eq!(served("apps/api/main.ts"), None, "{lang}");
        }
    }

    #[test]
    fn eslint_serves_js_files_only_below_its_config() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["apps/web/src", "apps/admin/src", "apps/api"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("apps/web/eslint.config.mjs"), "export default [];").unwrap();
        std::fs::write(root.join("apps/admin/package.json"), r#"{"eslintConfig": {"root": true}}"#).unwrap();
        std::fs::write(root.join("apps/api/package.json"), r#"{"name": "api"}"#).unwrap();
        // HTML too: ESLint with a template parser lints Angular component templates (#10594).
        for lang in ["html", "javascript", "javascriptreact", "typescript", "typescriptreact", "vue", "svelte", "astro"]
        {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let eslint = cfg.language_servers.iter().find(|s| s.name == "eslint").unwrap();
            assert_eq!(eslint.command, "vscode-eslint-language-server", "{lang}");
            assert!(eslint.require_root_marker && !eslint.fallback, "{lang}");
            let settings = eslint.settings.as_ref().unwrap();
            assert_eq!(settings.get("validate"), Some(&"on".into()), "{lang}");
            // The server reads `experimental.useFlatConfig` and fails every request without the object.
            assert!(settings.get("experimental").is_some_and(serde_json::Value::is_object), "{lang}");
            let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &eslint.root_markers);
            assert_eq!(served("apps/web/src/main.ts"), Some(root.join("apps/web")), "{lang}");
            assert_eq!(served("apps/admin/src/main.ts"), Some(root.join("apps/admin")), "{lang}");
            assert_eq!(served("apps/api/main.ts"), None, "{lang}: package.json without eslintConfig");
        }
    }

    #[test]
    fn tailwind_serves_web_files_only_in_tailwind_projects() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["v3/src", "v4/src", "plain/src"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("v3/tailwind.config.js"), "module.exports = {};").unwrap();
        std::fs::write(root.join("v4/package.json"), r#"{"devDependencies": {"tailwindcss": "^4.1.0"}}"#).unwrap();
        std::fs::write(root.join("plain/package.json"), r#"{"devDependencies": {"vite": "^7.0.0"}}"#).unwrap();
        for lang in
            ["html", "css", "javascript", "javascriptreact", "typescript", "typescriptreact", "vue", "svelte", "astro"]
        {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            // Last: the language's own servers answer hover first.
            let tailwind = cfg.language_servers.last().unwrap();
            assert_eq!(tailwind.name, "tailwindcss-language-server", "{lang}");
            assert_eq!(tailwind.args, ["--stdio"], "{lang}");
            assert!(tailwind.require_root_marker && !tailwind.fallback, "{lang}");
            let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &tailwind.root_markers);
            assert_eq!(served("v3/src/app.css"), Some(root.join("v3")), "{lang}");
            assert_eq!(served("v4/src/app.css"), Some(root.join("v4")), "{lang}");
            assert_eq!(served("plain/src/app.css"), None, "{lang}: package.json without tailwindcss");
        }
    }

    #[test]
    fn sourcekit_lsp_serves_xcode_projects() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["App/App.xcodeproj", "Suite/Suite.xcworkspace", "Bsp/.bsp", "Plain/Sources"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        let cfg = reg.get(&LanguageId::new("swift")).unwrap();
        let sourcekit = cfg.language_servers.iter().find(|s| s.name == "sourcekit-lsp").unwrap();
        let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &sourcekit.root_markers);
        assert_eq!(served("App/Sources/View.swift"), Some(root.join("App")));
        assert_eq!(served("Suite/Sources/View.swift"), Some(root.join("Suite")));
        assert_eq!(served("Bsp/View.swift"), Some(root.join("Bsp")));
        assert_eq!(served("Plain/Sources/View.swift"), None);
    }

    #[test]
    fn stylelint_serves_style_sheets_only_below_its_config() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["apps/web/src", "apps/admin/src", "apps/api"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("apps/web/stylelint.config.mjs"), "export default {};").unwrap();
        std::fs::write(root.join("apps/admin/package.json"), r#"{"stylelint": {"extends": []}}"#).unwrap();
        std::fs::write(root.join("apps/api/package.json"), r#"{"name": "api"}"#).unwrap();
        for lang in ["css", "scss", "less"] {
            let cfg = reg.get(&LanguageId::new(lang)).unwrap();
            let stylelint = cfg.language_servers.iter().find(|s| s.name == "stylelint").unwrap();
            assert_eq!(stylelint.command, "stylelint-language-server", "{lang}");
            assert!(stylelint.require_root_marker && !stylelint.fallback, "{lang}");
            assert_eq!(stylelint.features, ["code-action", "diagnostics"], "{lang}");
            // The server lints only the languages in `validate` (CSS alone by default).
            let validate = stylelint.settings.as_ref().unwrap().get("validate").unwrap();
            assert_eq!(validate, &serde_json::json!(["css", "scss", "less"]), "{lang}");
            let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &stylelint.root_markers);
            assert_eq!(served("apps/web/src/app.css"), Some(root.join("apps/web")), "{lang}");
            assert_eq!(served("apps/admin/src/app.css"), Some(root.join("apps/admin")), "{lang}");
            assert_eq!(served("apps/api/app.css"), None, "{lang}: package.json without stylelint");
        }
    }

    #[test]
    fn laravel_lsp_serves_php_files_only_below_artisan() {
        let reg = reg();
        let cfg = reg.get(&LanguageId::new("php")).unwrap();
        let names: Vec<&str> = cfg.language_servers.iter().map(|s| s.name.as_str()).collect();
        // After the fallback: hover, rename and symbols stay with Intelephense.
        assert_eq!(names, ["intelephense", "phpantom", "phpactor", "phoxite", "devsense-php-ls", "laravel-lsp"]);
        // Intelephense itself suggests `$parameter_bag` for a property or promoted parameter.
        let options = serde_json::to_value(&cfg.language_servers[0].initialization_options).unwrap();
        assert_eq!(options["completion"]["propertyCase"], "camel");
        let phpantom = &cfg.language_servers[1];
        assert!(phpantom.fallback && phpantom.args.is_empty());
        assert_eq!(phpantom.command, "phpantom_lsp");
        // Phoxite answers the Laravel strings itself.
        let phoxite = cfg.language_servers.iter().find(|s| s.name == "phoxite").unwrap();
        assert!(phoxite.fallback && phoxite.replaces == ["laravel-lsp"]);
        // DEVSENSE runs without Node or PHP of its own (the npm launcher needs Node) and
        // answers the Laravel strings itself. https://docs.devsense.com/other/lsp/docs/
        let devsense = cfg.language_servers.iter().find(|s| s.name == "devsense-php-ls").unwrap();
        assert!(devsense.fallback && devsense.replaces == ["laravel-lsp"]);
        assert_eq!(devsense.command.as_str(), "devsense-php-ls");
        assert_eq!(devsense.install_hint.as_deref(), Some("npm i -g devsense-php-ls"));
        let lsp = cfg.language_servers.iter().find(|s| s.name == "laravel-lsp").unwrap();
        assert_eq!(lsp.command.as_str(), "laravel-lsp");
        // Its `lsp` command takes no options and speaks over stdio; `--stdio` stops it at startup.
        assert!(lsp.args.is_empty(), "{:?}", lsp.args);
        assert!(lsp.require_root_marker && !lsp.fallback);
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["shop", "lib"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("shop/artisan"), "").unwrap();
        let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &lsp.root_markers);
        assert_eq!(served("shop/app/Models/Order.php"), Some(root.join("shop")));
        assert_eq!(served("lib/src/Parser.php"), None);
    }

    #[test]
    fn a_blade_view_is_served_by_the_php_servers_which_know_it_as_php() {
        let reg = reg();
        let (php, blade) = (LanguageId::new("php"), LanguageId::new("blade"));
        let detect = |path: &str| reg.detect(Path::new(path), None);
        assert_eq!(detect("resources/views/orders/show.blade.php"), blade);
        assert_eq!(detect("resources/views/orders/SHOW.BLADE.PHP"), blade);
        assert_eq!(detect("app/Models/Blade.php"), php);
        // The same servers, defined the same way, so each runs once for both languages.
        let strip = |language: &LanguageId| -> Vec<crate::LanguageServerConfig> {
            let mut servers = reg.get(language).unwrap().language_servers;
            for server in &mut servers {
                server.language_id = None;
                server.install_hint = None;
            }
            servers
        };
        assert_eq!(strip(&blade), strip(&php));
        for server in reg.get(&blade).unwrap().language_servers {
            // Phoxite has Blade support of its own; the others read the view as PHP, as before.
            let told = if server.name == "phoxite" { "blade" } else { "php" };
            assert_eq!(reg.server_language_id(&blade, &server.name), told, "{}", server.name);
            assert_eq!(reg.server_language_id(&php, &server.name), "php", "{}", server.name);
        }
        assert_eq!(reg.server_language_id(&blade, "a-server-of-the-user"), "blade");
    }

    #[test]
    fn phoxite_reads_templates_env_and_translation_files_where_it_serves_php() {
        let reg = reg();
        let php = reg.get(&LanguageId::new("php")).unwrap();
        let of_php = php.language_servers.iter().find(|s| s.name == "phoxite").unwrap();
        for (language, files) in [("twig", &[][..]), ("dotenv", &[][..]), ("json", &["**/lang/**/*.json"][..])] {
            let cfg = reg.get(&LanguageId::new(language)).unwrap();
            let phoxite = cfg.language_servers.iter().find(|s| s.name == "phoxite").unwrap();
            assert_eq!(phoxite.joins.as_deref(), Some("php"), "{language}");
            assert_eq!(phoxite.files, files, "{language}");
            // The same program and roots as PHP's, so one process serves them all.
            assert_eq!(
                (&phoxite.command, &phoxite.args, &phoxite.root_markers),
                (&of_php.command, &of_php.args, &of_php.root_markers),
                "{language}"
            );
            assert_eq!(reg.server_language_id(&cfg.id, "phoxite"), language);
        }
        // No other language starts a PHP server.
        for lang in reg.all() {
            for server in lang.language_servers.iter().filter(|s| s.joins.as_deref() == Some("php")) {
                assert!(["phoxite", "phpantom"].contains(&server.name.as_str()), "{}: {}", lang.id, server.name);
            }
        }
        assert!(php.language_servers.iter().all(|s| s.joins.is_none() && s.files.is_empty()));
    }

    #[test]
    fn java_analyzer_reads_spring_configuration_where_it_serves_java() {
        let reg = reg();
        let server = |language: &str| {
            let cfg = reg.get(&LanguageId::new(language)).unwrap();
            cfg.language_servers.into_iter().find(|s| s.name == "java-analyzer").unwrap()
        };
        let (of_yaml, of_java) = (server("yaml"), server("java"));
        assert_eq!(of_yaml.joins.as_deref(), Some("java"));
        // The same program and roots as Java's, so one process serves both.
        assert_eq!(
            (&of_yaml.command, &of_yaml.args, &of_yaml.root_markers),
            (&of_java.command, &of_java.args, &of_java.root_markers)
        );
    }

    #[test]
    fn phpantom_reads_templates_and_configuration_where_it_serves_php() {
        let reg = reg();
        let php = reg.get(&LanguageId::new("php")).unwrap();
        let of_php = php.language_servers.iter().find(|s| s.name == "phpantom").unwrap();
        // It answers the Laravel strings itself.
        assert_eq!(of_php.replaces, ["laravel-lsp"]);
        // Only the XML it reads: an SVG would be parsed as PHP.
        let xml = &["**/*.xml", "**/*.xlf", "**/*.xliff"][..];
        for (language, files) in [("twig", &[][..]), ("yaml", &[][..]), ("xml", xml)] {
            let cfg = reg.get(&LanguageId::new(language)).unwrap();
            let phpantom = cfg.language_servers.iter().find(|s| s.name == "phpantom").unwrap();
            assert_eq!(phpantom.joins.as_deref(), Some("php"), "{language}");
            assert_eq!(phpantom.files, files, "{language}");
            assert_eq!(
                (&phpantom.command, &phpantom.args, &phpantom.root_markers),
                (&of_php.command, &of_php.args, &of_php.root_markers),
                "{language}"
            );
        }
        let blade = reg.get(&LanguageId::new("blade")).unwrap();
        let of_blade = blade.language_servers.iter().find(|s| s.name == "phpantom").unwrap();
        assert_eq!((&of_blade.root_markers, &of_blade.replaces), (&of_php.root_markers, &of_php.replaces));
    }

    #[test]
    fn pylsp_adds_only_rope_refactorings_to_python() {
        let reg = reg();
        let cfg = reg.get(&LanguageId::new("python")).unwrap();
        let pylsp = cfg.language_servers.iter().find(|s| s.name == "pylsp").unwrap();
        assert!(!pylsp.fallback && !pylsp.require_root_marker);
        assert_eq!(pylsp.features, ["code-action"]);
        assert_eq!(pylsp.code_action_kinds, ["refactor"]);
        let plugins = pylsp.initialization_options.as_ref().unwrap()["pylsp"]["plugins"].as_table().unwrap();
        assert_eq!(plugins["jedi_completion"]["enabled"].as_bool(), Some(false));
        assert!(plugins.values().all(|p| p["enabled"].as_bool() == Some(false)));
    }

    #[test]
    fn ruff_serves_python_files_only_below_its_config() {
        let reg = reg();
        let cfg = reg.get(&LanguageId::new("python")).unwrap();
        let names: Vec<&str> = cfg.language_servers.iter().map(|s| s.name.as_str()).collect();
        // After the fallbacks: hover, rename and symbols stay with the type checker.
        assert_eq!(names, ["basedpyright", "pyright", "ty", "pyrefly", "ruff", "pylsp"]);
        let ruff = cfg.language_servers.iter().find(|s| s.name == "ruff").unwrap();
        assert_eq!((ruff.command.as_str(), ruff.args.as_slice()), ("ruff", ["server".to_string()].as_slice()));
        assert!(ruff.require_root_marker && !ruff.fallback);
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["lint", "dot", "pyproject", "plain"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("lint/ruff.toml"), "").unwrap();
        std::fs::write(root.join("dot/.ruff.toml"), "").unwrap();
        std::fs::write(root.join("pyproject/pyproject.toml"), "[tool.ruff]\nline-length = 100\n").unwrap();
        std::fs::write(root.join("plain/pyproject.toml"), "[project]\nname = \"plain\"\n").unwrap();
        let served = |file: &str| crate::marked_root(Some(root), &root.join(file), &ruff.root_markers);
        for dir in ["lint", "dot", "pyproject"] {
            assert_eq!(served(&format!("{dir}/pkg/main.py")), Some(root.join(dir)), "{dir}");
        }
        assert_eq!(served("plain/main.py"), None);
    }

    #[test]
    fn angular_projects_use_framework_modes() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mode = |lang: &str, file: &str| reg.framework_ui_mode(&LanguageId::new(lang), &root.join(file), Some(root));
        std::fs::create_dir_all(root.join("apps/web/node_modules/@angular/core")).unwrap();
        std::fs::create_dir_all(root.join("apps/admin")).unwrap();
        std::fs::write(root.join("apps/admin/angular.json"), "{}").unwrap();
        assert_eq!(mode("html", "apps/web/src/app/app.html").as_deref(), Some("Angular Template"));
        assert_eq!(mode("html", "apps/admin/src/index.html").as_deref(), Some("Angular Template"));
        assert_eq!(mode("html", "docs/index.html"), None);
        for file in ["apps/web/src/app/app.ts", "apps/admin/src/app.mts", "apps/admin/src/app.cts"] {
            assert_eq!(mode("typescript", file).as_deref(), Some("Angular TypeScript"), "{file}");
        }
        assert_eq!(mode("typescript", "docs/example.ts"), None);
        assert_eq!(mode("javascript", "apps/web/src/app/app.js"), None);
        assert_eq!(mode("typescriptreact", "apps/web/src/app/app.tsx"), None);
        assert!(reg.is_framework_marker(&root.join("apps/admin/angular.json")));
        assert!(!reg.is_framework_marker(&root.join("apps/admin/package.json")));
    }

    #[test]
    fn spring_template_folders_make_html_thymeleaf() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mode = |file: &str| reg.framework_ui_mode(&LanguageId::new("html"), &root.join(file), Some(root));
        std::fs::create_dir_all(root.join("web/src/main/resources/templates/fragments")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        for file in
            ["web/src/main/resources/templates/index.html", "web/src/main/resources/templates/fragments/nav.html"]
        {
            assert_eq!(mode(file).as_deref(), Some("Thymeleaf"), "{file}");
        }
        assert_eq!(mode("docs/index.html"), None);
        assert!(reg.is_framework_marker(&root.join("web/src/main/resources/templates")));
    }

    #[test]
    fn django_projects_make_html_in_templates_folders_templates() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let detect = |file: &str| reg.detect(&root.join(file), None).as_str().to_owned();
        std::fs::create_dir_all(root.join("src/orders/templates/orders/email")).unwrap();
        std::fs::create_dir_all(root.join("site/templates")).unwrap();
        std::fs::write(root.join("src/manage.py"), "").unwrap();
        assert_eq!(detect("src/orders/templates/orders/detail.html"), "django-html");
        assert_eq!(detect("src/orders/templates/orders/email/body.TXT"), "django-html");
        assert_eq!(detect("src/templates/base.html"), "django-html");
        assert_eq!(detect("src/orders/templates/orders/data.json"), "json");
        assert_eq!(detect("src/orders/static/orders/page.html"), "html");
        // No `manage.py` above this `templates` folder.
        assert_eq!(detect("site/templates/index.html"), "html");
        assert_eq!(detect("page.djhtml"), "django-html");
        assert!(reg.is_framework_marker(&root.join("src/manage.py")));
    }

    #[test]
    fn html_in_templates_of_a_jinja_project_is_jinja_html() {
        let registry = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let detect = |rel: &str| registry.detect(&root.join(rel), None).as_str().to_owned();
        for dir in ["web/app/templates/auth", "web/static", "other/templates", "site/templates"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        assert_eq!(detect("web/app/templates/index.html"), "html");
        std::fs::write(root.join("web/pyproject.toml"), "[project]\ndependencies = [\"flask>=3\"]\n").unwrap();
        assert!(registry.is_framework_marker(&root.join("web/pyproject.toml")));
        assert_eq!(detect("web/app/templates/index.html"), "jinja-html");
        assert_eq!(detect("web/app/templates/auth/login.HTML"), "jinja-html");
        // Only HTML under `templates`, only below the project that declares the package.
        assert_eq!(detect("web/static/index.html"), "html");
        assert_eq!(detect("web/app/templates/mail.txt"), "plaintext");
        assert_eq!(detect("other/templates/index.html"), "html");
        assert!(registry.is_content_marker(&root.join("web/pyproject.toml")));
        assert!(!registry.is_content_marker(&root.join("web/manage.py")));
        // `.htm` is left alone, as by Django's rule.
        assert_eq!(detect("web/app/templates/old.htm"), "html");
        // A Django project, with or without manage.py above, keeps its templates.
        std::fs::write(root.join("site/requirements.txt"), "django\njinja2\n").unwrap();
        assert_eq!(detect("site/templates/index.html"), "html");
        std::fs::write(root.join("site/manage.py"), "").unwrap();
        assert_eq!(detect("site/templates/index.html"), "django-html");
        assert_eq!(detect("site/templates/old.htm"), "html");
    }

    #[test]
    fn jinja_rule_stops_at_the_nearest_project() {
        let registry = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let detect = |rel: &str| registry.detect(&root.join(rel), None).as_str().to_owned();
        for dir in ["web/src/templates", "lib/templates", "repo/.git", "repo/templates", "api/templates"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("requirements.txt"), "fastapi\n").unwrap();
        assert_eq!(detect("api/templates/a.html"), "jinja-html");
        // An Angular or other JavaScript package, and another repository, are not the Python project.
        std::fs::write(root.join("web/package.json"), "{}").unwrap();
        assert_eq!(detect("web/src/templates/x.component.html"), "html");
        assert_eq!(detect("repo/templates/a.html"), "html");
        // A nearer Django declaration (a reusable app) wins over the root's.
        std::fs::write(root.join("lib/pyproject.toml"), "[project]\ndependencies = [\"django\", \"jinja2\"]\n")
            .unwrap();
        assert_eq!(detect("lib/templates/a.html"), "html");
        // The user's association of the extension wins.
        let mut types = FileTypes::default();
        types.associations.insert("django-html".into(), assoc(&["*.html"], &[], &[]));
        registry.set_file_types(types);
        assert_eq!(detect("api/templates/a.html"), "django-html");
    }

    #[test]
    fn jinja_templates_are_html_only_by_inner_extension() {
        let reg = reg();
        let detect = |file: &str| reg.detect(Path::new(file), None).as_str().to_owned();
        assert_eq!(detect("templates/base.jinja"), "jinja");
        assert_eq!(detect("roles/web/templates/nginx.conf.J2"), "jinja");
        assert_eq!(detect("templates/values.yaml.j2"), "jinja");
        assert_eq!(detect("templates/page.html.jinja2"), "jinja-html");
        assert_eq!(detect("templates/page.HTML.j2"), "jinja-html");
        assert_eq!(detect("templates/mail.htm.jinja"), "jinja-html");
        // The HTML and Tailwind servers only serve the HTML ones.
        let servers = |id: &str| reg.get(&LanguageId::new(id)).unwrap().language_servers.len();
        assert_eq!((servers("jinja"), servers("jinja-html")), (0, 2));
    }

    #[test]
    fn helm_charts_make_yaml_and_notes_in_templates_folders_helm_templates() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let detect = |file: &str| reg.detect(&root.join(file), None).as_str().to_owned();
        std::fs::create_dir_all(root.join("charts/podinfo/templates/tests")).unwrap();
        std::fs::create_dir_all(root.join("k8s/templates")).unwrap();
        std::fs::write(root.join("charts/podinfo/Chart.yaml"), "apiVersion: v2\nname: podinfo\n").unwrap();
        std::fs::write(root.join("manage.py"), "").unwrap();
        for file in [
            "deployment.yaml",
            "tests/connection.yml",
            "_helpers.tpl",
            "NOTES.txt",
            "dashboard.json",
            "config.yaml.gotmpl",
            "config.yaml.go.tmpl",
            "tests/templates/check.YAML",
        ] {
            let path = format!("charts/podinfo/templates/{file}");
            assert_eq!(detect(&path), "helm-template", "{path}");
        }
        for (path, language) in [
            ("charts/podinfo/Chart.yaml", "yaml"),
            ("charts/podinfo/values.yaml", "yaml"),
            ("charts/podinfo/docs/templates/deployment.yaml", "yaml"),
            ("charts/podinfo/docs/templates/_helpers.tpl", "plaintext"),
            ("charts/podinfo/docs/templates/sample.tmpl", "gotmpl"),
            ("charts/podinfo/docs/templates/notes.txt", "django-html"),
            ("k8s/templates/deployment.yaml", "yaml"),
            ("site/index.tpl", "plaintext"),
        ] {
            assert_eq!(detect(path), language, "{path}");
        }
        assert!(reg.is_framework_marker(&root.join("charts/podinfo/Chart.yaml")));
        assert!(reg.is_framework_marker(&root.join("charts/podinfo/Chart.yml")));
    }

    #[test]
    fn standalone_go_templates_are_detected_by_extension() {
        let reg = reg();
        for (path, language) in [
            ("common.gotmpl", "gotmpl"),
            ("email.tmpl", "gotmpl"),
            ("config.go.tmpl", "gotmpl"),
            ("config.GO.TMPL", "gotmpl"),
            ("docker-stack.yaml.tmpl", "gotmpl"),
            ("templates/base.gohtml", "gohtml"),
            ("templates/BASE.GOHTML", "gohtml"),
            ("page.html.gotmpl", "gohtml"),
            ("page.htm.gotmpl", "gohtml"),
            ("page.html.tmpl", "html"),
            ("docker-stack.yaml", "yaml"),
            ("main.go", "go"),
        ] {
            assert_eq!(reg.detect(Path::new(path), None).as_str(), language, "{path}");
        }
        // gopls takes both for Go templates, by the id it knows.
        for language in ["gotmpl", "gohtml"] {
            assert_eq!(reg.server_language_id(&LanguageId::new(language), "gopls"), "gotmpl");
        }
    }

    #[test]
    fn the_django_fixture_has_templates_and_a_page() {
        let reg = reg();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/django-app");
        let detect = |file: &str| reg.detect(&fixture.join(file), None).as_str().to_owned();
        assert_eq!(detect("shop/templates/shop/product_list.html"), "django-html");
        assert_eq!(detect("shop/templates/shop/email/order.txt"), "django-html");
        assert_eq!(detect("pages/promo.html"), "html");
        // No `[debugger]` of its own: `find_config` would take it for debugpy instead of Python's.
        assert!(reg.get(&LanguageId::new("django-html")).unwrap().debugger.is_none());
    }

    /// #4061: the project root is canonical; a template reached under another
    /// spelling of it is still the project's.
    #[test]
    fn templates_spelt_differently_from_the_project_use_framework_modes() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap().join("Develop/shop");
        std::fs::create_dir_all(root.join("node_modules/@angular/core")).unwrap();
        let template = root.join("apps/myapp/src/app/example.component.html");
        std::fs::create_dir_all(template.parent().unwrap()).unwrap();
        std::fs::write(&template, "<button (click)=\"onConfirm()\">Confirm</button>\n").unwrap();
        let mode = |path: &Path| reg.framework_ui_mode(&LanguageId::new("html"), path, Some(&root));
        let links = tempfile::tempdir().unwrap();
        let mut spellings = Vec::new();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&root, links.path().join("shop")).unwrap();
            spellings.push(links.path().join("shop").join(template.strip_prefix(&root).unwrap()));
        }
        // Only on a case-insensitive disk (macOS, Windows): `develop` for `Develop`.
        let lower = PathBuf::from(template.to_string_lossy().replace("Develop", "develop"));
        if lower.exists() {
            spellings.push(lower);
        }
        for path in &spellings {
            assert_eq!(mode(path).as_deref(), Some("Angular Template"), "{}", path.display());
        }
        // Still nothing for files that are elsewhere under every spelling.
        std::fs::create_dir_all(links.path().join("other")).unwrap();
        assert_eq!(mode(&links.path().join("other/index.html")), None);
    }

    #[test]
    fn markers_outside_the_project_do_not_make_angular_templates() {
        let reg = reg();
        let tmp = tempfile::tempdir().unwrap();
        // A stray `~/node_modules/@angular/core` above an unrelated project.
        std::fs::create_dir_all(tmp.path().join("node_modules/@angular/core")).unwrap();
        let project = tmp.path().join("work/site");
        let page = project.join("index.html");
        assert_eq!(reg.framework_ui_mode(&LanguageId::new("html"), &page, Some(&project)), None);
        // Loose files (LightEdit) have no project to stop at.
        let loose = reg.framework_ui_mode(&LanguageId::new("html"), &page, None);
        assert_eq!(loose.as_deref(), Some("Angular Template"));
    }

    #[test]
    fn every_builtin_file_is_registered_and_parses() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../languages");
        let on_disk: HashSet<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.strip_suffix(".toml").map(str::to_owned))
            .collect();
        let registered: HashSet<String> = BUILTIN.iter().map(|(n, _)| (*n).to_owned()).collect();
        assert_eq!(on_disk, registered, "languages/*.toml and BUILTIN differ");
        for (name, src) in BUILTIN {
            let cfg = parse(src).unwrap_or_else(|e| panic!("languages/{name}.toml: {e}"));
            assert!(!cfg.name.is_empty(), "{name}: empty name");
            if let Some(re) = &cfg.first_line {
                regex_lite::Regex::new(re).unwrap_or_else(|e| panic!("{name}: bad first-line: {e}"));
            }
            for ls in &cfg.language_servers {
                assert!(!ls.command.is_empty() && ls.install_hint.is_some(), "{name}: {} incomplete", ls.name);
                if let Some(addr) = &ls.connect {
                    assert!(addr.parse::<std::net::SocketAddr>().is_ok(), "{name}: bad connect address {addr}");
                }
            }
            if let Some(d) = &cfg.debugger {
                assert!(matches!(d.transport.as_str(), "stdio" | "tcp"), "{name}: bad transport");
                assert!(d.install_hint.is_some(), "{name}: debugger without install hint");
                if let Some(addr) = &d.connect {
                    assert_eq!(d.transport, "tcp", "{name}: `connect` needs the tcp transport");
                    assert!(addr.parse::<std::net::SocketAddr>().is_ok(), "{name}: bad connect address {addr}");
                }
            }
            if let Some(t) = &cfg.scratch_template {
                assert_eq!(t.matches("$END$").count(), 1, "{name}: scratch-template needs one $END$");
                assert!(!cfg.extensions.is_empty(), "{name}: scratch-template without an extension");
            }
            for ext in &cfg.extensions {
                assert_eq!(ext, &ext.to_ascii_lowercase(), "{name}: extensions must be lower case");
                assert!(!ext.starts_with('.'), "{name}: extension {ext} must not start with a dot");
            }
        }
    }

    #[test]
    fn ids_are_unique() {
        let mut seen = HashSet::new();
        for (name, src) in BUILTIN {
            let cfg = parse(src).unwrap();
            assert!(seen.insert(cfg.id.0.clone()), "duplicate id {} ({name})", cfg.id);
        }
    }

    #[test]
    fn extensions_and_filenames_do_not_collide() {
        let mut exts: HashMap<String, String> = HashMap::new();
        let mut names: HashMap<String, String> = HashMap::new();
        for (_, src) in BUILTIN {
            let cfg = parse(src).unwrap();
            for ext in &cfg.extensions {
                if let Some(other) = exts.insert(ext.clone(), cfg.id.0.clone()) {
                    panic!("extension .{ext} claimed by {other} and {}", cfg.id);
                }
            }
            for n in &cfg.filenames {
                if let Some(other) = names.insert(n.clone(), cfg.id.0.clone()) {
                    panic!("file name {n} claimed by {other} and {}", cfg.id);
                }
            }
        }
    }

    #[test]
    fn ui_modes_exist_in_codemirror_language_data() {
        for (name, src) in BUILTIN {
            let cfg = parse(src).unwrap();
            let framework_modes = cfg.framework_ui_modes.iter().map(|f| &f.ui_mode);
            for mode in cfg.ui_mode.iter().chain(framework_modes) {
                assert!(UI_MODES.contains(&mode.as_str()), "{name}: ui-mode {mode:?} is not a language-data name");
            }
        }
    }

    #[test]
    fn tree_sitter_names_are_bundled() {
        let grammars: HashSet<&str> = crate::Syntax::grammar_names().collect();
        for (name, src) in BUILTIN {
            let cfg = parse(src).unwrap();
            if let Some(ts) = &cfg.tree_sitter {
                assert!(grammars.contains(ts.as_str()), "{name}: tree-sitter grammar {ts:?} is not bundled");
            }
        }
    }

    #[test]
    fn detects_the_catalogue() {
        let reg = reg();
        let cases = [
            ("lib.rs", "rust"),
            ("index.d.ts", "typescript"),
            ("App.tsx", "typescriptreact"),
            ("Index.ets", "arkts"),
            ("a.mjs", "javascript"),
            ("Button.jsx", "javascriptreact"),
            ("stub.pyi", "python"),
            ("main.go", "go"),
            ("go.mod", "go.mod"),
            ("Main.java", "java"),
            ("Main.kt", "kotlin"),
            ("build.gradle.kts", "kotlin"),
            ("build.gradle", "groovy"),
            ("Jenkinsfile", "groovy"),
            ("App.scala", "scala"),
            ("build.sbt", "scala"),
            ("x.c", "c"),
            ("x.h", "c"),
            ("x.hpp", "cpp"),
            ("x.cc", "cpp"),
            ("kernel.cu", "cpp"),
            ("kernel.cuh", "cpp"),
            ("blink.ino", "arduino"),
            ("P.cs", "csharp"),
            ("Views/Home/Index.cshtml", "razor"),
            ("Components/Pages/Counter.razor", "razor"),
            ("V.swift", "swift"),
            ("AppDelegate.m", "objective-c"),
            ("App.entitlements", "xml"),
            ("PrivacyInfo.xcprivacy", "xml"),
            ("Localizable.xcstrings", "json"),
            ("Debug.xcconfig", "xcconfig"),
            ("en.lproj/Localizable.strings", "strings"),
            ("a.rb", "ruby"),
            ("Gemfile", "ruby"),
            ("show.html.erb", "erb"),
            ("index.ejs", "ejs"),
            ("Model.tt", "t4"),
            ("Shared.ttinclude", "t4"),
            ("index.ftl", "freemarker"),
            ("page.ftlh", "freemarker"),
            ("index.php", "php"),
            ("resources/views/welcome.blade.php", "blade"),
            ("templates/base.html.twig", "twig"),
            ("init.lua", "lua"),
            ("main.dart", "dart"),
            ("build.zig", "zig"),
            ("main.odin", "odin"),
            ("main.gleam", "gleam"),
            ("config.fish", "fish"),
            ("Application.cfc", "cfml"),
            ("index.cfm", "cfml"),
            ("tasks.cfs", "cfscript"),
            ("mix.exs", "elixir"),
            ("Main.hs", "haskell"),
            ("a.ml", "ocaml"),
            ("a.mli", "ocaml.interface"),
            ("Program.fs", "fsharp"),
            ("build.fsx", "fsharp"),
            ("Library.fsi", "fsharp.signature"),
            ("analysis.R", "r"),
            ("a.jl", "julia"),
            ("deploy.sh", "shellscript"),
            (".zshrc", "shellscript"),
            ("Build.ps1", "powershell"),
            ("build.bat", "bat"),
            ("run.cmd", "bat"),
            ("schema.sql", "sql"),
            ("api.http", "http"),
            ("api.rest", "http"),
            ("index.html", "html"),
            ("a.css", "css"),
            ("a.scss", "scss"),
            ("a.less", "less"),
            ("App.vue", "vue"),
            ("App.svelte", "svelte"),
            ("index.jsp", "jsp"),
            ("grails-app/views/book/show.gsp", "gsp"),
            ("WEB-INF/tags/card.tag", "jsp"),
            ("index.astro", "astro"),
            ("package.json", "json"),
            ("tsconfig.json", "jsonc"),
            ("tsconfig.app.json", "jsonc"),
            ("Assets/Core/Game.asmdef", "jsonc"),
            ("Assets/Ref.asmref", "jsonc"),
            ("ci.yml", "yaml"),
            ("Cargo.toml", "toml"),
            ("Cargo.lock", "toml"),
            ("pom.xml", "xml"),
            ("Views/MainWindow.axaml", "axaml"),
            ("MainWindow.xaml", "xml"),
            ("README.md", "markdown"),
            ("Intro.mdx", "mdx"),
            ("Dockerfile", "dockerfile"),
            ("Dockerfile.dev", "dockerfile"),
            ("Makefile", "makefile"),
            ("rules.mk", "makefile"),
            ("CMakeLists.txt", "cmake"),
            ("api.proto", "proto"),
            ("schema.graphql", "graphql"),
            ("checkout.feature", "gherkin"),
            ("schema.prisma", "prisma"),
            ("main.tf", "terraform"),
            ("prod.tfvars", "terraform-vars"),
            ("network.tfcomponent.hcl", "terraform-stack"),
            ("prod.tfdeploy.hcl", "terraform-deploy"),
            ("tests/web.tftest.hcl", "terraform-test"),
            ("tests/aws.tfmock.hcl", "terraform-mock"),
            ("find.tfquery.hcl", "terraform-search"),
            ("job.nomad", "hcl"),
            ("terragrunt.hcl", "hcl"),
            ("tfcomponent.hcl", "hcl"),
            ("flake.nix", "nix"),
            ("setup.cfg", "ini"),
            ("app.properties", "properties"),
            (".env", "dotenv"),
            (".env.local", "dotenv"),
            (".gitignore", "ignore"),
            (".worktreeinclude", "ignore"),
            ("Dockerfile.dockerignore", "ignore"),
            ("Dockerfile.dev.dockerignore", "ignore"),
            ("api.Dockerfile.dockerignore", "ignore"),
            ("Containerfile.dockerignore", "ignore"),
            ("Dockerfile.containerignore", "ignore"),
            ("Containerfile.dev.containerignore", "ignore"),
            ("Dockerfile.ignore", "dockerfile"),
            (".gitattributes", "gitattributes"),
            ("server.log", "log"),
            ("player.gd", "gdscript"),
            ("main.tscn", "godot-resource"),
            ("theme.tres", "godot-resource"),
            ("project.godot", "godot-resource"),
            ("icon.svg.import", "godot-resource"),
            ("export_presets.cfg", "godot-resource"),
            ("water.gdshader", "gdshader"),
            ("Unlit.shader", "shaderlab"),
            ("Lighting.hlsl", "hlsl"),
            ("UnityCG.cginc", "hlsl"),
            ("Blur.compute", "hlsl"),
            ("Assets/Scenes/Main.unity", "unity-yaml"),
            ("Assets/Data/Hero.asset", "unity-yaml"),
            ("Assets/Prefabs/Player.prefab", "unity-yaml"),
            ("Assets/UI/Theme.mat", "unity-yaml"),
            ("Assets/Anim/Idle.anim", "unity-yaml"),
            ("Assets/Anim/Idle.controller", "unity-yaml"),
            ("Assets/Anim/Idle.overrideController", "unity-yaml"),
            ("app-window.slint", "slint"),
            ("notes.txt", "plaintext"),
        ];
        for (path, id) in cases {
            assert_eq!(detect(&reg, path), id, "{path}");
        }
    }

    #[test]
    fn filenames_globs_and_extensions_are_case_insensitive() {
        let reg = reg();
        for (path, id) in [
            ("site.yml", "yaml"),
            ("SITE.YML", "yaml"),
            ("daemon.json", "json"),
            ("DAEMON.JSON", "json"),
            ("app.service", "ini"),
            ("APP.SERVICE", "ini"),
            ("config.toml", "toml"),
            ("Cargo.lock", "toml"),
            ("cargo.lock", "toml"),
            (".gitconfig", "ini"),
            (".GITCONFIG", "ini"),
            ("index.d.ts", "typescript"),
            ("INDEX.D.TS", "typescript"),
            ("page.html.tmpl", "html"),
            ("PAGE.HTML.TMPL", "html"),
            ("Dockerfile.dev", "dockerfile"),
            ("dockerfile.DEV", "dockerfile"),
        ] {
            assert_eq!(detect(&reg, path), id, "{path}");
        }
        let names = reg.name_classifier();
        assert_eq!(names.detect_name("site.yml").map(|id| id.as_str()), Some("yaml"));
        assert_eq!(names.detect_name("CARGO.LOCK").map(|id| id.as_str()), Some("toml"));
        assert_eq!(names.detect_name("foo.unknown"), None);
        assert_eq!(names.detect_name("notes.txt").map(|id| id.as_str()), Some("plaintext"));
    }

    #[test]
    fn user_file_types_override_builtin_filenames_case_insensitively() {
        let reg = reg().fork();
        let mut ft = FileTypes::default();
        ft.associations.insert("python".into(), assoc(&["cargo.lock"], &[], &[]));
        assert!(reg.set_file_types(ft));
        for name in ["Cargo.lock", "cargo.lock", "CARGO.LOCK"] {
            assert_eq!(detect(&reg, name), "python", "{name}");
        }
    }

    #[test]
    fn plugin_filenames_cannot_take_over_builtins_in_another_case() {
        let plugins = crate::PluginLanguages::new();
        let cfg = parse(
            "id = \"plug\"\nname = \"Plug\"\nfilenames = [\"cargo.lock\", \"PLUGFILE\", \"Dockerfile.dev\"]\nextensions = [\"RS\"]\n",
        )
        .unwrap();
        let _handle = plugins.add("plug".into(), cfg);
        let reg = reg();
        reg.attach_plugins(plugins);
        assert_eq!(detect(&reg, "Cargo.lock"), "toml");
        assert_eq!(detect(&reg, "cargo.lock"), "toml");
        assert_eq!(detect(&reg, "Dockerfile.dev"), "dockerfile");
        assert_eq!(detect(&reg, "PLUGFILE"), "plug");
        assert_eq!(detect(&reg, "plugfile"), "plug");
        assert_eq!(detect(&reg, "x.rs"), "rust");
        assert_eq!(detect(&reg, "x.RS"), "rust");
    }

    #[test]
    fn avalonia_xaml_is_xml_with_its_own_server() {
        let reg = reg();
        let axaml = reg.get(&LanguageId::new("axaml")).unwrap();
        assert_eq!(axaml.tree_sitter.as_deref(), Some("xml"));
        assert_eq!(axaml.ui_mode.as_deref(), Some("XML"));
        let servers: Vec<_> = axaml.language_servers.iter().map(|s| (s.name.as_str(), s.fallback)).collect();
        assert_eq!(servers, [("axsg-lsp", false), ("lemminx", true)]);
    }

    #[test]
    fn gdscript_definition() {
        let reg = reg();
        let gd = reg.get(&LanguageId::new("gdscript")).unwrap();
        assert_eq!(gd.line_comment.as_deref(), Some("#"));
        let indent = gd.indent.unwrap();
        assert!(!indent.insert_spaces, "Godot indents with tabs");
        assert_eq!(gd.tree_sitter.as_deref(), Some("gdscript"));
        let ls = &gd.language_servers[0];
        assert_eq!((ls.name.as_str(), ls.command.as_str()), ("godot", "godot"));
        assert_eq!(ls.connect.as_deref(), Some("127.0.0.1:6005"));
        assert_eq!(ls.root_markers, ["project.godot"]);
        assert!(ls.args.iter().any(|a| a == "${port}") && ls.args.iter().any(|a| a == "${root}"));
        let dbg = gd.debugger.as_ref().unwrap();
        assert_eq!((dbg.adapter.as_str(), dbg.transport.as_str()), ("godot", "tcp"));
        assert_eq!(dbg.connect.as_deref(), Some("127.0.0.1:6006"));
        assert!(dbg.args.iter().any(|a| a == "--dap-port"));
        let res = reg.get(&LanguageId::new("godot-resource")).unwrap();
        assert_eq!(res.line_comment.as_deref(), Some(";"));
    }

    #[test]
    fn powershell_starts_from_bundle_or_module_directory() {
        let reg = reg();
        let server = &reg.get(&LanguageId::new("powershell")).unwrap().language_servers[0];
        assert_eq!(server.requires_env, ["PSES_BUNDLE_PATH"]);
        let (script, flags) = server.args.split_last().unwrap();
        assert_eq!(flags, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
        // Keep the script a single argument without embedded Windows command-line quotes.
        assert!(!script.contains('"'));

        let tmp = tempfile::tempdir().unwrap();
        let bundle = tmp.path().join("PSES [test] & tools");
        let module = bundle.join("PowerShellEditorServices");
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(
            module.join("Start-EditorServices.ps1"),
            "param($BundledModulesPath, [switch]$Stdio)\nif ($Stdio) { $BundledModulesPath }",
        )
        .unwrap();
        for path in [&bundle, &module] {
            let result =
                std::process::Command::new(&server.command).args(&server.args).env("PSES_BUNDLE_PATH", path).output();
            let output = match result {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return, // PowerShell is optional.
                other => other.unwrap(),
            };
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            // PowerShell may expand a short Windows temp path (e.g. RUNNER~1).
            let reported = String::from_utf8_lossy(&output.stdout);
            assert_eq!(std::fs::canonicalize(reported.trim()).unwrap(), bundle.canonicalize().unwrap());
        }
    }

    #[test]
    fn go_enables_semantic_tokens_when_the_server_initializes() {
        let reg = reg();
        let go = reg.get(&LanguageId::new("go")).unwrap();
        assert_eq!(
            go.language_servers[0]
                .initialization_options
                .as_ref()
                .and_then(|options| options.get("semanticTokens"))
                .and_then(toml::Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn indented_sass_has_its_own_server() {
        let reg = reg();
        let names = |lang: &str| -> Vec<String> {
            reg.get(&LanguageId::new(lang)).unwrap().language_servers.iter().map(|s| s.name.clone()).collect()
        };
        assert_eq!(names("sass"), ["some-sass-language-server"]);
        let sass = &reg.get(&LanguageId::new("sass")).unwrap().language_servers[0];
        assert_eq!(sass.settings.as_ref().and_then(|s| s.get("somesass")), Some(&serde_json::json!({})));
        for lang in ["scss", "css", "less"] {
            let names = names(lang);
            assert_eq!(names[0], "vscode-css-language-server", "{lang}");
            assert!(!names.iter().any(|n| n == "some-sass-language-server"), "{lang}");
        }
    }

    #[test]
    fn astro_server_leaves_typescript_sdk_resolution_to_the_launcher() {
        let reg = reg();
        let ls = &reg.get(&LanguageId::new("astro")).unwrap().language_servers[0];
        let tsdk = ls.initialization_options.as_ref().and_then(|o| o.get("typescript")?.get("tsdk")?.as_str());
        assert_eq!(tsdk, None);
    }

    #[test]
    fn detects_shebangs() {
        let reg = reg();
        let cases = [
            ("#!/bin/bash", "shellscript"),
            ("#!/usr/bin/env zsh", "shellscript"),
            ("#!/bin/sh -e", "shellscript"),
            ("#!/usr/bin/env fish", "fish"),
            ("#!/usr/bin/env node", "javascript"),
            ("#!/usr/bin/env ruby", "ruby"),
            ("#!/usr/bin/perl -w", "perl"),
            ("<?php", "php"),
            ("<?xml version=\"1.0\"?>", "xml"),
            ("<!DOCTYPE html>", "html"),
        ];
        for (line, id) in cases {
            assert_eq!(reg.detect(Path::new("noext"), Some(line)).as_str(), id, "{line}");
        }
    }

    #[test]
    fn wildcard_matching() {
        assert!(wildcard_match("Dockerfile.*", "Dockerfile.dev"));
        assert!(!wildcard_match("Dockerfile.*", "Dockerfile"));
        assert!(wildcard_match("tsconfig.*.json", "tsconfig.base.json"));
        assert!(!wildcard_match("tsconfig.*.json", "tsconfig.json"));
        assert!(wildcard_match("*.Dockerfile", "web.Dockerfile"));
        assert!(wildcard_match("a*b*c", "aXbYc"));
        assert!(!wildcard_match("a*b*c", "aXcYb"));
        assert!(wildcard_match("file?.txt", "file1.txt"));
        assert!(!wildcard_match("file?.txt", "file.txt"));
        assert!(wildcard_match("*", ""));
        assert!(wildcard_match("a**", "abc"));
        assert!(wildcard_match("file?.txt", "fileé.txt"));
        assert!(!wildcard_match("file??.txt", "fileé.txt"));
        assert!(wildcard_match("é.*", "é.dev"));
        assert!(!wildcard_match("é.*", "e.dev"));
        assert!(!wildcard_match("a??c", "aéc"));
        assert!(wildcard_match("a?c", "aéc"));
    }

    fn assoc(patterns: &[&str], removed: &[&str], hashbangs: &[&str]) -> FileTypeAssociation {
        let v = |xs: &[&str]| xs.iter().map(|s| (*s).to_owned()).collect();
        FileTypeAssociation { patterns: v(patterns), removed_patterns: v(removed), hashbangs: v(hashbangs) }
    }

    #[test]
    fn user_file_types_add_remove_and_win() {
        let reg = reg();
        let mut ft = FileTypes::default();
        ft.associations
            .insert("python".into(), assoc(&["*.foo", "Pipfile.lock", "build_*.cfg", "*.LOG"], &[], &["mypy"]));
        ft.associations.insert("groovy".into(), assoc(&[], &["Jenkinsfile"], &[]));
        ft.associations.insert("shellscript".into(), assoc(&["Jenkinsfile"], &[], &[]));
        ft.associations.insert("rust".into(), assoc(&[], &["*.rs"], &[]));
        assert!(reg.set_file_types(ft.clone()));
        assert!(!reg.set_file_types(ft), "unchanged file types report no change");
        assert_eq!(detect(&reg, "a/x.foo"), "python");
        assert_eq!(detect(&reg, "x.FOO"), "python");
        assert_eq!(detect(&reg, "Pipfile.lock"), "python");
        assert_eq!(detect(&reg, "pipfile.LOCK"), "python");
        assert_eq!(detect(&reg, "build_dev.cfg"), "python");
        assert_eq!(detect(&reg, "BUILD_DEV.CFG"), "python");
        assert_eq!(detect(&reg, "setup.cfg"), "ini");
        assert_eq!(detect(&reg, "server.log"), "python", "a user extension overrides a built-in one");
        assert_eq!(detect(&reg, "Jenkinsfile"), "shellscript");
        assert_eq!(detect(&reg, "main.rs"), "plaintext");
        assert_eq!(reg.detect(Path::new("tool"), Some("#!/usr/bin/env mypy --strict")).as_str(), "python");
        assert_eq!(reg.detect(Path::new("tool"), Some("#!/usr/bin/env mypyc")).as_str(), "plaintext");
        reg.set_file_types(FileTypes::default());
        assert_eq!(detect(&reg, "main.rs"), "rust");
        assert_eq!(detect(&reg, "x.foo"), "plaintext");
    }

    #[test]
    fn a_custom_file_type_is_a_language_while_it_is_defined() {
        let reg = reg().fork();
        let custom = |start: &str, end: &str| CustomFileType {
            name: "Acme rules".into(),
            line_comment: " ;; ".into(),
            block_comment_start: start.into(),
            block_comment_end: end.into(),
            ..Default::default()
        };
        let mut files = FileSettings {
            file_types: [("custom-acme".to_owned(), assoc(&["*.acme", "Rulefile", "*.toml"], &[], &["acme"]))].into(),
            custom_file_types: [
                ("custom-acme".to_owned(), custom("(*", "*)")),
                ("rust".to_owned(), custom("", "")),
                ("custom-half".to_owned(), custom("<!", " ")),
            ]
            .into(),
            file_type_overrides: [("notes.txt".to_owned(), "custom-acme".to_owned())].into(),
            ..Default::default()
        };
        let apply =
            |files: &FileSettings| reg.set_file_types(FileTypes::from_settings(files, Some(Path::new("/proj"))));
        assert!(apply(&files));
        for path in ["a/x.acme", "Rulefile", "Cargo.toml", "/proj/notes.txt"] {
            assert_eq!(detect(&reg, path), "custom-acme", "{path}");
        }
        assert_eq!(reg.detect(Path::new("run"), Some("#!/usr/bin/env acme")).as_str(), "custom-acme");
        let acme = reg.get(&LanguageId::new("custom-acme")).unwrap();
        assert_eq!((acme.name.as_str(), acme.line_comment.as_deref()), ("Acme rules", Some(";;")));
        assert_eq!(acme.block_comment, Some(("(*".into(), "*)".into())));
        assert_eq!(
            reg.get(&LanguageId::new("custom-half")).unwrap().block_comment,
            None,
            "one delimiter is not enough"
        );
        assert_eq!(reg.get(&LanguageId::new("rust")).unwrap().name, "Rust", "a definition's id is not taken over");

        files.custom_file_types.clear();
        assert!(apply(&files));
        assert!(reg.get(&LanguageId::new("custom-acme")).is_none());
        assert_eq!(detect(&reg, "x.acme"), "plaintext");
        assert_eq!(detect(&reg, "Cargo.toml"), "toml");
        assert_eq!(detect(&reg, "/proj/notes.txt"), "plaintext");
    }

    #[test]
    fn override_file_type_per_file() {
        let reg = reg().fork();
        let files = FileSettings {
            file_type_overrides: [
                ("notes.txt".to_owned(), "markdown".to_owned()),
                ("/abs/run".to_owned(), "python".to_owned()),
                ("bad.txt".to_owned(), "no-such-language".to_owned()),
            ]
            .into(),
            ..Default::default()
        };
        reg.set_file_types(FileTypes::from_settings(&files, Some(Path::new("/proj"))));
        assert_eq!(detect(&reg, "/proj/notes.txt"), "markdown");
        assert_eq!(detect(&reg, "/other/notes.txt"), "plaintext");
        assert_eq!(detect(&reg, "/abs/run"), "python");
        assert_eq!(detect(&reg, "/proj/bad.txt"), "plaintext");
    }

    #[test]
    fn a_users_terraform_definition_keeps_its_test_files() {
        let dir = tempfile::tempdir().unwrap();
        let user = "id = \"terraform\"\nname = \"OpenTofu\"\nextensions = [\"tf\", \"tofu\", \"tftest.hcl\"]\n";
        std::fs::write(dir.path().join("terraform.toml"), user).unwrap();
        let reg = LanguageRegistry::load(Some(dir.path())).unwrap();
        assert_eq!(detect(&reg, "web.tftest.hcl"), "terraform");
        assert_eq!(detect(&reg, "aws.tfmock.hcl"), "terraform-mock");
    }

    #[test]
    fn user_overrides_replace_builtins() {
        let dir = std::env::temp_dir().join(format!("openidea-lang-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("rust.toml"), "id = \"rust\"\nname = \"My Rust\"\nextensions = [\"rs\", \"rsx\"]\n")
            .unwrap();
        std::fs::write(dir.join("broken.toml"), "id = ").unwrap();
        let reg = LanguageRegistry::load(Some(&dir)).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(reg.get(&LanguageId::new("rust")).unwrap().name, "My Rust");
        assert_eq!(detect(&reg, "x.rsx"), "rust");
        assert_eq!(reg.all().iter().filter(|l| l.id.as_str() == "rust").count(), 1);
    }
}
