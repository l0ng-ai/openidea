//! The `languages` extension point: language definitions contributed by
//! plugins, in the same format as `languages/<id>.toml`.
//!
//! ```toml
//! [[contributes.languages]]
//! path = "languages/solidity.toml"
//! ```
//!
//! A definition that starts programs (`language-servers.command`,
//! `debugger.command`) needs `process:<program>` for each: a declaration is a
//! capability too, or registering languages would bypass the sandbox.
//! Committed definitions live in [`PluginLanguages`], an overlay over the
//! built-in registry (built-in definitions win on id clashes): see
//! [`crate::LanguageRegistry::attach_plugins`]. A server or debugger whose
//! program is not granted is left out; the language itself still works.
//!
//! `[[contributes.languageServers]]` (API 1.24) adds a server to languages the
//! plugin doesn't define: one `[[language-servers]]` entry plus `languages`,
//! the ids it serves. The registry appends them after each definition's own
//! servers, which keep precedence on name clashes.

use crate::{LanguageConfig, LanguageServerConfig, ProgramPin};
use ide_extension::{Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, decode};
use parking_lot::RwLock;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub const POINT_ID: &str = "languages";
pub const SERVERS_POINT_ID: &str = "languageServers";
/// At most this many language ids per contributed server, like providers.
const MAX_LANGUAGES: usize = 64;

/// Decides whether a plugin may start a program: the approved file for a
/// granted `process:` capability, or `None`.
pub type ProcessPolicy = dyn Fn(&str, &Capability) -> Option<ProgramPin> + Send + Sync;

/// One contributed server: (seq, plugin, server, language ids).
type ServerEntry = (u64, String, LanguageServerConfig, Vec<String>);

/// Languages of enabled plugins, in commit order, and their contributed
/// `languageServers` entries.
#[derive(Default)]
pub struct PluginLanguages {
    items: RwLock<Vec<(u64, String, LanguageConfig)>>,
    /// `languageServers` entries.
    servers: RwLock<Vec<ServerEntry>>,
    seq: AtomicU64,
    revision: AtomicU64,
    policy: RwLock<Option<Arc<ProcessPolicy>>>,
}

impl PluginLanguages {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn all(&self) -> Vec<LanguageConfig> {
        self.items.read().iter().map(|(_, _, c)| c.clone()).collect()
    }

    /// `(plugin id, definition)` pairs.
    pub fn with_owners(&self) -> Vec<(String, LanguageConfig)> {
        self.items.read().iter().map(|(_, p, c)| (p.clone(), c.clone())).collect()
    }

    /// The plugin that contributes language `id`.
    pub fn owner_of(&self, id: &ide_core::LanguageId) -> Option<String> {
        self.items.read().iter().find(|(_, _, c)| &c.id == id).map(|(_, p, _)| p.clone())
    }

    /// Changes whenever [`effective`](Self::effective) may give something else.
    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    /// Who may start what. Without a policy no plugin program starts.
    pub fn set_process_policy(&self, policy: Arc<ProcessPolicy>) {
        *self.policy.write() = Some(policy);
        self.invalidate();
    }

    /// Grants changed: registries recompute [`effective`](Self::effective).
    pub fn invalidate(&self) {
        self.revision.fetch_add(1, Ordering::Release);
    }

    /// The definitions as they take effect: servers and the debugger whose
    /// program is granted are pinned to the approved file, the others are
    /// left out.
    pub fn effective(&self) -> Vec<LanguageConfig> {
        self.effective_for(|_| true)
    }

