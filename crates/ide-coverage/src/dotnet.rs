//! `dotnet test` with coverage: coverlet.collector under VSTest,
//! Microsoft.Testing.Extensions.CodeCoverage under Microsoft.Testing.Platform.
//!
//! The run gets its own results directory, so only this run's reports are read.

use crate::plan::{missing, ready, unsupported};
use crate::{CoveragePrepared, CoverageReportSpec};
use ide_run::{RunConfig, wrap};
use std::path::{Path, PathBuf};

const COLLECTOR: &str = "coverlet.collector";
const CODE_COVERAGE: &str = "Microsoft.Testing.Extensions.CodeCoverage";

#[derive(Clone, Copy, PartialEq, Debug)]
enum Runner {
    VsTest,
    /// `global.json` selects the testing platform's `dotnet test`.
    Mtp,
    /// A testing-platform project run through the VSTest target: its options go after `--`.
    MtpLegacy,
}

/// What MSBuild says about a project: (testing-platform project, referenced packages).
fn evaluation(json: &str) -> Option<(bool, Vec<String>)> {
    let json: serde_json::Value = serde_json::from_str(&json[json.find('{')?..]).ok()?;
    let packages: Vec<String> = json["Items"]["PackageReference"]
        .as_array()?
        .iter()
        .filter_map(|p| p["Identity"].as_str().map(str::to_ascii_lowercase))
        .collect();
    let mtp = json["Properties"]
        .as_object()
        .is_some_and(|p| p.values().any(|v| v.as_str().is_some_and(|v| v.eq_ignore_ascii_case("true"))))
        || packages.iter().any(|p| p.starts_with("xunit.v3.mtp"));
    Some((mtp, packages))
}

/// Whether the nearest `global.json` selects Microsoft.Testing.Platform.
fn global_mtp(dir: &Path) -> bool {
    dir.ancestors().find_map(|d| std::fs::read_to_string(d.join("global.json")).ok()).is_some_and(|text| {
        serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(&text))
            .is_ok_and(|j| j["test"]["runner"] == "Microsoft.Testing.Platform")
    })
}

/// The project file the configuration tests; none for a solution or a bare `dotnet test`.
fn project_file(config: &RunConfig, dir: &Path) -> Option<PathBuf> {
    config
        .extras
        .params
        .get("project")
        .into_iter()
        .chain(config.args.iter().skip(1))
        .find(|a| Path::new(a).extension().is_some_and(|e| e.to_string_lossy().to_ascii_lowercase().ends_with("proj")))
        .map(|p| dir.join(p))
}

pub(crate) fn prepare(config: &RunConfig, dir: &Path, out: &Path) -> CoveragePrepared {
    if config.args.first().is_none_or(|a| a != "test") {
        return unsupported(".NET coverage runs `dotnet test` configurations.");
    }
    let project = project_file(config, dir);
    let evaluated = project.as_ref().and_then(|project| {
        let mut argv = vec![
            config.command.clone(),
            "msbuild".into(),
            project.to_string_lossy().into_owned(),
            "-nologo".into(),
            "-getProperty:IsTestingPlatformApplication,TestingPlatformDotnetTestSupport,EnableMSTestRunner".into(),
            "-getItem:PackageReference".into(),
        ];
        if let Some(framework) = config.extras.params.get("framework").filter(|f| !f.is_empty()) {
            argv.push(format!("-p:TargetFramework={framework}"));
        }
        evaluation(&wrap::capture(&argv, dir, config)?)
    });
    let project_dir = project.as_deref().and_then(Path::parent).unwrap_or(dir);
    let runner = if global_mtp(project_dir) {
        Runner::Mtp
    } else if evaluated.as_ref().is_some_and(|(mtp, _)| *mtp) {
        Runner::MtpLegacy
    } else {
        Runner::VsTest
    };
    let package = if runner == Runner::VsTest { COLLECTOR } else { CODE_COVERAGE };
    if let Some((project, (_, packages))) = project.as_ref().zip(evaluated.as_ref())
        && !packages.iter().any(|p| p.eq_ignore_ascii_case(package))
    {
        let target = project.strip_prefix(dir).unwrap_or(project).to_string_lossy();
        let add = [&config.command, "add", &target, "package", package].map(str::to_owned);
        return missing(
            package,
            format!(".NET coverage needs the {package} package in the test project."),
            Some((add.to_vec(), dir)),
        );
    }
    launch(config, dir, out, runner, package)
}

fn launch(config: &RunConfig, dir: &Path, out: &Path, runner: Runner, package: &str) -> CoveragePrepared {
    let results = out.to_string_lossy().into_owned();
    let mut extra: Vec<String> = match runner {
        Runner::VsTest => vec!["--collect:XPlat Code Coverage".into()],
        _ => ["--coverage", "--coverage-output-format", "cobertura"].map(str::to_owned).to_vec(),
    };
    extra.extend(["--results-directory".into(), results]);
    let mut launch = config.clone();
    // A `dotnet test` configuration type rebuilds its command line from the parameters.
    launch.extras.params.insert("coverageArgs".into(), serde_json::json!(extra).to_string());
    let boundary = launch.args.iter().position(|a| a == "--");
    match runner {
        Runner::VsTest => {
            let at = boundary.unwrap_or(launch.args.len());
            launch.args.splice(at..at, extra);
        }
        Runner::Mtp => launch.args.extend(extra),
        Runner::MtpLegacy => {
            if boundary.is_none() {
                launch.args.push("--".into());
            }
            launch.args.extend(extra);
        }
    }
    let report = CoverageReportSpec::Cobertura {
        runner: package.to_owned(),
        dir: out.to_path_buf().into(),
        base: dir.to_path_buf().into(),
        hint: format!("Check the test output, and that every test project references {package}."),
    };
    ready(package, &launch, launch.command.clone(), launch.args.clone(), report)
}

