//! Node.js for the IDE's npm tools. Only the child using a managed package gets this runtime.

use crate::platform::{Arch, Os, Platform};
use crate::{IdeError, IdeResult, Method, Tools, parse_version, registry, run_quiet, sources::Download};
use semver::{Comparator, Op, Version, VersionReq};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub(crate) const NAME: &str = "node-runtime";
const VERSION: &str = "24.24.0";

/// Why the installer offers a download. An upgrade is optional when the current Node can run npm.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum NodeDownload {
    Missing,
    PackageManager,
    Upgrade { found: String, required: String },
}

// Install hints only. Refresh from `npm view <package>@latest engines.node` when updating
// the registry. Installed tools use their own package.json, never this list.
fn install_range(package: &str) -> &'static str {
    match package {
        "pyright" | "prettier" => ">=14",
        "@biomejs/biome" => ">=14.21.3",
        "bash-language-server" | "fish-lsp" | "some-sass-language-server" | "@prisma/language-server" => ">=20",
        "oxfmt" | "oxlint" => "^20.19 || >=22.12",
        "@devcontainers/cli" => ">=22.12",
        "yaml-language-server" => ">=22.13",
        "@stylelint/language-server" => ">=22.17",
        "graphql-language-service-cli" => ">=22.18",
        "typescript-language-server" => ">=22.22.2",
        "@angular/language-server" => "^22.22.3 || ^24.15 || >=26",
        _ => ">=18",
    }
}

/// Parse the npm version ranges used in a package's `engines.node`.
pub fn parse_node_range(text: &str) -> Option<Vec<VersionReq>> {
    text.split("||").map(parse_set).collect()
}

fn parse_set(text: &str) -> Option<VersionReq> {
    let mut comparators = Vec::new();
    let words = text.split_whitespace().collect::<Vec<_>>();
    if let [start, "-", end] = words.as_slice() {
        push_comparator(&mut comparators, ">=", start)?;
        push_comparator(&mut comparators, "<=", end)?;
    } else {
        let mut words = words.into_iter();
        while let Some(word) = words.next() {
            let op = [">=", "<=", ">", "<", "=", "^", "~"].into_iter().find(|op| word.starts_with(op)).unwrap_or("");
            let version = if word == op { words.next()? } else { &word[op.len()..] };
            push_comparator(&mut comparators, op, version)?;
        }
    }
    Some(VersionReq { comparators })
}

fn push_comparator(comparators: &mut Vec<Comparator>, op: &str, version: &str) -> Option<()> {
    let version = version.strip_prefix('v').unwrap_or(version);
    if matches!(version, "*" | "x" | "X") {
        if matches!(op, "<" | ">") {
            comparators.push("<0.0.0-0".parse().ok()?);
        }
    } else {
        let mut comparator: Comparator = format!("{op}{version}").parse().ok()?;
        if op.is_empty() {
            comparator.op = Op::Exact;
        }
        if comparator.patch.is_none() {
            match comparator.op {
                Op::Greater | Op::LessEq => {
                    comparator.minor = Some(if let Some(minor) = comparator.minor {
                        minor.checked_add(1)?
                    } else {
                        comparator.major = comparator.major.checked_add(1)?;
                        0
                    });
                    comparator.patch = Some(0);
                    comparator.op = if op == ">" { Op::GreaterEq } else { Op::Less };
                }
                Op::GreaterEq | Op::Less => {
                    comparator.minor = Some(comparator.minor.unwrap_or(0));
                    comparator.patch = Some(0);
                }
                _ => {}
            }
            if comparator.op == Op::Less && comparator.patch == Some(0) {
                comparator.pre = semver::Prerelease::new("0").ok()?;
            }
        }
        comparators.push(comparator);
    }
    Some(())
}

pub(crate) fn bin(dir: &Path, os: Os) -> PathBuf {
    if os == Os::Windows { dir.to_owned() } else { dir.join("bin") }
}

fn platform_error(arch: &str, libc: &str) -> Option<&'static str> {
    if !matches!(arch, "x86_64" | "aarch64") {
        return Some("The IDE can download Node.js only for x64 and arm64.");
    }
    if libc.contains("musl")
        || (libc.contains("glibc") && parse_version(libc).is_none_or(|v| ide_core::updates::is_newer("2.28", &v)))
    {
        return Some(
            "The Node.js download requires glibc 2.28 or later. On Alpine or older Linux, install Node.js and npm on the host.",
        );
    }
    None
}

