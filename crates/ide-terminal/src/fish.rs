//! fish's own completions (`complete -C`), asked of a fish without the user's configuration: that
//! one answers in a few hundredths of a second, and nothing of `config.fish` runs at every word.
//! fish parses the typed line but runs no part of it; its completion scripts may run programs.

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use ide_core::CancellationToken;
use ide_core::cli_process::{CliTool, Decoding, Input};
use parking_lot::Mutex;

use crate::TerminalId;

const FISH: CliTool = CliTool::new("fish", Decoding::Utf8Lossy);
const TIME_LIMIT: Duration = Duration::from_secs(1);

const FOLDERS: &str = "string join : -- $fish_complete_path; string join : -- $fish_function_path";
/// The line comes on stdin: other users can read a program's arguments.
const COMPLETE: &str = "test -n \"$argv[1]\"; and set fish_complete_path (string split : -- $argv[1]); \
                        test -n \"$argv[2]\"; and set fish_function_path (string split : -- $argv[2]); \
                        read -l line; complete -C $line";

/// What fish offers for the last word of `line`: each a whole word, unquoted, and its description.
/// Empty when it has nothing, takes too long or `id` asks again.
pub(crate) fn completions(
    program: &str,
    id: TerminalId,
    line: &str,
    cwd: &Path,
    path: Option<&str>,
) -> Vec<(String, Option<String>)> {
    static ASKING: LazyLock<Mutex<HashMap<TerminalId, CancellationToken>>> = LazyLock::new(Default::default);
    let cancel = CancellationToken::new();
    if let Some(previous) = ASKING.lock().insert(id, cancel.clone()) {
        previous.cancel();
    }
    let folders = folders(program);
    let mut command = Command::new(program);
    command.args(["--no-config", "-c", COMPLETE, "--", &folders.0, &folders.1]).current_dir(cwd);
    if let Some(path) = path {
        command.env("PATH", path);
    }
    match FISH.run_with_input(command, Some(Input::Inline(&format!("{line}\n"))), TIME_LIMIT, Some(&cancel)) {
        Ok(output) => output
            .stdout
            .lines()
            .map(|line| match line.split_once('\t') {
                Some((word, description)) => (word.to_owned(), Some(description.to_owned())),
                None => (line.to_owned(), None),
            })
            .collect(),
        Err(error) => {
            tracing::debug!(%error, "no completions from fish");
            Vec::new()
        }
    }
}

/// Where the configured fish finds completions and the functions they use: plugins and packages add
/// folders. Asked once per program, as it runs the user's configuration.
fn folders(program: &str) -> Arc<(String, String)> {
    type Folders = HashMap<String, Arc<(String, String)>>;
    static KNOWN: LazyLock<Mutex<Folders>> = LazyLock::new(Default::default);
    let mut known = KNOWN.lock();
    if let Some(folders) = known.get(program) {
        return folders.clone();
    }
    let mut command = Command::new(program);
    command.args(["-c", FOLDERS]);
    let folders = match FISH.run(command, 2 * TIME_LIMIT, None) {
        Ok(output) => {
            // The configuration may print too: the answer is what comes last.
            let mut lines = output.stdout.lines().rev();
            let functions = lines.next().unwrap_or_default().to_owned();
            (lines.next().unwrap_or_default().to_owned(), functions)
        }
        Err(error) => {
            tracing::warn!(%error, "fish did not say where its completions are");
            Default::default()
        }
    };
    let folders = Arc::new(folders);
    known.insert(program.to_owned(), folders.clone());
    folders
}
