//! One-off program arguments (`programArguments`) in a run configuration's command line: they
//! replace what the program receives and keep what says which program runs (the main class and VM
//! options of `java`, the script of an interpreter, the package of `go run`).

use super::configs::{JAVA_OPTIONS_WITH_VALUE, JUNIT_RUNNER};

const PYTHON_VALUES: &[&str] = &["-X", "-W", "--check-hash-based-pycs"];
const NODE_VALUES: &[&str] =
    &["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file"];
const RUBY_VALUES: &[&str] = &["-I", "-r", "-C", "-E"];
const PHP_VALUES: &[&str] = &["-d", "-c", "-z"];
const GO_VALUES: &[&str] = &[
    "-C",
    "-p",
    "-asmflags",
    "-buildmode",
    "-compiler",
    "-covermode",
    "-coverpkg",
    "-exec",
    "-gccgoflags",
    "-gcflags",
    "-installsuffix",
    "-ldflags",
    "-mod",
    "-modfile",
    "-o",
    "-overlay",
    "-pgo",
    "-pkgdir",
    "-tags",
    "-toolexec",
];

/// Where the program's own arguments go.
#[derive(Debug, PartialEq)]
enum Place {
    /// After the first `n` arguments.
    From(usize),
    /// After the first `n` arguments and this separator.
    After(usize, &'static str),
}

/// `args` of `command` with the program's own arguments replaced by `words`.
pub(super) fn with_program_args(command: &str, args: &[String], words: Vec<String>) -> Vec<String> {
    let (keep, separator) = match place(command, args) {
        Place::From(n) => (n, None),
        Place::After(n, separator) => (n, Some(separator)),
    };
    let mut out = args[..keep.min(args.len())].to_vec();
    if !words.is_empty() {
        out.extend(separator.map(str::to_owned));
        out.extend(words);
    }
    out
}

/// The program's name without its directory and extension (`/usr/bin/python3.12` → `python3.12`).
fn program(command: &str) -> String {
    let name = command.trim().rsplit(['/', '\\']).next().unwrap_or_default().to_ascii_lowercase();
    [".exe", ".cmd", ".bat"].iter().find_map(|ext| name.strip_suffix(ext)).unwrap_or(&name).to_owned()
}

fn place(command: &str, args: &[String]) -> Place {
    let name = program(command);
    let first = args.first().map_or("", String::as_str);
    let before = |separator: &'static str| {
        Place::After(args.iter().position(|a| a == separator).unwrap_or(args.len()), separator)
    };
    match name.as_str() {
        "java" | "javaw" => Place::From(java(args)),
        "node" | "nodejs" | "tsx" | "ts-node" => Place::From(script(args, NODE_VALUES)),
        "ruby" => Place::From(script(args, RUBY_VALUES)),
        "php" => Place::From(script(args, PHP_VALUES)),
        "sh" | "bash" | "zsh" => Place::From(script(args, &[])),
        n if n.starts_with("python") || n == "pypy" || n == "pypy3" => Place::From(script(args, PYTHON_VALUES)),
        "go" if first == "run" => Place::From(go_run(args)),
        "go" if first == "test" => before("-args"),
        "cargo" if matches!(first, "run" | "test" | "bench") => before("--"),
        "dotnet" if first == "run" => before("--"),
        "npm" => before("--"),
        // Tools whose arguments start with what to run: nothing there can be dropped.
        "cargo" | "go" | "dotnet" | "pnpm" | "yarn" | "bun" | "deno" | "playwright" | "cypress" => {
            Place::From(args.len())
        }
        // Launchers: the command behind them decides.
        "uv" | "poetry" | "pdm" | "pipenv" | "hatch" | "rye" if first == "run" => behind(args, 1),
        "bundle" if first == "exec" => behind(args, 1),
        "npx" | "bunx" => behind(args, 0),
        _ => Place::From(0),
    }
}

/// The place in the command that starts at `args[at]`, run by another one.
fn behind(args: &[String], at: usize) -> Place {
    match args.get(at) {
        // An option of the launcher may take a value: keep everything rather than guess.
        Some(command) if !command.starts_with('-') => match place(command, &args[at + 1..]) {
            Place::From(n) => Place::From(at + 1 + n),
            Place::After(n, separator) => Place::After(at + 1 + n, separator),
        },
        _ => Place::From(args.len()),
    }
}

