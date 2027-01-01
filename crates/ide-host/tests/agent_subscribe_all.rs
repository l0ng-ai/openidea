//! Cross-project agent event subscriptions (`agent_subscribe_all`).

mod common;

use ide_agent::{AgentEvent, AgentPrompt, Isolation, NewAgentTask};
use ide_host::{Host, HostConfig, ops};
use std::sync::{Arc, Mutex};
use std::time::Duration;

type Received = Arc<Mutex<Vec<AgentEvent>>>;

fn subscribe(host: &Arc<Host>, subscriber: &str) -> (Received, Vec<ide_agent::AgentTask>) {
    let received: Received = Arc::new(Mutex::new(Vec::new()));
    let sink_received = received.clone();
    let channel = ops::Channel::new(move |event: AgentEvent| {
        sink_received.lock().unwrap().push(event);
    });
    let tasks = ops::agent::agent_subscribe_all(host, subscriber.to_owned(), channel).unwrap();
    (received, tasks)
}

/// A task in the manager of `window`'s project, without launching an agent: `idle` tasks emit
/// `AgentEvent::Task` when created.
async fn idle_task(host: &Arc<Host>, window: &str, title: &str) -> ide_agent::AgentTask {
    ops::agent::agent_create(
        host,
        window,
        NewAgentTask {
            project_root: None,
            prompt: AgentPrompt {
                target_provider: None,
                target_config: Vec::new(),
                swarm: false,
                text: title.to_owned(),
                files: Vec::new(),
                images: Vec::new(),
                editor: None,
            },
            provider: "claude".to_owned(),
            config: Vec::new(),
            isolation: Isolation::Local,
            base: None,
            worktree_path: None,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            swarm: false,
            idle: true,
            ephemeral: false,
            prompt_optimization: false,
        },
    )
    .await
    .unwrap()
}

async fn host_with_two_projects() -> (tempfile::TempDir, Arc<Host>) {
    let tmp = tempfile::tempdir().unwrap();
    let root_a = tmp.path().join("proj-a");
    let root_b = tmp.path().join("proj-b");
    std::fs::create_dir_all(&root_a).unwrap();
    std::fs::create_dir_all(&root_b).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.trust.decide(&root_a, true, false).unwrap();
    host.open_project("win-a", &root_a).unwrap();
    host.trust.decide(&root_b, true, false).unwrap();
    host.open_project("win-b", &root_b).unwrap();
    (tmp, host)
}