pub(crate) fn unsupported(platform: Platform) -> Option<String> {
    // The server itself is statically linked with musl even on glibc hosts.
    static LIBC: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let libc = if platform.os == Os::Linux {
        LIBC.get_or_init(|| {
            if Path::new("/etc/alpine-release").exists() {
                return "musl".into();
            }
            let mut cmd = Command::new("/usr/bin/getconf");
            cmd.arg("GNU_LIBC_VERSION");
            run_quiet(cmd, Duration::from_secs(2)).filter(|(ok, _)| *ok).map(|(_, out)| out).unwrap_or_else(|| {
                if ["/lib/ld-musl-x86_64.so.1", "/lib/ld-musl-aarch64.so.1"].iter().any(|p| Path::new(p).exists()) {
                    "musl".into()
                } else {
                    String::new()
                }
            })
        })
        .as_str()
    } else {
        ""
    };
    platform_error(std::env::consts::ARCH, libc).map(str::to_owned)
}

// From https://nodejs.org/dist/v24.24.0/SHASUMS256.txt. A mirror may be the only
// reachable source. Keep its verification independent of the mirror.
const SHASUMS: &str = "
b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960  node-v24.24.0-darwin-arm64.tar.xz
9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862  node-v24.24.0-darwin-x64.tar.xz
b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8  node-v24.24.0-linux-arm64.tar.gz
1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  node-v24.24.0-linux-arm64.tar.xz
dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937  node-v24.24.0-linux-x64.tar.gz
e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  node-v24.24.0-linux-x64.tar.xz
e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f  node-v24.24.0-win-arm64.zip
97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc  node-v24.24.0-win-x64.zip
";

pub(crate) fn download(platform: Platform, mirror: Option<&str>) -> Download {
    // Minimal Linux containers often lack xz. The IDE can unpack tar.gz on its own.
    let gzip = platform.os == Os::Linux && (which::which("xz").is_err() || which::which("tar").is_err());
    distribution(platform, mirror, gzip)
}

fn distribution(platform: Platform, mirror: Option<&str>, gzip: bool) -> Download {
    let os = match platform.os {
        Os::Mac => "darwin",
        Os::Linux => "linux",
        Os::Windows => "win",
    };
    let arch = match platform.arch {
        Arch::X64 => "x64",
        Arch::Arm64 => "arm64",
    };
    let ext = if platform.os == Os::Windows {
        "zip"
    } else if gzip {
        "tar.gz"
    } else {
        "tar.xz"
    };
    let name = format!("node-v{VERSION}-{os}-{arch}.{ext}");
    let mirror = mirror.map(str::trim).filter(|s| !s.is_empty());
    let base = mirror.unwrap_or("https://nodejs.org/dist").trim_end_matches('/');
    Download {
        version: VERSION.into(),
        url: format!("{base}/v{VERSION}/{name}"),
        size: None,
        sha256: mirror.and_then(|_| crate::sources::parse_checksum(SHASUMS, &name)),
        name,
        checksum_url: Some(format!("https://nodejs.org/dist/v{VERSION}/SHASUMS256.txt")),
    }
}

fn probe(mut cmd: Command, timeout: Duration) -> Option<Version> {
    cmd.arg("--version");
    let (ok, text) = run_quiet(cmd, timeout)?;
    ok.then(|| parse_version(&text)).flatten().and_then(|v| Version::parse(&v).ok())
}

/// Validate the distribution before replacing a working version.
pub(crate) fn staged(pkg: &Path, dl: &Download, platform: Platform) -> IdeResult<PathBuf> {
    let dir = pkg.join(dl.name.trim_end_matches(".tar.xz").trim_end_matches(".tar.gz").trim_end_matches(".zip"));
    let bin = bin(&dir, platform.os);
    let node = bin.join(platform.exe("node"));
    let npm = bin.join(if platform.os == Os::Windows { "npm.cmd" } else { "npm" });
    if !npm.is_file() || probe(Command::new(node), Duration::from_secs(5)) != Version::parse(&dl.version).ok() {
        return Err(IdeError::unavailable(
            "The downloaded Node.js cannot run on this host. Install Node.js and npm on the host.",
        ));
    }
    Ok(dir)
}

impl Tools {
    /// An unresponsive version-manager shim still gets to launch the tool.
    fn system_node(&self) -> Option<&Version> {
        self.node_version
            .get_or_init(|| {
                let node = self.which("node")?;
                probe(self.command_in_project(node), self.version_timeout)
            })
            .as_ref()
    }

