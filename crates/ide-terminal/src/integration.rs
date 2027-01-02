//! Shell integration (Settings › Tools › Terminal › Shell integration): the
//! shell reports its working directory (OSC 7) at every prompt, so links and
//! new splits resolve against the directory the user `cd`-ed into, and marks
//! where a command starts and ends (OSC 133 C / D), so the tab shows the
//! running program's title only while one runs. The end mark carries the
//! command's exit status (`OSC 133;D;<status>`), so a finished long-running
//! command can be reported as finished or failed. The prompt's end (OSC 133 B)
//! tells the terminal where the typed command starts, for running recognised
//! commands with the IDE.
//!
//! zsh starts with `ZDOTDIR` pointing at generated startup files that source
//! the user's own ones first; bash gets an `--init-file` that replays the
//! login sequence; fish gets an `--init-command`. The generated `.zshrc` hands
//! `ZDOTDIR` (and, if a startup file resolved it against the generated
//! directory, `HISTFILE`) back to the user for login shells too, so history
//! lands in `~/.zsh_history` despite the `zsh -l` start.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const ZSHENV: &str = r#"# OpenIDEA shell integration (generated)
_openidea_dir=$ZDOTDIR
ZDOTDIR=${OPENIDEA_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zshenv ]] && . $ZDOTDIR/.zshenv
OPENIDEA_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$_openidea_dir
"#;

const ZPROFILE: &str = r#"# OpenIDEA shell integration (generated)
ZDOTDIR=$OPENIDEA_USER_ZDOTDIR
[[ -f $ZDOTDIR/.zprofile ]] && . $ZDOTDIR/.zprofile
OPENIDEA_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$_openidea_dir
"#;

