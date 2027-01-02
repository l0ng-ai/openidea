//! What an agent writes outside the turns a message starts: its background subagents after the
//! turn, and itself in a turn it began on its own. And what that must not be mistaken for. The agent says exactly what the test puts in `say`, whenever it does.
use crate::common;
use ide_agent::{
    AgentConfigChoice, AgentPrompt, AgentStatus, Isolation, NewAgentTask,
    review::{AgentReviewFile, AgentReviewTarget},
};
use ide_core::{ChangeSet, TextChange};
use ide_host::{
    Host,
    ops::{agent::*, doc::doc_save, project::settings_set},
};
use ide_workspace::SettingsScope;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

const AGENT: &str = r#"#!/bin/sh
dir=${0%/*}
(
    while [ -d "$dir" ]; do
        if [ -f "$dir/say" ]; then
            mv "$dir/say" "$dir/saying" && cat "$dir/saying" && mv "$dir/saying" "$dir/said"
        fi
        sleep 0.02
    done
) &
while IFS= read -r line; do
    case "$line" in
        *'"id":'*) rest=${line#*\"id\":}; id=${rest%%,*}; id=${id%%\}*} ;;
        *) continue ;;
    esac
    case "$line" in
        *'"method":"initialize"'*) result='{"protocolVersion":1,"agentCapabilities":{}}' ;;
        *'"method":"session/new"'*)
            result='{"sessionId":"review","configOptions":[{"id":"mode","category":"mode","type":"select","name":"Mode","currentValue":"bypassPermissions","options":[{"value":"default","name":"Default"},{"value":"bypassPermissions","name":"Bypass"}]}]}' ;;
        *'"method":"session/prompt"'*)
            touch "$dir/started"
            while [ -d "$dir" ] && [ ! -f "$dir/finish" ]; do sleep 0.02; done
            rm -f "$dir/finish"
            result='{"stopReason":"end_turn"}' ;;
        *) result='{}' ;;
    esac
    printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done
"#;

struct Fixture {
    host: Arc<Host>,
    root: PathBuf,
    base: PathBuf,
    id: String,
    _tmp: tempfile::TempDir,
}

fn git(root: &Path, args: &[&str]) {
    let output = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

async fn until(what: &str, mut condition: impl FnMut() -> bool) {
    let wait = async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    assert!(tokio::time::timeout(Duration::from_secs(20), wait).await.is_ok(), "timed out: {what}");
}

fn session_state(state: &str) -> Value {
    json!({ "sessionUpdate": "openidea_session_state", "state": state })
}

fn edit_done(id: &str) -> Value {
    json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed" })
}

impl Fixture {
    /// A project with a few committed files and a task of it, its first turn under way.
    async fn start() -> Self {
        Self::start_as("bypassPermissions", true).await
    }

    async fn start_as(mode: &str, review: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        fs::create_dir_all(&root).unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.name", "Test"],
            &["config", "user.email", "test@example.invalid"],
            &["config", "commit.gpgsign", "false"],
        ] {
            git(&root, args);
        }
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), "one\ntwo\nthree\n").unwrap();
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base"]);
        let agents = base.join("config/agents");
        fs::create_dir_all(&agents).unwrap();
        let script = base.join("agent.sh");
        fs::write(&script, AGENT).unwrap();
        fs::write(
            agents.join("claude-acp.toml"),
            format!("command = \"/bin/sh\"\nargs = [{}]\n", serde_json::to_string(&script).unwrap()),
        )
        .unwrap();
        let host = Arc::new(Host::new(common::host_config(&base)));
        host.trust.decide(&root, true, false).unwrap();
        host.global_settings.set(SettingsScope::Global, "agents.reviewEdits", review.into()).unwrap();
        host.open_project("main", &root).unwrap();
        let task = agent_create(
            &host,
            "main",
            NewAgentTask {
                provider: "claude-acp".into(),
                config: vec![AgentConfigChoice { id: "mode".into(), value: mode.into() }],
                prompt: AgentPrompt { text: "Edit".into(), ..Default::default() },
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(task.isolation, Isolation::Local);
        let f = Self { host, root, base, id: task.id, _tmp: tmp };
        f.prompted().await;
        f
    }

    async fn prompted(&self) {
        let started = self.base.join("started");
        until("the agent gets the prompt", || started.exists()).await;
        fs::remove_file(started).unwrap();
    }

    async fn say(&self, updates: &[(&str, Value)]) {
        let lines: String = updates
            .iter()
            .map(|(session, update)| {
                let params = json!({ "sessionId": session, "update": update });
                format!("{}\n", json!({ "jsonrpc": "2.0", "method": "session/update", "params": params }))
            })
            .collect();
        let said = self.base.join("said");
        let _ = fs::remove_file(&said);
        fs::write(self.base.join("next"), lines).unwrap();
        fs::rename(self.base.join("next"), self.base.join("say")).unwrap();
        until("the agent speaks", || said.exists()).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    /// The list Claude Code sends as `background_tasks_changed`.
    async fn background(&self, kinds: &[&str]) {
        let tasks: Vec<_> = kinds.iter().map(|k| json!({ "task_id": format!("{k}-1"), "task_type": k })).collect();
        self.say(&[("review", json!({ "sessionUpdate": "openidea_background_tasks", "tasks": tasks }))]).await;
    }

    async fn launch_subagent(&self) {
        self.subagent_runs("review", "child").await;
        self.background(&["local_agent"]).await;
    }

    /// Subagent `id` of `parent` starts, or goes on after it had ended.
    async fn subagent_runs(&self, parent: &str, id: &str) {
        let state = json!({ "state": "running" });
        let update =
            json!({ "sessionUpdate": "subagent_update", "sessionId": id, "title": "general-purpose", "state": state });
        self.say(&[(parent, update)]).await;
    }

    async fn subagent_ends(&self, parent: &str, id: &str, reason: &str) {
        let state = json!({ "state": "idle", "stopReason": reason });
        self.say(&[(parent, json!({ "sessionUpdate": "subagent_update", "sessionId": id, "state": state }))]).await;
    }

    /// The subagent's or (`review`) the agent's own Edit of `name`, with its file change.
    async fn edit(&self, session: &str, name: &str, text: &str) -> PathBuf {
        let (id, call) = self.edit_call(name, text);
        self.say(&[(session, call)]).await;
        let path = self.write(name, text);
        self.say(&[(session, edit_done(&id))]).await;
        path
    }

    fn edit_call(&self, name: &str, text: &str) -> (String, Value) {
        static CALLS: AtomicU32 = AtomicU32::new(0);
        let path = self.root.join(name);
        let old = fs::read_to_string(&path).unwrap_or_default();
        let id = format!("edit-{}", CALLS.fetch_add(1, Ordering::Relaxed));
        let content = json!([{ "type": "diff", "path": path, "oldText": old, "newText": text }]);
        let call = json!({ "sessionUpdate": "tool_call", "toolCallId": id, "kind": "edit", "title": "Edit",
            "status": "in_progress", "content": content });
        (id, call)
    }

    fn write(&self, name: &str, text: &str) -> PathBuf {
        let path = self.root.join(name);
        fs::write(&path, text).unwrap();
        self.host.project("main").unwrap().agents.notify_fs_changes(std::slice::from_ref(&path), false);
        path
    }

    async fn end_turn(&self) {
        fs::write(self.base.join("finish"), "").unwrap();
        self.status(AgentStatus::Ready).await;
    }

    /// Claude Code wakes itself to report its subagent: a turn of its own, without a message.
    async fn wakes(&self) {
        self.say(&[("review", session_state("running"))]).await;
        self.status(AgentStatus::Running).await;
    }

    async fn rests(&self) {
        self.say(&[("review", session_state("idle"))]).await;
        self.status(AgentStatus::Ready).await;
    }

    async fn status(&self, status: AgentStatus) {
        let project = self.host.project("main").unwrap();
        until("the task's status", || project.agents.task_snapshot(&self.id).is_some_and(|t| t.status == status)).await;
    }

    /// The queue once the two seconds a write may wait for its author are over.
    async fn queue(&self) -> Vec<AgentReviewFile> {
        tokio::time::sleep(Duration::from_millis(2600)).await;
        agent_review_files(&self.host, "main").await.unwrap()
    }

    /// What the changes waiting in `name` replaced.
    async fn waiting(&self, name: &str) -> Vec<String> {
        let hunks = agent_review_hunks(&self.host, "main", self.root.join(name)).await.unwrap().hunks;
        hunks.into_iter().map(|h| h.old_text).collect()
    }

    async fn undo_all(&self) {
        let files = agent_review_files(&self.host, "main").await.unwrap();
        let targets = files.into_iter().map(|f| AgentReviewTarget { path: f.path, revision: f.revision }).collect();
        agent_review_undo_files(&self.host, "main", targets).await.unwrap();
    }

    /// The user's next message.
    async fn prompt(&self) {
        let prompt = AgentPrompt { text: "More".into(), ..Default::default() };
        agent_prompt(&self.host, "main", self.id.clone(), prompt, false).await.unwrap();
    }

    /// The user types over line `line` of `name` in the editor and saves.
    async fn user_edits(&self, name: &str, line: usize, text: &str) {
        let docs = self.host.project("main").unwrap().documents.clone();
        let doc = docs.open(&self.root.join(name)).unwrap();
        let from: usize = doc.text.split_inclusive('\n').take(line).map(str::len).sum();
        let to = from + doc.text.split_inclusive('\n').nth(line).unwrap().len();
        let change = TextChange { from: from as u32, to: to as u32, insert: text.into() };
        docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
        doc_save(&self.host, "main", doc.id).await.unwrap();
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.root.join(name)).unwrap()
    }

    async fn queued(&self) -> Vec<String> {
        let files = self.queue().await;
        files.iter().map(|f| f.path.0.file_name().unwrap().to_string_lossy().into_owned()).collect()
    }
}

/// The control: the same subagent, the same edit, the turn still under way.
#[tokio::test(flavor = "multi_thread")]
async fn a_subagent_edit_during_the_turn_waits_for_review() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["a"]);
    f.end_turn().await;
    assert_eq!(f.queued().await, ["a"]);
}

/// The bug: the turn has ended, only the background subagent works.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_subagent_edit_after_the_turn_waits_for_review() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["a"]);
}

/// The same with a file already waiting: the subagent's line must not pass for accepted.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_subagent_edit_of_a_waiting_file_waits_too() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.edit("review", "a", "ONE\ntwo\nthree\n").await;
    f.end_turn().await;
    assert_eq!(f.queued().await, ["a"]);
    f.edit("child", "a", "ONE\ntwo\nTHREE\n").await;
    f.queue().await;
    assert_eq!(f.waiting("a").await, ["one\n", "three\n"]);
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nthree\n");
}

/// While only a background command runs, what changes is the user's.
#[tokio::test(flavor = "multi_thread")]
async fn a_user_edit_beside_a_background_command_is_not_reviewed() {
    let f = Fixture::start().await;
    f.background(&["local_bash"]).await;
    f.end_turn().await;
    f.write("a", "one\nmine\nthree\n");
    assert!(f.queued().await.is_empty());
}

/// What no edit of the subagent names, or was written after it, is not its own though it works on.
#[tokio::test(flavor = "multi_thread")]
async fn what_others_write_beside_a_background_subagent_is_not_reviewed() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.edit("review", "a", "ONE\ntwo\nthree\n").await;
    f.end_turn().await;
    f.edit("child", "b", "ONE\ntwo\nthree\n").await;
    f.write("c", "one\nmine\nthree\n");
    assert_eq!(f.queued().await, ["a", "b"]);
    // Files the agent and its subagent named before.
    f.write("a", "ONE\ntwo\nmine\n");
    f.write("b", "ONE\ntwo\nmine\n");
    assert_eq!(f.queued().await, ["a", "b"]);
    for name in ["a", "b"] {
        assert_eq!(f.waiting(name).await, ["one\n"], "{name}");
    }
    f.undo_all().await;
    for name in ["a", "b"] {
        assert_eq!(f.read(name), "one\ntwo\nmine\n", "{name}");
    }
    assert_eq!(f.read("c"), "one\nmine\nthree\n");
}

/// While a turn's subagent works, whatever is written counts as the agent's. What no edit card
/// names may be someone else's all the same, and says so, also once an Undo of it is taken back.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_no_edit_names_is_marked_as_of_an_unknown_author() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    f.write("b", "one\nmine\nthree\n");
    f.user_edits("c", 1, "typed\n").await;
    let marks = |files: Vec<AgentReviewFile>| files.iter().map(|f| (f.new_file, f.unconfirmed)).collect::<Vec<_>>();
    assert_eq!(f.queued().await, ["a", "b"]);
    assert_eq!(marks(f.queue().await), [(false, false), (false, true)]);
    f.end_turn().await;
    assert_eq!(marks(f.queue().await), [(false, false), (false, true)]);
    f.undo_all().await;
    assert!(f.queued().await.is_empty());
    for (name, text) in [("a", "one\nTWO\nthree\n"), ("b", "one\nmine\nthree\n")] {
        f.write(name, text);
    }
    assert_eq!(marks(f.queue().await), [(false, false), (false, true)]);
    // A card that comes later takes the mark off.
    f.prompt().await;
    f.prompted().await;
    f.edit("review", "b", "ONE\nmine\nthree\n").await;
    assert_eq!(marks(f.queue().await), [(false, false), (false, false)]);
}

/// The user works in the very file the subagent edits: Undo takes back the subagent's line only.
#[tokio::test(flavor = "multi_thread")]
async fn undo_of_a_background_subagents_edit_keeps_the_users_lines() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.user_edits("a", 0, "first\n").await;
    f.edit("child", "a", "first\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["a"]);
    f.user_edits("a", 2, "last\n").await;
    assert_eq!(f.queued().await, ["a"]);
    assert_eq!(f.waiting("a").await, ["two\n"]);
    f.undo_all().await;
    assert_eq!(f.read("a"), "first\ntwo\nlast\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn each_background_subagents_edits_wait_while_it_works() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.subagent_runs("review", "second").await;
    f.end_turn().await;
    f.subagent_ends("review", "child", "end_turn").await;
    f.edit("second", "a", "ONE\ntwo\nthree\n").await;
    f.subagent_runs("second", "nested").await;
    f.subagent_ends("review", "second", "end_turn").await;
    f.edit("nested", "made", "new\n").await;
    let files = f.queue().await;
    assert_eq!(files.iter().map(|f| (f.new_file, f.unconfirmed)).collect::<Vec<_>>(), [(false, false), (true, false)]);
    // With the last one gone nobody's work is left: a commit made outside the IDE is the user's.
    f.subagent_ends("second", "nested", "end_turn").await;
    f.background(&[]).await;
    assert_eq!(f.queued().await, ["a", "made"]);
    git(&f.root, &["add", "."]);
    git(&f.root, &["commit", "-qm", "user"]);
    assert!(f.queued().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_left_after_a_background_subagent_does_not_prolong_the_review() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.background(&["local_agent", "local_bash"]).await;
    f.end_turn().await;
    f.edit("child", "a", "ONE\ntwo\nthree\n").await;
    f.write("b", "one\nbuilt\nthree\n");
    assert_eq!(f.queued().await, ["a"]);
    // Stopped halfway: what it has done waits on.
    f.subagent_ends("review", "child", "cancelled").await;
    f.background(&["local_bash"]).await;
    f.write("a", "ONE\ntwo\nbuilt\n");
    f.write("c", "one\nbuilt\nthree\n");
    assert_eq!(f.queued().await, ["a"]);
    assert_eq!(f.waiting("a").await, ["one\n"]);
}

/// A message sent while the subagent works starts a turn of its own: nothing the subagent wrote
/// before or as it started is taken for what the files held before the agent.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_subagents_edits_wait_across_the_next_message() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.edit("child", "a", "ONE\ntwo\nthree\n").await;
    let names: Vec<_> = (0..40).map(|i| format!("made{i:02}")).collect();
    let calls: Vec<_> = names.iter().map(|name| f.edit_call(name, "new\n")).collect();
    f.say(&calls.iter().map(|(_, call)| ("child", call.clone())).collect::<Vec<_>>()).await;
    let writes = async {
        for name in &names {
            f.write(name, "new\n");
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    };
    tokio::join!(writes, async {
        f.prompt().await;
        f.prompted().await;
    });
    f.say(&calls.iter().map(|(id, _)| ("child", edit_done(id))).collect::<Vec<_>>()).await;
    f.edit("child", "a", "ONE\ntwo\nTHREE\n").await;
    let expected: Vec<_> = ["a".to_owned()].into_iter().chain(names).collect();
    assert_eq!(f.queued().await, expected);
    assert_eq!(f.waiting("a").await, ["one\n", "three\n"]);
    f.end_turn().await;
    assert_eq!(f.queued().await, expected);
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nthree\n");
    assert!(!f.root.join("made00").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_subagent_resumed_in_a_later_turn_is_reviewed_after_it() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.subagent_ends("review", "child", "end_turn").await;
    f.end_turn().await;
    f.prompt().await;
    f.prompted().await;
    f.subagent_runs("review", "child").await;
    f.end_turn().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["a"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_background_subagent_follows_the_mode_and_the_setting() {
    let f = Fixture::start_as("default", true).await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    assert!(f.queued().await.is_empty());

    let f = Fixture::start_as("bypassPermissions", false).await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    let switch =
        |on: bool| settings_set(&f.host, "main", SettingsScope::Global, "agents.reviewEdits".into(), on.to_string());
    switch(true).await.unwrap();
    f.edit("child", "b", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["b"]);
    switch(false).await.unwrap();
    f.edit("child", "c", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["b"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_agents_edit_in_a_turn_it_started_itself_waits_for_review() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.end_turn().await;
    f.subagent_ends("review", "child", "end_turn").await;
    f.background(&[]).await;
    f.wakes().await;
    f.edit("review", "a", "one\nTWO\nthree\n").await;
    f.edit("review", "made", "new\n").await;
    assert_eq!(f.queued().await, ["a", "made"]);
    f.rests().await;
    assert_eq!(f.queued().await, ["a", "made"]);
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nthree\n");
    assert!(!f.root.join("made").exists());
}

/// Measured from where that turn began: what others wrote before it or beside it is theirs.
#[tokio::test(flavor = "multi_thread")]
async fn what_others_write_around_a_turn_the_agent_started_itself_is_not_reviewed() {
    let f = Fixture::start().await;
    f.edit("review", "b", "ONE\ntwo\nthree\n").await;
    f.end_turn().await;
    f.write("a", "one\ntwo\nmine\n");
    f.write("c", "one\nmine\nthree\n");
    f.wakes().await;
    f.edit("review", "a", "ONE\ntwo\nmine\n").await;
    // Named by the turn before, not by this one.
    f.write("b", "ONE\ntwo\nmine\n");
    assert_eq!(f.queued().await, ["a", "b"]);
    f.rests().await;
    f.write("made", "mine\n");
    assert_eq!(f.queued().await, ["a", "b"]);
    for name in ["a", "b"] {
        assert_eq!(f.waiting(name).await, ["one\n"], "{name}");
    }
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nmine\n");
    assert_eq!(f.read("b"), "one\ntwo\nmine\n");
    assert_eq!(f.read("c"), "one\nmine\nthree\n");
}

/// A message sent during it waits for its end and starts an ordinary turn.
#[tokio::test(flavor = "multi_thread")]
async fn edits_of_a_turn_the_agent_started_itself_wait_across_the_next_message() {
    let f = Fixture::start().await;
    f.end_turn().await;
    // Not committed: the text to go back to is only in the copies made as that turn began.
    f.user_edits("a", 2, "mine\n").await;
    f.user_edits("b", 2, "mine\n").await;
    f.wakes().await;
    f.edit("review", "a", "ONE\ntwo\nmine\n").await;
    f.prompt().await;
    f.edit("review", "b", "ONE\ntwo\nmine\n").await;
    f.say(&[("review", session_state("idle"))]).await;
    f.prompted().await;
    f.edit("review", "a", "ONE\nTWO\nmine\n").await;
    f.end_turn().await;
    assert_eq!(f.queued().await, ["a", "b"]);
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nmine\n");
    assert_eq!(f.read("b"), "one\ntwo\nmine\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn edits_of_a_stopped_turn_the_agent_started_itself_wait() {
    let f = Fixture::start().await;
    f.end_turn().await;
    f.wakes().await;
    f.edit("review", "a", "one\nTWO\nthree\n").await;
    agent_cancel(&f.host, "main", f.id.clone(), None).unwrap();
    f.rests().await;
    f.write("b", "one\nmine\nthree\n");
    assert_eq!(f.queued().await, ["a"]);
    // That turn over, a commit made outside the IDE is the user's.
    git(&f.root, &["commit", "-qam", "user"]);
    assert!(f.queued().await.is_empty());
}

/// It can begin while the turn before it still settles.
#[tokio::test(flavor = "multi_thread")]
async fn a_turn_the_agent_starts_as_another_ends_is_reviewed() {
    let f = Fixture::start().await;
    f.say(&[("review", session_state("running"))]).await;
    fs::write(f.base.join("finish"), "").unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    f.status(AgentStatus::Running).await;
    f.edit("review", "a", "one\nTWO\nthree\n").await;
    assert_eq!(f.queued().await, ["a"]);
    f.rests().await;
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nthree\n");
}

/// A subagent it starts, or resumes, goes on after it.
#[tokio::test(flavor = "multi_thread")]
async fn a_subagent_of_a_turn_the_agent_started_itself_is_reviewed_after_it() {
    let f = Fixture::start().await;
    f.launch_subagent().await;
    f.subagent_ends("review", "child", "end_turn").await;
    f.end_turn().await;
    f.wakes().await;
    f.subagent_runs("review", "child").await;
    f.rests().await;
    f.edit("child", "a", "one\nTWO\nthree\n").await;
    f.write("b", "one\nmine\nthree\n");
    assert_eq!(f.queued().await, ["a"]);
    f.undo_all().await;
    assert_eq!(f.read("a"), "one\ntwo\nthree\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_the_agent_started_itself_follows_the_mode_and_the_setting() {
    for (mode, review) in [("default", true), ("bypassPermissions", false)] {
        let f = Fixture::start_as(mode, review).await;
        f.end_turn().await;
        f.wakes().await;
        f.edit("review", "a", "one\nTWO\nthree\n").await;
        assert!(f.queued().await.is_empty(), "{mode}");
        f.rests().await;
        assert!(f.queued().await.is_empty(), "{mode}");
    }
}
