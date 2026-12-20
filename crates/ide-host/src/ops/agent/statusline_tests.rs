use super::*;
use std::fs;
use std::path::Path;
use std::time::Duration;
use tokio::time::{sleep, timeout};

#[test]
fn registered_as_trusted_on_the_project_host() {
    let dispatcher = crate::rpc::Dispatcher::standard();
    assert_eq!(dispatcher.trust("agent_statusline"), Some(crate::catalogue::TrustClass::Trusted));
}

struct Fixture {
    host: Host,
    task: String,
    _tmp: tempfile::TempDir,
}

impl Fixture {
    async fn new(provider: &str) -> Self {
        ide_ssh::secrets::testing::use_memory_store();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        fs::create_dir_all(root.join(".claude")).unwrap();
        let host = Host::new(crate::HostConfig::for_test(tmp.path()));
        let project = host.open_project("main", &root).unwrap();
        host.set_project_trust(&root, true, false).await.unwrap();
        host.global_settings
            .set(ide_workspace::settings::SettingsScope::Global, "agents.showClaudeStatusLine", true.into())
            .unwrap();
        let task = project
            .agents
            .create(NewAgentTask {
                provider: provider.into(),
                prompt: AgentPrompt { text: "status line".into(), ..Default::default() },
                idle: true,
                ..Default::default()
            })
            .await
            .unwrap();
        let f = Self { host, task: task.id, _tmp: tmp };
        f.command("touch ran; echo active");
        f
    }

    fn project(&self) -> Arc<crate::Project> {
        self.host.project("main").unwrap()
    }

    fn command(&self, command: &str) {
        let settings = serde_json::json!({
            "statusLine": {"type": "command", "command": command, "refreshInterval": 12}
        });
        fs::write(self.project().root.join(".claude/settings.local.json"), settings.to_string()).unwrap();
    }

    async fn request(&self, id: RequestId) -> AgentStatusline {
        agent_statusline(&self.host, "main", self.task.clone(), id).await.unwrap()
    }

    fn finished(&self) {
        assert!(self.project().statuslines.lock().is_empty());
        assert!(self.host.project_requests.read().values().all(Vec::is_empty));
    }

    fn not_run(&self) {
        assert!(!self.project().root.join("ran").exists());
        self.finished();
    }
}

#[tokio::test]
async fn disabled() {
    let f = Fixture::new("claude").await;
    assert_eq!(f.request(RequestId(1)).await.text.as_deref(), Some("active"));
    std::fs::remove_file(f.project().root.join("ran")).unwrap();
    f.host
        .global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "agents.showClaudeStatusLine", false.into())
        .unwrap();
    assert_eq!(f.request(RequestId(1)).await, AgentStatusline::default());
    f.not_run();
}

#[tokio::test]
async fn restricted_project() {
    let f = Fixture::new("claude").await;
    f.host.set_project_trust(&f.project().root, false, false).await.unwrap();
    let err = agent_statusline(&f.host, "main", f.task.clone(), RequestId(1)).await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::Unavailable);
    f.not_run();
}

#[tokio::test]
async fn another_projects_task_is_unknown() {
    let f = Fixture::new("claude").await;
    let root = f.project().root.with_file_name("other");
    fs::create_dir(&root).unwrap();
    f.host.open_project("other", &root).unwrap();
    f.host.set_project_trust(&root, true, false).await.unwrap();
    let err = agent_statusline(&f.host, "other", f.task.clone(), RequestId(1)).await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound);
    f.not_run();
}

#[tokio::test]
async fn archived() {
    let f = Fixture::new("claude").await;
    f.project().agents.archive(&f.task).unwrap();
    assert_eq!(f.request(RequestId(1)).await, AgentStatusline::default());
    f.not_run();
}

#[tokio::test]
async fn other_provider() {
    let f = Fixture::new("codex").await;
    assert_eq!(f.request(RequestId(1)).await, AgentStatusline::default());
    f.not_run();
}

#[tokio::test]
async fn line_and_refresh_interval() {
    let f = Fixture::new("claude").await;
    f.command(r#"cat > input.json; printf '\033[32m%s\033[0m\nignored' "$COLUMNS""#);
    let result = f.request(RequestId(1)).await;
    assert_eq!(result.text.as_deref(), Some("\x1b[32m80\x1b[0m"));
    assert_eq!(result.refresh_interval_seconds, Some(12));
    let project = f.project();
    let input: serde_json::Value = serde_json::from_slice(&fs::read(project.root.join("input.json")).unwrap()).unwrap();
    assert_eq!(input["cwd"], serde_json::json!(project.root));
    f.finished();
}

#[tokio::test]
async fn failed_command_keeps_interval_but_invalid_settings_do_not() {
    let f = Fixture::new("claude-acp").await;
    f.command("echo ignored; exit 7");
    assert_eq!(f.request(RequestId(1)).await, AgentStatusline { text: None, refresh_interval_seconds: Some(12) });
    f.command(" ");
    assert_eq!(f.request(RequestId(2)).await, AgentStatusline::default());
    f.finished();
}

async fn wait_for_start(root: &Path) {
    timeout(Duration::from_secs(3), async {
        while !root.join("started").exists() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn replacement_waits_for_previous_process_to_stop() {
    let f = Fixture::new("claude").await;
    f.command("echo $$ > pid; touch started; sleep 30");
    let replace = async {
        wait_for_start(&f.project().root).await;
        f.command(r#"if kill -0 "$(cat pid)" 2>/dev/null; then exit 1; fi; echo new"#);
        f.request(RequestId(2)).await
    };
    let (first, second) = tokio::join!(f.request(RequestId(1)), replace);
    assert_eq!(first, AgentStatusline::default());
    assert_eq!(second.text.as_deref(), Some("new"));
    f.finished();
}

#[tokio::test]
async fn cancel_request_stops_the_command() {
    let f = Fixture::new("claude").await;
    f.command("touch started; sleep 30");
    let cancel = async {
        wait_for_start(&f.project().root).await;
        crate::ops::project::cancel_request(&f.host, RequestId(1));
    };
    let (result, ()) = tokio::join!(f.request(RequestId(1)), cancel);
    assert_eq!(result, AgentStatusline::default());
    f.finished();
}

#[tokio::test]
async fn revoking_trust_cancels_the_running_command() {
    let f = Fixture::new("claude").await;
    f.command("touch started; sleep 30");
    let revoke = async {
        let project = f.project();
        wait_for_start(&project.root).await;
        f.host.set_project_trust(&project.root, false, false).await.unwrap();
    };
    let (result, ()) = tokio::join!(f.request(RequestId(1)), revoke);
    assert_eq!(result, AgentStatusline::default());
    f.finished();
}

#[test]
fn failure_is_logged_on_a_new_category_and_then_once_a_minute() {
    use std::time::{Duration, Instant};
    let start = Instant::now();
    let seen = ("ExitCode(3)".to_owned(), start);
    assert!(super::statusline_warning_due(None, "ExitCode(3)", start));
    assert!(!super::statusline_warning_due(Some(&seen), "ExitCode(3)", start + Duration::from_secs(5)));
    assert!(super::statusline_warning_due(Some(&seen), "Timeout", start + Duration::from_secs(5)));
    assert!(super::statusline_warning_due(Some(&seen), "ExitCode(3)", start + Duration::from_secs(60)));
}
