//! HTTP Client commands shared by the desktop shell's IPC commands and the remote server: a remote
//! window sends its requests from the project host and keeps their history there.
use crate::Host;
use crate::ops::Channel;
use ide_command::command;
use ide_core::{CancellationToken, IdeResult, IpcPath, Location, RequestId};
use ide_http::{
    EnvSearch, HistoryEntry, HttpCookie, HttpEnvironmentSource, HttpExchange, HttpRequestBlock, HttpSignInAnswer,
    HttpStreamEvent,
};
use std::path::{Path, PathBuf};

use super::blocking;

struct EnvContext {
    project_root: Option<PathBuf>,
    mount_root: Option<PathBuf>,
}

/// Bounding roots for `file`: the open project root, plus the containing scratch mount
/// (`<data>/scratches`) or attached content root when `file` lives inside one outside the project.
fn env_context(host: &Host, window: &str, file: Option<&Path>) -> EnvContext {
    let project = host.project(window).ok();
    let project_root = project.as_ref().map(|p| p.root.clone());
    let Some(file) = file else {
        return EnvContext { project_root, mount_root: None };
    };
    let scratches = host.data_dir.join("scratches");
    if ide_http::env::contains_file(&scratches, file) {
        return EnvContext { project_root, mount_root: Some(scratches) };
    }
    if project_root.as_deref().is_some_and(|root| ide_http::env::contains_file(root, file)) {
        return EnvContext { project_root, mount_root: None };
    }
    let mount_root = project
        .as_ref()
        .filter(|p| p.is_trusted())
        .into_iter()
        .flat_map(|p| p.content_roots())
        .filter(|root| ide_http::env::contains_file(root, file))
        .max_by_key(|root| root.components().count());
    EnvContext { project_root, mount_root }
}

/// Environment sources discovered for `path` (from its folder up to the containing scratch mount
/// or project root), ordered nearest first.
#[command(trust = trusted)]
pub async fn http_environment_sources(
    host: &Host,
    window: &str,
    path: Option<IpcPath>,
) -> IdeResult<Vec<HttpEnvironmentSource>> {
    let ctx = env_context(host, window, path.as_deref());
    blocking(move || {
        Ok(ide_http::environment_sources(
            path.as_deref(),
            EnvSearch {
                project_root: ctx.project_root.as_deref(),
                mount_root: ctx.mount_root.as_deref(),
                env_dir: None,
            },
        ))
    })
    .await
}

/// Environment names from the `http-client(.private).env.json` files that apply to `path`.
#[command(trust = trusted)]
pub async fn http_environments(
    host: &Host,
    window: &str,
    path: Option<IpcPath>,
    #[default] env_dir: Option<IpcPath>,
) -> IdeResult<Vec<String>> {
    let ctx = env_context(host, window, path.as_deref());
    blocking(move || {
        ide_http::environments_for(
            path.as_deref(),
            EnvSearch {
                project_root: ctx.project_root.as_deref(),
                mount_root: ctx.mount_root.as_deref(),
                env_dir: env_dir.as_deref(),
            },
        )
    })
    .await
}

/// Sends request `index` of `text` (the editor buffer of `path`) and records
/// the exchange in the response history. Cancel with `cancel_request(request)`.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn http_execute(
    host: &Host,
    window: &str,
    request: RequestId,
    path: Option<IpcPath>,
    text: String,
    index: u32,
    env: Option<String>,
    env_path: Option<IpcPath>,
    overrides: Vec<(String, String)>,
    #[default] env_dir: Option<IpcPath>,
) -> IdeResult<HttpExchange> {
    execute_http(host, window, request, path, text, index, env, env_path, overrides, env_dir, None).await
}

/// Sends request `index` of `text`, streaming response headers and body chunks over `on_event`
/// as they arrive, and records the exchange in the response history. Cancelling after headers
/// arrive keeps the partial response in history.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn http_execute_stream(
    host: &Host,
    window: &str,
    request: RequestId,
    path: Option<IpcPath>,
    text: String,
    index: u32,
    env: Option<String>,
    env_path: Option<IpcPath>,
    overrides: Vec<(String, String)>,
    #[default] env_dir: Option<IpcPath>,
    on_event: Channel<HttpStreamEvent>,
) -> IdeResult<HttpExchange> {
    execute_http(host, window, request, path, text, index, env, env_path, overrides, env_dir, Some(on_event)).await
}

