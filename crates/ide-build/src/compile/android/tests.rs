//! `testdata/android/build-output/`: what Gradle 8.14 with Android Gradle plugin 8.13 (`agp9-*`:
//! Gradle 9.9 with 9.5) printed for `fixtures/android-app` broken in one way each, with the project
//! at `/p` and the stack traces and finished tasks left out.

use super::*;
use crate::ReportedBuild;
use crate::android::{AndroidSourceSet, BuildType, Flavor, ReportedAndroid};
use crate::compile::{BuildMessage, OutputMessages};
use ide_core::Severity::{Error, Warning};

/// `severity file:line:col text`, the file without `root`.
type Found = (Severity, String, String);

fn module(root: &Path, path: &str) -> ReportedProject {
    let dir = root.join(path.trim_start_matches(':'));
    let s = |p: PathBuf| p.to_string_lossy().into_owned();
    let set = |name: &str| AndroidSourceSet {
        name: name.into(),
        res: vec![s(dir.join("src").join(name).join("res"))],
        ..Default::default()
    };
    ReportedProject {
        path: path.into(),
        dir: s(dir.clone()),
        build_dir: Some(s(dir.join("build"))),
        android: Some(ReportedAndroid {
            kind: "application".into(),
            build_types: ["debug", "release"].map(|n| BuildType { name: n.into(), ..Default::default() }).into(),
            flavor_dimensions: vec!["tier".into()],
            product_flavors: ["free", "paid"]
                .map(|n| Flavor { name: n.into(), dimension: Some("tier".into()), ..Default::default() })
                .into(),
            source_sets: ["debug", "free", "main"].map(set).into(),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Writes `files` in a project with the modules `:app` and `:core`, as Gradle names its folder.
fn project(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let base = [("build.gradle.kts", ""), ("app/build.gradle.kts", ""), ("core/build.gradle.kts", "")];
    for (path, text) in base.iter().chain(files) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        // Only the merge logs name it, which are JSON: a Windows path has its separators escaped.
        let name = serde_json::to_string(&root).unwrap();
        std::fs::write(file, text.replace("@ROOT@", name.trim_matches('"'))).unwrap();
    }
    (tmp, root)
}

fn messages(root: &Path, output: &str) -> Vec<BuildMessage> {
    let android = AndroidSources::new(root, &[module(root, ":app"), module(root, ":core")]).unwrap();
    let mut parser = OutputMessages::android_gradle(root, root, android);
    let mut out: Vec<BuildMessage> = output.lines().flat_map(|l| parser.feed(true, l)).collect();
    out.extend(parser.finish());
    out
}

fn read(root: &Path, name: &str) -> Vec<Found> {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/android/build-output").join(format!("{name}.txt"));
    let output = std::fs::read_to_string(file).unwrap().replace("/p/", &format!("{}/", root.to_string_lossy()));
    messages(root, &output)
        .into_iter()
        .map(|m| {
            let path = m.path.unwrap().to_path_buf();
            let path = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let at = m.range.map_or_else(String::new, |r| format!(":{}:{}", r.start.line + 1, r.start.col + 1));
            (m.severity, format!("{path}{at}"), m.text.lines().next().unwrap_or_default().to_owned())
        })
        .collect()
}

#[track_caller]
fn check(found: &[Found], expected: &[(Severity, &str, &str)]) {
    let found: Vec<_> = found.iter().map(|(s, at, text)| (*s, at.as_str(), text.as_str())).collect();
    assert_eq!(found, expected);
}

const LAYOUT: &str = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<TextView xmlns:android=\"http://schemas.android.com/apk/res/android\"\n    android:id=\"@+id/greeting\"\n    android:layout_width=\"match_parent\"\n    android:layout_height=\"match_parent\"\n    android:gravity=\"center\"\n    android:text=\"@string/missing\" />\n";
const MANIFEST: &str = "app/src/main/AndroidManifest.xml";

#[test]
fn aapt_link_errors_go_to_the_source_layout() {
    let (_tmp, root) = project(&[("app/src/main/res/layout/activity_main.xml", LAYOUT)]);
    let at = "app/src/main/res/layout/activity_main.xml:7:5";
    let found = read(&root, "link-layout");
    assert!(found[0].2.starts_with("'middle' is incompatible with attribute gravity"), "{found:?}");
    check(
        &found[1..],
        &[(Error, at, "resource color/nope not found."), (Error, at, "resource string/missing not found.")],
    );
    check(&read(&root, "agp9-link"), &[(Error, at, "resource string/missing not found.")]);
    // No column: the text of the line is marked.
    let out = messages(
        &root,
        &format!("ERROR: {}:7: AAPT: error: x", root.join("app/src/main/res/layout/activity_main.xml").display()),
    );
    assert_eq!(out[0].range.unwrap().end.col, "    android:text=\"@string/missing\" />".len() as u32);
}

#[test]
fn the_merge_log_names_the_overlay_a_layout_came_from() {
    let log = r#"[{"merged": "com.example.notes.app-mergeFreeDebugResources-3:/layout/activity_main.xml",
        "source": "com.example.notes.app-free-7:/layout/activity_main.xml"}]"#;
    // After an incremental merge.
    let incremental = r#"[
        {"merged": "/home/.gradle/daemon/8.14.3/com.example.notes.app-mergeFreeDebugResources-3:/layout/activity_main.xml",
         "source": "/home/.gradle/daemon/8.14.3/com.example.notes.app-free-7:/layout/activity_main.xml"}]"#;
    let blame =
        "app/build/intermediates/merged_res_blame_folder/freeDebug/mergeFreeDebugResources/out/single/layout.json";
    for log in [log, incremental] {
        let (_tmp, root) = project(&[
            ("app/src/main/res/layout/activity_main.xml", LAYOUT),
            ("app/src/free/res/layout/activity_main.xml", LAYOUT),
            (blame, log),
        ]);
        assert_eq!(read(&root, "link-layout")[1].1, "app/src/free/res/layout/activity_main.xml:7:5");
    }
}

