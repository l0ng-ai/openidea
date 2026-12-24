//! `deno test`, `deno run` and `deno task` with coverage.
//!
//! `DENO_COVERAGE_DIR` makes `deno test` (Deno 2.3) and `deno run` (2.4) write raw V8 profiles,
//! also when a task starts them; `deno coverage` then turns the profiles into lcov.

use crate::plan::{ready, unsupported};
use crate::{CoveragePrepared, CoverageReportSpec};
use ide_run::{RunConfig, wrap};
use std::path::Path;

/// Why a run left no data, added to Deno's "No coverage files found".
pub(crate) const NO_DATA: &str = "`deno test` writes coverage since Deno 2.3 and `deno run` since 2.4. A `--coverage` option of the configuration or the task sends the data elsewhere: remove it.";

pub(crate) fn prepare(root: &Path, config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    if !matches!(config.args.first().map(String::as_str), Some("test" | "run" | "task")) {
        return unsupported("Deno coverage runs `deno test`, `deno run` and `deno task` configurations.");
    }
    let profiles = out.join("deno").to_string_lossy().into_owned();
    let lcov = out.join("lcov.info");
    let mut launch = config.clone();
    launch.env.insert("DENO_COVERAGE_DIR".into(), profiles.clone());
    let mut env = config.env.clone();
    // The export reads the transpiled sources from the cache of the run, which an env file can move.
    if let Some(cache) = ide_run::resolved_env(root, config).ok().and_then(|mut env| env.remove("DENO_DIR")) {
        env.insert("DENO_DIR".into(), cache);
    }
    // Deno colours its errors even when they go to a pipe.
    env.insert("NO_COLOR".into(), "1".into());
    let mut program = wrap::resolve(&config.command, config, dir);
    if program.components().count() > 1 {
        // Windows resolves a relative program against the IDE's directory.
        program = dir.join(program);
    }
    let report = CoverageReportSpec::Exported {
        runner: "deno coverage".into(),
        argv: vec![
            program.to_string_lossy().into_owned(),
            "coverage".into(),
            "--lcov".into(),
            format!("--output={}", lcov.to_string_lossy()),
            profiles,
        ],
        cwd: dir.into(),
        env,
        lcov: lcov.into(),
    };
    ready("deno coverage", &launch, launch.command.clone(), launch.args.clone(), report)
}

#[cfg(test)]
mod tests {
    use crate::{CoveragePrepared, CoverageReportSpec, CoverageSuite, collect, prepare};
    use ide_run::RunConfig;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    fn config(args: &[&str]) -> RunConfig {
        serde_json::from_value(serde_json::json!({
            "id": "t", "name": "t", "kind": "deno", "command": "deno", "args": args,
            "env": { "APP_ENV": "test" }, "detected": true, "isTest": true,
        }))
        .unwrap()
    }

