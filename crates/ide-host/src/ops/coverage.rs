//! Run with Coverage: launch plans and coverage reports.
use crate::Host;
use ide_command::command;

use super::blocking;
use ide_core::{IdeError, IdeResult, IpcPath};
use ide_coverage::{CoveragePrepared, CoverageReportSpec, CoverageSuite};
use ide_run::RunConfig;

/// Output directories kept per kind (older runs' data is deleted).
pub const KEEP_RUNS: usize = 10;

/// How to run `config` with coverage: the command to launch and where its report will be,
/// or which tool is missing.
#[command(trust = trusted)]
pub async fn coverage_prepare(host: &Host, window: &str, config: RunConfig) -> IdeResult<CoveragePrepared> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let mut config = config;
    if ide_coverage::is_php_test(&config) {
        let settings = project.settings.effective();
        let target = config.extras.target.as_deref().or_else(|| ide_sdk::apply::run_target(&config, &settings));
        if target.is_some_and(|id| !id.is_empty()) {
            return Ok(CoveragePrepared::Unsupported {
                reason: "PHP test coverage requires a local run target.".into(),
            });
        }
        // Keep the report on this machine even if the default target changes before launch.
        config.extras.target = Some(String::new());
    }
    let (root, cache) = (project.root.clone(), project.cache_dir.join("coverage"));
    blocking(move || {
        let out = ide_run::wrap::new_output_dir(&cache, KEEP_RUNS)?;
        Ok(ide_coverage::prepare(&root, &config, &out))
    })
    .await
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

ide_command::domain!(coverage: coverage_collect, coverage_import, coverage_prepare);

#[cfg(test)]
mod tests {
    use super::*;
    use ide_workspace::SettingsScope;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn php_coverage_only_runs_on_the_local_machine() {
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
