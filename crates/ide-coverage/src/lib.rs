//! Run with Coverage.
//!
//! [`prepare`] turns a run configuration into the command that runs it under
//! the runtime's coverage tool (or explains which tool is missing), and
//! [`collect`] reads the report that run left behind into a [`CoverageSuite`]:
//!
//! | runtime | tool | report |
//! |---|---|---|
//! | Rust (`cargo test` / `run` / `nextest`) | `cargo llvm-cov` | lcov |
//! | JS / TS (vitest, jest scripts) | the runner's `--coverage` | lcov |
//! | Node.js scripts | `c8` | lcov |
//! | Deno (`deno test` / `run` / `task`) | `DENO_COVERAGE_DIR`, then `deno coverage --lcov` | lcov |
//! | PHP (PHPUnit, Pest) | Xdebug or PCOV | Cobertura XML |
//! | Python (pytest, scripts) | coverage.py (`coverage run`, then `coverage lcov`) | lcov |
//! | Ruby (rspec, minitest, rake, scripts) | SimpleCov (`coverage/.resultset.json`) | SimpleCov resultset |
//! | Go (`go test`) | `-coverprofile` | Go cover profile |
//! | Go programs (`go run`, Go Build) | `-cover` (then `go tool covdata textfmt`) | Go cover profile |
//! | Maven / Gradle tests | JaCoCo (plugin goals / an init script) | JaCoCo XML |
//! | Java applications (a main class) | the JaCoCo agent, then JaCoCo's CLI | JaCoCo XML |
//! | Xcode tests (`xcodebuild test`) | `-enableCodeCoverage YES` | the result bundle, read with `xccov` |
//! | .NET (`dotnet test`) | coverlet.collector, or Microsoft.Testing.Extensions.CodeCoverage | Cobertura XML |
//!
//! Lines in the model are 0-based, like every IPC coordinate.

mod cobertura;
mod coveragepy;
mod deno;
mod dotnet;
mod goprofile;
mod import;
mod jacoco;
mod java_app;
mod lcov;
mod plan;
mod report;
mod simplecov;
mod xccov;

pub use coveragepy::is_data_file;
pub use import::{import, import_data};
pub use java_app::{JacocoJars, is_java_application, prepare_java};
pub use plan::{is_go_program, is_php_test, prepare};
pub use report::write_report;

use ide_core::{IdeError, IdeResult, IpcPath};
use ide_run::RunConfig;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Coverage of one source line.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LineCoverage {
    /// 0-based.
    pub line: u32,
    /// Execution count (JaCoCo: covered instructions); 0 = not covered.
    pub hits: u32,
    pub branches_total: u32,
    pub branches_covered: u32,
}

