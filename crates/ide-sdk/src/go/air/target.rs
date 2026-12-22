use ide_core::project_roots::resolve;
use ide_run::{RunConfig, go, import::split_args, wrap};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn local_target(dir: &Path, arg: &str, directory: bool) -> Option<PathBuf> {
    let path = Path::new(arg);
    if arg.is_empty() || arg.contains("...") {
        return None;
    }
    if directory || path.is_absolute() || path.starts_with(".") || path.starts_with("..") || arg.ends_with(".go") {
        return Some(resolve(dir, path));
    }
    let (name, root) = wrap::go_module(dir)?;
    if name.is_empty() {
        return None;
    }
    Some(resolve(&root, path.strip_prefix(name).ok()?))
}

// Only infer a target for a single, literal Go build. Leave Makefiles and shell scripts to Air.
fn build_targets(file: &Path, cwd: &Path) -> Option<Vec<PathBuf>> {
    let doc: toml::Table = std::fs::read_to_string(file).ok()?.parse().ok()?;
    let build = doc.get("build");
    let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let sections = [build.and_then(|b| b.get(platform)), build];
    let Some(command) = sections.into_iter().flatten().find_map(|b| b.get("cmd")) else {
        // A custom launcher without a build command need not run the default package.
        let custom = ["pre_cmd", "full_bin", "entrypoint", "bin"];
        if sections.into_iter().flatten().any(|b| custom.iter().any(|key| b.get(*key).is_some())) {
            return None;
        }
        return Some(vec![resolve(cwd, Path::new("."))]);
    };
    let cmd = command.as_str()?;
    if cmd.contains([';', '&', '|', '`', '$', '<', '>', '*', '?', '#', '\n', '\r']) {
        return None;
    }
    let words = if cfg!(windows) { split_args(&cmd.replace('\\', "/")) } else { split_args(cmd) };
    let [exe, op, args @ ..] = words.as_slice() else { return None };
    if wrap::program_name(exe) != "go" || op != "build" {
        return None;
    }
    // Go only accepts a directory change as the first flag after the subcommand.
    let (cwd, args) = match args {
        [flag, dir, rest @ ..] if matches!(flag.as_str(), "-C" | "--C") => (resolve(cwd, Path::new(dir)), rest),
        [flag, rest @ ..] if let Some(dir) = flag.strip_prefix("-C=").or_else(|| flag.strip_prefix("--C=")) => {
            (resolve(cwd, Path::new(dir)), rest)
        }
        _ => (cwd.to_owned(), args),
    };
    let cwd = cwd.as_path();
    let mut flags = go::BuildFlags::default();
    go::parse_flags(args, &mut flags);
    if flags.dry_run || flags.overrides_launch {
        return None;
    }
    match &args[flags.target_index..] {
        [] => Some(vec![resolve(cwd, Path::new("."))]),
        [target] => Some(vec![local_target(cwd, target, false)?]),
        files if files.iter().all(|arg| arg.ends_with(".go")) => {
            Some(files.iter().map(|arg| resolve(cwd, Path::new(arg))).collect())
        }
        _ => None,
    }
}

