//! Values of the user's MCP servers' environment variables and HTTP headers live in the
//! credential store; `settings.toml` keeps only their names. A project's own servers keep
//! their values in the project's file, where the project shares them; Local History keeps
//! that file's revisions like any other project file's.

use crate::common;

use ide_agent::{McpKeyValue, McpScope, McpServer, McpServerInput};
use ide_core::settings::McpTransport;
use ide_host::Host;
use ide_ssh::secrets::testing::{files_containing, use_memory_store};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const VALUE: &str = "mcp-value-0f3c9a";

fn host(dir: &Path) -> Arc<Host> {
    Arc::new(Host::new(common::host_config(dir)))
}

fn project(tmp: &tempfile::TempDir) -> PathBuf {
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(root.join(".openidea")).unwrap();
    root
}

fn open(host: &Host, root: &Path) {
    host.trust.decide(root, true, false).unwrap();
    host.open_project("main", root).unwrap();
}

fn header(servers: &[McpServer], id: &str) -> String {
    let server = servers.iter().find(|s| s.id == id).unwrap_or_else(|| panic!("{id} in {servers:?}"));
    server.headers.iter().find(|h| h.name == "Authorization").map(|h| h.value.clone()).unwrap_or_default()
}

fn input(name: &str, scope: McpScope) -> McpServerInput {
    McpServerInput {
        id: None,
        name: name.into(),
        scope,
        transport: McpTransport::Http,
        enabled: true,
        command: None,
        args: vec![],
        env: vec![],
        url: Some("https://mcp.example/v1".into()),
        headers: vec![McpKeyValue { name: "Authorization".into(), value: format!("Bearer {VALUE}") }],
        agents: vec![],
        registry_name: None,
        registry_url: None,
    }
}

/// Waits until Local History has recorded `file` as it is on disk, and returns the names of the
/// blobs holding its revisions: the only copies of a project's values allowed outside the project.
async fn recorded_revisions(host: &Host, file: &Path) -> Vec<String> {
    let history = host.project("main").unwrap().history.clone();
    let text = std::fs::read_to_string(file).unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let entries = history.list(file).unwrap();
            if entries.iter().any(|e| history.content(&e.id).is_ok_and(|content| content == text)) {
                return entries.into_iter().map(|e| e.id).collect();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Local History records the project's settings file")
}

/// The files under `dir`, which has the app's config and data and the project, that hold the
/// value, other than the Local History blobs in `revisions`.
fn files_with_value(dir: &Path, revisions: &[String]) -> Vec<PathBuf> {
    let is_revision = |path: &Path| {
        path.starts_with(dir.join("data/history"))
            && revisions.iter().any(|id| path.file_name().unwrap() == id.as_str())
    };
    files_containing(dir, VALUE).into_iter().filter(|path| !is_revision(path)).collect()
}

const SERVER_WITH_VALUE: &str = r#"
[agents.mcpServers.remote]
transport = "http"
enabled = true
url = "https://mcp.example/v1"
headers = { Authorization = "Bearer mcp-value-0f3c9a" }
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn user_server_values_stay_out_of_the_user_settings() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let root = project(&tmp);
    let host = host(tmp.path());
    open(&host, &root);
    for (name, scope) in [("user-server", McpScope::User), ("repo-server", McpScope::Workspace)] {
        ide_host::ops::agent::agent_mcp_save(&host, "main", input(name, scope)).await.unwrap();
    }
    let revisions = recorded_revisions(&host, &root.join(".openidea/settings.toml")).await;
    host.close_project("main");

    // Only the project's own file and its Local History hold a value; nothing else in the
    // user's config or data does.
    let found = files_with_value(tmp.path(), &revisions);
    assert!(found.len() == 1 && found[0].ends_with(Path::new(".openidea/settings.toml")), "{found:?}");

    let host = self::host(tmp.path());
    open(&host, &root);
    let servers = ide_host::ops::agent::agent_mcp_list(&host, "main").await.unwrap();
    assert_eq!(header(&servers, "user::user-server"), format!("Bearer {VALUE}"));
    assert_eq!(header(&servers, "workspace::repo-server"), format!("Bearer {VALUE}"));
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn values_in_user_settings_move_to_the_credential_store() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let root = project(&tmp);
    std::fs::create_dir_all(tmp.path().join("config")).unwrap();
    let saved = SERVER_WITH_VALUE.replace("Authorization =", "X-Saved = \"\", Authorization =");
    std::fs::write(tmp.path().join("config/settings.toml"), saved).unwrap();
    ide_host::agent_secrets::AgentSecrets::new(&tmp.path().join("data"))
        .set("mcp/user/remote/header/X-Saved", "saved-earlier")
        .unwrap();
    let host = host(tmp.path());
    assert_eq!(files_containing(tmp.path(), VALUE), Vec::<PathBuf>::new());
    open(&host, &root);
    let servers = ide_host::ops::agent::agent_mcp_list(&host, "main").await.unwrap();
    assert_eq!(header(&servers, "user::remote"), format!("Bearer {VALUE}"));
    let remote = servers.iter().find(|s| s.id == "user::remote").unwrap();
    assert!(remote.headers.iter().any(|h| h.name == "X-Saved" && h.value == "saved-earlier"), "{remote:?}");
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_projects_own_values_stay_in_its_file() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let root = project(&tmp);
    let file = root.join(".openidea/settings.toml");
    std::fs::write(&file, SERVER_WITH_VALUE).unwrap();
    let host = host(tmp.path());
    open(&host, &root);
    let servers = ide_host::ops::agent::agent_mcp_list(&host, "main").await.unwrap();
    assert_eq!(header(&servers, "workspace::remote"), format!("Bearer {VALUE}"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), SERVER_WITH_VALUE, "reading leaves the project file alone");

    // Saving the servers keeps the project's values in the project's file for everyone else.
    let servers =
        ide_host::ops::agent::agent_mcp_set_enabled(&host, "main", "workspace::remote".into(), false).await.unwrap();
    assert_eq!(header(&servers, "workspace::remote"), format!("Bearer {VALUE}"));
    assert!(std::fs::read_to_string(&file).unwrap().contains(VALUE));
    let revisions = recorded_revisions(&host, &file).await;
    let found = files_with_value(tmp.path(), &revisions);
    assert!(found.len() == 1 && found[0].ends_with(Path::new(".openidea/settings.toml")), "{found:?}");
    host.close_project("main");
}

