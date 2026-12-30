//! Stopping a stdio server closes its stdin, so one that exits at end of input can.

use ide_core::event::ServerStatus;
use ide_core::{DocId, IdeEvent, LanguageId};
use ide_language::{LanguageConfig, LanguageRegistry, LanguageServerConfig};
use ide_lsp::{LspManager, ProcessLauncher};
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Shaped like clangd: it answers `shutdown`, leaves the protocol loop on `exit` and stays
/// in a read of stdin until the write end closes, recording that it exited by itself.
const SERVER: &str = r#"#!/bin/sh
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
    *'"method":"exit"'*) break;;
    *'"method":"initialize"'*) send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"capabilities\":{}}}";;
    *'"method":"shutdown"'*) send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":null}";;
  esac
done
cat > /dev/null
echo exited > "$0.exit"
"#;

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_exits_at_end_of_input_stops_without_being_killed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let script = root.join("fake-clangd");
    std::fs::write(&script, SERVER).unwrap();
    std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();

    let server: LanguageServerConfig =
        toml::from_str(&format!("name = \"clangd\"\ncommand = {:?}", script.to_string_lossy())).unwrap();
    let lang: LanguageConfig = toml::from_str("id = \"cpp\"\nname = \"C++\"\nextensions = [\"cpp\"]").unwrap();
    let lang = LanguageConfig { language_servers: vec![server], ..lang };
    let registry = Arc::new(LanguageRegistry::from_configs(vec![lang]));
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let events = events.clone();
        Arc::new(move |e: IdeEvent| events.lock().push(e))
    };
    let mgr = LspManager::with_launcher(root.clone(), registry, sink, Arc::new(ProcessLauncher));
    let path = root.join("a.cpp");
    std::fs::write(&path, "int main() {}\n").unwrap();
    mgr.did_open(DocId::next(), &path, &LanguageId::new("cpp"), 1, "int main() {}\n");

    let ready =
        || events.lock().iter().any(|e| matches!(e, IdeEvent::LanguageServer { status: ServerStatus::Ready, .. }));
    for _ in 0..1000 {
        if ready() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(ready(), "the server is ready");

    let started = Instant::now();
    mgr.shutdown_all().await;
    // Without that it never reads EOF: the stop waits out its whole budget and kills it.
    assert!(started.elapsed() < Duration::from_secs(2), "stopped in {:?}", started.elapsed());
    let exited = std::fs::read_to_string(root.join("fake-clangd.exit")).unwrap_or_default();
    assert_eq!(exited.trim(), "exited", "the server exited by itself");
}
