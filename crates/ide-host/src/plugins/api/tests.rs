use super::*;

/// A plugin event and the window it was sent to.
type WindowEvent = (Option<String>, PluginEvent);

#[test]
fn ai_protocol_maps_every_variant_to_ide_ai() {
    use ide_ai::AiProtocol as A;
    use ide_plugin::AiProtocol as P;
    assert_eq!(ai_protocol(P::Responses), A::Responses);
    assert_eq!(ai_protocol(P::ChatCompletions), A::ChatCompletions);
    assert_eq!(ai_protocol(P::Anthropic), A::Anthropic);
    assert_eq!(ai_protocol(P::AnthropicBearer), A::AnthropicBearer);
    assert_eq!(ai_protocol(P::Gemini), A::Gemini);
}

#[test]
fn terminal_directories_stay_inside_the_project() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(root.join("sub/deeper")).unwrap();
    std::fs::write(root.join("file.txt"), "").unwrap();
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    assert_eq!(project_subdirectory(&root, "").unwrap(), root);
    assert_eq!(project_subdirectory(&root, "sub/deeper").unwrap(), root.join("sub/deeper"));
    assert_eq!(project_subdirectory(&root, "sub/../sub").unwrap(), root.join("sub"));
    for bad in ["/tmp", "../outside", "sub/../../outside", "missing", "file.txt", "a\0b"] {
        assert!(matches!(project_subdirectory(&root, bad), Err(HostError::Invalid(_))), "{bad:?}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
        assert!(project_subdirectory(&root, "escape").is_err(), "a link out of the project");
        std::os::unix::fs::symlink(root.join("sub"), root.join("inside")).unwrap();
        assert_eq!(project_subdirectory(&root, "inside").unwrap(), root.join("sub"));
    }
}

fn api(dir: &Path, pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>>) -> PluginApi {
    api_with_version(dir, pins, "1.0")
}

fn api_with_version(dir: &Path, pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>>, version: &str) -> PluginApi {
    let manifest = ide_extension::Manifest::parse(&format!(
        "id = \"acme.lint\"\nname = \"Lint\"\nversion = \"1.0.0\"\nengines.openidea = \"^{version}\"\n",
    ))
    .unwrap();
    let sink: Arc<dyn PluginEventSink> = Arc::new(|_: Option<&str>, _: PluginEvent| {});
    let shared = Shared::new(
        sink,
        dir.join(".data"),
        pins,
        ide_extension::UiStore::new(),
        Arc::default(),
        Arc::default(),
        Arc::new(ide_extension::ExtensionRegistry::new()),
    );
    PluginApi { pkg: Package::new(manifest, dir.to_path_buf()), shared }
}

fn pending_prompt(api: &PluginApi) -> u64 {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(id) = api.shared.prompts.lock().keys().next().copied() {
            return id;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn net_questions_are_exclusive_throttled_and_cancelled() {
    let dir = tempfile::tempdir().unwrap();
    let mut api = api(dir.path(), Arc::default());
    api.pkg = Package::new(
        ide_extension::Manifest::parse(
            "id = \"acme.lint\"\nname = \"Lint\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.5\"\n[capabilities]\nrequired = [\"net:ask\"]\n",
        ).unwrap(),
        dir.path().to_path_buf(),
    );
    let subject = Subject::Installed(api.id().into());
    api.shared.ledger.lock().confirm(
        &ide_extension::ledger::Request {
            subject: subject.clone(),
            plugin_id: api.id(),
            version: "1.0.0",
            package_hash: "h",
            required: vec![Capability::NetAsk],
            optional: vec![],
            apis: BTreeMap::new(),
        },
        &[],
        BTreeMap::new(),
    );
    for answer in [Some(vec!["always".into(), "once".into()]), None] {
        api.shared.net_prompts.lock().clear();
        let cancel = CancellationToken::new();
        std::thread::scope(|scope| {
            let run = scope.spawn(|| api.net_ask(&subject, Some("main"), "::1", &cancel));
            let id = pending_prompt(&api);
            assert_eq!(api.net_ask(&subject, Some("other"), "other.example", &cancel).unwrap(), None);
            if let Some(answer) = answer {
                assert!(api.shared.answer_prompt(id, Some(answer)));
                assert_eq!(run.join().unwrap().unwrap(), None);
            } else {
                cancel.cancel();
                assert!(matches!(run.join().unwrap(), Err(HostError::Cancelled)));
            }
        });
        assert!(api.shared.prompts.lock().is_empty());
        assert!(api.shared.ledger.lock().get(&subject).unwrap().net_hosts.is_empty());
        assert_eq!(api.net_ask(&subject, Some("main"), "new.example", &CancellationToken::new()).unwrap(), None);
    }
}

#[cfg(unix)]
#[test]
fn writes_recheck_approved_paths_after_symlink_substitution() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let root = tmp.path().join("project");
    std::fs::create_dir_all(root.join("nested")).unwrap();
    let path = ide_plugin::resolve_writable_in_root(&root, "nested/file.txt").unwrap();
    let outside = tmp.path().join("outside.txt");
    std::fs::write(&outside, "unchanged").unwrap();
    symlink(&outside, &path).unwrap();
    assert!(api.write_text_file(&path, "text").is_err());
    assert!(api.write_bytes_file(&path, b"bytes").is_err());
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "unchanged");

    std::fs::remove_file(&path).unwrap();
    std::fs::remove_dir(root.join("nested")).unwrap();
    symlink(tmp.path(), root.join("nested")).unwrap();
    assert!(api.write_text_file(&path, "text").is_err());
    assert!(api.write_bytes_file(&path, b"bytes").is_err());
    assert!(!tmp.path().join("file.txt").exists());
}

#[cfg(unix)]
#[test]
fn storage_and_secrets_do_not_write_through_temporary_symlinks() {
    use std::os::unix::fs::symlink;
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let outside = tmp.path().join("outside.txt");
    std::fs::write(&outside, "unchanged").unwrap();
    let dir = api.storage().unwrap();
    let entry = dir.join(entry_name("key"));
    symlink(&outside, entry.with_extension("tmp")).unwrap();
    symlink(&outside, &entry).unwrap();
    api.storage_set("key", Some("value".into())).unwrap();
    assert_eq!(api.storage_get("key").unwrap().as_deref(), Some("value"));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "unchanged");

    let secrets = FileSecretStore { dir: tmp.path().join("secrets") };
    secrets.set("acme.lint", "key", Some("before")).unwrap();
    symlink(&outside, secrets.file("acme.lint").with_extension("tmp")).unwrap();
    secrets.set("acme.lint", "key", Some("after")).unwrap();
    assert_eq!(secrets.get("acme.lint", "key").as_deref(), Some("after"));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "unchanged");
}

/// Plugin secrets go to the credential store; a value an older version left in
/// the owner-only file keeps working until it is set again, and then leaves the file.
#[test]
fn plugin_secrets_go_to_the_credential_store() {
    ide_ssh::secrets::testing::use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("plugins");
    FileSecretStore { dir: dir.clone() }.set("acme.lint", "old", Some("legacy-3f9a")).unwrap();
    let secrets = CredentialSecretStore::new(dir.clone());
    assert_eq!(secrets.get("acme.lint", "old").as_deref(), Some("legacy-3f9a"));

    secrets.set("acme.lint", "token", Some("value-7c1e")).unwrap();
    secrets.set("acme.lint", "old", Some("moved-5d2b")).unwrap();
    let on_disk = ide_ssh::secrets::testing::files_containing(tmp.path(), "value-7c1e");
    assert_eq!(on_disk, Vec::<PathBuf>::new());
    assert_eq!(ide_ssh::secrets::testing::files_containing(tmp.path(), "legacy-3f9a"), Vec::<PathBuf>::new());
    let again = CredentialSecretStore::new(dir);
    assert_eq!(again.get("acme.lint", "token").as_deref(), Some("value-7c1e"));
    assert_eq!(again.get("acme.lint", "old").as_deref(), Some("moved-5d2b"));
    assert_eq!(again.get("other.plugin", "token"), None);

    again.set("acme.lint", "token", None).unwrap();
    assert_eq!(again.get("acme.lint", "token"), None);
}

/// Without a credential store a value stays in the owner-only file.
#[test]
fn plugin_secrets_without_a_credential_store_stay_in_the_file() {
    struct NoStore;
    impl ide_ssh::secrets::Vault for NoStore {
        fn available(&self) -> bool {
            false
        }
        fn get(&self, _: &str, _: &str) -> ide_ssh::secrets::StoreResult<String> {
            Err(ide_ssh::secrets::StoreError::NoDefaultStore)
        }
        fn set(&self, _: &str, _: &str, _: &str) -> ide_ssh::secrets::StoreResult<()> {
            Err(ide_ssh::secrets::StoreError::NoDefaultStore)
        }
        fn delete(&self, _: &str, _: &str) -> ide_ssh::secrets::StoreResult<()> {
            Err(ide_ssh::secrets::StoreError::NoDefaultStore)
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("plugins");
    let store = ide_ssh::secrets::SecretFile::with_vault(
        dir.join("plugin-secrets.json"),
        |v| serde_json::from_value(v).ok(),
        Arc::new(NoStore),
    );
    let secrets = CredentialSecretStore::with_store(store, dir.clone());
    secrets.set("acme.lint", "token", Some("value-7c1e")).unwrap();
    assert_eq!(
        ide_ssh::secrets::testing::files_containing(tmp.path(), "value-7c1e"),
        [dir.join("acme.lint").join("secrets.json")]
    );
    assert_eq!(secrets.get("acme.lint", "token").as_deref(), Some("value-7c1e"));
    secrets.set("acme.lint", "token", None).unwrap();
    assert_eq!(secrets.get("acme.lint", "token"), None);
}

#[cfg(unix)]
#[test]
fn storage_and_secrets_refuse_symlinked_private_directories() {
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let dir = api.storage().unwrap();
    std::fs::remove_dir(&dir).unwrap();
    let outside = tmp.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, &dir).unwrap();
    assert!(api.storage_set("key", Some("value".into())).is_err());
    let secrets = FileSecretStore { dir: tmp.path().join("secrets") };
    std::fs::create_dir(&secrets.dir).unwrap();
    std::os::unix::fs::symlink(&outside, secrets.dir.join("acme.lint")).unwrap();
    assert!(secrets.set("acme.lint", "key", Some("value")).is_err());
    assert_eq!(std::fs::read_dir(outside).unwrap().count(), 0);
}

#[cfg(windows)]
#[test]
fn project_writes_recheck_long_native_paths_after_creating_directories() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let api = api(&root, Arc::default());
    // Cross the verbatim threshold first with the filename, then with the parent itself.
    let long_file = format!("archive/{}/{}.json", "d".repeat(120), "f".repeat(130));
    let long_parent = format!("{}record.json", "cached-record/".repeat(21));
    for relative in [long_file, long_parent] {
        let first = ide_plugin::resolve_writable_in_root(&root, &relative).unwrap();
        std::fs::create_dir_all(first.parent().unwrap()).unwrap();
        api.write_text_file(&first, "first").unwrap();
        let existing = ide_plugin::resolve_writable_in_root(&root, &relative).unwrap();
        api.write_text_file(&existing, "updated").unwrap();
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "updated");
    }
}

#[cfg(windows)]
#[test]
fn private_directory_matches_resolved_write_paths() {
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let dir = api.plugin_dir().unwrap();
    let verbatim = std::fs::canonicalize(&dir).unwrap();
    for root in [&dir, &verbatim] {
        let path = ide_plugin::resolve_new_in_root(root, "state.txt").unwrap();
        assert!(path.starts_with(&dir), "private writes must use the private-directory branch");
        api.write_text_file(&path, "text").unwrap();
        api.write_bytes_file(&path, b"bytes").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"bytes");
    }
}

#[test]
fn install_dir_is_the_canonical_package_directory() {
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("acme.lint");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(pkg.join("readme.pdf"), b"%PDF").unwrap();
    let api = api(&pkg, Arc::default());
    let install = api.install_dir().unwrap();
    assert_eq!(install, ide_core::canonicalize(&pkg).unwrap());
    assert!(install.join("readme.pdf").is_file());
    assert_ne!(install, api.plugin_dir().unwrap());
}