#[allow(clippy::too_many_arguments)]
async fn execute_http(
    host: &Host,
    window: &str,
    request: RequestId,
    path: Option<IpcPath>,
    text: String,
    index: u32,
    env: Option<String>,
    env_path: Option<IpcPath>,
    overrides: Vec<(String, String)>,
    env_dir: Option<IpcPath>,
    on_event: Option<Channel<HttpStreamEvent>>,
) -> IdeResult<HttpExchange> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let root = project.root.clone();
    let ctx = env_context(host, window, env_path.as_deref().or(path.as_deref()));
    let globals = project.http_globals.lock().clone();
    let path_prepare = path.clone();
    let env_path_prepare = env_path;
    let env_dir_prepare = env_dir;
    let overrides_prepare = overrides;
    let globals_prepare = globals.clone();
    let cancel_prepare = cancel.clone();
    let cookies = project.http_cookies.clone();
    let cookies_prepare = cookies.clone();
    let auth = project.http_auth.clone();
    let auth_prepare = auth.clone();
    // Only a window that follows the request can open the browser.
    let show_sign_in = on_event.clone().map(|channel| {
        move |sign_in| {
            let _ = channel.send(HttpStreamEvent::SignIn(sign_in));
        }
    });
    let runtime = tokio::runtime::Handle::current();
    let history = project.http_history.clone();
    let history_dir = history.dir().to_path_buf();
    // Scripts run on the blocking pool. The globals lock is not held across the send.
    let result = async {
        let (prepared, configurations, tokens) = blocking(move || {
            let input = ide_http::RunInput {
                text: &text,
                index,
                file: path_prepare.as_deref(),
                root: Some(&root),
                env: env.as_deref(),
                overrides: &overrides_prepare,
                env_file: env_path_prepare.as_deref(),
                env_mount: ctx.mount_root.as_deref(),
                env_dir: env_dir_prepare.as_deref(),
                cookies: Some(&cookies_prepare),
                auth: None,
            };
            let configurations = ide_http::auth::plan(&input, &globals_prepare, &cancel_prepare)?;
            let show = show_sign_in.as_ref().map(|show| show as ide_http::auth::ShowSignIn<'_>);
            let tokens = runtime.block_on(auth_prepare.acquire(&configurations, show, &cancel_prepare))?;
            let input = ide_http::RunInput { auth: Some(&tokens), ..input };
            let prepared = ide_http::prepare_run(&input, &globals_prepare, &cancel_prepare)?;
            Ok((prepared, configurations, tokens))
        })
        .await?;
        let result = match on_event {
            Some(channel) => {
                ide_http::execute_prepared_stream(
                    prepared,
                    path.as_deref(),
                    &globals,
                    Some(cookies),
                    Some(&history_dir),
                    &cancel,
                    move |e| {
                        let _ = channel.send(e);
                    },
                )
                .await
            }
            None => {
                ide_http::execute_prepared_with_history(
                    prepared,
                    path.as_deref(),
                    &globals,
                    Some(cookies),
                    &history_dir,
                    &cancel,
                )
                .await
            }
        };
        if let Ok((exchange, _)) = &result {
            auth.forget_refused(&configurations, &tokens, exchange.response.as_ref());
        }
        result
    }
    .await;
    host.end_request(request);
    let (exchange, delta) = result?;
    delta.apply(&mut project.http_globals.lock());
    let saved = exchange.clone();
    if let Err(e) = blocking(move || history.add(&saved)).await {
        tracing::warn!("http history: {}", e.message);
    }
    Ok(exchange)
}

