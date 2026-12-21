//! Test discovery for the Unit Tests tool window against the real `dotnet` CLI on
//! `fixtures/dotnet-tests` (xUnit, NUnit, MSTest, Microsoft.Testing.Platform and a project that
//! does not build). Skipped without a .NET 10 SDK, except in CI, where the workflow installs one.

use ide_core::CancellationToken;
use ide_run::dotnet::solution_projects;
use ide_run::dotnet_tests::{DiscoveredTest, discover};
use std::path::Path;
use std::process::Command;

fn has_sdk() -> bool {
    let found = Command::new("dotnet")
        .arg("--list-sdks")
        .output()
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.starts_with("10.")));
    assert!(found || std::env::var_os("CI").is_none(), "CI needs the .NET 10 SDK");
    found
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let (name, path) = (entry.file_name(), entry.path());
        if path.is_dir() {
            if name != "bin" && name != "obj" {
                copy(&path, &to.join(name));
            }
        } else {
            std::fs::copy(&path, to.join(name)).unwrap();
        }
    }
}

/// `Class.Method` or `Class.Method › case`, sorted.
fn names(tests: &[DiscoveredTest]) -> Vec<String> {
    let mut names: Vec<_> = tests
        .iter()
        .map(|t| match &t.case {
            Some(case) => format!("{}.{} › {case}", t.class_name, t.method),
            None => format!("{}.{}", t.class_name, t.method),
        })
        .collect();
    names.sort();
    names
}

#[test]
fn lists_each_test_project_of_a_solution_without_running_it() {
    if !has_sdk() {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(temp.path()).unwrap().join("sp ace");
    copy(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/dotnet-tests"), &root);
    let solution = std::fs::read_to_string(root.join("Tests.slnx")).unwrap();
    let projects: Vec<_> = solution_projects(&solution, true).into_iter().map(|p| root.join(p)).collect();
    assert_eq!(projects.len(), 6);
    let cancel = CancellationToken::new();
    let cache = temp.path().join("cache").join("dotnet-tests.json");
    let project = |name: &str| projects.iter().find(|p| p.ends_with(format!("{name}/{name}.csproj"))).unwrap();
    let found = |name: &str| discover(project(name), "", &cache, true, &cancel).unwrap();

    let xunit = found("XUnit.Tests");
    assert!(xunit.target_path.ends_with("XUnit.Tests.dll"), "{}", xunit.target_path);
    assert_eq!(xunit.error, None);
    // VSTest names an xUnit theory once; its cases appear with their results.
    assert_eq!(
        names(&xunit.tests),
        [
            "Shop.Tests.CartTests+Discounts.KeepsSmallTotals",
            "Shop.Tests.CartTests+Discounts.TakesTenPercentFromHundred",
            "Shop.Tests.CartTests.KeepsPositiveTotals",
            "Shop.Tests.CartTests.Skipped",
            "Shop.Tests.CartTests.SumsPrices",
        ]
    );
    assert_eq!(
        names(&found("NUnit.Tests").tests),
        [
            "Shop.Billing.Tests.InvoiceTests.KeepsPositiveTotals › KeepsPositiveTotals(1)",
            "Shop.Billing.Tests.InvoiceTests.KeepsPositiveTotals › KeepsPositiveTotals(2)",
            "Shop.Billing.Tests.InvoiceTests.SumsLines",
        ]
    );
    assert_eq!(
        names(&found("MSTest.Tests").tests),
        ["Shop.Stock.Tests.StockTests.CountsItems", "Shop.Stock.Tests.StockTests.KeepsPositiveTotals"]
    );
    let mtp = found("Mtp.Tests");
    assert_eq!(
        names(&mtp.tests),
        [
            "Shop.Shipping.Tests.ShippingTests.KeepsPositiveTotals › KeepsPositiveTotals(price: 1)",
            "Shop.Shipping.Tests.ShippingTests.KeepsPositiveTotals › KeepsPositiveTotals(price: 2)",
            "Shop.Shipping.Tests.ShippingTests.ShipsFreeFromHundred",
        ]
    );
    let first = mtp.tests.iter().find(|t| t.method == "ShipsFreeFromHundred").unwrap();
    assert!(first.file.as_deref().is_some_and(|f| f.ends_with("ShippingTests.cs")), "{first:?}");
    // The method's line, or its attribute's (xUnit v3 reports the latter).
    assert!(matches!(first.line, Some(7 | 8)), "{first:?}");

    // Without a refresh, an unchanged assembly's listing comes back from the cache, and a
    // rebuilt one is listed again without building.
    let again = discover(project("Mtp.Tests"), "", &cache, false, &cancel).unwrap();
    assert_eq!((names(&again.tests), &again.target_path), (names(&mtp.tests), &mtp.target_path));
    // Closed before listing: Windows refuses to load an assembly another handle has open for writing.
    std::fs::File::options()
        .write(true)
        .open(&mtp.target_path)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5))
        .unwrap();
    let relisted = discover(project("Mtp.Tests"), "", &cache, false, &cancel).unwrap();
    assert_eq!(names(&relisted.tests), names(&mtp.tests));

    let broken = found("Broken.Tests");
    assert!(broken.tests.is_empty());
    let error = broken.error.unwrap();
    assert!(error.contains("BrokenTests.cs") && error.contains("error CS0103"), "{error}");

    // A node's run passes its tests' fully qualified names, as the Unit Tests window does:
    // only that class runs.
    let project = projects.iter().find(|p| p.ends_with("XUnit.Tests/XUnit.Tests.csproj")).unwrap();
    let run = Command::new("dotnet")
        .args(["test", "--no-build", "--filter"])
        .arg("FullyQualifiedName=Shop.Tests.CartTests+Discounts.TakesTenPercentFromHundred")
        .arg(project)
        .env("DOTNET_CLI_UI_LANGUAGE", "en")
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&run.stdout);
    assert!(run.status.success(), "{out}");
    let summary = out.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(summary.contains("Passed: 1, Skipped: 0, Total: 1"), "{out}");
}

#[test]
fn a_cancelled_discovery_stops() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    let project = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/dotnet-tests/Shop/Shop.csproj");
    let cache = tempfile::tempdir().unwrap();
    assert!(discover(&project, "", &cache.path().join("dotnet-tests.json"), true, &cancel).is_err());
}
