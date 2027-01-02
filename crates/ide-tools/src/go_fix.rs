//! `go fix` on one file: Go reads the text through a build overlay and prints its changes as a diff,
//! so no source is written.

use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

/// The first run compiles the dependencies of the package, hence the long timeout.
const TIMEOUT: Duration = Duration::from_secs(120);

/// Returns `text` with the fixes for `file_name`. `go` makes a `go` command in the folder of the
/// file, `flags` are the build flags. Fixes for the other files of the package are dropped, and so
/// are all fixes of an analyzer that changes several files at once: half of them would not compile.
pub fn run_go_fix(
    go: &dyn Fn() -> Command,
    file_name: &str,
    text: &str,
    flags: &[String],
    cancel: &CancellationToken,
) -> IdeResult<String> {
    let dir = tempfile::tempdir()?;
    let copy = dir.path().join(file_name);
    std::fs::write(&copy, text)?;
    let overlay = dir.path().join("overlay.json");
    // Go resolves a relative name against its working folder, however that is spelled (symbolic links).
    std::fs::write(&overlay, serde_json::json!({ "Replace": { file_name: copy } }).to_string())?;

    let deadline = Instant::now() + TIMEOUT;
    let run = |mut command: Command| {
        let left = deadline.saturating_duration_since(Instant::now());
        let run = crate::process::collect_input(&mut command, "", left, cancel).map_err(|mut e| {
            if e.kind == ErrorKind::TimedOut {
                e.message = "go fix timed out".into();
            }
            e
        })?;
        let stdout = String::from_utf8(run.stdout).map_err(|e| IdeError::invalid(e.to_string()))?;
        // `-diff` exits with 1 when it prints a diff too; only the error output tells a failure.
        let stderr = ide_core::output_encoding::decode_console_tool_output(&run.stderr);
        IdeResult::Ok((stdout, if run.status.success() { None } else { failure(&stderr) }))
    };
    let mut env = go();
    env.args(["env", "GOFLAGS"]);
    // `-mod=mod` lets Go add missing requirements to go.mod.
    let writes_go_mod = run(env)?.0.split_whitespace().any(|flag| {
        // Go also takes `--mod=mod` and quotes.
        flag.trim_matches(['\'', '"']).trim_start_matches('-') == "mod=mod"
    });
    let fix = |args: &[String]| {
        let mut command = go();
        command.arg("fix").args(args).args(flags);
        if writes_go_mod {
            command.arg("-mod=readonly");
        }
        command.arg("-overlay").arg(&overlay).arg(".");
        run(command)
    };

    let (report, error) = fix(&["-json".into()])?;
    let Some(skipped) = analyzers_to_skip(&report, file_name)? else {
        return match error {
            Some(message) => Err(IdeError::invalid(format!("go fix: {message}"))),
            None => Ok(text.to_owned()),
        };
    };
    let mut args = vec!["-diff".to_owned()];
    args.extend(skipped.iter().map(|analyzer| format!("-{analyzer}=false")));
    let (output, _) = fix(&args)?;
    match file_diff(&output, file_name) {
        Some(diff) => apply_diff(text, diff).ok_or_else(|| IdeError::invalid("go fix: unexpected diff")),
        None => Ok(text.to_owned()),
    }
}

#[derive(Deserialize)]
struct Diagnostic {
    #[serde(default)]
    suggested_fixes: Vec<SuggestedFix>,
}

#[derive(Deserialize)]
struct SuggestedFix {
    edits: Vec<Edit>,
}

#[derive(Deserialize)]
struct Edit {
    filename: String,
}

/// The analyzers with a fix that changes several files, from the `-json` report: one object per
/// package, of the diagnostics by analyzer. `None` when no fix changes the file `name`.
fn analyzers_to_skip(report: &str, name: &str) -> IdeResult<Option<BTreeSet<String>>> {
    let mut found = false;
    let mut skipped = BTreeSet::new();
    let packages =
        serde_json::Deserializer::from_str(report).into_iter::<BTreeMap<String, BTreeMap<String, serde_json::Value>>>();
    for package in packages {
        let package = package.map_err(|e| IdeError::invalid(format!("go fix: unexpected report: {e}")))?;
        for (analyzer, diagnostics) in package.into_values().flatten() {
            // An analyzer that failed has an object with its error instead of a list.
            let Ok(diagnostics) = serde_json::from_value::<Vec<Diagnostic>>(diagnostics) else { continue };
            for fix in diagnostics.iter().flat_map(|diagnostic| &diagnostic.suggested_fixes) {
                let files: HashSet<&str> = fix.edits.iter().map(|edit| edit.filename.as_str()).collect();
                found |= files.iter().any(|file| is_file(file, name));
                if files.len() > 1 {
                    skipped.insert(analyzer.clone());
                }
            }
        }
    }
    Ok(found.then_some(skipped))
}