/// Up to and including the main class, or the jar of `-jar`.
fn java(args: &[String]) -> usize {
    let mut i = 0;
    while let Some(a) = args.get(i) {
        match a.as_str() {
            "-jar" | "-m" | "--module" => return i + 2,
            a if JAVA_OPTIONS_WITH_VALUE.contains(&a) => i += 2,
            a if a.starts_with(['-', '@']) => i += 1,
            // Its arguments select the tests to run.
            JUNIT_RUNNER => return args.len(),
            _ => return i + 1,
        }
    }
    args.len()
}

/// Up to and including an interpreter's script, or its `-m module` / `-c code`.
fn script(args: &[String], with_value: &[&str]) -> usize {
    let mut i = 0;
    while let Some(a) = args.get(i) {
        match a.as_str() {
            a if with_value.contains(&a) => i += 2,
            "-m" | "-c" | "-e" | "-f" => return i + 2,
            a if a.starts_with('-') => i += 1,
            _ => return i + 1,
        }
    }
    args.len()
}

/// Up to and including the package, or the list of `.go` files.
fn go_run(args: &[String]) -> usize {
    let mut i = 1;
    while let Some(a) = args.get(i) {
        if GO_VALUES.contains(&a.as_str()) {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            let files = args[i..].iter().take_while(|a| a.ends_with(".go")).count();
            return i + files.max(1);
        }
    }
    args.len()
}

#[cfg(test)]
mod tests {
    use super::with_program_args;

    fn check(line: &str, words: &str, expected: &str) {
        let mut all = line.split(' ').map(str::to_owned);
        let command = all.next().unwrap();
        let args: Vec<String> = all.collect();
        let words = words.split_whitespace().map(str::to_owned).collect();
        assert_eq!(format!("{command} {}", with_program_args(&command, &args, words).join(" ")), expected, "{line}");
    }

    #[test]
    fn the_program_is_kept() {
        for (line, expected) in [
            ("java -Xmx1g -cp ${classpath} com.acme.App old", "java -Xmx1g -cp ${classpath} com.acme.App --port 1"),
            ("java -cp ${classpath} com.acme.App", "java -cp ${classpath} com.acme.App --port 1"),
            ("/jdk/bin/java -Da=b -jar app.jar old", "/jdk/bin/java -Da=b -jar app.jar --port 1"),
            ("java -ea ai.openidea.junit.Runner a.ATest#b", "java -ea ai.openidea.junit.Runner a.ATest#b --port 1"),
            ("python3 -u -X dev main.py old", "python3 -u -X dev main.py --port 1"),
            (".venv/bin/python -m app old", ".venv/bin/python -m app --port 1"),
            ("uv run python main.py old", "uv run python main.py --port 1"),
            ("node --require ./a.js server.js old", "node --require ./a.js server.js --port 1"),
            ("npx tsx main.ts old", "npx tsx main.ts --port 1"),
            ("npx playwright test", "npx playwright test --port 1"),
            ("bash build.sh old", "bash build.sh --port 1"),
            ("go run -tags dev ./cmd/app old", "go run -tags dev ./cmd/app --port 1"),
            ("go run a.go b.go old", "go run a.go b.go --port 1"),
            ("go test ./...", "go test ./... -args --port 1"),
            ("cargo run --bin app -- old", "cargo run --bin app -- --port 1"),
            ("cargo run", "cargo run -- --port 1"),
            ("cargo build", "cargo build --port 1"),
            ("dotnet run --project App", "dotnet run --project App -- --port 1"),
            ("npm run dev", "npm run dev -- --port 1"),
            ("npm run dev -- old", "npm run dev -- --port 1"),
            ("pnpm run dev", "pnpm run dev --port 1"),
            ("./target/app old", "./target/app --port 1"),
        ] {
            check(line, "--port 1", expected);
        }
    }

    #[test]
    fn clearing_keeps_the_program() {
        check("java -cp ${classpath} com.acme.App old", "", "java -cp ${classpath} com.acme.App");
        check("cargo run --bin app -- old", "", "cargo run --bin app");
        check("npm run dev", "", "npm run dev");
    }
}