#[test]
fn storage_moves_an_older_storage_json_to_one_file_per_key() {
    let tmp = tempfile::tempdir().unwrap();
    let legacy = tmp.path().join(".data/acme.lint/storage.json");
    std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    std::fs::write(&legacy, r#"{"a":"1","b/c":"two"}"#).unwrap();
    let api = api(tmp.path(), Arc::default());
    assert_eq!(api.storage_keys("").unwrap(), ["a", "b/c"]);
    assert_eq!(api.storage_get("b/c").unwrap().as_deref(), Some("two"));
    assert!(!legacy.exists());
    api.storage_set("a", Some("3".into())).unwrap();
    api.storage_set("b/c", None).unwrap();
    assert_eq!(api.storage_keys("").unwrap(), ["a"]);
    assert_eq!(api.storage_get("a").unwrap().as_deref(), Some("3"));
    assert_eq!(api.storage_get("b/c").unwrap(), None);
}

#[test]
fn storage_keeps_multimegabyte_indexes_after_host_recreation() {
    let tmp = tempfile::tempdir().unwrap();
    let value = "é".repeat(2 << 20);
    {
        let api = api(tmp.path(), Arc::default());
        api.storage_set("index", Some(value.clone())).unwrap();
    }
    let api = api(tmp.path(), Arc::default());
    assert_eq!(api.storage_get("index").unwrap().as_deref(), Some(value.as_str()));
    api.storage_set("index", None).unwrap();
    assert_eq!(api.storage_get("index").unwrap(), None);
}

#[test]
fn storage_quota_counts_utf8_keys_and_values_and_preserves_data_on_failure() {
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let key = "index";
    let mut value = "é".repeat(((64 << 20) - key.len()) / 2);
    value.push('x');
    api.storage_set(key, Some(value.clone())).unwrap();

    for (key, value) in [("x", String::new()), (key, format!("{value}x"))] {
        let err = api.storage_set(key, Some(value)).unwrap_err();
        assert!(matches!(err, HostError::Invalid(ref message) if message.contains("64 MiB")), "{err}");
    }
    assert_eq!(api.storage_keys("").unwrap(), [key]);
    assert_eq!(api.storage_get(key).unwrap().as_deref(), Some(value.as_str()));
    api.storage_set(key, Some("small".into())).unwrap();
    api.storage_set("other", Some("value".into())).unwrap();
    assert_eq!(api.storage_get("other").unwrap().as_deref(), Some("value"));
}

#[test]
fn storage_get_caches_small_entries_and_updates_on_write_delete_and_invalidate() {
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());

    // Missing key is cached as None; writing a small value updates the cache immediately.
    assert_eq!(api.storage_get("missing").unwrap(), None);
    api.storage_set("lang", Some("en".into())).unwrap();
    let storage_dir = api.shared.storage_dir(api.id());
    assert_eq!(api.storage_get("lang").unwrap().as_deref(), Some("en"));

    // Remove the on-disk file behind the cache's back to prove cached reads skip the filesystem.
    for entry in std::fs::read_dir(&storage_dir).unwrap().flatten() {
        std::fs::remove_file(entry.path()).unwrap();
    }
    assert_eq!(api.storage_get("lang").unwrap().as_deref(), Some("en"));

    // Updating a small key refreshes both disk and cache; deleting caches None.
    api.storage_set("lang", Some("fr".into())).unwrap();
    assert_eq!(api.storage_get("lang").unwrap().as_deref(), Some("fr"));
    api.storage_set("lang", None).unwrap();
    assert_eq!(api.storage_get("lang").unwrap(), None);

    // Entries larger than MAX_CACHED_STORAGE_VALUE_BYTES bypass the cache and evict prior small values.
    api.storage_set("blob", Some("small".into())).unwrap();
    assert_eq!(api.storage_get("blob").unwrap().as_deref(), Some("small"));
    let large = "x".repeat(MAX_CACHED_STORAGE_VALUE_BYTES + 1);
    api.storage_set("blob", Some(large.clone())).unwrap();
    assert!(!api.shared.storage_cache.lock().get(api.id()).unwrap().entries.contains_key("blob"));
    assert_eq!(api.storage_get("blob").unwrap().as_deref(), Some(large.as_str()));

    // Invalidation clears cached entries (used on plugin uninstall).
    api.storage_set("lang", Some("de".into())).unwrap();
    api.shared.invalidate_plugin_caches(api.id());
    assert!(api.shared.storage_cache.lock().get(api.id()).unwrap().entries.is_empty());
    assert_eq!(api.storage_get("lang").unwrap().as_deref(), Some("de"));
}

#[test]
fn settings_get_caches_schema_by_ui_revision_and_uses_single_key_lookup() {
    use std::sync::atomic::AtomicUsize;

    struct CountingWorkspace {
        full_map_calls: AtomicUsize,
        single_key_calls: AtomicUsize,
        value: Mutex<serde_json::Value>,
    }

    impl PluginWorkspace for CountingWorkspace {
        fn projects(&self) -> Vec<PathBuf> {
            Vec::new()
        }
        fn buffer_text(&self, _: &Path) -> Option<String> {
            None
        }
        fn document(&self, _: &Path) -> Option<(u64, String)> {
            None
        }
        fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
            Err(HostError::NotFound("unused".into()))
        }
        fn trusted(&self, _: &Path) -> bool {
            true
        }
        fn project_of(&self, _: &str) -> Option<PathBuf> {
            None
        }
        fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
            Ok(())
        }
        fn plugin_settings(&self, _: &str, _: Option<&Path>) -> serde_json::Map<String, serde_json::Value> {
            self.full_map_calls.fetch_add(1, Ordering::Relaxed);
            serde_json::Map::new()
        }
        fn plugin_setting(&self, _: &str, _: Option<&Path>, key: &str) -> Option<serde_json::Value> {
            self.single_key_calls.fetch_add(1, Ordering::Relaxed);
            (key == "enabled").then(|| self.value.lock().clone())
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let workspace = Arc::new(CountingWorkspace {
        full_map_calls: AtomicUsize::new(0),
        single_key_calls: AtomicUsize::new(0),
        value: Mutex::new(serde_json::json!(true)),
    });
    *api.shared.workspace.write() = Some(workspace.clone());

    let decl = |default_val: bool| ide_extension::UiContribution {
        plugin_id: api.id().into(),
        point: super::super::ui_points::SETTINGS.into(),
        key: "settings".into(),
        decl: serde_json::json!({
            "properties": [
                {
                    "key": "enabled",
                    "type": "boolean",
                    "title": "Enabled",
                    "default": default_val
                },
                {
                    "key": "fallback",
                    "type": "boolean",
                    "title": "Fallback",
                    "default": default_val
                }
            ]
        }),
    };

    let first_guard = api.shared.ui.insert(decl(false));
    assert_eq!(api.setting(None, "enabled").as_deref(), Some("true"));
    assert_eq!(api.setting(None, "fallback").as_deref(), Some("false"));
    assert_eq!(workspace.full_map_calls.load(Ordering::Relaxed), 0);
    assert_eq!(workspace.single_key_calls.load(Ordering::Relaxed), 2);
    let rev1 = api.shared.setting_schemas.read().get(api.id()).unwrap().0;
    assert_eq!(rev1, api.shared.ui.revision());

    // Dropping and re-registering bumps UiStore revision and refreshes the cached schema.
    drop(first_guard);
    let _second_guard = api.shared.ui.insert(decl(true));
    assert_eq!(api.setting(None, "fallback").as_deref(), Some("true"));
    let rev2 = api.shared.setting_schemas.read().get(api.id()).unwrap().0;
    assert_ne!(rev1, rev2);
}

#[test]
fn notification_actions_run_the_plugins_own_commands() {
    let tmp = tempfile::tempdir().unwrap();
    let api = api(tmp.path(), Arc::default());
    let _command = api.shared.ui.insert(ide_extension::UiContribution {
        plugin_id: api.id().into(),
        point: "commands".into(),
        key: "run".into(),
        decl: serde_json::json!({}),
    });
    let action = |command: &str| ide_plugin::NotificationAction {
        label: "Run".into(),
        command: command.into(),
        argument: Some("a\nb".into()),
    };
    let notify = |actions| api.notify(Some("main"), NotificationLevel::Info, "Done".into(), "".into(), actions);
    notify(vec![]).unwrap();
    notify(vec![action("run")]).unwrap();
    assert!(matches!(notify(vec![action("run"), action("other.command")]), Err(HostError::NotFound(_))));
}

#[test]
fn repository_and_search_paths_match_ipc_events() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(std::process::Command::new("git").args(["init", "-q"]).arg(tmp.path()).status().unwrap().success());
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir(root.join("src")).unwrap();
    let file = root.join("src/Example.java");
    std::fs::write(&file, "class Example {}\n").unwrap();
    let api = api(&root, Arc::default());
    let cancel = CancellationToken::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    assert_eq!(api.find_files(&root, "**/*.java", 8, &cancel, deadline).unwrap(), [to_ipc(&file)]);
    assert_eq!(api.vcs_status(&root).unwrap().unwrap().root, to_ipc(&root));
}

/// A project index that lists `files` (root-relative), whatever is on disk.
struct Indexed(PathBuf, Vec<&'static str>);
impl PluginWorkspace for Indexed {
    fn projects(&self) -> Vec<PathBuf> {
        vec![self.0.clone()]
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::Stale)
    }
    fn trusted(&self, _: &Path) -> bool {
        true
    }
    fn project_of(&self, _: &str) -> Option<PathBuf> {
        None
    }
    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
    fn indexed_files(&self, root: &Path, matches: &dyn Fn(&Path) -> bool, limit: usize) -> Option<Vec<PathBuf>> {
        (root == self.0).then(|| {
            self.1.iter().map(Path::new).filter(|rel| matches(rel)).take(limit).map(|rel| root.join(rel)).collect()
        })
    }
}

#[test]
fn find_files_uses_the_project_index_when_there_is_one() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let api = api(&root, Arc::default());
    let cancel = CancellationToken::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    *api.shared.workspace.write() = Some(Arc::new(Indexed(
        root.clone(),
        vec!["src/b/UserMapper.xml", "src/a/OrderMapper.xml", ".idea/workspace.xml", ".git/index.xml", "pom.xml"],
    )));
    // Listed by the index, not walked: none of these exist on disk.
    assert_eq!(
        api.find_files(&root, "**/*Mapper.xml", 10, &cancel, deadline).unwrap(),
        [to_ipc(&root.join("src/a/OrderMapper.xml")), to_ipc(&root.join("src/b/UserMapper.xml"))]
    );
    // Hidden folders are visited like any project scope; `.git` internals are not.
    assert_eq!(api.find_files(&root, "**/*.xml", 10, &cancel, deadline).unwrap().len(), 4);
    assert_eq!(
        api.find_files(&root, ".idea/*.xml", 10, &cancel, deadline).unwrap(),
        [to_ipc(&root.join(".idea/workspace.xml"))]
    );
    assert_eq!(api.find_files(&root, "**/*.xml", 1, &cancel, deadline).unwrap().len(), 1);
    // Brace / character-class globs bypass literal basename pre-filtering cleanly.
    assert_eq!(
        api.find_files(&root, "**/{pom,workspace}.{xml,yml}", 10, &cancel, deadline).unwrap(),
        [to_ipc(&root.join(".idea/workspace.xml")), to_ipc(&root.join("pom.xml"))]
    );
    // Another root: no index covers it, so the disk is walked.
    let other = root.join("other");
    std::fs::create_dir_all(other.join(".config/tool")).unwrap();
    std::fs::write(other.join("a.xml"), "").unwrap();
    std::fs::write(other.join(".config/tool/index.xml"), "").unwrap();
    assert_eq!(api.find_files(&other, "*.xml", 10, &cancel, deadline).unwrap(), [to_ipc(&other.join("a.xml"))]);
    assert_eq!(
        api.find_files(&other, ".config/tool/*.xml", 10, &cancel, deadline).unwrap(),
        [to_ipc(&other.join(".config/tool/index.xml"))]
    );
}

#[test]
fn find_files_honours_deadline_and_cancellation() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    std::fs::write(root.join("Chart.yaml"), "name: demo\n").unwrap();
    let api = api(&root, Arc::default());

    // Past deadline returns a recoverable failure instead of completing or hanging.
    let expired = Instant::now().checked_sub(Duration::from_millis(1)).unwrap_or_else(Instant::now);
    let err = api.find_files(&root, "**/Chart.yaml", 10, &CancellationToken::new(), expired).unwrap_err();
    assert!(matches!(err, HostError::Failed(ref msg) if msg.contains("timed out")), "{err:?}");

    // Cancelled token returns HostError::Cancelled.
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = api.find_files(&root, "**/Chart.yaml", 10, &cancel, Instant::now() + Duration::from_secs(5)).unwrap_err();
    assert!(matches!(err, HostError::Cancelled), "{err:?}");

    // GlobNameFilter soundness across exact, affix, wildcard, and metacharacter patterns.
    assert!(GlobNameFilter::from_glob("**/Chart.yaml").matches("Chart.yaml"));
    assert!(!GlobNameFilter::from_glob("**/Chart.yaml").matches("Chart.yml"));
    assert!(GlobNameFilter::from_glob("**/*Mapper.xml").matches("UserMapper.xml"));
    assert!(!GlobNameFilter::from_glob("**/*Mapper.xml").matches("pom.xml"));
    assert!(GlobNameFilter::from_glob("**/values-*.yaml").matches("values-prod.yaml"));
    assert!(!GlobNameFilter::from_glob("**/values-*.yaml").matches("values.yaml"));
    assert!(GlobNameFilter::from_glob("**/a*b").matches("ab"));
    assert!(!GlobNameFilter::from_glob("**/a*b").matches("a"));
    assert!(GlobNameFilter::from_glob("**/{Chart,values}.yaml").matches("anything"));
    assert!(GlobNameFilter::from_glob("**/Chart.y?ml").matches("anything"));
    assert!(GlobNameFilter::from_glob("src/**").matches("anything"));
}

/// A workspace whose container root has no files: the member holds them.
struct Members(PathBuf, Vec<PathBuf>);
impl PluginWorkspace for Members {
    fn projects(&self) -> Vec<PathBuf> {
        vec![self.0.clone()]
    }
    fn member_roots(&self, root: &Path) -> Vec<PathBuf> {
        if root == self.0 { self.1.clone() } else { Vec::new() }
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::Stale)
    }
    fn trusted(&self, _: &Path) -> bool {
        true
    }
    fn project_of(&self, _: &str) -> Option<PathBuf> {
        None
    }
    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
}

#[test]
fn find_files_cover_workspace_members() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (root, member) = (base.join("workspace"), base.join("member"));
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    std::fs::create_dir_all(member.join("src")).unwrap();
    std::fs::write(root.join(".openidea/workspace.json"), "{}").unwrap();
    std::fs::write(member.join("src/UserMapper.xml"), "<mapper/>").unwrap();
    let api = api(&root, Arc::default());
    let cancel = CancellationToken::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    *api.shared.workspace.write() = Some(Arc::new(Members(root.clone(), vec![member.clone()])));
    // The container holds no sources: the member's files are project scope.
    assert_eq!(
        api.find_files(&root, "**/*Mapper.xml", 10, &cancel, deadline).unwrap(),
        [to_ipc(&member.join("src/UserMapper.xml"))]
    );
    // A member root lists its own files, like any project root.
    assert_eq!(
        api.find_files(&member, "src/*.xml", 10, &cancel, deadline).unwrap(),
        [to_ipc(&member.join("src/UserMapper.xml"))]
    );
    // And a path outside the group is never listed.
    std::fs::write(base.join("OutsideMapper.xml"), "<mapper/>").unwrap();
    assert!(api.find_files(&root, "**/*Mapper.xml", 10, &cancel, deadline).unwrap().len() == 1);
}

