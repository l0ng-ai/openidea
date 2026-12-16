//! gopls on a real checkout of Go's source tree, through the `ops` the app calls. `#[ignore]`d:
//! the tree weighs hundreds of megabytes. Every input is a variable, and a check without one of
//! its inputs says so and passes:
//!
//! - `OPENIDEA_SMOKE_GO_SOURCE_TREE`: an unbuilt copy of the tree at go1.26.8, without `.git`,
//!   `bin/`, `pkg/` and `.openidea`;
//! - `OPENIDEA_SMOKE_GO_SOURCE_TREE_BUILT`: a copy built with `make.bash`;
//! - `OPENIDEA_SMOKE_GO_SDK`: SDK 1.26.8; `OPENIDEA_SMOKE_GO_SDK_OLD`: SDK 1.25.8;
//! - `OPENIDEA_SMOKE_GOPLS`: the absolute path of gopls;
//! - `OPENIDEA_SMOKE_DIRENV`: also check a `go` only `.envrc` provides. It runs `direnv allow`,
//!   so point `XDG_DATA_HOME` at a temporary folder.
//!
//! `cargo test -p ide-host --test go_source_tree_smoke -- --ignored --nocapture --test-threads=1`

#![cfg(unix)]

mod common;

use ide_core::{ChangeSet, DocId, IdeEvent, Pos, TextChange};
use ide_host::{Host, HostConfig, ops};
use ide_lsp::types::GotoKind;
use ide_workspace::settings::SettingsScope;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: &str = "main";
const WARNING: &str = "Go source tree analysis unavailable";
const WARM_UP: Duration = Duration::from_secs(300);
const BUILTIN: &str = "src/cmd/compile/internal/walk/builtin.go";
/// A type error of our own: once it is reported, the current text was checked with packages.
const CANARY: &str = "\nfunc _() {\n\tvar canaryOpenIDEA int = \"canary\"\n\t_ = canaryOpenIDEA\n}\n";

fn input(name: &str) -> Option<PathBuf> {
    let value = std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    if value.is_none() {
        eprintln!("skipped: {name} is not set");
    }
    value.map(|p| dunce::canonicalize(&p).unwrap_or(p))
}

struct Inputs {
    tree: PathBuf,
    sdk: PathBuf,
    gopls: PathBuf,
}

fn inputs(tree: &str) -> Option<Inputs> {
    Some(Inputs { tree: input(tree)?, sdk: input("OPENIDEA_SMOKE_GO_SDK")?, gopls: input("OPENIDEA_SMOKE_GOPLS")? })
}

struct Smoke {
    tmp: tempfile::TempDir,
    host: Arc<Host>,
    events: Arc<Mutex<Vec<IdeEvent>>>,
    tree: PathBuf,
}

impl Smoke {
    fn new(inputs: &Inputs, direnv: bool) -> Self {
        ide_sdk::go_source_tree::set_toolexec_helper(env!("CARGO_BIN_EXE_openidea-server").into());
        let tmp = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(tmp.path()).unwrap();
        // Records which process serves and keeps gopls's own log (its LSP traffic).
        let wrapper = base.join("gopls");
        std::fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\necho $$ >> '{0}/pids'\nexec '{1}' -rpc.trace -logfile='{0}/gopls.'$$.log serve \"$@\"\n",
                base.display(),
                inputs.gopls.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let events: Arc<Mutex<Vec<IdeEvent>>> = Arc::default();
        let host = Arc::new(Host::new(HostConfig {
            sink_for: Box::new({
                let events = events.clone();
                move |_| {
                    let events = events.clone();
                    Arc::new(move |e: IdeEvent| events.lock().unwrap().push(e))
                }
            }),
            project_environment: direnv,
            ..common::host_config(&base.join("app"))
        }));
        let smoke = Smoke { tmp, host, events, tree: inputs.tree.clone() };
        smoke.set("languages.go.goroot", json!(inputs.sdk));
        smoke.set("languageServers.gopls.command", json!(wrapper));
        smoke.set("languageServers.gopls.env", smoke.env(json!({})));
        smoke
    }

    fn base(&self) -> PathBuf {
        dunce::canonicalize(self.tmp.path()).unwrap()
    }

    /// Caches of our own and no downloads, plus `more`.
    fn env(&self, more: Value) -> Value {
        let base = self.base();
        let mut env = json!({
            "GOCACHE": base.join("gocache"),
            "GOMODCACHE": base.join("gomodcache"),
            "GOPATH": base.join("gopath"),
            "GOPLSCACHE": base.join("goplscache"),
            "GOENV": "off",
            "GOPROXY": "off",
            "GOFLAGS": "",
            "CGO_ENABLED": "1",
        });
        for (key, value) in more.as_object().unwrap() {
            env[key] = value.clone();
        }
        env
    }