/// An MCP server that signs in itself, as those of earlier protocol revisions do. It takes only
/// the newest access token it gave; returns its origin.
async fn signing_in_server() -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let origin = base.clone();
    tokio::spawn(async move {
        let mut issued = 0;
        while let Ok((mut stream, _)) = listener.accept().await {
            let (mut got, mut buffer) = (String::new(), [0; 8192]);
            while let Ok(count @ 1..) = stream.read(&mut buffer).await {
                got.push_str(&String::from_utf8_lossy(&buffer[..count]));
                let Some((head, body)) = got.split_once("\r\n\r\n") else { continue };
                let length = head.lines().find_map(|l| l.strip_prefix("content-length: ")).unwrap_or("0");
                if body.len() >= length.parse::<usize>().unwrap() {
                    break;
                }
            }
            let authorized = got.contains(&format!("authorization: Bearer access-{issued}\r\n"));
            let (status, body) = match got.split(' ').nth(1).unwrap_or_default() {
                "/mcp" if authorized && got.contains("tools/list") => {
                    (200, r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_issues"}]}}"#.to_owned())
                }
                "/mcp" if authorized => {
                    (200, r#"{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"t"}}}"#.to_owned())
                }
                "/mcp" => (401, String::new()),
                "/.well-known/oauth-authorization-server" => (
                    200,
                    format!(
                        r#"{{"issuer":"{origin}","authorization_endpoint":"{origin}/authorize","token_endpoint":
                        "{origin}/token","registration_endpoint":"{origin}/register",
                        "code_challenge_methods_supported":["S256"]}}"#
                    ),
                ),
                "/register" => (201, r#"{"client_id":"app"}"#.to_owned()),
                "/token" => {
                    issued += 1;
                    (
                        200,
                        format!(r#"{{"access_token":"access-{issued}","refresh_token":"{VALUE}","expires_in":3600}}"#),
                    )
                }
                _ => (404, String::new()),
            };
            let answer = format!("HTTP/1.1 {status} x\r\nConnection: close\r\n\r\n{body}");
            let _ = stream.write_all(answer.as_bytes()).await;
        }
    });
    base
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sign_in_to_a_remote_server_stays_out_of_files_and_goes_with_the_server() {
    use ide_host::ops::agent;
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let root = project(&tmp);
    let host = host(tmp.path());
    open(&host, &root);
    let base = signing_in_server().await;
    let remote = |name: &str, id: Option<&str>| McpServerInput {
        id: id.map(str::to_owned),
        url: Some(format!("{base}/mcp")),
        headers: vec![],
        ..input(name, McpScope::Workspace)
    };
    agent::agent_mcp_save(&host, "main", remote("tracker", None)).await.unwrap();
    let id = || "workspace::tracker".to_owned();
    let refused = agent::agent_mcp_test(&host, "main", id()).await.unwrap();
    assert!(refused.error.unwrap().starts_with("HTTP 401"), "what the window tells a missing sign-in by");

    let sign_in = async |id: String| {
        let redirect = "http://127.0.0.1:4321/callback".to_owned();
        let page = agent::agent_mcp_sign_in_start(&host, "main", id.clone(), redirect).await.unwrap();
        let answer = format!("code=c&state={}", page.state);
        agent::agent_mcp_sign_in_finish(&host, "main", id, answer).await.unwrap()
    };
    let signed_in = sign_in(id()).await;
    assert_eq!((signed_in[0].id.as_str(), signed_in[0].expired), ("workspace::tracker", false));
    let probe = agent::agent_mcp_test(&host, "main", id()).await.unwrap();
    assert!(probe.ok && probe.tools[0].name == "list_issues", "{probe:?}");
    let listed = agent::agent_mcp_list(&host, "main").await.unwrap();
    assert!(listed[0].headers.is_empty(), "the token is no setting: {listed:?}");
    for secret in [VALUE, "access-1"] {
        assert_eq!(files_containing(tmp.path(), secret), Vec::<PathBuf>::new());
    }

    // Saving other servers and renaming this one keep the sign-in; another address ends it.
    agent::agent_mcp_save(&host, "main", input("other", McpScope::User)).await.unwrap();
    agent::agent_mcp_save(&host, "main", remote("issues", Some("workspace::tracker"))).await.unwrap();
    assert_eq!(agent::agent_mcp_sign_ins(&host, "main").await.unwrap()[0].id, "workspace::issues");
    let moved = McpServerInput {
        url: Some("https://elsewhere.test/mcp".into()),
        ..remote("issues", Some("workspace::issues"))
    };
    agent::agent_mcp_save(&host, "main", moved).await.unwrap();
    assert_eq!(agent::agent_mcp_sign_ins(&host, "main").await.unwrap(), []);

    agent::agent_mcp_save(&host, "main", remote("issues", Some("workspace::issues"))).await.unwrap();
    assert_eq!(sign_in("workspace::issues".into()).await.len(), 1);
    assert_eq!(agent::agent_mcp_sign_out(&host, "main", "workspace::issues".into()).await.unwrap(), []);
    sign_in("workspace::issues".into()).await;
    agent::agent_mcp_remove(&host, "main", "workspace::issues".into()).await.unwrap();
    agent::agent_mcp_save(&host, "main", remote("issues", None)).await.unwrap();
    assert_eq!(agent::agent_mcp_sign_ins(&host, "main").await.unwrap(), [], "a new server of an old name");

    // A server a project file brought is not to be signed in to before the user turned it on.
    std::fs::write(
        root.join(".openidea/settings.toml"),
        format!("[agents.mcpServers.pulled]\ntransport = \"http\"\nurl = \"{base}/mcp\"\n"),
    )
    .unwrap();
    host.project("main").unwrap().settings.reload();
    let redirect = "http://127.0.0.1:4321/callback".to_owned();
    let pulled = agent::agent_mcp_sign_in_start(&host, "main", "workspace::pulled".into(), redirect).await;
    assert!(pulled.unwrap_err().message.contains("Enable this workspace MCP server first"));
    host.close_project("main");
}

/// Settings opened from the Welcome screen show the user's own servers with no project to trust.
#[tokio::test(flavor = "multi_thread")]
async fn a_users_server_is_signed_in_to_without_a_project_but_not_in_restricted_mode() {
    use ide_host::ops::agent;
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let root = project(&tmp);
    let host = host(tmp.path());
    let base = signing_in_server().await;
    let remote =
        McpServerInput { url: Some(format!("{base}/mcp")), headers: vec![], ..input("tracker", McpScope::User) };
    agent::agent_mcp_save(&host, "main", remote).await.unwrap();
    let id = || "user::tracker".to_owned();
    let redirect = || "http://127.0.0.1:4321/callback".to_owned();
    let dispatcher = ide_host::rpc::Dispatcher::standard();
    let allowed = || {
        ["agent_mcp_sign_in_start", "agent_mcp_sign_in_finish", "agent_mcp_test"]
            .map(|command| host.authorize("main", dispatcher.trust(command).unwrap()).is_ok())
    };

    assert_eq!(allowed(), [true; 3]);
    let page = agent::agent_mcp_sign_in_start(&host, "main", id(), redirect()).await.unwrap();
    let answer = format!("code=c&state={}", page.state);
    let signed_in = agent::agent_mcp_sign_in_finish(&host, "main", id(), answer).await.unwrap();
    assert_eq!((signed_in[0].id.as_str(), signed_in[0].expired), ("user::tracker", false));
    let probe = agent::agent_mcp_test(&host, "main", id()).await.unwrap();
    assert!(probe.ok, "{probe:?}");
    let project_server = agent::agent_mcp_sign_in_start(&host, "main", "workspace::tracker".into(), redirect()).await;
    assert!(project_server.unwrap_err().message.contains("not found"));
    assert_eq!(agent::agent_mcp_sign_out(&host, "main", id()).await.unwrap(), []);

    // A project that is open has to be trusted, for the user's servers too.
    host.trust.decide(&root, false, false).unwrap();
    host.open_project("main", &root).unwrap();
    assert_eq!(allowed(), [false; 3]);
    let refused = agent::agent_mcp_sign_in_start(&host, "main", id(), redirect()).await.unwrap_err();
    assert!(refused.message.contains("Restricted Mode"), "{}", refused.message);
    assert!(agent::agent_mcp_test(&host, "main", id()).await.is_err());
    host.close_project("main");
}
