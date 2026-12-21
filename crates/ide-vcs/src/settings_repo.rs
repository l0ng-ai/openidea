//! The Git repository Settings Sync keeps the IDE settings in: a bare clone in the app data,
//! written with plumbing commands only, so no working tree or hook of the repository runs.
//! Only the files Settings Sync owns are read or written; the rest of the tree is kept as is.

use crate::cli::{Output, run, run_env, run_raw, settings_transport};

fn bare_args<'a>(args: &[&'a str]) -> Vec<&'a str> {
    // Paths in the tree keep the folder as typed, on macOS too, so every computer finds the same folder.
    ["-c", "core.precomposeUnicode=false", "--git-dir=."].into_iter().chain(args.iter().copied()).collect()
}

fn bare_run(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> IdeResult<Output> {
    let full = bare_args(args);
    run(dir, &full, stdin)
}

fn bare_run_raw(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> IdeResult<Output> {
    let full = bare_args(args);
    run_raw(dir, &full, stdin)
}

fn bare_run_env(dir: &Path, args: &[&str], stdin: Option<&[u8]>, env: &[(&str, &OsStr)]) -> IdeResult<Output> {
    let full = bare_args(args);
    run_env(dir, &full, stdin, env)
}
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The commit this machine last synced with: the base of the next three-way merge.
const SYNCED: &str = "refs/openidea/synced";
const IDENTITY: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "OpenIDEA Settings Sync"),
    ("GIT_AUTHOR_EMAIL", "settings-sync@openidea.invalid"),
    ("GIT_COMMITTER_NAME", "OpenIDEA Settings Sync"),
    ("GIT_COMMITTER_EMAIL", "settings-sync@openidea.invalid"),
];

/// The clone's record of the folder its merge base belongs to. A file, not git config: git
/// precomposes Unicode arguments on macOS, so a value read back from it may not match the input.
const FOLDER_FILE: &str = "openidea-folder";

/// `folder` as a path inside the repository (`a/b`, without the slashes around it), or an
/// error for one that is absolute or leaves the repository.
pub fn settings_folder(folder: &str) -> IdeResult<String> {
    let given = folder.trim();
    let folder = given.trim_end_matches('/').trim_end();
    let invalid = given.starts_with('/')
        || folder.contains(['\\', ':'])
        || folder.split('/').any(|part| matches!(part, "" | "." | ".."))
        || ide_core::real_path::names_git_dir(Path::new(folder));
    if !given.is_empty() && invalid {
        return Err(IdeError::invalid(format!(
            "invalid settings folder \"{given}\": use a relative path inside the repository, such as openidea/settings"
        )));
    }
    Ok(folder.to_owned())
}

/// Longest a fetch or push may take, credential prompts included.
const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);

pub struct SettingsRepo {
    dir: PathBuf,
    /// Where the settings files live in the tree: empty for the root, else `<folder>/`.
    prefix: String,
    /// Whether fetch and push may ask for credentials; otherwise only saved ones are used.
    prompts: bool,
}

/// The remote branch settings are read from and pushed to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsBranch {
    pub name: String,
    /// `None` while the branch (or the whole repository) is still empty.
    pub commit: Option<String>,
}

fn text(out: Output) -> String {
    out.stdout_str().trim().to_owned()
}

/// Runs a network command, stopped after [`NETWORK_TIMEOUT`]. Without `prompts` git uses saved
/// credentials only and fails instead of asking.
fn network(dir: &Path, args: &[&str], prompts: bool) -> IdeResult<Output> {
    let cancel = CancellationToken::new();
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let timer = std::thread::spawn({
        let cancel = cancel.clone();
        move || {
            if matches!(wait.recv_timeout(NETWORK_TIMEOUT), Err(std::sync::mpsc::RecvTimeoutError::Timeout)) {
                cancel.cancel();
            }
        }
    });
    let full = bare_args(args);
    let out = settings_transport(dir, &full, &cancel, prompts);
    drop(done);
    let _ = timer.join();
    if cancel.is_cancelled() {
        return Err(IdeError::new(ErrorKind::TimedOut, "the settings repository did not answer in time"));
    }
    out
}