/// What came of the sign-in `state` that [`HttpStreamEvent::SignIn`] asked the window for.
#[command(trust = trusted)]
pub async fn http_sign_in_answer(host: &Host, window: &str, state: String, answer: HttpSignInAnswer) -> IdeResult<()> {
    host.project(window)?.http_auth.answer(&state, answer)
}

/// Saves the raw response body of history entry `id` to `target` (chosen via the save dialog).
/// Returns the number of bytes written.
#[command(trust = trusted)]
pub async fn http_save_response(host: &Host, window: &str, id: String, target: IpcPath) -> IdeResult<f64> {
    let history = host.project(window)?.http_history.clone();
    blocking(move || history.save_response(&id, &target).map(|bytes| bytes as f64)).await
}

#[command(trust = trusted)]
pub async fn http_history(host: &Host, window: &str) -> IdeResult<Vec<HistoryEntry>> {
    let history = host.project(window)?.http_history.clone();
    blocking(move || Ok(history.list())).await
}

#[command(trust = trusted)]
pub async fn http_history_get(host: &Host, window: &str, id: String) -> IdeResult<HttpExchange> {
    let history = host.project(window)?.http_history.clone();
    blocking(move || history.get(&id)).await
}

#[command(trust = trusted)]
pub async fn http_history_clear(host: &Host, window: &str) -> IdeResult<()> {
    let history = host.project(window)?.http_history.clone();
    blocking(move || history.clear()).await
}

/// The project's cookie jar: cookies kept between requests, oldest first.
#[command(trust = trusted)]
pub async fn http_cookies(host: &Host, window: &str) -> IdeResult<Vec<HttpCookie>> {
    let cookies = host.project(window)?.http_cookies.clone();
    blocking(move || Ok(cookies.list())).await
}

/// Deletes the cookie `name` of `domain` and `path` from the project's cookie jar.
#[command(trust = trusted)]
pub async fn http_cookie_delete(
    host: &Host,
    window: &str,
    name: String,
    domain: String,
    path: String,
) -> IdeResult<()> {
    let cookies = host.project(window)?.http_cookies.clone();
    blocking(move || cookies.remove(&name, &domain, &path)).await
}

#[command(trust = trusted)]
pub async fn http_cookies_clear(host: &Host, window: &str) -> IdeResult<()> {
    let cookies = host.project(window)?.http_cookies.clone();
    blocking(move || cookies.clear()).await
}

/// Convert to cURL and Copy: request `index` of `text` (the editor buffer of `path`), with
/// the variables of `env` substituted, as a cURL command.
#[command(trust = trusted)]
pub async fn http_curl(
    host: &Host,
    window: &str,
    path: Option<IpcPath>,
    text: String,
    index: u32,
    env: Option<String>,
    #[default] env_dir: Option<IpcPath>,
) -> IdeResult<String> {
    let ctx = env_context(host, window, path.as_deref());
    let project = host.project(window).ok();
    let globals = project.as_ref().map(|p| p.http_globals.lock().clone()).unwrap_or_default();
    let auth = project.as_ref().map(|p| p.http_auth.clone()).unwrap_or_default();
    let cookies = project.map(|p| p.http_cookies.clone());
    blocking(move || {
        let input = ide_http::RunInput {
            text: &text,
            index,
            file: path.as_deref(),
            root: ctx.project_root.as_deref(),
            env: env.as_deref(),
            overrides: &[],
            env_file: None,
            env_mount: ctx.mount_root.as_deref(),
            env_dir: env_dir.as_deref(),
            cookies: cookies.as_ref(),
            auth: None,
        };
        // Copying neither signs in nor sends a client secret.
        let tokens = auth.cached(&ide_http::auth::plan(&input, &globals, &CancellationToken::new())?)?;
        ide_http::curl(&ide_http::RunInput { auth: Some(&tokens), ..input }, &globals)
    })
    .await
}