/// Whether Go's `path` is the file `name`. The names in one package are unique, and the folder says nothing: for
/// contents it has seen before Go repeats its cached output, with the paths of that run.
fn is_file(path: &str, name: &str) -> bool {
    Path::new(path).file_name().is_some_and(|file| file == name)
}

/// The hunks for the file `name`.
fn file_diff<'a>(output: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = output;
    while let Some((line, after)) = rest.split_once('\n') {
        rest = after;
        let old = line.strip_prefix("--- ").and_then(|line| line.strip_suffix(" (old)"));
        if old.is_some_and(|path| is_file(path, name)) {
            return after.split_once('\n').map(|(_, hunks)| hunks);
        }
    }
    None
}

/// `text` with the unified diff hunks at the start of `diff` applied; `None` when they do not fit it.
fn apply_diff(text: &str, diff: &str) -> Option<String> {
    let source: Vec<&str> = text.split_inclusive('\n').collect();
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    let mut lines = diff.split_inclusive('\n').peekable();
    while let Some(ranges) = lines.next_if(|line| line.starts_with("@@ -")) {
        let mut ranges = ranges.split(' ').skip(1);
        let (start, mut old) = hunk_range(ranges.next()?.strip_prefix('-')?)?;
        let (_, mut new) = hunk_range(ranges.next()?.strip_prefix('+')?)?;
        // An empty range names the line before it.
        let start = if old == 0 { start } else { start.checked_sub(1)? };
        out.extend(source.get(at..start)?.iter().copied());
        at = start;
        while old > 0 || new > 0 {
            let line = lines.next()?;
            let (mark, mut body) = line.split_at_checked(1)?;
            if lines.next_if(|next| next.starts_with('\\')).is_some() {
                body = body.strip_suffix('\n')?;
            }
            if matches!(mark, " " | "-") {
                if source.get(at) != Some(&body) {
                    return None;
                }
                at += 1;
                old = old.checked_sub(1)?;
            }
            if matches!(mark, " " | "+") {
                out.push_str(body);
                new = new.checked_sub(1)?;
            } else if mark != "-" {
                return None;
            }
        }
    }
    out.extend(source.get(at..)?.iter().copied());
    Some(out)
}

/// `12,3` of a hunk header: the first line and the number of lines, 1 when left out.
fn hunk_range(range: &str) -> Option<(usize, usize)> {
    let (start, count) = range.split_once(',').unwrap_or((range, "1"));
    Some((start.parse().ok()?, count.parse().ok()?))
}

