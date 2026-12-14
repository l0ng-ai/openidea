use ide_core::{IdeError, IdeResult};
use semver::{Comparator, Op, Version, VersionReq};
use serde_json::Value;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub(crate) fn prepare(
    name: &str,
    program: &mut PathBuf,
    args: &mut Vec<String>,
    env: &mut Vec<(String, String)>,
    cwd: &Path,
) -> IdeResult<()> {
    if !program.is_absolute() {
        return Ok(());
    }
    #[cfg(windows)]
    if let Some(resolved) = ide_core::process::resolve_mise_program(program, cwd, env, None) {
        *program = resolved;
    }
    let Some(package) = package_bin(program) else { return Ok(()) };
    let Some(requirements) = parse_range(&package.range) else { return Ok(()) };
    let matches = |version: &Version| requirements.iter().any(|range| range.matches(version));
    let path_key = |key: &str| key == "PATH" || cfg!(windows) && key.eq_ignore_ascii_case("PATH");
    let path = env.iter().rev().find(|(key, _)| path_key(key)).map(|(_, value)| value.as_str());
    let path = path.map(Into::into).or_else(|| ide_core::process::host_var_os_in(cwd, "PATH")).unwrap_or_default();
    let interpreter = if cfg!(windows) { "node.exe" } else { "node" };
    let node_on_path = ide_core::tool_path::find_command(interpreter, &path, cwd);
    let version_of = |node: &Path| {
        let version = ide_sdk::node_version(node, Some(cwd), env)?;
        Version::parse(&version).ok()
    };
    let current = node_on_path.as_deref().and_then(&version_of);
    let adjacent = program.with_file_name("node.exe");
    let adjacent = (package.shim && adjacent.is_file()).then_some(adjacent);
    let node = if let Some(node) = node_on_path.as_ref().filter(|_| current.as_ref().is_some_and(matches)) {
        if adjacent.as_deref().is_none_or(|node| version_of(node).as_ref().is_some_and(matches)) {
            return Ok(());
        }
        node.clone()
    } else {
        let discovery_path = std::env::join_paths(std::env::split_paths(&path).map(|part| cwd.join(part)))
            .unwrap_or_else(|_| path.clone());
        let discovered = ide_sdk::detect_node(Some(&discovery_path));
        newest_satisfying(&discovered, matches)
            .ok_or_else(|| {
                let found = current.as_ref().map_or_else(
                    || {
                        if node_on_path.is_some() {
                            "found an unknown version on PATH"
                        } else {
                            "Node.js was not found on PATH"
                        }
                        .into()
                    },
                    |version| format!("found {version} on PATH"),
                );
                IdeError::unavailable(format!(
                    "{name} needs Node.js {}, {found}; no compatible installation found",
                    package.range
                ))
            })?
            .to_path_buf()
    };

    let dir = node.parent().ok_or_else(|| IdeError::invalid("Node.js executable has no directory"))?;
    let path = std::env::join_paths(
        std::iter::once(dir.to_path_buf())
            .chain(std::env::split_paths(&path).filter(|part| !part.as_os_str().is_empty() && part != dir)),
    )
    .map_err(|error| IdeError::invalid(format!("Could not set PATH for {name}: {error}")))?;
    let path =
        path.into_string().map_err(|_| IdeError::invalid(format!("Could not set PATH for {name}: invalid text")))?;
    env.retain(|(key, _)| !path_key(key));
    env.push(("PATH".into(), path));

    if package.shim {
        let mut prefix = package.node_args;
        prefix.push(package.entry.to_string_lossy().into_owned());
        args.splice(0..0, prefix);
        *program = node;
    }
    Ok(())
}

fn newest_satisfying(sdks: &[ide_sdk::Sdk], matches: impl Fn(&Version) -> bool) -> Option<&Path> {
    sdks.iter()
        .filter_map(|sdk| {
            let version = Version::parse(sdk.version.as_deref()?).ok()?;
            matches(&version).then_some((version, sdk.path.as_ref()))
        })
        .max_by(|(left, _), (right, _)| left.cmp_precedence(right))
        .map(|(_, path)| path)
}

