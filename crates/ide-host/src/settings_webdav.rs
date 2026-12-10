//! The WebDAV collection Settings Sync keeps the IDE settings in: one file per category,
//! read with GET and written with PUT under `If-Match` (ETag) so a file another computer
//! changed is never overwritten blindly. Only the files Settings Sync owns are touched.
//! Without a repository's history, the merge base is the snapshot of the last sync, kept
//! in `dir` beside the identity it belongs to.

use ide_core::error::ErrorKind;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Longest a single request may take.
const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
const IDENTITY_FILE: &str = "identity.json";
const BASE_DIR: &str = "base";

pub struct WebdavStore {
    dir: PathBuf,
    /// The collection URL, with a trailing slash; a file's URL is this plus its name.
    url: String,
    username: String,
    password: Option<String>,
}

/// What the collection holds: the files' text and their ETags (the version a PUT must match).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WebdavRemote {
    pub files: BTreeMap<String, String>,
    pub etags: BTreeMap<String, String>,
}

/// The collection and user the base snapshot belongs to; another pair starts over.
#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Identity {
    url: String,
    username: String,
}

fn net_err(e: reqwest::Error) -> IdeError {
    IdeError::invalid(format!("the WebDAV server did not answer: {e}"))
}

fn http_err(what: &str, status: u16) -> IdeError {
    if status == 401 || status == 403 {
        IdeError::invalid(format!("WebDAV sign-in failed (HTTP {status}): check the username and password"))
    } else {
        IdeError::invalid(format!("WebDAV {what}: HTTP {status}"))
    }
}

impl WebdavStore {
    /// The store of `url` in `dir`, created on first use and started over for another
    /// collection or user (the base snapshot would be another repository's).
    pub fn open(dir: &Path, url: &str, username: &str, password: Option<String>) -> IdeResult<Self> {
        let mut url = url.trim().to_owned();
        if !url.ends_with('/') {
            url.push('/');
        }
        let identity = Identity { url: url.clone(), username: username.to_owned() };
        if dir.exists() {
            let same = std::fs::read_to_string(dir.join(IDENTITY_FILE))
                .ok()
                .and_then(|text| serde_json::from_str::<Identity>(&text).ok())
                .is_some_and(|old| old == identity);
            if !same {
                std::fs::remove_dir_all(dir)?;
            }
        }
        std::fs::create_dir_all(dir)?;
        let text = serde_json::to_string(&identity).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(&dir.join(IDENTITY_FILE), text.as_bytes())?;
        Ok(Self { dir: dir.to_path_buf(), url, username: username.to_owned(), password })
    }

    fn client(&self) -> IdeResult<reqwest::Client> {
        ide_http::client::shared()
    }

    fn request(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let builder = builder.timeout(NETWORK_TIMEOUT);
        if self.username.is_empty() { builder } else { builder.basic_auth(&self.username, self.password.as_deref()) }
    }

    fn file_url(&self, name: &str) -> String {
        format!("{}{name}", self.url)
    }

