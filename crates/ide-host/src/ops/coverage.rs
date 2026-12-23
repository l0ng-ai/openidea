//! Run with Coverage: launch plans and coverage reports.
use crate::Host;
use ide_command::command;

use super::blocking;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath};
use ide_coverage::{CoveragePrepared, CoverageReportSpec, CoverageSuite, JacocoJars};
use ide_run::RunConfig;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Output directories kept per kind (older runs' data is deleted).
pub const KEEP_RUNS: usize = 10;

const JACOCO_VERSION: &str = "0.8.16";
/// Artifact, file name after the version, SHA-256.
const JACOCO_AGENT: (&str, &str, &str) =
    ("org.jacoco.agent", "runtime", "37ae2f374ad77e85c59c6e5b46565226c3ac3cb460ac19de0bcb844ac2f43e33");
const JACOCO_CLI: (&str, &str, &str) =
    ("org.jacoco.cli", "nodeps", "1f2a806225623fbd9f53d1ee0e42a6975323de0adebe01c12fc464ed147d756a");

/// How to run `config` with coverage: the command to launch and where its report will be,
/// or which tool is missing. A Java application comes with its classpath resolved.
#[command(trust = trusted)]
pub async fn coverage_prepare(host: &Host, window: &str, config: RunConfig) -> IdeResult<CoveragePrepared> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let mut config = config;
    let local_only = if ide_coverage::is_php_test(&config) {
        Some("PHP test coverage requires a local run target.")
    } else if ide_coverage::is_go_program(&config) {
        Some("Coverage of Go programs requires a local run target.")
    } else {
        None
    };
    if let Some(reason) = local_only {
        let settings = project.settings.effective();
        let target = config.extras.target.as_deref().or_else(|| ide_sdk::apply::run_target(&config, &settings));
        if target.is_some_and(|id| !id.is_empty()) {
            return Ok(CoveragePrepared::Unsupported { reason: reason.into() });
    let java = ide_coverage::is_java_application(&config);
    if java || ide_coverage::is_php_test(&config) {
        let settings = project.settings.effective();
        let target = config.extras.target.as_deref().or_else(|| ide_sdk::apply::run_target(&config, &settings));
        if target.is_some_and(|id| !id.is_empty()) {
            return Ok(CoveragePrepared::Unsupported {
                reason: if java {
                    "Coverage of Java applications requires a local run target.".into()
                } else {
                    "PHP test coverage requires a local run target.".into()
                },
            });
        }
        // Keep the report on this machine even if the default target changes before launch.
        config.extras.target = Some(String::new());
    }
    // An application may outlive many test runs, whose output must not push its own out.
    let cache = project.cache_dir.join(if java { "coverage-app" } else { "coverage" });
    let root = project.root.clone();
    let (data_dir, registries_only) = (host.local_data_dir.clone(), host.configured_registries_only());
    blocking(move || {
        let out = ide_run::wrap::new_output_dir(&cache, KEEP_RUNS)?;
        if !java {
            return Ok(ide_coverage::prepare(&root, &config, &out));
        }
        let jars = JacocoJars {
            agent: jacoco_jar(&data_dir, JACOCO_AGENT, registries_only)?,
            cli: jacoco_jar(&data_dir, JACOCO_CLI, registries_only)?,
        };
        let module = config.extras.module.as_deref().map(|m| ide_core::project_roots::resolve(&root, Path::new(m)));
        let mut sources = super::debug::java_source_roots(&project);
        // Another module may have a file of the same package and name.
        sources.sort_by_key(|dir| !module.as_ref().is_some_and(|module| dir.starts_with(module)));
        Ok(ide_coverage::prepare_java(&root, &config, &out, &jars, sources))
    })
    .await
}

/// A JaCoCo jar, downloaded once from Maven Central; with only the configured package
/// registries allowed (Settings › Tools › Download Mirrors), only one downloaded before.
fn jacoco_jar(
    data_dir: &Path,
    (artifact, classifier, sha256): (&str, &str, &str),
    registries_only: bool,
) -> IdeResult<PathBuf> {
    let name = format!("{artifact}-{JACOCO_VERSION}-{classifier}.jar");
    let dest = data_dir.join("jacoco").join(&name);
    // One download at a time: a second launch waits for the first one's.
    static DOWNLOAD: Mutex<()> = Mutex::new(());
    let _download = DOWNLOAD.lock().unwrap_or_else(|e| e.into_inner());
    if dest.is_file() {
        return Ok(dest);
    }
    if registries_only {
        return Err(IdeError::unavailable(format!(
            "Coverage of Java applications needs {name}, and Settings › Tools › Download Mirrors allows only the \
             configured package registries, so it is not downloaded from Maven Central. Put it in {}.",
            data_dir.join("jacoco").display()
        )));
    }
    std::fs::create_dir_all(data_dir.join("jacoco"))?;
    let url = format!("https://repo1.maven.org/maven2/org/jacoco/{artifact}/{JACOCO_VERSION}/{name}");
    let partial = dest.with_extension("jar.part");
    let fetched = ide_tools::Http::new(&ide_core::tool_path::search_path())
        .map(ide_tools::Http::https_only)
        .and_then(|http| http.download(&url, &partial, None, &CancellationToken::new(), &|_| {}))
        .and_then(|()| {
            if ide_tools::sources::sha256_file(&partial)? != sha256 {
                let _ = std::fs::remove_file(&partial);
                return Err(IdeError::invalid("its checksum does not match"));
            }
            Ok(std::fs::rename(&partial, &dest)?)
        });
    fetched
        .map(|()| dest)
        .map_err(|e| IdeError::unavailable(format!("Cannot download {name} from Maven Central ({}).", e.message)))
}

/// Reads the report a coverage run left behind.
#[command(trust = trusted)]
pub async fn coverage_collect(host: &Host, window: &str, report: CoverageReportSpec) -> IdeResult<CoverageSuite> {
    host.require_trust(window)?;
    blocking(move || ide_coverage::collect(&report)).await
}

/// Reads a report collected elsewhere (CI): lcov, a Go cover profile or JaCoCo XML,
/// with paths mapped into this project.
#[command(trust = always)]
pub async fn coverage_import(host: &Host, window: &str, path: IpcPath) -> IdeResult<CoverageSuite> {
    // Also reads Cobertura XML, a SimpleCov resultset and coverage.py data files.
    let project = host.project(window)?;
    let (root, cache, config_dir) =
        (project.root.clone(), project.cache_dir.join("coverage-import"), host.config_dir.clone());
    let trusted = project.require_trust();
    blocking(move || {
        if !ide_coverage::is_data_file(&path) {
            return ide_coverage::import(&path, &root);
        }
        // coverage.py analyses the sources with the project's interpreter: that runs project code.
        trusted.map_err(|_| {
            IdeError::unavailable(
                "Reading a .coverage data file runs the project's Python. Trust the project, or import the output of `coverage xml`.",
            )
        })?;
        let python = super::sdk::effective_python(&config_dir, &project, path.parent()).ok_or_else(|| {
            IdeError::unavailable(
                "Reading a .coverage data file needs the project's Python interpreter. Choose one, or import the output of `coverage xml`.",
            )
        })?;
        let out = ide_run::wrap::new_output_dir(&cache, KEEP_RUNS)?;
        ide_coverage::import_data(&path, &root, &python, &out)
    })
    .await
}

/// Writes an HTML report of `suite`, shown as `name`, into `dir` (relative to the project, or `~/…`)
/// and returns its index page. Only files of the project get a page with their source: an imported
/// report can name any file of this machine.
#[command(trust = always)]
pub async fn coverage_write_report(
    host: &Host,
    window: &str,
    suite: CoverageSuite,
    name: String,
    dir: IpcPath,
) -> IdeResult<IpcPath> {
    let project = host.project(window)?;
    blocking(move || {
        let dir = match dir.strip_prefix("~") {
            Ok(rest) => std::env::home_dir().ok_or_else(|| IdeError::not_found("no home directory"))?.join(rest),
            Err(_) => project.root.join(&dir),
        };
        let roots: Vec<PathBuf> = std::iter::once(project.root.clone())
            .chain(project.content_roots())
            .filter_map(|root| ide_core::canonicalize(root).ok())
            .collect();
        let text = |path: &Path| {
            let real = ide_core::canonicalize(path).ok()?;
            super::fs::inside_any_root(&real, &roots).then(|| project.text_of(path).ok())?.filter(|t| !t.is_empty())
        };
        let index = ide_coverage::write_report(&suite, &name, &project.root, &dir, text)?;
        // Without `..` and links, which the built-in web server refuses, and under the root as the UI knows it.
        let real = ide_core::canonicalize(&index)?;
        let root = ide_core::canonicalize(&project.root)?;
        Ok(real.strip_prefix(&root).map_or_else(|_| real.clone(), |rest| project.root.join(rest)).into())
    })
    .await
}

ide_command::domain!(coverage: coverage_collect, coverage_import, coverage_prepare, coverage_write_report);

#[cfg(test)]
mod tests {
    use super::*;
    use ide_workspace::SettingsScope;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_report_has_the_sources_of_the_project_only() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("a.ts"), "run();\r\n").unwrap();
        std::fs::write(root.join("logo.png"), b"\x89PNG\r\n\x1a\n\0\0").unwrap();
        std::fs::write(base.join("secret.txt"), "token").unwrap();
        let host = Host::new(crate::HostConfig::for_test(&base));
        host.open_project("main", &root).unwrap();
        let file = |path: PathBuf| ide_coverage::FileCoverage {
            path: path.into(),
            lines: vec![],
            lines_total: 1,
            lines_covered: 1,
            branches_total: 0,
            branches_covered: 0,
        };
        let suite = CoverageSuite {
            runner: "lcov".into(),
            has_branches: false,
            files: vec![
                file(root.join("a.ts")),
                file(root.join("logo.png")),
                file(root.join("../secret.txt")),
                file(base.join("secret.txt")),
            ],
        };
        let outside = PathBuf::from("../report").into();
        let index = coverage_write_report(&host, "main", suite.clone(), "ci".into(), outside).await.unwrap();
        assert_eq!(index.0, base.join("report/index.html"));
        let index =
            coverage_write_report(&host, "main", suite, "ci".into(), PathBuf::from("out/report").into()).await.unwrap();
        assert_eq!(index.0, root.join("out/report/index.html"));
        let text = std::fs::read_to_string(&index).unwrap();
        assert_eq!((text.matches("<a href=").count(), text.matches("secret.txt").count()), (1, 2));
        let source = std::fs::read_to_string(root.join("out/report/sources/1.html")).unwrap();
        assert!(source.contains("<td>run();</td>"), "{source}");
        assert!(!root.join("out/report/sources/2.html").exists());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn php_and_go_program_coverage_only_run_on_the_local_machine() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("phpunit.xml"), "<phpunit/>").unwrap();
        let host = Host::new(crate::HostConfig::for_test(temp.path()));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let mut config = ide_run::detect(&root).into_iter().find(|c| c.kind == "phpunit").unwrap();
        for (default, php, target, local) in [
            ("", "", None, true),
            ("", "", Some("unknown"), false),
            ("ssh", "", None, false),
            ("ssh", "local", None, true),
            ("", "docker", None, false),
            ("", "docker", Some(""), true),
            ("", "local", Some("ssh"), false),
        ] {
            project.settings.set(SettingsScope::Project, "run.defaultTarget", default.into()).unwrap();
            project.settings.set(SettingsScope::Project, "languages.php.runTarget", php.into()).unwrap();
            config.extras.target = target.map(str::to_owned);
            let plan = coverage_prepare(&host, "main", config.clone()).await.unwrap();
            // Go programs write their data where they run, too.
            if default == "ssh" || target.is_some() {
                let mut go = config.clone();
                (go.kind, go.command, go.args) = ("go".into(), "go".into(), vec!["run".into(), ".".into()]);
                let go_local = target == Some("") || (target.is_none() && default.is_empty());
                let plan = coverage_prepare(&host, "main", go).await.unwrap();
                let refused =
                    matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains("local run target"));
                assert_eq!(refused, !go_local);
            }
            if local {
                assert!(
                    matches!(plan, CoveragePrepared::Ready { launch, .. } if launch.extras.target.as_deref() == Some(""))
                );
            } else {
                assert!(matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains("local")));
            }
        }

        project.settings.set(SettingsScope::Project, "run.defaultTarget", "ssh".into()).unwrap();
        project.settings.set(SettingsScope::Project, "languages.php.runTarget", "".into()).unwrap();
        config.extras.target = None;
        config.command = "composer".into();
        config.args = vec!["test".into()];
        let plan = coverage_prepare(&host, "main", config).await.unwrap();
        assert!(matches!(plan, CoveragePrepared::Unsupported { reason } if reason.contains("No coverage runner")));
    }
}
