use super::*;
use crate::attach::{AttachKind, classify};
use serde_json::json;

fn process(exe: &str, args: &str) -> RawProcess {
    RawProcess { pid: 42, exe: exe.into(), args: args.into() }
}

#[test]
fn configured_chromium_browsers_expose_only_their_local_debug_endpoint() {
    let chrome = process(
        r"C:\Program Files\Chrome\CHROME.EXE",
        r#""C:\Program Files\Chrome\chrome.exe" --remote-debugging-port=9333 --remote-debugging-address=127.0.0.1"#,
    );
    assert_eq!(
        browser_candidate(&chrome),
        Some(BrowserCandidate { pid: 42, port: 9333, browser_type: config().browser_chrome.clone() })
    );
    let edge = process("/opt/msedge", "msedge --remote-debugging-port 9444 --remote-debugging-address=localhost");
    assert_eq!(browser_candidate(&edge).unwrap().browser_type, config().browser_edge);
    assert_eq!(browser_candidate(&edge).unwrap().port, 9444);
    for args in [
        "--type=renderer --remote-debugging-port=9333",
        "--remote-debugging-port=9333 --type=gpu-process",
        "--remote-debugging-address=0.0.0.0 --remote-debugging-port=9333",
        "--remote-debugging-port=9333 --remote-debugging-address=192.0.2.1",
        "--remote-debugging-port=9333 --remote-debugging-port=9444",
        "--remote-debugging-port=0",
        "--remote-debugging-port=65536",
        "--remote-debugging-port=+9333",
        "http://localhost:7456/?arg=--remote-debugging-port=9333",
        "-- --remote-debugging-port=9333",
        "--remote-debugging-port=\"9333",
    ] {
        assert_eq!(browser_candidate(&process("chromium", args)), None, "{args}");
    }
}

#[test]
fn unity_and_regular_processes_keep_their_own_picker_and_wire_format() {
    let args = "--remote-debugging-port=9333 http://localhost:7456/";
    for exe in ["Unity.exe", "Unity", "node.exe", "fakechrome.exe"] {
        assert_eq!(browser_candidate(&process(exe, args)), None);
    }
    let raw = process("chrome.exe", args);
    let generic = classify(&raw, |_| false, |_| false, "lldb-dap").unwrap();
    assert_eq!(generic.kind, AttachKind::Native);
    let unity = crate::unity::parse_editors("Unity Editor (123) My Game").pop().unwrap();
    assert_eq!(unity.kind, AttachKind::Unity);
    for row in [generic, unity] {
        assert!(serde_json::to_value(row).unwrap().get("cocos").is_none());
    }
}