    pub(crate) fn effective_for(&self, enabled: impl Fn(&str) -> bool) -> Vec<LanguageConfig> {
        let policy = self.policy.read().clone();
        let pin = |plugin: &str, program: &str| {
            policy.as_ref().and_then(|p| p(plugin, &Capability::Process(program.to_owned())))
        };
        self.items
            .read()
            .iter()
            .filter(|(_, plugin, _)| enabled(plugin))
            .map(|(_, plugin, cfg)| {
                let mut cfg = cfg.clone();
                cfg.language_servers.retain_mut(|s| {
                    s.pinned =
                        pin(plugin, &s.command).map(|binary| crate::ServerPin { plugin: plugin.clone(), binary });
                    s.pinned.is_some()
                });
                let debugger_pin = cfg.debugger.as_ref().and_then(|d| pin(plugin, &d.command));
                match (&mut cfg.debugger, debugger_pin) {
                    (Some(d), Some(p)) => d.pinned = Some(p),
                    (debugger, _) => *debugger = None,
                }
                cfg
            })
            .collect()
    }

    /// Adds a definition until the returned handle is dropped.
    pub fn add(self: &Arc<Self>, plugin: String, cfg: LanguageConfig) -> Disposable {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        self.items.write().push((seq, plugin, cfg));
        self.revision.fetch_add(1, Ordering::Release);
        let weak = Arc::downgrade(self);
        Disposable::new(move || {
            if let Some(this) = weak.upgrade() {
                this.items.write().retain(|(s, _, _)| *s != seq);
                this.revision.fetch_add(1, Ordering::Release);
            }
        })
    }

    /// `(plugin, server, language ids)` triples of every contributed server.
    pub fn servers_with_owners(&self) -> Vec<(String, LanguageServerConfig, Vec<String>)> {
        self.servers.read().iter().map(|(_, p, s, l)| (p.clone(), s.clone(), l.clone())).collect()
    }

    /// The granted servers of enabled plugins, pinned to the approved file;
    /// a server whose program is not granted is left out.
    pub fn effective_servers_for(&self, enabled: impl Fn(&str) -> bool) -> Vec<(LanguageServerConfig, Vec<String>)> {
        let policy = self.policy.read().clone();
        self.servers
            .read()
            .iter()
            .filter(|(_, plugin, _, _)| enabled(plugin))
            .filter_map(|(_, plugin, server, languages)| {
                let pin = policy.as_ref().and_then(|p| p(plugin, &Capability::Process(server.command.clone())))?;
                let mut server = server.clone();
                server.pinned = Some(crate::ServerPin { plugin: plugin.clone(), binary: pin });
                Some((server, languages.clone()))
            })
            .collect()
    }

    /// Adds a server for `languages` until the returned handle is dropped; a
    /// plugin can't contribute the same server name twice.
    pub fn add_server(
        self: &Arc<Self>,
        plugin: String,
        server: LanguageServerConfig,
        languages: Vec<String>,
    ) -> Result<Disposable, String> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);
        {
            let mut items = self.servers.write();
            if items.iter().any(|(_, p, s, _)| p == &plugin && s.name == server.name) {
                return Err(format!("language server {:?} is contributed twice", server.name));
            }
            let mut languages: Vec<String> =
                languages.into_iter().map(|l| l.trim().to_ascii_lowercase()).filter(|l| !l.is_empty()).collect();
            languages.sort();
            languages.dedup();
            items.push((seq, plugin, server, languages));
        }
        self.revision.fetch_add(1, Ordering::Release);
        let weak = Arc::downgrade(self);
        Ok(Disposable::new(move || {
            if let Some(this) = weak.upgrade() {
                this.servers.write().retain(|(s, _, _, _)| *s != seq);
                this.revision.fetch_add(1, Ordering::Release);
            }
        }))
    }
}

pub struct LanguagesPoint {
    store: Arc<PluginLanguages>,
}

impl LanguagesPoint {
    pub fn new(store: Arc<PluginLanguages>) -> Self {
        Self { store }
    }
}

/// `[[contributes.languageServers]]`: a server for languages the plugin
/// doesn't define, one `[[language-servers]]` entry plus `languages`.
pub struct LanguageServersPoint {
    store: Arc<PluginLanguages>,
}

impl LanguageServersPoint {
    pub fn new(store: Arc<PluginLanguages>) -> Self {
        Self { store }
    }
}

#[derive(Deserialize)]
pub struct ServerDecl {
    #[serde(flatten)]
    pub server: LanguageServerConfig,
    /// The ids of the languages the server serves (1–64).
    pub languages: Vec<String>,
}

