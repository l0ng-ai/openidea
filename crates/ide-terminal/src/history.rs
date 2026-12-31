//! Commands of the shell's history file that continue the typed line. Only reads the file.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

use ide_core::network_path::is_network_path;

const MAX_COMMANDS: usize = 10;
/// The newest commands are at the file's end.
const MAX_BYTES: u64 = 2 * 1024 * 1024;

/// The newest commands starting with `line`, newest first. `source` is what the shell integration
/// reports at a prompt: `<shell>;<history file>`. Commands of more than one line are left out, as
/// their line breaks would run them.
pub fn history(source: &str, line: &str) -> Vec<String> {
    let Some((shell, file)) = source.split_once(';') else { return Vec::new() };
    let Some(bytes) = file_end(file) else { return Vec::new() };
    let mut seen = HashSet::new();
    commands(shell, bytes)
        .into_iter()
        .rev()
        .filter(|command| command.starts_with(line) && command.trim_end() != line.trim_end())
        .filter(|command| !command.contains(char::is_control) && seen.insert(command.clone()))
        .take(MAX_COMMANDS)
        .collect()
}

fn file_end(file: &str) -> Option<Vec<u8>> {
    let path = local_path(file)?;
    // Opening a pipe would wait for its writer, a share would sign in to its server.
    if !path.is_absolute() || is_network_path(&path) || !path.is_file() {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let skipped = file.metadata().ok()?.len().saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(skipped)).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES).read_to_end(&mut bytes).ok()?;
    if skipped > 0 {
        let first_whole_line = bytes.iter().position(|b| *b == b'\n')? + 1;
        bytes.drain(..first_whole_line);
    }
    Some(bytes)
}

/// Git Bash names its file `/c/Users/…`.
#[cfg(windows)]
fn local_path(file: &str) -> Option<PathBuf> {
    let (drive, rest) = file.strip_prefix('/')?.split_once('/')?;
    (drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic()).then(|| PathBuf::from(format!("{drive}:/{rest}")))
}

#[cfg(not(windows))]
fn local_path(file: &str) -> Option<PathBuf> {
    Some(PathBuf::from(file))
}

/// Oldest first.
fn commands(shell: &str, bytes: Vec<u8>) -> Vec<String> {
    let bytes = if shell == "zsh" { unmetafied(&bytes) } else { bytes };
    let text = String::from_utf8_lossy(&bytes);
    let lines = text.lines();
    match shell {
        // `- cmd: <text>`, with `\\` for a backslash and `\n` for a line break.
        "fish" => lines
            .filter_map(|line| line.strip_prefix("- cmd: "))
            .map(|command| command.replace("\\\\", "\0").replace("\\n", "\n").replace('\0', "\\"))
            .collect(),
        "zsh" | "powershell" => {
            let mark = if shell == "zsh" { '\\' } else { '`' };
            let mut continued = false;
            lines
                .filter(|line| {
                    let part = continued;
                    continued = line.ends_with(mark);
                    !part && !continued
                })
                .map(|line| if shell == "zsh" { without_zsh_time(line) } else { line }.to_owned())
                .collect()
        }
        // `#<time>` lines go with HISTTIMEFORMAT.
        "bash" => lines
            .filter(|line| !line.strip_prefix('#').is_some_and(|rest| rest.bytes().all(|b| b.is_ascii_digit())))
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

/// EXTENDED_HISTORY writes `: <start>:<seconds>;<command>`.
fn without_zsh_time(line: &str) -> &str {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    line.strip_prefix(": ")
        .and_then(|rest| rest.split_once(';'))
        .filter(|(times, _)| times.split_once(':').is_some_and(|(start, took)| digits(start) && digits(took)))
        .map_or(line, |(_, command)| command)
}

/// zsh writes some bytes, among them parts of accented letters, as 0x83 and the byte xor 0x20.
fn unmetafied(bytes: &[u8]) -> Vec<u8> {
    let mut plain = Vec::with_capacity(bytes.len());
    let mut bytes = bytes.iter();
    while let Some(&b) = bytes.next() {
        match b {
            0x83 => plain.extend(bytes.next().map(|b| b ^ 0x20)),
            _ => plain.push(b),
        }
    }
    plain
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(shell: &str, text: &[u8], line: &str) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("history");
        std::fs::write(&file, text).unwrap();
        let file = file.to_string_lossy().replace('\\', "/");
        // As Git Bash writes it.
        let file = if cfg!(windows) { format!("/{}", file.replacen(':', "", 1)) } else { file };
        history(&format!("{shell};{file}"), line)
    }

    #[test]
    fn newest_first_once_each_and_never_the_line_itself() {
        let text = b"git status\n#1700000000\ngit push\nls\ngit status\ngit \n";
        assert_eq!(found("bash", text, "git "), ["git status", "git push"]);
        assert_eq!(found("bash", text, "GIT"), [""; 0]);
        assert_eq!(found("bash", b"a\n#1\n#note\n", ""), ["#note", "a"]);
    }

    #[test]
    fn reads_the_format_of_each_shell() {
        let zsh = b": 1700000000:0;echo one\necho two\n: 1700000001:3;echo a\\\nb\necho citt\xc3\x83\x80\n";
        assert_eq!(found("zsh", zsh, "echo"), ["echo citt\u{e0}", "echo two", "echo one"]);
        let fish = b"- cmd: echo a\\\\nb\n  when: 1\n- cmd: echo a\\nb\n  when: 2\n  paths:\n    - echo\n";
        assert_eq!(found("fish", fish, "echo"), ["echo a\\nb"]);
        let powershell = b"echo C:\\\r\necho one `\r\necho two\r\necho three\r\n";
        assert_eq!(found("powershell", powershell, "echo"), ["echo three", "echo C:\\"]);
    }

    #[test]
    fn no_file_no_commands() {
        assert_eq!(history("bash;", ""), [""; 0]);
        assert_eq!(history("bash;relative", ""), [""; 0]);
        assert_eq!(history("//server/share/history", ""), [""; 0]);
        assert_eq!(found("pwsh", b"ls\n", ""), [""; 0]);
    }

    #[test]
    fn a_long_file_is_read_from_its_end() {
        let mut text = b"first\n".repeat(400_000);
        text.extend(b"last\n");
        assert_eq!(found("bash", &text, ""), ["last", "first"]);
    }
}
