//! Remote development on a Windows SSH host. The host has no POSIX shell to rely on, so the server
//! is found and installed with PowerShell, uploaded over SFTP, and started by the login shell.

use crate::remote_dev::{
    LocalServer, OPEN_TIMEOUT, PROBE_MARK, Progress, RemoteStage, SERVER_DIR, local_server, open_timeout,
};
use crate::state::AppState;
use ide_core::{IdeError, IdeResult};
use ide_ssh::windows::{LoginShell, drive_path, powershell_command, powershell_quote};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// Unpacking and the antivirus scan of a new executable can take a while.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
const UPLOAD_CHUNK: usize = 256 * 1024;
const EXE: &str = "openidea-server.exe";

/// Whether a host whose `uname -sm` printed `uname` needs the Windows probe: nothing (no `sh`), or
/// the `sh` of Git for Windows, MSYS2 or Cygwin.
pub(crate) fn may_be_windows(uname: &str) -> bool {
    uname.is_empty() || ["MINGW", "MSYS", "CYGWIN"].iter().any(|p| uname.starts_with(p))
}

#[derive(Debug, PartialEq, Eq)]
struct Probe {
    arch: String,
    /// `C:\Users\me`.
    home: String,
    /// Installed builds of this version (folder names).
    builds: Vec<String>,
}

/// Prints [`PROBE_MARK`], the CPU, the home folder and the installed builds of `version`, as UTF-8
/// whatever the console's code page.
fn probe_script(version: &str) -> String {
    format!(
        "$ProgressPreference = 'SilentlyContinue'
$dir = Join-Path $env:USERPROFILE {dir}
$arch = $env:PROCESSOR_ARCHITEW6432
if (!$arch) {{ $arch = $env:PROCESSOR_ARCHITECTURE }}
$lines = @({mark}, $arch, $env:USERPROFILE)
if (Test-Path -LiteralPath $dir) {{
  $lines += @(Get-ChildItem -LiteralPath $dir | Where-Object {{ Test-Path -LiteralPath (Join-Path $_.FullName '{EXE}') }} | ForEach-Object {{ $_.Name }})
}}
$bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join \"`n\") + \"`n\")
$out = [Console]::OpenStandardOutput()
$out.Write($bytes, 0, $bytes.Length)
$out.Flush()",
        dir = powershell_quote(&format!("{SERVER_DIR}/{version}")),
        mark = powershell_quote(PROBE_MARK),
    )
}

/// `None` when the output isn't the probe's: not a Windows host.
fn parse_probe(text: &str) -> Option<Probe> {
    let (_, text) = text.split_once(PROBE_MARK)?;
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let arch = match lines.next()?.to_ascii_uppercase().as_str() {
        "AMD64" => "x86_64".to_owned(),
        "ARM64" => "aarch64".to_owned(),
        other => other.to_ascii_lowercase(),
    };
    Some(Probe { arch, home: lines.next()?.to_owned(), builds: lines.map(str::to_owned).collect() })
}