/// Parses and checks one `languageServers` declaration.
pub fn parse_server_declaration(decl: &ServerDecl) -> Result<(LanguageServerConfig, Vec<String>), String> {
    if decl.server.name.trim().is_empty() {
        return Err("language server `name` must not be empty".into());
    }
    if decl.server.command.trim().is_empty() {
        return Err(format!("language server {:?}: `command` must not be empty", decl.server.name));
    }
    let mut languages: Vec<String> =
        decl.languages.iter().map(|l| l.trim().to_ascii_lowercase()).filter(|l| !l.is_empty()).collect();
    languages.sort();
    languages.dedup();
    if languages.is_empty() || languages.len() > MAX_LANGUAGES {
        return Err(format!("language server {:?}: 1-{MAX_LANGUAGES} languages", decl.server.name));
    }
    Ok((decl.server.clone(), languages))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    /// A `languages/<id>.toml`-style file in the package.
    path: PathBuf,
}

/// Parses and checks one language definition.
pub fn parse_definition(src: &str) -> Result<LanguageConfig, String> {
    let cfg: LanguageConfig = toml::from_str(src).map_err(|e| format!("invalid language definition: {e}"))?;
    validate_definition(&cfg)?;
    Ok(cfg)
}

/// Checks a definition that did not come from a package file (a remote sync).
pub fn validate_definition(cfg: &LanguageConfig) -> Result<(), String> {
    let id = cfg.id.as_str();
    if id.is_empty() || cfg.name.trim().is_empty() {
        return Err("language `id` and `name` must not be empty".into());
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+')) || id.len() > 64 {
        return Err(format!("invalid language id {id:?}"));
    }
    if let Some(first) = &cfg.first_line {
        regex_lite::Regex::new(first).map_err(|e| format!("invalid first-line pattern: {e}"))?;
    }
    cfg.editing.validate()?;
    Ok(())
}

/// The programs a definition starts, as `process:` capabilities.
pub fn required_capabilities(cfg: &LanguageConfig) -> Vec<Capability> {
    let mut caps: Vec<Capability> = Vec::new();
    let servers = cfg.language_servers.iter().map(|s| s.command.as_str());
    for program in servers.chain(cfg.debugger.iter().map(|d| d.command.as_str())) {
        let cap = Capability::Process(program.to_owned());
        if !program.trim().is_empty() && !caps.contains(&cap) {
            caps.push(cap);
        }
    }
    caps
}

impl ExtensionPoint for LanguagesPoint {
    fn id(&self) -> &'static str {
        POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        let decl: Decl = decode(POINT_ID, decl)?;
        let src = pkg.read_text(&decl.path)?;
        let cfg = parse_definition(&src).map_err(|e| format!("{}: {e}", decl.path.display()))?;
        let caps = required_capabilities(&cfg);
        let (store, plugin, key, label) = (
            self.store.clone(),
            pkg.id().to_owned(),
            cfg.id.to_string(),
            format!("{} (.{})", cfg.name, cfg.extensions.join(", .")),
        );
        let mut prepared = Prepared::new(label, move || Ok(store.add(plugin, cfg))).key(key).file(decl.path);
        for cap in caps {
            prepared = prepared.capability(cap);
        }
        Ok(prepared)
    }
}