    #[test]
    fn the_command_stays_and_the_environment_names_the_profile_directory() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("out dir");
        for args in
            [&["test", "-A", "math_test.ts"][..], &["run", "main.ts", "--coverage"], &["task", "test", "math_test.ts"]]
        {
            let mut original = config(args);
            original.cwd = Some("app".into());
            let CoveragePrepared::Ready { launch, report, .. } = prepare(root.path(), &original, &out) else {
                panic!("not ready: {args:?}")
            };
            let profiles = out.join("deno").to_string_lossy().into_owned();
            let mut expected = original;
            expected.env.insert("DENO_COVERAGE_DIR".into(), profiles.clone());
            assert_eq!(*launch, expected);
            let CoverageReportSpec::Exported { argv, cwd, env, lcov, .. } = report else { panic!("{report:?}") };
            assert_eq!(ide_run::wrap::program_name(&argv[0]), "deno");
            assert_eq!(argv[1..3], ["coverage", "--lcov"]);
            assert_eq!(argv[3..], [format!("--output={}", lcov.0.display()), profiles]);
            assert_eq!((cwd.0, env["APP_ENV"].as_str()), (root.path().join("app"), "test"));
        }
    }

    #[test]
    fn the_export_finds_deno_and_its_cache_like_the_run() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let name = if cfg!(windows) { "deno.exe" } else { "deno" };
        let program = root.join("bin").join(name);
        std::fs::create_dir(root.join("bin")).unwrap();
        std::fs::write(&program, "").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        std::fs::write(root.join(".env"), "DENO_DIR=.cache\nTOKEN=secret\n").unwrap();
        let mut config = config(&["test"]);
        config.env.insert("PATH".into(), root.join("bin").to_string_lossy().into_owned());
        config.extras.env_files = vec![".env".into()];
        let CoveragePrepared::Ready { report: CoverageReportSpec::Exported { argv, env, .. }, .. } =
            prepare(root, &config, &root.join("out"))
        else {
            panic!("not ready")
        };
        assert_eq!(Path::new(&argv[0]), program);
        assert_eq!(env["DENO_DIR"], ".cache");
        assert!(!env.contains_key("TOKEN"));

        config.command = "bin/deno".into();
        let CoveragePrepared::Ready { report: CoverageReportSpec::Exported { argv, .. }, .. } =
            prepare(root, &config, &root.join("out"))
        else {
            panic!("not ready")
        };
        assert_eq!(Path::new(&argv[0]), root.join("bin/deno"));
    }

    #[test]
    fn other_deno_commands_are_unsupported() {
        let root = tempfile::tempdir().unwrap();
        for args in [&["bench"][..], &["serve", "main.ts"], &["fmt"], &[]] {
            let plan = prepare(root.path(), &config(args), root.path());
            assert!(matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains("`deno test`")));
        }
    }

    /// Prepares, runs and collects with the real Deno; none when this machine has no Deno 2.4.
    fn cover(root: &Path, args: &[&str]) -> Option<ide_core::IdeResult<CoverageSuite>> {
        let version = Command::new("deno").arg("--version").output().ok()?;
        let version = String::from_utf8_lossy(&version.stdout).into_owned();
        let mut numbers = version.strip_prefix("deno ")?.split('.').map(|n| n.parse::<u32>().unwrap_or(0));
        if (numbers.next()?, numbers.next()?) < (2, 4) {
            return None;
        }
        let out = root.join("out dir").join(args.join("-"));
        std::fs::create_dir_all(&out).unwrap();
        let CoveragePrepared::Ready { launch, report, .. } = prepare(root, &config(args), &out) else {
            panic!("not ready: {args:?}")
        };
        Command::new(&launch.command).args(&launch.args).envs(&launch.env).current_dir(root).output().unwrap();
        Some(collect(&report))
    }

    #[test]
    fn real_runs_are_covered() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let write = |name: &str, text: &str| std::fs::write(root.join(name), text).unwrap();
        // Missed thresholds make `deno coverage` exit with 1 after it wrote the report.
        write(
            "deno.json",
            r#"{ "tasks": { "test": "deno test", "none": "echo hi", "own": "deno test --coverage=own" }, "coverage": { "thresholds": { "lines": 100 } } }"#,
        );
        write("sign.ts", "export function sign(n: number) {\n  if (n > 0) {\n    return 1;\n  }\n  return -1;\n}\n");
        write(
            "sign_test.ts",
            "import { sign } from \"./sign.ts\";\nDeno.test(\"positive\", () => {\n  sign(2);\n  throw new Error(\"fails\");\n});\n",
        );
        write("main.ts", "import { sign } from \"./sign.ts\";\nsign(3);\n");
        let summary = |suite: &CoverageSuite| -> Vec<(PathBuf, Vec<u32>)> {
            let missed = |f: &crate::FileCoverage| f.lines.iter().filter(|l| l.hits == 0).map(|l| l.line).collect();
            suite.files.iter().map(|f| (f.path.0.clone(), missed(f))).collect()
        };
        let sign = (root.join("sign.ts"), vec![4]);
        // Even with a failing test; test files are not part of the report.
        for args in [&["test"][..], &["task", "test"]] {
            let Some(suite) = cover(&root, args) else { return };
            let suite = suite.unwrap();
            assert_eq!((suite.runner.as_str(), suite.has_branches), ("deno coverage", true));
            assert_eq!(summary(&suite), std::slice::from_ref(&sign), "{args:?}");
        }
        let suite = cover(&root, &["run", "main.ts"]).unwrap().unwrap();
        assert_eq!(summary(&suite), [(root.join("main.ts"), vec![]), sign]);
        // The export reads the transpiled sources from Deno's cache; without them it leaves an empty file.
        let mut config = config(&["run", "main.ts"]);
        let out = root.join("out dir/cache");
        config.env.insert("DENO_DIR".into(), root.join("cache").to_string_lossy().into_owned());
        std::fs::create_dir_all(&out).unwrap();
        let CoveragePrepared::Ready { launch, report, .. } = prepare(&root, &config, &out) else { panic!() };
        Command::new(&launch.command).args(&launch.args).envs(&launch.env).current_dir(&root).output().unwrap();
        std::fs::remove_dir_all(root.join("cache")).unwrap();
        let error = collect(&report).unwrap_err();
        assert!(error.message.contains("No covered files included in the report"), "{}", error.message);
        // A task that runs no Deno program, and one with a directory of its own.
        for task in ["none", "own"] {
            let error = cover(&root, &["task", task]).unwrap().unwrap_err();
            let text = "exporting the coverage data failed: error: No coverage files found. `deno test` writes";
            assert!(error.message.starts_with(text), "{}", error.message);
        }
    }
}