    /// Reads the named files the collection has; a missing file (or collection) is absent,
    /// not an error. Each present file's ETag is the version a later PUT must match.
    pub fn fetch(&self, names: &[String]) -> IdeResult<WebdavRemote> {
        crate::plugins::net_runtime().block_on(async {
            let client = self.client()?;
            let mut out = WebdavRemote::default();
            for name in names {
                let resp = self.request(client.get(self.file_url(name))).send().await.map_err(net_err)?;
                let status = resp.status().as_u16();
                match status {
                    200 => {
                        let etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_owned);
                        let text = resp.text().await.map_err(net_err)?;
                        out.files.insert(name.clone(), text);
                        if let Some(etag) = etag {
                            out.etags.insert(name.clone(), etag);
                        }
                    }
                    404 => {}
                    _ => return Err(http_err(&format!("GET {name}"), status)),
                }
            }
            Ok(out)
        })
    }

    /// The files of the last sync: the base of the next three-way merge. `None` until this
    /// store synced once with its current collection and user.
    pub fn base(&self) -> Option<BTreeMap<String, String>> {
        let mut out = BTreeMap::new();
        for entry in std::fs::read_dir(self.dir.join(BASE_DIR)).ok()?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            out.insert(name, std::fs::read_to_string(entry.path()).ok()?);
        }
        Some(out)
    }

    /// Writes the files that differ from `remote`, each under its ETag (`If-Match`), a new
    /// file under `If-None-Match: *`. A file that moved on since the fetch is an `OutOfSync`
    /// error, never an overwrite; the caller fetches and merges again. A missing collection
    /// is created. On success the written files become the merge base.
    pub fn publish(&self, remote: &WebdavRemote, files: &BTreeMap<String, String>) -> IdeResult<()> {
        crate::plugins::net_runtime().block_on(async {
            let client = self.client()?;
            for (name, text) in files {
                if remote.files.get(name) == Some(text) {
                    continue;
                }
                let put = || {
                    let mut req = client.put(self.file_url(name)).body(text.clone());
                    if let Some(etag) = remote.etags.get(name) {
                        req = req.header("If-Match", etag);
                    } else if !remote.files.contains_key(name) {
                        req = req.header("If-None-Match", "*");
                    }
                    self.request(req)
                };
                let mut resp = put().send().await.map_err(net_err)?;
                let mut status = resp.status().as_u16();
                if status == 404 || status == 409 {
                    self.mkcol(&client).await?;
                    resp = put().send().await.map_err(net_err)?;
                    status = resp.status().as_u16();
                }
                match status {
                    200 | 201 | 204 => {}
                    412 => {
                        return Err(IdeError::new(
                            ErrorKind::OutOfSync,
                            "the settings collection changed on another computer",
                        ));
                    }
                    _ => return Err(http_err(&format!("PUT {name}"), status)),
                }
            }
            Ok(())
        })?;
        self.mark_synced(files)
    }

    async fn mkcol(&self, client: &reqwest::Client) -> IdeResult<()> {
        let method = reqwest::Method::from_bytes(b"MKCOL").map_err(|e| IdeError::internal(e.to_string()))?;
        let resp = self.request(client.request(method, &self.url)).send().await.map_err(net_err)?;
        match resp.status().as_u16() {
            // 405: the collection already exists (another computer created it).
            201 | 405 => Ok(()),
            409 => {
                Err(IdeError::invalid("the WebDAV parent directory does not exist; create it or use a shallower path"))
            }
            s => Err(http_err("MKCOL", s)),
        }
    }

    /// Records `files` as the merge base without writing anything to the collection.
    pub fn mark_synced(&self, files: &BTreeMap<String, String>) -> IdeResult<()> {
        let dir = self.dir.join(BASE_DIR);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        for (name, text) in files {
            ide_vfs::write_atomic(&dir.join(name), text.as_bytes())?;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod testing {
    //! A minimal WebDAV server: GET/PUT with ETags and If-Match/If-None-Match, MKCOL, Basic auth.
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    pub struct State {
        pub collection: bool,
        pub files: HashMap<String, (String, String)>,
        pub auth: Option<(String, String)>,
        version: u64,
    }

    pub struct Server {
        pub url: String,
        pub state: Arc<Mutex<State>>,
    }

    impl Server {
        pub async fn start(collection: bool, auth: Option<(&str, &str)>) -> Self {
            use http_body_util::{BodyExt, Full};
            use hyper::body::Bytes;
            use hyper::{Request, Response, StatusCode};

            let state = Arc::new(Mutex::new(State {
                collection,
                files: HashMap::new(),
                auth: auth.map(|(u, p)| (u.to_owned(), p.to_owned())),
                version: 0,
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/dav/", listener.local_addr().unwrap());
            tokio::spawn({
                let state = state.clone();
                async move {
                    loop {
                        let Ok((stream, _)) = listener.accept().await else { return };
                        let state = state.clone();
                        tokio::spawn(async move {
                            let io = hyper_util::rt::TokioIo::new(stream);
                            let service = hyper::service::service_fn(move |req: Request<hyper::body::Incoming>| {
                                let state = state.clone();
                                async move {
                                    let (parts, body) = req.into_parts();
                                    let body = body.collect().await.unwrap().to_bytes();
                                    let reply = |status: StatusCode, etag: Option<String>, body: String| {
                                        let mut b = Response::builder().status(status);
                                        if let Some(etag) = etag {
                                            b = b.header("ETag", etag);
                                        }
                                        b.body(Full::new(Bytes::from(body))).unwrap()
                                    };
                                    let mut s = state.lock().unwrap();
                                    if let Some((user, pass)) = &s.auth {
                                        use base64::Engine;
                                        let want = format!(
                                            "Basic {}",
                                            base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"))
                                        );
                                        if parts.headers.get("authorization").and_then(|v| v.to_str().ok())
                                            != Some(&want)
                                        {
                                            return Ok::<_, std::convert::Infallible>(reply(
                                                StatusCode::UNAUTHORIZED,
                                                None,
                                                String::new(),
                                            ));
                                        }
                                    }
                                    let path = parts.uri.path();
                                    if parts.method == hyper::Method::from_bytes(b"MKCOL").unwrap() {
                                        if path != "/dav/" {
                                            return Ok(reply(StatusCode::NOT_FOUND, None, String::new()));
                                        }
                                        if s.collection {
                                            return Ok(reply(StatusCode::METHOD_NOT_ALLOWED, None, String::new()));
                                        }
                                        s.collection = true;
                                        return Ok(reply(StatusCode::CREATED, None, String::new()));
                                    }
                                    let Some(name) = path.strip_prefix("/dav/") else {
                                        return Ok(reply(StatusCode::NOT_FOUND, None, String::new()));
                                    };
                                    match parts.method {
                                        hyper::Method::GET => match (s.collection, s.files.get(name)) {
                                            (true, Some((text, etag))) => {
                                                Ok(reply(StatusCode::OK, Some(etag.clone()), text.clone()))
                                            }
                                            _ => Ok(reply(StatusCode::NOT_FOUND, None, String::new())),
                                        },
                                        hyper::Method::PUT => {
                                            if !s.collection {
                                                return Ok(reply(StatusCode::CONFLICT, None, String::new()));
                                            }
                                            let current = s.files.get(name).map(|(_, etag)| etag.clone());
                                            let header = |n: &str| {
                                                parts.headers.get(n).and_then(|v| v.to_str().ok()).map(str::to_owned)
                                            };
                                            if let Some(want) = header("if-match")
                                                && current.as_deref() != Some(want.as_str())
                                            {
                                                return Ok(reply(StatusCode::PRECONDITION_FAILED, None, String::new()));
                                            }
                                            if header("if-none-match").as_deref() == Some("*") && current.is_some() {
                                                return Ok(reply(StatusCode::PRECONDITION_FAILED, None, String::new()));
                                            }
                                            s.version += 1;
                                            let etag = format!("\"v{}\"", s.version);
                                            s.files.insert(
                                                name.to_owned(),
                                                (String::from_utf8(body.to_vec()).unwrap(), etag.clone()),
                                            );
                                            Ok(reply(StatusCode::NO_CONTENT, Some(etag), String::new()))
                                        }
                                        _ => Ok(reply(StatusCode::METHOD_NOT_ALLOWED, None, String::new())),
                                    }
                                }
                            });
                            let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, service).await;
                        });
                    }
                }
            });
            Server { url, state }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use testing::Server;

    fn names() -> Vec<String> {
        vec!["editor.json".into(), "keymaps.json".into()]
    }

    fn files(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn publishes_reads_back_and_detects_a_changed_file() {
        let server = Server::start(true, None).await;
        let tmp = tempfile::tempdir().unwrap();
        let a = WebdavStore::open(&tmp.path().join("a"), &server.url, "", None).unwrap();
        let b = WebdavStore::open(&tmp.path().join("b"), &server.url, "", None).unwrap();

        let empty = tokio::task::spawn_blocking({
            let a = clone_store(&a);
            move || a.fetch(&names()).unwrap()
        })
        .await
        .unwrap();
        assert_eq!(empty, WebdavRemote::default());

        let editor = files(&[("editor.json", "{\"fontSize\": 14}\n")]);
        tokio::task::spawn_blocking({
            let a = clone_store(&a);
            let editor = editor.clone();
            let empty = empty.clone();
            move || a.publish(&empty, &editor).unwrap()
        })
        .await
        .unwrap();

        let seen = tokio::task::spawn_blocking({
            let b = clone_store(&b);
            move || b.fetch(&names()).unwrap()
        })
        .await
        .unwrap();
        assert_eq!(seen.files, editor);

        // B changes another file; A's stale ETag for editor.json must not overwrite it blindly.
        let keymaps = files(&[("keymaps.json", "{}\n")]);
        tokio::task::spawn_blocking({
            let b = clone_store(&b);
            let seen = seen.clone();
            let keymaps = keymaps.clone();
            move || b.publish(&seen, &keymaps).unwrap()
        })
        .await
        .unwrap();
        let stale = tokio::task::spawn_blocking({
            let a = clone_store(&a);
            let editor = editor.clone();
            move || {
                // A still believes `empty` is the state of the collection.
                a.publish(&empty, &editor).err().unwrap()
            }
        })
        .await
        .unwrap();
        assert_eq!(stale.kind, ErrorKind::OutOfSync);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn base_snapshot_is_the_last_sync_and_resets_for_another_url() {
        let server = Server::start(true, None).await;
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("a");
        let a = WebdavStore::open(&dir, &server.url, "", None).unwrap();
        assert_eq!(a.base(), None);
        let editor = files(&[("editor.json", "{\"fontSize\": 14}\n")]);
        tokio::task::spawn_blocking({
            let a = clone_store(&a);
            let editor = editor.clone();
            move || {
                let remote = a.fetch(&names()).unwrap();
                a.publish(&remote, &editor).unwrap();
            }
        })
        .await
        .unwrap();
        assert_eq!(a.base(), Some(editor));

        let other = Server::start(true, None).await;
        let a2 = WebdavStore::open(&dir, &other.url, "", None).unwrap();
        assert_eq!(a2.base(), None, "another collection starts over");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn creates_the_collection_when_missing() {
        let server = Server::start(false, None).await;
        let tmp = tempfile::tempdir().unwrap();
        let a = WebdavStore::open(&tmp.path().join("a"), &server.url, "", None).unwrap();
        let editor = files(&[("editor.json", "{}\n")]);
        tokio::task::spawn_blocking({
            let a = clone_store(&a);
            move || {
                let remote = a.fetch(&names()).unwrap();
                assert_eq!(remote, WebdavRemote::default());
                a.publish(&remote, &editor).unwrap();
                assert_eq!(a.fetch(&names()).unwrap().files, editor);
            }
        })
        .await
        .unwrap();
        assert!(server.state.lock().unwrap().collection);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_wrong_password_is_an_auth_error_not_a_conflict() {
        let server = Server::start(true, Some(("user@example.com", "right"))).await;
        let tmp = tempfile::tempdir().unwrap();
        let wrong =
            WebdavStore::open(&tmp.path().join("a"), &server.url, "user@example.com", Some("wrong".into())).unwrap();
        let err = tokio::task::spawn_blocking(move || wrong.fetch(&names()).err().unwrap()).await.unwrap();
        assert_ne!(err.kind, ErrorKind::OutOfSync);

        let right =
            WebdavStore::open(&tmp.path().join("b"), &server.url, "user@example.com", Some("right".into())).unwrap();
        tokio::task::spawn_blocking(move || right.fetch(&names()).unwrap()).await.unwrap();
    }

    fn clone_store(s: &WebdavStore) -> WebdavStore {
        WebdavStore {
            dir: s.dir.clone(),
            url: s.url.clone(),
            username: s.username.clone(),
            password: s.password.clone(),
        }
    }
}