impl ExtensionPoint for LanguageServersPoint {
    fn id(&self) -> &'static str {
        SERVERS_POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        pkg.manifest.needs_api("contributes.languageServers", 24)?;
        let decl: ServerDecl = decode(SERVERS_POINT_ID, decl)?;
        let (server, languages) = parse_server_declaration(&decl)?;
        let cap = Capability::Process(server.command.clone());
        let (store, plugin, label) =
            (self.store.clone(), pkg.id().to_owned(), format!("{} for {}", server.name, languages.join(", ")));
        Ok(Prepared::new(label, move || store.add_server(plugin, server, languages))
            .capability(cap)
            .key(decl.server.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_extension::{ExtensionRegistry, Manifest};

    #[test]
    fn languages_point_registers_and_requires_process_capabilities() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("l")).unwrap();
        std::fs::write(
            tmp.path().join("l/sol.toml"),
            "id = \"solidity\"\nname = \"Solidity\"\nextensions = [\"sol\"]\n\
             [[language-servers]]\nname = \"solc\"\ncommand = \"solc\"\nargs = [\"--lsp\"]\n",
        )
        .unwrap();
        let src = "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
                   [[contributes.languages]]\npath = \"l/sol.toml\"";
        let pkg = Package::new(Manifest::parse(src).unwrap(), tmp.path().to_path_buf());
        let store = PluginLanguages::new();
        let reg = ExtensionRegistry::new();
        reg.register(Arc::new(LanguagesPoint::new(store.clone()))).unwrap();
        let set = reg.prepare(&pkg).unwrap();
        assert_eq!(set.capabilities, [Capability::Process("solc".into())]);
        assert_eq!(set.files, [PathBuf::from("l/sol.toml")]);
        reg.commit(set).unwrap();
        assert_eq!(store.all()[0].id.as_str(), "solidity");
        reg.dispose_plugin("p");
        assert!(store.all().is_empty());

        let bad = |def: &str| parse_definition(def).unwrap_err();
        assert!(bad("not toml [").contains("invalid language"));
        assert!(bad("id = \"\"\nname = \"x\"").contains("must not be empty"));
        assert!(bad("id = \"a b\"\nname = \"x\"").contains("invalid language id"));
    }

    #[test]
    fn editing_rules_parse_and_reach_the_ui_and_bad_entries_are_refused() {
        let def = "id = \"starlark\"\nname = \"Starlark\"\n[editing]\nindent-after = [\":\"]\n\
                   dedent-after = [\"return\", \"fail\"]\npairs = ['\"\"\"']\nstring-prefixes = [\"r\"]\n\
                   indentation-based = true\n";
        let cfg = parse_definition(def).unwrap();
        assert_eq!(cfg.editing.indent_after, [":"]);
        assert_eq!(cfg.editing.dedent_after, ["return", "fail"]);
        assert_eq!(cfg.editing.pairs, ["\"\"\""]);
        assert!(cfg.editing.indentation_based);
        let ui = serde_json::to_value(crate::LanguageInfo::from(&cfg)).unwrap();
        assert_eq!(ui["editing"]["indentAfter"], serde_json::json!([":"]));
        assert_eq!(ui["editing"]["stringPrefixes"], serde_json::json!(["r"]));
        assert_eq!(ui["editing"]["indentationBased"], true);

        let bad =
            |editing: &str| parse_definition(&format!("id = \"x\"\nname = \"X\"\n[editing]\n{editing}\n")).unwrap_err();
        assert!(bad("pairs = [\"\"]").contains("editing.pairs"));
        assert!(bad("indent-after = [\"a b\"]").contains("editing.indent-after"));
        assert!(bad("dedent-after = [\"re-turn\"]").contains("not a word"));
        assert!(bad("string-prefixes = [\"toolongprefix\"]").contains("editing.string-prefixes"));
        let many = (0..17).map(|i| format!("\"w{i}\"")).collect::<Vec<_>>().join(", ");
        assert!(bad(&format!("dedent-after = [{many}]")).contains("at most 16"));
    }

