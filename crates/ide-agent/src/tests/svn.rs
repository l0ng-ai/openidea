//! Tasks in a Subversion working copy, with the real `svn` and `svnadmin`.

use super::*;
use ide_vcs::{BackendProvider, ChangeKind};
use std::process::Command;

/// Without svn a test is skipped; CI installs it (not on Windows), so there it must be found.
fn have_svn() -> bool {
    let found = ["svn", "svnadmin"].iter().all(|tool| Command::new(tool).arg("--version").output().is_ok());
    assert!(found || cfg!(windows) || std::env::var_os("CI").is_none(), "CI must install svn and svnadmin");
    found
}

fn run(dir: &Path, program: &str, args: &[&str]) {
    let output = Command::new(program).args(args).current_dir(dir).output().unwrap();
    assert!(output.status.success(), "{program} {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

/// A checkout of a new repository with `a.txt`, `gone.txt` and `mine.txt` committed, in `base`.
fn checkout(base: &Path) -> PathBuf {
    let repository = base.join("repository");
    run(base, "svnadmin", &["create", "repository"]);
    let url = format!("file://{}", repository.display());
    run(base, "svn", &["checkout", "-q", &url, "wc"]);
    let wc = base.join("wc");
    for file in ["a.txt", "gone.txt", "mine.txt"] {
        std::fs::write(wc.join(file), "base\n").unwrap();
    }
    run(&wc, "svn", &["add", "-q", "a.txt", "gone.txt", "mine.txt"]);
    run(&wc, "svn", &["commit", "-q", "-m", "init"]);
    wc
}

/// A manager that finds Subversion working copies as the host's hook does.
fn svn_manager(base: &Path) -> AgentManager {
    // The IDE's own files stay out of the working copy.
    let data = base.join("data");
    std::fs::create_dir_all(&data).unwrap();
    let mgr = manager(&data, Arc::new(FakeAgent::default()));
    let config_dir = Some(base.join("svn-config"));
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings { config_dir, ..Default::default() }));
    let provider = ide_svn::Provider::new(ctx);
    mgr.set_working_copy_hook(Arc::new(move |folder| provider.discover(folder)));
    mgr
}

