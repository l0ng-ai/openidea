//! Debugging Go on a run target: the program starts under a Delve headless server (`dlv debug`,
//! `dlv test` or `dlv exec`) that waits on the debug port, and the IDE attaches to it as Go Remote
//! does, with the project folder mapped. Before Delve starts, the IDE prints [`GO_DEBUG_FOLDER`]
//! with the project folder there; Delve prints `API server listening at: …` itself.
//!
//! An image or host without `dlv` gets it with `go install` first, as the IDE installs it here.

use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;

/// Start of the line printed before a Go program starts under Delve on a run target, followed by
/// the project folder there.
pub const GO_DEBUG_FOLDER: &str = "Starting Delve for the debugger, project folder ";

/// The module the IDE installs Delve from (`ide_tools`' registry).
const DELVE_MODULE: &str = "github.com/go-delve/delve/cmd/dlv@latest";

/// Whether a debug run of `config` starts the program under Delve.
pub fn go_debug(config: &RunConfig) -> bool {
    config.debug_adapter.as_deref() == Some("delve")
}

/// Build flags that take a value as the next argument (`-tags x`); the others are switches.
const BUILD_FLAGS_WITH_VALUE: &[&str] = &[
    "-C",
    "-asmflags",
    "-buildmode",
    "-compiler",
    "-coverpkg",
    "-covermode",
    "-exec",
    "-gccgoflags",
    "-gcflags",
    "-installsuffix",
    "-ldflags",
    "-mod",
    "-modfile",
    "-o",
    "-overlay",
    "-p",
    "-pgo",
    "-pkgdir",
    "-tags",
    "-toolexec",
];
const BUILD_SWITCHES: &[&str] =
    &["-a", "-asan", "-buildvcs", "-cover", "-linkshared", "-msan", "-n", "-race", "-trimpath", "-v", "-work", "-x"];

/// `go test` flags passed to the test binary (`-run X` becomes `-test.run=X`).
const TEST_FLAGS_WITH_VALUE: &[&str] = &[
    "-bench",
    "-benchtime",
    "-blockprofile",
    "-count",
    "-coverprofile",
    "-cpu",
    "-cpuprofile",
    "-fuzz",
    "-fuzztime",
    "-list",
    "-memprofile",
    "-mutexprofile",
    "-outputdir",
    "-parallel",
    "-run",
    "-shuffle",
    "-skip",
    "-timeout",
    "-trace",
];
const TEST_SWITCHES: &[&str] = &["-artifacts", "-benchmem", "-failfast", "-fullpath", "-short", "-v", "-json"];

/// `-name` of `-name`, `--name` or `-name=value`.
fn flag_name(arg: &str) -> &str {
    let arg = if arg.starts_with("--") { &arg[1..] } else { arg };
    arg.split('=').next().unwrap_or(arg)
}

/// `value` as one field of Delve's `--build-flags`, which it splits at whitespace outside single
/// quotes (with no escapes).
fn quoted(value: &str) -> IdeResult<String> {
    if !value.is_empty() && !value.contains(char::is_whitespace) {
        return Ok(value.to_owned());
    }
    if value.contains('\'') {
        return Err(IdeError::invalid(format!(
            "the build flag `{value}` can't be passed to Delve: it has both spaces and single quotes"
        )));
    }
    Ok(format!("'{value}'"))
}

struct Split {
    build: Vec<String>,
    test: Vec<String>,
    targets: Vec<String>,
    program: Vec<String>,
}