/// VSTest writes `<dir>/<guid>/coverage.cobertura.xml`, the testing platform
/// `<dir>/<name>.cobertura.xml`. Deeper files are the TRX logger's copies of the same data.
pub(crate) fn reports(dir: &Path) -> Vec<PathBuf> {
    let is_report = |p: &Path| p.is_file() && p.to_string_lossy().ends_with(".cobertura.xml");
    let entries = |d: &Path| std::fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).collect::<Vec<_>>();
    let mut found: Vec<PathBuf> = entries(dir)
        .into_iter()
        .flat_map(|p| if p.is_dir() { entries(&p) } else { vec![p] })
        .filter(|p| is_report(p))
        .collect();
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(args: &[&str]) -> RunConfig {
        serde_json::from_value(serde_json::json!({
            "id": "t", "name": "t", "kind": "shell", "command": "dotnet", "args": args,
            "env": {}, "detected": true, "isTest": true,
        }))
        .unwrap()
    }

    fn args(runner: Runner, base: &[&str]) -> Vec<String> {
        match launch(&config(base), Path::new("/p"), Path::new("/o"), runner, "x") {
            CoveragePrepared::Ready { launch, .. } => launch.args,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn options_go_where_each_runner_reads_them() {
        assert_eq!(
            args(Runner::VsTest, &["test", "--", "A=1"]),
            ["test", "--collect:XPlat Code Coverage", "--results-directory", "/o", "--", "A=1"]
        );
        let platform = ["--coverage", "--coverage-output-format", "cobertura", "--results-directory", "/o"];
        assert_eq!(args(Runner::Mtp, &["test"])[1..], platform);
        let legacy = args(Runner::MtpLegacy, &["test"]);
        assert_eq!((legacy[1].as_str(), &legacy[2..]), ("--", platform.map(str::to_owned).as_slice()));
    }

    #[test]
    fn msbuild_evaluation_names_packages_and_the_platform() {
        let json = r#"noise {"Properties":{"IsTestingPlatformApplication":""},"Items":{"PackageReference":[{"Identity":"Coverlet.Collector"}]}}"#;
        assert_eq!(evaluation(json), Some((false, vec!["coverlet.collector".into()])));
        let json = r#"{"Properties":{"EnableMSTestRunner":"true"},"Items":{"PackageReference":[]}}"#;
        assert_eq!(evaluation(json), Some((true, vec![])));
        assert_eq!(evaluation("error MSB1009"), None);
    }

    #[test]
    fn project_files_and_global_json() {
        let tmp = tempfile::tempdir().unwrap();
        let project = project_file(&config(&["test", "a/T.fsproj"]), tmp.path()).unwrap();
        assert_eq!(project, tmp.path().join("a/T.fsproj"));
        assert_eq!(project_file(&config(&["test", "All.sln"]), tmp.path()), None);
        assert!(!global_mtp(&tmp.path().join("a")));
        std::fs::write(
            tmp.path().join("global.json"),
            "{ // x\n\"test\":{\"runner\":\"Microsoft.Testing.Platform\"},}",
        )
        .unwrap();
        assert!(global_mtp(&tmp.path().join("a")));
    }

    /// One report per test project is merged; the TRX logger's copies are not counted twice.
    #[test]
    fn merges_the_reports_of_one_run() {
        let tmp = tempfile::tempdir().unwrap();
        let xml = include_str!("testdata/coverlet.cobertura.xml");
        for file in
            ["guid-a/coverage.cobertura.xml", "guid-b/coverage.cobertura.xml", "t/In/host/coverage.cobertura.xml"]
        {
            let file = tmp.path().join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, xml).unwrap();
        }
        let spec = CoverageReportSpec::Cobertura {
            runner: "coverlet.collector".into(),
            dir: tmp.path().to_path_buf().into(),
            base: tmp.path().to_path_buf().into(),
            hint: "why".into(),
        };
        let suite = crate::collect(&spec).unwrap();
        assert_eq!(suite.files[0].lines[0].hits, 2);
        std::fs::write(tmp.path().join("direct.cobertura.xml"), xml).unwrap();
        assert_eq!(reports(tmp.path()).len(), 3);
        // A cancelled or failed build leaves nothing: say why.
        let empty = tempfile::tempdir().unwrap();
        let spec = CoverageReportSpec::Cobertura {
            runner: "x".into(),
            dir: empty.path().to_path_buf().into(),
            base: empty.path().to_path_buf().into(),
            hint: "why".into(),
        };
        assert!(crate::collect(&spec).unwrap_err().to_string().contains("why"));
    }
}