fn rows(changes: Vec<AgentChange>) -> Vec<(String, ChangeKind, u32, u32)> {
    changes.into_iter().map(|c| (c.rel_path, c.kind, c.added, c.removed)).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_in_a_subversion_working_copy_lists_and_rolls_back_its_changes() {
    use ChangeKind::{Added, Deleted, Modified};
    if !have_svn() {
        return;
    }
    for git_enabled in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let wc = checkout(&base);
        let write = |rel: &str, text: &str| std::fs::write(wc.join(rel), text).unwrap();
        let read = |rel: &str| std::fs::read_to_string(wc.join(rel)).unwrap();
        // The user's own change, from before the task.
        write("mine.txt", "base\nmine\n");

        let mgr = svn_manager(&base);
        mgr.set_git_enabled_hook(Arc::new(move || git_enabled));
        let task = mgr
            .create(NewAgentTask {
                project_root: Some(IpcPath(wc.clone())),
                prompt: text("Hello"),
                provider: "claude".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let id = task.id.as_str();
        one_turn(&mgr, id, None, || {
            write("a.txt", "base\nturn 1\n");
            std::fs::remove_file(wc.join("gone.txt")).unwrap();
            std::fs::create_dir_all(wc.join("pkg/sub")).unwrap();
            write("pkg/sub/B.java", "class B {\n}\n");
        })
        .await;

        let first = [
            ("a.txt".to_owned(), Modified, 1, 0),
            ("gone.txt".to_owned(), Deleted, 0, 1),
            ("pkg/sub/B.java".to_owned(), Added, 2, 0),
        ];
        assert_eq!(rows(mgr.changes(id).await.unwrap()), first);
        assert_eq!(rows(mgr.grouped_changes(id).await.unwrap().uncommitted), first);
        assert_eq!(rows(mgr.turn_changes(id).await.unwrap()), first);

        let text_of = async |rel: &str, view: AgentChangesView| mgr.base_text(id, wc.join(rel), view).await.unwrap();
        assert_eq!(text_of("a.txt", AgentChangesView::SinceStart).await.as_deref(), Some("base\n"));
        assert_eq!(text_of("gone.txt", AgentChangesView::LastTurn).await.as_deref(), Some("base\n"));
        assert_eq!(text_of("pkg/sub/B.java", AgentChangesView::SinceStart).await, None);

        // The second turn is compared with the files as it found them, not with BASE.
        one_turn(&mgr, id, Some("more"), || write("a.txt", "base\nturn 1\nturn 2\n")).await;
        assert_eq!(rows(mgr.turn_changes(id).await.unwrap()), [("a.txt".to_owned(), Modified, 1, 0)]);
        assert_eq!(text_of("a.txt", AgentChangesView::LastTurn).await.as_deref(), Some("base\nturn 1\n"));
        assert_eq!(text_of("a.txt", AgentChangesView::SinceStart).await.as_deref(), Some("base\n"));

        mgr.rollback_changes(id, None, AgentChangesView::LastTurn).await.unwrap();
        assert_eq!(read("a.txt"), "base\nturn 1\n");
        mgr.rollback_changes(id, None, AgentChangesView::SinceStart).await.unwrap();
        assert_eq!(read("a.txt"), "base\n");
        assert_eq!(read("gone.txt"), "base\n");
        assert!(!wc.join("pkg").exists(), "the new folders go with their files");
        assert!(wc.join("a.txt").exists());
        assert_eq!(read("mine.txt"), "base\nmine\n", "the user's own change stays");
        assert!(mgr.changes(id).await.unwrap().is_empty());
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_subversion_task_lists_each_kind_of_change() {
    use ChangeKind::{Added, Deleted, Modified, Renamed};
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let wc = checkout(&base);
    let write = |rel: &str, text: &str| std::fs::write(wc.join(rel), text).unwrap();
    std::fs::create_dir_all(wc.join("old/deep")).unwrap();
    write("old/deep/f.txt", "f\n");
    std::fs::create_dir_all(wc.join("hollow")).unwrap();
    std::fs::create_dir_all(wc.join("kept")).unwrap();
    write("win.txt", "one\r\ntwo\r\n");
    run(&wc, "svn", &["add", "-q", "old", "hollow", "kept", "win.txt"]);
    run(&wc, "svn", &["propset", "-q", "svn:eol-style", "CRLF", "win.txt"]);
    run(&wc, "svn", &["commit", "-q", "-m", "more"]);

    let mgr = svn_manager(&base);
    let task = mgr
        .create(NewAgentTask {
            project_root: Some(IpcPath(wc.clone())),
            prompt: text("Hello"),
            provider: "claude".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let id = task.id.as_str();
    one_turn(&mgr, id, None, || {
        write("scheduled.txt", "new\n");
        run(&wc, "svn", &["add", "-q", "scheduled.txt"]);
        run(&wc, "svn", &["mv", "-q", "a.txt", "moved.txt"]);
        write("moved.txt", "base\nmore\n");
        write("win.txt", "one\r\nTWO\r\n");
        std::fs::remove_dir_all(wc.join("old")).unwrap();
        std::fs::remove_dir(wc.join("hollow")).unwrap();
        std::fs::create_dir_all(wc.join("empty")).unwrap();
        write("skipped.o", "object\n");
        write("kept/new.txt", "new\n");
        std::fs::write(wc.join("image.bin"), [0u8, 1, 2, b'\n']).unwrap();
    })
    .await;

    let expected = [
        // An empty folder has no file to list.
        ("hollow".to_owned(), Deleted, 0, 0),
        ("image.bin".to_owned(), Added, 0, 0),
        ("kept/new.txt".to_owned(), Added, 1, 0),
        ("moved.txt".to_owned(), Renamed, 1, 0),
        // A deleted folder is listed by its files, as Git does.
        ("old/deep/f.txt".to_owned(), Deleted, 0, 1),
        ("scheduled.txt".to_owned(), Added, 1, 0),
        ("win.txt".to_owned(), Modified, 1, 1),
    ];
    let changes = mgr.changes(id).await.unwrap();
    assert_eq!(changes.iter().find(|c| c.rel_path == "moved.txt").unwrap().old_path.as_deref(), Some("a.txt"));
    assert_eq!(rows(changes), expected);
    let win = mgr.base_text(id, wc.join("win.txt"), AgentChangesView::SinceStart).await.unwrap();
    assert_eq!(win.as_deref(), Some("one\r\ntwo\r\n"), "line ends as the checkout has them");
    // A turn compares files, as Git's does: the empty folder is not in it, and a move is the
    // old file gone and a new one.
    assert_eq!(
        rows(mgr.turn_changes(id).await.unwrap()),
        [
            ("a.txt".to_owned(), Deleted, 0, 1),
            ("image.bin".to_owned(), Added, 0, 0),
            ("kept/new.txt".to_owned(), Added, 1, 0),
            ("moved.txt".to_owned(), Added, 2, 0),
            ("old/deep/f.txt".to_owned(), Deleted, 0, 1),
            ("scheduled.txt".to_owned(), Added, 1, 0),
            ("win.txt".to_owned(), Modified, 1, 1),
        ]
    );
    mgr.rollback_changes(id, None, AgentChangesView::LastTurn).await.unwrap();
    // What `svn add` and `svn mv` scheduled is taken back with the files.
    let status = Command::new("svn").arg("status").current_dir(&wc).output().unwrap().stdout;
    let status = String::from_utf8_lossy(&status);
    let left: Vec<&str> = status.lines().filter(|line| !line.ends_with("hollow") && !line.ends_with("empty")).collect();
    assert!(left.is_empty(), "{status}");
    assert!(wc.join("kept").is_dir(), "a folder svn has stays when its new file is rolled back");
    mgr.shutdown();
}

#[test]
fn a_folder_in_a_git_repository_is_not_asked_about() {
    let tmp = tempfile::tempdir().unwrap();
    let asked = Arc::new(AtomicU32::new(0));
    let hook: WorkingCopyHook = Arc::new({
        let asked = asked.clone();
        move |_| {
            asked.fetch_add(1, Ordering::SeqCst);
            Ok(None)
        }
    });
    run(tmp.path(), "git", &["init", "-q"]);
    assert!(crate::backend_changes::find(&hook, true, tmp.path()).unwrap().is_none());
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    // With Git integration off the folder may be a working copy of another system.
    assert!(crate::backend_changes::find(&hook, false, tmp.path()).unwrap().is_none());
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

/// `a.txt`, `lib/x.txt` and `lib/y.txt` committed, the user's own edits in `a.txt` and
/// `lib/x.txt`, and one turn of a task in which the agent ran `work`.
async fn after_a_turn(base: &Path, work: impl FnOnce(&Path)) -> (AgentManager, String, PathBuf) {
    after_a_turn_with(base, |_| {}, work).await
}

/// [`after_a_turn`], the user having also run `user` before the task.
async fn after_a_turn_with(
    base: &Path,
    user: impl FnOnce(&Path),
    work: impl FnOnce(&Path),
) -> (AgentManager, String, PathBuf) {
    let wc = checkout(base);
    std::fs::create_dir_all(wc.join("lib")).unwrap();
    std::fs::write(wc.join("lib/x.txt"), "x\n").unwrap();
    std::fs::write(wc.join("lib/y.txt"), "y\n").unwrap();
    run(&wc, "svn", &["add", "-q", "lib"]);
    run(&wc, "svn", &["commit", "-q", "-m", "add lib"]);
    run(&wc, "svn", &["update", "-q"]);
    std::fs::write(wc.join("a.txt"), "base\nuser\n").unwrap();
    std::fs::write(wc.join("lib/x.txt"), "x\nuser\n").unwrap();
    user(&wc);

    let mgr = svn_manager(base);
    let task = mgr
        .create(NewAgentTask {
            project_root: Some(IpcPath(wc.clone())),
            prompt: text("Hello"),
            provider: "claude".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    one_turn(&mgr, &task.id, None, || work(&wc)).await;
    (mgr, task.id, wc)
}

fn status(wc: &Path) -> Vec<String> {
    let out = Command::new("svn").arg("status").current_dir(wc).output().unwrap().stdout;
    let mut lines: Vec<String> = String::from_utf8_lossy(&out).lines().map(str::to_owned).collect();
    lines.sort();
    lines
}

/// The checkout as the task found it: only the user's two edits.
fn assert_as_before(wc: &Path, case: &str) {
    assert_eq!(status(wc), ["M       a.txt", "M       lib/x.txt"], "{case}");
    assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{case}");
    assert_eq!(std::fs::read_to_string(wc.join("lib/x.txt")).unwrap(), "x\nuser\n", "{case}");
    assert_eq!(std::fs::read_to_string(wc.join("lib/y.txt")).unwrap(), "y\n", "{case}");
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_the_task_takes_back_what_svn_scheduled() {
    check_rollbacks(AgentChangesView::SinceStart).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_the_turn_takes_back_what_svn_scheduled() {
    check_rollbacks(AgentChangesView::LastTurn).await;
}

/// Each way of scheduling something, rolled back in `view`: the user's own edits stay.
async fn check_rollbacks(view: AgentChangesView) {
    if !have_svn() {
        return;
    }
    type Work = fn(&Path);
    let cases: [(&str, Work); 7] = [
        ("moved folder", |wc| run(wc, "svn", &["mv", "-q", "lib", "moved"])),
        ("moved folder, edited after", |wc| {
            run(wc, "svn", &["mv", "-q", "lib", "moved"]);
            std::fs::write(wc.join("moved/y.txt"), "agent\n").unwrap();
        }),
        ("copied folder", |wc| run(wc, "svn", &["cp", "-q", "lib", "copy"])),
        ("removed edited file", |wc| run(wc, "svn", &["rm", "-q", "--force", "a.txt"])),
        ("removed folder", |wc| run(wc, "svn", &["rm", "-q", "--force", "lib"])),
        ("moved edited file", |wc| run(wc, "svn", &["mv", "-q", "a.txt", "b.txt"])),
        ("copied edited file", |wc| run(wc, "svn", &["cp", "-q", "a.txt", "c.txt"])),
    ];
    let mut failed = Vec::new();
    for (name, work) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc) = after_a_turn(&base, work).await;
        let case = name;
        let rolled = mgr.rollback_changes(&id, None, view).await;
        let content = |file: &str| std::fs::read_to_string(wc.join(file)).unwrap_or_default();
        let left = (status(&wc), content("a.txt"), content("lib/x.txt"), content("lib/y.txt"));
        let wanted = ["M       a.txt", "M       lib/x.txt"].map(str::to_owned).to_vec();
        if rolled.is_err() || left != (wanted, "base\nuser\n".into(), "x\nuser\n".into(), "y\n".into()) {
            failed.push(format!("{case}: {:?} {left:?}", rolled.err().map(|e| e.message)));
        }
        mgr.shutdown();
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_a_selected_move_restores_both_names() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc) = after_a_turn(&base, |wc| run(wc, "svn", &["mv", "-q", "a.txt", "b.txt"])).await;
        mgr.rollback_changes(&id, Some(vec!["b.txt".into()]), view).await.unwrap();
        assert_as_before(&wc, &format!("{view:?}"));
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_that_could_not_read_the_changes_there_does_not_roll_back_to_its_start() {
    if !have_svn() {
        return;
    }
    // As the task starts: the working copy can't be looked for, or its status can't be read.
    for (git_enabled, lookup_fails) in [(true, true), (true, false), (false, true), (false, false)] {
        let case = format!("git {git_enabled}, lookup fails {lookup_fails}");
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let wc = checkout(&base);
        std::fs::write(wc.join("a.txt"), "base\nuser\n").unwrap();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings {
            config_dir: Some(base.join("svn-config")),
            ..Default::default()
        }));
        let provider = ide_svn::Provider::new(ctx);
        // Another checkout, found and then broken: its `status` fails.
        let other = base.join("other");
        run(&base, "svn", &["checkout", "-q", &format!("file://{}", base.join("repository").display()), "other"]);
        let broken = provider.discover(&other).unwrap().unwrap();
        std::fs::write(other.join(".svn/wc.db"), "broken").unwrap();

        let mgr = manager(&data, Arc::new(FakeAgent::default()));
        let asked = AtomicU32::new(0);
        mgr.set_working_copy_hook(Arc::new(move |folder| match asked.fetch_add(1, Ordering::SeqCst) {
            0 if lookup_fails => Err(IdeError::internal("svn is not there")),
            0 => Ok(Some(broken.clone())),
            _ => provider.discover(folder),
        }));
        mgr.set_git_enabled_hook(Arc::new(move || git_enabled));
        let task = mgr
            .create(NewAgentTask {
                project_root: Some(IpcPath(wc.clone())),
                prompt: text("Hello"),
                provider: "claude".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let id = task.id.as_str();
        one_turn(&mgr, id, None, || std::fs::write(wc.join("a.txt"), "base\nuser\nagent\n").unwrap()).await;

        let refused = mgr.rollback_changes(id, None, AgentChangesView::SinceStart).await.unwrap_err();
        assert!(refused.message.contains("couldn't be read"), "{case}: {}", refused.message);
        assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\nagent\n", "{case}");
        // The turn was recorded as it started, so it rolls back.
        mgr.rollback_changes(id, None, AgentChangesView::LastTurn).await.unwrap();
        assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{case}");
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_last_turn_lists_a_copied_or_moved_folder() {
    use ChangeKind::{Added, Renamed};
    if !have_svn() {
        return;
    }
    type Work = fn(&Path);
    let cases: [(Work, (&str, ChangeKind)); 2] = [
        (|wc| run(wc, "svn", &["cp", "-q", "lib", "copy"]), ("copy", Added)),
        (|wc| run(wc, "svn", &["mv", "-q", "lib", "moved"]), ("moved", Renamed)),
    ];
    for (work, (folder, kind)) in cases {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, _wc) = after_a_turn(&base, work).await;
        let listed = rows(mgr.turn_changes(&id).await.unwrap());
        // Beside it: the file inside that already had the user's edit.
        assert!(listed.contains(&(folder.to_owned(), kind, 0, 0)), "{listed:?}");
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_one_file_of_a_removed_folder_changes_nothing() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc) = after_a_turn(&base, |wc| run(wc, "svn", &["rm", "-q", "--force", "lib"])).await;
        let removed = status(&wc);
        let one = Some(vec!["lib/x.txt".to_owned()]);
        let refused = mgr.rollback_changes(&id, one, view).await.unwrap_err();
        assert!(refused.message.contains("lib/y.txt"), "{view:?}: {}", refused.message);
        assert_eq!(status(&wc), removed, "{view:?}");
        // All of them together come back.
        let all = Some(vec!["lib/x.txt".to_owned(), "lib/y.txt".to_owned()]);
        mgr.rollback_changes(&id, all, view).await.unwrap();
        assert_as_before(&wc, &format!("{view:?}"));
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_the_task_leaves_a_file_gone_before_it_as_it_was() {
    check_gone_before(AgentChangesView::SinceStart).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_the_turn_leaves_a_file_gone_before_it_as_it_was() {
    check_gone_before(AgentChangesView::LastTurn).await;
}

/// The user removed `lib/y.txt` before the task, with `svn rm` or only from disk, and the agent
/// then removed or moved its folder: rolled back in `view`, the file is gone the same way.
async fn check_gone_before(view: AgentChangesView) {
    if !have_svn() {
        return;
    }
    type Work = fn(&Path);
    let states: [(&str, Work, &str); 2] = [
        ("svn rm", |wc| run(wc, "svn", &["rm", "-q", "lib/y.txt"]), "D       lib/y.txt"),
        ("missing", |wc| std::fs::remove_file(wc.join("lib/y.txt")).unwrap(), "!       lib/y.txt"),
    ];
    let agent: [(&str, Work); 2] = [
        ("removed folder", |wc| run(wc, "svn", &["rm", "-q", "--force", "lib"])),
        ("moved folder", |wc| run(wc, "svn", &["mv", "-q", "lib", "moved"])),
    ];
    let mut failed = Vec::new();
    for (state, user, left) in states {
        for (name, work) in agent {
            let tmp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(tmp.path()).unwrap();
            let (mgr, id, wc) = after_a_turn_with(&base, user, work).await;
            let rolled = mgr.rollback_changes(&id, None, view).await;
            let mut wanted = vec![left.to_owned(), "M       a.txt".into(), "M       lib/x.txt".into()];
            wanted.sort();
            if rolled.is_err() || status(&wc) != wanted {
                failed.push(format!("{state}, {name}: {:?} {:?}", rolled.err().map(|e| e.message), status(&wc)));
            }
            mgr.shutdown();
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_whole_task_compares_with_the_files_as_the_task_found_them() {
    use ChangeKind::Modified;
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let original = "1\n2\n3\n4\n5\n6\n7\n";
    let lines = |wc: &Path| {
        std::fs::write(wc.join("lines.txt"), original).unwrap();
        run(wc, "svn", &["add", "-q", "lines.txt"]);
        run(wc, "svn", &["commit", "-q", "-m", "add lines", "lines.txt"]);
    };
    // The agent undoes the user's own edit of `a.txt`, and edits a line.
    let (mgr, id, wc) = after_a_turn_with(&base, lines, |wc| {
        std::fs::write(wc.join("a.txt"), "base\n").unwrap();
        std::fs::write(wc.join("lines.txt"), original.replace("1\n", "one\n")).unwrap();
    })
    .await;
    let listed = [("a.txt".to_owned(), Modified, 0, 1), ("lines.txt".to_owned(), Modified, 1, 1)];
    let since_start = async |rel: &str| mgr.base_text(&id, wc.join(rel), AgentChangesView::SinceStart).await.unwrap();
    assert_eq!(rows(mgr.changes(&id).await.unwrap()), listed);
    assert_eq!(since_start("a.txt").await.as_deref(), Some("base\nuser\n"));

    // Someone else's commit, brought in by an update: `BASE` moves, the task's start doesn't.
    run(&base, "svn", &["checkout", "-q", &format!("file://{}", base.join("repository").display()), "other"]);
    std::fs::write(base.join("other/lines.txt"), original.replace("7\n", "seven\n")).unwrap();
    run(&base.join("other"), "svn", &["commit", "-q", "-m", "seven"]);
    run(&wc, "svn", &["update", "-q"]);
    assert_eq!(since_start("lines.txt").await.as_deref(), Some(original));

    // Committing doesn't take a file out of the task's changes either.
    run(&wc, "svn", &["commit", "-q", "-m", "agent's line", "lines.txt"]);
    assert_eq!(since_start("lines.txt").await.as_deref(), Some(original));
    let after = [("a.txt".to_owned(), Modified, 0, 1), ("lines.txt".to_owned(), Modified, 2, 2)];
    assert_eq!(rows(mgr.changes(&id).await.unwrap()), after);

    mgr.rollback_changes(&id, None, AgentChangesView::SinceStart).await.unwrap();
    assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n");
    assert_eq!(std::fs::read_to_string(wc.join("lines.txt")).unwrap(), original);
    assert!(mgr.changes(&id).await.unwrap().is_empty());
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_too_large_to_keep_is_refused_rather_than_taken_from_a_later_commit() {
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let large = "x".repeat(8 * 1024 * 1024) + "\n";
    let add = |wc: &Path| {
        std::fs::write(wc.join("large.txt"), &large).unwrap();
        run(wc, "svn", &["add", "-q", "large.txt"]);
        run(wc, "svn", &["commit", "-q", "-m", "add large", "large.txt"]);
    };
    let edited = large.clone() + "agent\n";
    let (mgr, id, wc) =
        after_a_turn_with(&base, add, |wc| std::fs::write(wc.join("large.txt"), &edited).unwrap()).await;
    run(&wc, "svn", &["commit", "-q", "-m", "agent's line", "large.txt"]);

    assert!(rows(mgr.changes(&id).await.unwrap()).iter().any(|row| row.0 == "large.txt"));
    let refused = mgr.rollback_changes(&id, None, AgentChangesView::SinceStart).await.unwrap_err();
    assert!(refused.message.contains("large.txt"), "{}", refused.message);
    assert_eq!(std::fs::read_to_string(wc.join("large.txt")).unwrap().len(), edited.len());
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_of_a_folder_copied_before_the_turn_rolls_back_to_what_it_was() {
    if !have_svn() {
        return;
    }
    let copy = |wc: &Path| run(wc, "svn", &["cp", "-q", "lib", "copy"]);
    let edit = |wc: &Path| std::fs::write(wc.join("copy/y.txt"), "agent\n").unwrap();
    let read = |wc: &Path| std::fs::read_to_string(wc.join("copy/y.txt")).unwrap_or_else(|e| e.to_string());
    // Copied by the user before the task, rolled back in both views.
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc) = after_a_turn_with(&base, copy, edit).await;
        mgr.rollback_changes(&id, None, view).await.unwrap();
        assert_eq!(read(&wc), "y\n", "{view:?}");
        mgr.shutdown();
    }
    // Copied by the agent in an earlier turn.
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (mgr, id, wc) = after_a_turn(&base, copy).await;
    one_turn(&mgr, &id, Some("more"), || edit(&wc)).await;
    mgr.rollback_changes(&id, None, AgentChangesView::LastTurn).await.unwrap();
    assert_eq!(read(&wc), "y\n");
    mgr.shutdown();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_a_symbolic_link_never_writes_through_it() {
    use std::os::unix::fs::symlink;
    if !have_svn() {
        return;
    }
    let link = |wc: &Path| {
        std::fs::write(wc.join("target.txt"), "target\n").unwrap();
        symlink("target.txt", wc.join("link")).unwrap();
        run(wc, "svn", &["add", "-q", "target.txt", "link"]);
        run(wc, "svn", &["commit", "-q", "-m", "add link", "target.txt", "link"]);
    };
    type Work = fn(&Path);
    let cases: [(&str, Work); 3] = [
        ("removed", |wc| std::fs::remove_file(wc.join("link")).unwrap()),
        ("removed with svn", |wc| run(wc, "svn", &["rm", "-q", "link"])),
        ("retargeted", |wc| {
            std::fs::remove_file(wc.join("link")).unwrap();
            std::os::unix::fs::symlink("a.txt", wc.join("link")).unwrap();
        }),
    ];
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        for (name, work) in cases {
            let tmp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(tmp.path()).unwrap();
            let (mgr, id, wc) = after_a_turn_with(&base, link, work).await;
            mgr.rollback_changes(&id, None, view).await.unwrap();
            let case = format!("{name}, {view:?}");
            assert_eq!(std::fs::read_link(wc.join("link")).ok(), Some("target.txt".into()), "{case}");
            assert_eq!(std::fs::read_to_string(wc.join("target.txt")).unwrap(), "target\n", "{case}");
            assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{case}");
            assert_eq!(status(&wc), ["M       a.txt", "M       lib/x.txt"], "{case}");
            mgr.shutdown();
        }
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_link_the_user_had_retargeted_rolls_back_to_their_target() {
    use std::os::unix::fs::symlink;
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let retarget = |wc: &Path| {
            symlink("lib/y.txt", wc.join("link")).unwrap();
            run(wc, "svn", &["add", "-q", "link"]);
            run(wc, "svn", &["commit", "-q", "-m", "add link", "link"]);
            std::fs::remove_file(wc.join("link")).unwrap();
            symlink("a.txt", wc.join("link")).unwrap();
        };
        let (mgr, id, wc) =
            after_a_turn_with(&base, retarget, |wc| std::fs::remove_file(wc.join("link")).unwrap()).await;
        mgr.rollback_changes(&id, None, view).await.unwrap();
        assert_eq!(std::fs::read_link(wc.join("link")).ok(), Some("a.txt".into()), "{view:?}");
        assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{view:?}");
        mgr.shutdown();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fork_keeps_the_files_it_changes_first_beside_the_ones_it_was_given() {
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (mgr, id, wc) =
        after_a_turn(&base, |wc| std::fs::write(wc.join("a.txt"), "base\nuser\nagent\n").unwrap()).await;
    let fork = mgr.fork(&id, None).await.unwrap();
    one_turn(&mgr, &fork.id, Some("more"), || std::fs::write(wc.join("lib/y.txt"), "fork\n").unwrap()).await;
    for (rel, was) in [("a.txt", "base\nuser\n"), ("lib/y.txt", "y\n")] {
        let text = mgr.base_text(&fork.id, wc.join(rel), AgentChangesView::SinceStart).await.unwrap();
        assert_eq!(text.as_deref(), Some(was), "{rel}");
    }
    // The task forked from keeps its own.
    let text = mgr.base_text(&id, wc.join("a.txt"), AgentChangesView::SinceStart).await.unwrap();
    assert_eq!(text.as_deref(), Some("base\nuser\n"));
    mgr.rollback_changes(&fork.id, None, AgentChangesView::SinceStart).await.unwrap();
    assert_as_before(&wc, "fork");
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copied_folder_stays_in_the_whole_task_after_it_is_committed() {
    use ChangeKind::Added;
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (mgr, id, wc) = after_a_turn(&base, |wc| run(wc, "svn", &["cp", "-q", "lib", "copy"])).await;
    run(&wc, "svn", &["commit", "-q", "-m", "copy lib", "copy"]);
    // Never versioned: not one of the task's committed files.
    std::fs::write(wc.join("copy/build.o"), "object\n").unwrap();

    let listed = rows(mgr.changes(&id).await.unwrap());
    assert_eq!(listed, [("copy/x.txt".to_owned(), Added, 2, 0), ("copy/y.txt".to_owned(), Added, 1, 0)]);
    mgr.rollback_changes(&id, None, AgentChangesView::SinceStart).await.unwrap();
    assert!(!wc.join("copy/x.txt").exists() && !wc.join("copy/y.txt").exists());
    assert!(mgr.changes(&id).await.unwrap().is_empty());
    assert_eq!(std::fs::read_to_string(wc.join("lib/x.txt")).unwrap(), "x\nuser\n");
    mgr.shutdown();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_fork_that_cannot_copy_its_baseline_does_not_roll_back_to_a_later_base() {
    use std::os::unix::fs::PermissionsExt;
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (mgr, id, wc) =
        after_a_turn(&base, |wc| std::fs::write(wc.join("a.txt"), "base\nuser\nagent\n").unwrap()).await;
    let fork = mgr.fork(&id, None).await.unwrap();
    for copy in std::fs::read_dir(base.join("data/store").join(format!("{id}.before"))).unwrap() {
        std::fs::set_permissions(copy.unwrap().path(), std::fs::Permissions::from_mode(0o000)).unwrap();
    }
    one_turn(&mgr, &fork.id, Some("more"), || std::fs::write(wc.join("lib/y.txt"), "fork\n").unwrap()).await;
    run(&wc, "svn", &["commit", "-q", "-m", "fork's line", "lib/y.txt"]);

    let own = Some(vec!["lib/y.txt".to_owned()]);
    let refused = mgr.rollback_changes(&fork.id, own, AgentChangesView::SinceStart).await.unwrap_err();
    assert!(refused.message.contains("couldn't be read"), "{}", refused.message);
    assert_eq!(std::fs::read_to_string(wc.join("lib/y.txt")).unwrap(), "fork\n");
    mgr.shutdown();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_reads_like_a_link_is_still_a_file() {
    use std::os::unix::fs::symlink;
    if !have_svn() {
        return;
    }
    // The user's file holds what svn writes for a link; the agent puts a link there.
    let note = |wc: &Path| std::fs::write(wc.join("note"), "link a.txt").unwrap();
    for target in ["a.txt", "lib/y.txt"] {
        for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
            let case = format!("to {target}, {view:?}");
            let tmp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(tmp.path()).unwrap();
            let (mgr, id, wc) = after_a_turn_with(&base, note, |wc| {
                std::fs::remove_file(wc.join("note")).unwrap();
                symlink(target, wc.join("note")).unwrap();
            })
            .await;
            let listed = rows(mgr.changes(&id).await.unwrap());
            assert!(listed.iter().any(|row| row.0 == "note"), "{case}: {listed:?}");
            mgr.rollback_changes(&id, None, view).await.unwrap();
            assert!(wc.join("note").symlink_metadata().unwrap().is_file(), "{case}");
            assert_eq!(std::fs::read_to_string(wc.join("note")).unwrap(), "link a.txt", "{case}");
            assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{case}");
            assert_eq!(std::fs::read_to_string(wc.join("lib/y.txt")).unwrap(), "y\n", "{case}");
            mgr.shutdown();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_file_the_user_edited_between_turns_is_not_rolled_back_to_base() {
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let large = "x".repeat(8 * 1024 * 1024) + "\n";
    let add = |wc: &Path| {
        std::fs::write(wc.join("large.txt"), &large).unwrap();
        run(wc, "svn", &["add", "-q", "large.txt"]);
        run(wc, "svn", &["commit", "-q", "-m", "add large", "large.txt"]);
    };
    let (mgr, id, wc) = after_a_turn_with(&base, add, |_| {}).await;
    // Between the turns, and too large for the next one to keep a copy of.
    std::fs::write(wc.join("large.txt"), large.clone() + "user\n").unwrap();
    let edited = large.clone() + "user\nagent\n";
    one_turn(&mgr, &id, Some("more"), || std::fs::write(wc.join("large.txt"), &edited).unwrap()).await;

    let refused = mgr.rollback_changes(&id, None, AgentChangesView::SinceStart).await.unwrap_err();
    assert!(refused.message.contains("large.txt"), "{}", refused.message);
    assert_eq!(std::fs::read_to_string(wc.join("large.txt")).unwrap().len(), edited.len());
    mgr.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_copy_budget_keeps_a_versioned_edit_before_unversioned_files() {
    const SIZE: u64 = 8 * 1024 * 1024;
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let sized = |path: PathBuf| std::fs::File::create(path).unwrap().set_len(SIZE).unwrap();
    // 32 such files fill the budget; the versioned one sorts after every unversioned name.
    let user = |wc: &Path| {
        std::fs::write(wc.join("z.bin"), "z\n").unwrap();
        run(wc, "svn", &["add", "-q", "z.bin"]);
        run(wc, "svn", &["commit", "-q", "-m", "add z", "z.bin"]);
        sized(wc.join("z.bin"));
        (0..32).for_each(|i| sized(wc.join(format!("u{i:02}.bin"))));
    };
    let (mgr, id, wc) = after_a_turn_with(&base, user, |wc| std::fs::write(wc.join("z.bin"), "agent\n").unwrap()).await;
    for view in [AgentChangesView::LastTurn, AgentChangesView::SinceStart] {
        std::fs::write(wc.join("z.bin"), "agent\n").unwrap();
        mgr.rollback_changes(&id, Some(vec!["z.bin".to_owned()]), view).await.unwrap();
        assert_eq!(std::fs::metadata(wc.join("z.bin")).unwrap().len(), SIZE, "{view:?}");
    }
    mgr.shutdown();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_never_writes_into_or_prunes_behind_a_linked_folder() {
    use std::os::unix::fs::symlink;
    if !have_svn() {
        return;
    }
    for (view, folder) in [AgentChangesView::SinceStart, AgentChangesView::LastTurn]
        .into_iter()
        .flat_map(|view| [(view, "lib"), (view, "pkg")])
    {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let outside = base.join("outside");
        std::fs::create_dir_all(outside.join("new")).unwrap();
        std::fs::write(outside.join("y.txt"), "outside\n").unwrap();
        // The agent makes a new file, then puts links out of the checkout where its folders are.
        let (mgr, id, wc) = after_a_turn(&base, |wc| {
            std::fs::create_dir_all(wc.join("pkg/new")).unwrap();
            std::fs::write(wc.join("pkg/new/n.txt"), "n\n").unwrap();
        })
        .await;
        one_turn(&mgr, &id, Some("more"), || {
            std::fs::remove_dir_all(wc.join(folder)).unwrap();
            symlink(&outside, wc.join(folder)).unwrap();
        })
        .await;
        let result = mgr.rollback_changes(&id, None, view).await;
        assert_eq!(
            std::fs::read_to_string(outside.join("y.txt")).unwrap(),
            "outside\n",
            "{folder}, {view:?}: {result:?}"
        );
        assert!(!outside.join("x.txt").exists(), "written through the link, {folder}, {view:?}: {result:?}");
        assert!(outside.join("new").is_dir(), "pruned behind the link, {folder}, {view:?}: {result:?}");
        mgr.shutdown();
    }
}

#[cfg(unix)]
#[test]
fn removing_a_file_seen_through_a_link_prunes_no_folder_there() {
    if !have_svn() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let wc = checkout(&base);
    std::fs::create_dir_all(base.join("outside/empty")).unwrap();
    std::os::unix::fs::symlink(base.join("outside"), wc.join("pkg")).unwrap();
    let config_dir = Some(base.join("svn-config"));
    let ctx = Arc::new(ide_svn::SvnContext::new(ide_svn::Settings { config_dir, ..Default::default() }));
    let backend = ide_svn::Provider::new(ctx).discover(&wc).unwrap().unwrap();
    let rel = "pkg/empty/n.txt".to_owned();
    let (native, path) = (PathBuf::from(&rel), wc.join(&rel));
    let plan = vec![worktree::PutBack { rel, native, path, content: None, missing: false }];
    crate::backend_changes::put_back(&*backend, plan, &BTreeMap::new(), None).unwrap();
    assert!(base.join("outside/empty").is_dir());
}

/// The agent puts a link out of the checkout where `lib` is; `outside` holds its own `x.txt`.
#[cfg(unix)]
async fn after_replacing_lib(base: &Path) -> (AgentManager, String, PathBuf, PathBuf) {
    let outside = base.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("x.txt"), "outside\n").unwrap();
    let (mgr, id, wc) = after_a_turn(base, |wc| {
        std::fs::remove_dir_all(wc.join("lib")).unwrap();
        std::os::unix::fs::symlink(&outside, wc.join("lib")).unwrap();
    })
    .await;
    (mgr, id, wc, outside)
}

#[cfg(unix)]
fn assert_outside_kept(outside: &Path, case: &str) {
    assert_eq!(std::fs::read_to_string(outside.join("x.txt")).unwrap(), "outside\n", "{case}");
    assert_eq!(std::fs::read_dir(outside).unwrap().count(), 1, "{case}");
}

/// Neither a working-copy lock nor what a rollback set aside is left behind.
#[cfg(unix)]
fn assert_left_clean(wc: &Path, case: &str) {
    assert!(status(wc).iter().all(|line| line.as_bytes().get(2) != Some(&b'L')), "{case}: {:?}", status(wc));
    let stashed = std::fs::read_dir(wc).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().starts_with(".open"));
    assert!(!stashed, "{case}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn rolling_back_a_folder_replaced_by_a_link_puts_the_folder_back() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        for steps in [vec![None], vec![Some(vec!["lib".to_owned()])], vec![Some(vec!["lib".to_owned()]), None]] {
            let case = format!("{view:?} {steps:?}");
            let tmp = tempfile::tempdir().unwrap();
            let base = ide_core::canonicalize(tmp.path()).unwrap();
            let (mgr, id, wc, outside) = after_replacing_lib(&base).await;
            // The link itself is a row, to ask for.
            assert!(rows(mgr.changes(&id).await.unwrap()).iter().any(|row| row.0 == "lib"), "{case}");
            for paths in steps {
                mgr.rollback_changes(&id, paths, view).await.unwrap_or_else(|e| panic!("{case}: {}", e.message));
                assert!(!wc.join("lib").is_symlink(), "{case}");
                // The user's edit of `lib/x.txt` from before the task is back with the folder.
                assert_as_before(&wc, &case);
                assert_outside_kept(&outside, &case);
                assert_left_clean(&wc, &case);
            }
            mgr.shutdown();
        }
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn one_file_of_a_folder_replaced_by_a_link_is_not_rolled_back_alone() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc, outside) = after_replacing_lib(&base).await;
        let was = status(&wc);
        let one = Some(vec!["lib/x.txt".to_owned()]);
        assert!(mgr.rollback_changes(&id, one, view).await.is_err(), "{view:?}");
        assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside, "{view:?}");
        assert_eq!(status(&wc), was, "{view:?}");
        assert_outside_kept(&outside, "one file");
        assert_left_clean(&wc, "one file");
        mgr.shutdown();
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_link_the_user_had_before_the_task_stays() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("x.txt"), "outside\n").unwrap();
        let link = |wc: &Path| {
            std::fs::remove_dir_all(wc.join("lib")).unwrap();
            std::os::unix::fs::symlink(&outside, wc.join("lib")).unwrap();
        };
        let edit = |wc: &Path| std::fs::write(wc.join("a.txt"), "base\nuser\nagent\n").unwrap();
        let (mgr, id, wc) = after_a_turn_with(&base, link, edit).await;
        let was = status(&wc);
        mgr.rollback_changes(&id, None, view).await.unwrap();
        assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside, "{view:?}");
        assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n", "{view:?}");
        assert_eq!(status(&wc), was, "{view:?}");
        assert_outside_kept(&outside, "user's link");
        assert_left_clean(&wc, "user's link");
        mgr.shutdown();
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_link_the_agent_adds_to_a_folder_is_removed_alone() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("x.txt"), "outside\n").unwrap();
        let add = |wc: &Path| std::os::unix::fs::symlink(&outside, wc.join("new")).unwrap();
        let (mgr, id, wc) = after_a_turn(&base, add).await;
        mgr.rollback_changes(&id, None, view).await.unwrap_or_else(|e| panic!("{view:?}: {}", e.message));
        assert!(wc.join("new").symlink_metadata().is_err(), "{view:?}");
        assert_as_before(&wc, "new link");
        assert_outside_kept(&outside, "new link");
        assert_left_clean(&wc, "new link");
        mgr.shutdown();
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_revert_leaves_the_folder_link_as_it_was() {
    use std::os::unix::fs::PermissionsExt;
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc, outside) = after_replacing_lib(&base).await;
        // svn, except that it refuses to revert.
        let wrapper = base.join("svn-wrapper");
        std::fs::write(
            &wrapper,
            "#!/bin/sh\nif [ \"$1\" = revert ]; then echo 'svn: E155004: locked' >&2; exit 1; fi\nexec svn \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let config_dir = Some(base.join("svn-config"));
        let settings = ide_svn::Settings { executable: Some(wrapper), config_dir, ..Default::default() };
        let provider = ide_svn::Provider::new(Arc::new(ide_svn::SvnContext::new(settings)));
        mgr.set_working_copy_hook(Arc::new(move |folder| provider.discover(folder)));
        let was = status(&wc);
        assert!(mgr.rollback_changes(&id, None, view).await.is_err(), "{view:?}");
        assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside, "{view:?}");
        assert_eq!(status(&wc), was, "{view:?}");
        assert_outside_kept(&outside, "refused");
        assert_left_clean(&wc, "refused");
        mgr.shutdown();
    }
}

/// The agent writes through the user's own link, and later turns follow the one that made a link.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_link_is_only_taken_away_by_rolling_back_what_made_it() {
    if !have_svn() {
        return;
    }
    // Writing through the user's link changes what it points at, never the link.
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let link = |wc: &Path| {
            std::fs::remove_dir_all(wc.join("lib")).unwrap();
            std::os::unix::fs::symlink(&outside, wc.join("lib")).unwrap();
        };
        let through = |wc: &Path| std::fs::write(wc.join("lib/x.txt"), "agent\n").unwrap();
        let (mgr, id, wc) = after_a_turn_with(&base, link, through).await;
        let _ = mgr.rollback_changes(&id, None, view).await;
        assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside, "{view:?}");
        assert_eq!(std::fs::read_to_string(outside.join("x.txt")).unwrap(), "agent\n", "{view:?}");
        assert_left_clean(&wc, "written through");
        mgr.shutdown();
    }

    // The last turn did not make the link: rolling it back leaves it. The whole task did.
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    let (mgr, id, wc, outside) = after_replacing_lib(&base).await;
    one_turn(&mgr, &id, Some("more"), || std::fs::write(wc.join("a.txt"), "base\nuser\nagent\n").unwrap()).await;
    mgr.rollback_changes(&id, None, AgentChangesView::LastTurn).await.unwrap();
    assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside);
    assert_eq!(std::fs::read_to_string(wc.join("a.txt")).unwrap(), "base\nuser\n");
    mgr.rollback_changes(&id, None, AgentChangesView::SinceStart).await.unwrap();
    assert_as_before(&wc, "two turns");
    assert_outside_kept(&outside, "two turns");
    assert_left_clean(&wc, "two turns");
    mgr.shutdown();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_file_the_user_had_removed_stays_removed_when_its_folder_returns() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let remove = |wc: &Path| std::fs::remove_file(wc.join("lib/y.txt")).unwrap();
        let link = |wc: &Path| {
            std::fs::remove_dir_all(wc.join("lib")).unwrap();
            std::os::unix::fs::symlink(&outside, wc.join("lib")).unwrap();
        };
        let (mgr, id, wc) = after_a_turn_with(&base, remove, link).await;
        mgr.rollback_changes(&id, None, view).await.unwrap_or_else(|e| panic!("{view:?}: {}", e.message));
        assert!(!wc.join("lib").is_symlink() && wc.join("lib/x.txt").is_file(), "{view:?}");
        assert!(!wc.join("lib/y.txt").exists(), "{view:?}");
        assert_eq!(std::fs::read_to_string(wc.join("lib/x.txt")).unwrap(), "x\nuser\n", "{view:?}");
        assert_eq!(status(&wc), ["!       lib/y.txt", "M       a.txt", "M       lib/x.txt"], "{view:?}");
        assert_left_clean(&wc, "removed before");
        mgr.shutdown();
    }
}

/// The user's own link to a folder, which the agent points elsewhere, comes back as theirs.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_link_the_agent_retargets_goes_back_to_the_users() {
    use std::os::unix::fs::symlink;
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mine, other) = (base.join("mine"), base.join("other"));
        for dir in [&mine, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let link = |wc: &Path| {
            std::fs::remove_dir_all(wc.join("lib")).unwrap();
            symlink(&mine, wc.join("lib")).unwrap();
        };
        let retarget = |wc: &Path| {
            std::fs::remove_file(wc.join("lib")).unwrap();
            symlink(&other, wc.join("lib")).unwrap();
        };
        let (mgr, id, wc) = after_a_turn_with(&base, link, retarget).await;
        let listed = rows(mgr.changes(&id).await.unwrap());
        let result = mgr.rollback_changes(&id, None, view).await;
        let now = std::fs::read_link(wc.join("lib")).ok();
        // It is a link still, theirs where the status shows the link itself.
        if listed.iter().any(|row| row.0 == "lib") && result.is_ok() {
            assert_eq!(now.as_ref(), Some(&mine), "{view:?}");
        }
        assert!(now.is_some(), "{view:?}");
        assert_left_clean(&wc, "retargeted");
        mgr.shutdown();
    }
}

/// Failing after svn put the folder back (no copy of the user's edit is left) takes it away
/// again; rewinding the conversation asks for the link to be rolled back first.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_rollback_that_cannot_finish_leaves_the_folder_link_as_it_was() {
    if !have_svn() {
        return;
    }
    for view in [AgentChangesView::SinceStart, AgentChangesView::LastTurn] {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (mgr, id, wc, outside) = after_replacing_lib(&base).await;
        let was = status(&wc);

        let refused = mgr.rollback(&id, 0, true).await.unwrap_err();
        assert!(refused.message.contains("link"), "{view:?}: {}", refused.message);
        assert_eq!(status(&wc), was, "{view:?}");

        for entry in std::fs::read_dir(base.join("data/store")).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|kind| kind == "before" || kind == "turn") {
                std::fs::remove_dir_all(path).unwrap();
            }
        }
        assert!(mgr.rollback_changes(&id, None, view).await.is_err(), "{view:?}");
        assert_eq!(std::fs::read_link(wc.join("lib")).unwrap(), outside, "{view:?}");
        assert_eq!(status(&wc), was, "{view:?}");
        assert_outside_kept(&outside, "no copies");
        assert_left_clean(&wc, "no copies");
        mgr.shutdown();
    }
}