struct PackageBin {
    entry: PathBuf,
    range: String,
    shim: bool,
    node_args: Vec<String>,
}

fn package_bin(program: &Path) -> Option<PackageBin> {
    if !program.is_file() {
        return None;
    }
    let file = fs::File::open(program).ok()?;
    let shim = program.extension().and_then(OsStr::to_str).is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"));
    let mut bytes = Vec::new();
    file.take(if shim { 16 * 1024 } else { 256 }).read_to_end(&mut bytes).ok()?;
    if shim {
        let text = String::from_utf8_lossy(&bytes);
        let bin = program.file_stem()?.to_str()?;
        let dir = program.parent()?;
        let (target, node_args) = cmd_shim_invocation(&text)?;
        return manifest_for(&dir.join(target), Some(bin), true, node_args);
    }
    let shebang = std::str::from_utf8(bytes.split(|byte| *byte == b'\n').next()?).ok()?;
    let mut words = shebang.strip_prefix("#!")?.split_whitespace();
    if !words.next().is_some_and(|word| word.ends_with("/env")) {
        return None;
    }
    let interpreter = words.next()?;
    if (if interpreter == "-S" { words.next()? } else { interpreter }) != "node" {
        return None;
    }
    manifest_for(program, None, false, Vec::new())
}

fn cmd_shim_invocation(text: &str) -> Option<(PathBuf, Vec<String>)> {
    let lower = text.to_ascii_lowercase();
    if !lower.contains("set \"_prog=node\"") || !lower.contains("if exist \"%dp0%\\node.exe\"") {
        return None;
    }
    let (_, launch) = text.rsplit_once("\"%_prog%\"")?;
    let (flags, target) = launch.split_once('"')?;
    let (target, tail) = target.split_once('"')?;
    let target = target.strip_prefix("%dp0%\\")?.replace('\\', "/");
    let target = PathBuf::from(target);
    let literal_flags = flags.split_whitespace().all(|flag| {
        flag.starts_with('-') && flag.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.=/,:".contains(&byte))
    });
    if tail.trim() != "%*" || target.has_root() || !literal_flags {
        return None;
    }
    Some((target, flags.split_whitespace().map(str::to_owned).collect()))
}

fn manifest_for(entry: &Path, bin: Option<&str>, shim: bool, node_args: Vec<String>) -> Option<PackageBin> {
    let entry = dunce::canonicalize(entry).ok()?;
    if !entry.is_file() {
        return None;
    }
    for dir in entry.ancestors().skip(1).take_while(|dir| dir.file_name() != Some(OsStr::new("node_modules"))) {
        let path = dir.join("package.json");
        if !path.is_file() {
            continue;
        }
        let Ok(bytes) = fs::read(path) else { continue };
        let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else { continue };
        let owns = |path: &Value| {
            path.as_str().and_then(|path| dunce::canonicalize(dir.join(path)).ok()).as_ref() == Some(&entry)
        };
        let declared = match &manifest["bin"] {
            Value::Object(bins) => {
                bins.iter().any(|(key, value)| bin.is_none_or(|bin| key.eq_ignore_ascii_case(bin)) && owns(value))
            }
            value => {
                bin.is_none_or(|bin| {
                    manifest["name"]
                        .as_str()
                        .is_some_and(|name| name.rsplit('/').next().is_some_and(|base| base.eq_ignore_ascii_case(bin)))
                }) && owns(value)
            }
        };
        if declared {
            let range = manifest["engines"]["node"].as_str()?.to_owned();
            return Some(PackageBin { entry, range, shim, node_args });
        }
    }
    None
}