/// The log and the merged file of the same build as `link-values.txt`, in which the merge was
/// incremental: the unchanged `strings.xml` has no lines (-1).
const VALUES_LOG: &str = r#"{"logs": [
  {"outputFile": "/home/.gradle/daemon/8.14.3/com.example.notes.app-mergeFreeDebugResources-2:/values/values.xml", "map": [
    {"source": "@ROOT@/app/src/main/res/values/strings.xml", "from": {"startLines": "7"}}]},
  {"outputFile": "com.example.notes.app-mergeFreeDebugResources-2:/values/values.xml", "map": [
    {"source": "@ROOT@/app/src/main/res/values/strings.xml",
     "from": {"startLines": "-1,-1", "startColumns": "-1,-1"},
     "to": {"startLines": "3,4", "startColumns": "4,4", "endColumns": "42,53"}},
    {"source": "@ROOT@/app/src/main/res/values/styles.xml",
     "from": {"startLines": "3", "startColumns": "4", "endLines": "6", "endColumns": "12"},
     "to": {"startLines": "5", "startColumns": "4", "endLines": "8", "endColumns": "12"}}]}]}"#;
const VALUES: &str = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<resources>\n    <color name=\"accent\">#336699</color>\n    <string name=\"app_name\">Notes</string>\n    <string name=\"greeting\">Hello</string>\n    <style name=\"Bad\">\n        <item name=\"android:windowBackground\">@color/accent</item>\n        <item name=\"noSuchAttr\">1</item>\n    </style>\n</resources>\n";
const BLAME: &str =
    "app/build/intermediates/merged_res_blame_folder/freeDebug/mergeFreeDebugResources/out/multi-v2/values.json";
const MERGED: &str =
    "app/build/intermediates/incremental/freeDebug/mergeFreeDebugResources/merged.dir/values/values.xml";
const STRINGS: &str = "<resources>\n\n    <string name=\"app_name\">Notes</string>\n    <string name=\"greeting\">Hello</string>\n</resources>\n";

#[test]
fn merged_values_go_to_the_file_and_line_that_declare_them() {
    let (_tmp, root) =
        project(&[(BLAME, VALUES_LOG), (MERGED, VALUES), ("app/src/main/res/values/strings.xml", STRINGS)]);
    check(
        &read(&root, "link-values"),
        &[(Error, "app/src/main/res/values/styles.xml:6:1", "style attribute 'attr/noSuchAttr' not found.")],
    );
    // No line in the log: the source line that reads the same.
    let path = root.join(MERGED);
    let out = messages(&root, &format!("ERROR: {}:5: AAPT: error: bad string", path.display()));
    assert_eq!(out[0].path.clone().unwrap().to_path_buf(), root.join("app/src/main/res/values/strings.xml"));
    assert_eq!(out[0].range.unwrap().start.line, 3);
}