#[test]
fn process_environment_only_adds_variables() {
    let tmp = tempfile::tempdir().unwrap();
    // Environment overrides must be rejected before spawn, so no executable is needed.
    let binary = tmp.path().join("lint.exe");
    std::fs::write(&binary, "not an executable").unwrap();
    let pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>> = Arc::default();
    pins.write().insert(("acme.lint".into(), "process:lint".into()), ProgramPin::approve(&binary).unwrap());
    let api = api(tmp.path(), pins);
    let inherited = std::env::vars_os()
        .find(|(key, _)| {
            !env_name_eq(key, "PATH".as_ref()) && key.to_str().is_some_and(|key| !key.is_empty() && !key.contains('='))
        })
        .unwrap()
        .0
        .into_string()
        .unwrap();
    for key in ["PATH".to_owned(), "LD_PRELOAD".to_owned(), "NODE_OPTIONS".to_owned(), inherited] {
        let cmd = ProcessCommand {
            program: "lint".into(),
            env: vec![(key.clone(), "replacement".into())],
            ..Default::default()
        };
        let err =
            api.run_process(cmd.clone(), None, None, &CancellationToken::new(), Duration::from_secs(5)).unwrap_err();
        assert!(matches!(err, HostError::Invalid(ref message) if message.contains(&key)), "{err}");
        let err = api.start_process(cmd, None, None).unwrap_err();
        assert!(matches!(err, HostError::Invalid(ref message) if message.contains(&key)), "{err}");
    }
}

#[test]
fn process_environment_uses_prepared_values_and_windows_key_rules() {
    let mut cmd = StdCommand::new("unused");
    ide_core::process::prepare(&mut cmd);
    cmd.env("OPENIDEA_PREPARED_ENV", "login-shell");
    let err = append_process_env(&mut cmd, &[("OPENIDEA_PREPARED_ENV".into(), "override".into())]).unwrap_err();
    assert!(err.to_string().contains("OPENIDEA_PREPARED_ENV"));
    for name in ["", "BAD=KEY", "BAD\0KEY"] {
        assert!(append_process_env(&mut cmd, &[(name.into(), "value".into())]).is_err());
    }
    for value in ["bad\0value".to_owned(), "x".repeat(4097)] {
        assert!(append_process_env(&mut cmd, &[("OPENIDEA_NEW_ENV".into(), value)]).is_err());
    }
    assert!(
        append_process_env(
            &mut cmd,
            &[("OPENIDEA_NEW_ENV".into(), "a".into()), ("OPENIDEA_NEW_ENV".into(), "b".into())]
        )
        .is_err()
    );
    assert_eq!(env_name_eq("PATH".as_ref(), "Path".as_ref()), cfg!(windows));
    #[cfg(windows)]
    {
        assert!(append_process_env(&mut cmd, &[("pAtH".into(), "override".into())]).is_err());
        assert!(env_name_eq("Ä_KEY".as_ref(), "ä_key".as_ref()));
    }
    cmd.env_remove("OPENIDEA_REMOVED_ENV");
    append_process_env(&mut cmd, &[("OPENIDEA_REMOVED_ENV".into(), "added".into())]).unwrap();
    assert_eq!(cmd.get_envs().find(|(k, _)| *k == "OPENIDEA_REMOVED_ENV").unwrap().1, Some("added".as_ref()));
}

#[test]
fn process_output_preserves_partial_utf8_and_bounds_replacement_text() {
    let mut bytes = vec![0xe4, 0xb8];
    assert_eq!(take_text(&mut bytes, 1, false), "");
    bytes.extend_from_slice(&[0xad, b'x']);
    assert_eq!(take_text(&mut bytes, 1, false), "中");
    assert_eq!(take_text(&mut bytes, 0, false), "x");
    let mut bytes = vec![0xff; MAX_PENDING];
    let text = take_text(&mut bytes, MAX_PENDING, true);
    assert!(text.len() <= MAX_PENDING);
    assert!(!bytes.is_empty());
    assert_eq!(take_text(&mut vec![0xe4, 0xb8], 8, true), "�");
}

#[cfg(unix)]
fn shell_api(dir: &Path) -> PluginApi {
    let pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>> = Arc::default();
    pins.write().insert(("acme.lint".into(), "process:sh".into()), ProgramPin::approve(Path::new("/bin/sh")).unwrap());
    api(dir, pins)
}

#[cfg(unix)]
fn shell(script: &str) -> ProcessCommand {
    ProcessCommand {
        program: "sh".into(),
        args: vec!["-c".into(), script.into()],
        env: Vec::new(),
        approval_root: None,
    }
}

#[cfg(unix)]
#[test]
fn process_handles_are_bounded_scoped_and_released() {
    let tmp = tempfile::tempdir().unwrap();
    let api = shell_api(tmp.path());
    let mut ids = Vec::new();
    for _ in 0..MAX_PROCESSES {
        ids.push(api.start_process(shell("exec cat"), None, Some("main")).unwrap());
    }
    assert!(matches!(api.start_process(shell("exec cat"), None, None), Err(HostError::Invalid(_))));
    let proc = api.process(ids[0]).unwrap();
    api.release_process(ids[0]);
    assert!(proc.state.lock().child.try_wait().unwrap().is_some());
    assert!(api.process(ids[0]).is_err());
    let other = api.start_process(shell("exec cat"), None, Some("other")).unwrap();
    api.shared.forget_client("main");
    assert!(api.process(ids[1]).is_err());
    assert!(api.process(other).is_ok());
    assert!(matches!(api.start_process(shell("exec cat"), None, Some("main")), Err(HostError::Cancelled)));
    api.shared.kill_processes(api.id());
    assert!(api.shared.processes.lock().is_empty());
}

#[cfg(unix)]
#[test]
fn process_stdin_timeout_and_stop_do_not_deadlock() {
    let tmp = tempfile::tempdir().unwrap();
    let api = Arc::new(shell_api(tmp.path()));
    for stop in [false, true] {
        let id = api.start_process(shell("exec sleep 60"), None, Some("main")).unwrap();
        let proc = api.process(id).unwrap();
        let writer = api.clone();
        let thread = std::thread::spawn(move || {
            writer.write_process(id, &"x".repeat(1 << 20), &CancellationToken::new(), Duration::from_millis(150))
        });
        if stop {
            std::thread::sleep(Duration::from_millis(30));
            api.shared.kill_processes(api.id());
        }
        assert!(thread.join().unwrap().is_err());
        assert!(proc.state.lock().child.try_wait().unwrap().is_some());
        api.release_process(id);
    }
}

#[cfg(unix)]
#[test]
fn process_parent_exit_closes_descendant_pipes() {
    let tmp = tempfile::tempdir().unwrap();
    let api = shell_api(tmp.path());
    let token = CancellationToken::new();
    let before = Instant::now();
    let out = api.run_process(shell("sleep 60 & echo done"), None, None, &token, Duration::from_millis(300)).unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!(out.stdout.trim(), "done");
    assert!(before.elapsed() < Duration::from_secs(5));
    let id = api.start_process(shell("sleep 60 & echo done"), None, None).unwrap();
    let out = api.wait_process(id, MAX_PENDING, Duration::from_millis(300), &token).unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!(out.stdout.trim(), "done");
    assert_eq!(api.process(id).unwrap().state.lock().readers, 0);
    api.release_process(id);
}

#[cfg(unix)]
#[test]
fn run_process_returns_output_when_descendant_holds_pipe() {
    let tmp = tempfile::tempdir().unwrap();
    let api = shell_api(tmp.path());
    let pid_file = tmp.path().join("descendant.pid");
    let helper = tmp.path().join("hold.py");
    std::fs::write(
        &helper,
        "import os, sys, time\n\
         pid = os.fork()\n\
         if pid == 0:\n\
         \tos.setsid()\n\
         \topen(sys.argv[1], 'w').write(str(os.getpid()))\n\
         \ttime.sleep(20)\n\
         \tos._exit(0)\n\
         print('done', flush=True)\n",
    )
    .unwrap();
    let script = format!("python3 {} {}", helper.display(), pid_file.display());
    let token = CancellationToken::new();
    let (tx, rx) = std::sync::mpsc::channel();
    let started = Instant::now();
    std::thread::spawn(move || {
        let _ = tx.send(api.run_process(shell(&script), None, None, &token, Duration::from_secs(2)));
    });
    let outcome = rx.recv_timeout(Duration::from_secs(4));
    if let Ok(pid) = std::fs::read_to_string(&pid_file)
        && let Ok(pid) = pid.trim().parse::<i32>()
    {
        let _ = std::process::Command::new("kill").args(["-KILL", &pid.to_string()]).status();
    }
    let out = outcome.expect("run_process hung after the child exited while a descendant held the pipe").unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!(out.stdout.trim(), "done");
    assert!(started.elapsed() < Duration::from_secs(4));
}

/// Only new variables may be added: the IDE's own PAC proxy must not take a proxy's name.
#[cfg(unix)]
#[test]
fn a_process_call_may_name_a_proxy_over_the_pac_forwarder() {
    use ide_core::proxy_settings::{ProxyMode, ProxySettings, set_proxy};
    let _alone = crate::shell_env::tests::PROXY.lock();
    crate::shell_env::tests::use_forwarder();
    let tmp = tempfile::tempdir().unwrap();
    let run = || {
        let mut cmd = shell("echo $HTTPS_PROXY $https_proxy");
        cmd.env = vec![("HTTPS_PROXY".into(), "http://mine:1".into())];
        shell_api(tmp.path()).run_process(cmd, None, None, &CancellationToken::new(), Duration::from_secs(5))
    };
    // The user's manual proxy is not the plugin's to replace.
    set_proxy(ProxySettings { mode: ProxyMode::Manual, host: "manual".into(), ..Default::default() });
    let refused = run();
    set_proxy(ProxySettings::default());
    assert!(matches!(&refused, Err(HostError::Invalid(why)) if why.contains("already exists")), "{refused:?}");
    if !ide_core::proxy_settings::PROXY_ENV.iter().any(|n| ide_core::process::host_var_os(n).is_some()) {
        assert_eq!(run().unwrap().stdout, "http://mine:1\n");
    }
}

#[cfg(unix)]
#[test]
fn process_output_is_drained_and_retention_is_bounded() {
    let tmp = tempfile::tempdir().unwrap();
    let api = shell_api(tmp.path());
    let token = CancellationToken::new();
    // stdout within the limit comes back whole; stderr beyond it is truncated (stdout beyond it fails).
    let cmd = shell(&format!("head -c 5242880 /dev/zero; head -c {} /dev/zero >&2", MAX_OUTPUT + (1 << 20)));
    let out = api.run_process(cmd.clone(), None, None, &token, Duration::from_secs(5)).unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!((out.stdout.len(), out.stderr.len()), (5 << 20, MAX_OUTPUT));
    let id = api.start_process(cmd, None, None).unwrap();
    let out = api.wait_process(id, MAX_PENDING, Duration::from_secs(5), &token).unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!((out.stdout.len(), out.stderr.len()), (MAX_PENDING, MAX_PENDING));
    let state = api.process(id).unwrap();
    let state = state.state.lock();
    assert!(state.stdout.is_empty() && state.stderr.is_empty());
    drop(state);
    api.release_process(id);
}

#[cfg(unix)]
#[test]
fn the_status_comes_with_the_last_of_the_output() {
    let tmp = tempfile::tempdir().unwrap();
    let api = shell_api(tmp.path());
    let token = CancellationToken::new();
    let id = api.start_process(shell("printf 'abcdefghij'; printf 'xyz' >&2"), None, None).unwrap();
    let first = api.wait_process(id, 4, Duration::from_secs(5), &token).unwrap();
    assert_eq!((first.stdout.as_str(), first.stderr.as_str(), first.status), ("abcd", "xyz", None));
    let mut stdout = first.stdout;
    let status = loop {
        let chunk = api.poll_process(id, 4).unwrap();
        stdout.push_str(&chunk.stdout);
        if let Some(status) = chunk.status {
            break status;
        }
    };
    assert_eq!((stdout.as_str(), status), ("abcdefghij", 0));
    api.release_process(id);
}

fn test_proc_api(dir: &Path) -> (PluginApi, impl Fn(&str, &str) -> ProcessCommand) {
    let pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>> = Arc::default();
    #[cfg(unix)]
    let (prog, path) = ("sh", PathBuf::from("/bin/sh"));
    #[cfg(windows)]
    let (prog, path) = {
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        ("powershell", PathBuf::from(sysroot).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
    };

    pins.write().insert(("acme.lint".into(), format!("process:{prog}")), ProgramPin::approve(&path).unwrap());
    let api = api(dir, pins);
    let cmd = move |unix_script: &str, win_script: &str| {
        #[cfg(unix)]
        {
            let _ = win_script;
            ProcessCommand {
                program: prog.into(),
                args: vec!["-c".into(), unix_script.into()],
                env: Vec::new(),
                approval_root: None,
            }
        }
        #[cfg(windows)]
        {
            let _ = unix_script;
            ProcessCommand {
                program: prog.into(),
                args: vec!["-NoProfile".into(), "-Command".into(), win_script.into()],
                env: Vec::new(),
                approval_root: None,
            }
        }
    };
    (api, cmd)
}

#[test]
fn start_stream_lossless_backpressure_fast_producer() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let cmd = make_cmd("head -c 65536 /dev/zero | tr '\\0' 'A'", "[Console]::Out.Write('A' * 65536)");
    let options = ProcessOptions { buffer_bytes: Some(4096), max_output_bytes: Some(1 << 20) };
    let id = api.start_process_stream(cmd, None, None, Some(options), None).unwrap();
    let mut total_out = String::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        let chunk = api.poll_process(id, 1024).unwrap();
        total_out.push_str(&chunk.stdout);
        if let Some(status) = chunk.status {
            break status;
        }
        assert!(Instant::now() < deadline, "timed out waiting for process completion");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(status, 0);
    assert_eq!(total_out.len(), 65536);
    assert!(total_out.chars().all(|c| c == 'A'));
    api.release_process(id);
}

#[test]
fn start_stream_dual_stream_concurrency() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let cmd = make_cmd(
        "head -c 10000 /dev/zero | tr '\\0' 'O'; head -c 10000 /dev/zero | tr '\\0' 'E' >&2",
        "[Console]::Out.Write('O' * 10000); [Console]::Error.Write('E' * 10000)",
    );
    let options = ProcessOptions { buffer_bytes: Some(4096), max_output_bytes: Some(1 << 20) };
    let id = api.start_process_stream(cmd, None, None, Some(options), None).unwrap();
    let mut total_stdout = String::new();
    let mut total_stderr = String::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        let chunk = api.poll_process(id, 1024).unwrap();
        total_stdout.push_str(&chunk.stdout);
        total_stderr.push_str(&chunk.stderr);
        if let Some(status) = chunk.status {
            break status;
        }
        assert!(Instant::now() < deadline, "timed out waiting for dual streams");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(status, 0);
    assert_eq!(total_stdout.len(), 10000);
    assert_eq!(total_stderr.len(), 10000);
    assert!(total_stdout.chars().all(|c| c == 'O'));
    assert!(total_stderr.chars().all(|c| c == 'E'));
    api.release_process(id);
}

