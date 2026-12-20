//! Cucumber sources: the project's `.feature` files and the JavaScript / TypeScript files
//! (`@cucumber/cucumber`, `playwright-bdd`) and Java / Kotlin files (cucumber-jvm's
//! `@Given("…")` annotations and Java 8 lambdas) and Python files (behave and pytest-bdd's
//! `@given('…')` decorators) that could define steps, with their text. The UI
//! owns the Gherkin and step-expression parsing and the index it feeds (as for `routes`),
//! so this side stays a cheap scan.

use crate::Host;
use ide_command::command;
use ide_core::IdeResult;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Files handed out at most, and bytes in total: a test suite's features and step
/// files fit well inside these, and the UI indexes them once.
const MAX_FILES: usize = 4096;
const MAX_BYTES: usize = 64 << 20;
/// A single source bigger than this is a bundle, not a step file.
const MAX_FILE_BYTES: u64 = 2 << 20;

/// What a step definition call starts with (`Given('…'`, `defineStep(/…/`).
const STEP_CALLS: [&str; 5] = ["Given(", "When(", "Then(", "Step(", "defineStep("];
/** What a Python step decorator starts with (behave also takes the capitalized names). */
const PYTHON_STEP_CALLS: [&str; 8] = ["@given(", "@when(", "@then(", "@step(", "@Given(", "@When(", "@Then(", "@Step("];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StepSource {
    pub path: ide_core::IpcPath,
    pub text: String,
    /// A Gherkin `.feature` file; otherwise a script defining steps.
    pub feature: bool,
}

fn is_feature(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("feature"))
}

fn is_script(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "java" | "kt" | "py")
    )
}

fn is_python(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("py")
}

fn cucumber_excludes(project: &crate::Project, root: &Path) -> Vec<String> {
    let mut excludes = project.search_excludes_in(root);
    // Cucumber's own sources (and every other package's) are not the project's steps.
    excludes.push("node_modules".to_owned());
    excludes.push("site-packages".to_owned());
    excludes
}

/// A `.feature` file, or a script whose text contains a step call.
fn read_source(path: &Path) -> Option<StepSource> {
    let feature = is_feature(path);
    if !(feature || is_script(path)) {
        return None;
    }
    if std::fs::metadata(path).map_or(true, |m| m.len() > MAX_FILE_BYTES) {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let calls: &[&str] = if is_python(path) { &PYTHON_STEP_CALLS } else { &STEP_CALLS };
    if !feature && !calls.iter().any(|call| text.contains(call)) {
        return None;
    }
    Some(StepSource { path: path.to_path_buf().into(), text, feature })
}

/// The feature files and step definition files under `root`.
pub(crate) fn sources_in(root: &Path, excludes: &[String]) -> Vec<StepSource> {
    let found: Mutex<Vec<StepSource>> = Mutex::new(Vec::new());
    let bytes = AtomicUsize::new(0);
    ide_vfs::walk_files(root, excludes, |path| {
        if bytes.load(Ordering::Relaxed) >= MAX_BYTES {
            return;
        }
        let Some(source) = read_source(path) else { return };
        let Ok(mut found) = found.lock() else { return };
        if found.len() >= MAX_FILES {
            return;
        }
        bytes.fetch_add(source.text.len(), Ordering::Relaxed);
        found.push(source);
    });
    let mut files = found.into_inner().unwrap_or_default();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

fn root_of<'a>(path: &Path, roots: &'a [PathBuf]) -> Option<&'a PathBuf> {
    roots.iter().filter(|root| path.starts_with(root)).max_by_key(|root| root.as_os_str().len())
}

