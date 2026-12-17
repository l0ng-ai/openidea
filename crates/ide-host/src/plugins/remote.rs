//! Plugin languages of a remote project: `Workspace` contributions take effect where the project is, so the
//! desktop pushes its plugins' language definitions to `openidea-server`
//! (`plugin_sync_languages`) together with the `process:` programs the user
//! granted. The server resolves each granted program on its own `PATH`, pins
//! the file (path + hash, kept in `plugin-pins.json`) the first time and
//! starts only that file afterwards; a program missing from a sync is revoked.
//! Revoking and granting again on the desktop re-pins a replaced program.

use ide_extension::Capability;
use ide_extension::ledger::{self, BinaryGrant};
use ide_language::plugin_point::{PluginLanguages, validate_definition};
use ide_language::{LanguageConfig, ProgramPin};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

pub const PINS_FILE: &str = "plugin-pins.json";
/// The server command the desktop calls.
pub const SYNC_COMMAND: &str = "plugin_sync_languages";

/// One plugin language as the desktop sends it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLanguage {
    pub plugin: String,
    pub language: LanguageConfig,
    /// Program names of the plugin's granted `process:` capabilities.
    #[serde(default)]
    pub granted: Vec<String>,
}

/// One `[[contributes.languageServers]]` entry as the desktop sends it (API 1.24):
/// `Workspace` contributions take effect where the project is, like languages.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteServer {
    pub plugin: String,
    pub server: ide_language::LanguageServerConfig,
    /// The ids of the languages it serves.
    #[serde(default)]
    pub languages: Vec<String>,
    /// Program names of the plugin's granted `process:` capabilities.
    #[serde(default)]
    pub granted: Vec<String>,
}

/// What the server made of a sync.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub languages: usize,
    /// `languageServers` entries applied on top of the languages.
    #[serde(default)]
    pub servers: usize,
    /// `plugin: program` → the file it starts.
    pub pinned: BTreeMap<String, PathBuf>,
    /// Granted programs not found on this machine's `PATH`.
    pub unresolved: Vec<String>,
    /// Definitions that failed validation (not applied).
    pub rejected: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct PinsFile {
    /// `plugin\nprocess:program` → the approved file.
    #[serde(default)]
    pins: BTreeMap<String, BinaryGrant>,
}

type PathVar = Arc<dyn Fn() -> Option<std::ffi::OsString> + Send + Sync>;

/// The server's side: an overlay for its language registry, filled by syncs.
pub struct RemotePluginLanguages {
    store: Arc<PluginLanguages>,
    pins: Arc<Mutex<BTreeMap<String, BinaryGrant>>>,
    file: Option<PathBuf>,
    applied: Mutex<Vec<ide_extension::Disposable>>,
    path_var: PathVar,
}

fn key(plugin: &str, cap: &Capability) -> String {
    format!("{plugin}\n{cap}")
}

impl RemotePluginLanguages {
    /// Pins persist in `data_dir` (none: in memory, for tests).
    pub fn new(data_dir: Option<&std::path::Path>) -> Arc<Self> {
        Self::with_path(data_dir, Arc::new(|| std::env::var_os("PATH")))
    }

    pub fn with_path(data_dir: Option<&std::path::Path>, path_var: PathVar) -> Arc<Self> {
        let file = data_dir.map(|d| d.join(PINS_FILE));
        let saved: PinsFile = file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let pins = Arc::new(Mutex::new(saved.pins));
        let store = PluginLanguages::new();
        let policy_pins = pins.clone();
        store.set_process_policy(Arc::new(move |plugin, cap| {
            policy_pins.lock().get(&key(plugin, cap)).map(|b| ProgramPin { path: b.path.clone(), hash: b.hash.clone() })
        }));
        Arc::new(Self { store, pins, file, applied: Mutex::default(), path_var })
    }

    /// For [`ide_language::LanguageRegistry::attach_plugins`].
    pub fn store(&self) -> &Arc<PluginLanguages> {
        &self.store
    }