/// Unpacks `archive` (`size` bytes once unpacked) as the server of `build` in `dir`, and removes
/// other builds; one that still runs keeps its file.
fn install_script(dir: &str, build: &str, archive: &str, size: u64) -> String {
    format!(
        "$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$dir = {dir}
$build = {build}
$archive = {archive}
$part = $archive + '.exe'
$exe = Join-Path (Join-Path $dir $build) '{EXE}'
$code = 0
try {{
  $in = [IO.File]::OpenRead($archive)
  try {{
    $gzip = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
    $out = [IO.File]::Create($part)
    try {{ $gzip.CopyTo($out) }} finally {{ $out.Dispose() }}
  }} finally {{ $in.Dispose() }}
  $length = (Get-Item -LiteralPath $part).Length
  if ($length -ne {size}) {{ throw \"the uploaded server has $length bytes, expected {size}\" }}
  try {{ [IO.File]::Move($part, $exe) }} catch {{ if (!(Test-Path -LiteralPath $exe)) {{ throw }} }}
  Get-ChildItem -LiteralPath $dir | Where-Object {{ $_.Name -ne $build }} | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}} catch {{
  [Console]::Error.WriteLine($_.Exception.Message)
  $code = 1
}}
Remove-Item -LiteralPath $archive, $part -Force -ErrorAction SilentlyContinue
$old = (Get-Date).AddMinutes(-30)
Get-ChildItem -LiteralPath (Join-Path $dir $build) -Filter '*.part*' | Where-Object {{ $_.LastWriteTime -lt $old }} | Remove-Item -Force -ErrorAction SilentlyContinue
exit $code",
        dir = powershell_quote(dir),
        build = powershell_quote(build),
        archive = powershell_quote(archive),
    )
}

/// An installed server.
pub(crate) struct Server {
    shell: LoginShell,
    /// Relative to the home folder.
    program: String,
}

impl Server {
    pub(crate) fn attach_command(&self, replace: bool) -> String {
        self.shell.home_command(&self.program, if replace { "--attach ~ --replace" } else { "--attach ~" })
    }

    pub(crate) fn program(&self) -> &str {
        &self.program
    }
}

/// Makes sure `version` of the server is installed; `None` when the host doesn't run Windows.
pub(crate) async fn ensure_server(
    state: &AppState,
    session: &ide_ssh::Session,
    version: &str,
    progress: Arc<Progress>,
) -> IdeResult<Option<Server>> {
    let probe_command = powershell_command(&probe_script(version));
    let probe =
        tokio::time::timeout(OPEN_TIMEOUT, session.exec_raw(&probe_command, None)).await.map_err(open_timeout)??;
    let Some(probe) = parse_probe(&probe.stdout_str()) else { return Ok(None) };
    let shell =
        tokio::time::timeout(OPEN_TIMEOUT, session.exec_raw(LoginShell::PROBE, None)).await.map_err(open_timeout)??;
    let shell = LoginShell::from_probe(&shell.stdout_str());
    let server = |build: &str| Server { shell, program: format!("{SERVER_DIR}/{version}/{build}/{EXE}") };

    let (local, build, release_hash) =
        match local_server(state, version, "windows", &probe.arch, &probe.builds, progress.clone()).await? {
            LocalServer::Installed(build) => return Ok(Some(server(&build))),
            LocalServer::Binary { path, build, release_hash } => (path, build, release_hash),
        };
    if !probe.builds.contains(&build) {
        progress(RemoteStage::Uploading, Some(0.0));
        let started = std::time::Instant::now();
        let (size, packed) = tokio::task::spawn_blocking(move || pack(&local, release_hash))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;
        install(session, &probe.home, version, &build, size, &packed, &progress).await?;
        tracing::info!("installed openidea-server on {} in {:?}", session.label(), started.elapsed());
    }
    Ok(Some(server(&build)))
}

/// The binary's size and its gzip: the release archive when it is at hand.
fn pack(binary: &std::path::Path, release_hash: Option<blake3::Hash>) -> IdeResult<(u64, Vec<u8>)> {
    use std::io::Write as _;
    if let Some(archive) = release_hash.and_then(|hash| ide_tools::server::matching_archive(binary, hash)) {
        return Ok((binary.metadata()?.len(), archive));
    }
    let data = std::fs::read(binary)?;
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(&data)?;
    Ok((data.len() as u64, gzip.finish()?))
}

async fn install(
    session: &ide_ssh::Session,
    home: &str,
    version: &str,
    build: &str,
    size: u64,
    packed: &[u8],
    progress: &Arc<Progress>,
) -> IdeResult<()> {
    let dir = format!("{}/{SERVER_DIR}/{version}", home.trim_end_matches(['/', '\\']));
    // Per install: another window may be installing the same build right now.
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let archive = format!("{dir}/{build}/openidea-server.{}-{nanos}.part", std::process::id());
    let remote = drive_path(&archive)
        .ok_or_else(|| IdeError::unavailable(format!("the home folder {home} is not on a drive of the host")))?;

    let fs = ide_ssh::sftp::SftpFs::new(session.sftp().await?);
    let uploaded = async {
        let mut file = fs.create(&remote).await?;
        let mut sent = 0;
        for chunk in packed.chunks(UPLOAD_CHUNK) {
            file.write_all(chunk).await?;
            sent += chunk.len();
            progress(RemoteStage::Uploading, Some(sent as f64 / packed.len().max(1) as f64));
        }
        file.shutdown().await?;
        Ok::<_, IdeError>(())
    }
    .await;
    if uploaded.is_err() {
        let _ = fs.remove(&remote).await;
    }
    fs.close().await;
    uploaded?;

    let command = powershell_command(&install_script(&dir, build, &archive, size));
    tokio::time::timeout(INSTALL_TIMEOUT, session.exec_raw(&command, None))
        .await
        .map_err(|_| IdeError::unavailable("installing openidea-server on the host timed out"))??
        .into_stdout("installing openidea-server")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_hosts_without_a_unix_answer_get_the_windows_probe() {
        for uname in ["", "MINGW64_NT-10.0-26100 x86_64", "MSYS_NT-10.0-26100 x86_64", "CYGWIN_NT-10.0 x86_64"] {
            assert!(may_be_windows(uname), "{uname}");
        }
        for uname in ["Linux x86_64", "Darwin arm64", "FreeBSD amd64"] {
            assert!(!may_be_windows(uname), "{uname}");
        }
    }

    #[test]
    fn reads_the_probe_after_its_mark() {
        let text = format!("banner\r\n{PROBE_MARK}\nAMD64\nC:\\Users\\Jo Doe\nab12\ncd34\n");
        assert_eq!(
            parse_probe(&text),
            Some(Probe {
                arch: "x86_64".into(),
                home: r"C:\Users\Jo Doe".into(),
                builds: vec!["ab12".into(), "cd34".into()]
            })
        );
        assert_eq!(parse_probe("bash: powershell: command not found"), None);
    }

    /// cmd refuses a longer command line.
    #[test]
    fn scripts_fit_a_cmd_command_line() {
        let dir = format!("C:/Users/{}/{SERVER_DIR}/0.1.100", "n".repeat(64));
        let archive = format!("{dir}/0123456789abcdef/openidea-server.4294967295-{}.part", u64::MAX);
        for script in [probe_script("0.1.100"), install_script(&dir, "0123456789abcdef", &archive, u64::MAX)] {
            let command = powershell_command(&script);
            assert!(command.len() < 8000, "{} characters", command.len());
        }
    }

    /// The scripts, run by the shells sshd uses.
    #[cfg(windows)]
    #[test]
    fn installs_a_server_and_finds_it_again() {
        use std::os::windows::process::CommandExt;
        let home = tempfile::Builder::new().prefix("it's ü ").tempdir().unwrap();
        let run = |shell: &[&str], script: &str| {
            let command = powershell_command(script);
            let mut cmd = std::process::Command::new(shell[0]);
            cmd.arg(shell[1]).raw_arg(&command).env("USERPROFILE", home.path());
            cmd.stdin(std::process::Stdio::null()).output().unwrap()
        };
        let probe = |shell: &[&str]| {
            let out = run(shell, &probe_script("1.2.3"));
            parse_probe(&String::from_utf8(out.stdout.clone()).unwrap()).unwrap_or_else(|| panic!("{out:?}"))
        };
        let source = home.path().join("source");
        let payload = vec![7u8; 300_000];
        std::fs::write(&source, &payload).unwrap();
        let (size, packed) = pack(&source, None).unwrap();
        let dir = home.path().join(SERVER_DIR).join("1.2.3");
        std::fs::create_dir_all(dir.join("old")).unwrap();
        std::fs::write(dir.join("old").join(EXE), b"old").unwrap();

        for shell in [["cmd", "/c"], ["powershell", "-c"]] {
            let found = probe(&shell);
            assert_eq!(
                (found.arch.as_str(), found.home.as_str()),
                (std::env::consts::ARCH, home.path().to_str().unwrap())
            );
            let build = dir.join("new");
            std::fs::create_dir_all(&build).unwrap();
            let archive = build.join("openidea-server.1-1.part");
            let script = |size| install_script(dir.to_str().unwrap(), "new", archive.to_str().unwrap(), size);

            std::fs::write(&archive, &packed).unwrap();
            let out = run(&shell, &script(size + 1));
            assert_eq!(out.status.code(), Some(1), "{out:?}");
            assert!(!build.join(EXE).exists() && !archive.exists());

            std::fs::write(&archive, &packed).unwrap();
            let out = run(&shell, &script(size));
            assert!(out.status.success(), "{out:?}");
            assert_eq!(std::fs::read(build.join(EXE)).unwrap(), payload);
            assert_eq!(std::fs::read_dir(&build).unwrap().count(), 1, "no upload left behind");
            assert_eq!(probe(&shell).builds, ["new"]);
            std::fs::remove_dir_all(&build).unwrap();
        }
    }
}