/// Cucumber sources among `paths` (the files an `fsChanged` batch named).
pub(crate) fn sources_for(
    roots: &[PathBuf],
    excludes_of: impl Fn(&Path) -> Vec<String>,
    paths: &[PathBuf],
) -> Vec<StepSource> {
    let mut matchers: Vec<(PathBuf, ide_vfs::ExcludeMatcher)> = Vec::new();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut bytes = 0usize;
    for path in paths {
        if out.len() >= MAX_FILES || bytes >= MAX_BYTES {
            break;
        }
        if !seen.insert(path.clone()) {
            continue;
        }
        let Some(root) = root_of(path, roots) else { continue };
        let matcher = match matchers.iter().find(|(r, _)| r == root) {
            Some((_, matcher)) => matcher,
            None => {
                matchers.push((root.clone(), ide_vfs::ExcludeMatcher::new(&excludes_of(root))));
                &matchers.last().unwrap().1
            }
        };
        let Ok(rel) = path.strip_prefix(root) else { continue };
        if matcher.is_excluded(rel) {
            continue;
        }
        let Some(source) = read_source(path) else { continue };
        bytes = bytes.saturating_add(source.text.len());
        out.push(source);
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// Every Cucumber source of the project (its folder and the content roots outside it).
#[command(trust = trusted)]
pub async fn cucumber_sources(host: &Host, window: &str) -> IdeResult<Vec<StepSource>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let mut out = Vec::new();
        for root in std::iter::once(project.root.clone()).chain(project.content_roots()) {
            out.extend(sources_in(&root, &cucumber_excludes(&project, &root)));
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out.dedup_by(|a, b| a.path == b.path);
        Ok(out)
    })
    .await
}

/// The Cucumber sources among `paths`, without walking the project.
#[command(trust = trusted)]
pub async fn cucumber_sources_for(host: &Host, window: &str, paths: Vec<PathBuf>) -> IdeResult<Vec<StepSource>> {
    let project = host.project(window)?;
    host.blocking(move || {
        let roots: Vec<PathBuf> = std::iter::once(project.root.clone()).chain(project.content_roots()).collect();
        Ok(sources_for(&roots, |root| cucumber_excludes(&project, root), &paths))
    })
    .await
}

ide_command::domain!(bdd: cucumber_sources, cucumber_sources_for);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn features_and_step_files_are_read_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["features", "steps", "src", "node_modules/@cucumber/cucumber/lib"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("features/cart.feature"), "Feature: Cart\n").unwrap();
        std::fs::write(root.join("steps/cart.steps.ts"), "Given('an empty cart', () => {});").unwrap();
        std::fs::write(root.join("steps/bdd.mjs"), "const { When } = createBdd();\nWhen(/^I add (\\d+)$/, f);")
            .unwrap();
        std::fs::write(root.join("src/app.ts"), "export const app = 1;").unwrap();
        std::fs::write(root.join("src/CartSteps.java"), "@Given(\"an empty cart\")\npublic void empty() {}").unwrap();
        std::fs::write(root.join("src/App.java"), "class App {}").unwrap();
        std::fs::write(root.join("src/notes.md"), "Given('x')").unwrap();
        std::fs::write(root.join("steps/cart_steps.py"), "@given('an empty cart')\ndef step_impl(context): pass")
            .unwrap();
        std::fs::write(root.join("src/util.py"), "def given(x): return x\nWhen = given('x')").unwrap();
        std::fs::write(root.join("node_modules/@cucumber/cucumber/lib/index.js"), "Given('x')").unwrap();
        let files = sources_in(root, &["node_modules".to_owned()]);
        let names: Vec<String> =
            files.iter().map(|f| f.path.0.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/")).collect();
        assert_eq!(
            names,
            [
                "features/cart.feature",
                "src/CartSteps.java",
                "steps/bdd.mjs",
                "steps/cart.steps.ts",
                "steps/cart_steps.py"
            ]
        );
        assert!(files[0].feature && !files[1].feature);
        assert!(files[3].text.contains("an empty cart"));
    }

    #[test]
    fn sources_for_reads_only_named_cucumber_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["features", "steps", "src", "node_modules/pkg"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("features/cart.feature"), "Feature: Cart\n").unwrap();
        std::fs::write(root.join("steps/cart.steps.ts"), "Given('an empty cart', () => {});").unwrap();
        std::fs::write(root.join("src/app.ts"), "export const app = 1;").unwrap();
        std::fs::write(root.join("src/new.steps.ts"), "When('I add an item', () => {});").unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "Given('x')").unwrap();
        let roots = [root.to_path_buf()];
        let excludes = |_: &Path| vec!["node_modules".to_owned()];
        let named = |rel: &str| root.join(rel);
        let files = sources_for(
            &roots,
            excludes,
            &[
                named("src/app.ts"),
                named("steps/cart.steps.ts"),
                named("src/new.steps.ts"),
                named("features/cart.feature"),
                named("node_modules/pkg/index.js"),
                named("src/missing.ts"),
                root.join("../outside.ts"),
            ],
        );
        let names: Vec<String> =
            files.iter().map(|f| f.path.0.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/")).collect();
        assert_eq!(names, ["features/cart.feature", "src/new.steps.ts", "steps/cart.steps.ts"]);
    }
}