#[test]
fn start_stream_total_limit_overflow() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let cmd = make_cmd("head -c 2097152 /dev/zero | tr '\\0' 'X'", "[Console]::Out.Write('X' * 2097152)");
    let options = ProcessOptions { buffer_bytes: Some(4096), max_output_bytes: Some(1 << 20) };
    let id = api.start_process_stream(cmd, None, None, Some(options), None).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut err = None;
    while Instant::now() < deadline {
        match api.poll_process(id, 65536) {
            Ok(chunk) => {
                if chunk.status.is_some() {
                    break;
                }
            }
            Err(e) => {
                err = Some(e);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let err = err.expect("expected overflow error");
    assert!(matches!(err, HostError::Failed(ref msg) if msg.contains("exceeded 1 MiB limit")), "{err}");
    api.release_process(id);
}

#[test]
fn run_captured_configurable_limits() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let token = CancellationToken::new();
    let cmd = make_cmd("head -c 2097152 /dev/zero | tr '\\0' 'Z'", "[Console]::Out.Write('Z' * 2097152)");
    let opts_ok = ProcessOptions { max_output_bytes: Some(4 << 20), buffer_bytes: None };
    let out = api
        .run_process_with_options(cmd.clone(), None, None, &token, Duration::from_secs(10), Some(opts_ok), None)
        .unwrap();
    assert_eq!(out.status, Some(0));
    assert_eq!(out.stdout.len(), 2097152);

    let opts_fail = ProcessOptions { max_output_bytes: Some(1 << 20), buffer_bytes: None };
    let err = api
        .run_process_with_options(cmd, None, None, &token, Duration::from_secs(10), Some(opts_fail), None)
        .unwrap_err();
    assert!(matches!(err, HostError::Failed(ref msg) if msg.contains("stdout exceeded 1 MiB limit")), "{err}");

    // Stderr overflow in run_captured also fails explicitly
    let cmd_err = make_cmd("head -c 2097152 /dev/zero >&2", "[Console]::Error.Write('E' * 2097152)");
    let err = api
        .run_process_with_options(cmd_err, None, None, &token, Duration::from_secs(10), Some(opts_fail), None)
        .unwrap_err();
    assert!(matches!(err, HostError::Failed(ref msg) if msg.contains("stderr exceeded 1 MiB limit")), "{err}");
}

#[test]
fn start_stream_wait_drains_producer_larger_than_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let token = CancellationToken::new();
    // Emits 64 KiB, which is 16x larger than the 4 KiB buffer. Calling wait drains without blocking on pipe.
    let cmd = make_cmd("head -c 65536 /dev/zero | tr '\\0' 'W'", "[Console]::Out.Write('W' * 65536)");
    let options = ProcessOptions { buffer_bytes: Some(4096), max_output_bytes: Some(1 << 20) };
    let id = api.start_process_stream(cmd, None, None, Some(options), None).unwrap();
    let chunk = api.wait_process(id, 100_000, Duration::from_secs(10), &token).unwrap();
    assert_eq!(chunk.status, Some(0));
    assert_eq!(chunk.stdout.len(), 65536);
    assert!(chunk.stdout.chars().all(|c| c == 'W'));
    api.release_process(id);
}

#[test]
fn start_stream_cancellation_terminates_child() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make_cmd) = test_proc_api(tmp.path());
    let cmd = make_cmd("sleep 60", "Start-Sleep -Seconds 60");
    let id = api.start_process_stream(cmd, None, None, None, None).unwrap();
    let proc = api.process(id).unwrap();
    api.kill_process(id).unwrap();
    assert!(proc.state.lock().child.try_wait().unwrap().is_some());
    api.release_process(id);
}

fn grant_process(api: &PluginApi, subject: &Subject, cap: &Capability) {
    api.shared.ledger.lock().confirm(
        &ide_extension::ledger::Request {
            subject: subject.clone(),
            plugin_id: api.id(),
            version: "1.0.0",
            package_hash: "h",
            required: vec![cap.clone()],
            optional: vec![],
            apis: BTreeMap::new(),
        },
        &[],
        BTreeMap::new(),
    );
}

#[test]
fn program_state_approval_rechecks_consent_and_enables_start() {
    let tmp = tempfile::tempdir().unwrap();
    let (api, make) = test_proc_api(tmp.path());
    let cmd = make("exit 0", "exit 0");
    let cap = Capability::Process(cmd.program.clone());
    let subject = Subject::Installed(api.id().into());
    let path = api.shared.pins.write().remove(&(api.id().into(), cap.to_string())).unwrap().path;
    *api.shared.path_var.write() = Arc::new(move || Some(path.parent().unwrap().as_os_str().to_owned()));
    let cancel = CancellationToken::new();
    let approve = || api.approve_program(&subject, &cmd.program, "main", &cancel);
    let confirm = |revoke: bool| {
        std::thread::scope(|scope| {
            let call = scope.spawn(approve);
            let prompt = pending_prompt(&api);
            if revoke {
                api.shared.ledger.lock().set(&subject, &cap, false);
            }
            assert!(api.shared.answer_prompt(prompt, Some(vec!["allow".into()])));
            call.join().unwrap()
        })
    };
    grant_process(&api, &subject, &cap);
    assert!(matches!(confirm(true), Err(HostError::Denied(_))));
    assert!(api.approved_program(&cmd.program).is_err());
    grant_process(&api, &subject, &cap);
    confirm(false).unwrap();
    assert_eq!(api.program_state(&subject, &cmd.program, None).unwrap(), ProgramState::Ready);
    assert!(matches!(approve(), Err(HostError::Invalid(_))));
    let id = api.start_process(cmd, None, Some("main")).unwrap();
    api.release_process(id);
}