#[test]
fn merged_values_without_a_log_are_found_by_their_text_or_stay_as_printed() {
    let (_tmp, root) = project(&[(MERGED, VALUES), ("app/src/main/res/values/strings.xml", STRINGS)]);
    let error = |line: u32| {
        let out = messages(&root, &format!("ERROR: {}:{line}: AAPT: error: bad", root.join(MERGED).display()));
        (out[0].path.clone().unwrap().to_path_buf(), out[0].range.unwrap().start.line)
    };
    assert_eq!(error(5), (root.join("app/src/main/res/values/strings.xml"), 3));
    assert_eq!(error(8), (root.join(MERGED), 7));
}

#[test]
fn a_resource_whose_source_is_gone_goes_to_the_build_script_without_a_line() {
    let (_tmp, root) = project(&[]);
    let found = read(&root, "agp9-link");
    check(
        &found,
        &[(
            Error,
            "app/build.gradle.kts",
            "com.example.notes.app-mergeFreeDebugResources-2: resource string/missing not found.",
        )],
    );
}

#[test]
fn aapt_errors_of_a_library_go_to_the_library() {
    let (_tmp, root) = project(&[("core/src/main/res/layout/row.xml", LAYOUT)]);
    check(
        &read(&root, "link-lib"),
        &[(Error, "core/src/main/res/layout/row.xml:7:5", "resource string/core_missing not found.")],
    );
}

#[test]
fn aapt_errors_without_a_file_and_errors_in_compiled_files() {
    let (_tmp, root) = project(&[]);
    let found = read(&root, "link");
    assert_eq!(found[0], (Error, "app/build.gradle.kts".into(), "resource style/NoSuchParent not found.".into()));
    assert_eq!(found.len(), 2, "{found:?}");
    check(&read(&root, "png"), &[(Error, "app/src/main/res/drawable/pic.png", "file failed to compile.")]);
}

#[test]
fn several_variants_report_an_error_once() {
    let (_tmp, root) = project(&[]);
    check(
        &read(&root, "link-manifest"),
        &[(Error, "app/src/main/AndroidManifest.xml:4:5", "resource string/no_label not found.")],
    );
    assert_eq!(read(&root, "manifest-minsdk").len(), 1);
    assert_eq!(read(&root, "java").len(), 2);
}

#[test]
fn resource_merger_errors() {
    let (_tmp, root) = project(&[
        ("app/src/main/res/values/strings.xml", STRINGS),
        (
            "app/src/main/res/values/more.xml",
            "<resources>\n    <string name=\"greeting\">Again</string>\n</resources>\n",
        ),
    ]);
    // The second file is only in Gradle's failure report.
    check(
        &read(&root, "compile-xml"),
        &[
            (
                Error,
                "app/src/main/res/layout/activity_main.xml:7:19",
                "Element type \"TextView\" must be followed by either attribute specifications, \">\" or \"/>\".",
            ),
            (
                Error,
                "app/src/main/res/drawable/broken.xml:3:11",
                "Element type \"path\" must be followed by either attribute specifications, \">\" or \"/>\".",
            ),
        ],
    );
    check(
        &read(&root, "values-name"),
        &[(Error, "app/src/main/res/values/more.xml", "' ' is not a valid resource name character")],
    );
    check(
        &read(&root, "values-dup2"),
        &[
            (Error, "app/src/main/res/values/strings.xml:4:5", "Duplicate resources: string/greeting"),
            (Error, "app/src/main/res/values/more.xml:2:5", "Duplicate resources: string/greeting"),
        ],
    );
    assert_eq!(read(&root, "agp9-values")[0].1, "app/src/main/res/values/more.xml:2:22");
}

#[test]
fn manifest_merger_errors() {
    let (_tmp, root) = project(&[]);
    let found = read(&root, "manifest-conflict");
    check(
        &found,
        &[
            (Error, MANIFEST, &found[0].2),
            (
                Error,
                &format!("{MANIFEST}:5:9"),
                "Attribute application@allowBackup value=(true) from AndroidManifest.xml:5:9-35",
            ),
            (
                Error,
                &format!("{MANIFEST}:6:9"),
                "Attribute application@label value=(@string/app_name) from AndroidManifest.xml:6:9-41",
            ),
        ],
    );
    assert!(found[0].2.starts_with("uses-sdk:minSdkVersion 24 cannot be smaller than version 30"), "{found:?}");
    // `Validation failed, exiting` is left out.
    let placeholder = read(&root, "manifest-placeholder");
    assert_eq!((placeholder.len(), placeholder[0].1.as_str()), (1, "app/src/main/AndroidManifest.xml:10:13"));
    assert_eq!(read(&root, "manifest-exported")[0].1, "app/src/main/AndroidManifest.xml:8:9");
    check(&read(&root, "manifest-xml"), &[(Error, MANIFEST, "The manifest cannot be parsed")]);
    assert_eq!(read(&root, "agp9-manifest").len(), 1);
}