impl SettingsRepo {
    /// The clone of `url` in `dir`, created on first use and started over for another URL.
    /// `folder`: the folder of the repository the settings files live in, empty for its root.
    /// Another folder is synced with as a new repository: nothing is moved or deleted.
    /// `prompts`: whether fetch and push may ask for credentials.
    pub fn open(dir: &Path, url: &str, folder: &str, prompts: bool) -> IdeResult<Self> {
        let url = url.trim();
        if url.is_empty() || url.starts_with('-') {
            return Err(IdeError::invalid("invalid settings repository URL"));
        }
        let folder = settings_folder(folder)?;
        let prefix = if folder.is_empty() { String::new() } else { format!("{folder}/") };
        let repo = Self { dir: dir.to_path_buf(), prefix, prompts };
        if dir.join("HEAD").is_file() {
            let current = bare_run_raw(dir, &["config", "--get", "remote.origin.url"], None)?;
            // The merge base belongs to the URL and the folder: another of either starts over.
            if text(current) == url && Self::synced_folder(dir)? == folder {
                return Ok(repo);
            }
            std::fs::remove_dir_all(dir)?;
        }
        std::fs::create_dir_all(dir)?;
        run(dir, &["init", "--bare", "-q"], None)?;
        bare_run(dir, &["remote", "add", "--", "origin", url], None)?;
        std::fs::write(dir.join(FOLDER_FILE), &folder)?;
        Ok(repo)
    }

    /// The folder the clone in `dir` syncs; a clone made before folders existed syncs the root.
    fn synced_folder(dir: &Path) -> IdeResult<String> {
        match std::fs::read_to_string(dir.join(FOLDER_FILE)) {
            Ok(folder) => Ok(folder),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(e.into()),
        }
    }