    fn set(&self, key: &str, value: Value) {
        self.host.global_settings.set(SettingsScope::Global, key, value).unwrap();
    }

    /// Changes a setting of the open project, as the Settings dialog does.
    fn change(&self, key: &str, value: Value) {
        ops::project::settings_set(&self.host, WINDOW, SettingsScope::Global, key.into(), value.to_string()).unwrap();
    }

    fn open(&self) {
        self.host.trust.decide(&self.tree, true, false).unwrap();
        self.host.open_project(WINDOW, &self.tree).unwrap();
    }

    async fn doc(&self, file: &str) -> (DocId, String) {
        let info = ops::doc::doc_open(&self.host, WINDOW, self.tree.join(file)).await.unwrap();
        let info = ops::doc::doc_snapshot(&self.host, WINDOW, info.id).await.unwrap();
        (info.id, info.text)
    }

    /// Where `word` on the first line containing `line` leads.
    async fn goto(&self, file: &str, line: &str, word: &str) -> Vec<PathBuf> {
        let (doc, text) = self.doc(file).await;
        let (row, content) =
            text.lines().enumerate().find(|(_, l)| l.contains(line)).unwrap_or_else(|| panic!("no {line:?} in {file}"));
        let col = content[..content.find(word).unwrap()].encode_utf16().count() as u32;
        ops::lsp::lsp_goto(&self.host, WINDOW, doc, Pos::new(row as u32, col + 1), GotoKind::Definition, Some(true))
            .await
            .map(|found| found.into_iter().map(|l| PathBuf::from(&*l.path)).collect())
            .unwrap_or_default()
    }

    /// Waits until `word` leads into `dir` of the tree.
    async fn leads_to(&self, file: &str, line: &str, word: &str, dir: &str) {
        let want = self.tree.join(dir);
        let started = Instant::now();
        loop {
            let found = self.goto(file, line, word).await;
            if found.iter().any(|p| p.parent() == Some(want.as_path())) {
                eprintln!("{file}: {word} -> {} after {:?}", found[0].display(), started.elapsed());
                return;
            }
            assert!(started.elapsed() < WARM_UP, "{word} in {file} leads to {found:?}, not into {}", want.display());
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    /// Adds a type error to the open `file`, waits until it is reported and checks that it is the
    /// only error. Hints are fine.
    async fn has_no_errors(&self, file: &str) {
        let (doc, text) = self.doc(file).await;
        let since = self.events.lock().unwrap().len();
        let end = text.encode_utf16().count() as u32;
        self.edit(doc, end, end, CANARY).await;
        let path = self.tree.join(file);
        let started = Instant::now();
        loop {
            // Let slower analyses of the same version arrive.
            tokio::time::sleep(Duration::from_secs(3)).await;
            let errors: Vec<String> = {
                let events = self.events.lock().unwrap();
                let mut latest = std::collections::BTreeMap::new();
                for e in &events[since..] {
                    if let IdeEvent::Diagnostics { path: p, items, source } = e
                        && **p == *path
                    {
                        latest.insert(source.clone(), items.clone());
                    }
                }
                latest
                    .into_values()
                    .flatten()
                    .filter(|d| format!("{:?}", d.severity) == "Error" || d.message.contains("No packages found"))
                    .map(|d| d.message)
                    .collect()
            };
            if errors.iter().any(|m| m.contains("canary")) {
                assert!(errors.iter().all(|m| m.contains("canary")), "errors in {file}: {errors:#?}");
                eprintln!("{file}: no errors but the canary");
                break;
            }
            assert!(started.elapsed() < WARM_UP, "the canary of {file} was not reported; errors: {errors:#?}");
        }
        let added = CANARY.encode_utf16().count() as u32;
        self.edit(doc, end, end + added, "").await;
    }

    async fn edit(&self, doc: DocId, from: u32, to: u32, insert: &str) {
        let version = ops::doc::doc_snapshot(&self.host, WINDOW, doc).await.unwrap().version;
        let changes = ChangeSet { changes: vec![TextChange { from, to, insert: insert.into() }] };
        ops::doc::doc_edit(&self.host, WINDOW, doc, version, changes).await.unwrap();
    }

    /// Our warnings; gopls's own messages are titled `gopls`.
    fn warnings(&self) -> Vec<String> {
        let events = self.events.lock().unwrap();
        events
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Notify { title, body, .. } if title == WARNING => body.clone(),
                _ => None,
            })
            .collect()
    }