#[test]
fn a_manifest_message_keeps_its_details_and_range_across_a_task_header() {
    let (_tmp, root) = project(&[]);
    let out = messages(
        &root,
        &format!(
            "{}/{MANIFEST}:5:9-35 Error:\n> Task :core:compileDebugKotlin\n\tAttribute x\n\tSuggestion: y\nFAILURE: Build failed\n",
            root.display()
        ),
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].text, "Attribute x\nSuggestion: y");
    let range = out[0].range.unwrap();
    assert_eq!((range.start.col, range.end.line, range.end.col), (8, 4, 34));
}

#[test]
fn ksp_errors() {
    let (_tmp, root) = project(&[]);
    let at = "app/src/main/kotlin/com/example/notes/Db.kt:16:1";
    let found = read(&root, "ksp");
    check(&found, &[(Error, at, &found[0].2), (Error, at, &found[1].2)]);
    assert!(found[0].2.starts_with("There is a problem with the query: [SQLITE_ERROR]"), "{found:?}");
    // A processor error without a location.
    let out = messages(&root, "e: [ksp] java.lang.IllegalStateException: no such module");
    assert_eq!(out[0].path.clone().unwrap().to_path_buf(), root.join("build.gradle.kts"));
    assert!(out[0].range.is_none());
}

/// `.kapt_metadata` as the Kotlin plugin writes it.
fn kapt_metadata(entries: &[(&str, &str, u32)]) -> Vec<u8> {
    let mut data = [1u32.to_be_bytes(), (entries.len() as u32).to_be_bytes()].concat();
    for (key, path, offset) in entries {
        for s in [key, path] {
            data.extend((s.len() as u16).to_be_bytes());
            data.extend(s.as_bytes());
        }
        data.push(0);
        data.extend(offset.to_be_bytes());
    }
    let mut out = vec![0xac, 0xed, 0, 5];
    for block in data.chunks(200) {
        out.extend([0x77, block.len() as u8]);
        out.extend(block);
    }
    out
}

#[test]
fn kapt_errors_go_from_the_stub_to_the_kotlin_declaration() {
    let kotlin = "package com.example.notes\r\n\r\n@Dao\r\ninterface NoteDao {\r\n    // 便\r\n    @Query(\"\") fun all(): List<Note>\r\n}\r\n";
    let stub = "package com.example.notes;\n\n@androidx.room.Dao()\npublic abstract interface NoteDao {\n    \n    @androidx.room.Query(value = \"\")\n    @org.jetbrains.annotations.NotNull()\n\n    public abstract java.util.List<com.example.notes.Note> all();\n}\n";
    let file = "app/src/main/kotlin/com/example/notes/Db.kt";
    let stubs = ["freeDebug", "paidDebug"].map(|v| format!("app/build/tmp/kapt3/stubs/{v}/com/example/notes/NoteDao"));
    let (_tmp, root) =
        project(&[(file, kotlin), (&format!("{}.java", stubs[0]), stub), (&format!("{}.java", stubs[1]), stub)]);
    let source = root.join(file).to_string_lossy().into_owned();
    let offset = |needle: &str| {
        let text = kotlin.replace("\r\n", "\n");
        text[..text.find(needle).unwrap()].encode_utf16().count() as u32
    };
    let metadata = kapt_metadata(&[
        ("com/example/notes/NoteDao#all()Ljava/util/List;", &source, offset("fun all")),
        ("com/example/notes/NoteDao", &source, offset("@Dao")),
    ]);
    for stub in &stubs {
        std::fs::write(root.join(format!("{stub}.kapt_metadata")), &metadata).unwrap();
    }
    let at = format!("{file}:6:16");
    let found = read(&root, "kapt");
    check(&found, &[(Error, &at, &found[0].2), (Error, &at, &found[1].2)]);
    // The type itself, by its annotation.
    let java = root.join(format!("{}.java", stubs[0]));
    let position = |line| stub_source(&java, line).map(|(_, line, col)| (line, col));
    assert_eq!(position(3), Some((3, 1)));
    assert_eq!(position(6), Some((6, 16)));
    // Without the positions the stub is kept.
    std::fs::remove_file(java.with_extension("kapt_metadata")).unwrap();
    assert_eq!(position(6), None);
    assert!(stub_positions(&metadata[..metadata.len() - 3]).is_none());
}