#[test]
fn devtools_port_requires_an_explicit_local_profile_and_valid_file() {
    let dir = tempfile::Builder::new().prefix("Creator profile ").tempdir().unwrap();
    let file = dir.path().join(&config().dev_tools_active_port_file);
    let profile = format!(r#"--user-data-dir="{}""#, dir.path().display());
    let dynamic = format!("{profile} --remote-debugging-port=0");
    assert_eq!(cdp_port(&dynamic), None);
    fs::write(&file, "9333\r\n/devtools/browser/test-0123\r\n").unwrap();
    assert_eq!(cdp_port(&dynamic), Some(9333));
    assert_eq!(cdp_port(&profile), Some(9333));
    assert_eq!(cdp_port(&format!("{profile} --remote-debugging-port=9222")), Some(9222));
    assert_eq!(cdp_port(&format!("{profile} --remote-debugging-port=oops")), None);
    assert_eq!(active_port_file(Path::new("relative/DevToolsActivePort")), None);
    assert_eq!(active_port_file(&dir.path().join("other")), None);
    for bad in [
        "0",
        "99999",
        "not a port",
        "9333\nws://external.invalid:9333/devtools/browser/test",
        "9333\n/devtools/page/other",
    ] {
        fs::write(&file, bad).unwrap();
        assert_eq!(cdp_port(&dynamic), None, "{bad}");
    }
    fs::write(file, format!("9333\n{}", "a".repeat(4096))).unwrap();
    assert_eq!(cdp_port(&dynamic), None);
}

#[test]
fn only_an_exact_creator_preview_page_can_turn_a_candidate_into_a_target() {
    let preview = "http://127.0.0.1:7456/";
    let page =
        |url: &str| json!({"type":"page", "url":url, "webSocketDebuggerUrl":"ws://127.0.0.1:9333/devtools/page/test"});
    for url in ["http://localhost:7456/?scene=main#debug", "http://[::1]:7456/", preview] {
        assert!(valid_preview_url(url, 7456));
        assert_eq!(match_preview_page(&page(url), preview, 9333).as_deref(), Some(url));
    }
    for url in [
        "http://localhost:7456/other",
        "http://localhost:7456/preview",
        "http://localhost:7455/",
        "https://localhost:7456/",
        "http://example.invalid:7456/?ref=localhost:7456",
        "http://localhost:7456@external.invalid:7456/",
        "http://external.invalid@localhost:7456/",
        "http://localhost.example.invalid:7456/",
        "http://2130706433:7456/",
        "http://localhost:7456/*",
        "chrome://inspect/",
    ] {
        assert_eq!(match_preview_page(&page(url), preview, 9333), None, "{url}");
    }
    assert!(match_preview_page(&page(preview), preview, 9222).is_none());
    assert!(match_preview_page(&page(preview), "http://127.0.0.1:7456/?project=a", 9333).is_none());
    let mut background = page(preview);
    background["type"] = json!("service_worker");
    assert_eq!(match_preview_page(&background, preview, 9333), None);
    let mut remote = page(preview);
    remote["webSocketDebuggerUrl"] = json!("ws://external.invalid:9333/devtools/page/test");
    assert_eq!(match_preview_page(&remote, preview, 9333), None);
}

#[test]
fn browser_websocket_is_distinct_from_a_page_and_bound_to_the_probed_port() {
    assert!(valid_browser_socket("ws://127.0.0.1:9333/devtools/browser/test-42", 9333));
    for endpoint in [
        "ws://127.0.0.1:9333/devtools/page/test",
        "ws://127.0.0.1:9333/devtools/browser/",
        "ws://127.0.0.1:9333/devtools/browser/test?redirect=other",
        "ws://127.0.0.1:9333/devtools/browser/test/other",
        "ws://127.0.0.1:9222/devtools/browser/test",
        "ws://example.invalid:9333/devtools/browser/test",
        "http://127.0.0.1:9333/devtools/browser/test",
    ] {
        assert!(!valid_browser_socket(endpoint, 9333), "{endpoint}");
    }
}

#[test]
fn preview_discovery_uses_only_validated_local_browser_page_origins() {
    let page = |url: &str| json!({"type":"page", "url":url});
    for host in ["127.0.0.1", "localhost", "[::1]"] {
        let base = format!("http://{host}:7456/");
        let tab = page(&format!("{base}?scene=game#top"));
        let (origin, target) = preview_page(&tab, 9333).unwrap();
        assert_eq!(origin.as_str(), base);
        assert_eq!(target, tab["url"].as_str().unwrap());
    }
    for url in [
        "http://localhost:7456/admin",
        "http://127.0.0.1:9333/",
        "http://example.invalid:7456/",
        "http://127.0.0.1:7456@evil.invalid/",
        "http://127.0.0.1:0/",
        "http://2130706433:7456/",
        "file:///tmp/Game/index.html",
    ] {
        assert_eq!(preview_page(&page(url), 9333), None, "{url}");
    }
    let mut worker = page("http://localhost:7456/");
    worker["type"] = json!("service_worker");
    assert!(preview_page(&worker, 9333).is_none());
    let mut wrong_socket = page("http://localhost:7456/");
    wrong_socket["webSocketDebuggerUrl"] = json!("ws://127.0.0.1:9222/devtools/page/tab");
    assert!(preview_page(&wrong_socket, 9333).is_none());
}