    /// Replaces every plugin language and contributed server with `languages`/`servers`.
    pub fn sync(&self, languages: Vec<RemoteLanguage>, servers: Vec<RemoteServer>) -> SyncReport {
        let mut report = SyncReport::default();
        let mut wanted: BTreeMap<String, (String, Capability)> = BTreeMap::new();
        let mut accepted = Vec::new();
        let mut accepted_servers = Vec::new();
        for l in languages {
            if let Err(e) = validate_definition(&l.language) {
                report.rejected.push(format!("{} ({}): {e}", l.language.id, l.plugin));
                continue;
            }
            for program in &l.granted {
                let cap = Capability::Process(program.clone());
                // Only programs the definition starts: a grant is not a licence for anything else.
                if ide_language::plugin_point::required_capabilities(&l.language).contains(&cap) {
                    wanted.insert(key(&l.plugin, &cap), (program.clone(), cap));
                }
            }
            accepted.push(l);
        }
        for s in servers {
            let caps = [Capability::Process(s.server.command.clone())];
            let valid =
                !s.server.name.trim().is_empty() && !s.server.command.trim().is_empty() && !s.languages.is_empty();
            if !valid {
                report
                    .rejected
                    .push(format!("{} ({}): a server needs a name, a command and languages", s.server.name, s.plugin));
                continue;
            }
            for program in &s.granted {
                let cap = Capability::Process(program.clone());
                if caps.contains(&cap) {
                    wanted.insert(key(&s.plugin, &cap), (program.clone(), cap));
                }
            }
            accepted_servers.push(s);
        }
        {
            let mut pins = self.pins.lock();
            pins.retain(|k, _| wanted.contains_key(k));
            for (k, (program, _)) in &wanted {
                if pins.contains_key(k) {
                    continue;
                }
                let resolved = ledger::resolve_program(program, (self.path_var)().as_deref()).and_then(|path| {
                    ledger::file_hash(&path).map(|hash| BinaryGrant { path, hash }).map_err(|e| e.to_string())
                });
                match resolved {
                    Ok(bin) => {
                        pins.insert(k.clone(), bin);
                    }
                    Err(e) => {
                        tracing::info!("process:{program}: {e}");
                        report.unresolved.push(program.clone());
                    }
                }
            }
            for (k, bin) in pins.iter() {
                report.pinned.insert(k.replace("\nprocess:", ": "), bin.path.clone());
            }
            self.save(&pins);
        }
        let mut applied = self.applied.lock();
        applied.clear(); // disposes the previous sync's languages and servers
        let mut servers_applied = 0;
        for l in accepted {
            applied.push(self.store.add(l.plugin, l.language));
        }
        for s in accepted_servers {
            let id = s.server.name.clone();
            match self.store.add_server(s.plugin, s.server, s.languages) {
                Ok(handle) => {
                    applied.push(handle);
                    servers_applied += 1;
                }
                Err(e) => report.rejected.push(format!("{id}: {e}")),
            }
        }
        report.languages = applied.len() - servers_applied;
        report.servers = servers_applied;
        self.store.invalidate();
        report
    }