#[test]
fn r8_and_d8_errors() {
    let (_tmp, root) = project(&[("app/rules.pro", "-keep class a.B { *; }\n-keeep class com.x\n")]);
    check(&read(&root, "r8-rule"), &[(Error, "app/rules.pro:2:1", "Unknown option \"-keeep\"")]);
    // Two variants, one missing class, no source: the module's build script, without a line.
    check(
        &read(&root, "r8-missing2"),
        &[(Error, "app/build.gradle.kts", "Missing class com.gone.Gone (referenced from: int com.uses.Uses.n())")],
    );
    let duplicate = "Type com.example.notes.MainActivity is defined multiple times: ";
    for (log, file) in [("r8-dupclass", "core/build.gradle.kts"), ("d8-dupclass", "app/build.gradle.kts")] {
        let found = read(&root, log);
        assert!(found.len() == 1 && found[0].1 == file && found[0].2.starts_with(duplicate), "{found:?}");
    }
    let found = read(&root, "d8-dup");
    assert!(found.len() == 1 && found[0].1 == "app/build.gradle.kts", "{found:?}");
    assert!(found[0].2.starts_with("Duplicate class com.gone.Gone found in modules"), "{found:?}");
}

#[test]
fn compiler_and_aidl_errors() {
    let (_tmp, root) = project(&[]);
    assert_eq!(
        read(&root, "aidl"),
        [(
            Error,
            "app/src/main/aidl/com/example/notes/INoteService.aidl:6:1".into(),
            "syntax error, unexpected identifier".into()
        )]
    );
    let java = "app/src/main/java/com/example/notes/Legacy.java";
    check(
        &read(&root, "java"),
        &[
            (Error, &format!("{java}:5:5"), "cannot find symbol"),
            (Error, &format!("{java}:4:13"), "incompatible types: String cannot be converted to int"),
        ],
    );
    assert_eq!(read(&root, "agp9-java").len(), 1);
    check(
        &read(&root, "kotlin"),
        &[(
            Error,
            "core/src/main/kotlin/com/example/core/Notes.kt:7:12",
            "Initializer type mismatch: expected 'Int', actual 'String'.",
        )],
    );
    // A project folder with a space in its name.
    let spaced = read(&root, "space-java");
    assert_eq!(spaced.len(), 1);
    assert_eq!(spaced[0].1.rsplit_once("my app/").unwrap().1, format!("{java}:4:13"));
}

#[test]
fn a_successful_build_with_warnings_reports_only_warnings() {
    let (_tmp, root) = project(&[]);
    check(
        &read(&root, "warn2"),
        &[
            (
                Warning,
                "app/src/main/AndroidManifest.xml:4:5",
                "application@android:icon was tagged at AndroidManifest.xml:4 to remove other declarations but no other declaration present",
            ),
            (
                Warning,
                "app/src/main/kotlin/com/example/notes/Warn.kt:3:40",
                "'var year: Int' is deprecated. Deprecated in Java.",
            ),
        ],
    );
}

#[test]
fn the_app_s_own_output_after_the_build_is_not_read() {
    let (_tmp, root) = project(&[]);
    for lines in orders("streams-warnings", &root) {
        let android = AndroidSources::new(&root, &[module(&root, ":app"), module(&root, ":core")]).unwrap();
        let mut parser = OutputMessages::android_gradle(&root, &root, android);
        // The command is echoed before the build.
        let mut found = parser.step().len();
        found += lines.iter().map(|(stderr, l)| parser.feed(*stderr, l).len()).sum::<usize>();
        // `Installing …`, then the app.
        found += parser.step().len();
        assert_eq!(found, 3);
        for stderr in [false, true] {
            assert!(parser.feed(stderr, "ERROR: R8: Missing class a.B").is_empty());
            assert!(parser.feed(stderr, "e: file:///p/A.kt:1:1 no").is_empty());
        }
        assert!(parser.finish().is_empty());
    }
}

#[test]
fn an_overlay_nothing_names_stays_unresolved() {
    let (_tmp, root) = project(&[
        ("app/src/main/res/layout/activity_main.xml", LAYOUT),
        ("app/src/free/res/layout/activity_main.xml", LAYOUT),
    ]);
    let found = read(&root, "agp9-link");
    assert_eq!((found.len(), found[0].1.as_str()), (1, "app/build.gradle.kts"), "{found:?}");
}