    // Reformat Code creates a new Tools each time. Cache only the last host executable.
    // A project shim can select a different version per folder, so never share its result.
    fn host_version(&self, node: &Path) -> Option<Version> {
        if self.work_dir.is_some() {
            return self.system_node().cloned();
        }
        type Probe = (PathBuf, std::time::SystemTime, Option<Version>);
        static LAST: parking_lot::Mutex<Option<Probe>> = parking_lot::Mutex::new(None);
        let modified = node.metadata().ok()?.modified().ok()?;
        if let Some((path, stamp, version)) = &*LAST.lock()
            && path == node
            && *stamp == modified
        {
            return version.clone();
        }
        // An inconclusive probe also keeps the user's Node. Don't repeat a slow
        // shim's timeout on every format until the executable changes.
        let version = self.system_node().cloned();
        *LAST.lock() = Some((node.to_owned(), modified, version.clone()));
        version
    }

    fn private_node(&self) -> PathBuf {
        bin(&self.root.join(NAME), self.platform.os).join(self.platform.exe("node"))
    }

    fn private_version(&self, node: &Path) -> Option<Version> {
        self.manifest(NAME)
            .and_then(|m| Version::parse(&m.version?).ok())
            .or_else(|| probe(Command::new(node), self.version_timeout))
    }

    /// Only installs compare against the package we are about to fetch. A user can still
    /// try their existing npm, including on hosts where the official binary cannot run.
    pub(crate) fn select_npm(&mut self, installing: Option<&str>) {
        let node = self.private_node();
        let dir = node.parent().unwrap();
        let npm = dir.join(if self.platform.os == Os::Windows { "npm.cmd" } else { "npm" });
        let private = node.is_file() && npm.is_file();
        let system = self.which("node").is_some();
        let manager = self.which_any(&["npm", "pnpm"]).is_some();
        if !private && (!system || !manager) {
            self.node_download = Some(if system { NodeDownload::PackageManager } else { NodeDownload::Missing });
            return;
        }
        let mut use_private = private && (self.downloads.prefer_managed_node || !system || !manager);
        if let Some(package) = installing {
            let required = install_range(package);
            let ranges = parse_node_range(required).expect("valid registry engine range");
            let accepts = |v: &Version| ranges.iter().any(|r| r.matches(v));
            let current = if use_private { self.private_version(&node) } else { self.system_node().cloned() };
            if let Some(found) = current.filter(|v| !accepts(v)) {
                if private && !use_private && self.private_version(&node).as_ref().is_some_and(accepts) {
                    use_private = true;
                } else if unsupported(self.platform).is_none() && self.which("curl").is_some() {
                    self.node_download =
                        Some(NodeDownload::Upgrade { found: found.to_string(), required: required.into() });
                }
            }
        }
        if use_private {
            self.child_path =
                std::env::join_paths(std::iter::once(dir.to_owned()).chain(std::env::split_paths(&self.child_path)))
                    .unwrap_or_else(|_| self.child_path.clone());
            self.runtime_commands.insert("node".into(), node);
            self.runtime_commands.insert("npm".into(), npm);
        }
    }

    /// Starting a tool never depends on a successful version probe. Only switch a working
    /// setup when the installed package itself excludes it and accepts the IDE copy.
    pub(crate) fn node_for_package(&self, package: &Path) -> Option<PathBuf> {
        let system = self.which("node");
        let private = self.private_node();
        if !private.is_file() {
            return system;
        }
        if self.downloads.prefer_managed_node || system.is_none() {
            return Some(private);
        }
        let accepts_private = || {
            let bytes = std::fs::read(package.join("package.json")).ok()?;
            let json: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
            let ranges = parse_node_range(json["engines"]["node"].as_str()?)?;
            let accepts = |v: &Version| ranges.iter().any(|r| r.matches(v));
            Some(!accepts(&self.host_version(system.as_deref()?)?) && accepts(&self.private_version(&private)?))
        };
        if accepts_private() == Some(true) { Some(private) } else { system }
    }