const ZSHRC: &str = r#"# OpenIDEA shell integration (generated)
ZDOTDIR=$OPENIDEA_USER_ZDOTDIR
[[ -f $ZDOTDIR/.zshrc ]] && . $ZDOTDIR/.zshrc
OPENIDEA_USER_ZDOTDIR=$ZDOTDIR
ZDOTDIR=$_openidea_dir
# $PWD as a URL path in _openidea_url: every byte outside [/._~A-Za-z0-9-] percent-encoded, so
# `#`, `?` and `%` in a folder's name stay part of the path.
_openidea_url_path() {
  emulate -L zsh
  local LC_ALL=C i c
  _openidea_url=
  for (( i = 1; i <= ${#PWD}; ++i )); do
    c=$PWD[i]
    if [[ $c == [/._~A-Za-z0-9-] ]]; then _openidea_url+=$c
    else printf -v c '%%%02X' "'$c"; _openidea_url+=$c; fi
  done
}
_openidea_osc7() { local _openidea_status=$?; _openidea_url_path; printf '\e]133;D;%s\a\e]7;file://%s%s\a\e]133;OpenIDEA;Env;VIRTUAL_ENV=%s\a\e]133;OpenIDEA;Env;CONDA_PREFIX=%s\a\e]133;OpenIDEA;Env;PATH=%s\a\e]133;OpenIDEA;History;zsh;%s\a' "$_openidea_status" "${HOST}" "${_openidea_url}" "${VIRTUAL_ENV-}" "${CONDA_PREFIX-}" "${PATH}" "${HISTFILE-}" }
_openidea_preexec() { printf '\e]133;C\a' }
# First, so the command counts as finished before other hooks set the prompt's title.
precmd_functions=(_openidea_osc7 ${precmd_functions:#_openidea_osc7})
preexec_functions+=(_openidea_preexec)
# The line editor starts once the prompt is drawn: the typed command begins here.
_openidea_prompt_end() { printf '\e]133;B\a' }
zle -N _openidea_prompt_end
autoload -Uz add-zle-hook-widget 2>/dev/null && add-zle-hook-widget line-init _openidea_prompt_end
# Run Highlighted Command empties the line with this key, in emacs and vi modes alike.
_openidea_clear_line() { BUFFER= }
zle -N _openidea_clear_line
for _openidea_map in emacs viins vicmd; do bindkey -M $_openidea_map '\e[9999~' _openidea_clear_line; done
unset _openidea_map
# Startup files that ran before this one (e.g. /etc/zshrc's
# HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history) resolved HISTFILE against this
# generated directory, since OpenIDEA starts zsh as a login shell (-l) and the
# restore below used to be gated on non-login. Hand both back to the user: a
# HISTFILE they configured themselves is never under $_openidea_dir and is kept.
if [[ $HISTFILE == "$_openidea_dir"/* ]]; then
  HISTFILE=${OPENIDEA_USER_ZDOTDIR:-$HOME}/.zsh_history
fi
ZDOTDIR=${OPENIDEA_USER_ZDOTDIR:-$HOME}
unset OPENIDEA_USER_ZDOTDIR _openidea_dir
"#;

const ZLOGIN: &str = r#"# OpenIDEA shell integration (generated)
ZDOTDIR=${OPENIDEA_USER_ZDOTDIR:-$HOME}
[[ -f $ZDOTDIR/.zlogin ]] && . $ZDOTDIR/.zlogin
unset OPENIDEA_USER_ZDOTDIR _openidea_dir
"#;

const BASHRC: &str = r#"# OpenIDEA shell integration (generated)
if [ "${OPENIDEA_LOGIN:-}" = 1 ]; then
  unset OPENIDEA_LOGIN
  [ -f /etc/profile ] && . /etc/profile
  if [ -f ~/.bash_profile ]; then . ~/.bash_profile
  elif [ -f ~/.bash_login ]; then . ~/.bash_login
  elif [ -f ~/.profile ]; then . ~/.profile
  fi
else
  [ -f ~/.bashrc ] && . ~/.bashrc
fi
# Git Bash / MSYS2 (`pwd -W`): report the Windows directory, `/C:/dir` (no subshell for
# drive paths). Their `PATH` is in MSYS form, which Windows programs can't use: not reported.
if __openidea_root=$(builtin pwd -W 2>/dev/null) && [ -n "$__openidea_root" ]; then
  __openidea_where() {
    if [[ $PWD =~ ^/([a-zA-Z])(/.*)?$ ]]; then __openidea_dir="/${BASH_REMATCH[1]^^}:${BASH_REMATCH[2]:-/}"
    else __openidea_dir="/$(builtin pwd -W)"; fi
    __openidea_path=
  }
else
  __openidea_where() { __openidea_dir=$PWD; __openidea_path=$PATH; }
fi
unset __openidea_root
# __openidea_dir as a URL path in __openidea_url: every byte outside [/._~A-Za-z0-9-] percent-encoded,
# so `#`, `?` and `%` in a folder's name stay part of the path. In the C locale a character is a
# byte; bash 3.2 reads one above 127 as a negative number, hence the `& 255`.
__openidea_url_path() {
  local LC_ALL=C i c
  __openidea_url=
  for (( i = 0; i < ${#__openidea_dir}; i++ )); do
    c=${__openidea_dir:i:1}
    case $c in
      [/._~A-Za-z0-9-]) __openidea_url+=$c ;;
      *) printf -v c '%d' "'$c"; printf -v c '%%%02X' $((c & 255)); __openidea_url+=$c ;;
    esac
  done
}
__openidea_osc7() { local __openidea_status=$?; __openidea_where; __openidea_url_path; printf '\e]133;D;%s\a\e]7;file://%s%s\a\e]133;OpenIDEA;Env;VIRTUAL_ENV=%s\a\e]133;OpenIDEA;Env;CONDA_PREFIX=%s\a\e]133;OpenIDEA;Env;PATH=%s\a\e]133;OpenIDEA;History;bash;%s\a' "$__openidea_status" "${HOSTNAME}" "${__openidea_url}" "${VIRTUAL_ENV-}" "${CONDA_PREFIX-}" "${__openidea_path}" "${HISTFILE-}"; }
case ";${PROMPT_COMMAND:-};" in
  *";__openidea_osc7;"*) ;;
  *) PROMPT_COMMAND="__openidea_osc7${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
# PS0 (bash 4.4+) prints before each command runs.
case "${PS0:-}" in
  *'133;C'*) ;;
  *) PS0="${PS0:-}\e]133;C\a" ;;
esac
# Last in PROMPT_COMMAND, after anything that rebuilds PS1 (starship…): the prompt's end.
__openidea_prompt_end() {
  case "$PS1" in
    *'133;B'*) ;;
    *) PS1="${PS1}\[\e]133;B\a\]" ;;
  esac
}
# Drop trailing ";" and spaces first: "a; ;b" is a syntax error in PROMPT_COMMAND.
__openidea_pc="${PROMPT_COMMAND:-}"
while :; do
  case "$__openidea_pc" in
    *\;|*[[:space:]]) __openidea_pc="${__openidea_pc%?}" ;;
    *) break ;;
  esac
done
PROMPT_COMMAND="${__openidea_pc:+$__openidea_pc;}__openidea_prompt_end"
unset __openidea_pc
# Run Highlighted Command empties the line with this key, in emacs and vi modes alike.
if [ -n "${BLE_VERSION-}" ]; then
  # ble.sh decodes CSI sequences itself, so a readline bind of this one never fires
  # (and vi_nmap has no kill-whole-line). Map it to F20 and bind that in ble.sh's keymaps.
  ble-bind --csi '9999~' f20
  ble-bind -m emacs -f f20 kill-line
  ble-bind -m vi_imap -f f20 kill-line
  ble-bind -m vi_nmap -f f20 vi_nmap/kill-current-line
else
  for __openidea_map in emacs vi-insert vi-command; do bind -m "$__openidea_map" '"\e[9999~": kill-whole-line'; done
  unset __openidea_map
fi
"#;

const FISH_INIT: &str = concat!(
    r#"function __openidea_osc7 --on-event fish_prompt; printf '\e]133;D;%s\a\e]7;file://%s%s\a\e]133;OpenIDEA;Env;VIRTUAL_ENV=%s\a\e]133;OpenIDEA;Env;CONDA_PREFIX=%s\a\e]133;OpenIDEA;Env;PATH=%s\a' "$status" "$hostname" (string escape --style=url -- $PWD) "$VIRTUAL_ENV" "$CONDA_PREFIX" (string join : $PATH); __openidea_history; end; "#,
    // An empty $fish_history, or a private session, keeps no history: no file is named then.
    r#"function __openidea_history; set -l name fish; set -q fish_history; and set name $fish_history; "#,
    r#"test -z "$fish_private_mode" -a -n "$name"; and set -l file "$__fish_user_data_dir/"$name"_history"; "#,
    r#"printf '\e]133;OpenIDEA;History;fish;%s\a' "$file"; end; "#,
    r#"function __openidea_preexec --on-event fish_preexec; printf '\e]133;C\a'; end; "#,
    r#"if functions -q fish_prompt; functions -c fish_prompt __openidea_fish_prompt; "#,
    r#"function fish_prompt; __openidea_fish_prompt; printf '\e]133;B\a'; end; end; "#,
    r#"bind \e\[9999\~ 'commandline ""' 2>/dev/null; bind -M insert \e\[9999\~ 'commandline ""' 2>/dev/null"#,
);

/// Runs after the profile. Wraps `Clear-Host` (and `cls`) to also clear the scrollback, the prompt to
/// mark its end (OSC 133 B) and `PSConsoleHostReadLine` to mark where a command starts. Functions are
/// read through the function drive and redefined as plain ones: `Get-Command` and `.GetNewClosure()`
/// made every Windows PowerShell 5.1 terminal reach its prompt ~90 ms later.
///
/// The three keys complete the typed line inside the session, as only it knows its cmdlets: the
/// reply is `OSC 133;OpenIDEA;Completion;<base64>` (`powershellCompletion.ts` reads it). While
/// typing, no command's own completer runs, as it would block the prompt.
const POWERSHELL_INIT: &str = r#"$global:__openideaClearHost = ${function:Clear-Host}; function global:Clear-Host { & $global:__openideaClearHost @args; [Console]::Write([char]27 + ']133;OpenIDEA;ClearScrollback' + [char]7) }
if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage' -and ${function:PSConsoleHostReadLine}) {
  $global:__openideaPrompt = ${function:prompt}
  $global:__openideaReadLine = ${function:PSConsoleHostReadLine}
  function global:prompt {
    $__ok = $?; $__exit = $global:LASTEXITCODE
    $__status = if ($__ok) { 0 } elseif ($__exit) { $__exit } else { 1 }
    $__mark = [char]27 + ']133;'
    # The wrapped prompt sees the same $? as without this one.
    if (-not $__ok) { Write-Error 'failed' -ErrorAction Ignore }
    $__text = (& $global:__openideaPrompt) -join ' '
    $__mark + 'D;' + $__status + [char]7 + $__text + $__mark + 'B' + [char]7
  }
  $global:__openideaReady = $false
  function global:PSConsoleHostReadLine {
    if (-not $global:__openideaReady) { $global:__openideaReady = $true; __openidea_setup }
    $__line = & $global:__openideaReadLine
    if ($__line -and $__line.Trim()) { [Console]::Write([char]27 + ']133;C' + [char]7) }
    $__line
  }
  # Once the first prompt shows, which it would hold back by tens of milliseconds.
  function global:__openidea_setup {
    $file = ''; $options = [Microsoft.PowerShell.PSConsoleReadLine]::GetOptions()
    if ($options.HistorySaveStyle -ne 'SaveNothing' -and $options.HistorySavePath -match '^([a-zA-Z]):\\(.*)$') {
      $file = '/' + $Matches[1] + '/' + $Matches[2].Replace('\', '/')
    }
    [Microsoft.PowerShell.PSConsoleReadLine]::SetKeyHandler(@('Ctrl+Alt+Shift+F10'), { __openidea_complete 'parameters' }, 'OpenIDEACompletion', '')
    [Microsoft.PowerShell.PSConsoleReadLine]::SetKeyHandler(@('Ctrl+Alt+Shift+F11'), { __openidea_complete 'always' }, 'OpenIDEACompletion', '')
    [Microsoft.PowerShell.PSConsoleReadLine]::SetKeyHandler(@('Ctrl+Alt+Shift+F12'), { __openidea_complete 'shortcut' }, 'OpenIDEACompletion', '')
    [Console]::Write([char]27 + ']133;OpenIDEA;History;powershell;' + $file + [char]7)
  }
  function global:__openidea_complete($mode) {
    $line = $null; $cursor = 0; $start = 0; $length = 0; $found = @()
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
    try {
      $all = $mode -eq 'shortcut'
      if (-not $all) {
        $tokens = $null; $errors = $null
        $ast = [Management.Automation.Language.Parser]::ParseInput($line, [ref]$tokens, [ref]$errors)
        $token = $tokens | Where-Object { $_.Extent.EndOffset -eq $cursor -and $_.Extent.Text } | Select-Object -First 1
        $command = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.Extent.StartOffset -lt $cursor -and $node.Extent.EndOffset -ge $cursor }, $true) | Select-Object -Last 1
        if ($token -and $command) {
          $word = $token.Extent.Text; $name = $command.GetCommandName()
          if ($command.CommandElements[0].Extent.EndOffset -ge $cursor) { $all = $mode -eq 'always' }
          elseif ($word -match '^-\w') {
            $all = $name -and (Get-Command $name -ErrorAction Ignore).CommandType -in 'Cmdlet', 'Function', 'Filter', 'Alias'
          }
          # Listing a share signs in to its server: typing one must not.
          elseif ($word -notmatch '^(-|[$@(\[{]|[\x27\x22]?[\\/]{2})') {
            $start = $token.Extent.StartOffset; $length = $cursor - $start
            $found = [Management.Automation.CompletionCompleters]::CompleteFilename($word)
            if ($name -match '^(cd|chdir|sl|pushd|Set-Location|Push-Location)$') { $found = $found | Where-Object ResultType -eq 'ProviderContainer' }
          }
        }
      }
      if ($all) {
        $result = TabExpansion2 $line $cursor
        $start = $result.ReplacementIndex; $length = $result.ReplacementLength; $found = $result.CompletionMatches
      }
    } catch { $found = @() }
    $rows = @($found | Where-Object { $_.CompletionText -notmatch '[\x00-\x1f\x7f]' } | Select-Object -First 100 | ForEach-Object {
      # A path says no more than its name does.
      $about = if ($_.ResultType -notlike 'Provider*') { @($_.ToolTip -split '[\r\n]+' | Where-Object { $_.Trim() })[0] -replace '[\x00-\x1f\x7f]', ' ' }
      if ($about.Length -gt 100) { $about = $about.Substring(0, 100) }
      @($_.ResultType, $_.CompletionText, ($_.ListItemText -replace '[\x00-\x1f\x7f]', ' '), $about) -join [char]9
    })
    $reply = (@($line.Substring(0, $cursor), $start, $length) + $rows) -join [char]10
    [Console]::Write([char]27 + ']133;OpenIDEA;Completion;' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($reply)) + [char]7)
  }
}"#;

const POWERSHELL_ARGS: [&str; 4] = ["-ExecutionPolicy", "RemoteSigned", "-NoExit", "-Command"];

/// Directory holding the generated startup files (written on demand). Keyed by the scripts'
/// content as well as the version, so builds with different scripts (a dev build next to a
/// release, two checkouts on one machine) never rewrite each other's files under a starting shell.
fn scripts_dir(activation: Option<&str>) -> std::io::Result<PathBuf> {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::hash::DefaultHasher::new();
    (ZSHENV, ZPROFILE, ZSHRC, ZLOGIN, BASHRC, activation).hash(&mut hasher);
    ide_core::private_temp::dir(&format!("shell-integration-{}-{:016x}", env!("CARGO_PKG_VERSION"), hasher.finish()))
}

/// Writes through a temporary file and a rename, so a shell (or another process doing the
/// same) never reads a half-written script.
fn write_if_changed(path: &Path, content: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path).is_ok_and(|c| c == content) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".{name}.{}.{n}.tmp", std::process::id()));
    std::fs::write(&tmp, content)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Whether `args` start an interactive PowerShell: options only, no command, file or console file.
fn powershell_switches(args: &[String]) -> bool {
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        match arg.to_ascii_lowercase().as_str() {
            "-nologo" | "-noprofile" | "-nop" | "-noexit" | "-login" | "-l" | "-interactive" | "-sta" | "-mta" => {}
            "-executionpolicy" | "-ex" | "-ep" if args.next().is_some() => {}
            _ => return false,
        }
    }
    true
}

/// cmd has no startup script, but expands `$e` (ESC) and `$P` (the folder) in its `PROMPT` variable:
/// marks around the user's own prompt say that cmd waits, where, and where the typed command starts.
fn mark_cmd_prompt(env: &mut BTreeMap<String, String>) {
    let own = env.iter().find(|(name, _)| name.eq_ignore_ascii_case("PROMPT")).map(|(k, v)| (k.clone(), v.clone()));
    let (name, prompt) = own
        .or_else(|| std::env::var("PROMPT").ok().map(|prompt| ("PROMPT".into(), prompt)))
        .filter(|(_, prompt)| !prompt.is_empty())
        .unwrap_or_else(|| ("PROMPT".into(), "$P$G".into()));
    let marked = format!(r"$e]133;OpenIDEA;History;cmd;$e\$e]133;OpenIDEA;Cwd;$P$e\{prompt}$e]133;B$e\");
    env.insert(name, marked);
}

/// Install shell integration and any trusted activation command before the first prompt.
/// On failure leave the arguments untouched so activation can fall back to PTY input.
pub(crate) fn apply(
    shell_name: &str,
    args: &mut Vec<String>,
    env: &mut BTreeMap<String, String>,
    activation: Option<&str>,
) -> bool {
    if shell_name.eq_ignore_ascii_case("pwsh") || shell_name.eq_ignore_ascii_case("powershell") {
        if !args.is_empty() {
            // A profile that queries the terminal can drop a line typed while it starts.
            let Some(line) = activation.filter(|_| powershell_switches(args)) else { return false };
            args.retain(|arg| !arg.eq_ignore_ascii_case("-NoExit"));
            args.extend(["-NoExit".into(), "-Command".into(), line.into()]);
            return true;
        }
        if !cfg!(windows) {
            let Some(line) = activation else { return false };
            args.extend(["-NoExit".into(), "-Command".into(), line.into()]);
            return true;
        }
        // RemoteSigned allows local npm.ps1 shims but not unsigned downloaded scripts.
        // Group Policy still takes precedence.
        args.extend(POWERSHELL_ARGS.map(Into::into));
        args.push(match activation {
            Some(line) => format!("{POWERSHELL_INIT}; {line}"),
            None => POWERSHELL_INIT.into(),
        });
        return true;
    }
    if cfg!(windows) && shell_name.eq_ignore_ascii_case("cmd") {
        mark_cmd_prompt(env);
        // The activation command is typed into cmd.
        return false;
    }
    // Windows: Git Bash and MSYS2's bash read the same script. Its process tree can't tell
    // whether a command runs (MSYS breaks the Windows parent chain): its marks do.
    let windows_bash = cfg!(windows) && shell_name.eq_ignore_ascii_case("bash");
    if !cfg!(unix) && !windows_bash {
        return false;
    }
    let shell_name = if windows_bash { "bash" } else { shell_name };
    // Explicit invocations can skip startup files (zsh -f) or run a script.
    // Do not assume the activation hook will run in those shells.
    let plain = args.iter().all(|arg| matches!(arg.as_str(), "-l" | "--login" | "-i" | "--interactive"));
    if activation.is_some() && !plain && matches!(shell_name, "zsh" | "fish") {
        return false;
    }
    // Keep commands out of the input stream and shell history. Use the SDK's already quoted
    // command directly in the private startup script, never eval inherited environment data.
    let write_rc = |path: &Path, rc: &str| match activation {
        Some(line) => write_if_changed(path, &format!("{rc}\n{line}\n")),
        None => write_if_changed(path, rc),
    };
    let result = match shell_name {
        "zsh" => (|| -> std::io::Result<()> {
            let zdir = scripts_dir(activation)?.join("zsh");
            write_if_changed(&zdir.join(".zshenv"), ZSHENV)?;
            write_if_changed(&zdir.join(".zprofile"), ZPROFILE)?;
            write_rc(&zdir.join(".zshrc"), ZSHRC)?;
            write_if_changed(&zdir.join(".zlogin"), ZLOGIN)?;
            let user = env.get("ZDOTDIR").cloned().or_else(|| std::env::var("ZDOTDIR").ok()).filter(|v| !v.is_empty());
            if let Some(user) = user {
                env.insert("OPENIDEA_USER_ZDOTDIR".into(), user);
            }
            env.insert("ZDOTDIR".into(), zdir.to_string_lossy().into_owned());
            Ok(())
        })(),
        "bash" => {
            // Only plain interactive starts (`bash` / `bash -l`); explicit scripts keep their arguments.
            if args.iter().any(|a| a != "-l" && a != "--login" && a != "-i") {
                return false;
            }
            (|| -> std::io::Result<()> {
                let rc = scripts_dir(activation)?.join("bash").join("openidea.bashrc");
                write_rc(&rc, BASHRC)?;
                if args.iter().any(|a| a == "-l" || a == "--login") {
                    env.insert("OPENIDEA_LOGIN".into(), "1".into());
                }
                // MSYS bash reads `C:/dir/file`; backslashes would be escapes to it.
                let rc = if cfg!(windows) {
                    rc.to_string_lossy().replace('\\', "/")
                } else {
                    rc.to_string_lossy().into_owned()
                };
                *args = vec!["--init-file".into(), rc, "-i".into()];
                Ok(())
            })()
        }
        "fish" => {
            args.push("--init-command".into());
            // Wrap the environment's fish_prompt, not the one it replaces.
            args.push(match activation {
                Some(line) => format!("{line}; {FISH_INIT}"),
                None => FISH_INIT.into(),
            });
            Ok(())
        }
        _ => return false,
    };
    match result {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!("shell integration unavailable: {e}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_end_reports_the_exit_status() {
        // The D mark carries the shell's exit status (`OSC 133;D;<status>`), so
        // a finished long-running command can be told from a failed one.
        // zsh and bash read `$?`, fish `$status`, each at hook entry before any
        // other command runs.
        assert!(ZSHRC.contains(r"\e]133;D;%s\a") && ZSHRC.contains("_openidea_osc7() { local _openidea_status=$?;"));
        assert!(
            BASHRC.contains(r"\e]133;D;%s\a") && BASHRC.contains("__openidea_osc7() { local __openidea_status=$?;")
        );
        assert!(FISH_INIT.contains(r"\e]133;D;%s\a") && FISH_INIT.contains("\"$status\""));
    }

    #[cfg(windows)]
    #[test]
    fn cmd_marks_go_around_the_users_prompt() {
        let mut env = BTreeMap::from([("Prompt".to_owned(), "$T$G".to_owned())]);
        assert!(!apply("CMD", &mut Vec::new(), &mut env, Some("activate.bat")));
        assert_eq!(env.len(), 1);
        assert!(env["Prompt"].ends_with(r"$P$e\$T$G$e]133;B$e\"), "{env:?}");
    }

    #[test]
    fn prompt_end_is_marked() {
        // OSC 133 B after the prompt: where the typed command starts (run in real shells in lib.rs).
        assert!(ZSHRC.contains(r"printf '\e]133;B\a'") && ZSHRC.contains("add-zle-hook-widget line-init"));
        assert!(BASHRC.contains(r#"PS1="${PS1}\[\e]133;B\a\]""#));
        assert!(FISH_INIT.contains(r"__openidea_fish_prompt; printf '\e]133;B\a'"));
        // The Python environment and the line-clearing key, in every shell.
        for script in [ZSHRC, BASHRC, FISH_INIT] {
            assert!(script.contains(r"\e]133;OpenIDEA;Env;VIRTUAL_ENV=%s\a\e]133;OpenIDEA;Env;CONDA_PREFIX=%s\a"));
            assert!(script.contains(r"\e]133;OpenIDEA;History;"));
            assert!(script.contains("9999"));
        }
    }

    #[test]
    fn fish_percent_encodes_the_directory() {
        // zsh and bash run with `cd` into such folders in lib.rs; fish encodes with its own escape.
        assert!(FISH_INIT.contains(r"\e]7;file://%s%s\a") && FISH_INIT.contains("(string escape --style=url -- $PWD)"));
    }

    #[test]
    fn powershell_clear_integration_only_changes_plain_windows_starts() {
        for shell in ["pwsh", "powershell", "PwSh"] {
            let mut args = Vec::new();
            let mut env = BTreeMap::new();
            assert_eq!(apply(shell, &mut args, &mut env, None), cfg!(windows));
            if cfg!(windows) {
                assert_eq!(args, ["-ExecutionPolicy", "RemoteSigned", "-NoExit", "-Command", POWERSHELL_INIT]);
            } else {
                assert!(args.is_empty());
            }
            let mut explicit = vec!["-NoProfile".into()];
            assert!(!apply(shell, &mut explicit, &mut env, None));
            assert_eq!(explicit, ["-NoProfile"]);
        }
    }

    #[test]
    fn activation_is_scoped_to_one_startup_script() {
        let init = |line| {
            let mut args = Vec::new();
            assert!(apply("bash", &mut args, &mut BTreeMap::new(), line));
            args[1].clone()
        };
        let first = init(Some("source '/first/bin/activate'"));
        let other = init(Some("source '/other/bin/activate'"));
        let plain = init(None);
        assert!(std::fs::read_to_string(first).unwrap().ends_with("source '/first/bin/activate'\n"));
        assert!(std::fs::read_to_string(other).unwrap().ends_with("source '/other/bin/activate'\n"));
        assert_eq!(std::fs::read_to_string(plain).unwrap(), BASHRC);
    }

    #[test]
    #[cfg(unix)]
    fn fish_activates_before_wrapping_the_prompt() {
        let line = "source '/project/.venv/bin/activate.fish'";
        let mut args = vec!["-l".into()];
        assert!(apply("fish", &mut args, &mut BTreeMap::new(), Some(line)));
        assert_eq!(args, ["-l", "--init-command", &format!("{line}; {FISH_INIT}")]);
    }

    #[cfg(windows)]
    #[test]
    fn powershell_policy_allows_a_local_npm_shim() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("npm.ps1"), "Write-Output 'local-shim-ok'").unwrap();
        let output = std::process::Command::new("powershell.exe")
            .current_dir(dir.path())
            .args(["-NoProfile", "-NonInteractive"])
            .args(&POWERSHELL_ARGS[..2])
            .args(["-File", "npm.ps1"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "local-shim-ok");
    }

    #[test]
    fn powershell_activation_runs_in_the_startup_command() {
        let mut args = Vec::new();
        let line = "& 'project dir/Activate.ps1'";
        assert!(apply("pwsh", &mut args, &mut BTreeMap::new(), Some(line)));
        let expected = if cfg!(windows) { format!("{POWERSHELL_INIT}; {line}") } else { line.into() };
        assert_eq!(&args[args.len() - 3..], ["-NoExit", "-Command", &expected]);
    }

    #[test]
    fn powershell_options_keep_the_activation_in_the_startup_command() {
        let line = "& 'Activate.ps1'";
        let run = |args: &[&str]| {
            let mut args: Vec<String> = args.iter().map(|&arg| arg.into()).collect();
            let applied = apply("powershell", &mut args, &mut BTreeMap::new(), Some(line));
            (applied, args)
        };
        let (applied, args) = run(&["-NoLogo", "-ExecutionPolicy", "Bypass", "-noexit"]);
        assert!(applied);
        assert_eq!(args, ["-NoLogo", "-ExecutionPolicy", "Bypass", "-NoExit", "-Command", line]);
        for own in [&["-NoExit", "-Command", "ls"][..], &["-File", "x.ps1"], &["x.ps1"], &["-ExecutionPolicy"]] {
            let (applied, args) = run(own);
            assert!(!applied, "{own:?}");
            assert_eq!(args, own);
        }
    }

    #[test]
    fn bash_gets_init_file_and_login_flag() {
        // Windows too: Git Bash and MSYS2 (`Bash.exe` names it as well).
        for shell in ["bash", if cfg!(windows) { "Bash" } else { "bash" }] {
            let mut args = vec!["-l".to_owned()];
            let mut env = BTreeMap::new();
            assert!(apply(shell, &mut args, &mut env, None));
            assert_eq!(args[0], "--init-file");
            assert!(Path::new(&args[1]).is_file());
            // MSYS bash would read backslashes as escapes.
            assert!(!args[1].contains('\\'), "{}", args[1]);
            assert_eq!(env.get("OPENIDEA_LOGIN").map(String::as_str), Some("1"));
        }
    }

    #[test]
    fn scripts_are_left_alone() {
        let mut args = vec!["-c".to_owned(), "echo hi".to_owned()];
        let mut env = BTreeMap::new();
        assert!(!apply("bash", &mut args, &mut env, None));
        assert_eq!(args, vec!["-c", "echo hi"]);
        assert!(!apply("tcsh", &mut args, &mut env, None));
        let mut no_rc = vec!["-f".into()];
        assert!(!apply("zsh", &mut no_rc, &mut env, Some("source activate")));
        assert_eq!(no_rc, ["-f"]);
    }

    #[test]
    fn zsh_points_zdotdir_at_generated_files() {
        if cfg!(windows) {
            return; // Unix paths and shells
        }
        let mut args = vec!["-l".to_owned()];
        let mut env = BTreeMap::from([("ZDOTDIR".to_owned(), "/home/me/zsh".to_owned())]);
        assert!(apply("zsh", &mut args, &mut env, None));
        let dir = PathBuf::from(&env["ZDOTDIR"]);
        assert!(dir.join(".zshrc").is_file());
        assert_eq!(env["OPENIDEA_USER_ZDOTDIR"], "/home/me/zsh");
        assert_eq!(args, vec!["-l"]);
    }

    #[test]
    fn zsh_restores_zdotdir_and_histfile_for_login_shells() {
        // OpenIDEA starts zsh as a login shell (`zsh -l`), so the restore at the
        // end of the generated .zshrc must not be gated on non-login shells,
        // and HISTFILE resolved against the generated directory (e.g. by
        // /etc/zshrc's `HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history`) must be
        // re-pointed at the user's directory.
        assert!(!ZSHRC.contains("[[ ! -o login ]]"));
        assert!(ZSHRC.contains("HISTFILE=${OPENIDEA_USER_ZDOTDIR:-$HOME}/.zsh_history"));
        assert!(ZSHRC.contains("ZDOTDIR=${OPENIDEA_USER_ZDOTDIR:-$HOME}"));
        assert!(ZSHRC.contains("unset OPENIDEA_USER_ZDOTDIR _openidea_dir"));
        // Login shells that never read .zshrc (non-interactive ones) restore via .zlogin.
        assert!(ZLOGIN.contains("ZDOTDIR=${OPENIDEA_USER_ZDOTDIR:-$HOME}"));
        assert!(ZLOGIN.contains("unset OPENIDEA_USER_ZDOTDIR _openidea_dir"));
        if cfg!(windows) {
            return; // apply() only integrates on Unix
        }
        let mut args = vec!["-l".to_owned()];
        let mut env = BTreeMap::from([("ZDOTDIR".to_owned(), "/home/me/zsh".to_owned())]);
        assert!(apply("zsh", &mut args, &mut env, None));
        let zshrc = std::fs::read_to_string(PathBuf::from(&env["ZDOTDIR"]).join(".zshrc")).unwrap();
        assert!(zshrc.contains("HISTFILE=${OPENIDEA_USER_ZDOTDIR:-$HOME}/.zsh_history"));
    }
}
