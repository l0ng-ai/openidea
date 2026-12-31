//! Which coverage tool runs a configuration, and how its command line changes.

use crate::{CoveragePrepared, CoverageReportSpec, InstallCommand};
use ide_run::RunConfig;
use ide_run::wrap::{self, program_name};
use std::path::Path;

const GRADLE_INIT: &str = r#"// Written by OpenIDEA for Run with Coverage.
import org.gradle.util.GradleVersion
// `configureEach` (lazy) is Gradle 4.9+; older ones configure each task as it is added.
def each = { tasks, Closure action -> GradleVersion.current() >= GradleVersion.version('4.9') ? tasks.configureEach(action) : tasks.all(action) }
// Isolated Projects forbids reading other projects (`allprojects`, `projectsEvaluated`): there
// (Gradle 8.8+) each project is configured on its own instead. Its `BuildFeatures` (8.5+) is
// only injected, so a class compiled here reads it.
def isolated = false
// When that fails, the build is treated as one without Isolated Projects.
if (GradleVersion.current() >= GradleVersion.version('8.8')) try {
    def features = new GroovyClassLoader(Gradle.classLoader).parseClass('''
        abstract class OpenideaIsolatedProjects implements org.gradle.api.Plugin<org.gradle.api.invocation.Gradle> {
            @javax.inject.Inject abstract org.gradle.api.configuration.BuildFeatures getFeatures()
            boolean active
            void apply(org.gradle.api.invocation.Gradle gradle) { active = features.isolatedProjects.active.getOrElse(false) }
        }''')
    gradle.pluginManager.apply(features)
    isolated = gradle.plugins.getPlugin(features).active
} catch (Throwable ignored) {}
def eachProject = { Closure action -> isolated ? gradle.lifecycle.beforeProject(action) : allprojects(action) }
eachProject { p ->
    p.plugins.withId('java') {
        p.apply plugin: 'jacoco'
        each(p.tasks.withType(Test)) { t -> t.finalizedBy('jacocoTestReport') }
        def xml = p.tasks.getByName('jacocoTestReport').reports.xml
        // `Report.required` is Gradle 6.1+, `enabled` is gone in 8.0.
        if (xml.hasProperty('required')) xml.required.set(true) else xml.enabled = true
    }
}
"#;

fn s(v: &str) -> String {
    v.to_owned()
}