pub(super) fn mismatches(file: &Path, cwd: &Path, module: &Path, config: &RunConfig, flags: &go::BuildFlags) -> bool {
    if flags.overrides_launch {
        return false;
    }
    let params = &config.extras.params;
    let directory = params.contains_key("goKind") && params.get("scope").is_some_and(|s| s == "directory");
    let args = &config.args[1 + flags.target_index..];
    let Some(arg) = params.get("target").filter(|_| directory).or_else(|| args.first()) else { return false };
    let Some(selected) = local_target(module, arg, directory) else { return false };
    let Some(targets) = build_targets(file, cwd) else { return false };
    let source = !directory && arg.ends_with(".go");
    let Some(first) = targets.first() else { return false };
    match (source, first.extension().is_some_and(|ext| ext == "go")) {
        (true, false) => selected.parent() != Some(first.as_path()),
        (false, true) => targets.iter().any(|built| built.parent() != Some(selected.as_path())),
        (true, true) => {
            // Extra helpers are fine, but two different programs can share a helper file.
            let selected: HashSet<_> =
                args.iter().take_while(|a| a.ends_with(".go")).map(|a| resolve(module, Path::new(a))).collect();
            let built: HashSet<_> = targets.into_iter().collect();
            !selected.is_subset(&built) && !built.is_subset(&selected)
        }
        (false, false) => selected != *first,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conflict(toml: &str, args: &[&str], scope: &str) -> bool {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let file = root.join(".air.toml");
        std::fs::write(&file, toml).unwrap();
        std::fs::write(root.join("go.mod"), "module example.org/app\n").unwrap();
        let mut config: RunConfig = serde_json::from_value(serde_json::json!({
            "id":"go:run", "name":"go", "kind":"go", "command":"go", "args":args,
            "env":{}, "detected":false, "isTest":false
        }))
        .unwrap();
        if args[0] == "build" {
            config.extras.params.insert("goKind".into(), "build".into());
            config.extras.params.insert("scope".into(), scope.into());
            config.extras.params.insert("target".into(), args[1].into());
        }
        let mut flags = go::BuildFlags::default();
        go::parse_flags(&config.args[1..], &mut flags);
        mismatches(&file, root, root, &config, &flags)
    }

    #[test]
    fn a_shared_build_of_api_must_not_launch_for_worker() {
        let api = r#"[build]
cmd = "go build -tags dev -o './tmp/my api' './cmd/api'""#;
        assert!(conflict(api, &["run", "-tags", "demo", "./cmd/worker", "./cmd/api"], ""));
        assert!(conflict(api, &["build", "cmd/worker"], "directory"));
        assert!(conflict(api, &["build", "cmd/worker/main.go"], "file"));
        assert!(conflict(api, &["build", "example.org/app/cmd/worker"], "package"));
        assert!(!conflict(api, &["run", "./cmd/api", "./cmd/worker"], ""));
        assert!(!conflict(api, &["run", "./cmd/api/main.go"], ""));
        assert!(!conflict(api, &["build", "example.org/app/cmd/api"], "package"));
        let file = "[build]\ncmd='go build ./cmd/api/main.go'";
        assert!(conflict(file, &["run", "./cmd/api/tool.go"], ""));
        assert!(!conflict(file, &["run", "./cmd/api/helper.go", "./cmd/api/main.go"], ""));
        let files = "[build]\ncmd='go build -o ./tmp/api ./cmd/api/main.go ./cmd/api/routes.go'";
        assert!(conflict(files, &["run", "./cmd/worker"], ""));
        assert!(conflict(files, &["run", "./cmd/api/tool.go"], ""));
        assert!(conflict(files, &["run", "./cmd/api/tool.go", "./cmd/api/routes.go"], ""));
        assert!(!conflict(files, &["run", "./cmd/api/routes.go", "./cmd/api/main.go"], ""));
        assert!(!conflict(files, &["run", "./cmd/api/main.go"], ""));
        assert!(!conflict(files, &["run", "./cmd/api"], ""));
        for change in ["-C ./cmd/api", "-C=./cmd/api"] {
            let config = format!("[build]\ncmd='go build {change} -o ../../tmp/main .'");
            assert!(conflict(&config, &["run", "./cmd/worker"], ""));
            assert!(!conflict(&config, &["run", "./cmd/api"], ""));
        }
    }

    #[test]
    fn distinguishes_the_default_build_from_overrides_and_unresolved_commands() {
        let worker = ["run", "./cmd/worker"];
        assert!(conflict("root = '.'", &worker, ""));
        assert!(!conflict("root = '.'", &["run", "."], ""));
        let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
        let matching = format!("[build]\ncmd='go build .'\n[build.{platform}]\ncmd='go build ./cmd/worker'");
        assert!(!conflict(&matching, &worker, ""));
        for cmd in ["make api", "go build ./cmd/api && echo ok", "go build ./...", "go build example.org/other"] {
            assert!(!conflict(&format!("[build]\ncmd='{cmd}'"), &worker, ""), "{cmd}");
        }
        assert!(!conflict("[build]\nfull_bin='run.sh'", &worker, ""));
    }
}
