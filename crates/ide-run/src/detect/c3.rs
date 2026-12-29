//! C3 projects (`project.json`, falling back to `project.json5`): each `executable` target gets a
//! `c3c build <target>` configuration and a CodeLLDB-debuggable configuration for its output binary
//! that builds the target before launch. Libraries, tests and benchmarks get no run configuration.

use super::{ConfigExt, config, read};
use crate::{BeforeLaunchTask, RunConfig};
use serde_json::Value;
use std::path::Path;

pub(super) fn detect(dir: &Path, out: &mut Vec<RunConfig>) {
    let Some(text) = ["project.json", "project.json5"].into_iter().find_map(|name| read(&dir.join(name))) else {
        return;
    };
    detect_text(&text, out);
}

fn detect_text(text: &str, out: &mut Vec<RunConfig>) {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&ide_core::jsonc::strip(text)) else { return };
    let Some(Value::Object(targets)) = root.get("targets") else { return };
    let root_output = root.get("output").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("build");
    let mut names: Vec<&str> = targets.keys().map(String::as_str).collect();
    names.sort_unstable();
    for name in names {
        if name.is_empty() {
            continue;
        }
        let Some(target) = targets.get(name).and_then(Value::as_object) else { continue };
        if target.get("type").and_then(Value::as_str) != Some("executable") {
            continue;
        }
        let build_id = format!("c3:build:{name}");
        out.push(config(&build_id, format!("c3c build {name}"), "c3", "c3c", &["build", name]));
        let output = target.get("output").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(root_output);
        let stem = target.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(name);
        let extension = target.get("extension").and_then(Value::as_str);
        let command = binary_command(output, stem, extension, cfg!(windows));
        let mut c = config(format!("c3:{name}"), name, "c3-application", &command, &[]).debug("codelldb");
        c.extras.before_launch.push(BeforeLaunchTask { kind: "run".into(), target: build_id, ..Default::default() });
        out.push(c);
    }
}