/// The build flags, test flags, packages or files, and program arguments of `go run|test args`.
fn split(test: bool, args: &[String]) -> IdeResult<Split> {
    let mut out = Split { build: Vec::new(), test: Vec::new(), targets: Vec::new(), program: Vec::new() };
    let mut i = 0;
    while let Some(arg) = args.get(i) {
        i += 1;
        if test && (arg == "-args" || arg == "--args") {
            out.program.extend(args[i..].iter().cloned());
            break;
        }
        if !arg.starts_with('-') || arg == "-" {
            let another_file = out.targets.iter().all(|t| t.ends_with(".go")) && arg.ends_with(".go");
            if test || out.targets.is_empty() || another_file {
                out.targets.push(arg.clone());
                continue;
            }
            // `go run main.go arg…`: the program's arguments start here.
            out.program.extend(args[i - 1..].iter().cloned());
            break;
        }
        if !test && !out.targets.is_empty() {
            out.program.extend(args[i - 1..].iter().cloned());
            break;
        }
        let name = flag_name(arg);
        let inline = arg.contains('=');
        if BUILD_FLAGS_WITH_VALUE.contains(&name) {
            out.build.push(arg.clone());
            if !inline {
                let value = args.get(i).ok_or_else(|| IdeError::invalid(format!("`{arg}` has no value")))?;
                out.build.push(value.clone());
                i += 1;
            }
        } else if BUILD_SWITCHES.contains(&name) && !(test && name == "-v") {
            out.build.push(arg.clone());
        } else if test && TEST_FLAGS_WITH_VALUE.contains(&name) {
            let value = match arg.split_once('=') {
                Some((_, value)) => value.to_owned(),
                None => {
                    let value = args.get(i).ok_or_else(|| IdeError::invalid(format!("`{arg}` has no value")))?;
                    i += 1;
                    value.clone()
                }
            };
            out.test.push(format!("-test.{}={value}", &name[1..]));
        } else if test && TEST_SWITCHES.contains(&name) {
            out.test.push(format!("-test.{}", arg.trim_start_matches('-')));
        } else {
            return Err(IdeError::invalid(format!(
                "`go {}` with `{arg}` can't be debugged on a run target",
                if test { "test" } else { "run" }
            )));
        }
    }
    Ok(out)
}

