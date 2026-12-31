//! A stdio server that stops reading stdin while its process stays up is ended
//! through the crash path. One that keeps reading, even slowly, is left alone.

use ide_core::event::ServerStatus;
use ide_core::{DocId, IdeEvent, LanguageId, Pos, Range};
use ide_jsonrpc::{Handler, Peer};
use ide_language::{LanguageConfig, LanguageRegistry, LanguageServerConfig};
use ide_lsp::{LaunchError, Launcher, LspManager};
use ide_text::AppliedChange;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Answers `initialize`, then never reads stdin again.
const HUNG: &str = r#"#!/bin/sh
send() {
  printf 'Content-Length: %d\r\n\r\n%s' "${#1}" "$1"
}
len=0
while IFS= read -r line; do
  case "$line" in
    Content-Length:*) len=$(printf '%s' "$line" | tr -dc '0-9'); continue;;
  esac
  [ -n "$(printf '%s' "$line" | tr -d '\r')" ] && continue
  body=$(dd bs=1 count="$len" 2>/dev/null)
  id=$(printf '%s' "$body" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$body" in
    *'"method":"initialize"'*) send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"capabilities\":{\"textDocumentSync\":1}}}"; break;;
  esac
done
sleep 3600
"#;

/// Answers `initialize`, then reads stdin slowly but steadily.
const SLOW: &str = r#"#!/bin/sh
send() {
  printf 'Content-Length: %d\r\n\r\n%s' "${#1}" "$1"
}
len=0
while IFS= read -r line; do
  case "$line" in
    Content-Length:*) len=$(printf '%s' "$line" | tr -dc '0-9'); continue;;
  esac
  [ -n "$(printf '%s' "$line" | tr -d '\r')" ] && continue
  body=$(dd bs=1 count="$len" 2>/dev/null)
  id=$(printf '%s' "$body" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$body" in
    *'"method":"initialize"'*) send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"capabilities\":{\"textDocumentSync\":1}}}"; break;;
  esac
done
while true; do
  dd bs=256 count=1 >/dev/null 2>/dev/null || break
  sleep 0.1
done
"#;

struct TimedLauncher {
    timeout: Duration,
}

impl Launcher for TimedLauncher {
    fn launch(
        &self,
        config: &LanguageServerConfig,
        root: &Path,
        handler: Arc<dyn Handler>,
        on_stderr: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<Peer, LaunchError> {
        Peer::spawn_with_write_timeout(&config.command, &config.args, root, &[], handler, on_stderr, self.timeout)
            .map_err(|e| LaunchError::Failed(e.to_string()))
    }
}

fn write_server(root: &Path, name: &str, body: &str) -> PathBuf {
    let script = root.join(name);
    std::fs::write(&script, body).unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    script
}

fn manager(root: PathBuf, command: &Path, timeout: Duration) -> (Arc<LspManager>, Arc<Mutex<Vec<IdeEvent>>>) {
    let server: LanguageServerConfig =
        toml::from_str(&format!("name = \"fake\"\ncommand = {:?}", command.to_string_lossy())).unwrap();
    let lang: LanguageConfig = toml::from_str("id = \"plaintext\"\nname = \"Plain\"\nextensions = [\"txt\"]").unwrap();
    let lang = LanguageConfig { language_servers: vec![server], ..lang };
    let registry = Arc::new(LanguageRegistry::from_configs(vec![lang]));
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root, registry, sink, Arc::new(TimedLauncher { timeout }));
    (mgr, events)
}

async fn wait_for(events: &Mutex<Vec<IdeEvent>>, pred: impl Fn(&[IdeEvent]) -> bool) {
    for _ in 0..1500 {
        if pred(&events.lock()) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("condition not reached: {:?}", events.lock());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_stops_reading_stdin_is_crashed_and_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let script = write_server(&root, "hung-lsp", HUNG);
    let (mgr, events) = manager(root.clone(), &script, Duration::from_secs(2));
    let path = root.join("a.txt");
    let text = "x".repeat(1024 * 1024);
    std::fs::write(&path, &text).unwrap();
    mgr.did_open(DocId::next(), &path, &LanguageId::new("plaintext"), 1, &text);

    wait_for(&events, |ev| {
        ev.iter().any(|e| matches!(e, IdeEvent::LanguageServer { status: ServerStatus::Crashed, .. }))
    })
    .await;
    let message = events.lock().iter().find_map(|e| match e {
        IdeEvent::LanguageServer { status: ServerStatus::Crashed, message, .. } => message.clone(),
        _ => None,
    });
    let message = message.expect("crash message");
    assert!(message.contains("stopped reading its input"), "{message}");
    wait_for(&events, |ev| {
        ev.iter().filter(|e| matches!(e, IdeEvent::LanguageServer { status: ServerStatus::Starting, .. })).count() >= 2
    })
    .await;
    mgr.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_but_progressing_server_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let script = write_server(&root, "slow-lsp", SLOW);
    let (mgr, events) = manager(root.clone(), &script, Duration::from_secs(2));
    let path = root.join("a.txt");
    std::fs::write(&path, "hello\n").unwrap();
    let doc = DocId::next();
    mgr.did_open(doc, &path, &LanguageId::new("plaintext"), 1, "hello\n");

    wait_for(&events, |ev| {
        ev.iter().any(|e| matches!(e, IdeEvent::LanguageServer { status: ServerStatus::Ready, .. }))
    })
    .await;
    let mut text = "hello\n".to_owned();
    let chunk = "y".repeat(8 * 1024);
    for version in 2..8 {
        let end = Pos::new(text.matches('\n').count() as u32, text.rsplit('\n').next().unwrap().len() as u32);
        text.push_str(&chunk);
        let change = AppliedChange { range: Range::new(Pos::new(0, 0), end), text: text.clone() };
        mgr.did_change(doc, version, &[change], &|| text.clone());
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let crashed =
        events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServer { status: ServerStatus::Crashed, .. }));
    assert!(!crashed, "{:?}", events.lock());
    assert_eq!(mgr.servers()[0].status, ServerStatus::Ready);
    mgr.shutdown_all().await;
}