#[test]
fn a_file_two_modules_have_stays_unresolved_after_a_merge() {
    // The merge of `:app` takes the resources of `:core` too; `free` may not even be built.
    let (_tmp, root) = project(&[
        ("app/src/free/res/layout/activity_main.xml", LAYOUT),
        ("core/src/main/res/layout/activity_main.xml", LAYOUT),
        ("app/src/main/res/layout/row.xml", LAYOUT),
        ("core/src/main/res/layout/row.xml", LAYOUT),
    ]);
    assert_eq!(read(&root, "agp9-link")[0].1, "app/build.gradle.kts");
    // What `:core` packages is its own.
    assert_eq!(read(&root, "link-lib")[0].1, "core/src/main/res/layout/row.xml:7:5");
}

#[test]
fn a_resource_error_the_output_ends_with_is_reported() {
    let (_tmp, root) = project(&[]);
    let out = messages(
        &root,
        &format!(
            "* What went wrong:\nExecution failed for task ':app:mergeFreeDebugResources'.\n   > Resource compilation \
             failed (Failed to compile resource file: {}/a.xml: . Cause: x: ParseError at [row,col]:[3,11]",
            root.display()
        ),
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].range.unwrap().start, ide_core::Pos::new(2, 10));
}

#[test]
fn messages_of_the_other_stream_inside_the_failure_report_are_kept() {
    let (_tmp, root) = project(&[]);
    let dir = root.display();
    let out = messages(
        &root,
        &format!(
            "* What went wrong:\nExecution failed for task ':app:mergeFreeDebugResources'.\ne: [ksp] {dir}/A.kt:3: first\n\
             ERROR: {dir}/b.xml:2: AAPT: error: second\n   > Resource compilation failed (Failed to compile resource \
             file: {dir}/c.xml: . Cause: x: ParseError at [row,col]:[3,11]\n> Task :core:preBuild\n        Message: \
             third). Check logs for more details.\n\n* Try:\n"
        ),
    );
    let mut texts: Vec<_> = out.iter().map(|m| m.text.as_str()).collect();
    texts.sort_unstable();
    assert_eq!(texts, ["first", "second", "third"]);
}

#[test]
fn a_parse_error_without_a_place_is_not_read() {
    assert!(
        broken_resource("Failed to compile resource file: /p/a.xml: . Cause: x ParseError at [row,col]:[0,0]")
            .is_none()
    );
    assert!(
        broken_resource("Failed to compile resource file: /p/a.xml: . Cause: x ParseError at [row,col]:[-1,-1]")
            .is_none()
    );
}

#[test]
fn an_android_message_right_after_a_javac_one_is_kept() {
    let (_tmp, root) = project(&[]);
    let at = |p: &str| root.join(p).display().to_string();
    let out = messages(
        &root,
        &format!(
            "{}:4: error: x\nERROR: {}:2: AAPT: error: y\n{}:5:1-2 Error:\n\tz\n",
            at("A.java"),
            at("b.xml"),
            at("AndroidManifest.xml")
        ),
    );
    let mut texts: Vec<_> = out.iter().map(|m| m.text.as_str()).collect();
    texts.sort_unstable();
    assert_eq!(texts, ["x", "y", "z"]);
}

#[test]
fn a_dex_error_after_missing_classes_is_not_put_in_their_module() {
    let (_tmp, root) = project(&[]);
    let rules = root.join("app/build/outputs/mapping/freeRelease/missing_rules.txt");
    let out = messages(
        &root,
        &format!(
            "ERROR: Missing classes detected while running R8. Please add them, generated in {}.\n\
             ERROR: R8: Missing class a.B\nERROR: D8: Cannot fit requested classes in a single dex file\n",
            rules.display()
        ),
    );
    let files: Vec<_> = out.iter().map(|m| m.path.clone().unwrap().to_path_buf()).collect();
    assert_eq!(files, [root.join("app/build.gradle.kts"), root.join("build.gradle.kts")]);
}

