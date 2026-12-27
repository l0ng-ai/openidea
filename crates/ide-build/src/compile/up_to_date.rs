//! Up-to-date checks for menu builds (`Build Project` / `Build Module`, #2476).
//!
//! Menu builds have no fingerprint record on the launch path, so a second
//! click always pays a full offline Maven run. This module stores one JSON
//! record per scope (project, or one module file's build) after a successful
//! build and compares it before the next build; on a match the build is
//! skipped entirely. Like launch reuse, timestamp-preserving external edits
//! are re-stamped first so Maven actually recompiles them on the next run.

use super::*;
use std::fs;
use std::time::SystemTime;

/// Record of the last successful menu build of one scope.
#[derive(serde::Serialize, serde::Deserialize)]
struct Record {
    fingerprint: LaunchFingerprint,
    /// Output folders of the built projects that existed after the build, relative to the
    /// project. Deleting one outside the IDE (`mvn clean` in a terminal) leaves every input
    /// unchanged, so a build is skipped only while they are all still there.
    #[serde(default)]
    outputs: Vec<PathBuf>,
    /// [`class_files_stamp`] of `outputs`.
    #[serde(default)]
    class_files: Option<String>,
}

/// Fingerprint of the names and sizes of the class files in `dirs`. Several builds write a
/// project's output folders, and one that failed leaves classes out.
pub fn class_files_stamp(dirs: &[PathBuf]) -> String {
    let mut files = Vec::new();
    for (i, dir) in dirs.iter().enumerate() {
        let mut pending = vec![dir.clone()];
        while let Some(folder) = pending.pop() {
            for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
                let path = entry.path();
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    pending.push(path);
                } else if path.extension().is_some_and(|e| e == "class") {
                    let len = entry.metadata().map_or(0, |m| m.len());
                    files.push(format!("{i}\0{}\0{len}\n", path.strip_prefix(dir).unwrap_or(&path).display()));
                }
            }
        }
    }
    files.sort_unstable();
    blake3::hash(files.concat().as_bytes()).to_hex().to_string()
}

/// The build's output folders that exist now, relative to `root`.
fn existing_outputs(root: &Path, fingerprint: &LaunchFingerprint) -> Vec<PathBuf> {
    fingerprint
        .project_dirs()
        .flat_map(|dir| ["target/classes", "target/test-classes"].map(|out| dir.join(out)))
        .filter(|rel| root.join(rel).is_dir())
        .collect()
}

fn record_path(cache: &Path, root: &Path, file: Option<&Path>) -> PathBuf {
    let base = cache.join("menu-build").join("records");
    match file {
        Some(f) => {
            let rel = f.strip_prefix(root).unwrap_or(f).to_string_lossy();
            crate::gradle::state_path(&base, &rel).with_extension("json")
        }
        None => base.join("project.json"),
    }
}

/// Re-stamps files whose content changed without advancing mtime (git
/// checkout, external sync): timestamp-incremental Maven would otherwise skip
/// them as "unchanged" and the rebuild would compile nothing.
pub(super) fn restamp(root: &Path, edits: &[PathBuf]) {
    let now = SystemTime::now();
    for rel in edits {
        let path = root.join(rel);
        let _ = fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(now)).or_else(|_| {
            fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)
                .and_then(|f| f.set_modified(now))
        });
    }
}

/// Whether the inputs of this scope that are checked (see [`builds_outside`](super::builds_outside))
/// are those of its last successful menu build. On a mismatch caused by
/// timestamp-preserving external edits the files are re-stamped first, so the
/// rebuild Maven runs actually recompiles them.
pub fn menu_up_to_date(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    cancel: &CancellationToken,
) -> bool {
    let current = match menu_fingerprint(root, model, file, cancel) {
        Ok(Some(current)) => current,
        _ => return false,
    };
    let bytes = match fs::read(record_path(cache, root, file)) {
        Ok(bytes) => bytes,
        _ => return false,
    };
    let record: Record = match serde_json::from_slice(&bytes) {
        Ok(record) => record,
        _ => return false,
    };
    if record.fingerprint != current {
        restamp(root, &record.fingerprint.mtime_preserved_edits(&current));
        return false;
    }
    let outputs: Vec<PathBuf> = record.outputs.iter().map(|out| root.join(out)).collect();
    outputs.iter().all(|out| out.is_dir()) && record.class_files == Some(class_files_stamp(&outputs))
}

/// Drops the records of every scope.
pub fn forget_menu_builds(cache: &Path) {
    let _ = fs::remove_dir_all(cache.join("menu-build").join("records"));
}