fn task_events_for(events: &Received, id: &str) -> usize {
    events.lock().unwrap().iter().filter(|e| matches!(e, AgentEvent::Task { task } if task.id == id)).count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_window_hears_the_tasks_of_every_project_exactly_once() {
    let (tmp, host) = host_with_two_projects().await;
    let in_a = idle_task(&host, "win-a", "task in a").await;
    let in_b = idle_task(&host, "win-b", "task in b").await;

    let (received, snapshot) = subscribe(&host, "panel");
    assert_eq!(snapshot.len(), 2, "the snapshot carries both projects' tasks");
    assert!(snapshot.iter().any(|t| t.id == in_a.id));
    assert!(snapshot.iter().any(|t| t.id == in_b.id));

    // A task in the OTHER project's manager reaches the subscribed window.
    host.project("win-b").unwrap().agents.rename(&in_b.id, "renamed").unwrap();
    assert_eq!(task_events_for(&received, &in_b.id), 1, "win-a's task event from win-b's manager");
    host.project("win-a").unwrap().agents.rename(&in_a.id, "renamed too").unwrap();
    assert_eq!(task_events_for(&received, &in_a.id), 1, "and its own project's too");

    // A later open joins the subscription.
    let root_c = tmp.path().join("proj-c");
    std::fs::create_dir_all(&root_c).unwrap();
    host.trust.decide(&root_c, true, false).unwrap();
    host.open_project("win-c", &root_c).unwrap();
    let roots: Vec<String> = received
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            AgentEvent::Subscribed { root } => Some(root.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(roots.len(), 3, "a `Subscribed` per project, including the one opened later");
    // `Subscribed` carries the canonical root, which can differ from the tempdir path on
    // platforms that symlink it (macOS `/var` -> `/private/var`), so compare against it too.
    let canonical_c = dunce::canonicalize(&root_c).unwrap_or_else(|_| root_c.clone()).to_string_lossy().into_owned();
    assert!(
        roots.iter().any(|r| root_c.to_string_lossy().contains(r.as_str()) || r.as_str() == canonical_c),
        "root_c is among the roots"
    );

    let in_c = idle_task(&host, "win-c", "task in c").await;
    assert_eq!(task_events_for(&received, &in_c.id), 1, "the new project's events arrive live");

    // Closing a project announces it and stops its delivery.
    host.close_project("win-b");
    let unsubscribed: Vec<String> = received
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            AgentEvent::Unsubscribed { root } => Some(root.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(unsubscribed.len(), 1, "the closed project is announced");
    let _ = task_events_for(&received, &in_b.id);
    // The remaining windows keep their own tasks.
    let remaining = host.project("win-a").unwrap().agents.list_tasks();
    assert!(remaining.iter().any(|t| t.id == in_a.id));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsubscribing_stops_delivery_and_re_subscribing_replaces_the_old_stream() {
    let (_tmp, host) = host_with_two_projects().await;
    let in_a = idle_task(&host, "win-a", "task in a").await;

    let (received, snapshot) = subscribe(&host, "panel");
    assert_eq!(snapshot.len(), 1);
    ops::agent::agent_unsubscribe_all(&host, "panel".to_owned()).unwrap();
    let count = task_events_for(&received, &in_a.id);
    host.project("win-a").unwrap().agents.rename(&in_a.id, "after unsubscribe").unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(task_events_for(&received, &in_a.id), count, "no events after unsubscribe");

    let (received2, snapshot2) = subscribe(&host, "panel");
    assert_eq!(snapshot2.len(), 1, "re-subscribing sees the tasks again");
    host.project("win-a").unwrap().agents.rename(&in_a.id, "after re-subscribe").unwrap();
    assert!(task_events_for(&received2, &in_a.id) >= 1);
    assert_eq!(task_events_for(&received, &in_a.id), count, "the replaced stream delivers nothing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn re_subscribing_without_unsubscribing_replaces_the_old_stream() {
    let (_tmp, host) = host_with_two_projects().await;
    let in_a = idle_task(&host, "win-a", "task in a").await;

    let (received, snapshot) = subscribe(&host, "panel");
    assert_eq!(snapshot.len(), 1);
    let (received2, snapshot2) = subscribe(&host, "panel");
    assert_eq!(snapshot2.len(), 1, "the re-subscribe still sees the tasks");

    host.project("win-a").unwrap().agents.rename(&in_a.id, "after re-subscribe").unwrap();
    assert_eq!(task_events_for(&received2, &in_a.id), 1, "the new stream receives live events");
    let before = task_events_for(&received, &in_a.id);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(task_events_for(&received, &in_a.id), before, "the replaced stream delivers nothing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_the_subscribing_window_detaches_its_cross_project_subscription() {
    let (_tmp, host) = host_with_two_projects().await;
    let in_b = idle_task(&host, "win-b", "task in b").await;

    let (received, _snapshot) = subscribe(&host, "win-a");
    host.close_project("win-a");
    let count = task_events_for(&received, &in_b.id);
    host.project("win-b").unwrap().agents.rename(&in_b.id, "after the subscriber closed").unwrap();
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(
        task_events_for(&received, &in_b.id),
        count,
        "no events from any project after the subscribing window closed"
    );
}

fn unsubscribed_roots(events: &Received) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            AgentEvent::Unsubscribed { root } => Some(root.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_the_last_window_on_a_shared_manager_detaches_the_subscription() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    for args in [&["init", "-q", "-b", "main"][..], &["commit", "-q", "--allow-empty", "-m", "init"]] {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(&root)
            .status()
            .unwrap()
            .success();
        assert!(ok, "{args:?}");
    }
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("owner", &root).unwrap();
    // A worktree task shares the owner project's manager, and a project opened on the
    // worktree uses the same manager through the shared-owner registry.
    let task = NewAgentTask {
        project_root: None,
        prompt: AgentPrompt {
            target_provider: None,
            target_config: Vec::new(),
            swarm: false,
            text: "worktree task".to_owned(),
            files: Vec::new(),
            images: Vec::new(),
            editor: None,
        },
        provider: "claude".to_owned(),
        config: Vec::new(),
        isolation: Isolation::Worktree,
        base: None,
        worktree_path: None,
        mcp_overrides: Default::default(),
        skill_overrides: Default::default(),
        memory_overrides: None,
        swarm: false,
        idle: true,
        ephemeral: false,
        prompt_optimization: false,
    };
    let task = ops::agent::agent_create(&host, "owner", task).await.unwrap();
    host.open_project("wt", &task.cwd).unwrap();
    let shared = Arc::ptr_eq(&host.project("owner").unwrap().agents, &host.project("wt").unwrap().agents);
    assert!(shared, "the worktree project shares the owner project's manager");

    let (received, _snapshot) = subscribe(&host, "panel");
    // While another project still uses the shared manager, closing one still announces its
    // root, so a view stops showing a project that is gone; the manager itself stays attached,
    // so the tasks of the project still open keep flowing.
    host.close_project("wt");
    let closed = unsubscribed_roots(&received);
    assert_eq!(closed.len(), 1, "closing a project on a shared manager announces its root");
    assert!(closed[0].contains("worktrees"), "announced root is the worktree: {closed:?}");
    let later = idle_task(&host, "owner", "a task after the worktree closed").await;
    assert!(
        task_events_for(&received, &later.id) > 0,
        "the shared manager stays attached, so the tasks of the open project keep flowing"
    );

    // The last project on the shared manager closes: the root is announced and the
    // subscription's sink no longer receives its events.
    host.close_project("owner");
    let roots = unsubscribed_roots(&received);
    assert_eq!(roots.len(), 2, "the last project on the shared manager is announced too");
    assert!(roots[1].contains("repo"), "announced root is the owner root: {roots:?}");
}