#[test]
fn programs_run_only_as_approved() {
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("lint");
    std::fs::write(&bin, "#!/bin/sh\n").unwrap();
    let pins: Arc<RwLock<HashMap<(String, String), ProgramPin>>> = Arc::default();
    let api = api(tmp.path(), pins.clone());

    // Allowed while the program was missing: say how to fix it rather than "not granted".
    let err = api.approved_program("lint").unwrap_err().to_string();
    assert!(
        err.contains("was not found on PATH when this permission was allowed") && err.contains("Reset executable"),
        "{err}"
    );

    pins.write().insert(("acme.lint".into(), "process:lint".into()), ProgramPin::approve(&bin).unwrap());
    assert_eq!(api.approved_program("lint").unwrap(), bin);

    std::fs::write(&bin, "#!/bin/sh\necho replaced\n").unwrap();
    assert!(
        matches!(api.approved_program("lint"), Err(HostError::Denied(e)) if e.contains("changed since it was approved"))
    );
}
#[test]
fn redirects_check_grants_before_connecting_and_downgrades_require_http() {
    assert_eq!(
        redirect_capability(&"https://localhost/start".parse().unwrap(), &"http://localhost/end".parse().unwrap())
            .unwrap(),
        Capability::NetHttp("localhost".into())
    );
    let source = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let target = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    target.set_nonblocking(true).unwrap();
    let source_port = source.local_addr().unwrap().port();
    let target_port = target.local_addr().unwrap().port();
    let worker = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = source.accept().unwrap();
        let mut buf = [0; 4096];
        let _ = stream.read(&mut buf);
        write!(stream, "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target_port}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let api = api(dir.path(), Arc::default());
    let result = api.fetch(
        HttpRequest {
            method: "GET".into(),
            url: format!("http://localhost:{source_port}/"),
            headers: Vec::new(),
            body: None,
            timeout: Duration::from_secs(2),
            grants: vec![Capability::Net("localhost".into())],
            follow_redirects: true,
        },
        &CancellationToken::new(),
    );
    assert!(matches!(result, Err(HostError::Denied(cap)) if cap == "net:127.0.0.1"));
    assert!(target.accept().is_err(), "ungranted target must never receive a connection");
    worker.join().unwrap();
}

#[test]
fn fetch_accepts_responses_up_to_16_mib_and_rejects_larger_bodies() {
    fn serve_bytes(total: usize) -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0; 4096];
            let _ = stream.read(&mut buf);
            let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n");
            if stream.write_all(header.as_bytes()).is_err() {
                return;
            }
            let chunk = [b'x'; 64 << 10];
            let mut sent = 0;
            while sent < total {
                let n = (total - sent).min(chunk.len());
                if stream.write_all(&chunk[..n]).is_err() {
                    break;
                }
                sent += n;
            }
        });
        (port, handle)
    }

    let dir = tempfile::tempdir().unwrap();
    let api = api(dir.path(), Arc::default());

    let (ok_port, ok_worker) = serve_bytes(10 << 20);
    let resp = api
        .fetch(
            HttpRequest {
                method: "GET".into(),
                url: format!("http://127.0.0.1:{ok_port}/"),
                headers: Vec::new(),
                body: None,
                timeout: Duration::from_secs(10),
                grants: vec![Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .expect("10 MiB response within 16 MiB limit succeeds");
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body.len(), 10 << 20);
    ok_worker.join().unwrap();

    let (big_port, big_worker) = serve_bytes(MAX_RESPONSE + (1 << 20));
    let err = api
        .fetch(
            HttpRequest {
                method: "GET".into(),
                url: format!("http://127.0.0.1:{big_port}/"),
                headers: Vec::new(),
                body: None,
                timeout: Duration::from_secs(10),
                grants: vec![Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .expect_err("response exceeding 16 MiB fails explicitly");
    assert!(matches!(&err, HostError::Failed(msg) if msg.contains("response larger than 16 MiB")), "{err:?}");
    big_worker.join().unwrap();
}

#[test]
fn fetch_expands_secrets_in_utf8_request_bodies_and_form_encodes_values() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn echo_body_server() -> (u16, std::thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break raw.len();
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
            let content_len: usize = head
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok()).flatten()
                })
                .unwrap_or(0);
            while raw.len() < header_end + content_len {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
            }
            let body = raw[header_end..header_end + content_len].to_vec();
            let resp_head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(resp_head.as_bytes());
            let _ = stream.write_all(&body);
            body
        });
        (port, handle)
    }

    let dir = tempfile::tempdir().unwrap();
    let api = api_with_version(dir.path(), Arc::default(), "1.23");
    api.shared.secrets.read().set(api.id(), "refresh", Some("xoxe-1+a/b=c&d")).unwrap();
    api.shared.secrets.read().set(api.id(), "raw_tok", Some("tok-123")).unwrap();

    // 1. application/x-www-form-urlencoded percent-encodes substituted secrets and refreshes Content-Length.
    let (form_port, form_worker) = echo_body_server();
    let form_body = b"grant_type=refresh_token&refresh_token={{secret:refresh}}".to_vec();
    let resp = api
        .fetch(
            HttpRequest {
                method: "POST".into(),
                url: format!("http://127.0.0.1:{form_port}/oauth/token"),
                headers: vec![
                    ("Content-Type".into(), "application/x-www-form-urlencoded; charset=utf-8".into()),
                    ("Content-Length".into(), "1".into()),
                ],
                body: Some(form_body),
                timeout: Duration::from_secs(5),
                grants: vec![Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, b"grant_type=refresh_token&refresh_token={{secret:refresh}}");
    let received_form = String::from_utf8(form_worker.join().unwrap()).unwrap();
    assert_eq!(received_form, "grant_type=refresh_token&refresh_token=xoxe-1%2Ba%2Fb%3Dc%26d");

    // 2. Non-form UTF-8 bodies (e.g. JSON) perform raw substitution without re-expanding secret contents.
    let (json_port, json_worker) = echo_body_server();
    let resp = api
        .fetch(
            HttpRequest {
                method: "POST".into(),
                url: format!("http://127.0.0.1:{json_port}/api"),
                headers: vec![("Content-Type".into(), "application/json".into())],
                body: Some(br#"{"token":"{{secret:raw_tok}}"}"#.to_vec()),
                timeout: Duration::from_secs(5),
                grants: vec![Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, br#"{"token":"{{secret:raw_tok}}"}"#);
    assert_eq!(String::from_utf8(json_worker.join().unwrap()).unwrap(), r#"{"token":"tok-123"}"#);

    // 3. Binary bodies pass through untouched, including marker bytes.
    let (bin_port, bin_worker) = echo_body_server();
    let bin = b"\xFF{{secret:refresh}}".to_vec();
    let resp = api
        .fetch(
            HttpRequest {
                method: "POST".into(),
                url: format!("http://127.0.0.1:{bin_port}/upload"),
                headers: vec![("Content-Type".into(), "application/octet-stream".into())],
                body: Some(bin.clone()),
                timeout: Duration::from_secs(5),
                grants: vec![Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .unwrap();
    assert_eq!(resp.status, 200);
    assert_eq!(resp.body, bin);
    let _ = bin_worker.join().unwrap();

    // 4. Only the calling plugin's secrets are available after a net grant.
    let forbidden = TcpListener::bind("127.0.0.1:0").unwrap();
    forbidden.set_nonblocking(true).unwrap();
    let mut request = HttpRequest {
        method: "POST".into(),
        url: format!("http://127.0.0.1:{}/", forbidden.local_addr().unwrap().port()),
        headers: Vec::new(),
        body: Some(b"{{secret:refresh}}".to_vec()),
        timeout: Duration::from_secs(1),
        grants: Vec::new(),
        follow_redirects: true,
    };
    assert!(matches!(api.fetch(request.clone(), &CancellationToken::new()), Err(HostError::Denied(_))));
    assert_eq!(forbidden.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    request.grants.push(Capability::Net("127.0.0.1".into()));
    let legacy = api_with_version(dir.path(), Arc::default(), "1.22");
    let (builder, _) = legacy.http_request(request).unwrap();
    let built = builder.build().unwrap();
    assert_eq!(built.body().unwrap().as_bytes(), Some(b"{{secret:refresh}}".as_slice()));

    api.shared.secrets.read().set("other.plugin", "unset", Some("private-to-other-plugin")).unwrap();
    let missing = api.fetch(
        HttpRequest {
            method: "POST".into(),
            url: "http://127.0.0.1:9/".into(),
            headers: vec![("Content-Type".into(), "application/x-www-form-urlencoded".into())],
            body: Some(b"refresh_token={{secret:unset}}".to_vec()),
            timeout: Duration::from_secs(1),
            grants: vec![Capability::Net("127.0.0.1".into())],
            follow_redirects: true,
        },
        &CancellationToken::new(),
    );
    assert!(matches!(missing, Err(HostError::NotFound(_))), "{missing:?}");

    // 5. Expanded body exceeding MAX_REQUEST_BODY fails incrementally during substitution.
    api.shared.secrets.read().set(api.id(), "big", Some(&"a".repeat(4096))).unwrap();
    let bomb = "{{secret:big}}".repeat((MAX_REQUEST_BODY / 4096) + 2).into_bytes();
    let too_big = api.fetch(
        HttpRequest {
            method: "POST".into(),
            url: "http://127.0.0.1:9/".into(),
            headers: vec![("Content-Type".into(), "text/plain".into())],
            body: Some(bomb),
            timeout: Duration::from_secs(1),
            grants: vec![Capability::Net("127.0.0.1".into())],
            follow_redirects: true,
        },
        &CancellationToken::new(),
    );
    assert!(matches!(too_big, Err(HostError::Invalid(ref msg)) if msg.contains("8 MiB")), "{too_big:?}");

    // 6. Repeated placeholders look up each secret name only once per expansion.
    let lookups = std::cell::Cell::new(0usize);
    let expanded = fill_secrets_with(
        "a={{secret:k}}&b={{secret:k}}&c={{secret:k}}",
        Some(MAX_REQUEST_BODY),
        |name| {
            lookups.set(lookups.get() + 1);
            (name == "k").then(|| "x+y=z".into())
        },
        percent_encode_form_value,
    )
    .unwrap();
    assert_eq!(expanded, "a=x%2By%3Dz&b=x%2By%3Dz&c=x%2By%3Dz");
    assert_eq!(lookups.get(), 1);
}

#[test]
fn output_ring_keeps_utf8_and_is_withdrawn_on_stop() {
    let dir = tempfile::tempdir().unwrap();
    let api = api(dir.path(), Arc::default());
    api.output_write("build", Some(&"😀".repeat(300_000))).unwrap();
    let buffer = api.shared.output.lock().get(&(api.id().into(), "build".into())).cloned().unwrap();
    assert_eq!(buffer.len(), 1 << 20);
    api.output_write("build", Some("x")).unwrap();
    let buffer = api.shared.output.lock().get(&(api.id().into(), "build".into())).cloned().unwrap();
    assert!(buffer.len() <= 1 << 20 && buffer.ends_with('x'));
    api.output_write("build", None).unwrap();
    assert!(api.shared.output.lock().get(&(api.id().into(), "build".into())).unwrap().is_empty());
    api.shared.clear_plugin(api.id(), true);
    assert!(api.shared.output.lock().is_empty());
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    #[test]
    fn remote_urls_lose_their_credentials() {
        for (url, expected) in [
            ("https://user:ghp_token@github.com/o/r.git", "https://github.com/o/r.git"),
            ("https://token@gitlab.com/o/r", "https://gitlab.com/o/r"),
            ("ssh://git@host:2222/o/r.git", "ssh://host:2222/o/r.git"),
            ("https://github.com/o/r.git", "https://github.com/o/r.git"),
            ("https://github.com/o/r@v1", "https://github.com/o/r@v1"),
            ("git@github.com:o/r.git", "git@github.com:o/r.git"),
            ("/srv/git/r.git", "/srv/git/r.git"),
        ] {
            assert_eq!(without_credentials(url), expected, "{url}");
        }
        assert!(matches!(from_window(None, "open a URL"), Err(HostError::Invalid(_))));
        assert_eq!(from_window(Some("main"), "open a URL").unwrap(), "main");
    }
}

#[cfg(test)]
mod workbench_tests {
    use super::*;
    struct Workspace {
        root: PathBuf,
        trusted: bool,
        text: Option<String>,
    }
    impl PluginWorkspace for Workspace {
        fn projects(&self) -> Vec<PathBuf> {
            vec![self.root.clone()]
        }
        fn buffer_text(&self, _: &Path) -> Option<String> {
            self.text.clone()
        }
        fn document(&self, _: &Path) -> Option<(u64, String)> {
            self.text.clone().map(|s| (1, s))
        }
        fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
            Err(HostError::Stale)
        }
        fn trusted(&self, _: &Path) -> bool {
            self.trusted
        }
        fn project_of(&self, _: &str) -> Option<PathBuf> {
            Some(self.root.clone())
        }
        fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
            Ok(())
        }
        fn open_editors(&self, client: &str) -> Result<Vec<ide_plugin::OpenEditor>, HostError> {
            Ok(if client == "main" {
                vec![ide_plugin::OpenEditor {
                    path: to_ipc(&self.root.join("a.txt")),
                    language: "text".into(),
                    active: true,
                    dirty: true,
                }]
            } else {
                Vec::new()
            })
        }
    }
    #[test]
    fn program_state_follows_the_effective_pin_and_live_grant() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let api = api(root, true, None);
        let subject = Subject::Installed(api.id().into());
        let cap = Capability::Process("lint".into());
        let state = |cwd| api.program_state(&subject, "lint", cwd).unwrap();
        assert_eq!(state(None), ProgramState::NotGranted);
        assert!(matches!(
            api.approve_program(&subject, "lint", "main", &CancellationToken::new()),
            Err(HostError::Denied(_))
        ));
        grant_process(&api, &subject, &cap);
        let tool = root.join("lint");
        assert_eq!(state(None), ProgramState::NotApproved);
        std::fs::write(&tool, "installed").unwrap();
        assert_eq!(state(None), ProgramState::NotApproved);
        let key = (api.id().into(), cap.to_string(), root.to_owned());
        api.shared.project_pins.write().insert(key, ProgramPin::approve(&tool).unwrap());
        assert_eq!(state(Some(root)), ProgramState::Ready);
        assert_eq!(state(None), ProgramState::NotApproved);
        std::fs::write(&tool, "replaced").unwrap();
        api.shared.pins.write().insert((api.id().into(), cap.to_string()), ProgramPin::approve(&tool).unwrap());
        assert_eq!(state(Some(root)), ProgramState::Changed);
        assert_eq!(state(None), ProgramState::Ready);
        std::fs::remove_file(&tool).unwrap();
        assert_eq!(state(None), ProgramState::Changed);
        api.shared.ledger.lock().set(&subject, &cap, false);
        assert_eq!(state(Some(root)), ProgramState::NotGranted);
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_starts_review_only_the_project_override_and_recheck_revocation() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let api = api(&root, true, None);
        let subject = Subject::Installed(api.id().into());
        let cap = Capability::Process("lint".into());
        grant_process(&api, &subject, &cap);
        let path = root.join("chosen");
        std::fs::write(&path, "one").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let original = ide_extension::ledger::approve_program(&path).unwrap();
        {
            let mut ledger = api.shared.ledger.lock();
            ledger.set_binary(&subject, &cap, original.clone());
            ledger.set_project_binary(&subject, &cap, &root, Some(original));
        }
        let pin = ProgramPin::approve(&path).unwrap();
        api.shared.pins.write().insert((api.id().into(), cap.to_string()), pin.clone());
        api.shared.project_pins.write().insert((api.id().into(), cap.to_string(), root.clone()), pin);
        let start = || {
            let review = ide_plugin::ProcessReview {
                subject: &subject,
                client: "main",
                cancel: &CancellationToken::new(),
                waited: Default::default(),
            };
            api.program_for_start("lint", Some(&root), Some(&review))
        };
        std::fs::write(&path, "two").unwrap();
        std::thread::scope(|scope| {
            let a = scope.spawn(start);
            let prompt = pending_prompt(&api);
            let b = scope.spawn(start);
            assert!(api.shared.answer_prompt(prompt, Some(vec!["allow".into()])));
            assert_eq!(a.join().unwrap().unwrap(), path);
            assert_eq!(b.join().unwrap().unwrap(), path);
        });
        assert!(api.approved_program("lint").is_err());
        std::fs::write(&path, "three").unwrap();
        std::thread::scope(|scope| {
            let a = scope.spawn(start);
            let prompt = pending_prompt(&api);
            api.shared.ledger.lock().set(&subject, &cap, false);
            assert!(api.shared.answer_prompt(prompt, Some(vec!["allow".into()])));
            assert!(matches!(a.join().unwrap(), Err(HostError::Denied(_))));
        });
    }

    #[test]
    fn restricted_invocation_denies_process_even_without_a_project_cwd() {
        let tmp = tempfile::tempdir().unwrap();
        let api = api(tmp.path(), false, None);
        let cmd =
            ProcessCommand { program: "unused".into(), approval_root: Some(tmp.path().into()), ..Default::default() };
        assert!(matches!(api.start_process(cmd.clone(), None, None), Err(HostError::Denied(_))));
        assert!(matches!(
            api.run_process(cmd, None, None, &CancellationToken::new(), Duration::from_secs(1)),
            Err(HostError::Denied(_))
        ));
    }

    fn api(root: &Path, trusted: bool, text: Option<&str>) -> PluginApi {
        let manifest = ide_extension::Manifest::parse(
            "id = \"test\"\nname = \"Test\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.4\"\n",
        )
        .unwrap();
        let shared = Shared::new(
            Arc::new(|_: Option<&str>, _: PluginEvent| {}),
            root.join(".data"),
            Arc::default(),
            ide_extension::UiStore::new(),
            Arc::default(),
            Arc::default(),
            Arc::new(ide_extension::ExtensionRegistry::new()),
        );
        *shared.workspace.write() =
            Some(Arc::new(Workspace { root: root.into(), trusted, text: text.map(str::to_owned) }));
        PluginApi { pkg: Package::new(manifest, root.into()), shared }
    }
    #[test]
    fn command_exemption_requires_a_declared_unambiguous_owner() {
        let dir = tempfile::tempdir().unwrap();
        let api = api(dir.path(), true, None);
        let own = api.shared.ui.insert(ide_extension::UiContribution {
            plugin_id: "test".into(),
            point: crate::plugins::COMMANDS.into(),
            key: "other.run".into(),
            decl: serde_json::json!({}),
        });
        assert!(api.owns_command("plugin.test.other.run"));
        assert!(!api.owns_command("plugin.test.unknown"));
        let other = api.shared.ui.insert(ide_extension::UiContribution {
            plugin_id: "test.other".into(),
            point: crate::plugins::COMMANDS.into(),
            key: "run".into(),
            decl: serde_json::json!({}),
        });
        assert!(!api.owns_command("plugin.test.other.run"));
        drop(other);
        assert!(api.owns_command("plugin.test.other.run"));
        drop(own);
    }
    #[test]
    fn selections_validate_window_and_utf16_without_requiring_a_grant() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let path = root.join("a.txt");
        let api = api(&root, true, Some("😀abc"));
        let range = |col| ide_core::Range::point(ide_core::Pos::new(0, col));
        assert!(api.editor_ranges("main", &path, vec![range(2)], false).is_ok());
        assert!(api.editor_ranges("main", &path, vec![range(1)], true).is_err());
        assert!(api.editor_ranges("other", &path, vec![range(2)], false).is_err());
    }
    #[test]
    fn editor_notices_validate_before_replacement_and_dismiss_only_the_seen_publication() {
        let dir = tempfile::tempdir().unwrap();
        let api = api(dir.path(), true, None);
        let path = dir.path().join("a.txt");
        let notice =
            ide_plugin::EditorNotice { level: "info".into(), text: "文".repeat(256), icon: None, actions: vec![] };
        let set = |id: &str, n| api.editor_notice(Some(&path), id, Some(n));
        let snapshot = || api.shared.decoration_sets()["test"].clone();
        set("sync", notice.clone()).unwrap();
        let first = snapshot();
        let action = ide_plugin::CardAction {
            icon: None,
            label: "Go".into(),
            tooltip: None,
            command: "unknown".into(),
            argument: None,
        };
        for invalid in [
            ide_plugin::EditorNotice { text: "文".repeat(257), ..notice.clone() },
            ide_plugin::EditorNotice { text: "a\u{2028}b".into(), ..notice.clone() },
            ide_plugin::EditorNotice { actions: vec![action.clone(); 4], ..notice.clone() },
            ide_plugin::EditorNotice { actions: vec![action], ..notice.clone() },
            ide_plugin::EditorNotice { icon: Some("x".repeat(4 << 20)), ..notice.clone() },
        ] {
            assert!(matches!(set("sync", invalid), Err(HostError::Invalid(_))));
            assert_eq!(snapshot(), first);
        }
        set("sync", notice.clone()).unwrap();
        let latest = snapshot();
        assert_eq!(latest.len(), 1);
        api.shared.dismiss_editor_notice("test", &first[0].notice.as_ref().unwrap().token);
        assert_eq!(snapshot(), latest);
        set("other", notice.clone()).unwrap();
        set("third", notice.clone()).unwrap();
        assert!(set("fourth", notice.clone()).is_err());
        api.shared.dismiss_editor_notice("test", &latest[0].notice.as_ref().unwrap().token);
        assert_eq!(snapshot().len(), 2);
        set("sync", notice.clone()).unwrap();
        for i in 3..16 {
            api.editor_notice(Some(&dir.path().join(i.to_string())), &i.to_string(), Some(notice.clone())).unwrap();
        }
        assert!(api.editor_notice(Some(&dir.path().join("b.txt")), "extra", Some(notice)).is_err());
        assert_eq!(snapshot().len(), 16);
    }

    #[test]
    fn decoration_sets_validate_paths_limits_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        let path = root.join("a.txt");
        std::fs::write(&path, "text").unwrap();
        let api = api(&root, true, None);
        let item = |style: &str| ide_plugin::Decoration {
            range: ide_core::Range::default(),
            style: style.into(),
            hover: None,
            after: Some("after".into()),
            markdown_hover: None,
            colors: None,
            actions: vec![],
            label: None,
            font: None,
        };
        api.decorations(Some(&path), "set", vec![item("highlight"), item("unknown")]).unwrap();
        assert_eq!(api.shared.decoration_sets()["test"][0].items.len(), 1);
        // Styled items (API 1.17): colors are validated and normalized; an empty style needs colors.
        let colored = |style: &str, foreground: Option<&str>, background: Option<&str>| ide_plugin::Decoration {
            colors: Some(ide_plugin::DecorationColors {
                foreground: foreground.map(Into::into),
                background: background.map(Into::into),
            }),
            ..item(style)
        };
        api.decorations(
            Some(&path),
            "styled",
            vec![
                colored("", Some("#1A1A1A"), Some("#FFEB3BFF")),
                colored("highlight", None, Some("#00e5ff")),
                colored("", None, None),
                item(""),
            ],
        )
        .unwrap();
        let styled = api.shared.decoration_sets()["test"].iter().find(|s| s.set_id == "styled").unwrap().items.clone();
        assert_eq!(styled.len(), 2);
        let first = styled[0].colors.as_ref().unwrap();
        assert_eq!((first.foreground.as_deref(), first.background.as_deref()), (Some("#1a1a1a"), Some("#ffeb3bff")));
        for bad in ["red", "#fff", "#12345g", "rgb(0,0,0)", "#1234567", "#ffffff; x: y"] {
            let err = api.decorations(Some(&path), "styled", vec![colored("", Some(bad), None)]).unwrap_err();
            assert!(matches!(err, HostError::Invalid(ref m) if m.contains("#rrggbb")), "{bad}: {err}");
        }
        api.decorations(None, "styled", vec![]).unwrap();
        // Inline labels (API 1.25) need no style, and their text is short and on one line.
        let label = |text: &str| ide_plugin::Decoration { label: Some(text.into()), ..item("") };
        api.decorations(Some(&path), "labels", vec![label("a"), label("界;")]).unwrap();
        let labels = api.shared.decoration_sets()["test"].iter().find(|s| s.set_id == "labels").unwrap().items.clone();
        assert_eq!(labels.len(), 2);
        for bad in ["", " ", "123456789", "a\nb", "a\tb", "a\u{2028}b", "a\u{2029}b"] {
            let err = api.decorations(Some(&path), "labels", vec![label(bad)]).unwrap_err();
            assert!(matches!(err, HostError::Invalid(ref m) if m.contains("label")), "{bad:?}: {err}");
        }
        api.decorations(None, "labels", vec![]).unwrap();
        // Items without a label serialize as before, so sets near the 4 MiB bound still fit.
        assert!(!serde_json::to_string(&item("highlight")).unwrap().contains("label"));
        // Decorations follow the file: a path outside the open project is accepted too.
        api.decorations(Some(&root.join("../outside.txt")), "set", vec![]).unwrap();
        assert_eq!(api.shared.decoration_sets()["test"].len(), 2);
        api.decorations(None, "set", vec![]).unwrap();
        assert!(api.shared.decoration_sets()["test"].is_empty());
        for i in 0..50 {
            api.decorations(Some(&path), &format!("s{i}"), vec![]).unwrap();
        }
        assert!(api.decorations(Some(&path), "overflow", vec![]).is_err());
        api.decorations(Some(&path), "s0", vec![item("info"); 10_000]).unwrap();
        assert!(api.decorations(Some(&path), "s1", vec![item("info")]).is_err());
        assert!(
            api.file_decorations(
                Some(&path),
                "tree",
                Some(ide_plugin::FileDecoration {
                    badge: Some("abc".into()),
                    style: "info".into(),
                    tooltip: None,
                    note: None,
                    icon: None,
                })
            )
            .is_err()
        );
        let note = |text: &str| ide_plugin::FileDecoration {
            badge: None,
            style: String::new(),
            tooltip: Some("why".into()),
            note: Some(text.into()),
            icon: None,
        };
        api.file_decorations(Some(&path), "notes", Some(note("entry point"))).unwrap();
        let notes = |api: &PluginApi| {
            api.shared.decoration_sets()["test"]
                .iter()
                .filter(|s| s.tree && s.set_id == "notes")
                .map(|s| s.file.as_ref().and_then(|f| f.note.clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(notes(&api), [Some("entry point".to_string())], "kept without a style");
        for bad in ["", "two\nlines", &"x".repeat(201)] {
            assert!(api.file_decorations(Some(&path), "notes", Some(note(bad))).is_err(), "{bad:?}");
        }
        api.file_icon_decorations(
            "icons",
            vec![(path.clone(), "helm-chart".into()), (root.join("chart"), "helm-dir".into())],
        )
        .unwrap();
        let icons = api.shared.decoration_sets()["test"]
            .iter()
            .filter(|s| s.tree && s.set_id == "icons")
            .filter_map(|s| s.file.as_ref().and_then(|f| f.icon.clone()))
            .collect::<Vec<_>>();
        assert_eq!(icons.len(), 2);
        assert!(api.file_icon_decorations("icons", vec![(path.clone(), "BAD ID".into())]).is_err());
        api.shared.clear_plugin("test", true);
        assert!(api.shared.decoration_sets().is_empty());
    }
    #[test]
    fn console_rules_replace_keep_the_last_valid_list_and_go_with_the_plugin() {
        let dir = tempfile::tempdir().unwrap();
        let api = api(dir.path(), false, None);
        let rule = |pattern: &str| ide_plugin::ConsoleRule {
            pattern: pattern.into(),
            ignore_case: false,
            foreground: Some("bright-yellow".into()),
            background: Some("navy".into()),
            styles: vec!["bold".into()],
            whole_line: true,
            enabled: true,
        };
        // No capability, and no trusted project, is needed: the rules read nothing.
        api.console_rules(vec![rule(r"\[AUDIT\]"), rule(r"JOB-\d+")]).unwrap();
        let rules = &api.shared.console_rules()["test"];
        assert_eq!(rules.len(), 2);
        assert_eq!((rules[0].foreground.as_deref(), rules[0].background.as_deref()), (Some("bright-yellow"), None));
        assert!(matches!(api.console_rules(vec![rule("(a+)+b")]), Err(HostError::Invalid(_))));
        assert_eq!(api.shared.console_rules()["test"].len(), 2);
        api.console_rules(vec![rule("x")]).unwrap();
        assert_eq!(api.shared.console_rules()["test"].len(), 1);
        api.console_rules(Vec::new()).unwrap();
        assert!(api.shared.console_rules().is_empty());
        api.console_rules(vec![rule("x")]).unwrap();
        api.shared.clear_plugin("test", true);
        assert!(api.shared.console_rules().is_empty());
    }
    #[test]
    fn decoration_styles_keep_the_severity_palette_the_editor_renders() {
        // Inspection Lens colours typos and weak warnings with their own styles; the
        // host must keep them, not silently drop them the way an unknown style is dropped.
        for style in [
            "highlight",
            "search",
            "added",
            "modified",
            "removed",
            "warning",
            "error",
            "info",
            "typo",
            "weak",
            "underline",
            "strikethrough",
            "muted",
        ] {
            assert!(decoration_style(style), "{style} should be a known style");
        }
        assert!(!decoration_style("unknown"));
    }
    pub(super) fn git(root: &Path, args: &[&str]) {
        let out = StdCommand::new("git").current_dir(root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }
    #[test]
    fn vcs_reads_reuse_history_and_dirty_blame_and_require_trust() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "test@example.com"]);
        let path = root.join("a.txt");
        std::fs::write(&path, "committed\nsecond\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "Subject\n\nBody"]);
        std::fs::write(&path, "disk\nsecond\n").unwrap();
        let api = api(&root, true, Some("unsaved\nsecond\nnew\n"));
        let cancel = CancellationToken::new();
        let history = api.vcs_log(&root, Some("a.txt"), 10, &cancel).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].subject, "Subject");
        assert_eq!(history[0].body.trim(), "Body");
        assert!(history[0].date > 0);
        let lines = api.vcs_blame(None, &root, "a.txt").unwrap();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].commit.bytes().all(|b| b == b'0'));
        assert_eq!(lines[1].commit, history[0].id);
        assert_eq!(lines[2].line, 2);
        let patch = api.vcs_diff(&root, Some("a.txt"), None, &cancel).unwrap().unwrap();
        assert!(patch.contains("+disk"));
        assert!(!patch.contains("+unsaved"));
        assert!(api.vcs_diff(&root, None, Some("--output=outside"), &cancel).is_err());
        assert!(api.vcs_log(&root, Some("../outside"), 1, &cancel).is_err());
        std::fs::remove_file(&path).unwrap();
        assert_eq!(api.vcs_log(&root, Some("a.txt"), 10, &cancel).unwrap().len(), 1);
        assert!(api.vcs_diff(&root, Some("a.txt"), None, &cancel).unwrap().unwrap().contains("-committed"));
        let restricted = super::workbench_tests::api(&root, false, None);
        assert!(restricted.vcs_log(&root, None, 1, &cancel).is_err());
        assert!(restricted.vcs_blame(None, &root, "a.txt").is_err());
        assert!(restricted.vcs_diff(&root, None, None, &cancel).is_err());
        std::fs::write(&path, "x".repeat(5 << 20)).unwrap();
        assert!(api.vcs_diff(&root, None, None, &cancel).is_err());
    }
    /// Security audit lead 2: status has no trust check to stop it, so in Restricted Mode the
    /// repository it opens must not run what its config names.
    #[test]
    fn vcs_status_runs_no_repository_program_in_restricted_mode() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "test@example.com"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        std::fs::write(root.join("a.txt"), "base\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base"]);
        let marker = dir.path().join("FILTER-RAN");
        let clean = format!("echo x > '{}'; cat", marker.to_str().unwrap().replace('\\', "/"));
        git(&root, &["config", "filter.marker.clean", &clean]);
        std::fs::write(root.join(".gitattributes"), "*.txt filter=marker\n").unwrap();
        // Same length as the committed text: only reading the file tells them apart.
        std::fs::write(root.join("a.txt"), "BASE\n").unwrap();

        let restricted = api(&root, false, None);
        let status = restricted.vcs_status(&root);
        assert!(!marker.exists(), "status ran the repository's clean filter in Restricted Mode");
        assert_eq!(status.unwrap().unwrap().changed_files, 2);

        // Control: the same call runs the fixture's filter in a trusted project.
        api(&root, true, None).vcs_status(&root).unwrap();
        assert!(marker.exists(), "control: a trusted status did not run the clean filter, fixture is not live");
    }

    #[cfg(unix)]
    #[test]
    fn vcs_reads_never_run_repository_configured_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "test@example.com"]);
        std::fs::write(root.join("a.txt"), "base\n").unwrap();
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base"]);
        let marker = root.join("HELPER-RAN");
        let helper = format!("touch '{}'", marker.display());
        for key in [
            "core.fsmonitor",
            "diff.external",
            "diff.test.command",
            "diff.test.textconv",
            "filter.test.clean",
            "filter.test.process",
        ] {
            git(&root, &["config", key, &helper]);
        }
        git(&root, &["config", "filter.test.required", "true"]);
        assert!(!marker.exists(), "setup ran helper");
        std::fs::write(root.join(".gitattributes"), "*.txt diff=test filter=test\n").unwrap();
        std::fs::write(root.join("a.txt"), "changed\n").unwrap();
        let api = api(&root, true, Some("unsaved\n"));
        let cancel = CancellationToken::new();
        api.vcs_log(&root, None, 10, &cancel).unwrap();
        assert!(!marker.exists(), "log ran helper");
        api.vcs_blame(None, &root, "a.txt").unwrap();
        assert!(!marker.exists(), "blame ran helper");
        api.vcs_diff(&root, None, None, &cancel).unwrap();
        assert!(!marker.exists());
    }

    #[test]
    fn build_sdks_and_artifacts_gate_api_version_and_trust() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();

        // Older plugin (`^1.4`) cannot call API 1.21 build.sdks / build.artifacts.
        let old = api(&root, true, None);
        assert!(matches!(old.build_sdks(&root, None), Err(HostError::Invalid(_))));
        assert!(matches!(old.build_artifacts(&root), Err(HostError::Invalid(_))));

        let manifest21 = ide_extension::Manifest::parse(
            "id = \"test\"\nname = \"Test\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.21\"\n",
        )
        .unwrap();
        let new = PluginApi { pkg: Package::new(manifest21.clone(), root.clone()), shared: old.shared.clone() };
        assert!(new.build_sdks(&root, Some("jdk")).unwrap().is_empty());
        assert!(matches!(new.build_sdks(&root, Some("cobol")), Err(HostError::Invalid(_))));
        assert!(new.build_artifacts(&root).unwrap().is_empty());

        let untrusted = api(&root, false, None);
        let new_untrusted = PluginApi { pkg: Package::new(manifest21, root.clone()), shared: untrusted.shared.clone() };
        assert!(matches!(new_untrusted.build_sdks(&root, None), Err(HostError::Denied(_))));
        assert!(matches!(new_untrusted.build_artifacts(&root), Err(HostError::Denied(_))));
    }
}

