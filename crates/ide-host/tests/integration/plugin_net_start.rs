//! `net.start` (API 1.25): a request that runs while the plugin's instance serves
//! other calls, checked like `fetch` before anything connects, polled once,
//! bounded per plugin and cancelled with its handle or the plugin.
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Invocation, Limits};
use parking_lot::Mutex;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const ID: &str = "net-start";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/net-start")
}

struct Setup {
    _tmp: tempfile::TempDir,
    host: PluginHost,
}

fn setup() -> Setup {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let host = PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    host.load_all();
    host.startup_finished();
    host.install_from_dir(&fixture(), &Consent::default()).unwrap();
    Setup { _tmp: tmp, host }
}

impl Setup {
    fn run_in(&self, client: Option<&str>, command: &str, arg: &str) -> Result<String, String> {
        let inv = Invocation { client: client.map(str::to_owned), ..Default::default() };
        self.host.run_command(ID, command, Some(arg), inv).map(Option::unwrap_or_default).map_err(|e| e.message)
    }

    fn run(&self, command: &str, arg: &str) -> Result<String, String> {
        self.run_in(Some("main"), command, arg)
    }

    /// Delivers due events until the plugin's completion timer collected `count` outcomes.
    fn finished(&self, count: usize) -> Vec<String> {
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            self.host.flush_events();
            assert!(self.host.wait_events(Duration::from_secs(10)));
            let finished = self.run("finished", "").unwrap();
            let finished: Vec<String> = finished.lines().map(str::to_owned).collect();
            if finished.len() >= count {
                return finished;
            }
            assert!(Instant::now() < until, "only {finished:?} finished");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// A local HTTP server answering `body` after `delay`; it records each request's head.
fn server(body: &'static str, delay: Duration) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}/items", listener.local_addr().unwrap().port());
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let log = log.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                log.lock().push(head);
                std::thread::sleep(delay);
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    (url, seen)
}

#[test]
fn commands_run_while_a_started_request_is_in_flight() {
    let s = setup();
    s.host.set_capability(ID, "net:127.0.0.1", true).unwrap();
    let (url, seen) = server("slow body", Duration::from_secs(3));
    assert_eq!(s.run("ping", "").unwrap(), "pong", "activated");

    let started = Instant::now();
    let id = s.run("start", &url).unwrap();
    assert_eq!(s.run("ping", "").unwrap(), "pong");
    assert_eq!(s.run("poll", &id).unwrap(), "pending");
    let busy = started.elapsed();
    assert!(busy < Duration::from_secs(1), "the instance waited for the request: {busy:?}");

    // The completion timer fires once the response is in; the plugin polls it there.
    assert_eq!(s.finished(1), ["200|slow body"]);
    assert!(started.elapsed() >= Duration::from_secs(3));
    assert_eq!(seen.lock().len(), 1);
}

#[test]
fn the_outcome_is_returned_once() {
    let s = setup();
    s.host.set_capability(ID, "net:127.0.0.1", true).unwrap();
    let (url, _) = server("once", Duration::ZERO);
    let id = s.run("start", &url).unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    let outcome = loop {
        let outcome = s.run("poll", &id).unwrap();
        if outcome != "pending" {
            break outcome;
        }
        assert!(Instant::now() < until, "never finished");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert_eq!(outcome, "200|once");
    let again = s.run("poll", &id).unwrap();
    assert!(again.starts_with("error|Invalid") && again.contains("already taken"), "{again}");
}

#[test]
fn start_checks_grants_and_secrets_like_fetch_before_connecting() {
    let s = setup();
    let (url, seen) = server("secret ok", Duration::ZERO);

    let err = s.run("start", &url).unwrap_err();
    assert!(err.contains("net:127.0.0.1") && err.contains("not granted"), "{err}");
    // `net:ask` asks nobody from a call without a window, exactly like `fetch`.
    s.host.set_capability(ID, "net:ask", true).unwrap();
    let err = s.run_in(None, "start", &url).unwrap_err();
    assert!(err.contains("net:127.0.0.1") && err.contains("not granted"), "{err}");
    s.host.set_capability(ID, "net:ask", false).unwrap();

    s.host.set_capability(ID, "net:127.0.0.1", true).unwrap();
    let err = s.run("start", &format!("secret {url}")).unwrap_err();
    assert!(err.contains("secrets"), "{err}");
    assert!(seen.lock().is_empty(), "nothing connected");

    s.host.set_capability(ID, "secrets", true).unwrap();
    s.host.set_secret(ID, "token", Some("s3cret")).unwrap();
    s.run("start", &format!("secret {url}")).unwrap();
    assert_eq!(s.finished(1), ["200|secret ok"]);
    assert!(seen.lock()[0].to_ascii_lowercase().contains("authorization: bearer s3cret"), "{:?}", seen.lock());
}

#[test]
fn at_most_eight_are_pending_and_cancel_or_stopping_the_plugin_frees_them() {
    let s = setup();
    s.host.set_capability(ID, "net:127.0.0.1", true).unwrap();
    let (url, _) = server("never read", Duration::from_secs(30));
    let ids: Vec<String> = (0..8).map(|_| s.run("start", &url).unwrap()).collect();
    let err = s.run("start", &url).unwrap_err();
    assert!(err.contains("at most eight"), "{err}");

    s.run("cancel", &ids[0]).unwrap();
    assert_eq!(s.run("poll", &ids[0]).unwrap(), "error|Cancelled");
    s.run("start", &url).unwrap();
    assert!(s.run("start", &url).unwrap_err().contains("at most eight"));

    // Reloading stops the instance: its requests go with it.
    s.host.reload(ID).unwrap();
    for _ in 0..8 {
        s.run("start", &url).unwrap();
    }
}

#[test]
fn a_plugin_built_for_an_older_api_cannot_start_requests() {
    let s = setup();
    let pkg = s._tmp.path().join("old");
    std::fs::create_dir_all(pkg.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), pkg.join("dist/plugin.wasm")).unwrap();
    let manifest = std::fs::read_to_string(fixture().join("plugin.toml")).unwrap();
    let manifest = manifest.replace("id = \"net-start\"", "id = \"net-start-old\"").replace("^1.25", "^1.24");
    std::fs::write(pkg.join("plugin.toml"), manifest).unwrap();
    s.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    s.host.set_capability("net-start-old", "net:127.0.0.1", true).unwrap();
    let inv = Invocation { client: Some("main".into()), ..Default::default() };
    let err = s.host.run_command("net-start-old", "start", Some("http://127.0.0.1:1/"), inv).unwrap_err();
    assert!(err.message.contains("net.start") && err.message.contains("1.25"), "{err:?}");
}