impl LineCoverage {
    /// Covered, but not every branch (or block) on the line.
    pub fn partial(&self) -> bool {
        self.hits > 0 && self.branches_covered < self.branches_total
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileCoverage {
    pub path: IpcPath,
    /// Sorted by line.
    pub lines: Vec<LineCoverage>,
    pub lines_total: u32,
    pub lines_covered: u32,
    pub branches_total: u32,
    pub branches_covered: u32,
}

/// One coverage run's report.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CoverageSuite {
    /// Tool that produced it, e.g. `cargo-llvm-cov`, `JaCoCo`.
    pub runner: String,
    /// Whether branch counts are meaningful (lcov `BRDA`, JaCoCo); Go profiles only have blocks.
    pub has_branches: bool,
    /// Sorted by path.
    pub files: Vec<FileCoverage>,
}

/// Where the report of a prepared run will be, and how to read it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum CoverageReportSpec {
    /// An lcov tracefile; relative `SF:` paths resolve against `base`.
    Lcov { runner: String, path: IpcPath, base: IpcPath },
    /// `go test -coverprofile`; import paths under `module` map to `module_dir`.
    GoProfile { path: IpcPath, module: String, module_dir: IpcPath },
    /// Data a program built with `go build -cover` left in `dir`, converted to a cover profile by
    /// `argv` first (`go tool covdata textfmt … -o=<profile>`). `modules` maps the main modules'
    /// paths to their directories.
    GoCovData {
        dir: IpcPath,
        argv: Vec<String>,
        cwd: IpcPath,
        env: BTreeMap<String, String>,
        profile: IpcPath,
        modules: BTreeMap<String, IpcPath>,
    },
    /// SimpleCov's `.resultset.json`; relative paths resolve against `base`.
    SimpleCov { path: IpcPath, base: IpcPath },
    /// Every JaCoCo XML report (Maven `target/site/jacoco`, Gradle `build/reports/jacoco`) under `dir`.
    Jacoco { dir: IpcPath },
    /// Execution data `exec` of the JaCoCo agent, reported for the class folders `classes` by
    /// JaCoCo's command line tool `cli`; `sources` are the source roots files are looked up in.
    JacocoExec { java: String, cli: IpcPath, exec: IpcPath, classes: Vec<IpcPath>, sources: Vec<IpcPath> },
    /// The Cobertura reports `dotnet test` left in its results directory `dir`: one per test
    /// project and target framework. `hint` explains why there might be none.
    Cobertura { runner: String, dir: IpcPath, base: IpcPath, hint: String },
    /// The tool's raw data is exported to lcov by `argv` first (coverage.py: `… -m coverage lcov -o <lcov>`).
    Exported { runner: String, argv: Vec<String>, cwd: IpcPath, env: BTreeMap<String, String>, lcov: IpcPath },
    /// An Xcode result bundle, read with `xcrun xccov`; only files under `root` are kept.
    Xccov { bundle: IpcPath, root: IpcPath },
}

/// A command line that installs a missing tool (run in the Run tool window).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallCommand {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<IpcPath>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum CoveragePrepared {
    Ready {
        runner: String,
        /// What to launch instead of the configuration.
        launch: Box<RunConfig>,
        report: CoverageReportSpec,
    },
    MissingTool {
        tool: String,
        message: String,
        install: Option<InstallCommand>,
    },
    Unsupported {
        reason: String,
    },
}

// Charge a unit per line or branch across all reports in a run, including duplicates.
// Allow large multi-module projects while bounding the number of in-memory map entries.
const MAX_WORK: u64 = 4_000_000;
// Sources may live on another machine. Bound a single expansion even without the source:
// a 100k-line Go block or 65k-way generated switch still fits.
const MAX_BLOCK_LINES: u64 = 100_000;
const MAX_LINE_BRANCHES: u32 = 65_535;
/// Go blocks are keyed by their `start,end` text, kept once per covered line; real ones are ~20 bytes.
const MAX_RANGE_LEN: usize = 64;
const MAX_REPORT_BYTES: u64 = 256 * 1024 * 1024;
const TOO_LARGE: &str = "The coverage report is too large to read.";
const INCOMPLETE: &str = "The coverage report is incomplete or contains invalid counts.";
const PATH_BYTES_PER_UNIT: u64 = 16;

/// Line data merged from one or more report records.
pub(crate) struct Accumulator {
    files: BTreeMap<PathBuf, BTreeMap<u32, LineAcc>>,
    pub(crate) has_branches: bool,
    spent: u64,
    limit: u64,
}

impl Default for Accumulator {
    fn default() -> Self {
        Self { files: BTreeMap::new(), has_branches: false, spent: 0, limit: MAX_WORK }
    }
}

#[derive(Default)]
struct LineAcc {
    hits: u64,
    /// Branch (or block) key → taken.
    branches: BTreeMap<String, bool>,
}

impl Accumulator {
    pub(crate) fn charge(&mut self, n: u64) -> IdeResult<()> {
        self.spent = self
            .spent
            .checked_add(n)
            .filter(|&total| total <= self.limit)
            .ok_or_else(|| IdeError::invalid(TOO_LARGE))?;
        Ok(())
    }

    pub(crate) fn line(&mut self, file: &Path, line: u32, hits: u64) {
        let acc = self.files.entry(file.to_path_buf()).or_default().entry(line).or_default();
        acc.hits = acc.hits.saturating_add(hits);
    }

