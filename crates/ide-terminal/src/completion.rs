//! Suggestions for the word being typed at a shell prompt: executables on the shell's `PATH` and
//! entries of the folder the word continues in, or fish's own completions.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::SystemTime;

use ide_core::network_path::is_network_path;
use parking_lot::Mutex;

use crate::{TerminalId, fish};

const MAX_SUGGESTIONS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum TerminalSuggestionKind {
    Command,
    Directory,
    File,
    /// A subcommand, an option or another value fish knows of.
    Argument,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSuggestion {
    pub name: String,
    pub kind: TerminalSuggestionKind,
    pub description: Option<String>,
}

/// The word before the cursor, without its quotes.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCompletionRequest {
    /// The shell's working directory.
    pub cwd: String,
    /// The shell's `PATH`, when it reported one.
    pub path: Option<String>,
    pub word: String,
    /// The word names the program to run.
    pub command: bool,
    /// Only folders fit (`cd`).
    pub directories_only: bool,
    /// In fish: what to ask it.
    pub fish: Option<FishLine>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct FishLine {
    pub terminal: TerminalId,
    /// Everything typed before the cursor.
    pub line: String,
}

/// What fish, when the terminal runs `fish_program`, offers for the word; else what [`names`] finds.
pub fn complete(request: &TerminalCompletionRequest, fish_program: Option<&str>) -> Vec<TerminalSuggestion> {
    let offered = match (&request.fish, fish_program) {
        (Some(fish), Some(program)) => from_fish(request, fish, program),
        _ => Vec::new(),
    };
    // Options are only known to fish.
    if !offered.is_empty() || request.word.starts_with('-') { offered } else { names(request) }
}

fn from_fish(request: &TerminalCompletionRequest, fish: &FishLine, program: &str) -> Vec<TerminalSuggestion> {
    let word = request.word.as_str();
    let typed_folder = &word[..word.rfind('/').map_or(0, |slash| slash + 1)];
    let folder = folder(&request.cwd, typed_folder);
    fish::completions(program, fish.terminal, &fish.line, Path::new(&request.cwd), request.path.as_deref())
        .into_iter()
        .filter_map(|(offer, description)| {
            let name = offer.strip_prefix(typed_folder).filter(|name| !name.is_empty())?;
            let (name, kind) = if word.starts_with('-') {
                (name, TerminalSuggestionKind::Argument)
            } else if let Some(name) = name.strip_suffix('/') {
                (name, TerminalSuggestionKind::Directory)
            } else if request.command && typed_folder.is_empty() {
                (name, TerminalSuggestionKind::Command)
            } else if folder.as_ref().is_some_and(|folder| folder.join(name).exists()) {
                (name, TerminalSuggestionKind::File)
            } else {
                (name, TerminalSuggestionKind::Argument)
            };
            Some(TerminalSuggestion { name: name.to_owned(), kind, description })
        })
        .take(MAX_SUGGESTIONS)
        .collect()
}

/// The folder that `typed`, empty or ending in `/`, names in `cwd`.
fn folder(cwd: &str, typed: &str) -> Option<PathBuf> {
    match typed.strip_prefix("~/") {
        Some(rest) => std::env::home_dir().map(|home| home.join(rest)),
        None => Some(Path::new(cwd).join(typed)),
    }
}

/// What continues the last part of `request.word`, matched without regard to case: names that match
/// the case first. A command without a `/` is looked up on `PATH`, anything else in its folder.
fn names(request: &TerminalCompletionRequest) -> Vec<TerminalSuggestion> {
    let word = request.word.as_str();
    if request.command && !word.contains('/') {
        return on_path(word, request.path.as_deref());
    }
    // Git Bash's `/usr` and `/c/dir` aren't paths of Windows.
    if cfg!(windows) && word.starts_with('/') {
        return Vec::new();
    }
    let (dir, prefix) = word.rfind('/').map_or(("", word), |slash| word.split_at(slash + 1));
    let cwd = Path::new(&request.cwd);
    let Some(dir) = folder(&request.cwd, dir) else { return Vec::new() };
    // Listing a share signs in to its server: typing one must not.
    if !dir.is_absolute() || (is_network_path(&dir) && !is_network_path(cwd)) {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let names = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| prefix.starts_with('.') || !name.starts_with('.'));
    first_matches(names, prefix, |name| {
        let path = dir.join(name);
        // Follows links: a link to a folder completes like the folder.
        if path.is_dir() {
            Some(TerminalSuggestionKind::Directory)
        } else {
            (!request.directories_only && (!request.command || is_executable(&path)))
                .then_some(TerminalSuggestionKind::File)
        }
    })
}

/// The first names that continue `prefix`; `kind` looks at the disk, so only as many as are shown.
fn first_matches(
    names: impl Iterator<Item = String>,
    prefix: &str,
    kind: impl Fn(&str) -> Option<TerminalSuggestionKind>,
) -> Vec<TerminalSuggestion> {
    let lower = prefix.to_lowercase();
    let mut names: Vec<_> = names
        .filter(|name| name.to_lowercase().starts_with(&lower))
        .map(|name| (!name.starts_with(prefix), name.to_lowercase(), name))
        .collect();
    names.sort_unstable();
    names.dedup();
    names
        .into_iter()
        .filter_map(|(_, _, name)| kind(&name).map(|kind| TerminalSuggestion { name, kind, description: None }))
        .take(MAX_SUGGESTIONS)
        .collect()
}

fn on_path(prefix: &str, path: Option<&str>) -> Vec<TerminalSuggestion> {
    let Some(path) = path.map(OsString::from).or_else(|| std::env::var_os("PATH")) else { return Vec::new() };
    let mut found: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    let lower = prefix.to_lowercase();
    // A relative entry would depend on this process's own directory.
    for dir in std::env::split_paths(&path).filter(|dir| dir.is_absolute()) {
        for file in names_in(&dir).iter() {
            if let Some(name) = command_name(file)
                && name.to_lowercase().starts_with(&lower)
            {
                found.entry(name.to_owned()).or_default().push(dir.join(file));
            }
        }
    }
    first_matches(found.keys().cloned(), prefix, |name| {
        found[name].iter().any(|file| is_executable(file)).then_some(TerminalSuggestionKind::Command)
    })
}

type FolderNames = HashMap<PathBuf, (SystemTime, Arc<[String]>)>;

/// File names in a folder of `PATH`, kept until the folder changes: Windows' own folders are on
/// the `PATH` of WSL, where listing them takes a good part of a second.
fn names_in(dir: &Path) -> Arc<[String]> {
    static CACHE: LazyLock<Mutex<FolderNames>> = LazyLock::new(Default::default);
    let Ok(modified) = std::fs::metadata(dir).and_then(|meta| meta.modified()) else { return Arc::default() };
    if let Some((at, names)) = CACHE.lock().get(dir)
        && *at == modified
    {
        return names.clone();
    }
    let names: Arc<[String]> = std::fs::read_dir(dir)
        .map(|entries| entries.flatten().filter_map(|entry| entry.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    CACHE.lock().insert(dir.to_path_buf(), (modified, names.clone()));
    names
}

/// What a shell calls the program in `file`: Windows shells leave out `.exe`.
#[cfg(windows)]
fn command_name(file: &str) -> Option<&str> {
    let (stem, extension) = file.rsplit_once('.')?;
    match extension.to_ascii_lowercase().as_str() {
        "exe" => Some(stem),
        "cmd" | "bat" | "com" => Some(file),
        _ => None,
    }
}

#[cfg(not(windows))]
fn command_name(file: &str) -> Option<&str> {
    Some(file)
}

#[cfg(windows)]
fn is_executable(file: &Path) -> bool {
    file.is_file()
}

#[cfg(not(windows))]
fn is_executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(cwd: &Path, word: &str) -> TerminalCompletionRequest {
        TerminalCompletionRequest {
            cwd: cwd.to_string_lossy().into_owned(),
            path: Some(String::new()),
            word: word.into(),
            command: false,
            directories_only: false,
            fish: None,
        }
    }

    fn complete(request: &TerminalCompletionRequest) -> Vec<TerminalSuggestion> {
        super::complete(request, None)
    }

    fn names(found: Vec<TerminalSuggestion>) -> Vec<String> {
        found
            .into_iter()
            .map(|s| if s.kind == TerminalSuggestionKind::Directory { format!("{}/", s.name) } else { s.name })
            .collect()
    }

    fn project() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src/My Docs")).unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        for file in ["setup.py", "SECURITY.md", ".gitignore", "src/main.rs"] {
            std::fs::write(dir.path().join(file), "").unwrap();
        }
        dir
    }

    #[test]
    fn paths_continue_the_last_part_of_the_word() {
        let dir = project();
        let complete = |word: &str| names(complete(&request(dir.path(), word)));
        assert_eq!(complete("s"), ["setup.py", "src/", "SECURITY.md"]);
        assert_eq!(complete("./src/m"), ["main.rs", "My Docs/"]);
        assert_eq!(complete("src/../src/ma"), ["main.rs"]);
        assert_eq!(complete(&format!("{}/set", dir.path().to_string_lossy().replace('\\', "/"))), ["setup.py"]);
        assert!(complete("missing/a").is_empty());
    }

    #[test]
    fn hidden_names_are_listed_when_the_word_asks_for_them() {
        let dir = project();
        assert_eq!(names(complete(&request(dir.path(), ""))), ["SECURITY.md", "setup.py", "src/"]);
        assert_eq!(names(complete(&request(dir.path(), ".g"))), [".git/", ".gitignore"]);
    }

    #[test]
    fn only_folders_follow_cd() {
        let dir = project();
        let request = TerminalCompletionRequest { directories_only: true, ..request(dir.path(), "s") };
        assert_eq!(names(complete(&request)), ["src/"]);
    }

    #[test]
    fn a_share_is_not_contacted_from_a_local_folder() {
        let dir = project();
        assert!(complete(&request(dir.path(), "//server/share/a")).is_empty());
    }

    #[test]
    fn commands_come_from_the_shells_path() {
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let program = |dir: &Path, name: &str| {
            let file = dir.join(if cfg!(windows) { format!("{name}.exe") } else { name.into() });
            std::fs::write(&file, "").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        };
        program(first.path(), "tool-a");
        program(second.path(), "tool-a");
        program(second.path(), "tool-b");
        // Neither executable nor, on Windows, a program's name.
        std::fs::write(first.path().join("tool-notes.txt"), "").unwrap();
        let path = std::env::join_paths([first.path(), second.path()]).unwrap().into_string().unwrap();
        let request = |word: &str| TerminalCompletionRequest {
            path: Some(path.clone()),
            command: true,
            ..request(first.path(), word)
        };
        assert_eq!(names(complete(&request("tool"))), ["tool-a", "tool-b"]);
        program(first.path(), "tool-c");
        // Some file systems keep a folder's time to the second or two.
        let later = SystemTime::now() + std::time::Duration::from_secs(60);
        if let Ok(folder) = std::fs::File::open(first.path()) {
            folder.set_modified(later).ok();
        }
        assert_eq!(names(complete(&request("tool"))), ["tool-a", "tool-b", "tool-c"]);
        // With a `/` the word is a path: programs and folders only.
        std::fs::create_dir(first.path().join("tools")).unwrap();
        let local = names(complete(&request("./tool")));
        assert!(local.contains(&"tools/".to_owned()) && (cfg!(windows) || !local.contains(&"tool-notes.txt".into())));
    }

    /// A `fish` that answers with `script`'s output.
    #[cfg(unix)]
    fn fake_fish(dir: &Path, script: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join("fish");
        std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&file, PermissionsExt::from_mode(0o755)).unwrap();
        file.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    fn ask_fish(dir: &Path, program: &str, word: &str) -> Vec<TerminalSuggestion> {
        let fish = Some(FishLine { terminal: TerminalId(1), line: format!("git {word}") });
        super::complete(&TerminalCompletionRequest { fish, ..request(dir, word) }, Some(program))
    }

    #[cfg(unix)]
    #[test]
    fn fish_answers_for_the_typed_line() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "").unwrap();
        let fish = fake_fish(
            dir.path(),
            "read -r line; case $line in *--*) printf '%s\\n' --all ;; *) printf 'src/main.rs\\nsrc/my docs/\\nsrc/topic\\tLocal Branch\\nelsewhere\\n' ;; esac",
        );
        let found = ask_fish(dir.path(), &fish, "src/m");
        let kinds: Vec<_> = found.iter().map(|s| (s.name.as_str(), s.kind, s.description.as_deref())).collect();
        use TerminalSuggestionKind::*;
        assert_eq!(
            kinds,
            [("main.rs", File, None), ("my docs", Directory, None), ("topic", Argument, Some("Local Branch"))]
        );
        assert_eq!(ask_fish(dir.path(), &fish, "--a")[0].kind, Argument);
    }

    #[cfg(unix)]
    #[test]
    fn a_fish_that_hangs_leaves_the_paths() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("setup.py"), "").unwrap();
        let fish = fake_fish(dir.path(), "sleep 30");
        let started = std::time::Instant::now();
        assert_eq!(names(ask_fish(dir.path(), &fish, "se")), ["setup.py"]);
        assert!(started.elapsed() < std::time::Duration::from_secs(10));
    }
}