/// `program args` (a Go command on a run target) under a Delve headless server waiting for the
/// debugger on `host:port`: `go run` as `dlv debug`, `go test` (one package) as `dlv test`, a built
/// program as `dlv exec`. Delve runs through `sh`, which installs it when it isn't there.
pub fn delve_command(program: &str, args: &[String], host: &str, port: u16) -> IdeResult<Vec<String>> {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).trim_end_matches(".exe");
    let (mode, target, build, mut rest) = if name == "go" {
        let (test, args) = match args.split_first() {
            Some((op, args)) if op == "run" => (false, args),
            Some((op, args)) if op == "test" => (true, args),
            _ => {
                return Err(IdeError::invalid(
                    "only `go run` and `go test` can be debugged on a run target: set Command to go run or go test",
                ));
            }
        };
        let s = split(test, args)?;
        let target = match s.targets.as_slice() {
            [] => ".".to_owned(),
            [one] if !one.contains("...") => one.clone(),
            _ if test => {
                return Err(IdeError::invalid(
                    "Go debugging requires one package: select a package or test instead of several",
                ));
            }
            _ => {
                return Err(IdeError::invalid(
                    "Go debugging on a run target requires one package or one file: run the package instead of several files",
                ));
            }
        };
        let mut rest = s.test;
        rest.extend(s.program);
        (if test { "test" } else { "debug" }, target, s.build, rest)
    } else {
        ("exec", program.to_owned(), Vec::new(), args.to_vec())
    };
    let mut line = vec![
        "sh".to_owned(),
        "-c".to_owned(),
        format!(
            "d=$(command -v dlv) || d=\"$(go env GOPATH 2>/dev/null)/bin/dlv\"; \
             if [ ! -x \"$d\" ]; then echo 'Delve (dlv) was not found: installing it with go install {DELVE_MODULE}'; \
             go install {DELVE_MODULE} || exit 1; d=\"$(go env GOPATH)/bin/dlv\"; fi; exec \"$d\" \"$@\""
        ),
        "dlv".to_owned(),
        mode.to_owned(),
        target,
        "--headless".to_owned(),
        format!("--listen={host}:{port}"),
        // One client: Delve ends with the debug session, and the run with it.
        "--api-version=2".to_owned(),
    ];
    if mode != "exec" {
        // Built outside the project folder, which may be the project itself (a bind mount).
        line.push(format!("--output=/tmp/openidea-dlv-{port}"));
    }
    if !build.is_empty() {
        let flags = build.iter().map(|f| quoted(f)).collect::<IdeResult<Vec<_>>>()?;
        line.push(format!("--build-flags={}", flags.join(" ")));
    }
    if !rest.is_empty() {
        line.push("--".to_owned());
        line.append(&mut rest);
    }
    Ok(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delve(program: &str, args: &[&str]) -> IdeResult<Vec<String>> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        delve_command(program, &args, "0.0.0.0", 40000)
    }

    /// The Delve part of the line, after `sh -c <script> dlv`.
    fn dlv(line: &[String]) -> Vec<&str> {
        assert_eq!(&line[..2], ["sh", "-c"]);
        assert!(line[2].contains("go install github.com/go-delve/delve/cmd/dlv@latest"));
        line[4..].iter().map(String::as_str).collect()
    }

    const SERVER: [&str; 3] = ["--headless", "--listen=0.0.0.0:40000", "--api-version=2"];
    const OUTPUT: &str = "--output=/tmp/openidea-dlv-40000";

    #[test]
    fn go_run_debugs_the_package_with_its_build_flags_and_arguments() {
        let line = delve("go", &["run", "-tags", "integration", "-race", "./cmd/server", "--port", "8080"]).unwrap();
        let mut want = vec!["debug", "./cmd/server"];
        want.extend(SERVER);
        want.extend([OUTPUT, "--build-flags=-tags integration -race", "--", "--port", "8080"]);
        assert_eq!(dlv(&line), want);
        let line = delve("/usr/local/go/bin/go", &["run", "."]).unwrap();
        assert_eq!(dlv(&line)[..2], ["debug", "."]);
        assert!(!line.iter().any(|a| a == "--"));
    }

    #[test]
    fn a_single_file_is_debugged_and_its_arguments_follow() {
        let line = delve("go", &["run", "main.go", "serve", "-v"]).unwrap();
        let d = dlv(&line);
        assert_eq!(d[..2], ["debug", "main.go"]);
        assert_eq!(d[d.len() - 3..], ["--", "serve", "-v"]);
        assert!(delve("go", &["run", "main.go", "util.go"]).unwrap_err().message.contains("one package or one file"));
    }

    #[test]
    fn go_test_passes_test_flags_to_the_test_binary() {
        let line =
            delve("go", &["test", "-v", "-run", "^TestOrders$", "-count=1", "-tags=it", "./orders", "-args", "-x"])
                .unwrap();
        let mut want = vec!["test", "./orders"];
        want.extend(SERVER);
        want.extend([
            OUTPUT,
            "--build-flags=-tags=it",
            "--",
            "-test.v",
            "-test.run=^TestOrders$",
            "-test.count=1",
            "-x",
        ]);
        assert_eq!(dlv(&line), want);
        let line = delve("go", &["test", "-artifacts", "-outputdir=out", "-fullpath", "./orders"]).unwrap();
        assert!(dlv(&line).ends_with(&["-test.artifacts", "-test.outputdir=out", "-test.fullpath"]));
        assert!(delve("go", &["test", "./..."]).unwrap_err().message.contains("one package"));
        assert!(delve("go", &["test", "./a", "./b"]).unwrap_err().message.contains("one package"));
    }

    #[test]
    fn a_built_program_is_executed_under_delve() {
        let line = delve("/app/server", &["--port", "8080"]).unwrap();
        let mut want = vec!["exec", "/app/server"];
        want.extend(SERVER);
        want.extend(["--", "--port", "8080"]);
        assert_eq!(dlv(&line), want);
    }

    #[test]
    fn other_go_commands_and_unknown_flags_are_refused() {
        assert!(delve("go", &["build", "."]).unwrap_err().message.contains("go run"));
        assert!(delve("go", &["run", "-unknown", "."]).unwrap_err().message.contains("-unknown"));
    }

    #[test]
    fn build_flag_values_with_spaces_are_quoted() {
        let line = delve("go", &["run", "-ldflags", "-s -w -X main.v=1", "."]).unwrap();
        assert!(line.contains(&"--build-flags=-ldflags '-s -w -X main.v=1'".to_owned()), "{line:?}");
        assert!(delve("go", &["run", "-ldflags", "-X 'main.v=1 2'", "."]).unwrap_err().message.contains("quotes"));
    }
}