#[test]
fn a_duplicate_class_in_two_variants_is_one_problem() {
    let (_tmp, root) = project(&[]);
    for log in ["d8-dupclass", "r8-dupclass"] {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("testdata/android/build-output/{log}.txt"));
        let free = std::fs::read_to_string(file).unwrap().replace("/p/", &format!("{}/", root.display()));
        let free = free.split("\nFAILURE: ").next().unwrap().to_owned();
        let paid = free.replace("freeRelease", "paidRelease").replace("FreeRelease", "PaidRelease");
        assert_eq!(messages(&root, &format!("{free}\n{paid}\n")).len(), 1, "{log}");
    }
    // Other inputs: a module in a folder named like a variant, a file named like one.
    let duplicate = |input: &str| {
        let root = root.display();
        format!("ERROR: {root}/app/build/a/freeRelease/A.dex: D8: Type A is defined multiple times: {root}/{input}\n")
    };
    for [a, b] in [
        ["debug/build/b/A.dex", "release/build/b/A.dex"],
        ["app/build/libs/freeRelease-tools.jar", "app/build/libs/paidRelease-tools.jar"],
    ] {
        assert_eq!(messages(&root, &(duplicate(a) + &duplicate(b))).len(), 2, "{a}");
    }
    // A resource named like a variant is no build folder.
    let error =
        |name: &str| format!("ERROR: {}/a.xml:2: AAPT: error: resource string/{name} not found.\n", root.display());
    assert_eq!(messages(&root, &(error("debug") + &error("release"))).len(), 2);
}

#[test]
fn a_line_that_is_blank_now_is_marked_by_a_point() {
    let (_tmp, root) = project(&[("a.xml", "<a>\n    \n</a>\n")]);
    let range = messages(&root, &format!("ERROR: {}/a.xml:2: AAPT: error: x", root.display()))[0].range.unwrap();
    assert_eq!(range.start, range.end);
}

#[test]
fn variants_are_told_apart_with_windows_paths_too() {
    let (_tmp, root) = project(&[]);
    let mut android = AndroidSources::new(&root, &[module(&root, ":app")]).unwrap();
    android.modules[0].build_dir = PathBuf::from(r"C:\My App\app\build");
    let key = |path: &str| android.without_variants(&format!("Type A is defined multiple times: {path}, x"));
    let free = r"C:\My App\app\build\dex\freeRelease\dexBuilderFreeRelease\A.dex";
    assert_eq!(key(free), key(&free.replace("freeRelease", "paidRelease").replace("FreeRelease", "PaidRelease")));
    assert_eq!(key(free), key(&free.replace('\\', "/")));
    assert_ne!(key(r"C:\My App\app\build\libs\freeRelease.jar"), key(r"C:\My App\app\build\libs\paidRelease.jar"));
}

#[test]
fn windows_paths() {
    let read = |line: &str| {
        let m = tool_message(Error, line).remove(0);
        (m.path.unwrap(), m.line, m.col, m.end_col)
    };
    let layout = r"C:\My App\app\src\main\res\layout\a.xml";
    assert_eq!(read(&format!("{layout}:7: AAPT: error: x")), (layout.into(), Some(7), None, None));
    assert_eq!(read(&format!("{layout}:7:19: Resource and asset merger: x")), (layout.into(), Some(7), Some(19), None));
    assert_eq!(read(&format!("{layout}: AAPT: error: x")), (layout.into(), None, None, None));
    assert_eq!(read(r"C:\p\rules.pro:2:1-7: R8: x"), (r"C:\p\rules.pro".into(), Some(2), Some(1), Some(7)));
    assert_eq!(
        source_set_path(r"C:\g\daemon\8.14.3\a.app-main-8:/layout/a.xml"),
        Some(("a.app-main-8", "layout/a.xml"))
    );
    assert_eq!(source_set_path("C:/my-app/layout/a.xml"), None);
    assert_eq!(read(r"C:\p\I.aidl:6.1-8: x"), (r"C:\p\I.aidl".into(), Some(6), Some(1), Some(8)));
    let at = |line: &str| {
        let m = compiler_line(line).unwrap();
        (m.path.unwrap(), m.line, m.col)
    };
    let manifest = r"C:\My App\app\src\main\AndroidManifest.xml";
    assert_eq!(at(&format!("{manifest}:5:9-35 Error:")), (manifest.into(), Some(5), Some(9)));
    assert_eq!(at(&format!("{manifest} Error:")), (manifest.into(), None, None));
    assert_eq!(at(r"e: [ksp] C:\My App\Db.kt:16: x"), (r"C:\My App\Db.kt".into(), Some(16), None));
    assert_eq!(at(r"C:\My App\A.java:4: error: x"), (r"C:\My App\A.java".into(), Some(4), None));
    assert_eq!(at("e: file:///C:/My%20App/A.kt:4:9 x"), ("C:/My App/A.kt".into(), Some(4), Some(9)));
}