    /// A branch outcome on `line`; the same `key` from several records counts once (taken if any).
    pub(crate) fn branch(&mut self, file: &Path, line: u32, key: String, taken: bool) {
        let acc = self.files.entry(file.to_path_buf()).or_default().entry(line).or_default();
        let b = acc.branches.entry(key).or_default();
        *b |= taken;
    }

    /// Declares `file` (a report entry without line data still lists the file).
    pub(crate) fn file(&mut self, file: &Path) {
        self.files.entry(file.to_path_buf()).or_default();
    }

    /// `file` for untrusted readers: charged by path length too, since thousands of distinct long
    /// paths cost memory even with no line data.
    pub(crate) fn declare_file(&mut self, file: &Path) -> IdeResult<()> {
        let bytes = file.as_os_str().len() as u64;
        // Every line lookup compares this path, and relocation walks its ancestors.
        if bytes > 4096 {
            return Err(IdeError::invalid(TOO_LARGE));
        }
        self.charge(1 + bytes / PATH_BYTES_PER_UNIT)?;
        self.files.entry(file.to_path_buf()).or_default();
        Ok(())
    }

    pub(crate) fn finish(self, runner: &str) -> CoverageSuite {
        let files = self
            .files
            .into_iter()
            .map(|(path, lines)| {
                let lines: Vec<LineCoverage> = lines
                    .into_iter()
                    .map(|(line, acc)| LineCoverage {
                        line,
                        hits: u32::try_from(acc.hits).unwrap_or(u32::MAX),
                        branches_total: acc.branches.len() as u32,
                        branches_covered: acc.branches.values().filter(|t| **t).count() as u32,
                    })
                    .collect();
                FileCoverage {
                    path: path.into(),
                    lines_total: lines.len() as u32,
                    lines_covered: lines.iter().filter(|l| l.hits > 0).count() as u32,
                    branches_total: lines.iter().map(|l| l.branches_total).sum(),
                    branches_covered: lines.iter().map(|l| l.branches_covered).sum(),
                    lines,
                }
            })
            .collect();
        CoverageSuite { runner: runner.to_owned(), has_branches: self.has_branches, files }
    }
}