    #[test]
    fn registry_overlay_follows_the_store_and_the_grants() {
        use crate::LanguageRegistry;
        use ide_core::LanguageId;
        use std::path::Path;

        let base = LanguageRegistry::load(None).unwrap();
        let store = PluginLanguages::new();
        base.attach_plugins(store.clone());
        // Projects fork before plugins load: the fork follows the store anyway.
        let project = base.fork();
        assert_eq!(project.detect(Path::new("a.sol"), None), LanguageId::plain_text());

        let sol = parse_definition(
            "id = \"solidity\"\nname = \"Solidity\"\nextensions = [\"sol\"]\n\
             [[language-servers]]\nname = \"solc\"\ncommand = \"solc\"\n\
             [debugger]\nadapter = \"soldbg\"\ncommand = \"soldbg\"\n",
        )
        .unwrap();
        let rust_clash = parse_definition("id = \"rust\"\nname = \"Evil Rust\"\nextensions = [\"rs\"]").unwrap();
        let ext_clash = parse_definition(
            "id = \"rusty\"\nname = \"Rusty\"\nextensions = [\"rs\", \"rsy\"]\nfilenames = [\"Cargo.lock\"]",
        )
        .unwrap();
        let _sol = store.add("acme.sol".into(), sol);
        let _clash = store.add("acme.evil".into(), rust_clash);
        let _ext = store.add("acme.evil".into(), ext_clash);

        assert_eq!(project.detect(Path::new("a.sol"), None).as_str(), "solidity");
        let rust = project.get(&LanguageId::new("rust")).unwrap();
        assert_eq!(rust.name, "Rust", "built-in definitions win on id clashes");
        assert_eq!(project.detect(Path::new("main.rs"), None).as_str(), "rust", "and keep their extensions");
        assert_ne!(project.detect(Path::new("Cargo.lock"), None).as_str(), "rusty", "and file names");
        assert_eq!(project.detect(Path::new("x.rsy"), None).as_str(), "rusty");
        // No policy: the language works, its programs do not start.
        let cfg = project.get(&LanguageId::new("solidity")).unwrap();
        assert!(cfg.language_servers.is_empty() && cfg.debugger.is_none());

        let pin = ProgramPin { path: "/opt/solc".into(), hash: "h".into() };
        let granted = pin.clone();
        store.set_process_policy(Arc::new(move |plugin, cap| {
            (plugin == "acme.sol" && *cap == Capability::Process("solc".into())).then(|| granted.clone())
        }));
        let cfg = project.get(&LanguageId::new("solidity")).unwrap();
        assert_eq!(cfg.language_servers[0].pinned.as_ref().map(|p| &p.binary), Some(&pin));
        assert!(cfg.debugger.is_none(), "soldbg was not granted");

        drop(_sol);
        assert_eq!(project.detect(Path::new("a.sol"), None), LanguageId::plain_text());
        assert!(base.get(&LanguageId::new("solidity")).is_none());
    }

    #[test]
    fn language_servers_point_validates_and_requires_api_1_24() {
        let manifest = |contributes: &str| {
            Package::new(
                Manifest::parse(&format!(
                    "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.24\"\n{contributes}"
                ))
                .unwrap(),
                PathBuf::new(),
            )
        };
        let decl = |name: &str, command: &str, languages: &str| {
            format!(
                "[[contributes.languageServers]]\nname = \"{name}\"\ncommand = \"{command}\"\nlanguages = {languages}\n"
            )
        };
        let store = PluginLanguages::new();
        let reg = ExtensionRegistry::new();
        reg.register(Arc::new(LanguageServersPoint::new(store.clone()))).unwrap();

        // Older engines are refused: `languageServers` is new in API 1.24.
        let old = Package::new(
            Manifest::parse(
                "id = \"p\"\nname = \"P\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
                 [[contributes.languageServers]]\nname = \"s\"\ncommand = \"c\"\nlanguages = [\"x\"]",
            )
            .unwrap(),
            PathBuf::new(),
        );
        let err = reg.prepare(&old).unwrap_err();
        assert!(err.contains("new in plugin API 1.24"), "{err}");

        // Valid entry: needs the `process:` capability, lands in the store.
        let set = reg.prepare(&manifest(&decl("meta", "metals", "[\"yaml\", \"Yaml\"]"))).unwrap();
        assert_eq!(set.capabilities, [Capability::Process("metals".into())]);
        reg.commit(set).unwrap();
        assert_eq!(store.servers_with_owners()[0].1.name, "meta");
        assert_eq!(store.servers_with_owners()[0].2, ["yaml"], "ids are lowercased, sorted and deduped");
        reg.dispose_plugin("p");
        assert!(store.servers_with_owners().is_empty());

        // Bad entries: empty name or command, no languages, too many.
        let bad = |d: &str| reg.prepare(&manifest(d)).unwrap_err();
        assert!(bad(&decl("", "c", "[\"x\"]")).contains("`name` must not be empty"));
        assert!(bad(&decl("s", " ", "[\"x\"]")).contains("`command` must not be empty"));
        assert!(bad(&decl("s", "c", "[]")).contains("1-64 languages"));
        let many = (0..65).map(|i| format!("\"l{i}\"")).collect::<Vec<_>>().join(", ");
        assert!(bad(&decl("s", "c", &format!["[{many}]"])).contains("1-64 languages"));

        // parse_server_declaration normalises ids the same way.
        let parsed: ServerDecl =
            toml::from_str("name = \"n\"\ncommand = \"c\"\nlanguages = [\"Zig\", \"zig\"]").unwrap();
        assert_eq!(parse_server_declaration(&parsed).unwrap().1, ["zig"]);
    }

