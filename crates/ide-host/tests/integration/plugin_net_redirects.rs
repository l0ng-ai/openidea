//! `net.*-with-options` (API 1.28): with `follow-redirects` off, `fetch`, `fetch-stream` and
//! `start` return the first `3xx` and contact nothing else; the default still follows.
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Invocation, Limits};
use parking_lot::Mutex;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const ID: &str = "net-redirects";
const KINDS: [&str; 3] = ["fetch", "fetch-stream", "start"];

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/net-redirects")
}

struct Setup {
    tmp: tempfile::TempDir,
    host: PluginHost,
}

fn setup() -> Setup {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let host = PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    host.load_all();
    host.startup_finished();
    host.install_from_dir(&fixture(), &Consent::default()).unwrap();
    host.set_capability(ID, "net:127.0.0.1", true).unwrap();
    Setup { tmp, host }
}

impl Setup {
    fn run(&self, plugin: &str, command: &str, arg: &str) -> Result<Option<String>, String> {
        let inv = Invocation { client: Some("main".into()), ..Default::default() };
        self.host.run_command(plugin, command, Some(arg), inv).map_err(|e| e.message)
    }

    /// The outcome of a request sent with `kind`: `status|location|body`.
    fn send(&self, kind: &str, arg: &str) -> String {
        if let Some(outcome) = self.run(ID, kind, arg).unwrap() {
            return outcome;
        }
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(outcome) = self.run(ID, "poll", "").unwrap() {
                return outcome;
            }
            assert!(Instant::now() < until, "{kind} {arg} never finished");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// A local HTTP server recording each request as `METHOD /path body`. `/<status>` redirects to
/// `location`, `/echo` redirects to a URL holding the request's body, anything else is a `200`.
fn server(location: &str) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let (log, location) = (seen.clone(), location.to_owned());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            // A connection without a request still counts as contact.
            let _ = reader.read_line(&mut first);
            let mut length = 0;
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                line.clear();
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let body = String::from_utf8(body).unwrap();
            let target = first.rsplit_once(' ').map_or("", |(target, _)| target);
            log.lock().push(format!("{target} {body}").trim_end().to_owned());
            let path = target.split_once(" /").map_or("", |(_, path)| path);
            let (status, location, reply) = match path {
                "echo" => (307, format!("/landed?{body}"), body.as_str()),
                path => match path.parse() {
                    Ok(status) => (status, location.clone(), "moved"),
                    Err(_) => (200, String::new(), "landed"),
                },
            };
            let location = if status == 200 { String::new() } else { format!("Location: {location}\r\n") };
            let _ = write!(
                stream,
                "HTTP/1.1 {status} Status\r\n{location}Content-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            );
        }
    });
    (url, seen)
}

#[test]
fn a_request_that_does_not_follow_redirects_is_sent_once() {
    let s = setup();
    let (elsewhere, contacted) = server("");
    for location in ["/landed".to_owned(), format!("{elsewhere}/landed")] {
        let (url, seen) = server(&location);
        for kind in KINDS {
            for (method, body) in [("GET", ""), ("POST", " data")] {
                for status in [301, 302, 303, 307, 308] {
                    let outcome = s.send(kind, &format!("stop {method} {url}/{status}{body}"));
                    assert_eq!(outcome, format!("{status}|{location}|moved"), "{kind} {method}");
                    let requests = std::mem::take(&mut *seen.lock());
                    assert_eq!(requests, [format!("{method} /{status}{body}")], "{kind}");
                }
            }
        }
    }
    assert!(contacted.lock().is_empty(), "the other origin was contacted: {:?}", contacted.lock());
}

#[test]
fn redirects_are_followed_by_default() {
    let s = setup();
    let (url, seen) = server("/landed");
    for kind in KINDS {
        for mode in ["default", "follow"] {
            for (request, followed) in [
                ("GET {url}/302", ["GET /302", "GET /landed"]),
                ("POST {url}/303 data", ["POST /303 data", "GET /landed"]),
                ("POST {url}/307 data", ["POST /307 data", "POST /landed data"]),
                ("POST {url}/308 data", ["POST /308 data", "POST /landed data"]),
            ] {
                let outcome = s.send(kind, &format!("{mode} {}", request.replace("{url}", &url)));
                assert_eq!(outcome, "200||landed", "{kind} {mode} {request}");
                assert_eq!(std::mem::take(&mut *seen.lock()), followed, "{kind} {mode}");
            }
        }
    }
}

#[test]
fn a_returned_redirect_does_not_expose_the_secrets_it_echoes() {
    let s = setup();
    s.host.set_capability(ID, "secrets", true).unwrap();
    s.host.set_secret(ID, "token", Some("s3cret-token")).unwrap();
    let (url, seen) = server("");
    for kind in KINDS {
        let outcome = s.send(kind, &format!("stop POST {url}/echo {{{{secret:token}}}}"));
        assert_eq!(outcome, "307|/landed?{{secret:token}}|{{secret:token}}", "{kind}");
        assert_eq!(std::mem::take(&mut *seen.lock()), ["POST /echo s3cret-token"], "{kind}");
    }
}

#[test]
fn request_options_need_api_1_28() {
    let s = setup();
    let pkg = s.tmp.path().join("old");
    std::fs::create_dir_all(pkg.join("dist")).unwrap();
    std::fs::copy(fixture().join("dist/plugin.wasm"), pkg.join("dist/plugin.wasm")).unwrap();
    let manifest = std::fs::read_to_string(fixture().join("plugin.toml")).unwrap();
    let manifest = manifest.replace("id = \"net-redirects\"", "id = \"net-redirects-old\"").replace("^1.28", "^1.27");
    std::fs::write(pkg.join("plugin.toml"), manifest).unwrap();
    s.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    s.host.set_capability("net-redirects-old", "net:127.0.0.1", true).unwrap();
    let (url, seen) = server("/landed");
    for (kind, function) in KINDS.into_iter().zip(["net.fetch", "net.fetch-stream", "net.start"]) {
        let err = s.run("net-redirects-old", kind, &format!("stop GET {url}/302")).unwrap_err();
        assert!(err.contains(&format!("{function}-with-options")) && err.contains("1.28"), "{err}");
    }
    assert!(seen.lock().is_empty(), "nothing connected");
}