fn path(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub(crate) fn unsupported(reason: impl Into<String>) -> CoveragePrepared {
    CoveragePrepared::Unsupported { reason: reason.into() }
}

pub(crate) fn missing(
    tool: &str,
    message: impl Into<String>,
    install: Option<(Vec<String>, &Path)>,
) -> CoveragePrepared {
    CoveragePrepared::MissingTool {
        tool: tool.to_owned(),
        message: message.into(),
        install: install.and_then(|(argv, cwd)| {
            let (command, args) = argv.split_first()?;
            Some(InstallCommand { command: command.clone(), args: args.to_vec(), cwd: Some(cwd.to_path_buf().into()) })
        }),
    }
}

pub(crate) fn ready(
    runner: &str,
    config: &RunConfig,
    command: String,
    args: Vec<String>,
    report: CoverageReportSpec,
) -> CoveragePrepared {
    CoveragePrepared::Ready {
        runner: runner.to_owned(),
        launch: Box::new(RunConfig { command, args, ..config.clone() }),
        report,
    }
}

/// Whether this configuration uses the local PHPUnit or Pest coverage runner.
pub fn is_php_test(config: &RunConfig) -> bool {
    php_runner(config).is_some()
}

/// Runner name and position of its first option, after the script when launched through PHP.
fn php_runner(config: &RunConfig) -> Option<(&'static str, usize)> {
    if config.kind != "phpunit" {
        return None;
    }
    let command = config.command.rsplit(['/', '\\']).next()?;
    let (runner, at) = match command {
        "php" | "php.exe" => (config.args.first()?.rsplit(['/', '\\']).next()?, 1),
        _ => (command, 0),
    };
    match runner {
        "phpunit" | "phpunit.bat" | "phpunit.phar" => Some(("PHPUnit", at)),
        "pest" | "pest.bat" | "pest.phar" => Some(("Pest", at)),
        _ => None,
    }
}

/// How to run `config` with coverage. `out` is an empty directory for the run's
/// data; it must exist (the Gradle init script is written there). Probes tools,
/// so call it from a blocking thread.
pub fn prepare(root: &Path, config: &RunConfig, out: &Path) -> CoveragePrepared {
    if config.kind == "xcode-test" {
        return xcode(root, config, out);
    }
    let dir = wrap::run_dir(root, config);
    if let Some((runner, at)) = php_runner(config) {
        return php(config, &dir, out, runner, at);
    }
    let program = program_name(&config.command);
    let first = config.args.first().map(String::as_str).unwrap_or_default();
    match program.as_str() {
        "cargo" => cargo(config, &dir, out),
        "dotnet" => crate::dotnet::prepare(config, &dir, out),
        "go" if first == "test" => go(config, &dir, out),
        "go" if is_go_program(config) => go_app(root, config, &dir, out),
        "go" => unsupported("Coverage runs `go test`, `go run` or Go Build configurations that run the program."),
        "mvn" | "mvnw" => maven(config, &dir),
        "gradle" | "gradlew" => gradle(config, &dir, out),
        "npm" | "pnpm" | "yarn" | "bun" => npm(root, config, &dir, out),
        "node" | "npx" | "tsx" | "ts-node" => c8(root, config, &dir, out),
        "ruby" | "bundle" | "rake" | "rspec" | "rails" => ruby(root, config, &dir, out),
        "deno" => crate::deno::prepare(root, config, &dir, out),
        "java" => unsupported(
            "Coverage runs Java Application and Spring Boot configurations, and Maven or Gradle configurations that run tests.",
        ),
        _ => match wrap::python_command(config) {
            Some(py) => python(config, &dir, out, py),
            None => unsupported(format!("No coverage runner is known for '{}'.", config.name)),
        },
    }
}

fn php(config: &RunConfig, dir: &Path, out: &Path, runner: &str, at: usize) -> CoveragePrepared {
    for arg in &config.args[at..] {
        match arg.split_once('=').map_or(arg.as_str(), |(name, _)| name) {
            "--no-coverage" => {
                return unsupported("Remove --no-coverage from the PHP test configuration to run with coverage.");
            }
            "--coverage-cobertura" => {
                return unsupported("Remove --coverage-cobertura so the IDE can choose the report path.");
            }
            _ => {}
        }
    }
    let mut launch = config.clone();
    launch.args.splice(at..at, [s("--coverage-cobertura"), path(&out.join("coverage.cobertura.xml"))]);
    launch.env.insert(s("XDEBUG_MODE"), s("coverage"));
    let report = CoverageReportSpec::Cobertura {
        runner: s(runner),
        dir: out.into(),
        base: dir.into(),
        hint: s("Enable Xdebug or PCOV and configure the PHPUnit source filter."),
    };
    CoveragePrepared::Ready { runner: s(runner), launch: Box::new(launch), report }
}

fn cargo(config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    // `cargo +nightly test …`: the toolchain stays in front.
    let toolchain: Vec<String> = config.args.iter().take_while(|a| a.starts_with('+')).cloned().collect();
    let rest = &config.args[toolchain.len()..];
    let Some(sub) = rest.first().filter(|s| matches!(s.as_str(), "test" | "run" | "nextest")) else {
        return unsupported("Coverage runs `cargo test`, `cargo run` or `cargo nextest` configurations.");
    };
    let probe: Vec<String> = std::iter::once(config.command.clone())
        .chain(toolchain.iter().cloned())
        .chain([s("llvm-cov"), s("--version")])
        .collect();
    if !wrap::probe(&probe, dir, config) {
        return missing(
            "cargo-llvm-cov",
            "Rust coverage needs cargo-llvm-cov (and the llvm-tools-preview rustup component).",
            Some((vec![s("cargo"), s("install"), s("cargo-llvm-cov")], dir)),
        );
    }
    let lcov = out.join("lcov.info");
    let mut args = toolchain;
    args.extend([s("llvm-cov"), sub.clone(), s("--lcov"), s("--output-path"), path(&lcov)]);
    args.extend(rest[1..].iter().cloned());
    let report =
        CoverageReportSpec::Lcov { runner: s("cargo-llvm-cov"), path: lcov.into(), base: dir.to_path_buf().into() };
    ready("cargo-llvm-cov", config, config.command.clone(), args, report)
}

fn go(config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    let profile = out.join("cover.out");
    let mut args = vec![s("test"), format!("-coverprofile={}", path(&profile))];
    args.extend(config.args[1..].iter().cloned());
    let (module, module_dir) = wrap::go_module(dir).unwrap_or_else(|| (String::new(), dir.to_path_buf()));
    let report = CoverageReportSpec::GoProfile { path: profile.into(), module, module_dir: module_dir.into() };
    ready("go test -cover", config, config.command.clone(), args, report)
}

/// Whether this is `go run`, or a Go Build configuration that starts what it built.
pub fn is_go_program(config: &RunConfig) -> bool {
    let params = &config.extras.params;
    program_name(&config.command) == "go"
        && match config.args.first().map(String::as_str) {
            Some("run") => true,
            Some("build") => {
                params.get("goKind").is_some_and(|k| k == "build")
                    && params.get("runAfterBuild").is_some_and(|v| v == "true")
            }
            _ => false,
        }
}

fn go_app(root: &Path, config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    // Go Build builds in its module; `cwd` is where the program runs.
    let mut dir = match ide_run::go::plan(root, config) {
        Ok(Some(ide_run::go::Plan { build: RunConfig { cwd: Some(cwd), .. }, .. })) => cwd.0,
        _ => dir.to_path_buf(),
    };
    // Go wants `-C <dir>` in front of every other flag.
    let at = match config.args.get(1).map(String::as_str) {
        Some("-C") if config.args.len() > 2 => 3,
        Some(arg) if arg.starts_with("-C=") => 2,
        _ => 1,
    };
    if at > 1 {
        dir.push(config.args[at - 1].trim_start_matches("-C="));
    }
    // The same Go and workspace as the run's: a `.env` file may choose either.
    let env = match ide_run::configured_env(root, config) {
        Ok(env) => env,
        Err(e) => return unsupported(e.message),
    };
    let tool = RunConfig { env, ..config.clone() };
    let go = |args: &[&str]| -> Vec<String> {
        std::iter::once(&*config.command).chain(args.iter().copied()).map(s).collect()
    };
    // Without a Go at all, the run itself says so.
    let version = wrap::capture(&go(&["env", "GOVERSION"]), &dir, &tool);
    let minor = version.as_deref().and_then(|v| v.trim().strip_prefix("go1.")).and_then(|v| {
        let digits = v.find(|c: char| !c.is_ascii_digit()).unwrap_or(v.len());
        v[..digits].parse::<u32>().ok()
    });
    if let Some(version) = version.as_deref().filter(|_| minor.is_some_and(|m| m < 20)) {
        return unsupported(format!("Coverage of Go programs needs Go 1.20 or later; this is {}.", version.trim()));
    }
    // Every main module is covered: with a go.work, all of its modules.
    let modules = wrap::capture(&go(&["list", "-m", "-f", "{{.Path}}\t{{.Dir}}"]), &dir, &tool);
    if version.is_some() && modules.is_none() {
        return unsupported(format!("`go list -m` cannot list the Go modules of {}.", dir.display()));
    }
    let modules = modules
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .filter(|(_, dir)| !dir.is_empty())
        .map(|(module, dir)| (s(module), Path::new(dir).into()))
        .collect();
    let profile = out.join("cover.out");
    let report = CoverageReportSpec::GoCovData {
        dir: out.into(),
        argv: go(&["tool", "covdata", "textfmt", &format!("-i={}", path(out)), &format!("-o={}", path(&profile))]),
        cwd: dir.into(),
        env: tool.env,
        profile: profile.into(),
        modules,
    };
    let mut config = config.clone();
    config.args.insert(at, s("-cover"));
    config.env.insert(s("GOCOVERDIR"), path(out));
    ready("go build -cover", &config, config.command.clone(), config.args.clone(), report)
}

fn runs_tests(args: &[String]) -> bool {
    args.iter().any(|a| {
        let task = a.rsplit(':').next().unwrap_or(a);
        matches!(task, "test" | "verify" | "check" | "integrationTest") || a.starts_with("-Dtest=") || a == "--tests"
    })
}

fn maven(config: &RunConfig, dir: &Path) -> CoveragePrepared {
    if !runs_tests(&config.args) {
        return unsupported("Coverage runs Maven configurations that run tests (`test`, `verify`).");
    }
    let mut args = vec![s("org.jacoco:jacoco-maven-plugin:prepare-agent")];
    args.extend(config.args.iter().cloned());
    // Report even when tests fail, and from this run's data only.
    args.extend([
        s("org.jacoco:jacoco-maven-plugin:report"),
        s("-Djacoco.append=false"),
        s("-Dmaven.test.failure.ignore=true"),
    ]);
    ready("JaCoCo", config, config.command.clone(), args, CoverageReportSpec::Jacoco { dir: dir.to_path_buf().into() })
}

fn gradle(config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    if !runs_tests(&config.args) {
        return unsupported("Coverage runs Gradle configurations that run tests (`test`, `check`).");
    }
    let script = out.join("openidea-jacoco.init.gradle");
    if let Err(e) = std::fs::write(&script, GRADLE_INIT) {
        return unsupported(format!("Cannot write the Gradle init script: {e}"));
    }
    let mut args = vec![s("--init-script"), path(&script)];
    args.extend(config.args.iter().cloned());
    ready("JaCoCo", config, config.command.clone(), args, CoverageReportSpec::Jacoco { dir: dir.to_path_buf().into() })
}

/// `npm install -D x` / `pnpm add -D x`.
fn add_dev(pm: &str, package: &str) -> Vec<String> {
    let verb = if pm == "npm" { "install" } else { "add" };
    vec![s(pm), s(verb), s("-D"), s(package)]
}

const SHELL_META: &[char] = &['&', '|', ';', '<', '>', '$', '`', '"', '\'', '(', ')'];

fn npm(root: &Path, config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    let pm = program_name(&config.command);
    let Some((name, script)) = wrap::npm_script(config, dir) else {
        return unsupported("Coverage runs package.json scripts that use vitest or jest.");
    };
    let tokens: Vec<&str> = script.split_whitespace().collect();
    let runner_at = tokens.iter().position(|t| matches!(*t, "vitest" | "jest"));
    let Some(runner_at) = runner_at else {
        return unsupported(format!("The '{name}' script does not run vitest or jest: {script}"));
    };
    let runner = tokens[runner_at];
    let lcov = out.join("lcov.info");
    let coverage_args: Vec<String> = if runner == "vitest" {
        if !wrap::node_package("@vitest/coverage-v8", dir, root)
            && !wrap::node_package("@vitest/coverage-istanbul", dir, root)
        {
            // The provider must match the installed vitest exactly.
            let provider = match wrap::node_package_version("vitest", dir, root) {
                Some(v) => format!("@vitest/coverage-v8@{v}"),
                None => s("@vitest/coverage-v8"),
            };
            return missing(
                "@vitest/coverage-v8",
                "Vitest coverage needs a coverage provider package.",
                Some((add_dev(&pm, &provider), dir)),
            );
        }
        vec![
            s("--coverage.enabled=true"),
            s("--coverage.reporter=lcov"),
            format!("--coverage.reportsDirectory={}", path(out)),
        ]
    } else {
        vec![s("--coverage"), s("--coverageReporters=lcov"), format!("--coverageDirectory={}", path(out))]
    };
    let report =
        CoverageReportSpec::Lcov { runner: runner.to_owned(), path: lcov.into(), base: dir.to_path_buf().into() };
    // A plain `vitest run …` script runs the runner directly, so its arguments need no `--` games.
    let simple =
        !script.contains(SHELL_META) && tokens[..runner_at].iter().all(|t| matches!(*t, "npx" | "pnpm" | "exec"));
    if simple && let Some(bin) = wrap::node_bin(runner, dir, root) {
        let mut args: Vec<String> = tokens[runner_at + 1..].iter().map(|t| s(t)).collect();
        args.extend(wrap::passthrough_args(config));
        args.extend(coverage_args);
        return ready(runner, config, path(&bin), args, report);
    }
    let mut args = config.args.clone();
    if !args.iter().any(|a| a == "--") {
        args.push(s("--"));
    }
    args.extend(coverage_args);
    ready(runner, config, config.command.clone(), args, report)
}

fn c8(root: &Path, config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    let Some(c8) = wrap::find_tool("c8", config, dir, root) else {
        return missing(
            "c8",
            "Coverage of Node.js programs needs c8.",
            Some((vec![s("npm"), s("install"), s("-g"), s("c8")], dir)),
        );
    };
    let mut args = vec![
        s("--reporter=lcov"),
        format!("--reports-dir={}", path(out)),
        format!("--temp-directory={}", path(&out.join("tmp"))),
        config.command.clone(),
    ];
    args.extend(config.args.iter().cloned());
    let report = CoverageReportSpec::Lcov {
        runner: s("c8"),
        path: out.join("lcov.info").into(),
        base: dir.to_path_buf().into(),
    };
    ready("c8", config, path(&c8), args, report)
}

/// Loaded first (`ide_run::ruby_preload`) when the project never starts SimpleCov itself.
const SIMPLECOV_PRELOAD: &str = r#"# Written by OpenIDEA for Run with Coverage.
begin
  require "simplecov"
rescue LoadError
  # `bundle exec` is a Ruby process too and loads this before Bundler puts the project's gems on
  # the load path; the Ruby it starts loads bundler/setup first and finds SimpleCov.
  return
end
SimpleCov.coverage_dir(ENV.fetch("OPENIDEA_COVERAGE_DIR"))
SimpleCov.start do
  add_filter %r{^/(test|spec|features)/}
  enable_coverage :branch
end
"#;

/// Files where a project conventionally starts SimpleCov.
const SIMPLECOV_STARTERS: &[&str] =
    &[".simplecov", "spec/spec_helper.rb", "spec/rails_helper.rb", "test/test_helper.rb", "test/minitest_helper.rb"];

fn ruby(root: &Path, config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    let bundled = [dir, root].iter().any(|d| d.join("Gemfile").is_file());
    let mentions = |file: &str| {
        [dir, root].iter().any(|d| std::fs::read_to_string(d.join(file)).is_ok_and(|t| t.contains("simplecov")))
    };
    if bundled && !mentions("Gemfile.lock") && !mentions("Gemfile") {
        return missing(
            "simplecov",
            "Ruby coverage needs the simplecov gem in the project's Gemfile.",
            Some((vec![s("bundle"), s("add"), s("simplecov"), s("--group"), s("test")], dir)),
        );
    }
    let starts = |d: &Path| {
        SIMPLECOV_STARTERS.iter().any(|f| {
            std::fs::read_to_string(d.join(f))
                .is_ok_and(|t| t.contains("SimpleCov.start") || f.starts_with(".simplecov"))
        })
    };
    let mut config = config.clone();
    let resultset = if [dir, root].iter().any(|d| starts(d)) {
        // The project's own configuration decides where the report goes (default `coverage/`).
        // Drop the previous run's data: SimpleCov merges into it.
        let results = dir.join("coverage");
        let _ = std::fs::remove_file(results.join(".resultset.json"));
        results.join(".resultset.json")
    } else {
        let preload = out.join("openidea_simplecov.rb");
        if let Err(e) = std::fs::write(&preload, SIMPLECOV_PRELOAD) {
            return unsupported(format!("Cannot write the SimpleCov preload: {e}"));
        }
        config.env.insert(s("OPENIDEA_COVERAGE_DIR"), path(out));
        // `out` lives under the IDE's data directory, which may have spaces (RUBYOPT cannot take them).
        ide_run::ruby_preload::add(&mut config.env, out, "openidea_simplecov", true);
        out.join(".resultset.json")
    };
    let report = CoverageReportSpec::SimpleCov { path: resultset.into(), base: dir.to_path_buf().into() };
    ready("SimpleCov", &config, config.command.clone(), config.args.clone(), report)
}

fn python(config: &RunConfig, dir: &Path, out: &Path, py: wrap::PythonCommand) -> CoveragePrepared {
    if py.target.is_empty() {
        return unsupported("Coverage needs a Python script or module to run.");
    }
    let mut config = config.clone();
    let with =
        |extra: &[&str]| -> Vec<String> { py.interpreter.iter().cloned().chain(extra.iter().map(|e| s(e))).collect() };
    // Probes run before `COVERAGE_FILE` is set: its path is new for every run (`out` changes),
    // and the probe cache is keyed by the environment.
    if !wrap::probe(&with(&["-m", "coverage", "--version"]), dir, &config) {
        let install = match py.manager.as_deref() {
            Some("uv") => vec![s("uv"), s("add"), s("--dev"), s("coverage")],
            Some("poetry") => vec![s("poetry"), s("add"), s("--group"), s("dev"), s("coverage")],
            Some("pdm") => vec![s("pdm"), s("add"), s("-d"), s("coverage")],
            _ => with(&["-m", "pip", "install", "coverage"]),
        };
        return missing(
            "coverage",
            "Python coverage needs coverage.py in the project's interpreter.",
            Some((install, dir)),
        );
    }
    // `coverage lcov` arrived in coverage.py 6.3; older ones would only fail after the tests ran.
    if !wrap::probe(&with(&["-m", "coverage", "lcov", "--help"]), dir, &config) {
        let install = match py.manager.as_deref() {
            Some("uv") => vec![s("uv"), s("add"), s("--upgrade"), s("--dev"), s("coverage")],
            _ => with(&["-m", "pip", "install", "--upgrade", "coverage"]),
        };
        return missing(
            "coverage",
            "Python coverage needs coverage.py 6.3 or newer for the lcov report. Upgrade coverage.py to enable it.",
            Some((install, dir)),
        );
    }
    let data = out.join(".coverage");
    config.env.insert(s("COVERAGE_FILE"), path(&data));
    let lcov = out.join("lcov.info");
    let mut argv = with(&["-m", "coverage", "run", "--branch"]);
    argv.extend(py.target.iter().cloned());
    let report = CoverageReportSpec::Exported {
        runner: s("coverage.py"),
        // `--fail-under=0`: a `[report] fail_under` the run misses must not lose its report.
        argv: with(&["-m", "coverage", "lcov", "--fail-under=0", "-o", &path(&lcov)]),
        cwd: dir.to_path_buf().into(),
        env: config.env.clone(),
        lcov: lcov.into(),
    };
    let (command, args) = argv.split_first().map(|(c, a)| (c.clone(), a.to_vec())).unwrap_or_default();
    ready("coverage.py", &config, command, args, report)
}

/// `xcodebuild test` with coverage on, into a result bundle of its own (`xcode::prepare_test`
/// adds it at launch).
fn xcode(root: &Path, config: &RunConfig, out: &Path) -> CoveragePrepared {
    let mut config = config.clone();
    if let Some(at) = config.args.iter().position(|a| a == "-enableCodeCoverage") {
        config.args.drain(at..(at + 2).min(config.args.len()));
    }
    config.args.extend([s("-enableCodeCoverage"), s("YES")]);
    let bundle = out.join("coverage.xcresult");
    config.extras.params.insert(s(ide_run::xcode::RESULT_BUNDLE_PARAM), path(&bundle));
    let report = CoverageReportSpec::Xccov { bundle: bundle.into(), root: root.to_path_buf().into() };
    ready("xccov", &config, config.command.clone(), config.args.clone(), report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn cfg(kind: &str, command: &str, args: &[&str]) -> RunConfig {
        RunConfig {
            id: "t".into(),
            name: "t".into(),
            kind: kind.into(),
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: BTreeMap::new(),
            detected: true,
            is_test: true,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    fn launch(p: &CoveragePrepared) -> (&RunConfig, &CoverageReportSpec) {
        match p {
            CoveragePrepared::Ready { launch, report, .. } => (launch, report),
            other => panic!("not ready: {other:?}"),
        }
    }

    /// A fake Python interpreter answering coverage.py's probes with exit status 0 (`version`,
    /// `lcov` say whether that probe succeeds).
    fn fake_python(dir: &Path, version: bool, lcov: bool) -> String {
        let file = dir.join(if cfg!(windows) { "python.cmd" } else { "python" });
        let script = if cfg!(windows) {
            let version_fail = if version { "" } else { "if \"%~3\"==\"--version\" exit /b 1\r\n" };
            let lcov_fail = if lcov { "" } else { "if \"%~3\"==\"lcov\" exit /b 1\r\n" };
            format!("@echo off\r\n{version_fail}{lcov_fail}exit /b 0\r\n")
        } else {
            let version_fail = if version { "" } else { "[ \"$3\" = --version ] && exit 1\n" };
            let lcov_fail = if lcov { "" } else { "[ \"$3\" = lcov ] && exit 1\n" };
            format!("#!/bin/sh\n{version_fail}{lcov_fail}exit 0\n")
        };
        std::fs::write(&file, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        path(&file)
    }

    #[test]
    fn php_coverage_keeps_the_runner_and_selected_test() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("coverage data");
        for (command, script, runner) in [
            ("phpunit", None, "PHPUnit"),
            ("vendor/bin/pest", None, "Pest"),
            (r"C:\My Project\vendor\bin\phpunit.bat", None, "PHPUnit"),
            ("tools/pest.phar", None, "Pest"),
            ("php", Some("vendor/bin/phpunit"), "PHPUnit"),
            (r"C:\PHP\php.exe", Some(r"my tools\pest.phar"), "Pest"),
        ] {
            let mut config = cfg("phpunit", command, &["-c", "phpunit.xml", "--filter", "testDuty", "DutyTest.php"]);
            if let Some(script) = script {
                config.args.insert(0, s(script));
            }
            config.cwd = Some("app".into());
            config.env.insert(s("XDEBUG_MODE"), s("debug"));
            config.env.insert(s("APP_ENV"), s("test"));
            let original = config.clone();
            let plan = prepare(root.path(), &config, &out);
            let (run, report) = launch(&plan);
            let mut expected = original.clone();
            let at = usize::from(script.is_some());
            expected.args.splice(at..at, [s("--coverage-cobertura"), path(&out.join("coverage.cobertura.xml"))]);
            expected.env.insert(s("XDEBUG_MODE"), s("coverage"));
            assert_eq!(run, &expected);
            assert_eq!(config, original);
            assert!(matches!(report, CoverageReportSpec::Cobertura { runner: label, dir, base, .. }
                if label == runner && dir.0 == out && base.0 == root.path().join("app")));
        }
    }

    #[test]
    fn php_coverage_reads_only_this_runs_class_lines() {
        let root = tempfile::tempdir().unwrap();
        let out = root.path().join("first run");
        std::fs::create_dir(&out).unwrap();
        let config = cfg("phpunit", "vendor/bin/pest", &[]);
        let plan = prepare(root.path(), &config, &out);
        let (run, report) = launch(&plan);
        std::fs::write(
            &run.args[1],
            r#"<coverage><sources><source>src/Shipping</source></sources>
                <packages><package name="Charges.php"><classes><class filename="Charges.php">
                <methods><method name="dutyFree"><lines><line number="16" hits="2"/></lines></method></methods>
                <lines><line number="16" hits="2"/><line number="21" hits="0"/></lines>
                </class></classes></package></packages></coverage>"#,
        )
        .unwrap();
        let suite = crate::collect(report).unwrap();
        assert_eq!(suite.runner, "Pest");
        assert!(!suite.has_branches);
        assert_eq!(suite.files.len(), 1);
        let file = &suite.files[0];
        assert_eq!(file.path.0, root.path().join("src/Shipping/Charges.php"));
        assert_eq!((file.lines_covered, file.lines_total), (1, 2));
        assert_eq!((file.lines[0].line, file.lines[0].hits), (15, 2));
        assert_eq!((file.lines[1].line, file.lines[1].hits), (20, 0));

        let next = prepare(root.path(), &config, &root.path().join("second run"));
        let error = crate::collect(launch(&next).1).unwrap_err();
        assert_eq!(
            error.message,
            "the run produced no coverage report. Enable Xdebug or PCOV and configure the PHPUnit source filter."
        );
    }

    #[test]
    fn php_coverage_rejects_conflicting_flags_and_skips_wrappers() {
        let root = tempfile::tempdir().unwrap();
        for flag in ["--no-coverage", "--no-coverage=1", "--coverage-cobertura", "--coverage-cobertura=own.xml"] {
            let config = cfg("phpunit", "php", &["vendor/bin/pest", flag, "own.xml"]);
            let plan = prepare(root.path(), &config, root.path());
            let option = flag.split('=').next().unwrap();
            assert!(matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains(option)));
        }
        for config in [
            cfg("shell", "phpunit", &[]),
            cfg("php", "php", &["vendor/bin/pest"]),
            cfg("phpunit", "composer", &["test"]),
            cfg("phpunit", "php.cmd", &["vendor/bin/pest"]),
            cfg("phpunit", r"tools\php.bat", &["phpunit.phar"]),
            cfg("phpunit", "php", &["-d", "xdebug.mode=coverage", "vendor/bin/phpunit"]),
            cfg("phpunit", "php", &["test.php"]),
            cfg("phpunit", "my-pest", &[]),
        ] {
            assert!(matches!(prepare(root.path(), &config, root.path()), CoveragePrepared::Unsupported { .. }));
        }
    }

    #[test]
    fn go_test_gets_a_cover_profile() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("go.mod"), "module example.com/m\n").unwrap();
        let out = dir.path().join("out");
        let p = prepare(dir.path(), &cfg("go", "go", &["test", "./...", "-run", "X"]), &out);
        let (l, report) = launch(&p);
        assert_eq!(l.args[0], "test");
        assert!(l.args[1].starts_with("-coverprofile=") && l.args[1].ends_with("cover.out"));
        assert_eq!(&l.args[2..], ["./...", "-run", "X"]);
        assert!(matches!(report, CoverageReportSpec::GoProfile { module, .. } if module == "example.com/m"));
    }

    #[test]
    fn go_builds_that_run_nothing_are_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        let mut build = cfg("go", "go", &["build", "."]);
        assert!(matches!(prepare(dir.path(), &build, dir.path()), CoveragePrepared::Unsupported { .. }));
        build.extras.params = BTreeMap::from([(s("goKind"), s("build")), (s("runAfterBuild"), s("false"))]);
        assert!(matches!(prepare(dir.path(), &build, dir.path()), CoveragePrepared::Unsupported { .. }));
        for args in [&["vet", "."][..], &[]] {
            let plan = prepare(dir.path(), &cfg("go", "go", args), dir.path());
            assert!(matches!(plan, CoveragePrepared::Unsupported { .. }));
        }
    }

    #[cfg(unix)]
    #[test]
    fn go_programs_need_go_1_20() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let go = dir.path().join("go");
        for (version, supported) in
            [("go1.19.13", false), ("go1.9", false), ("go1.20", true), ("go1.21rc2", true), ("devel go1.28-abc", true)]
        {
            std::fs::write(&go, format!("#!/bin/sh\n[ \"$1\" = list ] || echo '{version}'\n")).unwrap();
            std::fs::set_permissions(&go, std::fs::Permissions::from_mode(0o755)).unwrap();
            match prepare(dir.path(), &cfg("go", &path(&go), &["run", "."]), dir.path()) {
                CoveragePrepared::Ready { .. } => assert!(supported, "{version}"),
                CoveragePrepared::Unsupported { reason } => assert!(!supported && reason.contains(version), "{reason}"),
                other => panic!("{other:?}"),
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn go_programs_need_their_module_list() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let go = dir.path().join("go");
        // GO111MODULE=off: the program runs, but nothing maps its import paths to files.
        std::fs::write(&go, "#!/bin/sh\n[ \"$1\" = env ] && echo go1.27.5\n").unwrap();
        std::fs::set_permissions(&go, std::fs::Permissions::from_mode(0o755)).unwrap();
        let plan = prepare(dir.path(), &cfg("go", &path(&go), &["run", "."]), dir.path());
        assert!(matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains("go list -m")));
        // No Go at all: launch, and let the run say so.
        let plan = prepare(dir.path(), &cfg("go", &path(&dir.path().join("none/go")), &["run", "."]), dir.path());
        assert!(matches!(plan, CoveragePrepared::Ready { .. }));
    }

    /// Runs real programs of a two-module workspace; skipped without Go.
    #[test]
    fn go_programs_report_every_module_of_the_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let root = &dunce::canonicalize(tmp.path()).unwrap().join("my work");
        for (rel, text) in [
            ("go.work", "go 1.20\nuse (\n\t./app\n\t./lib\n)\n"),
            ("app/go.mod", "module example.com/app\ngo 1.20\n"),
            (
                "app/cmd/srv/main.go",
                "package main\n\nimport (\n\t\"example.com/lib\"\n\t\"os\"\n)\n\nfunc main() {\n\tif lib.Pick(os.Args[1]) {\n\t\tos.Exit(3)\n\t}\n\tpanic(\"boom\")\n}\n",
            ),
            ("lib/go.mod", "module example.com/lib\ngo 1.20\n"),
            (
                "lib/lib.go",
                "package lib\n\nfunc Pick(s string) bool {\n\tif s == \"exit\" {\n\t\treturn true\n\t}\n\treturn false\n}\n",
            ),
        ] {
            let file = root.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        if !wrap::probe(&[s("go"), s("version")], root, &cfg("go", "go", &[])) {
            eprintln!("skipped: no Go toolchain");
            return;
        }
        let main = (root.join("app/cmd/srv/main.go"), vec![(9, true), (10, true), (12, false)]);
        let lib = (root.join("lib/lib.go"), vec![(4, true), (5, true), (7, false)]);

        let mut package = cfg("go", "go", &["run", "./cmd/srv", "exit"]);
        package.cwd = Some(Path::new("app").into());
        let mut file = cfg("go", "go", &["run", "main.go", "exit"]);
        file.cwd = Some(Path::new("app/cmd/srv").into());
        let moved = cfg("go", "go", &["run", "-C", "app", "./cmd/srv", "exit"]);
        std::fs::write(root.join("run.env"), format!("GOWORK={}\n", path(&root.join("work/go.work")))).unwrap();
        let mut env_file = package.clone();
        env_file.extras.env_files = vec![s("run.env")];
        let mut panics = package.clone();
        panics.args[2] = s("panic");
        let mut typed = cfg("go", "go", &["build", "./cmd/srv"]);
        typed.extras.params = [
            ("goKind", "build"),
            ("scope", "package"),
            ("target", "./cmd/srv"),
            ("module", "app"),
            ("runAfterBuild", "true"),
            ("programArgv", r#"["exit"]"#),
        ]
        .map(|(k, v)| (s(k), s(v)))
        .into();
        let mut directory = typed.clone();
        directory.extras.params.insert(s("scope"), s("directory"));
        for (name, config) in [
            ("package", package),
            ("file", file),
            ("moved", moved),
            ("typed", typed),
            ("directory", directory),
            ("panics", panics),
            ("env file", env_file),
        ] {
            if name == "env file" {
                // Only the `.env` file names the workspace now.
                std::fs::remove_file(root.join("go.work")).unwrap();
                std::fs::create_dir(root.join("work")).unwrap();
                std::fs::write(root.join("work/go.work"), "go 1.20\nuse (\n\t../app\n\t../lib\n)\n").unwrap();
            }
            let out = root.join("coverage data").join(name);
            std::fs::create_dir_all(&out).unwrap();
            let plan = prepare(root, &config, &out);
            let (run, report) = launch(&plan);
            assert!(run.args.contains(&s("-cover")));
            let steps = match ide_run::go::plan(root, run).unwrap() {
                Some(plan) => vec![plan.build, plan.run.unwrap()],
                None => vec![run.clone()],
            };
            for mut step in steps {
                step.env = ide_run::configured_env(root, &step).unwrap();
                let _ = std::process::Command::new(&step.command)
                    .args(&step.args)
                    .current_dir(wrap::run_dir(root, &step))
                    .envs(&step.env)
                    .output()
                    .unwrap();
            }
            if name == "panics" {
                let error = crate::collect(report).unwrap_err();
                assert!(error.message.contains("left no coverage data"), "{}", error.message);
            } else {
                let suite = crate::collect(report).unwrap();
                assert_eq!(suite.files.len(), 2, "{name}");
                for (file, (path, lines)) in suite.files.iter().zip([&main, &lib]) {
                    assert_eq!(&file.path.0, path, "{name}");
                    for (line, hit) in lines {
                        let found = file.lines.iter().find(|l| l.line + 1 == *line).unwrap();
                        assert_eq!(found.hits > 0, *hit, "{name} {} line {line}", path.display());
                    }
                }
            }
        }
    }

    #[test]
    fn maven_and_gradle_use_jacoco() {
        let dir = tempfile::tempdir().unwrap();
        let p = prepare(dir.path(), &cfg("maven", "./mvnw", &["test", "-Dtest=CalcTest"]), dir.path());
        let (l, _) = launch(&p);
        assert_eq!(l.args[0], "org.jacoco:jacoco-maven-plugin:prepare-agent");
        assert!(l.args.contains(&"org.jacoco:jacoco-maven-plugin:report".to_owned()));
        assert!(matches!(
            prepare(dir.path(), &cfg("maven", "mvn", &["package"]), dir.path()),
            CoveragePrepared::Unsupported { .. }
        ));

        let p = prepare(dir.path(), &cfg("gradle", "./gradlew", &[":app:test", "--tests", "*Calc"]), dir.path());
        let (l, report) = launch(&p);
        assert_eq!(l.args[0], "--init-script");
        let script = std::fs::read_to_string(&l.args[1]).unwrap();
        assert!(script.contains("p.apply plugin: 'jacoco'"), "{script}");
        // `Report.required` is Gradle 6.1+, `configureEach` 4.9+ (#3864).
        assert!(script.contains("else xml.enabled = true") && script.contains(": tasks.all(action)"), "{script}");
        assert!(matches!(report, CoverageReportSpec::Jacoco { .. }));
    }

    #[test]
    fn vitest_scripts_run_the_runner_with_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("package.json"), r#"{"scripts":{"test":"vitest run","t2":"tsc && jest"}}"#).unwrap();
        let config = cfg("npm", "pnpm", &["run", "test", "--", "a.test.ts"]);
        // No provider package: install hint.
        match prepare(root, &config, root) {
            CoveragePrepared::MissingTool { install: Some(i), .. } => {
                assert_eq!(i.args, ["add", "-D", "@vitest/coverage-v8"])
            }
            other => panic!("{other:?}"),
        }
        // ... pinned to the installed vitest.
        let vitest = root.join("node_modules/vitest");
        std::fs::create_dir_all(&vitest).unwrap();
        std::fs::write(vitest.join("package.json"), r#"{"version":"2.1.9"}"#).unwrap();
        match prepare(root, &config, root) {
            CoveragePrepared::MissingTool { install: Some(i), .. } => {
                assert_eq!(i.args, ["add", "-D", "@vitest/coverage-v8@2.1.9"])
            }
            other => panic!("{other:?}"),
        }
        let pkg = root.join("node_modules/@vitest/coverage-v8");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(pkg.join("package.json"), "{}").unwrap();
        let bin = root.join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(if cfg!(windows) { "vitest.cmd" } else { "vitest" }), "").unwrap();
        let p = prepare(root, &config, root);
        let (l, _) = launch(&p);
        assert!(l.command.contains("node_modules"));
        assert_eq!(&l.args[..2], ["run", "a.test.ts"]);
        assert!(l.args.contains(&"--coverage.reporter=lcov".to_owned()));

        // A compound script: arguments go after `--`.
        let p = prepare(root, &cfg("npm", "npm", &["run", "t2"]), root);
        let (l, _) = launch(&p);
        assert_eq!(l.command, "npm");
        assert_eq!(&l.args[..3], ["run", "t2", "--"]);
        assert!(l.args.contains(&"--coverage".to_owned()));
    }

    #[test]
    fn cargo_without_llvm_cov_suggests_installing_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = cfg("cargo", "cargo", &["test"]);
        // A search path without cargo: the probe fails.
        config.env.insert("PATH".into(), dir.path().to_string_lossy().into_owned());
        config.command = dir.path().join("cargo").to_string_lossy().into_owned();
        match prepare(dir.path(), &config, dir.path()) {
            CoveragePrepared::MissingTool { tool, install: Some(i), .. } => {
                assert_eq!(tool, "cargo-llvm-cov");
                assert_eq!(i.args, ["install", "cargo-llvm-cov"]);
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            prepare(dir.path(), &cfg("cargo", "cargo", &["build"]), dir.path()),
            CoveragePrepared::Unsupported { .. }
        ));
    }

    #[test]
    fn python_without_lcov_exporter_suggests_upgrading_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let out = root.join("out");
        let python = fake_python(root, true, false);
        let config = cfg("pytest", &python, &["-m", "pytest"]);
        match prepare(root, &config, &out) {
            CoveragePrepared::MissingTool { tool, message, install: Some(i) } => {
                assert_eq!(tool, "coverage");
                assert!(message.contains("coverage.py 6.3 or newer for the lcov report"), "{message}");
                assert!(message.contains("Upgrade coverage.py to enable it"), "{message}");
                assert_eq!(i.command, python);
                assert_eq!(i.args, ["-m", "pip", "install", "--upgrade", "coverage"]);
                assert_eq!(i.cwd.unwrap().0, root.to_path_buf());
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn python_with_lcov_exporter_plans_the_export() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let out = root.join("out dir");
        let lcov = out.join("lcov.info");
        let python = fake_python(root, true, true);
        let config = cfg("pytest", &python, &["-m", "pytest", "tests"]);
        match prepare(root, &config, &out) {
            CoveragePrepared::Ready { runner, launch, report } => {
                assert_eq!(runner, "coverage.py");
                assert_eq!(launch.command, python);
                assert_eq!(launch.args, ["-m", "coverage", "run", "--branch", "-m", "pytest", "tests"]);
                assert_eq!(launch.env["COVERAGE_FILE"], path(&out.join(".coverage")));
                match report {
                    CoverageReportSpec::Exported { runner, argv, cwd, env, lcov: report_path } => {
                        assert_eq!(runner, "coverage.py");
                        assert_eq!(
                            argv,
                            [
                                python.clone(),
                                s("-m"),
                                s("coverage"),
                                s("lcov"),
                                s("--fail-under=0"),
                                s("-o"),
                                path(&lcov),
                            ]
                        );
                        assert_eq!(cwd.0, root.to_path_buf());
                        assert_eq!(env["COVERAGE_FILE"], path(&out.join(".coverage")));
                        assert_eq!(report_path.0, lcov);
                    }
                    other => panic!("{other:?}"),
                }
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn python_without_coverage_keeps_its_install_hint() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let python = fake_python(root, false, false);
        match prepare(root, &cfg("pytest", &python, &["-m", "pytest"]), root) {
            CoveragePrepared::MissingTool { tool, message, install: Some(i) } => {
                assert_eq!(tool, "coverage");
                assert_eq!(message, "Python coverage needs coverage.py in the project's interpreter.");
                assert_eq!(i.command, python);
                assert_eq!(i.args, ["-m", "pip", "install", "coverage"]);
            }
            other => panic!("{other:?}"),
        }
    }

    /// `bundle exec` loads the preload before Bundler sets up the project's gems: without SimpleCov
    /// on the load path it must step aside instead of failing the launcher.
    #[test]
    fn simplecov_preload_tolerates_a_ruby_without_the_gem() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("out dir");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("openidea_simplecov.rb"), SIMPLECOV_PRELOAD).unwrap();
        let status = std::process::Command::new("ruby")
            .args(["-e", "exit 0"])
            .env("RUBYLIB", &out)
            .env("RUBYOPT", "-ropenidea_simplecov")
            .env("OPENIDEA_COVERAGE_DIR", &out)
            .env("GEM_HOME", dir.path().join("empty gems"))
            .env("GEM_PATH", dir.path().join("empty gems"))
            .status();
        // No Ruby on this machine: nothing to check.
        let Ok(status) = status else { return };
        assert!(status.success());
    }

    #[test]
    fn ruby_runs_get_simplecov() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // The IDE's data directory has spaces on macOS (`Application Support`).
        let out = root.join("out dir");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(root.join("Gemfile"), "source 'https://rubygems.org'\n").unwrap();
        let config = cfg("rspec", "bundle", &["exec", "rspec"]);
        // Bundler project without the gem: install hint.
        match prepare(root, &config, &out) {
            CoveragePrepared::MissingTool { tool, install: Some(i), .. } => {
                assert_eq!(tool, "simplecov");
                assert_eq!(i.args, ["add", "simplecov", "--group", "test"]);
            }
            other => panic!("{other:?}"),
        }
        // Gem present, never started: preloaded through RUBYOPT, report in `out`.
        std::fs::write(root.join("Gemfile"), "gem 'simplecov'\n").unwrap();
        let p = prepare(root, &config, &out);
        let (l, report) = launch(&p);
        assert_eq!(
            (l.command.as_str(), l.args.as_slice()),
            ("bundle", ["exec".to_owned(), "rspec".to_owned()].as_slice())
        );
        assert!(l.env["RUBYOPT"].contains("-ropenidea_simplecov"));
        assert!(std::env::split_paths(&l.env["RUBYLIB"]).any(|d| d == out));
        assert_eq!(l.env["OPENIDEA_COVERAGE_DIR"], out.to_string_lossy());
        assert!(out.join("openidea_simplecov.rb").is_file());
        assert!(
            matches!(report, CoverageReportSpec::SimpleCov { path, .. } if (path.as_ref() as &Path).starts_with(&out))
        );
        // Started by the project: untouched environment, stale data dropped, report in `coverage/`.
        std::fs::create_dir_all(root.join("test")).unwrap();
        std::fs::create_dir_all(root.join("coverage")).unwrap();
        std::fs::write(root.join("coverage/.resultset.json"), "{}").unwrap();
        std::fs::write(root.join("test/test_helper.rb"), "require 'simplecov'\nSimpleCov.start\n").unwrap();
        let p = prepare(root, &cfg("ruby", "ruby", &["-Ilib", "test/a_test.rb"]), &out);
        let (l, report) = launch(&p);
        assert!(!l.env.contains_key("RUBYOPT"));
        assert_eq!(l.args, ["-Ilib", "test/a_test.rb"]);
        assert!(!root.join("coverage/.resultset.json").exists());
        assert!(
            matches!(report, CoverageReportSpec::SimpleCov { path, .. } if (path.as_ref() as &Path).ends_with("coverage/.resultset.json"))
        );
    }

    #[test]
    fn xcode_tests_turn_coverage_on_into_their_own_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let config = cfg("xcode-test", "xcodebuild", &["test", "-scheme", "App", "-enableCodeCoverage", "NO"]);
        let p = prepare(dir.path(), &config, dir.path());
        let (l, report) = launch(&p);
        assert_eq!(l.args, ["test", "-scheme", "App", "-enableCodeCoverage", "YES"]);
        let bundle = dir.path().join("coverage.xcresult");
        assert_eq!(l.extras.params[ide_run::xcode::RESULT_BUNDLE_PARAM], bundle.to_string_lossy());
        assert!(matches!(report, CoverageReportSpec::Xccov { bundle: b, .. } if (b.as_ref() as &Path) == bundle));

        // A trailing flag without a value is replaced too.
        let config = cfg("xcode-test", "xcodebuild", &["test", "-enableCodeCoverage"]);
        let p = prepare(dir.path(), &config, dir.path());
        assert_eq!(launch(&p).0.args, ["test", "-enableCodeCoverage", "YES"]);
    }

    #[test]
    fn unknown_commands_are_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            prepare(dir.path(), &cfg("make", "make", &["all"]), dir.path()),
            CoveragePrepared::Unsupported { .. }
        ));
    }

    /// The coverage init script on a real Gradle, with and without Isolated Projects (#8261).
    /// Needs `JAVA_HOME` and Gradle (`OPENIDEA_TEST_GRADLE`, else `gradle` on the search path).
    #[test]
    fn gradle_init_script_configures_each_project() {
        let gradle = std::env::var_os("JAVA_HOME").and_then(|_| {
            std::env::var_os("OPENIDEA_TEST_GRADLE")
                .map(std::path::PathBuf::from)
                .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()))
        });
        let Some(gradle) = gradle else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return;
        };
        let version = std::process::Command::new(&gradle).arg("--version").output().unwrap();
        let version =
            String::from_utf8_lossy(&version.stdout).lines().find_map(|l| l.strip_prefix("Gradle ").map(str::to_owned));
        let mut parts = version
            .expect("a `Gradle x.y` line")
            .trim()
            .split('.')
            .map(|p| p.parse::<u32>().unwrap_or(0))
            .collect::<Vec<_>>();
        parts.resize(2, 0);
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let script = base.join("coverage.init.gradle");
        std::fs::write(&script, GRADLE_INIT).unwrap();
        for (name, props) in [
            ("plain", ""),
            (
                "isolated",
                "org.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n",
            ),
        ] {
            if name == "isolated" && (parts[0], parts[1]) < (8, 8) {
                // Before Gradle 8.8 the script keeps reading every project, as the plain build checked.
                continue;
            }
            let root = base.join(name);
            for (rel, text) in [
                ("gradle.properties", format!("org.gradle.daemon=false\n{props}")),
                ("settings.gradle", "include 'lib'\n".to_owned()),
                ("build.gradle", String::new()),
                (
                    "lib/build.gradle",
                    "plugins { id 'java' }\nrepositories { mavenCentral() }\n\
                     dependencies { testImplementation 'org.junit.jupiter:junit-jupiter:5.11.0'; \
                     testRuntimeOnly 'org.junit.platform:junit-platform-launcher' }\n\
                     test { useJUnitPlatform() }\n"
                        .to_owned(),
                ),
                (
                    "lib/src/main/java/l/L.java",
                    "package l;\npublic class L { public static int one() { return 1; } }\n".to_owned(),
                ),
                (
                    "lib/src/test/java/l/LTest.java",
                    "package l;\nclass LTest { @org.junit.jupiter.api.Test void one() { L.one(); } }\n".to_owned(),
                ),
            ] {
                let path = root.join(rel);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, text).unwrap();
            }
            let report = root.join("lib/build/reports/jacoco/test/jacocoTestReport.xml");
            // With Isolated Projects the configuration cache is on: a miss, then a hit.
            for pass in if name == "isolated" { &["miss", "hit"][..] } else { &["run"][..] } {
                // Fresh test results and execution data, so each pass runs the tests under the agent.
                for dir in ["lib/build/jacoco", "lib/build/test-results", "lib/build/reports"] {
                    let _ = std::fs::remove_dir_all(root.join(dir));
                }
                let out = std::process::Command::new(&gradle)
                    .args(["--console=plain", "--init-script"])
                    .arg(&script)
                    .arg(":lib:test")
                    .current_dir(&root)
                    .output()
                    .unwrap();
                let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
                assert!(out.status.success(), "{name} {pass}:\n{text}");
                let xml =
                    std::fs::read_to_string(&report).unwrap_or_else(|_| panic!("{name} {pass}: no report\n{text}"));
                assert_eq!(text.contains("Reusing configuration cache."), *pass == "hit", "{name} {pass}:\n{text}");
                let method =
                    xml.split(r#"<method name="one" desc="()I""#).nth(1).and_then(|m| m.split("</method>").next());
                assert!(
                    method.is_some_and(|m| m.contains(r#"<counter type="LINE" missed="0" covered="1"/>"#)),
                    "{name} {pass}: {xml}"
                );
            }
        }
    }
}