/// Reads the report described by `spec` (running coverage.py's lcov or Go's covdata export first).
/// Reads the report described by `spec` (running the lcov export of coverage.py or Deno first).
/// Blocking: call from a blocking thread.
pub fn collect(spec: &CoverageReportSpec) -> IdeResult<CoverageSuite> {
    match spec {
        CoverageReportSpec::Lcov { runner, path, base } => {
            let text = read_report(path)?;
            Ok(lcov::parse(&text, base).finish(runner))
        }
        CoverageReportSpec::SimpleCov { path, base } => {
            let text = read_report(path)?;
            Ok(simplecov::parse(&text, base)?.finish("SimpleCov"))
        }
        CoverageReportSpec::GoProfile { path, module, module_dir } => {
            let text = read_report(path)?;
            Ok(goprofile::parse(&text, module, module_dir)
                .map_err(|e| IdeError::invalid(format!("{}: {}", path.display(), e.message)))?
                .finish("go test -cover"))
        }
        CoverageReportSpec::GoCovData { dir, argv, cwd, env, profile, modules } => {
            // The list of covered blocks is written at start, the counters only at a normal exit.
            let counted =
                std::fs::read_dir(dir)?.flatten().any(|e| e.file_name().to_string_lossy().starts_with("covcounters."));
            if !counted {
                return Err(IdeError::not_found(
                    "the program left no coverage data. Go writes it when main returns or the program calls os.Exit, not when a panic or a signal ends it. If you pass -coverpkg, it must include the main package.",
                ));
            }
            export(argv, cwd, env)?;
            let text = read_report(profile)?;
            Ok(goprofile::parse_modules(&text, modules)
                .map_err(|e| IdeError::invalid(format!("{}: {}", profile.display(), e.message)))?
                .finish("go build -cover"))
        }
        CoverageReportSpec::Jacoco { dir } => {
            let reports = jacoco::find_reports(dir);
            if reports.is_empty() {
                return Err(IdeError::not_found(format!("no JaCoCo report under {}", dir.display())));
            }
            let mut acc = Accumulator { has_branches: true, ..Default::default() };
            for report in reports {
                let xml = read_bounded(&report)?;
                let module = jacoco::module_dir(&report);
                jacoco::parse_into(&xml, &module, &mut acc)
                    .map_err(|e| IdeError::invalid(format!("{}: {}", report.display(), e.message)))?;
            }
            Ok(acc.finish("JaCoCo"))
        }
        CoverageReportSpec::JacocoExec { java, cli, exec, classes, sources } => {
            java_app::collect(java, cli, exec, classes, sources)
        }
        CoverageReportSpec::Cobertura { runner, dir, base, hint } => {
            let reports = dotnet::reports(dir);
            if reports.is_empty() {
                return Err(IdeError::not_found(format!("the run produced no coverage report. {hint}")));
            }
            let mut acc = Accumulator::default();
            for report in reports {
                let xml = read_bounded(&report)?;
                cobertura::parse_into(&xml, base, &mut acc)
                    .map_err(|e| IdeError::invalid(format!("{}: {}", report.display(), e.message)))?;
            }
            Ok(acc.finish(runner))
        }
        CoverageReportSpec::Exported { runner, argv, cwd, env, lcov } => {
            export(argv, cwd, env)?;
            let (program, args) =
                argv.split_first().ok_or_else(|| IdeError::invalid("empty coverage export command"))?;
            let out = ide_core::process::prepare_tool(Command::new(program).current_dir(cwd).envs(env), None)
                .args(args)
                .output()
                .map_err(|e| IdeError::unavailable(format!("cannot run {program}: {e}")))?;
            // Deno also fails after writing the report when the project's thresholds are missed;
            // it leaves an empty file when it could not write one.
            if !out.status.success() && !std::fs::metadata(lcov).is_ok_and(|m| m.len() > 0) {
                let text = ide_core::output_encoding::decode_tool_output(&out.stderr).trim().to_owned();
                let text = if text.is_empty() {
                    ide_core::output_encoding::decode_tool_output(&out.stdout).trim().to_owned()
                } else {
                    text
                };
                let hint = if text.ends_with("No coverage files found") {
                    format!(". {}", deno::NO_DATA)
                } else {
                    String::new()
                };
                return Err(IdeError::not_found(format!("exporting the coverage data failed: {text}{hint}")));
            }
            let text = read_report(lcov)?;
            Ok(lcov::parse(&text, cwd).finish(runner))
        }
        CoverageReportSpec::Xccov { bundle, root } => {
            if !bundle.exists() {
                return Err(IdeError::not_found(format!("the run produced no result bundle ({})", bundle.display())));
            }
            let report = xccov_json(&["--report", "--json"], bundle)?;
            let archive = xccov_json(&["--archive", "--json"], bundle)?;
            Ok(xccov::parse(&report, &archive, root)
                .map_err(|e| IdeError::invalid(format!("unexpected xccov output: {e}")))?
                .finish("xccov"))
        }
    }
}

/// Runs the command that converts a tool's raw data into a report.
fn export(argv: &[String], cwd: &Path, env: &BTreeMap<String, String>) -> IdeResult<()> {
    let (program, args) = argv.split_first().ok_or_else(|| IdeError::invalid("empty coverage export command"))?;
    let out = ide_core::process::prepare_tool(Command::new(program).current_dir(cwd).envs(env), None)
        .args(args)
        .output()
        .map_err(|e| IdeError::unavailable(format!("cannot run {program}: {e}")))?;
    if !out.status.success() {
        let text = ide_core::output_encoding::decode_tool_output(&out.stderr).trim().to_owned();
        let text = if text.is_empty() {
            ide_core::output_encoding::decode_tool_output(&out.stdout).trim().to_owned()
        } else {
            text
        };
        return Err(IdeError::not_found(format!("exporting the coverage data failed: {text}")));
    }
    Ok(())
}

