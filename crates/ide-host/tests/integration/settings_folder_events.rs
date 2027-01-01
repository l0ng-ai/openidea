//! What the IDE writes to the project's `.openidea` folder, as the windows showing the project hear of it.

use crate::common;

use ide_core::IdeEvent;
use ide_host::{Host, ops};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::{process::Command, sync::Arc, time::Duration};

const WINDOWS: [&str; 2] = ["main", "second"];

fn git(root: &Path, args: &[&str]) {
    let out = Command::new("git").current_dir(root).args(args).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// A folder with `repos` in it, open in two windows, and the changed files each window heard of.
struct Fixture {
    host: Arc<Host>,
    root: PathBuf,
    seen: Arc<parking_lot::Mutex<BTreeMap<String, Vec<PathBuf>>>>,
    /// The windows told to read the run configurations again.
    reloads: Arc<parking_lot::Mutex<BTreeSet<String>>>,
    _temp: tempfile::TempDir,
}

impl Fixture {
    fn open(repos: &[&str]) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        for repo in repos {
            let repo = root.join(repo);
            std::fs::create_dir_all(&repo).unwrap();
            git(&repo, &["init", "-q", "-b", "main"]);
            std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        }
        let seen: Arc<parking_lot::Mutex<BTreeMap<String, Vec<PathBuf>>>> = Arc::default();
        let reloads: Arc<parking_lot::Mutex<BTreeSet<String>>> = Arc::default();
        let mut config = common::host_config(&base);
        config.sink_for = Box::new({
            let (seen, reloads) = (seen.clone(), reloads.clone());
            move |window| {
                let (seen, reloads, window) = (seen.clone(), reloads.clone(), window.to_owned());
                Arc::new(move |event| {
                    if matches!(&event, IdeEvent::SettingsChanged { key } if key == "run.local") {
                        reloads.lock().insert(window.clone());
                    }
                    if let IdeEvent::FsChanged { created, modified, removed, .. } = event {
                        let paths = created.into_iter().chain(modified).chain(removed).map(PathBuf::from);
                        seen.lock().entry(window.clone()).or_default().extend(paths);
                    }
                })
            }
        });
        let host = Host::new(config).shared();
        host.trust.decide(&root, true, false).unwrap();
        for window in WINDOWS {
            let project = host.open_project(window, &root).unwrap();
            assert!(project.index.wait_idle(Duration::from_secs(20)));
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while project.repos().all().len() != repos.len() {
                assert!(std::time::Instant::now() < deadline, "found {} repositories", project.repos().all().len());
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        Self { host, root, seen, reloads, _temp: temp }
    }

    /// Waits until both windows heard of everything written so far.
    async fn settle(&self, marker: &str) -> Vec<PathBuf> {
        let marker = self.root.join(marker);
        std::fs::write(&marker, "").unwrap();
        self.settings_files_reported_until(&marker).await
    }

    /// Waits until both windows heard of `path`, then returns the files of `.openidea` either was
    /// told about since the last call.
    async fn settings_files_reported_until(&self, path: &Path) -> Vec<PathBuf> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let heard = || WINDOWS.iter().all(|w| self.seen.lock().get(*w).is_some_and(|p| p.iter().any(|p| p == path)));
        while !heard() {
            assert!(tokio::time::Instant::now() < deadline, "{} was not reported: {:?}", path.display(), self.seen);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let dir = ide_core::project_dir::path(&self.root, "");
        let mut files: Vec<_> = std::mem::take(&mut *self.seen.lock()).into_values().flatten().collect();
        files.retain(|p| p.starts_with(&dir) && *p != dir);
        files.sort();
        files.dedup();
        files
    }

    fn save_changelists(&self, file: &str) {
        let mut state = ide_vcs::ChangelistState::initial();
        state.files.insert(file.into(), "default".into());
        ops::vcs::vcs_changelists_save(&self.host, "main", state).unwrap();
    }

    /// A detected configuration the user removed is remembered in `run.local.toml`.
    fn save_local_run_configs(&self, removed: &str) {
        ops::run::save_configs(&self.host, "main", &[], &[removed.to_owned()]).unwrap();
    }
}

/// Git ignores both files, so a report of either (or of a temporary file next to it) only makes
/// every window read the Git status again for nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saving_ignored_settings_reports_only_the_source_edits_around_it() {
    for repos in [&[""][..], &["one", "two"]] {
        let fx = Fixture::open(repos);
        let edited = fx.root.join(repos[repos.len() - 1]).join("a.txt");
        // The first saves add the folder and its `.gitignore`, which Git does list.
        fx.save_changelists("first");
        fx.save_local_run_configs("npm:first");
        let first = fx.settle("first.txt").await;
        assert!(first.contains(&ide_core::project_dir::path(&fx.root, ".gitignore")), "{first:?}");

        for (save, saved, name) in [
            (Fixture::save_changelists as fn(&Fixture, &str), "changelists.json", "b.txt"),
            (Fixture::save_local_run_configs, "run.local.toml", "c.txt"),
        ] {
            let edited = edited.with_file_name(name);
            save(&fx, "second");
            let saved = std::fs::read_to_string(ide_core::project_dir::path(&fx.root, saved)).unwrap();
            assert!(saved.contains("second"), "{saved}");
            std::fs::write(&edited, "new\n").unwrap();
            let mut reported = fx.settings_files_reported_until(&edited).await;
            // A report may come in the batch after the edit's.
            reported.extend(fx.settle(&format!("after-{name}")).await);
            assert_eq!(reported, Vec::<PathBuf>::new(), "{repos:?}");
        }
    }
}

/// Files Git lists keep being reported, whoever writes them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn settings_git_tracks_and_edits_by_other_programs_are_reported() {
    let fx = Fixture::open(&[""]);
    let shared = ide_core::project_dir::path(&fx.root, "run.toml");
    let changelists = ide_core::project_dir::path(&fx.root, "changelists.json");
    std::fs::create_dir_all(shared.parent().unwrap()).unwrap();
    std::fs::write(&shared, "").unwrap();
    std::fs::write(&changelists, "{}").unwrap();
    git(&fx.root, &["add", "-A"]);
    git(
        &fx.root,
        &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "-m",
            "first",
        ],
    );
    fx.settle("committed.txt").await;

    let config: ide_run::RunConfig = serde_json::from_value(serde_json::json!({
        "id": "user:serve", "name": "Serve", "kind": "shell", "command": "serve", "args": [], "cwd": null,
        "env": {}, "detected": false, "isTest": false, "debugAdapter": null,
    }))
    .unwrap();
    ops::run::save_configs(&fx.host, "main", &[config], &[]).unwrap();
    assert_eq!(fx.settings_files_reported_until(&shared).await, std::slice::from_ref(&shared));
    assert_modified(&fx, &shared).await;

    std::fs::write(&changelists, r#"{"lists":[],"active":"x","files":{}}"#).unwrap();
    assert_eq!(fx.settings_files_reported_until(&changelists).await, std::slice::from_ref(&changelists));
    assert_modified(&fx, &changelists).await;
}

async fn assert_modified(fx: &Fixture, path: &Path) {
    let status = ops::vcs::vcs_status_paths(&fx.host, "main", vec![path.to_owned()]).await.unwrap();
    assert_eq!(
        status.iter().map(|f| f.unstaged).collect::<Vec<_>>(),
        [Some(ide_vcs::ChangeKind::Modified)],
        "{status:?}"
    );
}

/// Edits of the ignored `run.local.toml`, by hand or by another window, reload the run configurations.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn edits_of_the_local_run_configs_are_announced_to_every_window() {
    let fx = Fixture::open(&[""]);
    fx.save_local_run_configs("npm:first");
    fx.settle("saved.txt").await;
    fx.reloads.lock().clear();

    let local = ide_core::project_dir::path(&fx.root, "run.local.toml");
    std::fs::write(&local, "").unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !WINDOWS.iter().all(|w| fx.reloads.lock().contains(*w)) {
        assert!(tokio::time::Instant::now() < deadline, "announced to {:?}", fx.reloads.lock());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Git ignores the file: nothing reads the Git status again for it.
    let reported = fx.settle("edited.txt").await;
    assert!(!reported.contains(&local), "{reported:?}");
}
