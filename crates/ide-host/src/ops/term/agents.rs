//! Agent CLIs running in the terminals, recognised by the processes in each one's foreground.

use ide_core::{IdeResult, TerminalId};
use ide_terminal::TerminalManager;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAgent {
    pub id: TerminalId,
    /// The CLI's command name (`claude`).
    pub agent: String,
    /// The directory it works in, else the one its shell reported.
    pub cwd: String,
}

/// Command name and npm package of the agent CLIs whose prompt takes `@` file references.
const AGENTS: &[(&str, &str)] = &[
    ("claude", "@anthropic-ai/claude-code"),
    ("codex", "@openai/codex"),
    ("gemini", "@google/gemini-cli"),
    ("qwen", "@qwen-code/qwen-code"),
    ("opencode", "opencode-ai"),
    ("copilot", "@github/copilot"),
    ("cursor-agent", ""),
];

/// Interpreters an npm-installed CLI runs under: the script names the program.
const INTERPRETERS: &[&str] = &["node", "nodejs", "bun", "deno"];

/// Programs an agent hands its terminal to (Claude Code's Ctrl+G opens `$EDITOR`): input goes there.
const FULL_SCREEN: &[&str] = &[
    "vi",
    "vim",
    "nvim",
    "view",
    "nano",
    "pico",
    "emacs",
    "emacsclient",
    "micro",
    "hx",
    "helix",
    "less",
    "more",
    "most",
];

/// A file name without its directory and script or program extension, in lower case.
fn program(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path).to_ascii_lowercase();
    let stem = [".exe", ".js", ".mjs", ".cjs"].iter().find_map(|ext| name.strip_suffix(ext));
    stem.unwrap_or(&name).to_owned()
}

/// The agent a process is, by its program or, under an interpreter, its script.
fn agent_of(argv: &[String]) -> Option<&'static str> {
    let (first, rest) = argv.split_first()?;
    // Node sets some titles with the arguments in one string ("claude --resume").
    let first = if rest.is_empty() { first.split(' ').next()? } else { first };
    let named = |path: &str| AGENTS.iter().map(|(name, _)| *name).find(|name| program(path) == *name);
    if !INTERPRETERS.contains(&program(first).as_str()) {
        return named(first);
    }
    let script = rest.iter().find(|arg| !arg.starts_with('-'))?;
    let path = script.replace('\\', "/");
    let packaged = |(name, package): &(&'static str, &str)| {
        (!package.is_empty() && path.contains(&format!("/node_modules/{package}/"))).then_some(*name)
    };
    named(script).or_else(|| AGENTS.iter().find_map(packaged))
}

/// The words of a command line, double quotes (Windows) kept together.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn words(line: &str) -> Vec<String> {
    let mut quoted = false;
    line.split(|c: char| {
        quoted ^= c == '"';
        c.is_whitespace() && !quoted
    })
    .filter(|w| !w.is_empty())
    .map(|w| w.replace('"', ""))
    .collect()
}

/// Every process's arguments, by pid.
type Processes = HashMap<u32, Vec<String>>;

/// The running processes. Linux reads `/proc`: slim containers have no `ps`.
#[cfg(target_os = "linux")]
pub(super) fn processes() -> IdeResult<Processes> {
    let dir = std::fs::read_dir("/proc")?;
    Ok(dir
        .flatten()
        .filter_map(|e| {
            let pid = e.file_name().to_str()?.parse().ok()?;
            let line = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
            let argv = line.split(|&b| b == 0).filter(|a| !a.is_empty());
            Some((pid, argv.map(|a| String::from_utf8_lossy(a).into_owned()).collect()))
        })
        .collect())
}

#[cfg(not(target_os = "linux"))]
pub(super) fn processes() -> IdeResult<Processes> {
    Ok(ide_dap::attach::list_processes()?.into_iter().map(|p| (p.pid, words(&p.args))).collect())
}