#[test]
fn fetch_does_not_redirect_credential_bodies_or_expose_reflected_locations() {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    let dir = tempfile::tempdir().unwrap();
    let api = api_with_version(dir.path(), Arc::default(), "1.23");
    let secret = "synthetic-refresh-token";
    api.shared.secrets.read().set(api.id(), "refresh", Some(secret)).unwrap();

    for (method, status) in [("POST", 307), ("POST", 308), ("PUT", 301), ("PUT", 302), ("POST", 302)] {
        let source = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        target.set_nonblocking(true).unwrap();
        let source_port = source.local_addr().unwrap().port();
        let target_port = target.local_addr().unwrap().port();
        let location = if method == "POST" && status == 302 {
            format!("http://localhost:{source_port}/oauth/{secret}")
        } else {
            format!("http://127.0.0.1:{target_port}/")
        };
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = source.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = Vec::new();
            let mut bytes = [0; 1024];
            while !request.ends_with(secret.as_bytes()) {
                let n = stream.read(&mut bytes).unwrap();
                assert_ne!(n, 0);
                request.extend_from_slice(&bytes[..n]);
            }
            write!(
                stream,
                "HTTP/1.1 {status} Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        let request = HttpRequest {
            method: method.into(),
            url: format!("http://localhost:{source_port}/"),
            headers: Vec::new(),
            body: Some(b"refresh_token={{secret:refresh}}".to_vec()),
            timeout: Duration::from_secs(2),
            grants: vec![Capability::Net("localhost".into()), Capability::Net("127.0.0.1".into())],
            follow_redirects: true,
        };
        let (builder, _) = api.http_request(request.clone()).unwrap();
        assert!(!format!("{builder:?}").contains(secret));
        let error = api.fetch(request, &CancellationToken::new()).unwrap_err();
        assert!(matches!(error, HostError::Denied(_)));
        assert!(!format!("{error:?}").contains(secret));
        worker.join().unwrap();
        assert_eq!(target.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }
}

#[test]
fn fetch_allows_a_granted_follow_up_after_a_redirect_discards_the_secret_body() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn request_head(stream: &mut std::net::TcpStream) -> Vec<u8> {
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        bytes
    }

    let source = TcpListener::bind("127.0.0.1:0").unwrap();
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    let source_port = source.local_addr().unwrap().port();
    let target_port = target.local_addr().unwrap().port();
    let worker = std::thread::spawn(move || {
        let (mut first, _) = source.accept().unwrap();
        assert!(request_head(&mut first).starts_with(b"POST /start "));
        let mut body = [0; 14];
        first.read_exact(&mut body).unwrap();
        assert_eq!(&body, b"test-refresh-1");
        first
            .write_all(b"HTTP/1.1 303 See Other\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .unwrap();
        let (mut next, _) = source.accept().unwrap();
        let head = request_head(&mut next);
        assert!(head.starts_with(b"GET /next "));
        assert!(String::from_utf8_lossy(&head).lines().all(|line| {
            line.split_once(':')
                .is_none_or(|(name, value)| !name.eq_ignore_ascii_case("content-length") || value.trim() == "0")
        }));
        write!(
            next,
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{target_port}/finish\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ).unwrap();
        let (mut last, _) = target.accept().unwrap();
        let head = request_head(&mut last);
        assert!(head.starts_with(b"GET /finish "));
        assert!(String::from_utf8_lossy(&head).lines().all(|line| {
            line.split_once(':')
                .is_none_or(|(name, value)| !name.eq_ignore_ascii_case("content-length") || value.trim() == "0")
        }));
        last.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let api = api_with_version(dir.path(), Arc::default(), "1.23");
    api.shared.secrets.read().set(api.id(), "refresh", Some("test-refresh-1")).unwrap();
    let response = api
        .fetch(
            HttpRequest {
                method: "POST".into(),
                url: format!("http://localhost:{source_port}/start"),
                headers: vec![],
                body: Some(b"{{secret:refresh}}".to_vec()),
                timeout: Duration::from_secs(5),
                grants: vec![Capability::Net("localhost".into()), Capability::Net("127.0.0.1".into())],
                follow_redirects: true,
            },
            &CancellationToken::new(),
        )
        .unwrap();
    assert_eq!(response.body, b"ok");
    worker.join().unwrap();
}

#[cfg(unix)]
#[test]
fn plugin_vcs_remotes_use_the_project_git() {
    for trust in ["none", "false", "true", "global"] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "plugins::api::tests::plugin_vcs_remotes_child", "--ignored", "--nocapture"])
            .env("PLUGIN_VCS_TRUST", trust)
            // A user's `url.<base>.insteadOf` would rewrite the remote URL.
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{trust}: {stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(unix)]
#[test]
#[ignore = "isolated process for the default Git executable"]
fn plugin_vcs_remotes_child() {
    use std::os::unix::fs::PermissionsExt;
    struct Workspace(bool, PathBuf, Option<PathBuf>);
    impl PluginWorkspace for Workspace {
        fn projects(&self) -> Vec<PathBuf> {
            Vec::new()
        }
        fn buffer_text(&self, _: &Path) -> Option<String> {
            None
        }
        fn document(&self, _: &Path) -> Option<(u64, String)> {
            None
        }
        fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
            unreachable!()
        }
        fn trusted(&self, root: &Path) -> bool {
            assert_eq!(root, self.1);
            self.0
        }
        fn git_executable(&self, _root: &Path) -> Option<PathBuf> {
            self.2.clone()
        }
        fn project_of(&self, _: &str) -> Option<PathBuf> {
            None
        }
        fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
            unreachable!()
        }
    }
    let Ok(trust) = std::env::var("PLUGIN_VCS_TRUST") else { return };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    workbench_tests::git(&root, &["init", "-q"]);
    workbench_tests::git(&root, &["remote", "add", "origin", "https://user:secret@example.com/repo.git"]);
    // Each wrapper leaves a marker when it runs: the project's Path to Git and the global one.
    let wrapper = |name: &str| {
        let script = tmp.path().join(name);
        std::fs::write(&script, "#!/bin/sh\nprintf x >> \"$0-marker\"\nexec git \"$@\"\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        (script, tmp.path().join(format!("{name}-marker")))
    };
    let (project_git, project_marker) = wrapper("project-git");
    let (global_git, global_marker) = wrapper("global-git");
    ide_vcs::set_default_git_executable(Some(&global_git));
    let api = api(&root, Arc::default());
    // "global": trusted, with no Git of its own, so the global one runs.
    if trust != "none" {
        let own = (trust != "global").then_some(project_git);
        *api.shared.workspace.write() = Some(Arc::new(Workspace(trust != "false", root.clone(), own)));
    }
    assert_eq!(api.vcs_remotes(&root).unwrap(), [("origin".into(), "https://example.com/repo.git".into())]);
    assert_eq!(project_marker.exists(), trust == "true", "the project's Git ran");
    assert_eq!(global_marker.exists(), trust == "global", "the global Git ran");
}

#[test]
fn refresh_run_configurations_enforces_api_trust_dev_root_markers_and_throttling() {
    use parking_lot::Mutex;

    struct Workspace {
        projects: Vec<(PathBuf, bool)>,
        windows: HashMap<PathBuf, Vec<String>>,
        invalidated: Mutex<Vec<PathBuf>>,
    }
    impl PluginWorkspace for Workspace {
        fn projects(&self) -> Vec<PathBuf> {
            self.projects.iter().map(|(root, _)| root.clone()).collect()
        }
        fn buffer_text(&self, _: &Path) -> Option<String> {
            None
        }
        fn document(&self, _: &Path) -> Option<(u64, String)> {
            None
        }
        fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
            Err(HostError::Stale)
        }
        fn trusted(&self, root: &Path) -> bool {
            self.projects.iter().any(|(r, t)| r == root && *t)
        }
        fn open_project_roots(&self) -> Vec<PathBuf> {
            self.projects.iter().filter(|(_, t)| *t).map(|(r, _)| r.clone()).collect()
        }
        fn invalidate_run_configs(&self, root: &Path) {
            self.invalidated.lock().push(root.to_path_buf());
        }
        fn project_of(&self, client: &str) -> Option<PathBuf> {
            match client {
                "trusted" => Some(self.projects[0].0.clone()),
                "untrusted" => Some(self.projects[1].0.clone()),
                "other" => Some(self.projects[2].0.clone()),
                _ => None,
            }
        }
        fn project_windows(&self, root: &Path) -> Vec<String> {
            self.windows.get(root).cloned().unwrap_or_default()
        }
        fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
            Ok(())
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let trusted_matching = tmp.path().join("trusted-matching");
    let untrusted = tmp.path().join("untrusted");
    let trusted_other = tmp.path().join("trusted-other");
    std::fs::create_dir_all(&trusted_matching).unwrap();
    std::fs::create_dir_all(&untrusted).unwrap();
    std::fs::create_dir_all(&trusted_other).unwrap();
    std::fs::write(trusted_matching.join("Taskfile.yml"), "version: '3'\n").unwrap();
    std::fs::write(untrusted.join("Taskfile.yml"), "version: '3'\n").unwrap();

    let events: Arc<Mutex<Vec<WindowEvent>>> = Arc::default();
    let sink: Arc<dyn PluginEventSink> = {
        let events = events.clone();
        Arc::new(move |window: Option<&str>, event: PluginEvent| {
            events.lock().push((window.map(str::to_owned), event));
        })
    };

    // API < 1.24 is rejected.
    let mut old_api = api_with_version(tmp.path(), Arc::default(), "1.23");
    Arc::get_mut(&mut old_api.shared).unwrap().sink = sink.clone();
    assert!(matches!(old_api.refresh_run_configurations(Some("trusted"), None, None), Err(HostError::Invalid(_))));

    let mut api = api_with_version(tmp.path(), Arc::default(), "1.24");
    Arc::get_mut(&mut api.shared).unwrap().sink = sink;
    let ws = Arc::new(Workspace {
        projects: vec![(trusted_matching.clone(), true), (untrusted.clone(), false), (trusted_other.clone(), true)],
        windows: HashMap::from([
            (trusted_matching.clone(), vec!["trusted".into()]),
            (trusted_other.clone(), vec!["other".into()]),
        ]),
        invalidated: Mutex::default(),
    });
    *api.shared.workspace.write() = Some(ws.clone());

    // Missing [[contributes.runConfigurations]] declaration.
    assert!(matches!(api.refresh_run_configurations(Some("trusted"), None, None), Err(HostError::Invalid(_))));
    assert!(events.lock().is_empty());

    let _disposable = api.shared.ui.insert(ide_extension::UiContribution {
        plugin_id: api.id().into(),
        point: "runConfigurations".into(),
        key: "task".into(),
        decl: serde_json::json!({ "code": true, "files": ["Taskfile.yml"] }),
    });

    // No project in invoking window -> Invalid.
    assert!(matches!(api.refresh_run_configurations(Some("missing"), None, None), Err(HostError::Invalid(_))));

    // Untrusted checks across windowed, explicit project, and invocation_root.
    assert!(matches!(api.refresh_run_configurations(Some("untrusted"), None, None), Err(HostError::Denied(_))));
    assert!(matches!(api.refresh_run_configurations(None, Some(&untrusted), None), Err(HostError::Denied(_))));
    assert!(matches!(api.refresh_run_configurations(None, None, Some(&untrusted)), Err(HostError::Denied(_))));
    assert!(events.lock().is_empty());
    assert!(ws.invalidated.lock().is_empty());

    // Window in unrelated project without marker or cached entries does not rescan.
    api.refresh_run_configurations(Some("other"), None, None).unwrap();
    assert!(events.lock().is_empty());
    assert!(ws.invalidated.lock().is_empty());

    // Matching project invalidates once and emits window-scoped event; rapid repeats coalesce.
    api.refresh_run_configurations(Some("trusted"), None, None).unwrap();
    api.refresh_run_configurations(Some("trusted"), None, None).unwrap();
    assert_eq!(*ws.invalidated.lock(), vec![trusted_matching.clone()]);
    assert!(matches!(
        events.lock().as_slice(),
        [(Some(win), PluginEvent::RunConfigurationsChanged { plugin_id, root })]
            if win == "trusted" && plugin_id == api.id() && root.0 == to_ipc(&trusted_matching)
    ));

    // Clear cooldown and test windowless broadcast + explicit project + marker deletion while cached.
    api.shared.clear_plugin(api.id(), false);
    ws.invalidated.lock().clear();
    events.lock().clear();
    api.refresh_run_configurations(None, None, None).unwrap();
    assert_eq!(*ws.invalidated.lock(), vec![trusted_matching.clone()]);
    assert_eq!(events.lock().len(), 1);

    // Marker deleted while cached entries still exist -> STILL refreshes so stale entries are evicted.
    api.shared.clear_plugin(api.id(), false);
    ws.invalidated.lock().clear();
    events.lock().clear();
    std::fs::remove_file(trusted_matching.join("Taskfile.yml")).unwrap();
    api.shared.run_configurations.write().insert((api.id().to_owned(), trusted_matching.clone()), vec![]);
    api.refresh_run_configurations(None, Some(&trusted_matching), None).unwrap();
    assert_eq!(*ws.invalidated.lock(), vec![trusted_matching.clone()]);
    assert_eq!(events.lock().len(), 1);

    // Project-local dev_root cannot refresh another project.
    api.shared.clear_plugin(api.id(), false);
    ws.invalidated.lock().clear();
    events.lock().clear();
    std::fs::write(trusted_matching.join("Taskfile.yml"), "version: '3'\n").unwrap();
    std::fs::write(trusted_other.join("Taskfile.yml"), "version: '3'\n").unwrap();
    api.shared.dev_roots.write().insert(api.id().to_owned(), trusted_matching.clone());
    assert!(matches!(api.refresh_run_configurations(Some("other"), None, None), Err(HostError::Denied(_))));
    assert!(matches!(api.refresh_run_configurations(None, Some(&trusted_other), None), Err(HostError::Denied(_))));
    api.refresh_run_configurations(None, None, None).unwrap();
    assert_eq!(*ws.invalidated.lock(), vec![trusted_matching.clone()]);
}

#[test]
fn a_process_call_is_slow_by_its_start_or_its_run() {
    let mut stages = ProcessStages::new("a", "git");
    assert!(!stages.slow(Duration::ZERO));
    stages.run = Duration::from_secs(4);
    assert!(!stages.slow(Duration::ZERO), "a few seconds of running are ordinary");
    assert!(stages.slow(Duration::from_secs(1)));
    stages.run = Duration::ZERO;
    stages.spawn = Duration::from_secs(1);
    assert!(stages.slow(Duration::ZERO), "starting a process takes far less");
}

mod commit_draft_tests {
    use super::*;
    use crate::plugins::{CommitSelection, CommitSelectionRepo};
    use crate::{Host, HostConfig};
    use ide_core::ipc_path::to_ipc;
    use ide_vcs::{CommitOptions, VcsKind};
    use ide_workspace::SettingsScope;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    fn have(tool: &str) -> bool {
        Command::new(tool).arg("--version").output().is_ok_and(|out| out.status.success())
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .current_dir(dir)
            .args(["-c", "init.defaultBranch=main", "-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn file_url(path: &Path) -> String {
        let text = path.to_string_lossy().replace('\\', "/");
        if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
    }

    struct SvnFixture {
        _tmp: tempfile::TempDir,
        base: PathBuf,
        url: String,
        config: PathBuf,
    }

    impl SvnFixture {
        fn new() -> Option<Self> {
            if !have("svn") || !have("svnadmin") {
                return None;
            }
            let tmp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(tmp.path()).unwrap();
            let config = base.join("svn-config");
            std::fs::create_dir_all(&config).unwrap();
            std::fs::write(config.join("config"), "[auth]\npassword-stores =\n").unwrap();
            std::fs::write(config.join("servers"), "[global]\nstore-passwords = no\nstore-auth-creds = no\n").unwrap();
            std::fs::create_dir_all(base.join("config")).unwrap();
            std::fs::write(
                base.join("config/settings.toml"),
                format!("[vcs.svn]\nuseCustomConfigDir = true\nconfigDir = {:?}\n", config.to_string_lossy()),
            )
            .unwrap();
            assert!(Command::new("svnadmin").arg("create").arg(base.join("repo")).status().unwrap().success());
            let url = file_url(&base.join("repo"));
            let fixture = Self { _tmp: tmp, base, url, config };
            fixture.svn(
                &fixture.base,
                &[
                    "mkdir",
                    "-q",
                    "-m",
                    "layout",
                    &format!("{}/trunk", fixture.url),
                    &format!("{}/branches", fixture.url),
                ],
            );
            Some(fixture)
        }

        fn svn(&self, cwd: &Path, args: &[&str]) -> String {
            let out = Command::new("svn")
                .args(args)
                .args(["--non-interactive", "--config-dir"])
                .arg(&self.config)
                .current_dir(cwd)
                .env_remove("LC_ALL")
                .env("LC_MESSAGES", "C")
                .output()
                .unwrap();
            assert!(out.status.success(), "svn {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        }

        fn checkout(&self, dest: &Path) {
            self.svn(&self.base, &["checkout", "-q", &format!("{}/trunk", self.url), dest.to_str().unwrap()]);
        }
    }

    fn open_host(base: &Path, root: &Path) -> Arc<Host> {
        let host = Arc::new(Host::new(HostConfig::for_test(base)).with_subversion(false));
        host.trust.decide(root, true, false).unwrap();
        let project = host.open_project("main", root).unwrap();
        project.refresh_backends();
        host
    }

    /// A committed `s.txt` in a fresh checkout, modified with `changed`.
    fn modified_checkout(fx: &SvnFixture, root: &Path, changed: &str) -> PathBuf {
        fx.checkout(root);
        let file = root.join("s.txt");
        std::fs::write(&file, "base\n").unwrap();
        fx.svn(root, &["add", "-q", "s.txt"]);
        fx.svn(root, &["commit", "-q", "-m", "base"]);
        std::fs::write(&file, changed).unwrap();
        file
    }

    fn selection(repositories: Vec<(PathBuf, Vec<PathBuf>)>, revision: u64, message: &str) -> CommitSelection {
        CommitSelection {
            revision,
            message: message.into(),
            amend: false,
            repositories: repositories
                .into_iter()
                .map(|(root, stage)| CommitSelectionRepo {
                    root: root.into(),
                    options: CommitOptions { stage: stage.into_iter().map(Into::into).collect(), ..Default::default() },
                })
                .collect(),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_reads_an_svn_working_copy_from_the_configured_backend() {
        let Some(fx) = SvnFixture::new() else { return };
        let root = fx.base.join("wc");
        fx.checkout(&root);
        std::fs::write(root.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(root.join("b.txt"), "base b\n").unwrap();
        fx.svn(&root, &["add", "-q", "a.txt", "b.txt"]);
        fx.svn(&root, &["commit", "-q", "-m", "base"]);
        let a = root.join("a.txt");
        let b = root.join("b.txt");
        std::fs::write(&a, "one\nDO NOT COMMIT\nthree\n").unwrap();
        std::fs::write(&b, "changed b\n").unwrap();

        let host = open_host(&fx.base, &root);
        let workspace = HostWorkspace(Arc::downgrade(&host));
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(root.clone(), vec![a.clone()])], 9, "fix: svn"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!((draft.revision, draft.message.as_str(), draft.amend), (9, "fix: svn", false));
        assert_eq!(draft.changes.len(), 1);
        let change = &draft.changes[0];
        assert_eq!(change.repository, to_ipc(&root));
        assert_eq!(change.path, to_ipc(&a));
        assert_eq!((change.status.as_str(), change.old_path.as_deref(), change.truncated), ("modified", None, false));
        let diff = change.diff.as_deref().unwrap();
        assert!(diff.contains("diff --git a/a.txt b/a.txt"), "{diff}");
        assert!(diff.contains("-two\n+DO NOT COMMIT\n"), "{diff}");
        assert!(!diff.contains("b.txt"), "only the selected file is in the draft: {diff}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_combines_git_and_svn_roots_and_keeps_svn_working_when_git_is_disabled() {
        let Some(fx) = SvnFixture::new() else { return };
        let project = fx.base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        git(&project, &["init", "-q"]);
        let g = project.join("g.txt");
        std::fs::write(&g, "git base\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-qm", "base"]);
        std::fs::write(&g, "git changed\n").unwrap();

        let parts = project.join("parts");
        fx.checkout(&parts);
        let s = parts.join("s.txt");
        std::fs::write(&s, "svn base\n").unwrap();
        fx.svn(&parts, &["add", "-q", "s.txt"]);
        fx.svn(&parts, &["commit", "-q", "-m", "base"]);
        std::fs::write(&s, "svn changed\n").unwrap();

        let host = open_host(&fx.base, &project);
        let project_handle = host.project("main").unwrap();
        assert!(project_handle.backends().iter().any(|b| b.root() == parts && b.kind() == VcsKind::Subversion));
        let workspace = HostWorkspace(Arc::downgrade(&host));
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(project.clone(), vec![g.clone()]), (parts.clone(), vec![s.clone()])], 4, "fix: mixed"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(draft.changes.len(), 2);
        let git_change = draft.changes.iter().find(|c| c.path == to_ipc(&g)).unwrap();
        assert_eq!(git_change.repository, to_ipc(&project));
        assert!(git_change.diff.as_deref().unwrap().contains("+git changed\n"));
        let svn_change = draft.changes.iter().find(|c| c.path == to_ipc(&s)).unwrap();
        assert_eq!(svn_change.repository, to_ipc(&parts));
        assert!(svn_change.diff.as_deref().unwrap().contains("+svn changed\n"));

        project_handle.settings.set(SettingsScope::Project, "vcs.git.enabled", serde_json::json!(false)).unwrap();
        let svn_only = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(parts.clone(), vec![s.clone()])], 5, "fix: svn"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(svn_only.changes.len(), 1);
        assert_eq!(svn_only.changes[0].path, to_ipc(&s));
        let err = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(project.clone(), vec![g.clone()])], 6, "fix: git"),
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(
            matches!(err, HostError::Failed(ref message) if message.contains("Git integration is disabled")),
            "{err:?}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_truncates_a_large_svn_diff_at_the_shared_budget() {
        let Some(fx) = SvnFixture::new() else { return };
        let root = fx.base.join("big-wc");
        fx.checkout(&root);
        let big = root.join("big.txt");
        std::fs::write(&big, "old\n").unwrap();
        fx.svn(&root, &["add", "-q", "big.txt"]);
        fx.svn(&root, &["commit", "-q", "-m", "base"]);
        std::fs::write(&big, format!("new\n{}\n", "x".repeat(MAX_COMMIT_DIFF + 1024))).unwrap();

        let host = open_host(&fx.base, &root);
        let workspace = HostWorkspace(Arc::downgrade(&host));
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(root.clone(), vec![big.clone()])], 1, "fix: big"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(draft.changes.len(), 1);
        let change = &draft.changes[0];
        assert!(change.truncated, "the diff exceeds the shared budget");
        let diff = change.diff.as_deref().unwrap();
        assert!(diff.len() <= MAX_COMMIT_DIFF, "{} > {MAX_COMMIT_DIFF}", diff.len());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_finds_a_working_copy_in_an_external_content_root() {
        let Some(fx) = SvnFixture::new() else { return };
        let project = fx.base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let external = fx.base.join("external");
        let s = modified_checkout(&fx, &external, "external changed\n");
        let host = open_host(&fx.base, &project);
        assert!(host.project("main").unwrap().content_roots().is_empty());
        // An actual projectStructure.contentRoots setting, not a workspace member.
        let value = serde_json::to_string(&[&external]).unwrap();
        crate::ops::project::set_settings(
            &host,
            "main",
            SettingsScope::Project,
            "projectStructure.contentRoots",
            &value,
        )
        .unwrap();
        let project_handle = host.project("main").unwrap();
        project_handle.refresh_backends();
        assert!(project_handle.content_roots().contains(&external));
        assert!(crate::project::workspace_member_roots(&project_handle.root).is_empty());
        assert!(project_handle.backends().iter().any(|b| b.root() == external));

        let workspace = HostWorkspace(Arc::downgrade(&host));
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(external.clone(), vec![s.clone()])], 1, "fix: external"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(draft.changes.len(), 1);
        assert_eq!(draft.changes[0].repository, to_ipc(&external));
        assert_eq!(draft.changes[0].path, to_ipc(&s));
        assert!(draft.changes[0].diff.as_deref().unwrap().contains("+external changed\n"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_finds_a_checkout_rooted_above_the_project_folder() {
        let Some(fx) = SvnFixture::new() else { return };
        let wc = fx.base.join("wc");
        fx.checkout(&wc);
        let tracked = wc.join("tracked.txt");
        std::fs::write(&tracked, "base\n").unwrap();
        fx.svn(&wc, &["add", "-q", "tracked.txt"]);
        fx.svn(&wc, &["commit", "-q", "-m", "base"]);
        std::fs::write(&tracked, "checkout changed\n").unwrap();
        // An unversioned folder inside the checkout: the working copy root is above the project.
        let project = wc.join("project");
        std::fs::create_dir_all(&project).unwrap();

        let host = open_host(&fx.base, &project);
        let project_handle = host.project("main").unwrap();
        let backend = project_handle.backends().into_iter().next().expect("the checkout holding the project folder");
        assert_eq!(backend.root(), wc, "the working copy is rooted above the project");

        let workspace = HostWorkspace(Arc::downgrade(&host));
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(wc.clone(), vec![tracked.clone()])], 1, "fix: above"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(draft.changes.len(), 1);
        assert_eq!(draft.changes[0].repository, to_ipc(&wc));
        assert_eq!(draft.changes[0].path, to_ipc(&tracked));
        assert!(draft.changes[0].diff.as_deref().unwrap().contains("+checkout changed\n"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_does_not_read_another_projects_exclusive_svn_backend() {
        let Some(fx) = SvnFixture::new() else { return };
        let project_a = fx.base.join("project-a");
        std::fs::create_dir_all(&project_a).unwrap();
        let project_b = fx.base.join("project-b");
        let s = modified_checkout(&fx, &project_b, "b changed\n");

        let host = Arc::new(Host::new(HostConfig::for_test(&fx.base)).with_subversion(false));
        host.trust.decide(&project_a, true, false).unwrap();
        host.trust.decide(&project_b, true, false).unwrap();
        let a = host.open_project("main", &project_a).unwrap();
        a.refresh_backends();
        let b = host.open_project("other", &project_b).unwrap();
        b.refresh_backends();
        assert!(a.backends().is_empty());
        assert!(b.backends().iter().any(|backend| backend.root() == project_b));

        let workspace = HostWorkspace(Arc::downgrade(&host));
        assert!(workspace.vcs_backend_at(Some("main"), &project_b).is_none());
        assert!(workspace.vcs_backend_at(Some("other"), &project_b).is_some());
        let err = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(project_b.clone(), vec![s])], 1, "fix: other"),
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(matches!(err, HostError::NotFound(_)), "not another project's SVN backend: {err:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn commit_draft_prefers_the_calling_project_over_an_inner_restricted_checkout() {
        let Some(fx) = SvnFixture::new() else { return };
        let parent = fx.base.join("parent");
        std::fs::create_dir_all(&parent).unwrap();
        let inner = parent.join("inner");
        let s = modified_checkout(&fx, &inner, "inner changed\n");

        // A separate Restricted project opened at the nested checkout must not shadow the
        // trusted parent window whose scan found that checkout as a nested root.
        let host = Arc::new(Host::new(HostConfig::for_test(&fx.base)).with_subversion(false));
        host.trust.decide(&parent, true, false).unwrap();
        host.trust.decide(&inner, false, false).unwrap();
        let parent_project = host.open_project("main", &parent).unwrap();
        parent_project.refresh_backends();
        let inner_project = host.open_project("inner", &inner).unwrap();
        inner_project.refresh_backends();
        assert!(
            parent_project.backends().iter().any(|b| b.root() == inner),
            "parent sees the nested working copy; backends={:?}",
            parent_project.backends().iter().map(|b| b.root().to_path_buf()).collect::<Vec<_>>(),
        );
        assert!(inner_project.backends().is_empty(), "the inner project is Restricted");
        assert!(!inner_project.is_trusted());

        let workspace = HostWorkspace(Arc::downgrade(&host));
        // The inner project's root is longer and is Restricted; the caller project still owns
        // the nested checkout it scanned.
        let draft = commit_draft(
            &workspace,
            Some("main"),
            selection(vec![(inner.clone(), vec![s.clone()])], 1, "fix: overlap"),
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(draft.changes.len(), 1);
        assert_eq!(draft.changes[0].repository, to_ipc(&inner));
        assert_eq!(draft.changes[0].path, to_ipc(&s));
        assert!(workspace.vcs_backend_at(Some("main"), &inner).is_some());
        assert!(workspace.vcs_backend_at(Some("inner"), &inner).is_none());
    }

    #[test]
    fn a_cancelled_commit_draft_stops_before_reading_repositories() {
        struct NoWorkspace;
        impl PluginWorkspace for NoWorkspace {
            fn projects(&self) -> Vec<PathBuf> {
                Vec::new()
            }
            fn buffer_text(&self, _: &Path) -> Option<String> {
                None
            }
            fn document(&self, _: &Path) -> Option<(u64, String)> {
                None
            }
            fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, HostError> {
                Err(HostError::NotFound("unused".into()))
            }
            fn trusted(&self, _: &Path) -> bool {
                true
            }
            fn project_of(&self, _: &str) -> Option<PathBuf> {
                None
            }
            fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
                Ok(())
            }
        }
        let cancel = CancellationToken::new();
        cancel.cancel();
        let err = commit_draft(
            &NoWorkspace,
            None,
            selection(vec![(PathBuf::from("/nonexistent"), Vec::new())], 1, "fix: cancelled"),
            &cancel,
        )
        .unwrap_err();
        assert!(matches!(err, HostError::Cancelled), "{err:?}");
    }
}