/// The environment file for the request file `path` (`is_private`: the private one): the nearest
/// existing one, else a new one next to it (or in `env_dir` when selected).
#[command(trust = trusted)]
pub async fn http_environment_file(
    host: &Host,
    window: &str,
    path: IpcPath,
    is_private: bool,
    #[default] env_dir: Option<IpcPath>,
) -> IdeResult<IpcPath> {
    let ctx = env_context(host, window, Some(path.as_ref()));
    blocking(move || {
        ide_http::env::environment_file_for(
            &path,
            EnvSearch {
                project_root: ctx.project_root.as_deref(),
                mount_root: ctx.mount_root.as_deref(),
                env_dir: env_dir.as_deref(),
            },
            is_private,
        )
        .map(IpcPath::from)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};
    use ide_core::RequestId;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pre_request_and_handler_deltas_apply_to_http_globals() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
        });
        let text = format!(
            "< {{%\nclient.global.set(\"fromPre\", \"1\");\n%}}\nGET http://{addr}/\n\n> {{%\nclient.global.set(\"fromHandler\", \"1\");\n%}}\n"
        );
        let file = root.join("api.http");
        std::fs::write(&file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(file.as_path().into()),
            text,
            0,
            None,
            None,
            vec![],
            None,
        )
        .await
        .unwrap();
        assert_eq!(exchange.response.as_ref().map(|response| response.status), Some(200));
        let globals = host.project("main").unwrap().http_globals.lock().clone();
        assert_eq!(globals.get("fromPre").map(String::as_str), Some("1"));
        assert_eq!(globals.get("fromHandler").map(String::as_str), Some("1"));
    }

    /// Answers each connection with the next of `answers` (status, body); the count of connections.
    async fn answering(answers: Vec<(u16, String)>) -> (std::net::SocketAddr, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let seen = count.clone();
        tokio::spawn(async move {
            for (status, body) in answers {
                let (mut socket, _) = listener.accept().await.unwrap();
                seen.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let head =
                    format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = socket.write_all(format!("{head}{body}").as_bytes()).await;
            }
        });
        (addr, count)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_oauth_token_is_kept_until_the_server_refuses_it() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let token = |name: &str| (200, format!(r#"{{"access_token":"{name}","expires_in":3600}}"#));
        let (auth, fetched) = answering(vec![token("first"), token("second")]).await;
        let (api, _) = answering([200, 401, 200].map(|status| (status, String::new())).to_vec()).await;
        let environment = serde_json::json!({ "dev": { "Security": { "Auth": { "api": {
            "Type": "OAuth2",
            "Grant Type": "Client Credentials",
            "Token URL": format!("http://{auth}/token"),
            "Client ID": "id",
            "Client Secret": "secret",
        } } } } });
        std::fs::write(root.join("http-client.env.json"), environment.to_string()).unwrap();
        let text = format!("GET http://{api}/\nAuthorization: Bearer {{{{$auth.token(\"api\")}}}}\n");
        let file: IpcPath = root.join("api.http").into();
        std::fs::write(&*file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let env = || Some("dev".to_owned());

        // Copying does not ask for a token.
        let error = http_curl(&host, "main", Some(file.clone()), text.clone(), 0, env(), None).await.unwrap_err();
        assert!(error.message.contains("send the request first"), "{}", error.message);
        assert_eq!(fetched.load(Ordering::SeqCst), 0);

        for (sent, connections) in [("first", 1), ("first", 1), ("second", 2)] {
            let (path, text) = (Some(file.clone()), text.clone());
            let exchange =
                http_execute(&host, "main", RequestId::next(), path, text, 0, env(), None, vec![], None).await.unwrap();
            let headers = &exchange.request.headers;
            assert!(headers.contains(&("Authorization".to_owned(), format!("Bearer {sent}"))), "{headers:?}");
            assert_eq!(fetched.load(Ordering::SeqCst), connections);
        }
        let curl = http_curl(&host, "main", Some(file), text, 0, env(), None).await.unwrap();
        assert!(curl.contains("Bearer second"), "{curl}");
        assert_eq!(fetched.load(Ordering::SeqCst), 2);
        // The token requests are not in the history: they hold the client's secret.
        assert_eq!(host.project("main").unwrap().http_history.list().len(), 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_window_signs_in_before_the_request_is_sent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let (auth, fetched) = answering(vec![(200, r#"{"access_token":"t1"}"#.to_owned())]).await;
        let (api, called) = answering(vec![(200, String::new())]).await;
        let environment = serde_json::json!({ "dev": { "Security": { "Auth": { "api": {
            "Grant Type": "Authorization Code",
            "Auth URL": "https://auth.test/authorize",
            "Token URL": format!("http://{auth}/token"),
            "Client ID": "id",
        } } } } });
        std::fs::write(root.join("http-client.env.json"), environment.to_string()).unwrap();
        let text = format!("GET http://{api}/\nAuthorization: Bearer {{{{$auth.token(\"api\")}}}}\n");
        let file: IpcPath = root.join("api.http").into();
        std::fs::write(&*file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let env = || Some("dev".to_owned());

        // Nothing follows this run, so nobody would open the page.
        let (path, copy) = (Some(file.clone()), text.clone());
        let error =
            http_execute(&host, "main", RequestId::next(), path, copy, 0, env(), None, vec![], None).await.unwrap_err();
        assert!(error.message.contains("sign in first"), "{}", error.message);

        let (shown, mut sign_ins) = tokio::sync::mpsc::unbounded_channel();
        let channel = Channel::new(move |event| {
            if let HttpStreamEvent::SignIn(sign_in) = event {
                let _ = shown.send(sign_in);
            }
        });
        let run = http_execute_stream(
            &host,
            "main",
            RequestId::next(),
            Some(file),
            text,
            0,
            env(),
            None,
            vec![],
            None,
            channel,
        );
        let user = async {
            let sign_in = sign_ins.recv().await.unwrap();
            assert_eq!((fetched.load(Ordering::SeqCst), called.load(Ordering::SeqCst)), (0, 0));
            let answer = HttpSignInAnswer::Returned {
                redirect_uri: "http://127.0.0.1:1/callback".into(),
                query: format!("code=c&state={}", sign_in.state),
            };
            http_sign_in_answer(&host, "main", sign_in.state, answer).await.unwrap();
        };
        let (exchange, ()) = tokio::join!(run, user);
        let headers = exchange.unwrap().request.headers;
        assert!(headers.contains(&("Authorization".to_owned(), "Bearer t1".to_owned())), "{headers:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_pre_request_script_leaves_no_history_and_no_globals() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("a.http");
        let text = "< {% client.global.set(\"g\", \"1\"); throw new Error(\"no key\"); %}\nGET http://127.0.0.1:9/\n"
            .to_owned();
        std::fs::write(&file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let path = Some(file.as_path().into());
        let error =
            http_execute(&host, "main", RequestId::next(), path, text, 0, None, None, vec![], None).await.unwrap_err();
        assert!(error.message.contains("no key"), "{}", error.message);
        let project = host.project("main").unwrap();
        assert!(project.http_history.list().is_empty());
        assert!(project.http_globals.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_run_steps_returns_steps_without_sending() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("auth.http"), "### login\nGET http://127.0.0.1:9/login\n").unwrap();
        let text = "import ./auth.http\nrun #login\n".to_owned();
        let orders = root.join("orders.http");
        std::fs::write(&orders, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let steps =
            http_run_steps(&host, "main", RequestId::next(), Some(orders.as_path().into()), text, 0).await.unwrap();
        assert_eq!(steps.len(), 1);
        assert!(steps[0].text.contains("/login"), "{}", steps[0].text);
        assert!(steps[0].file.ends_with("auth.http"));
        assert!(steps[0].overrides.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_run_steps_honours_stop_before_dispatch() {
        let tmp = tempfile::tempdir().unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        let request = RequestId::next();
        host.cancel_request(request);
        let error = http_run_steps(&host, "main", request, None, "run missing.http".into(), 0).await.unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_execute_resolves_environment_from_env_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let caller = root.join("caller");
        let leaf = root.join("leaf");
        std::fs::create_dir_all(&caller).unwrap();
        std::fs::create_dir_all(&leaf).unwrap();
        std::fs::write(caller.join("http-client.env.json"), r#"{"dev":{"host":"from-caller"}}"#).unwrap();
        std::fs::write(leaf.join("http-client.env.json"), r#"{"dev":{"host":"from-leaf"}}"#).unwrap();
        let env_file = caller.join("orders.http");
        std::fs::write(&env_file, "GET https://example.test/\n").unwrap();
        let file = leaf.join("leaf.http");
        let text = "GET https://{{host}}.invalid/leaf\n".to_owned();
        std::fs::write(&file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(file.as_path().into()),
            text,
            0,
            Some("dev".into()),
            Some(env_file.as_path().into()),
            vec![],
            None,
        )
        .await
        .unwrap();
        assert!(exchange.request.url.contains("from-caller"), "{}", exchange.request.url);
        assert!(!exchange.request.url.contains("from-leaf"), "{}", exchange.request.url);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_execute_with_overrides_substitutes_value() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("a.http");
        let text = "GET https://{{host}}.invalid/x\n".to_owned();
        std::fs::write(&file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();
        let exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(file.as_path().into()),
            text,
            0,
            None,
            None,
            vec![("host".into(), "override.test".into())],
            None,
        )
        .await
        .unwrap();
        assert_eq!(exchange.request.url, "https://override.test.invalid/x");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nested_scratch_folder_discovers_sources_and_uses_selected_source_across_commands() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let host = Host::new(HostConfig::for_test(tmp.path()));
        std::fs::create_dir_all(&root).unwrap();
        host.open_project("main", &root).unwrap();

        let scratches = host.data_dir.join("scratches");
        let requests = scratches.join("requests");
        let orders = requests.join("orders");
        let billing = requests.join("billing");
        std::fs::create_dir_all(&orders).unwrap();
        std::fs::create_dir_all(&billing).unwrap();
        std::fs::write(host.data_dir.join("http-client.env.json"), r#"{"outside":{"host":"outside.test"}}"#).unwrap();
        std::fs::write(billing.join("http-client.env.json"), r#"{"billing":{"host":"billing.test"}}"#).unwrap();
        std::fs::write(requests.join("http-client.env.json"), r#"{"dev":{"host":"shared.invalid"}}"#).unwrap();
        std::fs::write(requests.join("http-client.private.env.json"), r#"{"dev":{"token":"shared-secret"}}"#).unwrap();
        std::fs::write(orders.join("http-client.env.json"), r#"{"dev":{"host":"orders.invalid"}}"#).unwrap();
        let list = orders.join("list.http");
        let text = "GET https://{{host}}/orders\n".to_owned();
        std::fs::write(&list, &text).unwrap();
        let token_text = "GET https://{{host}}/orders\nAuthorization: Bearer {{token}}\n".to_owned();

        // 1. Discovers nearest-first sources inside the scratch mount only.
        let sources = http_environment_sources(&host, "main", Some(list.as_path().into())).await.unwrap();
        let labels: Vec<&str> = sources.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, vec!["requests/orders/http-client.env.json", "requests/http-client.env.json"]);

        // 2. Default (no env_dir): uses `orders` without mixing `requests` private overrides.
        let default_curl =
            http_curl(&host, "main", Some(list.as_path().into()), text.clone(), 0, Some("dev".into()), None)
                .await
                .unwrap();
        assert!(default_curl.contains("orders.invalid"), "{default_curl}");
        let mixed_err =
            http_curl(&host, "main", Some(list.as_path().into()), token_text.clone(), 0, Some("dev".into()), None)
                .await
                .unwrap_err();
        assert!(mixed_err.message.contains("token"), "{}", mixed_err.message);

        // 3. Explicit selection (`requests`): Run, Copy as cURL, variable navigation, and run steps all use `requests`.
        let selected = Some(requests.as_path().into());
        let shared_curl = http_curl(
            &host,
            "main",
            Some(list.as_path().into()),
            token_text.clone(),
            0,
            Some("dev".into()),
            selected.clone(),
        )
        .await
        .unwrap();
        assert!(shared_curl.contains("shared.invalid"), "{shared_curl}");
        assert!(shared_curl.contains("shared-secret"), "{shared_curl}");

        let defs = http_variable_definitions(
            &host,
            "main",
            list.as_path().into(),
            "host".into(),
            Some("dev".into()),
            selected.clone(),
        )
        .await
        .unwrap();
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].path.0, requests.join("http-client.env.json"));

        let exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(list.as_path().into()),
            token_text,
            0,
            Some("dev".into()),
            None,
            vec![],
            selected.clone(),
        )
        .await
        .unwrap();
        assert!(exchange.request.url.contains("shared.invalid"), "{}", exchange.request.url);
        assert!(
            exchange
                .request
                .headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("authorization") && v.contains("shared-secret")),
            "{:?}",
            exchange.request.headers
        );

        // `run ./step.http` inside the scratch mount stays bounded by the scratch mount and respects selected env_dir.
        let step_file = orders.join("step.http");
        std::fs::write(&step_file, "GET https://{{host}}/step\n").unwrap();
        let steps = http_run_steps(
            &host,
            "main",
            RequestId::next(),
            Some(list.as_path().into()),
            "run ./step.http\n".into(),
            0,
        )
        .await
        .unwrap();
        assert_eq!(steps.len(), 1);
        let step_exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(steps[0].file.clone()),
            steps[0].text.clone(),
            steps[0].index,
            Some("dev".into()),
            Some(list.as_path().into()),
            steps[0].overrides.clone(),
            selected,
        )
        .await
        .unwrap();
        assert!(step_exchange.request.url.contains("shared.invalid"), "{}", step_exchange.request.url);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn attached_content_root_mount_bounds_environment_sources() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        let external = tmp.path().join("external");
        let mount = external.join("mounted-scratches");
        let requests = mount.join("requests");
        let orders = requests.join("orders");
        for dir in [&project, &orders] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(external.join("http-client.env.json"), r#"{"outside":{"host":"outside.invalid"}}"#).unwrap();
        std::fs::write(requests.join("http-client.env.json"), r#"{"dev":{"host":"shared.invalid"}}"#).unwrap();
        std::fs::write(orders.join("http-client.env.json"), r#"{"dev":{"host":"orders.invalid"}}"#).unwrap();
        let list = orders.join("list.http");
        std::fs::write(&list, "GET https://{{host}}/orders\n").unwrap();

        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.trust.decide(&project, true, false).unwrap();
        host.open_project("main", &project).unwrap();
        host.project("main")
            .unwrap()
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "projectStructure.contentRoots",
                serde_json::json!([mount.to_string_lossy()]),
            )
            .unwrap();

        let sources = http_environment_sources(&host, "main", Some(list.as_path().into())).await.unwrap();
        let labels: Vec<&str> = sources.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, vec!["requests/orders/http-client.env.json", "requests/http-client.env.json"]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_save_response_downloads_binary_response_from_history() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let payload = b"%PDF-1.7\n\x00\x01\xffreport".to_vec();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let bytes = payload.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"report.pdf\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            let _ = socket.write_all(head.as_bytes()).await;
            let _ = socket.write_all(&bytes).await;
        });

        let text = format!("GET http://{addr}/report.pdf\n");
        let file = root.join("api.http");
        std::fs::write(&file, &text).unwrap();
        let host = Host::new(HostConfig::for_test(tmp.path()));
        host.open_project("main", &root).unwrap();

        let exchange = http_execute(
            &host,
            "main",
            RequestId::next(),
            Some(file.as_path().into()),
            text,
            0,
            None,
            None,
            vec![],
            None,
        )
        .await
        .unwrap();

        let response = exchange.response.as_ref().unwrap();
        assert!(response.body.is_none());
        assert!(response.raw_body_saved);

        let dest = tmp.path().join("downloads/report.pdf");
        let written = http_save_response(&host, "main", exchange.entry.id, dest.as_path().into()).await.unwrap();
        assert_eq!(written as usize, payload.len());
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_execute_stream_emits_events_and_keeps_stopped_response_in_history() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        std::fs::create_dir_all(&root).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n\
                      b\r\ndata: hi\n\n\n\r\n",
                )
                .await;
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        });

        let text = format!("GET http://{addr}/stream\n");
        let file = root.join("sse.http");
        std::fs::write(&file, &text).unwrap();
        let host = std::sync::Arc::new(Host::new(HostConfig::for_test(tmp.path())));
        host.open_project("main", &root).unwrap();

        let req_id = RequestId::next();
        let events = std::sync::Arc::new(parking_lot::Mutex::new(Vec::<HttpStreamEvent>::new()));
        let events_cb = events.clone();
        let host_cancel = host.clone();
        let channel = Channel::new(move |event: HttpStreamEvent| {
            let stop = matches!(&event, HttpStreamEvent::Chunk { text: Some(t), .. } if t.contains("data: hi"));
            events_cb.lock().push(event);
            if stop {
                host_cancel.cancel_request(req_id);
            }
        });

        let exchange = http_execute_stream(
            &host,
            "main",
            req_id,
            Some(file.as_path().into()),
            text,
            0,
            None,
            None,
            vec![],
            None,
            channel,
        )
        .await
        .unwrap();

        let response = exchange.response.as_ref().unwrap();
        assert_eq!(response.status, 200);
        assert!(response.stopped);
        assert_eq!(response.body.as_deref(), Some("data: hi\n\n\n"));
        let seen = events.lock();
        assert!(matches!(seen.first(), Some(HttpStreamEvent::Head { status: 200, .. })));
        assert!(
            seen.iter().any(|e| matches!(e, HttpStreamEvent::Chunk { text: Some(t), .. } if t.contains("data: hi")))
        );
    }
}

/// Where `{{name}}` is defined in the environment files that apply to request file `path`
/// (Navigate › Declaration on a variable), private file first. With `env`, only the key a request
/// run in that environment reads.
#[command(trust = trusted)]
pub async fn http_variable_definitions(
    host: &Host,
    window: &str,
    path: IpcPath,
    name: String,
    env: Option<String>,
    #[default] env_dir: Option<IpcPath>,
) -> IdeResult<Vec<Location>> {
    let ctx = env_context(host, window, Some(path.as_ref()));
    blocking(move || {
        Ok(ide_http::env::variable_definitions_for(
            &path,
            EnvSearch {
                project_root: ctx.project_root.as_deref(),
                mount_root: ctx.mount_root.as_deref(),
                env_dir: env_dir.as_deref(),
            },
            &name,
            env.as_deref(),
        ))
    })
    .await
}

/// Expands the `run` directive at `index` into the requests it sends. Does not send them.
/// File reads happen on the blocking pool.
#[command(trust = trusted)]
pub async fn http_run_steps(
    host: &Host,
    window: &str,
    request: RequestId,
    path: Option<IpcPath>,
    text: String,
    index: u32,
) -> IdeResult<Vec<ide_http::RunStep>> {
    let ctx = env_context(host, window, path.as_deref());
    let root = ctx.mount_root.or(ctx.project_root);
    let cancel = host.begin_request(request);
    let result =
        blocking(move || ide_http::resolve_run_cancellable(path.as_deref(), &text, index, root.as_deref(), &cancel))
            .await;
    host.end_request(request);
    result
}

/// The requests of an `.http` file (gutter run icons, Run All).
#[command(trust = trusted)]
pub fn http_requests(text: String) -> IdeResult<Vec<HttpRequestBlock>> {
    ide_http::parse::requests(&text)
}

/// A pasted `curl …` command as `.http` request text; `None` when it isn't one.
#[command(trust = trusted)]
pub fn http_from_curl(command: String) -> Option<String> {
    ide_http::curl::from_curl(&command)
}

ide_command::domain!(
    http: http_cookie_delete,
    http_cookies,
    http_cookies_clear,
    http_curl,
    http_environment_file,
    http_environment_sources,
    http_environments,
    http_execute,
    http_execute_stream,
    http_from_curl,
    http_history,
    http_history_clear,
    http_history_get,
    http_requests,
    http_run_steps,
    http_save_response,
    http_sign_in_answer,
    http_variable_definitions,
);