/// Binary path relative to the project directory (with a directory part so it resolves against cwd).
/// `c3c` concatenates `extension` verbatim and otherwise uses `.exe` on Windows, nothing elsewhere.
fn binary_command(output: &str, stem: &str, extension: Option<&str>, windows: bool) -> String {
    let ext = extension.map(str::to_owned).unwrap_or_else(|| if windows { ".exe".into() } else { String::new() });
    let normalized = output.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let rel = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let file = format!("{stem}{ext}");
    if windows {
        if rel.is_empty() || rel == "." { format!(".\\{file}") } else { format!("{}\\{file}", rel.replace('/', "\\")) }
    } else if rel.is_empty() || rel == "." {
        format!("./{file}")
    } else if rel.starts_with('/') {
        format!("{rel}/{file}")
    } else {
        format!("./{rel}/{file}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn executable_targets_produce_build_and_debuggable_run_configs() {
        let text = r#"{
            // c3c init writes comments and trailing commas
            "langrev": "1",
            /* https://example.com is not a comment start inside a string */
            "version": "0.1.0",
            "output": "build",
            "targets": {
                "zeta": { "type": "executable", },
                "alpha": {
                    "type": "executable",
                    "output": "out/bin",
                    "name": "alpha-cli",
                    "extension": ".custom",
                },
                "lib": { "type": "static-lib" },
                "dll": { "type": "dynamic-lib" },
                "unit": { "type": "test" },
                "bench": { "type": "benchmark" },
                "prep": { "type": "prepare" },
                "notype": {},
            },
        }"#;
        let mut out = Vec::new();
        detect_text(text, &mut out);
        let ids: Vec<&str> = out.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["c3:build:alpha", "c3:alpha", "c3:build:zeta", "c3:zeta"]);

        let build = &out[0];
        assert_eq!(build.kind, "c3");
        assert_eq!(build.command, "c3c");
        assert_eq!(build.args, ["build", "alpha"]);
        assert_eq!(build.debug_adapter, None);
        assert_eq!(build.cwd, None);
        assert!(build.extras.before_launch.is_empty());

        let run = &out[1];
        assert_eq!(run.kind, "c3-application");
        assert_eq!(run.name, "alpha");
        assert_eq!(run.debug_adapter.as_deref(), Some("codelldb"));
        assert!(run.cwd.is_none());
        let expected = binary_command("out/bin", "alpha-cli", Some(".custom"), cfg!(windows));
        assert_eq!(run.command, expected);
        assert_eq!(run.extras.before_launch.len(), 1);
        assert_eq!(run.extras.before_launch[0].kind, "run");
        assert_eq!(run.extras.before_launch[0].target, "c3:build:alpha");
        assert!(out.iter().any(|c| c.id == run.extras.before_launch[0].target));
    }

    #[test]
    fn root_output_and_defaults_apply_when_target_does_not_override() {
        let text = r#"{
            "output": "dist",
            "targets": {
                "app": { "type": "executable" },
                "custom": { "type": "executable", "output": "dist/bin" },
            }
        }"#;
        let mut out = Vec::new();
        detect_text(text, &mut out);
        let app = out.iter().find(|c| c.id == "c3:app").unwrap();
        let custom = out.iter().find(|c| c.id == "c3:custom").unwrap();
        let suffix = if cfg!(windows) { "app.exe" } else { "app" };
        assert_eq!(app.command, binary_command("dist", "app", None, cfg!(windows)));
        assert!(app.command.ends_with(suffix));
        assert_eq!(custom.command, binary_command("dist/bin", "custom", None, cfg!(windows)));
    }

    #[test]
    fn malformed_project_files_contribute_nothing() {
        for text in ["{ not json", "[]", r#"{"targets": []}"#, r#"{"targets": null}"#, ""] {
            let mut out = Vec::new();
            detect_text(text, &mut out);
            assert!(out.is_empty(), "{text}");
        }
    }

    #[test]
    fn binary_paths_follow_c3c_output_and_extension_rules() {
        assert_eq!(binary_command("build", "app", None, false), "./build/app");
        assert_eq!(binary_command("build", "app", None, true), "build\\app.exe");
        assert_eq!(binary_command("bin/custom/", "cli", Some(".bin"), false), "./bin/custom/cli.bin");
        assert_eq!(binary_command("bin/custom/", "cli", Some(".bin"), true), "bin\\custom\\cli.bin");
        assert_eq!(binary_command(".", "app", None, false), "./app");
        assert_eq!(binary_command(".", "app", None, true), ".\\app.exe");
        assert_eq!(binary_command("./build", "app", None, false), "./build/app");
        assert_eq!(binary_command("build", "app", Some(""), true), "build\\app");
    }

    #[test]
    fn nested_project_files_are_scoped_and_project_json_wins_over_json5() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("project.json"), r#"{"targets":{"app":{"type":"executable"}}}"#).unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(
            root.join("sub/project.json5"),
            "{\n  // json5 file with jsonc body\n  \"targets\": { \"cli\": { \"type\": \"executable\" }, },\n}\n",
        )
        .unwrap();
        std::fs::create_dir_all(root.join("both")).unwrap();
        std::fs::write(root.join("both/project.json"), r#"{"targets":{"fromjson":{"type":"executable"}}}"#).unwrap();
        std::fs::write(root.join("both/project.json5"), r#"{"targets":{"fromjson5":{"type":"executable"}}}"#).unwrap();

        let out = super::super::detect(root);
        let nested = out.iter().find(|c| c.id == "c3:cli:sub").expect("nested run config");
        assert_eq!(nested.name, "sub: cli");
        assert_eq!(nested.cwd.as_deref(), Some(Path::new("sub")));
        assert_eq!(nested.extras.before_launch.len(), 1);
        assert_eq!(nested.extras.before_launch[0].kind, "run");
        assert_eq!(nested.extras.before_launch[0].target, "c3:build:cli:sub");
        assert!(out.iter().any(|c| c.id == "c3:build:cli:sub" && c.kind == "c3"));
        let expected_bin = ide_core::project_roots::resolve(
            &root.join("sub"),
            Path::new(if cfg!(windows) { "build\\cli.exe" } else { "build/cli" }),
        );
        assert_eq!(std::path::PathBuf::from(&nested.command), expected_bin);

        assert!(out.iter().any(|c| c.id == "c3:app"));
        assert!(out.iter().any(|c| c.id == "c3:fromjson:both"));
        assert!(!out.iter().any(|c| c.id == "c3:fromjson5:both"));
        assert!(!out.iter().any(|c| c.kind == "c3-application" && c.debug_adapter.is_none()));
    }
}