    fn save(&self, pins: &BTreeMap<String, BinaryGrant>) {
        let Some(file) = &self.file else { return };
        let json = serde_json::to_string_pretty(&PinsFile { pins: pins.clone() }).unwrap_or_default();
        let tmp = file.with_extension("json.tmp");
        if let Err(e) = std::fs::write(&tmp, json).and_then(|()| std::fs::rename(&tmp, file)) {
            tracing::warn!("saving {}: {e}", file.display());
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use ide_core::LanguageId;
    use ide_language::LanguageRegistry;
    use std::os::unix::fs::PermissionsExt;

    fn toy(granted: &[&str]) -> RemoteLanguage {
        let language = ide_language::plugin_point::parse_definition(
            "id = \"toy\"\nname = \"Toy\"\nextensions = [\"toy\"]\n\
             [[language-servers]]\nname = \"toylsp\"\ncommand = \"toylsp\"\n",
        )
        .unwrap();
        RemoteLanguage {
            plugin: "acme.toy".into(),
            language,
            granted: granted.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn plugin_indentation_round_trips_from_the_desktop() {
        let mut entry = toy(&[]);
        entry.language.indent = Some(ide_language::IndentConfig { tab_size: 3, insert_spaces: true });
        let wire = serde_json::to_value(&entry).unwrap();
        let received: RemoteLanguage = serde_json::from_value(wire).unwrap();
        let indent = received.language.indent.unwrap();
        assert_eq!((indent.tab_size, indent.insert_spaces), (3, true));
        assert_eq!(RemotePluginLanguages::new(None).sync(vec![received], Vec::new()).languages, 1);
    }

    #[test]
    fn syncs_languages_and_pins_granted_programs_on_this_machine() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(bin.join("toylsp"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(bin.join("toylsp"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = bin.clone().into_os_string();
        let remote = RemotePluginLanguages::with_path(Some(tmp.path()), Arc::new(move || Some(path.clone())));
        let registry = LanguageRegistry::load(None).unwrap();
        registry.attach_plugins(remote.store().clone());
        let project = registry.fork();
        let id = LanguageId::new("toy");

        // Not granted: the language, no server.
        let report = remote.sync(vec![toy(&[])], Vec::new());
        assert_eq!(report.languages, 1);
        assert_eq!(project.detect(std::path::Path::new("/r/a.toy"), None), id);
        assert!(project.get(&id).unwrap().language_servers.is_empty());

        // Granted: resolved here and pinned; persisted.
        let report = remote.sync(vec![toy(&["toylsp", "rm"])], Vec::new());
        assert_eq!(report.pinned.len(), 1, "only programs the definition starts: {report:?}");
        let pin = project.get(&id).unwrap().language_servers[0].pinned.clone().unwrap();
        assert!(pin.verify().is_ok());
        assert!(tmp.path().join(PINS_FILE).is_file());

        // Replaced: refused at start until revoked and granted again.
        std::fs::write(bin.join("toylsp"), "#!/bin/sh\necho x\n").unwrap();
        remote.sync(vec![toy(&["toylsp"])], Vec::new());
        assert!(project.get(&id).unwrap().language_servers[0].pinned.as_ref().unwrap().verify().is_err());
        remote.sync(vec![toy(&[])], Vec::new());
        remote.sync(vec![toy(&["toylsp"])], Vec::new());
        assert!(project.get(&id).unwrap().language_servers[0].pinned.as_ref().unwrap().verify().is_ok());

        // Missing programs are reported; invalid definitions rejected; empty sync removes all.
        let mut bad = toy(&[]);
        bad.language.id = LanguageId::new("a b");
        let report = remote.sync(vec![bad], Vec::new());
        assert_eq!(report.rejected.len(), 1);
        assert_eq!(project.detect(std::path::Path::new("/r/a.toy"), None), LanguageId::plain_text());
    }

    #[test]
    fn syncs_contributed_servers_and_pins_their_programs() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(bin.join("metals"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(bin.join("metals"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = bin.clone().into_os_string();
        let remote = RemotePluginLanguages::with_path(Some(tmp.path()), Arc::new(move || Some(path.clone())));
        let registry = LanguageRegistry::load(None).unwrap();
        registry.attach_plugins(remote.store().clone());
        let project = registry.fork();
        let yaml = LanguageId::new("yaml");

        let server = |name: &str, command: &str, languages: &[&str], granted: &[&str]| RemoteServer {
            plugin: "acme".into(),
            server: {
                let base: ide_language::LanguageServerConfig = toml::from_str("name = \"x\"\ncommand = \"x\"").unwrap();
                ide_language::LanguageServerConfig { name: name.into(), command: command.into(), ..base }
            },
            languages: languages.iter().map(|s| (*s).to_owned()).collect(),
            granted: granted.iter().map(|s| (*s).to_owned()).collect(),
        };

        // Not granted: the language keeps its own servers, nothing contributed.
        let report = remote.sync(Vec::new(), vec![server("meta", "metals", &["yaml"], &[])]);
        assert_eq!(report.languages, 0);
        assert!(!project.get(&yaml).unwrap().language_servers.iter().any(|s| s.name == "meta"));

        // Granted: pinned to the approved file on this machine.
        let report = remote.sync(Vec::new(), vec![server("meta", "metals", &["yaml"], &["metals", "rm"])]);
        assert_eq!(report.pinned.len(), 1, "only the server's own command: {report:?}");
        let yaml_servers = project.get(&yaml).unwrap().language_servers.clone();
        let meta = yaml_servers.iter().find(|s| s.name == "meta").unwrap();
        assert!(meta.pinned.as_ref().unwrap().verify().is_ok());

        // Bad entries are rejected without disturbing the rest; a repeated
        // sync replaces the previous contributions.
        let report = remote.sync(
            Vec::new(),
            vec![server("", "c", &["yaml"], &[]), server("s2", "", &["yaml"], &[]), server("s3", "c", &[], &[])],
        );
        assert_eq!(report.rejected.len(), 3, "{report:?}");
        assert!(!project.get(&yaml).unwrap().language_servers.iter().any(|s| s.name == "meta"));
    }

    #[test]
    fn server_payload_round_trips_from_the_desktop() {
        let minimal = || {
            let cfg: ide_language::LanguageServerConfig = toml::from_str("name = \"x\"\ncommand = \"x\"").unwrap();
            cfg
        };
        let sent = RemoteServer {
            plugin: "acme".into(),
            server: ide_language::LanguageServerConfig {
                name: "meta".into(),
                command: "metals".into(),
                args: vec!["--stdio".into()],
                initialization_options: Some(toml::Value::Boolean(true)),
                ..minimal()
            },
            languages: vec!["yaml".into()],
            granted: vec!["metals".into()],
        };
        let received: RemoteServer = serde_json::from_value(serde_json::to_value(&sent).unwrap()).unwrap();
        assert_eq!(received.server.name, sent.server.name);
        assert_eq!(received.server.args, sent.server.args);
        assert_eq!(received.languages, sent.languages);
        // An old desktop that sends no `servers` key syncs as before.
        let args: serde_json::Value = serde_json::from_str(r#"{"languages": []}"#).unwrap();
        assert!(args.get("servers").is_none());
    }
}
