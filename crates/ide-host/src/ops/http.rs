//! HTTP Client commands shared by the desktop shell's IPC commands and the remote server: a remote
//! window sends its requests from the project host and keeps their history there.
use crate::Host;
use ide_command::command;
use ide_core::{IdeResult, IpcPath, Location, RequestId};
use ide_http::{HistoryEntry, HttpExchange};
use std::path::PathBuf;

use super::blocking;

/// The root of the window's project, when one is open.
fn root(host: &Host, window: &str) -> Option<PathBuf> {
    host.project(window).ok().map(|p| p.root.clone())
}

/// Environment names from the `http-client(.private).env.json` files that apply to `path`.
#[command(trust = trusted)]
pub async fn http_environments(host: &Host, window: &str, path: Option<IpcPath>) -> IdeResult<Vec<String>> {
    let root = root(host, window);
    blocking(move || ide_http::environments(path.as_deref(), root.as_deref())).await
}

/// Sends request `index` of `text` (the editor buffer of `path`) and records
/// the exchange in the response history. Cancel with `cancel_request(request)`.
#[command(trust = trusted)]
pub async fn http_execute(
    host: &Host,
    window: &str,
    request: RequestId,
    path: Option<IpcPath>,
    text: String,
    index: u32,
    env: Option<String>,
) -> IdeResult<HttpExchange> {
    let project = host.project(window)?;
    let cancel = host.begin_request(request);
    let root = project.root.clone();
    let globals = project.http_globals.lock().clone();
    let path_prepare = path.clone();
    let globals_prepare = globals.clone();
    let cancel_prepare = cancel.clone();
    // Scripts run on the blocking pool. The globals lock is not held across the send.
    let result = async {
        let prepared = blocking(move || {
            ide_http::prepare_run(
                &ide_http::RunInput {
                    text: &text,
                    index,
                    file: path_prepare.as_deref(),
                    root: Some(&root),
                    env: env.as_deref(),
                },
                &globals_prepare,
                &cancel_prepare,
            )
        })
        .await?;
        ide_http::execute_prepared(prepared, path.as_deref(), &globals, &cancel).await
    }
    .await;
    host.end_request(request);
    let (exchange, delta) = result?;
    delta.apply(&mut project.http_globals.lock());
    let history = project.http_history.clone();
    let saved = exchange.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(e) = history.add(&saved) {
            tracing::warn!("http history: {}", e.message);
        }
    });
    Ok(exchange)
}

#[command(trust = trusted)]
pub fn http_history(host: &Host, window: &str) -> IdeResult<Vec<HistoryEntry>> {
    Ok(host.project(window)?.http_history.list())
}

#[command(trust = trusted)]
pub fn http_history_get(host: &Host, window: &str, id: String) -> IdeResult<HttpExchange> {
    host.project(window)?.http_history.get(&id)
}

#[command(trust = trusted)]
pub fn http_history_clear(host: &Host, window: &str) -> IdeResult<()> {
    host.project(window)?.http_history.clear()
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
) -> IdeResult<String> {
    let root = root(host, window);
    let globals = host.project(window).map(|p| p.http_globals.lock().clone()).unwrap_or_default();
    blocking(move || {
        ide_http::curl(
            &ide_http::RunInput {
                text: &text,
                index,
                file: path.as_deref(),
                root: root.as_deref(),
                env: env.as_deref(),
            },
            &globals,
        )
    })
    .await
}

/// The environment file for the request file `path` (`is_private`: the private one): the nearest
/// existing one, else a new one next to it.
#[command(trust = trusted)]
pub async fn http_environment_file(host: &Host, window: &str, path: IpcPath, is_private: bool) -> IdeResult<IpcPath> {
    let root = root(host, window);
    blocking(move || ide_http::env::environment_file(&path, root.as_deref(), is_private).map(IpcPath::from)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};
    use ide_core::RequestId;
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
        let exchange =
            http_execute(&host, "main", RequestId::next(), Some(file.as_path().into()), text, 0, None).await.unwrap();
        assert_eq!(exchange.response.as_ref().map(|response| response.status), Some(200));
        let globals = host.project("main").unwrap().http_globals.lock().clone();
        assert_eq!(globals.get("fromPre").map(String::as_str), Some("1"));
        assert_eq!(globals.get("fromHandler").map(String::as_str), Some("1"));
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
        let error = http_execute(&host, "main", RequestId::next(), path, text, 0, None).await.unwrap_err();
        assert!(error.message.contains("no key"), "{}", error.message);
        let project = host.project("main").unwrap();
        assert!(project.http_history.list().is_empty());
        assert!(project.http_globals.lock().is_empty());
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
) -> IdeResult<Vec<Location>> {
    let root = root(host, window);
    blocking(move || Ok(ide_http::env::variable_definitions(&path, root.as_deref(), &name, env.as_deref()))).await
}

ide_command::domain!(
    http: http_curl,
    http_environment_file,
    http_environments,
    http_execute,
    http_history,
    http_history_clear,
    http_history_get,
    http_variable_definitions,
);