#[test]
fn builds_without_android_modules_have_no_android_sources() {
    let (_tmp, root) = project(&[]);
    let mut plain = module(&root, ":app");
    plain.android = None;
    assert!(AndroidSources::new(&root, &[plain]).is_none());
}

#[test]
fn a_run_takes_the_modules_of_its_own_linked_build() {
    let (_tmp, root) = project(&[("phone/settings.gradle.kts", ""), ("server/settings.gradle.kts", "")]);
    let plain = |dir: &str| ReportedProject {
        path: ":".into(),
        dir: root.join(dir).to_string_lossy().into_owned(),
        ..Default::default()
    };
    // `:app` of the build in `phone` is in a folder outside it.
    let builds = [
        ReportedBuild { dir: "phone".into(), projects: vec![plain("phone"), module(&root, ":app")].into() },
        ReportedBuild { dir: "server".into(), projects: vec![plain("server")].into() },
    ];
    let of = |dir: &str, any| AndroidSources::of_run(&root, &root.join(dir), &builds, any).map(|a| a.modules.len());
    assert_eq!([of("phone", false), of("app", false), of("server", false)], [Some(1), Some(1), None]);
    // Above the builds, or an Android App configuration.
    assert_eq!([of("", false), of("server", true)], [Some(1), Some(1)]);
}

#[test]
fn only_gradle_commands_get_the_android_modules() {
    use crate::compile::{BuildPlan, BuildStep, BuildSystem, Format};
    let (_tmp, root) = project(&[]);
    let mut gradle = BuildStep::new("gradle", &[], &root, Format::Gradle);
    gradle.gradle_build = Some(String::new());
    let sbt = BuildStep::new("sbt", &[], &root, Format::Gradle);
    let mut plan = BuildPlan { system: BuildSystem::Gradle, title: String::new(), steps: vec![sbt, gradle] };
    plan.add_android(&[ReportedBuild { dir: String::new(), projects: vec![module(&root, ":app")].into() }]);
    assert_eq!(plan.steps.iter().map(|s| s.format).collect::<Vec<_>>(), [Format::Gradle, Format::AndroidGradle]);
    assert!(plan.is_android());
}

/// The lines of a build's stdout and stderr in the orders two pipes may deliver them: one stream
/// before the other, or by turns.
fn orders(name: &str, root: &Path) -> [Vec<(bool, String)>; 4] {
    let stream = |stderr: bool| -> Vec<(bool, String)> {
        let file = format!("testdata/android/build-output/{name}.{}.txt", if stderr { "err" } else { "out" });
        let text = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join(file)).unwrap();
        text.replace("/p/", &format!("{}/", root.display())).lines().map(|l| (stderr, l.to_owned())).collect()
    };
    let turns = |a: Vec<_>, b: Vec<_>| {
        let (mut a, mut b) = (a.into_iter(), b.into_iter());
        let mut all = Vec::new();
        while a.len() + b.len() > 0 {
            all.extend(a.next());
            all.extend(b.next());
        }
        all
    };
    let (out, err) = (stream(false), stream(true));
    [
        [out.clone(), err.clone()].concat(),
        [err.clone(), out.clone()].concat(),
        turns(out.clone(), err.clone()),
        turns(err, out),
    ]
}

#[test]
fn messages_do_not_depend_on_which_stream_arrives_first() {
    let (_tmp, root) = project(&[]);
    // A KSP error on stdout and a javac one on stderr, before `BUILD FAILED` on stderr; a Kotlin
    // warning on stdout, before `BUILD SUCCESSFUL` there, and javac ones on stderr.
    for (name, expected) in [("streams-failed", 3), ("streams-warnings", 3)] {
        let found = orders(name, &root).map(|lines| {
            let android = AndroidSources::new(&root, &[module(&root, ":app"), module(&root, ":core")]).unwrap();
            let mut parser = OutputMessages::android_gradle(&root, &root, android);
            let mut out: Vec<BuildMessage> = lines.iter().flat_map(|(stderr, l)| parser.feed(*stderr, l)).collect();
            out.extend(parser.finish());
            let mut found: Vec<_> = out.iter().map(|m| format!("{:?} {:?} {}", m.path, m.range, m.text)).collect();
            found.sort();
            found
        });
        assert_eq!(found[0].len(), expected, "{:#?}", found[0]);
        assert!(found.iter().all(|f| *f == found[0]), "{found:#?}");
    }
}
