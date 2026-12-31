//! Windows hosts (Win32-OpenSSH): PowerShell command lines, and drive paths as its SFTP server
//! names them.

use base64::Engine as _;

/// `script` as an exec request that cmd, PowerShell and Git Bash all start the same way: no login
/// shell has anything to interpret in the encoded script.
pub fn powershell_command(script: &str) -> String {
    format!("powershell {}", powershell_arguments(script))
}

/// The arguments of `powershell` that run `script`.
pub fn powershell_arguments(script: &str) -> String {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    format!("-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}")
}

/// Quotes `s` as a PowerShell literal. PowerShell also ends a literal at a typographic quote.
pub fn powershell_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        if matches!(c, '\'' | '\u{2018}'..='\u{201b}') {
            out.push(c);
        }
        out.push(c);
    }
    out.push('\'');
    out
}

/// The shell sshd hands exec requests to: cmd unless the host's `DefaultShell` says otherwise.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginShell {
    Cmd,
    /// PowerShell or Git Bash.
    Other,
}

impl LoginShell {
    /// Only cmd expands it.
    pub const PROBE: &str = "echo %OS%";

    pub fn from_probe(output: &str) -> Self {
        if output.trim() == "Windows_NT" { Self::Cmd } else { Self::Other }
    }

    /// Runs `program` (relative to the home folder, where sshd starts commands; `/`-separated,
    /// without spaces) with stdin and stdout untouched, and stderr on stdout where that is safe.
    pub fn home_command(self, program: &str, args: &str) -> String {
        match self {
            // cmd takes `/` for the start of an option.
            Self::Cmd => format!("{} {args} 2>&1", program.replace('/', "\\")),
            // PowerShell 5 rewrites the output of a program whose stderr is redirected.
            Self::Other => format!("./{program} {args}"),
        }
    }
}

/// `C:\src`, `C:/src` or `/C:/src` as the SFTP server names it: `/C:/src`. `None` for a path
/// without a drive.
pub fn drive_path(path: &str) -> Option<String> {
    native_path(path).map(|p| format!("/{p}"))
}

/// The same paths as programs on the host read them, with `/`: `C:/src`.
pub fn native_path(path: &str) -> Option<String> {
    let path = path.trim();
    let path = path.strip_prefix('/').unwrap_or(path);
    let (drive, rest) = path.split_at_checked(2)?;
    let drive = drive.strip_suffix(':').filter(|d| d.starts_with(|c: char| c.is_ascii_alphabetic()))?;
    // `C:` alone is the drive's current folder to Windows.
    if rest.is_empty() {
        return Some(format!("{drive}:/"));
    }
    rest.starts_with(['/', '\\']).then(|| format!("{drive}:{}", rest.replace('\\', "/")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_encoded_script_has_nothing_for_a_shell_to_interpret() {
        let command = powershell_command("Write-Output 'a b' | % { \"$_ & é\" }");
        let encoded = command.rsplit(' ').next().unwrap();
        assert!(encoded.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)), "{command}");
        let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        let utf16: Vec<u16> = bytes.chunks(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
        assert_eq!(String::from_utf16(&utf16).unwrap(), "Write-Output 'a b' | % { \"$_ & é\" }");
    }

    #[test]
    fn quotes_powershell_literals() {
        assert_eq!(powershell_quote(r"C:\it's $x"), r"'C:\it''s $x'");
        assert_eq!(powershell_quote("a\u{2019}b"), "'a\u{2019}\u{2019}b'");
    }

    #[test]
    fn a_program_in_the_home_folder_is_written_for_the_login_shell() {
        let shell = LoginShell::from_probe("Windows_NT\r\n");
        assert_eq!(shell.home_command(".openidea/x.exe", "--stdio"), r".openidea\x.exe --stdio 2>&1");
        let shell = LoginShell::from_probe("%OS%\n");
        assert_eq!(shell.home_command(".openidea/x.exe", "--stdio"), "./.openidea/x.exe --stdio");
    }

    #[test]
    fn drive_paths_have_one_form_per_reader() {
        for path in [r"C:\Users\me", "C:/Users/me", "/C:/Users/me", " C:/Users/me "] {
            assert_eq!(drive_path(path).as_deref(), Some("/C:/Users/me"), "{path}");
            assert_eq!(native_path(path).as_deref(), Some("C:/Users/me"), "{path}");
        }
        for root in ["d:", "/d:", r"d:\", "d:/"] {
            assert_eq!(native_path(root).as_deref(), Some("d:/"), "{root}");
        }
        for path in ["/home/me", "~", "", "/", "C", "C:me", "/é:/x", "//host/share", r"\\host\share", "ab:/x"] {
            assert_eq!(native_path(path), None, "{path}");
        }
    }
}