pub(super) fn running(terminals: &TerminalManager, key: &str, processes: &Processes) -> Vec<TerminalAgent> {
    let pids: Vec<u32> = processes.keys().copied().collect();
    let mut out = Vec::new();
    for mut job in terminals.foreground_jobs(key, &pids) {
        job.pids.sort_unstable();
        let argv = |pid: &u32| processes.get(pid).map(Vec::as_slice).unwrap_or_default();
        if job.pids.iter().any(|p| argv(p).first().is_some_and(|a| FULL_SCREEN.contains(&program(a).as_str()))) {
            continue;
        }
        let Some((pid, agent)) = job.pids.iter().find_map(|p| Some((*p, agent_of(argv(p))?))) else { continue };
        // The shell's spelling of the same directory keeps a symlinked project's own paths.
        let cwd = ide_terminal::process_cwd(pid)
            .filter(|cwd| ide_core::canonicalize(&job.cwd).ok().as_ref() != Some(cwd))
            .map_or(job.cwd, |cwd| cwd.to_string_lossy().into_owned());
        out.push(TerminalAgent { id: job.id, agent: agent.to_owned(), cwd });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn running(terminals: &TerminalManager, key: &str) -> Vec<TerminalAgent> {
        super::running(terminals, key, &processes().unwrap())
    }

    fn agent(line: &str) -> Option<&'static str> {
        agent_of(&words(line))
    }

    #[test]
    fn agents_are_recognised_by_program_or_script() {
        assert_eq!(agent("claude --resume"), Some("claude"));
        assert_eq!(agent("/opt/homebrew/bin/codex"), Some("codex"));
        assert_eq!(agent("node --no-warnings=DEP0040 /usr/local/bin/gemini -m pro"), Some("gemini"));
        assert_eq!(agent("bun /x/node_modules/opencode-ai/bin/opencode"), Some("opencode"));
        assert_eq!(agent(r"C:\Users\a\claude.exe"), Some("claude"));
        assert_eq!(
            agent(r#""C:\Program Files\nodejs\node.exe" "C:\Users\a b\node_modules\@openai\codex\bin\codex.js""#),
            Some("codex")
        );
        assert_eq!(agent("node /x/node_modules/@github/copilot/index.js"), Some("copilot"));
        assert_eq!(agent_of(&["claude --continue".into()]), Some("claude"));
    }

    #[test]
    fn other_programs_naming_an_agent_are_not_one() {
        for line in ["", "zsh", "-zsh", "vim claude", "cat codex", "node server.js claude", "node", "claude-helper"] {
            assert_eq!(agent(line), None, "{line}");
        }
    }

    /// Runs `script` as a program called `name` in a shell and lists the agents once `ready` is printed.
    #[cfg(unix)]
    fn running_after(name: &str, script: &str) -> (Vec<TerminalAgent>, std::path::PathBuf, tempfile::TempDir) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        // The program's own name: a script's process is its interpreter.
        let link = dir.path().join(name);
        std::os::unix::fs::symlink("/bin/sh", &link).unwrap();
        let file = dir.path().join("script");
        std::fs::write(&file, script).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        let work = dir.path().join("work dir");
        std::fs::create_dir(&work).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let terminals = TerminalManager::new();
        let info = terminals
            .spawn(
                ide_terminal::TerminalOptions {
                    cwd: work.to_string_lossy().into_owned().into(),
                    shell: Some("/bin/sh".into()),
                    args: vec!["-i".into()],
                    env: [("ENV".to_owned(), "/dev/null".to_owned())].into(),
                    cols: 80,
                    rows: 24,
                    shell_integration: false,
                    use_project_sdks: false,
                },
                ("test".into(), "test".into()),
                std::sync::Arc::new(ide_core::event::NullSink),
                Box::new(move |s| drop(tx.send(s))),
                None,
            )
            .unwrap();
        assert_eq!(running(&terminals, "test"), [], "a plain shell");
        terminals.write(info.id, &format!("{} {}\n", link.display(), file.display())).unwrap();
        let mut out = String::new();
        while !out.contains("rea-dy") {
            out += &rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the program starts");
        }
        let found = running(&terminals, "test");
        assert_eq!(running(&terminals, "other project"), []);
        terminals.kill(info.id).unwrap();
        (found, work, dir)
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_in_the_foreground_is_listed_with_its_directory() {
        let (found, work, _dir) = running_after("claude", "stty -icanon\necho rea-dy\nsleep 30\n:\n");
        assert_eq!(found.len(), 1);
        assert_eq!((found[0].agent.as_str(), found[0].cwd.as_str()), ("claude", work.to_str().unwrap()));
    }

    #[cfg(unix)]
    #[test]
    fn a_printing_agent_an_editor_and_an_agents_editor_are_not_listed() {
        // `claude -p` leaves the terminal in line mode: what is typed would reach the shell.
        assert_eq!(running_after("claude", "stty icanon\necho rea-dy\nsleep 30\n:\n").0, []);
        assert_eq!(running_after("vim", "stty -icanon\necho rea-dy\nsleep 30\n:\n").0, []);
        let editor = "stty -icanon\nln -s /bin/sh \"$(dirname \"$0\")/vim\"\n\"$(dirname \"$0\")/vim\" -c 'echo rea-dy; sleep 30; :'\n:\n";
        assert_eq!(running_after("claude", editor).0, []);
    }
}