    /// Only the IDE's own packages use the fallback. Leave explicit executables and project bins alone.
    pub fn configure_node_server(
        app_data: &Path,
        cfg: &mut ide_language::LanguageServerConfig,
        root: &Path,
        downloads: &ide_core::settings::ToolDownloadSettings,
    ) {
        let Some(spec) = registry::find(&cfg.name) else { return };
        let Method::Npm { packages } = spec.method else { return };
        let tools_root = crate::tools_dir(app_data);
        if cfg.pinned.is_some() || cfg.launch_error.is_some() {
            return;
        }
        let path = cfg.env.get("PATH").map(OsString::from).unwrap_or_else(|| ide_core::tool_path::search_path_in(root));
        let Some(exe) = ide_core::tool_path::find_command(&cfg.command, &path, root) else { return };
        if !exe.starts_with(&tools_root) {
            return;
        }
        let tools = Tools::with_paths(tools_root, path.clone(), Platform::current())
            .with_work_dir(Some(root.into()))
            .with_downloads(downloads.clone());
        let Some(modules) = exe.ancestors().find(|p| p.ends_with("node_modules")) else { return };
        let Some(node) = tools.node_for_package(&modules.join(crate::npm_name(packages[0]))) else {
            cfg.launch_error = Some("Download Node.js for IDE tools first.".into());
            return;
        };
        if node == tools.private_node()
            && let Ok(path) = std::env::join_paths(
                std::iter::once(node.parent().unwrap().to_owned()).chain(std::env::split_paths(&path)),
            )
        {
            cfg.env.insert("PATH".into(), path.to_string_lossy().into_owned());
        }
    }

    /// Run the managed CLI entry point directly so its lifecycle commands inherit the user's PATH.
    pub fn devcontainer_command(&self, cli: &Path) -> IdeResult<Command> {
        if cli.starts_with(self.root.join("node_modules")) {
            let package = self.root.join("node_modules/@devcontainers/cli");
            let node = self.node_for_package(&package).ok_or_else(|| IdeError::missing_tool(NAME))?;
            if node == self.private_node() {
                let mut cmd = Command::new(node);
                cmd.arg(crate::formatter::package_bin(&package, "devcontainer")?);
                return Ok(cmd);
            }
        }
        Ok(Command::new(cli))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pinned_lts_fits_every_install_hint() {
        let node = Version::parse(VERSION).unwrap();
        for tool in crate::TOOLS {
            if let Method::Npm { packages } = tool.method {
                let range = parse_node_range(install_range(packages[0])).unwrap();
                assert!(range.iter().any(|r| r.matches(&node)), "{}", tool.name);
            }
        }
    }

    #[test]
    fn supported_distributions_and_mirror_checksums() {
        for (os, label, ext) in
            [(Os::Mac, "darwin", "tar.xz"), (Os::Linux, "linux", "tar.xz"), (Os::Windows, "win", "zip")]
        {
            for (arch, cpu) in [(Arch::X64, "x64"), (Arch::Arm64, "arm64")] {
                let platform = Platform { os, arch };
                let file = format!("node-v{VERSION}-{label}-{cpu}.{ext}");
                let official = distribution(platform, None, false);
                assert_eq!(official.url, format!("https://nodejs.org/dist/v{VERSION}/{file}"));
                assert_eq!(
                    official.checksum_url.unwrap(),
                    format!("https://nodejs.org/dist/v{VERSION}/SHASUMS256.txt")
                );
                let mirrored = distribution(platform, Some("https://mirror.test/node/"), false);
                assert_eq!(mirrored.url, format!("https://mirror.test/node/v{VERSION}/{file}"));
                assert_eq!(mirrored.sha256.unwrap().len(), 64);
                if os == Os::Linux {
                    let minimal = distribution(platform, Some("https://mirror.test/node"), true);
                    assert_eq!(minimal.name, format!("node-v{VERSION}-linux-{cpu}.tar.gz"));
                    assert_eq!(minimal.sha256.unwrap().len(), 64);
                }
                let root = Path::new("App Data 语言");
                assert_eq!(
                    bin(root, os).join(platform.exe("node")),
                    root.join(if os == Os::Windows { "node.exe" } else { "bin/node" })
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_update_downloaded_before_the_pin_moved_still_installs() {
        let tmp = tempfile::tempdir().unwrap();
        let mut dl = distribution(Platform::current(), None, false);
        dl.name = dl.name.replace(VERSION, "24.23.0");
        dl.version = "24.23.0".into();
        let bin = tmp.path().join(dl.name.trim_end_matches(".tar.xz")).join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for exe in ["node", "npm"] {
            std::fs::write(bin.join(exe), "#!/bin/sh\necho v24.23.0\n").unwrap();
            crate::archive::make_executable(&bin.join(exe)).unwrap();
        }
        assert_eq!(staged(tmp.path(), &dl, Platform::current()).unwrap(), bin.parent().unwrap());
    }

    #[test]
    fn unsupported_hosts_get_a_reason_before_downloading() {
        assert!(platform_error("i686", "glibc 2.36").unwrap().contains("x64"));
        for libc in ["musl", "glibc 2.27"] {
            assert!(platform_error("x86_64", libc).unwrap().contains("glibc 2.28"));
        }
        assert_eq!(platform_error("aarch64", "glibc 2.28"), None);
    }
}