    fn server_messages(&self) -> Vec<String> {
        let events = self.events.lock().unwrap();
        events
            .iter()
            .filter_map(|e| match e {
                IdeEvent::Notify { title, body, .. } if title == "gopls" => body.clone(),
                _ => None,
            })
            .collect()
    }

    async fn wait_for_warning(&self) -> String {
        let started = Instant::now();
        while self.warnings().is_empty() {
            assert!(started.elapsed() < WARM_UP, "no warning");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        // Long enough for gopls to load and for a repeat to show up.
        tokio::time::sleep(Duration::from_secs(15)).await;
        let warnings = self.warnings();
        assert_eq!(warnings.len(), 1, "{warnings:#?}");
        eprintln!("warning: {}", warnings[0]);
        eprintln!("gopls messages: {:#?}", self.server_messages());
        warnings.into_iter().next().unwrap()
    }

    fn pids(&self) -> Vec<String> {
        std::fs::read_to_string(self.base().join("pids")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    /// The log of the gopls serving now.
    fn log(&self) -> String {
        let pid = self.pids().pop().expect("gopls was not started");
        std::fs::read_to_string(self.base().join(format!("gopls.{pid}.log"))).unwrap_or_default()
    }

    /// The environment of the `go` gopls reported loading with.
    fn gopls_go_version(&self) -> String {
        let log = self.log();
        let at = log.find("go_version").or_else(|| log.find("GOVERSION")).expect("no go version in gopls log");
        log[at..].lines().take(2).collect::<Vec<_>>().join(" ")
    }
}

const WALK: &str = "src/cmd/compile/internal/walk";

async fn mkcall1_leads_to_the_tree(s: &Smoke) {
    s.leads_to(BUILTIN, "mkcall1(", "mkcall1", WALK).await;
}

/// `go` and its tools are the SDK's: unbuilt tree.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn packages_come_from_the_tree() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let s = Smoke::new(&inputs, false);
    s.open();
    for word in ["mkcall1", "cheapExpr", "backingArrayPtrLen", "walkExpr"] {
        s.leads_to(BUILTIN, &format!("{word}("), word, WALK).await;
    }
    s.has_no_errors(BUILTIN).await;

    let (_, text) = s.doc("src/net/http/request.go").await;
    let line = text.lines().find(|l| l.contains("fmt.Errorf(")).unwrap().to_owned();
    s.leads_to("src/net/http/request.go", &line, "Errorf", "src/fmt").await;
    s.has_no_errors("src/net/http/request.go").await;

    s.doc("src/runtime/cgo/cgo.go").await;
    s.has_no_errors("src/runtime/cgo/cgo.go").await;
    assert!(s.warnings().is_empty(), "{:?}", s.warnings());
    assert!(s.log().contains("--openidea-go-toolexec"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn an_older_sdk_is_reported_once() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let Some(old) = input("OPENIDEA_SMOKE_GO_SDK_OLD") else { return };
    let s = Smoke::new(&inputs, false);
    s.set("languages.go.goroot", json!(old));
    s.open();
    s.doc(BUILTIN).await;
    let warning = s.wait_for_warning().await;
    assert!(warning.contains("needs Go 1.26 or newer") && warning.contains("is Go 1.25.8"), "{warning}");
    s.doc("src/net/http/request.go").await;
    assert_eq!(s.warnings().len(), 1);
    assert!(!s.log().contains("--openidea-go-toolexec"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn a_hand_set_goroot_in_initialization_options_wins() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let s = Smoke::new(&inputs, false);
    s.set("languageServers.gopls.settings", json!({ "gopls": {} }));
    s.set("languageServers.gopls.initializationOptions", json!({ "env": { "GOROOT": inputs.sdk } }));
    s.open();
    s.doc(BUILTIN).await;
    tokio::time::sleep(Duration::from_secs(30)).await;
    let found = s.goto(BUILTIN, "mkcall1(", "mkcall1").await;
    assert!(!found.iter().any(|p| p.starts_with(s.tree.join(WALK)) && !p.ends_with("builtin.go")), "{found:?}");
    assert!(!s.log().contains("--openidea-go-toolexec"));
    assert!(s.warnings().is_empty());

    s.change("languageServers.gopls.initializationOptions", json!({}));
    mkcall1_leads_to_the_tree(&s).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn a_hand_set_goroot_applies_while_the_project_is_open() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let s = Smoke::new(&inputs, false);
    s.open();
    mkcall1_leads_to_the_tree(&s).await;
    let first = s.pids();

    s.change("languageServers.gopls.env", s.env(json!({ "GOROOT": inputs.sdk })));
    let second = restarted(&s, first.len()).await;
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert!(s.log().contains("textDocument/didOpen"), "the document was not reopened");
    let found = s.goto(BUILTIN, "mkcall1(", "mkcall1").await;
    assert!(!found.iter().any(|p| p.starts_with(s.tree.join(WALK)) && !p.ends_with("builtin.go")), "{found:?}");
    assert!(!s.log().contains("--openidea-go-toolexec"));

    s.change("languageServers.gopls.env", s.env(json!({})));
    restarted(&s, second).await;
    mkcall1_leads_to_the_tree(&s).await;
    assert!(s.log().contains("--openidea-go-toolexec"));
    assert!(s.warnings().is_empty());
}

/// Waits for a process after the first `before`; returns how many there are.
async fn restarted(s: &Smoke, before: usize) -> usize {
    let started = Instant::now();
    while s.pids().len() <= before {
        assert!(started.elapsed() < WARM_UP, "gopls was not restarted");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    eprintln!("gopls restarted: {:?}", s.pids());
    s.pids().len()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn build_flags_under_a_dotted_name_still_work() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let s = Smoke::new(&inputs, false);
    s.set("languageServers.gopls.settings", json!({ "gopls": { "build.buildFlags": ["-tags=integration"] } }));
    s.open();
    mkcall1_leads_to_the_tree(&s).await;
    s.has_no_errors(BUILTIN).await;
    let messages = s.server_messages();
    assert!(!messages.iter().any(|m| m.contains("Invalid settings")), "{messages:#?}");
    assert!(!s.log().contains("Invalid settings"));
    assert!(s.log().contains("-tags=integration"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs and gopls"]
async fn the_first_go_on_the_servers_path_decides() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    let Some(old) = input("OPENIDEA_SMOKE_GO_SDK_OLD") else { return };
    let path = |first: &Path, second: &Path| {
        format!("{}:{}:/usr/bin:/bin", first.join("bin").display(), second.join("bin").display())
    };
    let s = Smoke::new(&inputs, false);
    s.set("languageServers.gopls.env", s.env(json!({ "PATH": path(&old, &inputs.sdk) })));
    s.open();
    s.doc(BUILTIN).await;
    let warning = s.wait_for_warning().await;
    assert!(warning.contains("is Go 1.25.8") && warning.ends_with("Language Servers."), "{warning}");
    eprintln!("gopls: {}", s.gopls_go_version());

    let before = s.pids().len();
    s.change("languageServers.gopls.env", s.env(json!({ "PATH": path(&inputs.sdk, &old) })));
    restarted(&s, before).await;
    mkcall1_leads_to_the_tree(&s).await;
    s.has_no_errors(BUILTIN).await;
    let version = s.gopls_go_version();
    eprintln!("gopls: {version}");
    assert!(version.contains("1.26.8"), "{version}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a built Go source tree, SDKs and gopls"]
async fn a_built_trees_own_go() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE_BUILT") else { return };
    let s = Smoke::new(&inputs, false);
    let path = format!("{}:/usr/bin:/bin", inputs.tree.join("bin").display());
    s.set("languageServers.gopls.env", s.env(json!({ "PATH": path })));
    s.open();
    mkcall1_leads_to_the_tree(&s).await;
    s.has_no_errors(BUILTIN).await;
    assert!(s.warnings().is_empty(), "{:?}", s.warnings());
    assert!(!s.log().contains("--openidea-go-toolexec"));
}

/// `go` only in the project's environment: no `goroot` setting.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a Go source tree, SDKs, gopls and direnv"]
async fn the_go_of_the_project_environment() {
    let Some(inputs) = inputs("OPENIDEA_SMOKE_GO_SOURCE_TREE") else { return };
    if input("OPENIDEA_SMOKE_DIRENV").is_none() {
        return;
    }
    let envrc = inputs.tree.join(".envrc");
    std::fs::write(&envrc, format!("PATH_add '{}'\n", inputs.sdk.join("bin").display())).unwrap();
    let allowed = std::process::Command::new("direnv").arg("allow").arg(&inputs.tree).status().unwrap();
    let s = Smoke::new(&inputs, true);
    s.set("languages.go.goroot", json!(""));
    s.open();
    mkcall1_leads_to_the_tree(&s).await;
    let version = s.gopls_go_version();
    std::fs::remove_file(envrc).unwrap();
    assert!(allowed.success());
    assert!(version.contains("1.26.8"), "{version}");
    assert!(s.log().contains("--openidea-go-toolexec"));
    assert!(s.warnings().is_empty(), "{:?}", s.warnings());
}