/// Records a successful menu build that `started` then as the baseline for future up-to-date
/// checks. An input edited while it ran may not be in the outputs, so nothing is recorded.
/// Failures are swallowed: a missing record only costs one Maven run.
pub fn record_menu_build(
    cache: &Path,
    root: &Path,
    model: &BuildModel,
    file: Option<&Path>,
    started: SystemTime,
    cancel: &CancellationToken,
) {
    let current = match menu_fingerprint(root, model, file, cancel) {
        Ok(Some(current)) if !current.edited_since(started) => current,
        _ => return,
    };
    // A torn write fails to parse later and is treated as "no record", so a
    // plain write is enough.
    let path = record_path(cache, root, file);
    if path.parent().is_some_and(|p| fs::create_dir_all(p).is_err()) {
        return;
    }
    let outputs = existing_outputs(root, &current);
    let folders: Vec<PathBuf> = outputs.iter().map(|out| root.join(out)).collect();
    let class_files = Some(class_files_stamp(&folders));
    let bytes = match serde_json::to_vec(&Record { fingerprint: current, outputs, class_files }) {
        Ok(bytes) => bytes,
        _ => return,
    };
    let _ = fs::write(&path, bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, value: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value).unwrap();
    }

    fn fixture(root: &Path) -> BuildModel {
        maven_two_module(root, "int x;");
        BuildModel { maven: Some(maven::load(root)), ..Default::default() }
    }

    fn maven_two_module(root: &Path, extra_app: &str) {
        write(
            root,
            "pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>root</artifactId><version>1</version><packaging>pom</packaging><modules><module>app</module><module>lib</module></modules></project>"#,
        );
        write(
            root,
            "app/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>app</artifactId><dependencies><dependency><groupId>t</groupId><artifactId>lib</artifactId><version>1</version></dependency></dependencies></project>"#,
        );
        write(
            root,
            "lib/pom.xml",
            r#"<project><modelVersion>4.0.0</modelVersion><parent><groupId>t</groupId><artifactId>root</artifactId><version>1</version></parent><artifactId>lib</artifactId></project>"#,
        );
        write(root, "app/src/main/java/t/A.java", &format!("package t; public class A {{ {extra_app} }}"));
        write(root, "lib/src/main/java/t/L.java", "package t; public class L {}");
    }

    #[test]
    fn record_then_skip_without_changes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        // The project scope is independent of the module scope.
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn records_of_a_project_outside_the_root_stay_in_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let base = &ide_core::canonicalize(dir.path()).unwrap();
        let (root, cache, cancel) = (&base.join("app"), &base.join("app/cache"), CancellationToken::new());
        let project = |name: &str| {
            format!("<project><groupId>t</groupId><artifactId>{name}</artifactId><version>1</version></project>")
        };
        write(root, "pom.xml", &project("app"));
        let source = "src/main/java/A.java";
        write(root, source, "class A { int a; }");
        write(base, "lib/pom.xml", &project("lib"));
        write(base, "lib/src/main/java/L.java", "class L {}");
        write(base, "lib/package.json", "mine");
        write(base, "lib.json", "mine");
        let settings = ide_core::settings::MavenSettings {
            linked_projects: vec![base.join("lib/pom.xml").to_string_lossy().replace('\\', "/")],
            ..Default::default()
        };
        let model = crate::load_linked(root, cache, None, &settings, &Default::default(), &Default::default());
        let files = ["lib", "lib/pom.xml", "lib/package.json", "lib/src/main/java/L.java"].map(|f| base.join(f));
        for file in &files {
            record_menu_build(cache, root, &model, Some(file), SystemTime::now(), &cancel);
        }
        record_menu_build(cache, root, &model, None, SystemTime::now(), &cancel);
        record_module_build(cache, root, &model, SystemTime::now(), &cancel);
        let names = |dir: &Path| {
            let entries = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap());
            entries.collect::<std::collections::BTreeSet<_>>().into_iter().collect::<Vec<_>>()
        };
        assert_eq!(names(base), ["app", "lib", "lib.json"]);
        assert_eq!(names(&base.join("lib")), ["package.json", "pom.xml", "src"]);
        assert_eq!(names(&base.join("lib/src/main/java")), ["L.java"]);
        for file in ["lib.json", "lib/package.json"] {
            assert_eq!(fs::read_to_string(base.join(file)).unwrap(), "mine");
        }

        for file in &files {
            assert!(menu_up_to_date(cache, root, &model, Some(file), &cancel), "{file:?}");
            assert!(builds_outside(root, &model, Some(file)), "{file:?}");
        }
        let inside = root.join(source);
        assert!(!builds_outside(root, &model, Some(&inside)));
        assert!(menu_up_to_date(cache, root, &model, None, &cancel));
        assert!(builds_outside(root, &model, None));
        let step = |p: &maven::MavenProject, _: &[String]| {
            Ok(BuildStep::new(&p.command, &["-B"], &subdir(root, &p.dir), Format::Maven))
        };
        let mut narrowing = super::super::Narrowing { cache, unchanged: Default::default() };
        let maven = model.maven.as_ref().unwrap();
        let steps = super::super::modules::narrowed_maven_steps(&mut narrowing, root, maven, &step, &cancel);
        let folders: Vec<_> = steps.unwrap().unwrap().into_iter().map(|step| step.cwd).collect();
        assert_eq!(folders, [base.join("lib")]);
        assert!(narrowing.unchanged.contains(&base.join("lib/src/main/java/L.java")));

        // An edit inside that keeps the time is still made visible to Maven.
        let modified = fs::metadata(&inside).unwrap().modified().unwrap();
        write(root, source, "class A { int b; }");
        fs::File::options().write(true).open(&inside).unwrap().set_modified(modified).unwrap();
        assert!(!menu_up_to_date(cache, root, &model, None, &cancel));
        assert!(fs::metadata(&inside).unwrap().modified().unwrap() > modified);
    }

    #[test]
    fn deleted_outputs_invalidate_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        for out in ["app/target/classes/t", "lib/target/classes/t", "app/target/test-classes"] {
            fs::create_dir_all(root.join(out)).unwrap();
        }
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
        // `mvn clean` outside the IDE: no input changed, but the classes are gone.
        fs::remove_dir_all(root.join("lib/target")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        fs::create_dir_all(root.join("lib/target/classes")).unwrap();
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn a_class_another_build_removed_or_replaced_invalidates_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        write(root, "lib/target/classes/t/L.class", "class L");
        write(root, "lib/target/classes/t/M.class", "class M");
        record_menu_build(&cache, root, &model, None, SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
        write(root, "lib/target/classes/t/L.class", "class L with more");
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
        write(root, "lib/target/classes/t/L.class", "class L");
        fs::remove_file(root.join("lib/target/classes/t/M.class")).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));
    }

    #[test]
    fn edit_invalidates_and_rerecord_restores_skip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        write(root, "app/src/main/java/t/A.java", "package t; public class A { int y; }");
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        assert!(menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
    }

    #[test]
    fn mtime_preserved_edit_forces_rebuild_and_restamps() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let rel = "app/src/main/java/t/A.java";
        let file = root.join(rel);
        let cancel = CancellationToken::new();

        record_menu_build(&cache, root, &model, Some(&file), SystemTime::now(), &cancel);
        let before = fs::metadata(&file).unwrap().modified().unwrap();
        // Same length, same mtime, different content: an external edit that
        // preserved the timestamp.
        write(root, rel, "package t; public class A { int z; }");
        fs::File::options().write(true).open(&file).and_then(|f| f.set_modified(before)).unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
        assert!(fs::metadata(&file).unwrap().modified().unwrap() > before);
    }

    #[test]
    fn corrupt_record_never_skips() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let file = root.join("app/src/main/java/t/A.java");
        let cancel = CancellationToken::new();

        fs::create_dir_all(cache.join("menu-build").join("records").join("app/src/main/java/t")).unwrap();
        fs::write(cache.join("menu-build").join("records").join("app/src/main/java/t/A.json"), b"{not json").unwrap();
        assert!(!menu_up_to_date(&cache, root, &model, Some(&file), &cancel));
    }

    #[test]
    fn unsupported_builds_never_skip() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        write(root, "other/Main.java", "public class Main {}");
        let cache = root.join("cache");
        let cancel = CancellationToken::new();

        // A file outside any non-aggregator module has no fingerprint.
        let stray = root.join("other/Main.java");
        record_menu_build(&cache, root, &model, Some(&stray), SystemTime::now(), &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, Some(&stray), &cancel));
    }

    #[test]
    fn a_file_edited_while_the_build_ran_is_not_recorded_as_built() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let model = fixture(root);
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        let started = SystemTime::now();
        let source = root.join("app/src/main/java/t/A.java");
        fs::write(&source, "package t; public class A { int edited; }").unwrap();
        fs::File::options()
            .write(true)
            .open(&source)
            .unwrap()
            .set_modified(started + std::time::Duration::from_secs(1))
            .unwrap();
        record_menu_build(&cache, root, &model, None, started, &cancel);
        assert!(!menu_up_to_date(&cache, root, &model, None, &cancel));

        let started = started + std::time::Duration::from_secs(2);
        record_menu_build(&cache, root, &model, None, started, &cancel);
        assert!(menu_up_to_date(&cache, root, &model, None, &cancel));
    }
}