/// `xcrun xccov view <args> <bundle>`'s output.
fn xccov_json(args: &[&str], bundle: &Path) -> IdeResult<String> {
    let out = ide_core::process::prepare(Command::new("xcrun").args(["xccov", "view"]).args(args).arg(bundle))
        .output()
        .map_err(|e| IdeError::unavailable(format!("cannot run xcrun xccov: {e}")))?;
    if !out.status.success() {
        let text = ide_core::output_encoding::decode_tool_output(&out.stderr).trim().to_owned();
        return Err(IdeError::not_found(format!("the result bundle has no coverage data: {text}")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// quick-xml can reach EOF while elements are still open.
fn report_event<'a>(
    reader: &mut quick_xml::Reader<&'a [u8]>,
    depth: &mut usize,
) -> IdeResult<quick_xml::events::Event<'a>> {
    use quick_xml::events::Event;
    let event = reader.read_event().map_err(|e| IdeError::invalid(e.to_string()))?;
    match event {
        Event::Start(_) => *depth += 1,
        Event::End(_) => *depth = depth.checked_sub(1).ok_or_else(|| IdeError::invalid(INCOMPLETE))?,
        Event::Eof if *depth != 0 => return Err(IdeError::invalid(INCOMPLETE)),
        _ => {}
    }
    Ok(event)
}

/// Reads a whole report; one too big to hold in memory fails like an over-budget one.
pub(crate) fn read_bounded(path: &Path) -> std::io::Result<String> {
    use std::io::{Error, ErrorKind, Read};
    let too_large = || Error::new(ErrorKind::InvalidData, format!("{}: {TOO_LARGE}", path.display()));
    let file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    if len > MAX_REPORT_BYTES {
        return Err(too_large());
    }
    let mut text = String::with_capacity(len as usize + 1);
    file.take(MAX_REPORT_BYTES + 1).read_to_string(&mut text)?;
    if text.len() as u64 > MAX_REPORT_BYTES {
        return Err(too_large());
    }
    Ok(text)
}

fn read_report(path: &Path) -> IdeResult<String> {
    read_bounded(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            IdeError::not_found(format!("the run produced no coverage report ({})", path.display()))
        }
        _ => e.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::error::ErrorKind;

    #[test]
    fn charge_rejects_excess_work_without_changing_data() {
        let mut acc = Accumulator { limit: 3, ..Default::default() };
        let f = Path::new("/p/a.rs");
        acc.charge(2).unwrap();
        acc.line(f, 0, 1);
        acc.branch(f, 0, "0:0".into(), true);
        acc.has_branches = true;

        assert_eq!(acc.charge(2).unwrap_err().kind, ErrorKind::InvalidInput);
        assert_eq!(acc.spent, 2);
        assert!(acc.has_branches);
        let line = &acc.files[f][&0];
        assert_eq!(line.hits, 1);
        assert!(line.branches["0:0"]);
        acc.charge(1).unwrap();
        assert_eq!(acc.spent, 3);
    }

    #[test]
    fn charge_rejects_overflow() {
        let mut acc = Accumulator { limit: u64::MAX, ..Default::default() };
        acc.charge(u64::MAX).unwrap();
        assert_eq!(acc.charge(1).unwrap_err().kind, ErrorKind::InvalidInput);
        assert_eq!(acc.spent, u64::MAX);
    }

    #[test]
    fn accumulator_merges_records_of_the_same_file() {
        let mut acc = Accumulator::default();
        let f = Path::new("/p/a.rs");
        acc.line(f, 0, 1);
        acc.line(f, 0, 2);
        acc.line(f, 3, 0);
        acc.branch(f, 0, "0:0".into(), true);
        acc.branch(f, 0, "0:1".into(), false);
        acc.branch(f, 0, "0:1".into(), false);
        acc.file(Path::new("/p/empty.rs"));
        let suite = acc.finish("t");
        assert_eq!(suite.files.len(), 2);
        let a = &suite.files[0];
        assert_eq!(a.path.as_ref() as &Path, f);
        assert_eq!((a.lines_total, a.lines_covered, a.branches_total, a.branches_covered), (2, 1, 2, 1));
        assert_eq!(a.lines[0], LineCoverage { line: 0, hits: 3, branches_total: 2, branches_covered: 1 });
        assert!(a.lines[0].partial());
        assert!(!a.lines[1].partial());
        assert_eq!(suite.files[1].lines_total, 0);
    }
}