fn failure(stderr: &str) -> Option<String> {
    if stderr.contains("flag provided but not defined: -") {
        return Some("Go 1.26 or later is required".into());
    }
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("go: downloading "))
        .take(3)
        .collect();
    (!lines.is_empty()).then(|| lines.join("; "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunks_apply_to_the_text_they_were_made_from() {
        let text = "a\nb\nc\nd\ne\n-- f\n";
        let diff =
            "@@ -0,0 +1 @@\n+first\n@@ -2,2 +3 @@\n-b\n-c\n+B\n@@ -6 +6,2 @@\n--- f\n+++ f\n+g\n--- /p/b.go (old)\n";
        assert_eq!(apply_diff(text, diff).as_deref(), Some("first\na\nB\nd\ne\n++ f\ng\n"));
        assert_eq!(apply_diff("a\nX\nc\n", "@@ -1,3 +1,2 @@\n a\n-b\n c\n"), None);
        assert_eq!(apply_diff("a\n", "@@ -1,3 +1,3 @@\n a\n"), None);
        assert_eq!(apply_diff("a\n", "@@ -9 +9 @@\n-a\n+b\n"), None);
    }

    #[test]
    fn a_missing_last_line_break_is_kept_or_added_as_the_diff_says() {
        let marker = "\\ No newline at end of file\n";
        let kept = format!("@@ -1,2 +1,2 @@\n-a\n+b\n }}\n{marker}");
        assert_eq!(apply_diff("a\n}", &kept).as_deref(), Some("b\n}"));
        let added = format!("@@ -1 +1 @@\n-a\n{marker}+b\n");
        assert_eq!(apply_diff("a", &added).as_deref(), Some("b\n"));
    }

    #[test]
    fn only_the_diff_of_the_overlaid_file_is_taken() {
        let output = "--- /p/ba.go (old)\n+++ /p/ba.go (new)\n@@ -1 +1 @@\n-x\n+y\n--- /tmp/.tmp1/a.go (old)\n+++ /tmp/.tmp1/a.go (new)\n@@ -1 +1 @@\n-a\n+b\n";
        assert_eq!(file_diff(output, "a.go"), Some("@@ -1 +1 @@\n-a\n+b\n"));
        assert_eq!(file_diff(output, "c.go"), None);
    }

    #[test]
    fn an_older_go_and_a_broken_package_are_reported() {
        assert_eq!(
            failure("flag provided but not defined: -json\nusage: go fix\n").as_deref(),
            Some("Go 1.26 or later is required")
        );
        assert_eq!(
            failure("go: downloading x v1\n# ex.com/a\n# [ex.com/a]\nfix: a.go:2:9: expected ')'\n").as_deref(),
            Some("fix: a.go:2:9: expected ')'")
        );
        assert_eq!(failure("go: downloading x v1\n"), None);
    }

    /// The `go` on PATH, when it is at least Go 1.`needed`.
    fn go_since(needed: u32, dir: &Path) -> Option<impl Fn() -> Command> {
        let go = move || {
            let mut command = Command::new("go");
            command.current_dir(dir).env("GOTOOLCHAIN", "local").env("GOFLAGS", "").env("GOWORK", "off");
            command
        };
        let version = String::from_utf8(go().args(["env", "GOVERSION"]).output().ok()?.stdout).ok()?;
        let minor: u32 = version.trim().strip_prefix("go1.")?.split(['.', 'r', 'b']).next()?.parse().ok()?;
        (minor >= needed).then_some(go)
    }

    #[test]
    fn go_fixes_the_unsaved_text_and_leaves_the_folder_alone() {
        let dir = tempfile::tempdir().unwrap();
        let Some(go) = go_since(26, dir.path()) else { return };
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        write("go.mod", "module example.com/fix\n\ngo 1.26\n");
        write("a.go", "package fix\n\nfunc saved( {\n");
        write("b.go", "package fix\n\nvar B interface{}\n");
        let text = "package fix\n\nimport \"sort\"\n\nfunc S(s []int) {\n\tsort.Slice(s, func(i, j int) bool { return s[i] < s[j] })\n}\n";
        let fixed = run_go_fix(&go, "a.go", text, &[], &Default::default()).unwrap();
        assert_eq!(fixed, "package fix\n\nimport \"slices\"\n\nfunc S(s []int) {\n\tslices.Sort(s)\n}\n");
        assert_eq!(std::fs::read_to_string(dir.path().join("a.go")).unwrap(), "package fix\n\nfunc saved( {\n");
        assert_eq!(std::fs::read_to_string(dir.path().join("b.go")).unwrap(), "package fix\n\nvar B interface{}\n");

        assert_eq!(run_go_fix(&go, "a.go", &fixed, &[], &Default::default()).unwrap(), fixed);
        let error = run_go_fix(&go, "a.go", "package fix\n\nfunc f( {\n", &[], &Default::default()).unwrap_err();
        assert!(error.message.contains("expected ')'"), "{error}");
        // A file for other build tags is only seen with them.
        let tagged = "//go:build extra\n\npackage fix\n\nvar T interface{}\n";
        assert_eq!(run_go_fix(&go, "a.go", tagged, &[], &Default::default()).unwrap(), tagged);
        let flags = ["-tags=extra".to_owned()];
        let fixed = run_go_fix(&go, "a.go", tagged, &flags, &Default::default()).unwrap();
        assert_eq!(fixed, tagged.replace("interface{}", "any"));
    }

    /// Go answers the second run from its cache, with the path of `b.go` in the folder.
    #[test]
    fn a_file_is_fixed_after_another_one_of_its_package() {
        let dir = tempfile::tempdir().unwrap();
        let Some(go) = go_since(26, dir.path()) else { return };
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        write("go.mod", "module example.com/fix\n\ngo 1.26\n");
        let (a, b) = ("package fix\n\nvar A int\n", "package fix\n\nvar B interface{}\n");
        write("a.go", a);
        write("b.go", b);
        assert_eq!(run_go_fix(&go, "a.go", a, &[], &Default::default()).unwrap(), a);
        for _ in 0..2 {
            assert_eq!(run_go_fix(&go, "b.go", b, &[], &Default::default()).unwrap(), b.replace("interface{}", "any"));
        }
    }

    #[test]
    fn a_fix_that_spans_files_turns_its_analyzer_off() {
        let fix = |files: &[&str]| {
            let edits: Vec<_> =
                files.iter().map(|f| serde_json::json!({ "filename": f, "start": 0, "end": 0, "new": "" })).collect();
            serde_json::json!([{ "posn": "", "message": "", "suggested_fixes": [{ "message": "", "edits": edits }] }])
        };
        let name = "a.go";
        let report = |value: serde_json::Value| format!("{value}\n{{\"other\":{{}}}}\n");
        let both = report(serde_json::json!({ "p": {
            "any": fix(&["/tmp/.tmp1/a.go"]),
            "atomictypes": fix(&["/tmp/.tmp1/a.go", "/p/b.go"]),
            "inline": { "error": "failed" },
            "hostport": [{ "posn": "", "message": "" }],
        } }));
        assert_eq!(analyzers_to_skip(&both, name).unwrap(), Some(BTreeSet::from(["atomictypes".to_owned()])));
        let elsewhere = report(serde_json::json!({ "p": { "any": fix(&["/p/b.go"]) } }));
        assert_eq!(analyzers_to_skip(&elsewhere, name).unwrap(), None);
        assert_eq!(analyzers_to_skip("", name).unwrap(), None);
        assert!(analyzers_to_skip("{", name).is_err());
    }

    /// `atomictypes` of Go 1.27 changes a field in one file and its uses in another.
    #[test]
    fn half_of_a_fix_that_spans_files_is_not_applied() {
        let dir = tempfile::tempdir().unwrap();
        let Some(go) = go_since(27, dir.path()) else { return };
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        write("go.mod", "module example.com/fix\n\ngo 1.26\n");
        let text = "package fix\n\ntype C struct{ n int32 }\n\nvar X interface{}\n";
        write("a.go", text);
        let uses = "package fix\n\nimport \"sync/atomic\"\n\nfunc (c *C) Inc() { atomic.AddInt32(&c.n, 1) }\n";
        write("b.go", uses);
        let fixed = run_go_fix(&go, "a.go", text, &[], &Default::default()).unwrap();
        assert_eq!(fixed, text.replace("interface{}", "any"));
        assert_eq!(run_go_fix(&go, "b.go", uses, &[], &Default::default()).unwrap(), uses);
    }

    #[test]
    fn go_mod_is_not_changed() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("app");
        std::fs::create_dir(&app).unwrap();
        let Some(go) = go_since(26, &app) else { return };
        std::fs::create_dir(dir.path().join("dep")).unwrap();
        std::fs::write(dir.path().join("dep/dep.go"), "package dep\n\nvar V int\n").unwrap();
        std::fs::write(dir.path().join("dep/go.mod"), "module example.com/dep\n\ngo 1.26\n").unwrap();
        let module = "module example.com/app\n\ngo 1.26\n\nreplace example.com/dep => ../dep\n";
        std::fs::write(app.join("go.mod"), module).unwrap();
        let text = "package app\n\nimport \"example.com/dep\"\n\nvar X interface{} = dep.V\n";
        std::fs::write(app.join("a.go"), text).unwrap();
        for flags in ["-mod=mod", "--mod=mod", "'-mod=mod'"] {
            let go = || {
                let mut command = go();
                command.env("GOFLAGS", flags);
                command
            };
            let error = run_go_fix(&go, "a.go", text, &[], &Default::default()).unwrap_err();
            assert!(error.message.contains("example.com/dep"), "{error}");
            assert_eq!(std::fs::read_to_string(app.join("go.mod")).unwrap(), module, "{flags}");
        }
    }
}