fn parse_range(text: &str) -> Option<Vec<VersionReq>> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_engine_ranges_match_node_versions() {
        for (range, version, expected) in [
            (">=20", "16.20.2", false),
            (">=20", "20.0.0", true),
            ("^18.17 || >=20", "18.19.0", true),
            ("^18.17 || >=20", "19.9.0", false),
            ("^18.17 || >=20", "20.0.0-rc.1", false),
            (">=20.0.0-rc.1 <21", "20.0.0-rc.2", true),
            ("> 20 <= 22.1", "20.99.0", false),
            ("> 20 <= 22.1", "22.1.5", true),
            ("> 20 <= 22.1", "22.2.0", false),
            ("~20.4", "20.4.8", true),
            ("~20.4", "20.5.0", false),
            ("^0.2.3", "0.3.0", false),
            ("^0.0.x", "0.0.9", true),
            ("18.x || 20.2.*", "20.2.1", true),
            ("18.x || 20.2.*", "20.3.0", false),
            ("20.1", "20.2.0", false),
            ("18 - 20.2", "20.2.7", true),
            ("18 - 20.2", "20.3.0", false),
            ("=v20.0.0", "20.0.0+custom", true),
            ("*", "21.0.0-beta.1", false),
            ("", "21.0.0", true),
        ] {
            let requirements = parse_range(range).unwrap();
            let parsed = Version::parse(version).unwrap();
            assert_eq!(requirements.iter().any(|req| req.matches(&parsed)), expected, "{version} in {range}");
        }
        for malformed in ["next", ">=", "20.1.2.3", "20 || <bogus"] {
            assert!(parse_range(malformed).is_none(), "{malformed}");
        }
    }

    #[test]
    fn picks_the_newest_satisfying_sdk_without_relying_on_discovery_order() {
        let sdk = |version: &str| ide_sdk::Sdk {
            path: PathBuf::from(version).join("node").into(),
            name: version.into(),
            version: Some(version.into()),
            source: "nvm".into(),
            home: None,
            extra: None,
        };
        let sdks = ["25.0.0", "22.9.0", "22.10.0", "16.20.2", "22.11.0-beta.1", "20.5.0", "invalid"].map(sdk);
        let requirements = parse_range(">=20 <23").unwrap();
        let chosen = newest_satisfying(&sdks, |version| requirements[0].matches(version));
        assert_eq!(chosen, Some(sdks[2].path.as_ref()));
    }

    #[test]
    fn reads_the_package_owned_by_a_global_or_local_windows_npm_shim() {
        let temp = tempfile::tempdir().unwrap();
        let modules = temp.path().join("node_modules");
        let package = modules.join("@qoder-ai/qodercli");
        fs::create_dir_all(package.join("bundle")).unwrap();
        fs::write(package.join("bundle/cli.js"), "#!/usr/bin/env node\n").unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"@qoder-ai/qodercli","bin":{"qodercli":"bundle/cli.js"},"engines":{"node":">=20"}}"#,
        )
        .unwrap();
        let local = modules.join(".bin");
        fs::create_dir(&local).unwrap();
        for (dir, relative) in
            [(temp.path(), r"node_modules\@qoder-ai\qodercli"), (local.as_path(), r"..\@qoder-ai\qodercli")]
        {
            let launcher = dir.join("qodercli.cmd");
            let shim = format!(
                "IF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\n\"%_prog%\" --no-warnings \"%dp0%\\{relative}\\bundle\\cli.js\" %*\r\n"
            );
            fs::write(&launcher, &shim).unwrap();
            let resolved = package_bin(&launcher).unwrap();
            assert_eq!(resolved.range, ">=20");
            assert_eq!(resolved.entry, dunce::canonicalize(package.join("bundle/cli.js")).unwrap());
            assert_eq!(resolved.node_args, ["--no-warnings"]);
            fs::write(&launcher, shim.replace("%*", "fixed-arg %*")).unwrap();
            assert!(package_bin(&launcher).is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn launches_the_agent_with_a_process_local_path_and_preserves_arguments() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::process::Command;

        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let old = root.join("node 16");
        let new = root.join("node 22");
        let newest = root.join("node 22.10");
        let package = root.join("lib/node_modules/@qoder-ai/qodercli");
        fs::create_dir_all(&package).unwrap();
        let entry = package.join("cli.js");
        fs::write(
            package.join("package.json"),
            r#"{"name":"@qoder-ai/qodercli","bin":{"qodercli":"cli.js"},"engines":{"node":">=22.9.716 <22.11.0"}}"#,
        )
        .unwrap();
        fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        fs::set_permissions(&entry, fs::Permissions::from_mode(0o755)).unwrap();
        for (dir, version) in [(&old, "16.20.2"), (&new, "22.9.716"), (&newest, "22.10.716")] {
            fs::create_dir(dir).unwrap();
            let executable = dir.join("node");
            fs::write(&executable, format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo v{version}; else printf '%s\\n' v{version} \"$PATH\" \"$@\"; fi\n")).unwrap();
            fs::set_permissions(executable, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let launcher = old.join("qodercli");
        symlink(&entry, &launcher).unwrap();
        let path_before = std::env::var_os("PATH");
        let explicit = std::env::join_paths([&old, &new, &newest]).unwrap().into_string().unwrap();
        let mut spec = crate::provider::builtin_spec("qoder").unwrap();
        spec.env = vec![("PATH".into(), explicit.clone()), ("KEEP".into(), "value".into())];
        let session = spec.clone().resolve_for_launch(&root).prepare_node(&root).unwrap();
        let login = spec.login_launch(&root, None).unwrap();
        assert_eq!(spec.env[0].1, explicit);
        assert_eq!(std::env::var_os("PATH"), path_before);
        for (program, args, env, expected_arg) in [
            (PathBuf::from(session.command), session.args, session.env, "--acp"),
            (login.program, login.args, login.env.into_iter().collect(), "login"),
        ] {
            assert_eq!(program, launcher);
            assert_eq!(args, [expected_arg]);
            assert!(env.iter().any(|(key, value)| key == "KEEP" && value == "value"));
            let output = Command::new(&program).args(&args).envs(env).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            let output = String::from_utf8(output.stdout).unwrap();
            let lines: Vec<_> = output.lines().collect();
            let paths: Vec<_> = std::env::split_paths(lines[1]).collect();
            assert_eq!(paths, [newest.clone(), old.clone(), new.clone()]);
            assert_eq!(lines[2], launcher.to_str().unwrap());
            assert_eq!(lines[3], expected_arg);
            assert_eq!(lines[0], "v22.10.716");
        }

        let compatible = std::env::join_paths([&new, &old, &newest]).unwrap().into_string().unwrap();
        spec.command = launcher.to_string_lossy().into_owned();
        spec.env[0].1 = compatible.clone();
        let launch = spec.resolve_for_launch(&root).prepare_node(&root).unwrap();
        assert_eq!(launch.env[0].1, compatible);
    }

    #[cfg(unix)]
    #[test]
    fn replaces_an_npm_shim_that_would_use_its_adjacent_node() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let package = root.join("node_modules/@qoder-ai/qodercli");
        let good = root.join("Node 22");
        fs::create_dir_all(&package).unwrap();
        fs::create_dir(&good).unwrap();
        let entry = package.join("cli.js");
        fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"@qoder-ai/qodercli","bin":{"qodercli":"cli.js"},"engines":{"node":">=20"}}"#,
        )
        .unwrap();
        for (node, version) in [(root.join("node.exe"), "16.20.2"), (good.join("node"), "22.20.0")] {
            fs::write(&node, format!("#!/bin/sh\necho v{version}\n")).unwrap();
            fs::set_permissions(node, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut program = root.join("qodercli.cmd");
        fs::write(&program, "IF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\n\"%_prog%\" --no-warnings \"%dp0%\\node_modules\\@qoder-ai\\qodercli\\cli.js\" %*\r\n").unwrap();
        let mut env = vec![("PATH".into(), good.to_string_lossy().into_owned())];
        let mut args = vec!["login".into()];
        prepare("Qoder", &mut program, &mut args, &mut env, &root).unwrap();
        assert_eq!(program, good.join("node"));
        assert_eq!(args, ["--no-warnings", entry.to_str().unwrap(), "login"]);
    }
}