    /// Fetches the remote's branches; the one settings live on is `main`, else `master`, else the
    /// first there is (an empty repository gets `main`).
    pub fn fetch(&self) -> IdeResult<SettingsBranch> {
        let args = ["fetch", "--prune", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"];
        let out = network(&self.dir, &args, self.prompts)?;
        if out.code != Some(0) {
            return Err(crate::cli::failure(&args, &out.stderr, &out.stdout, out.code));
        }
        let refs = text(bare_run(
            &self.dir,
            &["for-each-ref", "--format=%(refname:lstrip=3) %(objectname)", "refs/remotes/origin"],
            None,
        )?);
        let branches: Vec<(&str, &str)> = refs.lines().filter_map(|l| l.split_once(' ')).collect();
        let pick = ["main", "master"]
            .iter()
            .find_map(|name| branches.iter().find(|(b, _)| b == name))
            .or_else(|| branches.iter().find(|(b, _)| *b != "HEAD"));
        Ok(match pick {
            Some((name, commit)) => SettingsBranch { name: (*name).into(), commit: Some((*commit).into()) },
            None => SettingsBranch { name: "main".into(), commit: None },
        })
    }

    /// The commit this machine last synced with, if it ever did with this repository.
    pub fn synced(&self) -> Option<String> {
        let out = bare_run_raw(&self.dir, &["rev-parse", "--verify", "-q", SYNCED], None).ok()?;
        (out.code == Some(0)).then(|| text(out))
    }

    pub fn mark_synced(&self, commit: &str) -> IdeResult<()> {
        bare_run(&self.dir, &["update-ref", SYNCED, commit], None).map(drop)
    }

    /// The named files of `commit`'s settings folder that it has.
    pub fn files(&self, commit: &str, names: &[String]) -> IdeResult<BTreeMap<String, String>> {
        let mut files = BTreeMap::new();
        for name in names {
            let out = bare_run_raw(&self.dir, &["cat-file", "blob", &format!("{commit}:{}{name}", self.prefix)], None)?;
            if out.code == Some(0) {
                files.insert(name.clone(), String::from_utf8_lossy(&out.stdout).into_owned());
            }
        }
        Ok(files)
    }

    /// Commits `files` on top of `branch`, replacing those files of the settings folder and keeping the rest
    /// of its tree, and pushes it. Returns the new commit, or an `OutOfSync` error when the
    /// branch moved on since it was fetched.
    pub fn publish(
        &self,
        branch: &SettingsBranch,
        files: &BTreeMap<String, String>,
        message: &str,
    ) -> IdeResult<String> {
        let index = self.dir.join("openidea-sync.index");
        let env = [("GIT_INDEX_FILE", index.as_os_str())];
        let _ = std::fs::remove_file(&index);
        let tree = (|| {
            match &branch.commit {
                Some(parent) => bare_run_env(&self.dir, &["read-tree", parent], None, &env)?,
                None => bare_run_env(&self.dir, &["read-tree", "--empty"], None, &env)?,
            };
            for (name, contents) in files {
                let blob = text(bare_run(&self.dir, &["hash-object", "-w", "--stdin"], Some(contents.as_bytes()))?);
                let entry = format!("100644,{blob},{}{name}", self.prefix);
                bare_run_env(&self.dir, &["update-index", "--add", "--cacheinfo", &entry], None, &env)?;
            }
            Ok::<_, IdeError>(text(bare_run_env(&self.dir, &["write-tree"], None, &env)?))
        })();
        let _ = std::fs::remove_file(&index);
        let tree = tree?;
        let mut args = vec!["commit-tree", tree.as_str(), "-m", message];
        if let Some(parent) = &branch.commit {
            args.extend(["-p", parent.as_str()]);
        }
        let identity: Vec<(&str, &OsStr)> = IDENTITY.iter().map(|(k, v)| (*k, OsStr::new(*v))).collect();
        let commit = text(bare_run_env(&self.dir, &args, None, &identity)?);
        let refspec = format!("{commit}:refs/heads/{}", branch.name);
        let out = network(&self.dir, &["push", "--porcelain", "origin", &refspec], self.prompts)?;
        if out.code != Some(0) {
            let stdout = out.stdout_str();
            if stdout.contains("[rejected]") || stdout.contains("(fetch first)") || stdout.contains("non-fast-forward")
            {
                return Err(IdeError::new(ErrorKind::OutOfSync, "the settings repository changed"));
            }
            return Err(crate::cli::failure(&["push"], &out.stderr, &out.stdout, out.code));
        }
        self.mark_synced(&commit)?;
        Ok(commit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bare(dir: &Path) -> String {
        run(dir.parent().unwrap(), &["init", "--bare", "-q", dir.to_str().unwrap()], None).unwrap();
        dir.to_str().unwrap().to_owned()
    }

    #[test]
    fn publishes_reads_back_and_detects_a_moved_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let url = bare(&tmp.path().join("remote.git"));
        let a = SettingsRepo::open(&tmp.path().join("a"), &url, "", false).unwrap();
        let b = SettingsRepo::open(&tmp.path().join("b"), &url, "", false).unwrap();

        let empty = a.fetch().unwrap();
        assert_eq!(empty, SettingsBranch { name: "main".into(), commit: None });
        assert_eq!(a.synced(), None);
        let files = BTreeMap::from([("editor.json".to_owned(), "{\"fontSize\": 14}\n".to_owned())]);
        let first = a.publish(&empty, &files, "Sync settings").unwrap();
        assert_eq!(a.synced().as_deref(), Some(first.as_str()));

        let seen = b.fetch().unwrap();
        assert_eq!(seen.commit.as_deref(), Some(first.as_str()));
        assert_eq!(b.files(&first, &["editor.json".into(), "keymaps.json".into()]).unwrap(), files);
        let keymaps = BTreeMap::from([("keymaps.json".to_owned(), "{}\n".to_owned())]);
        b.publish(&seen, &keymaps, "Sync settings").unwrap();

        // `a` still believes `first` is the tip.
        let stale = SettingsBranch { name: "main".into(), commit: Some(first) };
        let error = a.publish(&stale, &files, "Sync settings").err().unwrap();
        assert_eq!(error.kind, ErrorKind::OutOfSync);

        // Another URL starts the clone over.
        let other = bare(&tmp.path().join("other.git"));
        let a = SettingsRepo::open(&tmp.path().join("a"), &other, "", false).unwrap();
        assert_eq!(a.synced(), None);
    }

    #[test]
    fn reads_and_writes_the_settings_folder_only() {
        let tmp = tempfile::tempdir().unwrap();
        let url = bare(&tmp.path().join("remote.git"));
        let root = SettingsRepo::open(&tmp.path().join("root"), &url, "", false).unwrap();
        let editor = BTreeMap::from([("editor.json".to_owned(), "{\"fontSize\": 14}\n".to_owned())]);
        let first = root.publish(&root.fetch().unwrap(), &editor, "Sync settings").unwrap();

        let a = SettingsRepo::open(&tmp.path().join("a"), &url, " ide/openidea/ ", false).unwrap();
        let branch = a.fetch().unwrap();
        assert!(a.files(&first, &["editor.json".into()]).unwrap().is_empty(), "the root's files are not the folder's");
        let keymaps = BTreeMap::from([("keymaps.json".to_owned(), "{}\n".to_owned())]);
        let second = a.publish(&branch, &keymaps, "Sync settings").unwrap();
        let tree =
            text(run(&tmp.path().join("a"), &["--git-dir=.", "ls-tree", "-r", "--name-only", &second], None).unwrap());
        assert_eq!(tree, "editor.json\nide/openidea/keymaps.json");
        let b = SettingsRepo::open(&tmp.path().join("b"), &url, "ide/openidea", false).unwrap();
        b.fetch().unwrap();
        assert_eq!(b.files(&second, &["editor.json".into(), "keymaps.json".into()]).unwrap(), keymaps);
        root.fetch().unwrap();
        assert_eq!(root.files(&second, &["editor.json".into(), "keymaps.json".into()]).unwrap(), editor);

        // A decomposed name (as macOS file names can be) keeps its merge base too.
        let cafe = "cafe\u{301}";
        let c = SettingsRepo::open(&tmp.path().join("c"), &url, cafe, false).unwrap();
        let tip = c.fetch().unwrap();
        let synced = c.publish(&tip, &keymaps, "Sync settings").unwrap();
        let c = SettingsRepo::open(&tmp.path().join("c"), &url, cafe, false).unwrap();
        assert_eq!(c.synced().as_deref(), Some(synced.as_str()));
        let names = run(
            &tmp.path().join("c"),
            &["--git-dir=.", "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", &synced],
            None,
        )
        .unwrap();
        assert!(text(names).lines().any(|p| p == format!("{cafe}/keymaps.json")), "the tree keeps the name as typed");

        // A clone made before folders existed keeps its merge base at the root.
        let old = root.synced().unwrap();
        std::fs::remove_file(tmp.path().join("root").join(FOLDER_FILE)).unwrap();
        let root = SettingsRepo::open(&tmp.path().join("root"), &url, "", false).unwrap();
        assert_eq!(root.synced().as_deref(), Some(old.as_str()));

        // Another folder has no merge base yet; the same one keeps it.
        assert_eq!(a.synced().as_deref(), Some(second.as_str()));
        let a = SettingsRepo::open(&tmp.path().join("a"), &url, "ide/openidea", false).unwrap();
        assert_eq!(a.synced().as_deref(), Some(second.as_str()));
        let a = SettingsRepo::open(&tmp.path().join("a"), &url, "other", false).unwrap();
        assert_eq!(a.synced(), None);
    }

    #[test]
    fn refuses_a_folder_outside_the_repository() {
        assert_eq!(settings_folder("").unwrap(), "");
        assert_eq!(settings_folder(" a/b/ ").unwrap(), "a/b");
        assert_eq!(settings_folder("IDE /").unwrap(), "IDE");
        for folder in [
            "/abs",
            "/",
            "///",
            "..",
            "a/../b",
            "a/./b",
            "a//b",
            ".git",
            "a/.GIT",
            "a/.git./b",
            "a/.git /b",
            "C:/x",
            "a\\b",
            "\\\\server\\x",
        ] {
            let error = settings_folder(folder).unwrap_err();
            assert_eq!(error.kind, ErrorKind::InvalidInput, "{folder}");
            assert!(error.message.contains("relative path inside the repository"), "{folder}");
            assert!(error.message.contains(&format!("\"{}\"", folder.trim())), "{}", error.message);
        }
        let tmp = tempfile::tempdir().unwrap();
        assert!(SettingsRepo::open(&tmp.path().join("c"), "https://example.invalid/x.git", "../x", false).is_err());
        assert!(!tmp.path().join("c").exists(), "nothing is created for an invalid folder");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_the_files_it_does_not_own() {
        let tmp = tempfile::tempdir().unwrap();
        let url = bare(&tmp.path().join("remote.git"));
        let work = tmp.path().join("work");
        run(tmp.path(), &["init", "-q", "-b", "main", work.to_str().unwrap()], None).unwrap();
        std::fs::create_dir(work.join("sub")).unwrap();
        std::fs::write(work.join("sub/readme.md"), "notes").unwrap();
        std::fs::write(work.join("run.sh"), "#!/bin/sh\n").unwrap();
        std::os::unix::fs::symlink("run.sh", work.join("link")).unwrap();
        std::fs::write(work.join("back\\slash.json"), "{}").unwrap();
        std::fs::write(work.join("editor.json"), "{}").unwrap();
        run(&work, &["add", "-A"], None).unwrap();
        run(&work, &["update-index", "--chmod=+x", "run.sh"], None).unwrap();
        let env: Vec<(&str, &OsStr)> = IDENTITY.iter().map(|(k, v)| (*k, OsStr::new(*v))).collect();
        run_env(&work, &["commit", "-qm", "theirs"], None, &env).unwrap();
        let fixture_transport = |operation| {
            let _scope = crate::ExecutionScope::enter(true);
            run(&work, &[operation, "-q", &url, "main"], None).unwrap();
        };
        fixture_transport("push");
        let tree = |rev: &str| text(run(&work, &["ls-tree", "-r", &format!("{rev}^{{tree}}")], None).unwrap());
        fixture_transport("fetch");
        let before = tree("FETCH_HEAD");

        let repo = SettingsRepo::open(&tmp.path().join("clone"), &url, "", false).unwrap();
        let branch = repo.fetch().unwrap();
        let files = BTreeMap::from([("editor.json".to_owned(), "{\"fontSize\": 14}\n".to_owned())]);
        repo.publish(&branch, &files, "Sync settings").unwrap();
        fixture_transport("fetch");
        let after = tree("FETCH_HEAD");
        let without_editor =
            |t: &str| t.lines().filter(|l| !l.ends_with("\teditor.json")).collect::<Vec<_>>().join("\n");
        assert_eq!(without_editor(&after), without_editor(&before));
        assert!(after.contains("100755 blob") && after.contains("120000 blob") && after.contains("sub/readme.md"));
        assert_ne!(after, before);
    }
}
