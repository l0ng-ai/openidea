use crate::common;
use ide_agent::{
    AgentConfigChoice, AgentPrompt, AgentStatus, Isolation, NewAgentTask,
    review::{AgentReviewFile, AgentReviewKeep, AgentReviewLines, AgentReviewTarget},
};
use ide_core::{ChangeSet, FileEdit, Pos, Range, RequestId, TextChange, TextEdit, WorkspaceEdit};
use ide_host::{
    Host,
    ops::{
        Channel,
        agent::*,
        doc::{doc_autosave, doc_save},
        fs::*,
        lsp::{redo_workspace_edit, undo_workspace_edit},
        project::settings_set,
        refactor::{refactor_copy_files, refactor_move_files, refactor_undo_file_move},
        vcs::vcs_commit,
    },
};
use ide_workspace::{
    FileMove, SettingsScope,
    documents::{DocumentObserver, EditOrigin},
};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

struct Fixture {
    /// The user's "Review edits in the editor".
    review: bool,
    host: Arc<Host>,
    root: PathBuf,
    tmp: tempfile::TempDir,
}

fn git(root: &Path, args: &[&str]) {
    let output = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn init(root: &Path) {
    fs::create_dir_all(root).unwrap();
    git(root, &["init", "-q", "-b", "main"]);
    git(root, &["config", "user.name", "Test"]);
    git(root, &["config", "user.email", "test@example.invalid"]);
    git(root, &["config", "commit.gpgsign", "false"]);
}

async fn until(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(30), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        init(&root);
        let agents = base.join("config/agents");
        fs::create_dir_all(&agents).unwrap();
        let script = base.join("agent.sh");
        fs::write(&script, r#"#!/bin/sh
dir=${0%/*}
while IFS= read -r line; do
    case "$line" in
        *'"id":'*) rest=${line#*\"id\":}; id=${rest%%,*}; id=${id%%\}*} ;;
        *) continue ;;
    esac
    case "$line" in
        *'"method":"initialize"'*) result='{"protocolVersion":1,"agentCapabilities":{}}' ;;
        *'"method":"session/new"'*)
            while [ -f "$dir/hold" ]; do sleep 0.02; done
            result='{"sessionId":"review","configOptions":[{"id":"mode","category":"mode","type":"select","name":"Mode","currentValue":"acceptEdits","options":[{"value":"default","name":"Default"},{"value":"acceptEdits","name":"Accept edits"},{"value":"bypassPermissions","name":"Bypass"}]}]}' ;;
        *'"method":"session/prompt"'*)
            if [ ! -f "$dir/quiet" ]; then
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"review","update":{"sessionUpdate":"tool_call","toolCallId":"command","kind":"execute","title":"Write","status":"in_progress"}}}'
            fi
            if [ -f "$dir/background" ]; then
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"review","update":{"sessionUpdate":"openidea_background_tasks","tasks":[{"task_id":"job","task_type":"shell"}]}}}'
            fi
            touch "$dir/started"
            while [ -d "$dir" ] && [ ! -f "$dir/finish" ]; do sleep 0.02; done
            if [ -f "$dir/late" ]; then
                echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"review","update":{"sessionUpdate":"tool_call","toolCallId":"edit","kind":"edit","title":"Edit","status":"completed","content":[{"type":"diff","path":"late.txt","oldText":"","newText":"reported"}]}}}'
            fi
            result='{"stopReason":"end_turn"}' ;;
        *) result='{}' ;;
    esac
    printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done
"#).unwrap();
        fs::write(
            agents.join("claude-acp.toml"),
            format!("command = \"/bin/sh\"\nargs = [{}]\n", serde_json::to_string(&script).unwrap()),
        )
        .unwrap();
        let host = Arc::new(Host::new(common::host_config(&base)));
        Self { review: true, host, root, tmp }
    }

    fn write(&self, name: &str, text: &str) -> PathBuf {
        let path = self.root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    fn commit(&self) {
        git(&self.root, &["add", "."]);
        git(&self.root, &["commit", "-qm", "snapshot"]);
    }

    async fn start(&self) -> String {
        self.start_in(None).await
    }

    /// A task of `folder` (the project itself without one).
    async fn start_in(&self, folder: Option<&Path>) -> String {
        let id = self.begin_in(folder).await;
        until(|| self.tmp.path().join("started").exists()).await;
        id
    }

    /// Sends a task's first message without waiting for the agent to get it.
    async fn begin_in(&self, folder: Option<&Path>) -> String {
        self.begin(folder, "acceptEdits").await
    }

    /// A task of the project in `mode`.
    async fn start_as(&self, mode: &str) -> String {
        let id = self.begin(None, mode).await;
        until(|| self.tmp.path().join("started").exists()).await;
        id
    }

    async fn begin(&self, folder: Option<&Path>, mode: &str) -> String {
        let _ = fs::remove_file(self.tmp.path().join("started"));
        let _ = fs::remove_file(self.tmp.path().join("finish"));
        self.host.trust.decide(&self.root, true, false).unwrap();
        if self.review {
            self.host.global_settings.set(SettingsScope::Global, "agents.reviewEdits", true.into()).unwrap();
        }
        self.host.open_project("main", &self.root).unwrap();
        let task = agent_create(
            &self.host,
            "main",
            NewAgentTask {
                provider: "claude-acp".into(),
                project_root: folder.map(|p| p.to_path_buf().into()),
                config: vec![AgentConfigChoice { id: "mode".into(), value: mode.into() }],
                prompt: AgentPrompt { text: "Edit".into(), ..Default::default() },
                ..Default::default()
            },
        )
        .await
        .unwrap();
        task.id
    }

    fn notify(&self, paths: &[PathBuf]) {
        self.host.project("main").unwrap().agents.notify_fs_changes(paths, false);
    }

    async fn finish(&self, id: &str) -> Vec<AgentReviewFile> {
        fs::write(self.tmp.path().join("finish"), "").unwrap();
        let project = self.host.project("main").unwrap();
        until(|| project.agents.task_snapshot(id).is_some_and(|t| t.status == AgentStatus::Ready)).await;
        agent_review_files(&self.host, "main").await.unwrap()
    }

    async fn undo_remaining(&self, path: &Path, expected: &str) {
        let project = self.host.project("main").unwrap();
        let docs = &project.documents;
        let doc = docs.open(path).unwrap();
        let mut lines: Vec<_> = doc.text.split_inclusive('\n').map(String::from).collect();
        let hunks = project.agents.review_hunks(path).unwrap().hunks;
        assert!(!hunks.is_empty());
        for h in hunks.into_iter().rev() {
            lines.splice(h.start as usize..(h.start + h.lines) as usize, [h.old_text]);
        }
        docs.replace_all(doc.id, &lines.concat()).unwrap();
        docs.save(doc.id).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), expected);
        assert!(agent_review_files(&self.host, "main").await.unwrap().is_empty());
    }

    async fn commit_ide(&self, amend: bool) {
        vcs_commit(
            &self.host,
            "main",
            Some(self.root.clone()),
            "selected".into(),
            ide_vcs::CommitOptions { amend, ..Default::default() },
            RequestId(7),
            ide_host::ops::Channel::new(|_| {}),
        )
        .await
        .unwrap();
    }

    async fn count(&self, count: usize) {
        let project = self.host.project("main").unwrap();
        project.agents.notify_vcs_changes(std::slice::from_ref(&self.root), false);
        until(|| project.agents.review_files().len() == count).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn ai_policy_refuses_new_agent_tasks_in_noai_project() {
    let f = Fixture::new();
    f.host.trust.decide(&f.root, true, false).unwrap();
    f.host.open_project("main", &f.root).unwrap();
    let request = || NewAgentTask {
        provider: "claude-acp".into(),
        prompt: AgentPrompt { text: "Say hi".into(), ..Default::default() },
        idle: true,
        ..Default::default()
    };
    // `.noai` in the project root refuses new agent tasks until the marker is removed.
    fs::write(f.root.join(".noai"), "").unwrap();
    let err = agent_create(&f.host, "main", request()).await.unwrap_err();
    assert!(err.message.contains(".noai"), "{}", err.message);
    // Nor are interrupted ones picked up again.
    let err = agent_reconcile_interrupted(&f.host, "main").await.map(|_| ()).unwrap_err();
    assert!(err.message.contains(".noai"), "{}", err.message);
    let err = agent_resume_all_interrupted(&f.host, "main").await.unwrap_err();
    assert!(err.message.contains(".noai"), "{}", err.message);
    fs::remove_file(f.root.join(".noai")).unwrap();
    let task = agent_create(&f.host, "main", request()).await.unwrap();
    agent_delete(&f.host, "main", task.id, true, None).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_untrusted() {
    let f = Fixture::new();
    f.host.trust.decide(&f.root, false, false).unwrap();
    f.host.open_project("main", &f.root).unwrap();
    let denied = f.host.require_trust("main").unwrap_err().kind;
    assert_eq!(agent_review_files(&f.host, "main").await.unwrap_err().kind, denied);
    assert_eq!(agent_review_hunks(&f.host, "main", f.root.join("a")).await.unwrap_err().kind, denied);
    assert_eq!(agent_review_undo_files(&f.host, "main", Vec::new()).await.unwrap_err().kind, denied);
    assert_eq!(agent_review_keep(&f.host, "main", Vec::new()).await.unwrap_err().kind, denied);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_attribution() {
    let f = Fixture::new();
    let a = f.write("a", "old\n");
    let b = f.write("b", "old\n");
    let c = f.write("c", "old\n");
    let d = f.write("d", "old\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "immediate\n");
    let project = f.host.project("main").unwrap();
    let docs = &project.documents;
    let user = docs.open(&b).unwrap();
    docs.edit(user.id, user.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "mine".into() }] })
        .unwrap();
    docs.save(user.id).unwrap();
    docs.close(user.id);
    let open = docs.open(&d).unwrap();
    docs.edit(open.id, open.version, ChangeSet { changes: vec![TextChange { from: 0, to: 3, insert: "mine".into() }] })
        .unwrap();
    docs.save(open.id).unwrap();
    docs.apply_agent_workspace_edit(&WorkspaceEdit {
        files: vec![FileEdit::Edit {
            path: c.clone().into(),
            version: None,
            edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "tool".into() }],
        }],
        ..Default::default()
    })
    .unwrap();
    f.notify(&[a.clone(), b, c.clone(), d]);
    let files = f.finish(&id).await;
    assert_eq!(files.iter().map(|x| &x.path.0).collect::<Vec<_>>(), [&a, &c]);
    assert_eq!(agent_review_hunks(&f.host, "main", a).await.unwrap().hunks[0].old_text, "old\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_foreign_writes() {
    let f = Fixture::new();
    fs::write(f.tmp.path().join("quiet"), "").unwrap();
    fs::write(f.tmp.path().join("late"), "").unwrap();
    let id = f.start().await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let other = f.write("external.txt", "outside");
    let late = f.write("late.txt", "reported");
    f.notify(&[other, late.clone()]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path.0, late);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_untracked() {
    for committed in [false, true] {
        let f = Fixture::new();
        f.write(".gitignore", "open\nclosed\n");
        if committed {
            f.commit();
        }
        let paths = ["a", "folder/b", "open", "closed", "node_modules/c"].map(|p| f.write(p, "first\nold\nlast\n"));
        let id = f.start().await;
        let project = f.host.project("main").unwrap();
        project.documents.open(&paths[2]).unwrap();
        for path in &paths {
            fs::write(path, "first\nchanged\nlast\n").unwrap();
        }
        project.documents.on_disk_changed(&paths);
        let new = f.write("created", "first\nsecond\n");
        f.notify(&paths);
        let files = f.finish(&id).await;
        assert_eq!(files.len(), 4);
        for path in &paths[..3] {
            let file = files.iter().find(|f| f.path.0 == *path).unwrap();
            assert!(!file.new_file);
            let hunks = project.agents.review_hunks(path).unwrap().hunks;
            assert_eq!(hunks.len(), 1);
            assert_eq!((hunks[0].start, hunks[0].lines), (1, 1));
        }
        assert!(files.iter().any(|f| f.path.0 == new && f.new_file && f.hunks == 1));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_untracked_ignore_rules_and_copy_limit() {
    let f = Fixture::new();
    f.write(".gitignore", "hidden\n");
    f.commit();
    let hidden = f.write("hidden", "original");
    for i in 0..5000 {
        f.write(&format!("small/{i}"), "x");
    }
    let excess = f.write("large", "original");
    let id = f.start().await;
    f.write(".gitignore", "");
    f.write("hidden", "updated");
    f.write("large", "updated");
    let files = f.finish(&id).await;
    assert!(!files.iter().any(|f| f.path.0 == hidden || f.path.0 == excess));
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_source_and_agent_review_commit_lines_unrelated_amend() {
    for ide in [false, true] {
        let f = Fixture::new();
        let path = f.write("a", "base\n");
        f.commit();
        let id = f.start().await;
        f.write("a", "agent\n");
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        if ide {
            git(&f.root, &["add", "a"]);
            f.commit_ide(false).await;
        } else {
            f.commit();
        }
        let files = f.finish(&id).await;
        assert_eq!(files.len(), if ide { 0 } else { 1 });
        if !ide {
            f.count(1).await;
            assert_eq!(agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks[0].old_text, "base\n");
            f.write("other", "other");
            git(&f.root, &["add", "other"]);
            f.commit_ide(true).await;
            assert_eq!(agent_review_files(&f.host, "main").await.unwrap().len(), 1);
            f.undo_remaining(&path, "base\n").await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_source_external_and_background() {
    for background in [false, true] {
        let f = Fixture::new();
        f.write("a", "base\n");
        f.commit();
        if background {
            fs::write(f.tmp.path().join("background"), "").unwrap();
        }
        let id = f.start().await;
        f.write("a", "agent\n");
        assert_eq!(f.finish(&id).await.len(), 1);
        f.commit();
        let project = f.host.project("main").unwrap();
        project.agents.notify_vcs_changes(&[], true);
        if background {
            assert!(!project.agents.task_snapshot(&id).unwrap().background.is_empty());
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert_eq!(project.agents.review_files().len(), 1);
        } else {
            f.count(0).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_lines_partial_hunk_and_full_file() {
    let f = Fixture::new();
    let path = f.write("a", "a\nb\ngap\nc\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "A\nB\ngap\nC\n");
    assert_eq!(f.finish(&id).await[0].hunks, 2);
    let range = ide_vcs::HunkRange { start: 0, lines: 2, old_start: 0, old_lines: 2 };
    let partial = ide_vcs::PartialCommitFile {
        path: path.clone().into(),
        hunks: vec![],
        prepared: None,
        line_hunks: vec![ide_vcs::PartialCommitHunk {
            range,
            old_text: "a\nb\n".into(),
            new_text: "A\nB\n".into(),
            additions: vec![0],
            deletions: vec![0],
        }],
    };
    vcs_commit(
        &f.host,
        "main",
        Some(f.root.clone()),
        "first".into(),
        ide_vcs::CommitOptions { partial: vec![partial], ..Default::default() },
        RequestId(8),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
    assert_eq!(hunks.len(), 2);
    assert_eq!((hunks[0].start, hunks[0].old_text.as_str()), (1, "b\n"));
    f.undo_remaining(&path, "A\nb\ngap\nc\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_lines_whole_file_and_agent_review_commit_source_idle() {
    let f = Fixture::new();
    f.write("a", "base\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "changed\n");
    assert_eq!(f.finish(&id).await.len(), 1);
    f.write("other", "unrelated");
    git(&f.root, &["add", "other"]);
    f.commit_ide(false).await;
    assert_eq!(agent_review_files(&f.host, "main").await.unwrap().len(), 1);
    git(&f.root, &["add", "a"]);
    f.commit_ide(false).await;
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_lines_nested_repositories() {
    let f = Fixture::new();
    let nested = f.root.join("nested");
    f.write("a", "old\n");
    f.commit();
    init(&nested);
    f.write("nested/a", "old\n");
    git(&nested, &["add", "a"]);
    git(&nested, &["commit", "-qm", "base"]);
    let id = f.start().await;
    let outer = f.write("a", "new\n");
    f.write("nested/a", "new\n");
    assert_eq!(f.finish(&id).await.len(), 2);
    git(&nested, &["commit", "-qam", "inner"]);
    f.count(1).await;
    assert_eq!(agent_review_files(&f.host, "main").await.unwrap()[0].path.0, outer);
    f.undo_remaining(&outer, "old\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_git_moves() {
    let f = Fixture::new();
    let path = f.write("a", "old\n");
    f.commit();
    git(&f.root, &["checkout", "-qb", "other"]);
    f.write("unrelated", "branch\n");
    f.commit();
    git(&f.root, &["checkout", "-q", "main"]);
    let id = f.start().await;
    f.write("a", "pending\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    git(&f.root, &["checkout", "-q", "other"]);
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path.0, path);
    git(&f.root, &["reset", "--hard", "main"]);
    f.count(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_git_moves_without_reflog() {
    let f = Fixture::new();
    f.write("a", "old\n");
    f.commit();
    git(&f.root, &["config", "core.logAllRefUpdates", "false"]);
    let id = f.start().await;
    f.write("a", "pending\n");
    f.commit();
    assert_eq!(f.finish(&id).await.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_files_temporary_write_rename_and_delete() {
    let f = Fixture::new();
    let path = f.write("a", "old\nkeep\nmore\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "first\nkeep\nmore\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    let temp = f.write("tmp", "second\nkeep\nmore\n");
    fs::rename(temp, &path).unwrap();
    let next = f.root.join("renamed");
    fs::rename(&path, &next).unwrap();
    f.notify(&[path, next.clone()]);
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path.0, next);
    assert!(!files[0].new_file);
    assert_eq!(agent_review_hunks(&f.host, "main", next.clone()).await.unwrap().hunks[0].old_text, "old\n");
    fs::remove_file(&next).unwrap();
    f.notify(&[next]);
    f.count(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_foreign_writes_command_and_unknown_clock() {
    for quiet in [true, false] {
        let f = Fixture::new();
        if quiet {
            fs::write(f.tmp.path().join("quiet"), "").unwrap();
        }
        let id = f.start().await;
        let path = f.write("output", "written");
        if quiet {
            fs::File::options().write(true).open(&path).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap();
        }
        f.notify(std::slice::from_ref(&path));
        let files = f.finish(&id).await;
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path.0, path);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_lines_gutter_selection_includes_adjacent_user_line() {
    let f = Fixture::new();
    let path = f.write("a", "old\nuser\ngap\nlast\n");
    f.commit();
    f.write("a", "old\nmine\ngap\nlast\n");
    let id = f.start().await;
    f.write("a", "first\nmine\ngap\nsecond\n");
    assert_eq!(f.finish(&id).await[0].hunks, 2);
    let partial = ide_vcs::PartialCommitFile {
        path: path.clone().into(),
        hunks: vec![ide_vcs::HunkRange { start: 0, lines: 2, old_start: 0, old_lines: 2 }],
        line_hunks: vec![],
        prepared: None,
    };
    vcs_commit(
        &f.host,
        "main",
        Some(f.root.clone()),
        "first".into(),
        ide_vcs::CommitOptions { partial: vec![partial], ..Default::default() },
        RequestId(9),
        ide_host::ops::Channel::new(|_| {}),
    )
    .await
    .unwrap();
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
    assert_eq!(hunks.len(), 1);
    assert_eq!((hunks[0].start, hunks[0].old_text.as_str()), (3, "last\n"));
    f.undo_remaining(&path, "first\nmine\ngap\nlast\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_lines_amend_does_not_accept_previous_agent_commit() {
    let f = Fixture::new();
    let path = f.write("a", "old\ngap\nlast\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "first\ngap\nlast\n");
    f.commit();
    f.write("a", "first\ngap\nsecond\n");
    assert_eq!(f.finish(&id).await[0].hunks, 2);
    git(&f.root, &["add", "a"]);
    f.commit_ide(true).await;
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
    assert_eq!(hunks.len(), 1);
    assert_eq!((hunks[0].start, hunks[0].old_text.as_str()), (0, "old\n"));
    f.undo_remaining(&path, "old\ngap\nsecond\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_git_moves_stash() {
    let f = Fixture::new();
    f.write("a", "base\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "pending\n");
    assert_eq!(f.finish(&id).await.len(), 1);
    git(&f.root, &["stash", "push", "-q"]);
    f.count(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_files_ide_rename() {
    let f = Fixture::new();
    let from = f.write("a", "old\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "agent\n");
    assert_eq!(f.finish(&id).await.len(), 1);
    let to = f.root.join("b");
    let project = f.host.project("main").unwrap();
    project
        .documents
        .apply_workspace_edit(&WorkspaceEdit {
            files: vec![FileEdit::Rename { from: from.into(), to: to.clone().into() }],
            ..Default::default()
        })
        .unwrap();
    until(|| project.agents.review_hunks(&to).is_ok()).await;
    assert_eq!(project.agents.review_hunks(&to).unwrap().hunks[0].old_text, "old\n");
}

/// What waits is at `path` at once, and nowhere else when the watcher has reported the move too.
async fn waits_only_at(f: &Fixture, path: &Path, text: &str, moved: &[&Path]) {
    let project = f.host.project("main").unwrap();
    let check = || {
        let answer = project.agents.review_hunks(path).unwrap();
        assert_eq!(answer.text, text);
        assert!(answer.exact);
        assert_eq!(answer.hunks.iter().map(|h| h.old_text.as_str()).collect::<Vec<_>>(), ["old\n"]);
    };
    check();
    f.notify(&moved.iter().map(|p| p.to_path_buf()).collect::<Vec<_>>());
    tokio::time::sleep(Duration::from_millis(300)).await;
    check();
    let files = project.agents.review_files();
    assert_eq!(files.iter().map(|f| &*f.path.0).collect::<Vec<_>>(), [path]);
}

fn first_line(path: &Path, text: &str) -> FileEdit {
    let range = Range { start: Pos { line: 0, col: 0 }, end: Pos { line: 0, col: 3 } };
    FileEdit::Edit { path: path.into(), edits: vec![TextEdit { range, new_text: text.into() }], version: None }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_rename_undone_and_redone_keeps_what_waits() {
    for open in [false, true] {
        let f = Fixture::new();
        let from = f.write("One", "One\nsame\nold\n");
        f.commit();
        let id = f.start().await;
        f.write("One", "One\nsame\nagent\n");
        f.finish(&id).await;
        let project = f.host.project("main").unwrap();
        let to = f.root.join("Two");
        // Renaming a class renames its file and the name inside it.
        let rename = FileEdit::Rename { from: from.clone().into(), to: to.clone().into() };
        let edit = WorkspaceEdit { files: vec![first_line(&from, "Two"), rename], ..Default::default() };
        let mut editor = open.then(|| project.documents.open(&from).unwrap().id);
        // The editor reopens the file under its new name.
        let mut follow = |path: &Path| {
            if let Some(id) = editor.as_mut() {
                project.documents.close(std::mem::replace(id, project.documents.open(path).unwrap().id));
            }
        };
        let step = project.documents.apply_workspace_edit_quietly(&edit).unwrap().unwrap();
        follow(&to);
        waits_only_at(&f, &to, "Two\nsame\nagent\n", &[&from, &to]).await;
        for _ in 0..2 {
            undo_workspace_edit(&f.host, "main", step).await.unwrap();
            follow(&from);
            waits_only_at(&f, &from, "One\nsame\nagent\n", &[&from, &to]).await;
            redo_workspace_edit(&f.host, "main", step).await.unwrap();
            follow(&to);
            waits_only_at(&f, &to, "Two\nsame\nagent\n", &[&from, &to]).await;
        }
        undo_workspace_edit(&f.host, "main", step).await.unwrap();
        follow(&from);
        f.undo_remaining(&from, "One\nsame\nold\n").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_file_move_and_its_undo_keep_what_waits() {
    let f = Fixture::new();
    let from = f.write("one/file", "One\nsame\nold\n");
    f.commit();
    let id = f.start().await;
    f.write("one/file", "One\nsame\nagent\n");
    f.finish(&id).await;
    let (folder, renamed) = (f.root.join("one"), f.root.join("two"));
    let to = renamed.join("file");
    let moves = vec![FileMove { from: folder.into(), to: renamed.into() }];
    let edit = WorkspaceEdit { files: vec![first_line(&from, "Two")], ..Default::default() };
    let step = refactor_move_files(&f.host, "main", moves, edit, "Rename".into()).await.unwrap();
    waits_only_at(&f, &to, "Two\nsame\nagent\n", &[&from, &to]).await;
    let outcome = refactor_undo_file_move(&f.host, "main", step).await.unwrap();
    assert!(outcome.conflicts.is_empty());
    waits_only_at(&f, &from, "One\nsame\nagent\n", &[&from, &to]).await;
    f.undo_remaining(&from, "One\nsame\nold\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_a_scan_during_a_file_move_forgets_nothing() {
    let f = Fixture::new();
    let from = f.write("One", "One\nsame\nold\n");
    f.commit();
    let id = f.start().await;
    f.write("One", "One\nsame\nagent\n");
    f.finish(&id).await;
    let project = f.host.project("main").unwrap();
    let to = f.root.join("Two");
    project.documents.while_moving(|| {
        fs::rename(&from, &to).unwrap();
        f.notify(&[from.clone(), to.clone()]);
        std::thread::sleep(Duration::from_millis(500));
        project.agents.review_move(&from, &to);
    });
    waits_only_at(&f, &to, "One\nsame\nagent\n", &[&from, &to]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_a_refactoring_during_a_turn_is_the_users() {
    let f = Fixture::new();
    let paths: Vec<_> = (0..200).map(|i| f.write(&format!("{i:03}"), "One\nsame\nold\n")).collect();
    f.commit();
    let id = f.start().await;
    for path in &paths {
        fs::write(path, "One\nsame\nagent\n").unwrap();
    }
    f.notify(&paths);
    f.count(paths.len()).await;
    let project = f.host.project("main").unwrap();
    let range = Range::new(Pos::new(0, 0), Pos::new(0, 3));
    let rename = |path: &PathBuf| FileEdit::Edit {
        path: path.clone().into(),
        version: None,
        edits: vec![TextEdit { range, new_text: "Two".into() }],
    };
    let edit = WorkspaceEdit { files: paths.iter().map(rename).collect(), ..Default::default() };
    // The files are read again and again while the refactoring writes them.
    std::thread::scope(|scope| {
        let applied = scope.spawn(|| project.documents.apply_workspace_edit_quietly(&edit).unwrap());
        while !applied.is_finished() {
            f.notify(&paths);
            std::thread::sleep(Duration::from_millis(2));
        }
    });
    let files = f.finish(&id).await;
    assert_eq!(files.len(), paths.len());
    let taken: Vec<_> = files.iter().filter(|file| file.hunks != 1).map(|file| &file.path.0).collect();
    assert!(taken.is_empty(), "the user's line is among the agent's in {} files: {taken:?}", taken.len());
    for path in &paths {
        let answer = project.agents.review_hunks(path).unwrap();
        assert_eq!(answer.text, "Two\nsame\nagent\n");
        assert_eq!(answer.hunks[0].old_text, "old\n");
    }
}

/// Has these files read again when undo or redo has written them and is about to say so.
struct ReadMeanwhile(std::sync::Weak<ide_agent::AgentManager>, Vec<PathBuf>);

impl DocumentObserver for ReadMeanwhile {
    fn moved(&self, _: &Path, _: &Path) {
        if let Some(agents) = self.0.upgrade() {
            agents.notify_fs_changes(&self.1, false);
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_a_refactoring_undone_or_redone_during_a_turn_is_the_users() {
    let f = Fixture::new();
    let [edited, from] = ["edited", "One"].map(|name| f.write(name, "One\nsame\nold\n"));
    let to = f.root.join("Two");
    f.commit();
    let id = f.start().await;
    for path in [&edited, &from] {
        fs::write(path, "One\nsame\nagent\n").unwrap();
    }
    f.notify(&[edited.clone(), from.clone()]);
    f.count(2).await;
    let project = f.host.project("main").unwrap();
    let rename = FileEdit::Rename { from: from.clone().into(), to: to.clone().into() };
    let files = vec![first_line(&edited, "Two"), first_line(&from, "Two"), rename];
    let edit = WorkspaceEdit { files, ..Default::default() };
    let step = project.documents.apply_workspace_edit_quietly(&edit).unwrap().unwrap();
    let reader = ReadMeanwhile(Arc::downgrade(&project.agents), vec![edited.clone(), from.clone(), to.clone()]);
    project.documents.add_observer(Arc::new(reader));
    let check = |moved: &Path, text: &str| {
        for path in [&edited, moved] {
            let answer = project.agents.review_hunks(path).unwrap();
            assert_eq!(answer.text, text, "{}", path.display());
            let old: Vec<_> = answer.hunks.iter().map(|h| h.old_text.as_str()).collect();
            assert_eq!(old, ["old\n"], "the user's line is among the agent's in {}", path.display());
        }
        assert_eq!(project.agents.review_files().len(), 2);
    };
    for _ in 0..2 {
        undo_workspace_edit(&f.host, "main", step).await.unwrap();
        check(&from, "One\nsame\nagent\n");
        redo_workspace_edit(&f.host, "main", step).await.unwrap();
        check(&to, "Two\nsame\nagent\n");
    }
    // What the agent writes afterwards is still its own.
    fs::write(&edited, "Two\nagent\nagent\n").unwrap();
    f.notify(std::slice::from_ref(&edited));
    f.finish(&id).await;
    let answer = project.agents.review_hunks(&edited).unwrap();
    assert_eq!(answer.hunks.iter().map(|h| h.old_text.as_str()).collect::<Vec<_>>(), ["same\nold\n"]);
}

/// The agent writes a file the undo has already put back, before the undo is over.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_what_the_agent_writes_during_an_undo_is_its_own() {
    struct Agent(PathBuf);
    impl DocumentObserver for Agent {
        fn observes_text(&self, _: &Path) -> bool {
            true
        }
        fn text_changed(&self, _: &Path, origin: EditOrigin, _: &str, _: &str) {
            if origin == EditOrigin::Ide {
                fs::write(&self.0, "One\nsame\nagent\n").unwrap();
            }
        }
    }
    let f = Fixture::new();
    let (closed, open) = (f.write("closed", "One\nsame\nold\n"), f.write("open", "One\nsame\nold\n"));
    f.commit();
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    project.documents.open(&open).unwrap();
    let edit =
        WorkspaceEdit { files: [&closed, &open].map(|path| first_line(path, "Two")).into(), ..Default::default() };
    let step = project.documents.apply_workspace_edit_quietly(&edit).unwrap().unwrap();
    project.documents.add_observer(Arc::new(Agent(closed.clone())));
    undo_workspace_edit(&f.host, "main", step).await.unwrap();
    f.notify(std::slice::from_ref(&closed));
    let files = f.finish(&id).await;
    assert_eq!(files.iter().map(|file| &file.path.0).collect::<Vec<_>>(), [&closed]);
    let answer = project.agents.review_hunks(&closed).unwrap();
    assert_eq!(answer.text, "One\nsame\nagent\n");
    assert_eq!(answer.hunks.iter().map(|h| h.old_text.as_str()).collect::<Vec<_>>(), ["old\n"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_source_last_action_without_watcher() {
    let f = Fixture::new();
    let path = f.write("a", "initial\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "agent\n");
    f.commit();
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 1);
    let project = f.host.project("main").unwrap();
    project.agents.notify_vcs_changes(&[], true);
    assert_eq!(project.agents.review_hunks(&path).unwrap().hunks[0].old_text, "initial\n");
    f.undo_remaining(&path, "initial\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_git_moves_fast_forward_pull() {
    let f = Fixture::new();
    f.write("a", "initial\n");
    f.commit();
    git(&f.root, &["checkout", "-qb", "side"]);
    f.write("other", "from branch\n");
    f.commit();
    git(&f.root, &["checkout", "-q", "main"]);
    let id = f.start().await;
    git(&f.root, &["pull", "-q", "--ff-only", ".", "side"]);
    assert!(f.finish(&id).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_attribution_saved_then_closed() {
    let f = Fixture::new();
    let path = f.write("a", "original\n");
    f.commit();
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    let docs = &project.documents;
    let info = docs.open(&path).unwrap();
    docs.replace_all(info.id, "saved\n").unwrap();
    docs.save(info.id).unwrap();
    docs.close(info.id);
    f.write("a", "agent\n");
    f.notify(std::slice::from_ref(&path));
    assert_eq!(f.finish(&id).await.len(), 1);
    assert_eq!(project.agents.review_hunks(&path).unwrap().hunks[0].old_text, "saved\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_event_and_toggle() {
    let f = Fixture::new();
    let path = f.write("a", "initial\n");
    f.commit();
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
    project.agents.subscribe_as(
        "review",
        std::sync::Arc::new(move |event| {
            if let ide_agent::AgentEvent::Review { files, .. } = event {
                let _ = send.send(files);
            }
        }),
    );
    switch_review(&f, false).await;
    f.write("a", "excluded\n");
    switch_review(&f, true).await;
    f.write("a", "included\n");
    f.notify(std::slice::from_ref(&path));
    let files = tokio::time::timeout(Duration::from_secs(10), receive.recv()).await.unwrap().unwrap();
    assert_eq!(files.len(), 1);
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap();
    assert_eq!(files[0].revision, hunks.revision);
    assert_eq!(hunks.hunks[0].old_text, "excluded\n");
    f.finish(&id).await;
    project.agents.unsubscribe("review");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_git_moves_carried_new_file_stays_new() {
    let f = Fixture::new();
    f.write("seed", "seed\n");
    f.commit();
    git(&f.root, &["checkout", "-qb", "other"]);
    f.write("created", "first\n");
    f.commit();
    git(&f.root, &["checkout", "-q", "main"]);
    let id = f.start().await;
    f.write("created", "first\nextra\n");
    f.commit();
    assert!(f.finish(&id).await[0].new_file);
    git(&f.root, &["checkout", "-q", "other"]);
    let project = f.host.project("main").unwrap();
    let path = f.root.join("created");
    project.agents.notify_vcs_changes(&[], true);
    until(|| project.agents.review_hunks(&path).is_ok_and(|h| h.hunks[0].lines == 1)).await;
    assert!(project.agents.review_files()[0].new_file);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_source_slow_hook_allows_reads_and_defers_head() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let path = f.write("a", "base\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "changed\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    git(&f.root, &["add", "a"]);
    git(&f.root, &["config", "core.hooksPath", ".git/hooks"]);
    let hook = f.root.join(".git/hooks/post-commit");
    fs::write(&hook, "#!/bin/sh\ntouch .git/started\nn=0\nwhile [ ! -f .git/release ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done\n").unwrap();
    fs::set_permissions(hook, fs::Permissions::from_mode(0o755)).unwrap();
    let read = async {
        until(|| f.root.join(".git/started").exists()).await;
        f.host.project("main").unwrap().agents.notify_vcs_changes(&[], true);
        let files = tokio::time::timeout(Duration::from_secs(3), agent_review_files(&f.host, "main")).await;
        fs::write(f.root.join(".git/release"), "").unwrap();
        assert_eq!(files.unwrap().unwrap().len(), 1);
    };
    tokio::join!(f.commit_ide(false), read);
    assert!(f.finish(&id).await.is_empty());
}

/// The queue is compared with Git after every change on disk: a commit does not wait for that.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_does_not_wait_for_an_update_in_the_background() {
    use std::os::unix::fs::PermissionsExt;
    let f = Fixture::new();
    let tools = f.tmp.path().join("tools");
    fs::create_dir(&tools).unwrap();
    // Keeps the first answer about the ignore rules once `hold` is there.
    let wrapper = tools.join("git");
    let script = r#"#!/bin/sh
dir=${0%/*}
case " $* " in
    *' info/exclude '*)
        if mv "$dir/hold" "$dir/held" 2> /dev/null; then
            n=0
            while [ -e "$dir/held" ] && [ $n -lt 3000 ]; do sleep 0.01; n=$((n + 1)); done
        fi ;;
esac
exec git "$@"
"#;
    fs::write(&wrapper, script).unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    f.host.global_settings.set(SettingsScope::Global, "vcs.git.executable", wrapper.to_str().unwrap().into()).unwrap();
    let path = f.write("a", "base\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "changed\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    git(&f.root, &["add", "a"]);
    let made = f.write("made", "agent\n");
    fs::write(tools.join("hold"), "").unwrap();
    f.notify(std::slice::from_ref(&made));
    until(|| tools.join("held").exists()).await;
    let committed = tokio::time::timeout(Duration::from_secs(10), f.commit_ide(false)).await;
    let held = fs::remove_file(tools.join("held")).is_ok();
    assert!(committed.is_ok(), "the commit waits for the update");
    assert!(held);
    let files = f.finish(&id).await;
    assert_eq!(files.iter().map(|file| file.path.0.as_path()).collect::<Vec<_>>(), [made]);
}

fn targets(files: &[AgentReviewFile]) -> Vec<AgentReviewTarget> {
    files.iter().map(|f| AgentReviewTarget { path: f.path.clone(), revision: f.revision }).collect()
}

fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap()
}

/// Runs a turn in which the agent writes `writes` over the files.
async fn turn(f: &Fixture, writes: &[(&str, &str)]) -> Vec<AgentReviewFile> {
    let id = f.start().await;
    let paths: Vec<_> = writes.iter().map(|(name, text)| f.write(name, text)).collect();
    f.notify(&paths);
    f.finish(&id).await
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_untracked_files_stay_and_only_the_agents_own_is_deleted() {
    let f = Fixture::new();
    f.write("committed", "base\n");
    f.commit();
    // The user's own files that Git has never seen.
    let kept = f.write("kept", "mine\nold\n");
    let folder = f.write("folder/kept", "mine\n");
    let files = turn(&f, &[("kept", "mine\nnew\n"), ("folder/kept", "agent\n"), ("made", "agent\n")]).await;
    assert_eq!(files.len(), 3);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert_eq!(read(&kept), "mine\nold\n");
    assert_eq!(read(&folder), "mine\n");
    assert!(!f.root.join("made").exists());
    assert_eq!(read(&f.root.join("committed")), "base\n");
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_keeps_crlf_and_other_files() {
    let f = Fixture::new();
    let path = f.write("a", "one\r\nold\r\n");
    let other = f.write("b", "old\n");
    f.commit();
    let files = turn(&f, &[("a", "one\r\nnew\r\n"), ("b", "new\n")]).await;
    let first: Vec<_> = files.iter().filter(|x| x.path.0 == path).cloned().collect();
    agent_review_undo_files(&f.host, "main", targets(&first)).await.unwrap();
    assert_eq!(read(&path), "one\r\nold\r\n");
    assert_eq!(read(&other), "new\n");
    let left = agent_review_files(&f.host, "main").await.unwrap();
    assert_eq!(left.iter().map(|x| &x.path.0).collect::<Vec<_>>(), [&other]);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_safety_writes_nothing_when_one_file_has_moved_on() {
    let f = Fixture::new();
    let a = f.write("a", "old\n");
    let b = f.write("b", "old\n");
    f.commit();
    let files = turn(&f, &[("a", "new\n"), ("b", "new\n"), ("made", "agent\n")]).await;
    let untouched = || {
        assert_eq!((read(&a), read(&f.root.join("made"))), ("new\n".into(), "agent\n".into()));
    };
    // The client saw another revision of one file.
    let mut stale = targets(&files);
    stale.iter_mut().find(|t| t.path.0 == b).unwrap().revision += 1;
    let error = agent_review_undo_files(&f.host, "main", stale).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::OutOfSync);
    untouched();
    // Another program wrote one file and nobody has told the IDE yet.
    f.write("b", "outside\n");
    let error = agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::OutOfSync);
    untouched();
    assert_eq!(read(&b), "outside\n");
    // The agent's new file was rewritten: it is not deleted.
    f.write("b", "new\n");
    let made = f.write("made", "the user's now\n");
    assert!(agent_review_undo_files(&f.host, "main", targets(&files)).await.is_err());
    assert_eq!(read(&made), "the user's now\n");
    assert_eq!(read(&a), "new\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_of_an_unsaved_buffer_keeps_the_users_text() {
    // With `conflict`, the file also changes underneath the unsaved buffer: nothing is undone.
    for conflict in [false, true] {
        let f = Fixture::new();
        let path = f.write("a", "old\nsame\n");
        f.commit();
        turn(&f, &[("a", "new\nsame\n")]).await;
        let docs = &f.host.project("main").unwrap().documents.clone();
        let doc = docs.open(&path).unwrap();
        let change = TextChange { from: 4, to: 8, insert: "mine".into() };
        docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
        let files = agent_review_files(&f.host, "main").await.unwrap();
        if conflict {
            f.write("a", "outside\n");
        }
        let undone = agent_review_undo_files(&f.host, "main", targets(&files)).await;
        assert!(docs.is_dirty(doc.id).unwrap());
        if conflict {
            assert_eq!(undone.unwrap_err().kind, ide_core::error::ErrorKind::OutOfSync);
            assert_eq!(docs.open(&path).unwrap().text, "new\nmine\n");
            assert_eq!(read(&path), "outside\n");
        } else {
            undone.unwrap();
            assert_eq!(docs.open(&path).unwrap().text, "old\nmine\n");
            assert_eq!(read(&path), "new\nsame\n");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_is_undone_as_one_operation() {
    let f = Fixture::new();
    let a = f.write("a", "old\n");
    f.commit();
    let files = turn(&f, &[("a", "new\n"), ("made", "agent\n")]).await;
    let made = f.root.join("made");
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert!(!made.exists());
    f.host.project("main").unwrap().documents.undo_workspace_edit(1).unwrap();
    assert_eq!((read(&a), read(&made)), ("new\n".into(), "agent\n".into()));
    f.notify(&[a.clone(), made.clone()]);
    f.count(2).await;
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert!(files.iter().any(|x| x.path.0 == made && x.new_file));
    assert_eq!(agent_review_hunks(&f.host, "main", a).await.unwrap().hunks[0].old_text, "old\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_busy_allows_undo_during_a_turn_or_background_task() {
    for background in [false, true] {
        let f = Fixture::new();
        let path = f.write("a", "old\n");
        f.commit();
        if background {
            fs::write(f.tmp.path().join("background"), "").unwrap();
        }
        let id = f.start().await;
        f.write("a", "new\n");
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        if background {
            f.finish(&id).await;
            let project = f.host.project("main").unwrap();
            assert!(!project.agents.task_snapshot(&id).unwrap().background.is_empty());
        }
        let files = agent_review_files(&f.host, "main").await.unwrap();
        agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
        assert_eq!(read(&path), "old\n");
        f.notify(std::slice::from_ref(&path));
        f.count(0).await;
        if !background {
            assert!(f.finish(&id).await.is_empty());
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_busy_undo_all_checks_revisions_and_tracks_later_writes() {
    let f = Fixture::new();
    let a = f.write("a", "old\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "first\n");
    let made = f.write("made", "created\n");
    let paths = [a.clone(), made.clone()];
    f.notify(&paths);
    f.count(2).await;
    let shown = agent_review_files(&f.host, "main").await.unwrap();

    // The agent edits one file while the confirmation is open.
    f.write("a", "second\n");
    f.notify(&paths);
    let error = agent_review_undo_files(&f.host, "main", targets(&shown)).await.unwrap_err();
    assert_eq!(error.kind, ide_core::error::ErrorKind::OutOfSync);
    assert!(error.message.contains(a.to_str().unwrap()), "{error}");
    assert_eq!(read(&a), "second\n");
    assert_eq!(read(&made), "created\n");

    // The disk check may reject the edit before the watcher updates the queue.
    let project = f.host.project("main").unwrap();
    until(|| project.agents.review_hunks(&a).is_ok_and(|h| h.text == "second\n")).await;
    let files = agent_review_files(&f.host, "main").await.unwrap();
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert_eq!(read(&a), "old\n");
    assert!(!made.exists());
    f.notify(&paths);
    f.count(0).await;

    // The same turn writes both paths again, even repeating the very text we undid.
    f.write("a", "second\n");
    f.write("made", "again\n");
    f.notify(&paths);
    f.count(2).await;
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert!(files.iter().any(|file| file.path.0 == made && file.new_file));
    assert_eq!(agent_review_hunks(&f.host, "main", a.clone()).await.unwrap().hunks[0].old_text, "old\n");
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert!(f.finish(&id).await.is_empty());
    assert_eq!(read(&a), "old\n");
    assert!(!made.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_busy_tells_which_files_still_wait_for_their_author() {
    let f = Fixture::new();
    // A turn that runs no commands: a write of its own it does not report waits for a report.
    fs::write(f.tmp.path().join("quiet"), "").unwrap();
    let path = f.write("a", "old\n");
    f.commit();
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    project
        .documents
        .apply_agent_workspace_edit(&WorkspaceEdit {
            files: vec![FileEdit::Edit {
                path: path.clone().into(),
                version: None,
                edits: vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), new_text: "tool".into() }],
            }],
            ..Default::default()
        })
        .unwrap();
    f.count(1).await;
    assert!(!project.agents.review_files()[0].pending);
    tokio::time::sleep(Duration::from_millis(50)).await;
    f.write("a", "later\n");
    f.notify(std::slice::from_ref(&path));
    until(|| project.agents.review_files()[0].pending).await;
    assert!(project.agents.review_hunks(&path).unwrap().pending);
    until(|| !project.agents.review_files()[0].pending).await;
    f.finish(&id).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_safety_in_a_repository_below_the_project_keeps_existing_files() {
    for outer_is_a_repository in [true, false] {
        let f = Fixture::new();
        // The agent names the file in an edit card as its turn ends.
        fs::write(f.tmp.path().join("late"), "").unwrap();
        if outer_is_a_repository {
            f.write("a", "outer\n");
            f.commit();
        } else {
            fs::remove_dir_all(f.root.join(".git")).unwrap();
        }
        let member = f.root.join("member");
        init(&member);
        let path = f.write("member/late.txt", "committed\n");
        git(&member, &["add", "."]);
        git(&member, &["commit", "-qm", "base"]);
        ide_workspace::workspace::Workspace::save(&f.root, "workspace", vec![member.clone()], true).unwrap();
        let id = f.start_in(Some(&member)).await;
        f.write("member/late.txt", "agent\n");
        f.notify(std::slice::from_ref(&path));
        let files = f.finish(&id).await;
        assert_eq!(files.len(), 1);
        assert!(!files[0].new_file, "outer repository: {outer_is_a_repository}");
        agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
        assert_eq!(read(&path), "committed\n");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_safety_keeps_a_file_whose_exclude_rule_was_lifted() {
    for configured in [false, true] {
        let f = Fixture::new();
        f.write("a", "base\n");
        f.commit();
        let rules = if configured { f.tmp.path().join("excludes") } else { f.root.join(".git/info/exclude") };
        fs::write(&rules, "secret\n").unwrap();
        if configured {
            git(&f.root, &["config", "core.excludesFile", &rules.to_string_lossy()]);
        }
        let path = f.write("secret", "the user's\n");
        let id = f.start().await;
        fs::write(&rules, "").unwrap();
        f.write("secret", "agent\n");
        f.notify(std::slice::from_ref(&path));
        let files = f.finish(&id).await;
        assert!(!files.iter().any(|x| x.path.0 == path), "configured: {configured}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_safety_reads_head_before_writing() {
    let f = Fixture::new();
    let a = f.write("a", "base\n");
    f.commit();
    let files = turn(&f, &[("a", "agent\n"), ("made", "agent\n")]).await;
    // Committed in a terminal; the watcher has not reported it when Undo arrives.
    f.commit();
    assert!(agent_review_undo_files(&f.host, "main", targets(&files)).await.is_err());
    assert_eq!((read(&a), read(&f.root.join("made"))), ("agent\n".into(), "agent\n".into()));
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_ide_created_files_are_not_the_agents() {
    let f = Fixture::new();
    f.write("a", "committed\n");
    f.commit();
    let mine = f.write("mine", "the user's\n");
    let id = f.start().await;
    // While a command of the agent runs, the user makes files in the IDE.
    let (new, copy, renamed) = (f.root.join("new"), f.root.join("folder"), f.root.join("renamed"));
    fs_create_file_bytes(&f.host, "main", new.clone(), ide_core::IpcBytes(b"typed\n".to_vec())).await.unwrap();
    f.write("source/inner", "copied\n");
    fs_copy(&f.host, "main", f.root.join("source"), copy.clone()).await.unwrap();
    fs_rename(&f.host, "main", mine, renamed.clone()).await.unwrap();
    // Paste in the Project view goes through its own command.
    let pasted = f.root.join("pasted");
    let paste = vec![ide_workspace::FileMove { from: f.root.join("source").into(), to: pasted.clone().into() }];
    let failed = refactor_copy_files(&f.host, "main", paste, RequestId(8), Channel::new(|_| {})).await.unwrap();
    assert!(failed.iter().all(Option::is_none), "{failed:?}");
    f.notify(&[new.clone(), copy.join("inner"), renamed.clone(), pasted.join("inner")]);
    let files = f.finish(&id).await;
    for path in [&new, &copy.join("inner"), &renamed, &pasted.join("inner")] {
        assert!(!files.iter().any(|x| x.path.0 == *path), "{path:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_unconfirmed_marks_files_no_edit_names() {
    let f = Fixture::new();
    fs::write(f.tmp.path().join("late"), "").unwrap();
    f.write("a", "committed\n");
    f.commit();
    let id = f.start().await;
    let (made, named) = (f.write("made", "agent\n"), f.write("late.txt", "reported"));
    f.write("a", "agent\n");
    f.notify(&[made.clone(), named.clone(), f.root.join("a")]);
    let files = f.finish(&id).await;
    let unconfirmed: Vec<_> = files.iter().filter(|x| x.unconfirmed).map(|x| &x.path.0).collect();
    assert_eq!(unconfirmed, [&f.root.join("a"), &made]);
    // Renaming it in the IDE does not vouch for it.
    let moved = f.root.join("moved");
    fs_rename(&f.host, "main", made, moved.clone()).await.unwrap();
    until(|| {
        let files = f.host.project("main").unwrap().agents.review_files();
        files.iter().any(|x| x.path.0 == moved && x.unconfirmed)
    })
    .await;
}

/// The mode of a task as the client sees it.
fn mode_of(f: &Fixture, id: &str) -> Option<String> {
    let task = f.host.project("main").unwrap().agents.task_snapshot(id).unwrap();
    task.config.into_iter().find(|o| o.id == "mode").and_then(|o| o.current)
}

/// Required by the maintainer, with the one after it. New tasks start in such a mode after an
/// agent's first one.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_covers_the_mode_that_approves_everything() {
    let f = Fixture::new();
    let (a, b) = (f.write("a", "old\n"), f.write("b", "old\n"));
    f.commit();
    let id = f.start_as("bypassPermissions").await;
    assert_eq!(mode_of(&f, &id).as_deref(), Some("bypassPermissions"));
    f.write("a", "agent\n");
    f.write("b", "agent\n");
    f.notify(&[a.clone(), b.clone()]);
    f.count(2).await;
    // The turn ends with both still undecided.
    let files = f.finish(&id).await;
    assert_eq!(files.iter().map(|x| (&x.path.0, x.hunks)).collect::<Vec<_>>(), [(&a, 1), (&b, 1)]);
    let keep = AgentReviewKeep { path: files[0].path.clone(), revision: files[0].revision, hunk: None };
    agent_review_keep(&f.host, "main", vec![keep]).await.unwrap();
    agent_review_undo_files(&f.host, "main", targets(&files[1..])).await.unwrap();
    assert_eq!((read(&a).as_str(), read(&b).as_str()), ("agent\n", "old\n"));
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_leaves_out_a_mode_that_asks_before_each_write() {
    let f = Fixture::new();
    let path = f.write("a", "old\n");
    f.commit();
    let id = f.start_as("default").await;
    assert_eq!(mode_of(&f, &id).as_deref(), Some("default"));
    f.write("a", "approved\n");
    f.notify(std::slice::from_ref(&path));
    assert!(f.finish(&id).await.is_empty());
}

/// Settings › Agents › "Review edits in the editor", while the project is open.
async fn switch_review(f: &Fixture, on: bool) {
    settings_set(&f.host, "main", SettingsScope::Global, "agents.reviewEdits".into(), on.to_string()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_setting_is_off_by_default() {
    let mut f = Fixture::new();
    f.review = false;
    let path = f.write("a", "old\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "new\n");
    f.notify(std::slice::from_ref(&path));
    assert!(f.finish(&id).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_setting_switched_off_mid_turn_keeps_what_waits_and_adds_nothing() {
    let f = Fixture::new();
    let (a, b, c) = (f.write("a", "old\n"), f.write("b", "old\n"), f.write("c", "old\n"));
    f.commit();
    let id = f.start().await;
    f.write("a", "new\n");
    f.notify(std::slice::from_ref(&a));
    f.count(1).await;
    switch_review(&f, false).await;
    f.write("b", "new\n");
    f.notify(&[b]);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(agent_review_files(&f.host, "main").await.unwrap().len(), 1);
    switch_review(&f, true).await;
    f.write("c", "new\n");
    f.notify(std::slice::from_ref(&c));
    let files = f.finish(&id).await;
    assert_eq!(files.iter().map(|x| &x.path.0).collect::<Vec<_>>(), [&a, &c]);
}

/// Required by the maintainer: a file with uncommitted changes of the user's before the agent.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_required_dirty_file_keeps_the_users_uncommitted_changes() {
    // The agent edits another line, then a line the user had already changed.
    for (agent, pending_line) in [("mine\ngap\nagent\n", 2), ("agent\ngap\nlast\n", 0)] {
        let f = Fixture::new();
        let path = f.write("a", "committed\ngap\nlast\n");
        f.commit();
        f.write("a", "mine\ngap\nlast\n");
        let files = turn(&f, &[("a", agent)]).await;
        let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
        assert_eq!(hunks.iter().map(|h| (h.start, h.lines)).collect::<Vec<_>>(), [(pending_line, 1)]);
        agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
        assert_eq!(read(&path), "mine\ngap\nlast\n");
    }
}

/// Required by the maintainer: a file that is not in Git.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_required_untracked_file_shows_one_line_and_stays_on_disk() {
    let f = Fixture::new();
    f.write("committed", "base\n");
    f.commit();
    let path = f.write("notes", "one\ntwo\nthree\n");
    let files = turn(&f, &[("notes", "one\nTWO\nthree\n")]).await;
    assert_eq!(files.len(), 1);
    assert!(!files[0].new_file);
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
    assert_eq!(hunks.iter().map(|h| (h.start, h.lines, h.old_text.as_str())).collect::<Vec<_>>(), [(1, 1, "two\n")]);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert_eq!(read(&path), "one\ntwo\nthree\n");
}

/// An open buffer with an unsaved line of the user's, and a turn in which the agent writes the
/// file underneath it.
async fn conflicting(f: &Fixture) -> (PathBuf, ide_core::DocId) {
    let path = f.write("a", "one\ntwo\nthree\n");
    f.commit();
    let id = f.start().await;
    let docs = f.host.project("main").unwrap().documents.clone();
    let doc = docs.open(&path).unwrap();
    let change = TextChange { from: 0, to: 3, insert: "mine".into() };
    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
    f.write("a", "one\nTWO\nthree\n");
    docs.on_disk_changed(std::slice::from_ref(&path));
    f.notify(std::slice::from_ref(&path));
    f.finish(&id).await;
    (path, doc.id)
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_conflict_loading_the_disk_version_reviews_the_agents_edit_only() {
    let f = Fixture::new();
    let (path, doc) = conflicting(&f).await;
    f.host.project("main").unwrap().documents.discard_and_reload(doc).unwrap();
    let hunks = agent_review_hunks(&f.host, "main", path).await.unwrap();
    assert!(!hunks.pending);
    let hunks: Vec<_> = hunks.hunks.iter().map(|h| (h.start, h.lines, h.old_text.as_str())).collect();
    assert_eq!(hunks, [(1, 1, "two\n")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_conflict_saving_over_the_agent_leaves_nothing_to_decide() {
    let f = Fixture::new();
    let (path, doc) = conflicting(&f).await;
    f.host.project("main").unwrap().documents.save(doc).unwrap();
    assert_eq!(read(&path), "mine\ntwo\nthree\n");
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_conflict_keeps_the_lines_of_the_buffer_and_refuses_undo() {
    let f = Fixture::new();
    let path = f.write("a", "one\ntwo\nthree\n");
    f.commit();
    let files = turn(&f, &[("a", "one\ntwo\nTHREE\n")]).await;
    assert_eq!(files.len(), 1);
    let id = f.start().await;
    // The buffer is opened from what the agent has written, not from what its task started with.
    f.write("a", "one\nTWO\nTHREE\n");
    f.notify(std::slice::from_ref(&path));
    let agents = f.host.project("main").unwrap().agents.clone();
    until(|| agents.review_hunks(&path).unwrap().hunks[0].lines == 2).await;
    let docs = f.host.project("main").unwrap().documents.clone();
    let doc = docs.open(&path).unwrap();
    // An unsaved line above the hunk, then another write underneath.
    let change = TextChange { from: 0, to: 0, insert: "typed\n".into() };
    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
    f.write("a", "ONE\nTWO\nTHREE\n");
    docs.on_disk_changed(std::slice::from_ref(&path));
    f.notify(std::slice::from_ref(&path));
    until(|| f.host.project("main").unwrap().agents.review_files()[0].pending).await;
    let lines = |hunks: ide_agent::review::AgentReviewHunks| hunks.hunks.iter().map(|h| h.start).collect::<Vec<_>>();
    assert_eq!(lines(agent_review_hunks(&f.host, "main", path.clone()).await.unwrap()), [2]);
    f.finish(&id).await;
    // Rolling the task's file back reads the disk, not the buffer.
    let task = f.host.project("main").unwrap().agents.task_snapshot(&id).unwrap().id;
    agent_rollback_changes(&f.host, "main", task, None, Default::default()).await.unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "one\ntwo\nTHREE\n");
    assert_eq!(docs.open(&path).unwrap().text, "typed\none\nTWO\nTHREE\n");
    assert_eq!(lines(agent_review_hunks(&f.host, "main", path.clone()).await.unwrap()), [2]);
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert!(files[0].pending);
    assert!(agent_review_undo_files(&f.host, "main", targets(&files)).await.is_err());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_symlink_shares_the_queue_of_the_real_path() {
    let f = Fixture::new();
    let real = f.write("real/a", "one\nold\nlast\n");
    std::os::unix::fs::symlink(f.root.join("real"), f.root.join("link")).unwrap();
    f.commit();
    let id = f.start().await;
    f.write("real/a", "one\nagent\nlast\n");
    f.notify(std::slice::from_ref(&real));
    f.count(1).await;
    let docs = f.host.project("main").unwrap().documents.clone();
    let doc = docs.open(&f.root.join("link/a")).unwrap();
    let change = TextChange { from: 0, to: 0, insert: "typed\n".into() };
    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert_eq!(files.iter().map(|x| &x.path.0).collect::<Vec<_>>(), [&real]);
    // The buffer's lines, whichever name asks.
    for path in [&real, &f.root.join("link/a")] {
        let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
        assert_eq!(hunks.iter().map(|h| h.start).collect::<Vec<_>>(), [2]);
    }
    docs.save(doc.id).unwrap();
    assert_eq!(f.finish(&id).await.len(), 1);
}

/// A new file Undo deleted comes back with what was known of its author.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_unconfirmed_is_remembered_when_an_undo_is_taken_back() {
    let f = Fixture::new();
    fs::write(f.tmp.path().join("late"), "").unwrap();
    f.write("a", "committed\n");
    f.commit();
    let id = f.start().await;
    let (made, named) = (f.write("made", "agent\n"), f.write("late.txt", "reported"));
    f.notify(&[made.clone(), named.clone()]);
    let files = f.finish(&id).await;
    let project = f.host.project("main").unwrap();
    let unconfirmed = || {
        let mut all: Vec<_> = project.agents.review_files().into_iter().map(|x| (x.path.0, x.unconfirmed)).collect();
        all.sort();
        all
    };
    let before = vec![(named.clone(), false), (made.clone(), true)];
    assert_eq!(unconfirmed(), before);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    // Twice: the file stays what it was through Undo, taken back, redone and taken back.
    for _ in 0..2 {
        project.documents.undo_workspace_edit(1).unwrap();
        project.agents.notify_fs_changes(&[made.clone(), named.clone()], false);
        until(|| project.agents.review_files().len() == 2).await;
        assert_eq!(unconfirmed(), before);
        project.documents.redo_workspace_edit(1).unwrap();
        project.agents.notify_fs_changes(&[made.clone(), named.clone()], false);
        until(|| project.agents.review_files().is_empty()).await;
    }
}

/// A file the agent changed, closed in the editor, waits again when its Undo is taken back while
/// the queue is in use, and Undo still knows what it held before.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_changed_file_waits_again_when_its_undo_is_taken_back() {
    let f = Fixture::new();
    let (before, after) = ("one\ntwo\nthree\nfour\n", "one\nagent\nthree\nagent\n");
    let (a, b) = (f.write("a", before), f.write("b", "old\n"));
    f.commit();
    let id = f.start().await;
    f.write("a", after);
    f.write("b", "new\n");
    f.notify(&[a.clone(), b.clone()]);
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 2);
    let only_a: Vec<_> = targets(&files).into_iter().filter(|target| target.path.0 == a).collect();
    let project = f.host.project("main").unwrap();
    let waiting = || {
        let files = project.agents.review_files();
        files.into_iter().map(|file| (file.path.0, file.hunks)).collect::<Vec<_>>()
    };
    let edit = agent_review_undo_files(&f.host, "main", only_a).await.unwrap().unwrap();
    assert_eq!(fs::read_to_string(&a).unwrap(), before);
    // Twice: taken back, redone and taken back.
    for _ in 0..2 {
        assert_eq!(waiting(), [(b.clone(), 1)]);
        project.documents.undo_workspace_edit(edit).unwrap();
        f.notify(std::slice::from_ref(&a));
        assert_eq!(fs::read_to_string(&a).unwrap(), after);
        assert_eq!(waiting(), [(a.clone(), 2), (b.clone(), 1)]);
        project.documents.redo_workspace_edit(edit).unwrap();
        f.notify(std::slice::from_ref(&a));
    }
    project.documents.undo_workspace_edit(edit).unwrap();
    let hunks = agent_review_hunks(&f.host, "main", a).await.unwrap().hunks;
    assert_eq!(hunks.iter().map(|h| h.old_text.as_str()).collect::<Vec<_>>(), ["two\n", "four\n"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_keep_writes_nothing_and_works_during_a_turn() {
    let f = Fixture::new();
    let path = f.write("a", "old\ngap\nlast\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "one\ngap\ntwo\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    let file = agent_review_files(&f.host, "main").await.unwrap().remove(0);
    let keep = |start| AgentReviewKeep {
        path: file.path.clone(),
        revision: file.revision,
        hunk: Some(AgentReviewLines { start, lines: 1 }),
    };
    assert!(agent_review_keep(&f.host, "main", vec![keep(0)]).await.unwrap().is_empty());
    assert_eq!(read(&path), "one\ngap\ntwo\n");
    // The revision the client saw is gone with the first Keep.
    assert_eq!(agent_review_keep(&f.host, "main", vec![keep(2)]).await.unwrap(), std::slice::from_ref(&file.path));
    let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
    assert_eq!(hunks.iter().map(|h| h.old_text.as_str()).collect::<Vec<_>>(), ["last\n"]);
    f.finish(&id).await;
}

/// The IDE quits and starts again over the same stores.
fn restart(f: Fixture) -> Fixture {
    let Fixture { review, host, root, tmp } = f;
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    host.project("main").unwrap().agents.shutdown();
    drop(host);
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    Fixture { review, host, root, tmp }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_restart_keeps_what_waits_and_reads_commits_made_meanwhile() {
    let f = Fixture::new();
    let a = f.write("a", "old\ngap\nlast\n");
    let b = f.write("b", "old\n");
    f.commit();
    let files = turn(&f, &[("a", "one\ngap\ntwo\n"), ("b", "new\n")]).await;
    let first = files.iter().find(|x| x.path.0 == a).unwrap();
    let keep = AgentReviewKeep {
        path: first.path.clone(),
        revision: first.revision,
        hunk: Some(AgentReviewLines { start: 0, lines: 1 }),
    };
    assert!(agent_review_keep(&f.host, "main", vec![keep]).await.unwrap().is_empty());
    let f = restart(f);
    let waiting = |f: &Fixture, path: &Path| {
        let hunks = f.host.project("main").unwrap().agents.review_hunks(path);
        hunks.map(|h| h.hunks.iter().map(|h| h.old_text.clone()).collect::<Vec<_>>()).unwrap_or_default()
    };
    assert_eq!(waiting(&f, &a), ["last\n"]);
    assert_eq!(waiting(&f, &b), ["old\n"]);
    // Committed while the IDE was closed: the user's own.
    let f = {
        let Fixture { review, host, root, tmp } = f;
        host.project("main").unwrap().agents.shutdown();
        drop(host);
        git(&root, &["commit", "-qam", "while closed"]);
        fs::write(root.join("c"), "").unwrap();
        let base = root.parent().unwrap().to_path_buf();
        let host = Arc::new(Host::new(common::host_config(&base)));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        Fixture { review, host, root, tmp }
    };
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
}

/// Runs a turn in which the agent leaves `after` in a committed file that held `before`.
async fn rewrite(before: &[u8], after: &[u8]) -> (Fixture, PathBuf, Vec<AgentReviewFile>) {
    let f = Fixture::new();
    let path = f.root.join("a");
    fs::write(&path, before).unwrap();
    f.commit();
    let id = f.start().await;
    fs::write(&path, after).unwrap();
    f.notify(std::slice::from_ref(&path));
    let files = f.finish(&id).await;
    (f, path, files)
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_encoding_changed_by_the_agent_is_refused() {
    let gbk = |text: &str| ide_vfs::encode(text, "gbk", false).unwrap();
    let latin = |text: &str| ide_vfs::encode(text, "windows-1252", false).unwrap();
    let chinese = "第一行是一些中文内容，用来识别编码。\n第二行也是中文内容。\n";
    let french = "Voilà une ligne écrite en français, à côté d'une autre.\nDéjà créé.\n";
    let cases = [
        ("GBK to UTF-8", gbk(chinese), format!("{chinese}new\n").into_bytes()),
        ("Latin-1 to UTF-8", latin(french), format!("{french}new\n").into_bytes()),
        ("BOM added", b"old\n".to_vec(), b"\xef\xbb\xbfnew\n".to_vec()),
        ("BOM removed", b"\xef\xbb\xbfold\n".to_vec(), b"new\n".to_vec()),
        ("CRLF to LF", b"one\r\nold\r\n".to_vec(), b"one\nnew\n".to_vec()),
        ("LF to CRLF", b"one\nold\n".to_vec(), b"one\r\nnew\r\n".to_vec()),
    ];
    for (name, before, after) in cases {
        let (f, path, files) = rewrite(&before, &after).await;
        assert_eq!(files.len(), 1, "{name}");
        let hunks = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap().hunks;
        assert!(hunks.iter().all(|h| !h.old_text.contains('\u{fffd}')), "{name}: {hunks:?}");
        let undone = agent_review_undo_files(&f.host, "main", targets(&files)).await;
        assert!(undone.is_err(), "{name}: wrote {:?}", fs::read(&path).unwrap());
        assert_eq!(fs::read(&path).unwrap(), after, "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_encoding_kept_by_the_agent_restores_the_bytes() {
    let gbk = |text: &str| ide_vfs::encode(text, "gbk", false).unwrap();
    let chinese = "第一行是一些中文内容，用来识别编码。\n第二行也是中文内容。\n";
    for (before, after) in [
        (gbk(chinese), gbk(&format!("{chinese}第三行是代理写的中文内容。\n"))),
        (b"\xef\xbb\xbfone\r\nold\r\n".to_vec(), b"\xef\xbb\xbfone\r\nnew\r\n".to_vec()),
        // Plain ASCII reads the same in UTF-8.
        (b"old\n".to_vec(), "old\nnaïve\n".as_bytes().to_vec()),
    ] {
        let (f, path, files) = rewrite(&before, &after).await;
        agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_project_below_the_repository_root() {
    let mut f = Fixture::new();
    let repo = f.root.clone();
    f.root = repo.join("app");
    f.write("a", "a\n");
    let outside = repo.join("lib/x");
    fs::create_dir_all(repo.join("lib")).unwrap();
    fs::write(&outside, "one\ntwo\nold\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "snapshot"]);
    let id = f.start().await;
    fs::write(&outside, "one\ntwo\nnew\n").unwrap();
    assert_eq!(f.finish(&id).await.len(), 1);
    let project = f.host.project("main").unwrap();
    let docs = project.documents.clone();
    #[track_caller]
    fn shown_at(f: &Fixture, outside: &Path) -> Vec<(u32, String)> {
        let project = f.host.project("main").unwrap();
        let hunks = project.agents.review_hunks(outside).unwrap().hunks;
        hunks.into_iter().map(|h| (h.start, h.old_text)).collect()
    }
    let shown = |f: &Fixture| shown_at(f, &outside);
    // The user types above the change in the open file.
    let doc = docs.open(&outside).unwrap();
    let change = TextChange { from: 0, to: 0, insert: "x\ny\n".into() };
    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
    assert_eq!(shown(&f), [(4, "old\n".to_owned())]);
    docs.save(doc.id).unwrap();
    docs.close(doc.id);
    // Another program writes the file, which no watcher of the project sees.
    fs::write(&outside, "z\nx\ny\none\ntwo\nnew\n").unwrap();
    let _doc = docs.open(&outside).unwrap();
    assert_eq!(shown(&f), [(5, "old\n".to_owned())]);
    drop((project, docs));
    let f = restart(f);
    assert_eq!(shown(&f), [(5, "old\n".to_owned())]);
    let files = agent_review_files(&f.host, "main").await.unwrap();
    // What the editor's Undo asks: the answer names the queued file the path leads to.
    let answer = agent_review_hunks(&f.host, "main", outside.clone()).await.unwrap();
    assert_eq!(answer.path, files[0].path);
    assert!(answer.exact);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    assert_eq!(read(&outside), "z\nx\ny\none\ntwo\nold\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_restart_after_a_quit_during_a_turn() {
    let f = Fixture::new();
    let a = f.write("a", "old\ngap\nlast\n");
    let b = f.write("b", "old\n");
    f.commit();
    f.start().await;
    f.write("a", "agent\ngap\nlast\n");
    f.notify(std::slice::from_ref(&a));
    f.count(1).await;
    // Written just before the quit: no watcher has told the IDE.
    f.write("b", "agent\n");
    let Fixture { review, host, root, tmp } = f;
    host.project("main").unwrap().agents.shutdown();
    drop(host);
    // Another editor, before the next start.
    fs::write(&a, "agent\ngap\nmine\n").unwrap();
    let host = Arc::new(Host::new(common::host_config(root.parent().unwrap())));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let f = Fixture { review, host, root, tmp };
    let old = |path: &Path| {
        let project = f.host.project("main").unwrap();
        let hunks = project.agents.review_hunks(path).map(|h| h.hunks).unwrap_or_default();
        hunks.into_iter().map(|h| h.old_text).collect::<Vec<_>>()
    };
    assert_eq!(old(&a), ["old\n"]);
    assert_eq!(old(&b), ["old\n"]);
}

/// Undo after a turn may leave the file as the agent did, or put back its exact bytes.
async fn undo_probe(f: &Fixture, path: &Path, before: &[u8], after: &[u8]) {
    let id = f.start().await;
    fs::write(path, after).unwrap();
    f.notify(&[path.to_path_buf()]);
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 1, "the change is listed");
    let _ = agent_review_undo_files(&f.host, "main", targets(&files)).await;
    let now = fs::read(path).unwrap();
    assert!(now == before || now == after, "wrote {:?}", String::from_utf8_lossy(&now));
}

#[cfg(unix)]
fn filtered() -> (Fixture, PathBuf) {
    let f = Fixture::new();
    // The smudge command leaves a trace: review must not run it.
    let trace = f.tmp.path().join("smudged");
    let smudge = format!("touch '{}'; sed s/stored/WORKING/g", trace.display());
    git(&f.root, &["config", "filter.up.smudge", &smudge]);
    git(&f.root, &["config", "filter.up.clean", "sed s/WORKING/stored/g"]);
    f.write(".gitattributes", "a filter=up\n");
    let path = f.write("a", "WORKING\nold\n");
    f.commit();
    (f, path)
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_of_a_filtered_file_writes_nothing_of_the_stored_form() {
    let (f, path) = filtered();
    undo_probe(&f, &path, b"WORKING\nold\n", b"WORKING\nnew\n").await;
    assert!(!f.tmp.path().join("smudged").exists(), "review ran the filter");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_of_a_filtered_file_accepts_the_users_only() {
    let (f, path) = filtered();
    let id = f.start().await;
    f.write("a", "WORKING\nnew\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    // The agent's own commit, while its turn runs.
    git(&f.root, &["commit", "-qam", "agent"]);
    f.count(1).await;
    f.write("a", "WORKING\nnewer\n");
    f.notify(std::slice::from_ref(&path));
    assert_eq!(f.finish(&id).await.len(), 1);
    git(&f.root, &["commit", "-qam", "user"]);
    f.count(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_commit_under_autocrlf_accepts_the_users_only() {
    let f = Fixture::new();
    git(&f.root, &["config", "core.autocrlf", "true"]);
    let path = f.write("a", "old\r\nlast\r\n");
    f.commit();
    let id = f.start().await;
    f.write("a", "new\r\nlast\r\n");
    f.notify(std::slice::from_ref(&path));
    f.count(1).await;
    git(&f.root, &["commit", "-qam", "agent"]);
    f.count(1).await;
    f.write("a", "newer\r\nlast\r\n");
    f.notify(std::slice::from_ref(&path));
    assert_eq!(f.finish(&id).await.len(), 1);
    git(&f.root, &["commit", "-qam", "user"]);
    f.count(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_of_mixed_line_endings_is_refused() {
    for (before, after) in
        [(&b"one\r\ntwo\nold\n"[..], &b"one\r\ntwo\nnew\n"[..]), (b"one\rtwo\nold\n", b"one\rtwo\nnew\n")]
    {
        let f = Fixture::new();
        let path = f.root.join("a");
        fs::write(&path, before).unwrap();
        f.commit();
        undo_probe(&f, &path, before, after).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_after_a_failing_filter_is_refused() {
    let f = Fixture::new();
    let path = f.write("a", "\u{feff}old\n");
    f.write(".gitattributes", "a filter=broken\n");
    f.commit();
    git(&f.root, &["config", "filter.broken.smudge", "false"]);
    git(&f.root, &["config", "filter.broken.required", "true"]);
    git(&f.root, &["config", "filter.broken.clean", "cat"]);
    undo_probe(&f, &path, "\u{feff}old\n".as_bytes(), b"new\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_of_an_entry_saved_without_its_format_is_refused() {
    let f = Fixture::new();
    let path = f.write("a", "one\r\nold\r\n");
    f.commit();
    let files = turn(&f, &[("a", "one\nnew\n")]).await;
    assert_eq!(files.len(), 1);
    let Fixture { review, host, root, tmp } = f;
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    host.project("main").unwrap().agents.shutdown();
    drop(host);
    assert_eq!(strip_formats(&base), 1);
    let host = Arc::new(Host::new(common::host_config(&base)));
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
    let f = Fixture { review, host, root, tmp };
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert_eq!(files.len(), 1);
    assert!(agent_review_undo_files(&f.host, "main", targets(&files)).await.is_err());
    assert_eq!(read(&path), "one\nnew\n");
}

/// What a build before formats were recorded left in the store.
fn strip_formats(dir: &Path) -> usize {
    let mut stripped = 0;
    for entry in fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            stripped += strip_formats(&path);
        } else if path.ends_with("review/index.json") {
            let mut index: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            for file in index["files"].as_array_mut().unwrap() {
                stripped += usize::from(file.as_object_mut().unwrap().remove("format").is_some());
            }
            fs::write(&path, serde_json::to_vec(&index).unwrap()).unwrap();
        }
    }
    stripped
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_does_not_follow_a_folder_replaced_by_a_link() {
    for new_file in [false, true] {
        let f = Fixture::new();
        f.write("d/kept", "");
        let path = f.root.join("d/a");
        if !new_file {
            fs::write(&path, "old\n").unwrap();
        }
        f.commit();
        let id = f.start().await;
        f.write("d/a", "new\n");
        f.notify(std::slice::from_ref(&path));
        let files = f.finish(&id).await;
        assert_eq!(files.len(), 1);
        let outside = f.tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("a"), "new\n").unwrap();
        fs::remove_dir_all(f.root.join("d")).unwrap();
        std::os::unix::fs::symlink(&outside, f.root.join("d")).unwrap();
        let _ = agent_review_undo_files(&f.host, "main", targets(&files)).await;
        assert_eq!(fs::read_to_string(outside.join("a")).unwrap_or_default(), "new\n", "new file: {new_file}");
    }
}

/// Writes each step over `a` during one turn, waiting for the queue to hold `count` files.
async fn steps(f: &Fixture, path: &Path, writes: &[(&[u8], usize)]) -> Vec<AgentReviewFile> {
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    for &(text, count) in writes {
        fs::write(path, text).unwrap();
        f.notify(&[path.to_path_buf()]);
        until(|| project.agents.review_files().len() == count).await;
    }
    f.finish(&id).await
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_format_after_the_agent_reverts() {
    // Line endings, then a BOM: the agent changes a line, takes it back and changes it again.
    for (before, tried, back, new) in [
        (&b"one\r\nold\r\n"[..], &b"one\ntry\n"[..], &b"one\nold\n"[..], &b"one\nnew\n"[..]),
        (b"\xef\xbb\xbfold\n", b"try\n", b"old\n", b"new\n"),
    ] {
        let f = Fixture::new();
        let path = f.root.join("a");
        fs::write(&path, before).unwrap();
        f.commit();
        let files = steps(&f, &path, &[(tried, 1), (back, 0), (new, 1)]).await;
        let _ = agent_review_undo_files(&f.host, "main", targets(&files)).await;
        let now = fs::read(&path).unwrap();
        assert!(now == before || now == new, "wrote {:?}", String::from_utf8_lossy(&now));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_format_after_keep_and_a_new_turn() {
    let f = Fixture::new();
    let path = f.write("a", "one\nold\n");
    f.commit();
    let files = turn(&f, &[("a", "one\nkept\n")]).await;
    let keep = AgentReviewKeep { path: files[0].path.clone(), revision: files[0].revision, hunk: None };
    assert!(agent_review_keep(&f.host, "main", vec![keep]).await.unwrap().is_empty());
    // The user converts the line endings and commits.
    let theirs = f.write("a", "one\r\nkept\r\n");
    f.commit();
    assert_eq!(theirs, path);
    let files = turn(&f, &[("a", "one\nnew\n")]).await;
    assert_eq!(files.len(), 1);
    let _ = agent_review_undo_files(&f.host, "main", targets(&files)).await;
    let now = read(&path);
    assert!(now == "one\r\nkept\r\n" || now == "one\nnew\n", "wrote {now:?}");
}

/// Undo of everything listed: the file must end as `before` had it to the byte, or be left
/// holding `now` with nothing written.
async fn restores_or_refuses(f: &Fixture, path: &Path, before: &[u8], now: &[u8], case: &str) {
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert!(!files.is_empty(), "{case}: nothing listed");
    let _ = agent_review_undo_files(&f.host, "main", targets(&files)).await;
    let after = fs::read(path).unwrap();
    assert!(after == before || after == now, "{case}: wrote {:?}", String::from_utf8_lossy(&after));
}

fn committed(bytes: &[u8]) -> (Fixture, PathBuf) {
    let f = Fixture::new();
    let path = f.root.join("a");
    fs::write(&path, bytes).unwrap();
    f.commit();
    (f, path)
}

/// Line endings and a BOM, as the file was before the agent and as it writes it.
type Versions = [&'static [u8]; 4];
const FORMATS: [Versions; 2] = [
    [b"one\r\nold\r\n", b"one\ntry\n", b"one\nold\n", b"one\nnew\n"],
    [b"\xef\xbb\xbfold\n", b"try\n", b"old\n", b"new\n"],
];

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_is_never_what_an_earlier_turn_wrote() {
    for [before, tried, back, new] in FORMATS {
        // The return to the old text in the second turn or already in the first, with and
        // without a restart between them.
        for (returns_first, restarts) in [(false, false), (false, true), (true, false), (true, true)] {
            let case = format!("returns first: {returns_first}, restart: {restarts}");
            let (mut f, path) = committed(before);
            let first: &[(&[u8], usize)] = if returns_first { &[(tried, 1), (back, 0)] } else { &[(tried, 1)] };
            steps(&f, &path, first).await;
            if restarts {
                f = restart(f);
            }
            let second: &[(&[u8], usize)] = if returns_first { &[(new, 1)] } else { &[(back, 0), (new, 1)] };
            steps(&f, &path, second).await;
            restores_or_refuses(&f, &path, before, new, &case).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_through_a_reload_of_the_buffer() {
    for [before, tried, _, new] in FORMATS {
        let (f, path) = committed(before);
        let id = f.start().await;
        fs::write(&path, tried).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        let docs = f.host.project("main").unwrap().documents.clone();
        let doc = docs.open(&path).unwrap();
        let change = TextChange { from: 0, to: 0, insert: "typed\n".into() };
        docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
        agent_review_files(&f.host, "main").await.unwrap();
        fs::write(&path, new).unwrap();
        f.notify(std::slice::from_ref(&path));
        docs.discard_and_reload(doc.id).unwrap();
        f.finish(&id).await;
        restores_or_refuses(&f, &path, before, new, "reload").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_when_git_would_now_write_the_commit_differently() {
    let crlf = b"one\r\nold\r\n";
    let new = b"one\nnew\n";
    for case in ["eol attribute changed", "autocrlf switched off", "eol attribute without renormalize"] {
        let f = Fixture::new();
        let path = f.root.join("a");
        if case == "autocrlf switched off" {
            git(&f.root, &["config", "core.autocrlf", "true"]);
        } else {
            f.write(".gitattributes", "a text eol=crlf\n");
        }
        fs::write(&path, crlf).unwrap();
        f.commit();
        if case == "eol attribute without renormalize" {
            f.write(".gitattributes", "a text eol=lf\n");
            git(&f.root, &["commit", "-qm", "attributes", ".gitattributes"]);
            assert_eq!(fs::read(&path).unwrap(), crlf);
        }
        let id = f.start().await;
        match case {
            "eol attribute changed" => drop(f.write(".gitattributes", "a text eol=lf\n")),
            "autocrlf switched off" => git(&f.root, &["config", "core.autocrlf", "false"]),
            _ => {}
        }
        fs::write(&path, new).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        let files = agent_review_files(&f.host, "main").await.unwrap();
        let a: Vec<_> = files.into_iter().filter(|x| x.path.0 == path).collect();
        assert_eq!(a.len(), 1, "{case}");
        let _ = agent_review_undo_files(&f.host, "main", targets(&a)).await;
        let after = fs::read(&path).unwrap();
        assert!(after == crlf || after == new, "{case}: wrote {:?}", String::from_utf8_lossy(&after));
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_of_a_file_taken_out_of_its_filter_mid_turn() {
    let (f, path) = filtered();
    let id = f.start().await;
    f.write(".gitattributes", "");
    fs::write(&path, "WORKING\nnew\n").unwrap();
    f.notify(std::slice::from_ref(&path));
    f.finish(&id).await;
    let files = agent_review_files(&f.host, "main").await.unwrap();
    let a: Vec<_> = files.into_iter().filter(|x| x.path.0 == path).collect();
    assert_eq!(a.len(), 1);
    let _ = agent_review_undo_files(&f.host, "main", targets(&a)).await;
    let after = read(&path);
    assert!(after == "WORKING\nold\n" || after == "WORKING\nnew\n", "wrote {after:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_with_two_tasks() {
    let (before, new) = (b"one\r\nold\r\n", b"one\nnew\n");
    let (f, path) = committed(before);
    let first = f.start().await;
    // The older task converts the line endings: no change to review.
    fs::write(&path, "one\nold\n").unwrap();
    f.notify(std::slice::from_ref(&path));
    fs::remove_file(f.tmp.path().join("started")).unwrap();
    let second = agent_create(
        &f.host,
        "main",
        NewAgentTask {
            provider: "claude-acp".into(),
            config: vec![AgentConfigChoice { id: "mode".into(), value: "acceptEdits".into() }],
            prompt: AgentPrompt { text: "Edit".into(), ..Default::default() },
            ..Default::default()
        },
    )
    .await
    .unwrap()
    .id;
    until(|| f.tmp.path().join("started").exists()).await;
    fs::write(&path, new).unwrap();
    f.notify(std::slice::from_ref(&path));
    f.finish(&first).await;
    f.finish(&second).await;
    restores_or_refuses(&f, &path, before, new, "two tasks").await;
}

/// What people do every day must still be undone, to the byte.
#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_of_ordinary_files() {
    for case in ["LF", "CRLF under autocrlf", "uncommitted", "second turn"] {
        let f = Fixture::new();
        let path = f.root.join("a");
        let (before, new): (&[u8], &[u8]) = if case == "CRLF under autocrlf" {
            git(&f.root, &["config", "core.autocrlf", "true"]);
            (b"one\r\nold\r\n", b"one\r\nnew\r\n")
        } else {
            (b"one\nold\n", b"one\nnew\n")
        };
        fs::write(&path, if case == "uncommitted" { &b"committed\n"[..] } else { before }).unwrap();
        f.commit();
        fs::write(&path, before).unwrap();
        if case == "second turn" {
            steps(&f, &path, &[(b"one\ntry\n", 1)]).await;
        }
        steps(&f, &path, &[(new, 1)]).await;
        let files = agent_review_files(&f.host, "main").await.unwrap();
        agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap_or_else(|e| panic!("{case}: {e}"));
        assert_eq!(fs::read(&path).unwrap(), before, "{case}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_after_a_turn_that_only_rewrote_the_format() {
    let (before, new) = (b"one\r\nold\r\n", b"one\nnew\n");
    let (f, path) = committed(before);
    // Nothing to review: the same text with other line endings.
    steps(&f, &path, &[(b"one\nold\n", 0)]).await;
    steps(&f, &path, &[(new, 1)]).await;
    restores_or_refuses(&f, &path, before, new, "format only, then a change").await;
}

/// Types at the top of `path` in the editor and saves it, as the user does.
async fn user_saves(f: &Fixture, path: &Path) -> Vec<u8> {
    let docs = f.host.project("main").unwrap().documents.clone();
    let doc = docs.open(path).unwrap();
    let change = TextChange { from: 0, to: 0, insert: "mine\n".into() };
    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
    doc_save(&f.host, "main", doc.id).await.unwrap();
    docs.close(doc.id);
    fs::read(path).unwrap()
}

async fn undo_listed(f: &Fixture) -> bool {
    let files = agent_review_files(&f.host, "main").await.unwrap();
    assert_eq!(files.len(), 1);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.is_ok()
}

fn with_endings(text: &str, crlf: bool) -> Vec<u8> {
    if crlf { text.replace('\n', "\r\n").into_bytes() } else { text.as_bytes().to_vec() }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_of_what_the_user_saved_during_the_turn() {
    for crlf in [false, true] {
        let (f, path) = committed(&with_endings("one\nold\n", crlf));
        let id = f.start().await;
        let saved = user_saves(&f, &path).await;
        assert_eq!(saved, with_endings("mine\none\nold\n", crlf));
        fs::write(&path, with_endings("mine\none\nnew\n", crlf)).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        assert!(undo_listed(&f).await, "crlf: {crlf}");
        assert_eq!(fs::read(&path).unwrap(), saved, "crlf: {crlf}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_of_a_save_another_program_wrote_over() {
    // The agent keeps what the other program left, or brings the saved line endings back.
    for agent_crlf in [false, true] {
        let (f, path) = committed(b"one\r\nold\r\n");
        let id = f.start().await;
        user_saves(&f, &path).await;
        fs::write(&path, "mine\none\nold\n").unwrap();
        f.notify(std::slice::from_ref(&path));
        tokio::time::sleep(Duration::from_secs(1)).await;
        let new = with_endings("mine\none\nnew\n", agent_crlf);
        fs::write(&path, &new).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        assert!(!undo_listed(&f).await, "agent crlf: {agent_crlf}");
        assert_eq!(fs::read(&path).unwrap(), new);
    }
}

async fn keep_listed(f: &Fixture, hunk: Option<AgentReviewLines>) {
    let file = agent_review_files(&f.host, "main").await.unwrap().remove(0);
    let keep = AgentReviewKeep { path: file.path, revision: file.revision, hunk };
    assert!(agent_review_keep(&f.host, "main", vec![keep]).await.unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_of_what_the_user_kept_during_the_turn() {
    for crlf in [false, true] {
        let (f, path) = committed(&with_endings("one\nold\n", crlf));
        let id = f.start().await;
        let kept = with_endings("one\nkept\n", crlf);
        fs::write(&path, &kept).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        keep_listed(&f, None).await;
        fs::write(&path, with_endings("one\nnew\n", crlf)).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        assert!(undo_listed(&f).await, "crlf: {crlf}");
        assert_eq!(fs::read(&path).unwrap(), kept, "crlf: {crlf}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_origin_after_keeping_one_hunk() {
    for (crlf, converted) in [(false, false), (true, false), (true, true)] {
        let case = format!("crlf: {crlf}, converted: {converted}");
        let (f, path) = committed(&with_endings("a\ngap\nb\n", crlf));
        let id = f.start().await;
        let written = crlf && !converted;
        fs::write(&path, with_endings("A\ngap\nB\n", written)).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        keep_listed(&f, Some(AgentReviewLines { start: 0, lines: 1 })).await;
        let new = with_endings("A\ngap\nC\n", written);
        fs::write(&path, &new).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        assert_eq!(undo_listed(&f).await, !converted, "{case}");
        let expected = if converted { new } else { with_endings("A\ngap\nb\n", crlf) };
        assert_eq!(fs::read(&path).unwrap(), expected, "{case}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_a_buffer_closed_without_saving_leaves_nothing_in_the_queue() {
    for mid_turn in [false, true] {
        let (f, path) = committed(b"one\nold\n");
        let id = f.start().await;
        fs::write(&path, "one\nnew\n").unwrap();
        f.notify(std::slice::from_ref(&path));
        f.count(1).await;
        if !mid_turn {
            f.finish(&id).await;
        }
        let docs = f.host.project("main").unwrap().documents.clone();
        let doc = docs.open(&path).unwrap();
        let change = TextChange { from: 0, to: 0, insert: "typed\n".into() };
        docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
        agent_review_files(&f.host, "main").await.unwrap();
        // Don't Save: nothing on disk changes, so no watcher says anything.
        docs.close(doc.id);
        if mid_turn {
            f.finish(&id).await;
        }
        let shown = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap();
        assert_eq!(shown.text, "one\nnew\n", "mid-turn: {mid_turn}");
        assert!(undo_listed(&f).await, "mid-turn: {mid_turn}");
        assert_eq!(read(&path), "one\nold\n", "mid-turn: {mid_turn}");
    }
}

/// Starts a turn and lets `meanwhile` run after its checkpoint was taken, before the prompt.
async fn between_checkpoint_and_prompt<F: Future<Output = ()>>(f: &Fixture, meanwhile: impl FnOnce() -> F) -> String {
    let hold = f.tmp.path().join("hold");
    fs::write(&hold, "").unwrap();
    let id = f.begin_in(None).await;
    // Nothing tells when the checkpoint is done; the session waits for `hold` long enough.
    tokio::time::sleep(Duration::from_secs(2)).await;
    meanwhile().await;
    fs::remove_file(hold).unwrap();
    until(|| f.tmp.path().join("started").exists()).await;
    id
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_gap_before_the_prompt_is_the_users() {
    for case in ["save", "autosave", "another program", "closed unsaved", "new file"] {
        let (f, path) = committed(b"one\nold\n");
        if case == "new file" {
            fs::remove_file(&path).unwrap();
            git(&f.root, &["commit", "-qam", "gone"]);
        }
        let id = between_checkpoint_and_prompt(&f, || async {
            let project = f.host.project("main").unwrap();
            let docs = project.documents.clone();
            assert_eq!(agent_review_undo_files(&f.host, "main", Vec::new()).await.unwrap(), None, "{case}");
            match case {
                "save" | "autosave" | "closed unsaved" => {
                    let doc = docs.open(&path).unwrap();
                    let change = TextChange { from: 0, to: 0, insert: "mine\n".into() };
                    docs.edit(doc.id, doc.version, ChangeSet { changes: vec![change] }).unwrap();
                    match case {
                        "save" => doc_save(&f.host, "main", doc.id).await.unwrap(),
                        "autosave" => assert!(doc_autosave(&f.host, "main", doc.id).await.unwrap()),
                        _ => {}
                    }
                    docs.close(doc.id);
                }
                "another program" | "new file" => fs::write(&path, "mine\none\nold\n").unwrap(),
                _ => unreachable!(),
            }
        })
        .await;
        let before = fs::read_to_string(&path).unwrap();
        let after = before.replace("old", "new");
        assert_ne!(before, after, "{case}");
        fs::write(&path, &after).unwrap();
        f.notify(std::slice::from_ref(&path));
        f.finish(&id).await;
        assert!(undo_listed(&f).await, "{case}: Undo refused");
        assert_eq!(read(&path), before, "{case}");
    }
}

/// A committed UTF-8 file under a configured Latin-1.
fn latin1_project(text: &[u8], how: &str) -> (Fixture, PathBuf) {
    let f = Fixture::new();
    if how == "editorconfig" {
        f.write(".editorconfig", "root = true\n[*]\ncharset = latin1\n");
    } else {
        let value = "windows-1252".into();
        f.host.global_settings.set(SettingsScope::Global, "editor.encodings.project", value).unwrap();
    }
    let path = f.root.join("a");
    fs::write(&path, text).unwrap();
    f.commit();
    (f, path)
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_encoding_compares_what_the_document_would_save() {
    for how in ["editorconfig", "project setting"] {
        for listed in [true, false] {
            let case = format!("{how}, listed: {listed}");
            let before = "one\ncaf\u{e9}\n".as_bytes();
            let (f, path) = latin1_project(before, how);
            steps(&f, &path, &[(b"one\ncafe\n", 1)]).await;
            if listed {
                assert!(!undo_listed(&f).await, "{case}");
            } else {
                let answer = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap();
                assert!(!answer.exact, "{case}");
            }
            assert_eq!(fs::read(&path).unwrap(), b"one\ncafe\n", "{case}");
        }
        // What the configured encoding writes as it was still comes back.
        for (before, new) in [(&b"one\nold\n"[..], &b"one\nnew\n"[..]), (b"caf\xe9\nold\n", b"caf\xe9\nnew\n")] {
            let (f, path) = latin1_project(before, how);
            steps(&f, &path, &[(new, 1)]).await;
            assert!(undo_listed(&f).await, "{how}: {before:?}");
            assert_eq!(fs::read(&path).unwrap(), before, "{how}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_taken_back_with_the_option_off() {
    let (f, path) = committed(b"one\nold\n");
    let made = f.root.join("made");
    let id = f.start().await;
    fs::write(&path, "one\nnew\n").unwrap();
    fs::write(&made, "agent\n").unwrap();
    f.notify(&[path.clone(), made.clone()]);
    let files = f.finish(&id).await;
    assert_eq!(files.len(), 2);
    agent_review_undo_files(&f.host, "main", targets(&files)).await.unwrap();
    settings_set(&f.host, "main", SettingsScope::Global, "agents.reviewEdits".into(), "false".into()).await.unwrap();
    assert!(agent_review_files(&f.host, "main").await.unwrap().is_empty());
    // The notification's Undo.
    let project = f.host.project("main").unwrap();
    project.documents.undo_workspace_edit(1).unwrap();
    project.agents.notify_fs_changes(&[path.clone(), made.clone()], false);
    until(|| project.agents.review_files().len() == 2).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_undo_compares_the_line_endings_the_document_would_write() {
    let config = "root = true\n[*]\nend_of_line = crlf\n";
    for (before, new, conforms) in [
        (&b"one\nold\nlast\n"[..], &b"one\nnew\nlast\n"[..], false),
        (b"one\r\nold\r\nlast\r\n", b"one\r\nnew\r\nlast\r\n", true),
    ] {
        for listed in [true, false] {
            let case = format!("conforms: {conforms}, listed: {listed}");
            let f = Fixture::new();
            f.write(".editorconfig", config);
            let path = f.root.join("a");
            fs::write(&path, before).unwrap();
            f.commit();
            steps(&f, &path, &[(new, 1)]).await;
            if listed {
                assert_eq!(undo_listed(&f).await, conforms, "{case}");
                assert_eq!(fs::read(&path).unwrap(), if conforms { before } else { new }, "{case}");
            } else {
                // What the editor asks before it undoes a hunk.
                let answer = agent_review_hunks(&f.host, "main", path.clone()).await.unwrap();
                assert_eq!(answer.exact, conforms, "{case}");
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_review_queue_has_a_total_size() {
    let f = Fixture::new();
    f.write("seed", "seed\n");
    let last = f.write("last", "mine\n");
    f.commit();
    let id = f.start().await;
    let project = f.host.project("main").unwrap();
    let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = told.clone();
    project.agents.subscribe_as(
        "limit",
        Arc::new(move |event| {
            if let ide_agent::AgentEvent::Review { left_out: true, .. } = event {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }),
    );
    // 63 MiB of new files, then two that do not fit into the 64 and one that does.
    let big = "n".repeat(7 << 20);
    for i in 0..9 {
        f.write(&format!("big{i}"), &big);
    }
    f.notify(&(0..9).map(|i| f.root.join(format!("big{i}"))).collect::<Vec<_>>());
    until(|| project.agents.review_files().len() == 9).await;
    assert_eq!(told.load(std::sync::atomic::Ordering::SeqCst), 0);
    fs::write(&last, format!("mine\n{}\n", "n".repeat(2 << 20))).unwrap();
    let new = f.write("big9", &big);
    let small = f.write("small", "agent\n");
    f.notify(&[last.clone(), new.clone(), small.clone()]);
    until(|| project.agents.review_files().len() == 10).await;
    let hunks = |path: &Path| project.agents.review_hunks(path);
    assert!(hunks(&small).is_ok());
    assert!(hunks(&last).is_err() && hunks(&new).is_err());

    // Room again: what the agent does to the file next is not all it did to it.
    let files = project.agents.review_files();
    let all: Vec<_> =
        files.iter().map(|x| AgentReviewKeep { path: x.path.clone(), revision: x.revision, hunk: None }).collect();
    assert!(project.agents.review_keep(&all).is_empty());
    f.write("last", "mine\nagent\nagain\n");
    // Nor under another name.
    let moved = f.root.join("moved");
    fs::rename(&new, &moved).unwrap();
    project.agents.review_move(&new, &moved);
    f.write("moved", "agent again\n");
    f.notify(&[last.clone(), new.clone(), moved.clone()]);
    assert!(f.finish(&id).await.is_empty());
    assert_eq!(told.load(std::sync::atomic::Ordering::SeqCst), 1);

    // The next turn compares it with what it found.
    let id = f.start().await;
    f.write("last", "mine\nagent\nchanged\n");
    f.notify(std::slice::from_ref(&last));
    assert_eq!(f.finish(&id).await.len(), 1);
    assert_eq!(hunks(&last).unwrap().hunks[0].old_text, "again\n");
    project.agents.unsubscribe("limit");
}

#[tokio::test(flavor = "multi_thread")]
async fn accept_copies_the_text_shown_and_leaves_unsaved_files_alone() {
    let f = Fixture::new();
    for name in ["a.txt", "b.txt"] {
        f.write(name, "old\n");
    }
    f.commit();
    f.host.trust.decide(&f.root, true, false).unwrap();
    f.host.open_project("main", &f.root).unwrap();
    let new = NewAgentTask {
        provider: "claude-acp".into(),
        isolation: Isolation::Worktree,
        prompt: AgentPrompt { text: "Edit".into(), ..Default::default() },
        ..Default::default()
    };
    let id = agent_create(&f.host, "main", new).await.unwrap().id;
    until(|| f.tmp.path().join("started").exists()).await;
    let project = f.host.project("main").unwrap();
    let worktree = project.agents.task_snapshot(&id).unwrap().cwd.0;
    // Latin-1 with CRLF: what the diff shows of it are other bytes.
    fs::write(worktree.join("a.txt"), b"caf\xe9 au lait\r\nnew\r\n").unwrap();
    fs::write(worktree.join("b.txt"), "new\n").unwrap();
    f.finish(&id).await;

    let rows = async || agent_changes(&f.host, "main", id.clone(), None).await.unwrap();
    let accept = async |name: &str, text: Option<&str>| {
        let row = rows().await.into_iter().find(|row| row.rel_path == name).unwrap();
        let versions = Some([(name.to_owned(), row.accept.unwrap().version)].into());
        let text = text.map(|text| KnownText { path: worktree.join(name), text: text.to_owned() });
        agent_accept_changes(&f.host, "main", id.clone(), Some(vec![name.to_owned()]), versions, text).await.unwrap()
    };
    let refused = accept("a.txt", Some("another text\n")).await;
    assert!(refused.accepted.is_empty() && refused.skipped[0].reason.contains("no longer the same"), "{refused:?}");
    assert_eq!(fs::read_to_string(f.root.join("a.txt")).unwrap(), "old\n");
    assert_eq!(accept("a.txt", Some("caf\u{e9} au lait\nnew\n")).await.accepted, ["a.txt"]);
    assert_eq!(fs::read(f.root.join("a.txt")).unwrap(), fs::read(worktree.join("a.txt")).unwrap());

    // Typing in either file that isn't saved: the disk of both stays as it is.
    for root in [&f.root, &worktree] {
        let doc = project.documents.open(&root.join("b.txt")).unwrap();
        let typed = TextChange { from: 0, to: 0, insert: "typed ".into() };
        project.documents.edit(doc.id, doc.version, ChangeSet { changes: vec![typed] }).unwrap();
        let all = agent_accept_changes(&f.host, "main", id.clone(), None, None, None).await.unwrap();
        for outcome in [all, accept("b.txt", None).await] {
            assert!(outcome.skipped.len() == 1 && outcome.skipped[0].reason.contains("not saved"), "{outcome:?}");
        }
        assert_eq!(fs::read_to_string(f.root.join("b.txt")).unwrap(), "old\n");
        project.documents.replace_all(doc.id, &fs::read_to_string(root.join("b.txt")).unwrap()).unwrap();
        project.documents.save(doc.id).unwrap();
    }
    assert_eq!(accept("b.txt", None).await.accepted, ["b.txt"]);
    let rows = [rows().await, agent_grouped_changes(&f.host, "main", id.clone()).await.unwrap().uncommitted];
    for rows in rows {
        assert!(rows.len() == 2 && rows.iter().all(|row| row.accept.as_ref().unwrap().accepted), "{rows:?}");
    }
}