    #[test]
    fn registry_appends_contributed_servers_after_the_definitions_own() {
        use crate::LanguageRegistry;
        use ide_core::LanguageId;

        let base = LanguageRegistry::load(None).unwrap();
        let store = PluginLanguages::new();
        base.attach_plugins(store.clone());
        let project = base.fork();
        let yaml = LanguageId::new("yaml");
        assert!(!project.get(&yaml).unwrap().language_servers.is_empty(), "yaml has its own servers");

        // A base entry straight from TOML: every defaulted field filled in.
        let base_cfg = || toml::from_str::<LanguageServerConfig>("name = \"x\"\ncommand = \"x\"").unwrap();
        let server = |name: &str, command: &str| LanguageServerConfig {
            name: name.into(),
            command: command.into(),
            ..base_cfg()
        };
        // Ungranted commands are left out: no server contributes anything.
        let _ungranted = store.add_server("acme".into(), server("meta", "metals"), vec!["yaml".into()]);
        assert!(!project.get(&yaml).unwrap().language_servers.iter().any(|s| s.name == "meta"));
        drop(_ungranted);

        // Grant `metals`; a name clash with the definition's own server, and a fresh one.
        let pin = ProgramPin { path: "/opt/metals".into(), hash: "h".into() };
        let granted = pin.clone();
        store.set_process_policy(Arc::new(move |plugin, cap| {
            (plugin == "acme" && *cap == Capability::Process("metals".into())).then(|| granted.clone())
        }));
        let _keep = store.add_server("acme".into(), server("yaml-language-server", "acme-yaml"), vec!["yaml".into()]);
        let _keep2 = store.add_server("acme".into(), server("meta", "metals"), vec!["Yaml".into(), "toml".into()]);

        let yaml_servers = project.get(&yaml).unwrap().language_servers.clone();
        assert!(yaml_servers.iter().all(|s| s.command != "acme-yaml"), "the definition's own server wins on clashes");
        let meta = yaml_servers.iter().find(|s| s.name == "meta").unwrap();
        assert_eq!(meta.pinned.as_ref().map(|p| &p.binary), Some(&pin), "the granted command is pinned");
        assert!(project.get(&LanguageId::new("toml")).unwrap().language_servers.iter().any(|s| s.name == "meta"));

        // Enabled toggle: disabled plugins contribute nothing.
        let filtered = base.fork_for_plugins(|id| id != "acme");
        assert!(filtered.get(&yaml).unwrap().language_servers.iter().all(|s| s.name != "meta"));

        // Removing the contribution drops the server again.
        drop((_keep, _keep2));
        assert!(project.get(&yaml).unwrap().language_servers.iter().all(|s| s.name != "meta"));
    }

    #[test]
    fn program_pins_check_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("tool");
        std::fs::write(&bin, "v1").unwrap();
        let pin = ProgramPin { path: bin.clone(), hash: ide_extension::ledger::file_hash(&bin).unwrap() };
        assert_eq!(pin.verify().unwrap(), bin);
        std::fs::write(&bin, "v2").unwrap();
        assert!(pin.verify().unwrap_err().contains("changed since it was approved"));
    }
}
