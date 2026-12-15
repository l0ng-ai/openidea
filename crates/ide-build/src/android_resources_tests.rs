use super::*;
use crate::android::{AndroidSourceSet, ReportedAndroid};

fn write(root: &Path, file: &str, text: &str) -> PathBuf {
    let path = root.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    path
}

fn project(root: &Path, name: &str, sets: &[&str]) -> ReportedProject {
    let dir = root.join(name);
    let at = |p: String| dir.join(p).to_string_lossy().into_owned();
    let source_sets = sets
        .iter()
        .map(|set| AndroidSourceSet {
            name: (*set).to_owned(),
            src: vec![at(format!("src/{set}/java"))],
            res: vec![at(format!("src/{set}/res"))],
            manifest: Some(at(format!("src/{set}/AndroidManifest.xml"))),
            ..Default::default()
        })
        .collect();
    ReportedProject {
        path: format!(":{name}"),
        dir: dir.to_string_lossy().into_owned(),
        android: Some(ReportedAndroid { kind: "application".into(), source_sets, ..Default::default() }),
        ..Default::default()
    }
}

/// The position just inside the first `needle` of `text`, `skip` characters in.
fn at(text: &str, needle: &str, skip: usize) -> Pos {
    Lines::new(text).pos(text.find(needle).unwrap() + skip)
}

fn none(_: &Path) -> Option<String> {
    None
}

struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    modules: Vec<ResourceModule>,
    index: ResourceIndex,
}

impl Fixture {
    fn new(files: &[(&str, &str)]) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        files.iter().for_each(|(file, text)| {
            write(&root, file, text);
        });
        let modules = modules(&[project(&root, "app", &["main", "debug"]), project(&root, "lib", &["main"])]);
        Self { _tmp: tmp, root, modules, index: ResourceIndex::default() }
    }

    fn scan(&mut self) -> Vec<IndexedFile> {
        self.index.scan(&self.modules, true, &none, &CancellationToken::new()).unwrap()
    }

    fn short(&self, found: Found) -> Vec<String> {
        found
            .into_iter()
            .map(|(p, r)| {
                format!("{}:{}", p.strip_prefix(&self.root).unwrap().to_string_lossy().replace('\\', "/"), r.start.line)
            })
            .collect()
    }

    fn definitions(&mut self, from: &str, kind: &str, name: &str) -> Vec<String> {
        let files = self.scan();
        let target = Target { kind: kind.into(), name: name.into(), declaration: None };
        let found = definitions(&self.modules, &files, &self.root.join(from), &target);
        self.short(found)
    }

    fn references(&mut self, from: &str, kind: &str, name: &str) -> Vec<String> {
        let files = self.scan();
        let target = Target { kind: kind.into(), name: name.into(), declaration: None };
        let found = references(&self.modules, &files, &self.root.join(from), &target, false);
        self.short(found)
    }
}

fn code(text: &str, kotlin: bool) -> Vec<String> {
    let mut items = FileItems::default();
    parse_code(text, kotlin, &mut items);
    items.refs.into_iter().map(|i| format!("{}/{}", i.kind, i.name)).collect()
}

#[test]
fn code_finds_r_references_and_nothing_in_comments_or_strings() {
    let cases: &[(&str, &[&str])] = &[
        ("val a = R.string.greeting", &["string/greeting"]),
        ("R\n    .layout\n    .main", &["layout/main"]),
        ("com.example.R.id.title", &["id/title"]),
        ("import com.lib.R as LibR\nLibR.color.accent", &["color/accent"]),
        ("// R.string.a\n/* R.string.b /* nested */ R.string.c */", &[]),
        ("val s = \"R.string.a\"; val t = \"\"\"R.string.b\"\"\"", &[]),
        ("\"text ${getString(R.string.a) + \"R.string.no\"} R.string.no\"", &["string/a"]),
        ("\"${ if (x) { R.string.a } else { \"}\" } }\" + R.string.b", &["string/a", "string/b"]),
        ("val c = '\"'; R.string.after_char", &["string/after_char"]),
        ("android.R.string.ok", &[]),
        ("import android.R\nR.string.ok", &[]),
        ("import android.R\ncom.example.R.string.mine", &["string/mine"]),
        ("BR.string.a; R.unknown.a; R.string; MyR.string.a", &[]),
        ("val é = \"é\"; R.string.a", &["string/a"]),
    ];
    for (text, expected) in cases {
        assert_eq!(code(text, true), *expected, "{text}");
    }
    assert_eq!(code("/* /* */ R.string.a; char c = '\\''; R.id.b;", false), ["string/a", "id/b"]);
}

#[test]
fn values_files_declare_every_kind_and_their_references() {
    let text = r##"<resources>
  <!-- <string name="commented">@string/no</string> -->
  <string name="app.name">Notes</string>
  <string name='alias'>@string/app.name</string>
  <color name="accent">#fff</color>
  <string-array name="days"><item>@string/alias</item></string-array>
  <integer-array name="numbers"/>
  <plurals name="files"/>
  <dimen name="gap">4dp</dimen>
  <item type="id" name="row"/>
  <declare-styleable name="Chart"><attr name="barColor"/><attr name="android:text"/></declare-styleable>
  <style name="Base.Card"/>
  <style name="Card" parent="Base.Card"><item name="android:textColor">?attr/colorAccent</item></style>
  <style name="Plain" parent="@android:style/Widget"><item name="x">@android:string/ok</item></style>
  <public name="typo"/>
</resources>"##;
    let mut items = FileItems::default();
    parse_xml(text, true, &mut items);
    let names = |list: &[Item]| list.iter().map(|i| format!("{}/{}", i.kind, i.name)).collect::<Vec<_>>();
    assert_eq!(
        names(&items.defs),
        [
            "string/app_name",
            "string/alias",
            "color/accent",
            "array/days",
            "array/numbers",
            "plurals/files",
            "dimen/gap",
            "id/row",
            "styleable/Chart",
            "attr/barColor",
            "style/Base_Card",
            "style/Card",
            "style/Plain",
        ]
    );
    assert_eq!(names(&items.refs), ["string/app_name", "string/alias", "attr/colorAccent", "style/Base_Card"]);
}

#[test]
fn layouts_declare_ids_and_survive_being_half_typed() {
    let text = "<LinearLayout android:id=\"@+id/root\">\n  <View android:layout_below=\"@id/root\"\n    android:text=\"@com.example:string/x\" android:background=\"?colorPrimary\" a=\"@null\" b=\"me@string/no\" c=\"@string/";
    let mut items = FileItems::default();
    parse_xml(text, false, &mut items);
    let names = |list: &[Item]| list.iter().map(|i| format!("{}/{}", i.kind, i.name)).collect::<Vec<_>>();
    assert_eq!(names(&items.defs), ["id/root"]);
    assert_eq!(names(&items.refs), ["id/root", "string/x", "attr/colorPrimary"]);
}

#[test]
fn columns_are_utf16() {
    let mut items = FileItems::default();
    parse_xml("<a>😀</a><b c=\"@string/x\"/>", false, &mut items);
    assert_eq!(items.refs[0].range, Range::new(Pos::new(0, 15), Pos::new(0, 24)));
}

const STRINGS: &str = "<resources>\n  <string name=\"greeting\">Hi</string>\n</resources>\n";

#[test]
fn definitions_prefer_the_own_module_and_the_unqualified_folder() {
    let mut fx = Fixture::new(&[
        ("app/src/main/res/values-zh/strings.xml", STRINGS),
        ("app/src/main/res/values/strings.xml", STRINGS),
        ("app/src/debug/res/values/strings.xml", STRINGS),
        ("lib/src/main/res/values/strings.xml", STRINGS),
        ("lib/src/main/res/values/colors.xml", "<resources><color name=\"brand\"/></resources>"),
        ("app/src/main/res/drawable-hdpi/icon.9.png", ""),
        ("app/src/main/res/layout/main.xml", "<View android:id=\"@+id/title\"/>"),
        ("app/src/main/res/layout-land/main.xml", "<View android:id=\"@+id/title\"/>"),
    ]);
    let from = "app/src/main/java/A.kt";
    assert_eq!(
        fx.definitions(from, "string", "greeting"),
        [
            "app/src/main/res/values/strings.xml:1",
            "app/src/debug/res/values/strings.xml:1",
            "app/src/main/res/values-zh/strings.xml:1",
        ]
    );
    // Only the library declares it.
    assert_eq!(fx.definitions(from, "color", "brand"), ["lib/src/main/res/values/colors.xml:0"]);
    assert_eq!(fx.definitions(from, "drawable", "icon"), ["app/src/main/res/drawable-hdpi/icon.9.png:0"]);
    assert_eq!(
        fx.definitions(from, "layout", "main"),
        ["app/src/main/res/layout/main.xml:0", "app/src/main/res/layout-land/main.xml:0"]
    );
    assert_eq!(fx.definitions(from, "id", "title").len(), 2);
    assert!(fx.definitions(from, "string", "missing").is_empty());
}

#[test]
fn references_cover_code_xml_and_manifest_and_skip_a_module_with_its_own() {
    let mut fx = Fixture::new(&[
        ("app/src/main/res/values/strings.xml", STRINGS),
        ("app/src/main/AndroidManifest.xml", "<application\n android:label=\"@string/greeting\"/>"),
        ("app/src/main/java/A.kt", "val a = R.string.greeting"),
        ("app/src/debug/java/B.java", "int b = R.string.greeting;"),
        ("app/build/generated/R.java", "int b = R.string.greeting;"),
        ("lib/src/main/res/values/strings.xml", STRINGS),
        ("lib/src/main/java/C.kt", "val c = R.string.greeting"),
    ]);
    assert_eq!(
        fx.references("app/src/main/res/values/strings.xml", "string", "greeting"),
        ["app/src/main/AndroidManifest.xml:1", "app/src/main/java/A.kt:0", "app/src/debug/java/B.java:0"]
    );
    assert_eq!(
        fx.references("lib/src/main/java/C.kt", "string", "greeting"),
        ["lib/src/main/java/C.kt:0"],
        "the library's own string is not the application's"
    );
}

#[test]
fn only_changed_files_are_parsed_again() {
    let mut fx = Fixture::new(&[
        ("app/src/main/res/values/strings.xml", STRINGS),
        ("app/src/main/java/A.kt", "val a = R.string.greeting"),
    ]);
    fx.scan();
    fx.scan();
    assert_eq!(fx.index.parsed, 2);
    write(&fx.root, "app/src/main/java/A.kt", "val a = R.string.greeting + R.string.greeting");
    assert_eq!(fx.references("app/src/main/java/A.kt", "string", "greeting").len(), 2);
    assert_eq!(fx.index.parsed, 3);
    write(&fx.root, "app/src/main/java/New.kt", "val n = R.string.greeting");
    std::fs::remove_file(fx.root.join("app/src/main/java/A.kt")).unwrap();
    assert_eq!(fx.references("app/src/main/java/New.kt", "string", "greeting"), ["app/src/main/java/New.kt:0"]);
    assert_eq!(fx.index.files.len(), 2, "the deleted file left the cache");
}

#[test]
fn unsaved_text_wins_and_a_cancelled_scan_stops() {
    let mut fx = Fixture::new(&[("app/src/main/res/values/strings.xml", STRINGS)]);
    let path = fx.root.join("app/src/main/res/values/strings.xml");
    let open = |p: &Path| (p == path).then(|| "<resources><string name=\"typed\"/></resources>".to_owned());
    let files = fx.index.scan(&fx.modules, false, &open, &CancellationToken::new()).unwrap();
    assert_eq!(files[0].items.defs[0].name, "typed");
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(fx.index.scan(&fx.modules, true, &none, &cancel).is_err());
}

#[test]
fn a_project_without_android_modules_reads_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    write(tmp.path(), "src/main/res/values/strings.xml", STRINGS);
    let plain = ReportedProject { dir: tmp.path().to_string_lossy().into_owned(), ..Default::default() };
    let modules = modules(&[plain]);
    assert!(modules.is_empty());
    let mut index = ResourceIndex::default();
    assert!(index.scan(&modules, true, &none, &CancellationToken::new()).unwrap().is_empty());
    assert_eq!((index.parsed, index.files.len()), (0, 0));
}

#[test]
fn the_caret_picks_a_declaration_or_a_use() {
    let text = "val a = getString(R.string.greeting)";
    let mut items = FileItems::default();
    parse_code(text, true, &mut items);
    for (needle, skip) in [("R.string", 0), ("string.g", 2), ("greeting", 8)] {
        assert_eq!(target_at(&items, at(text, needle, skip)).unwrap().name, "greeting", "{needle}");
    }
    assert!(target_at(&items, at(text, "getString", 2)).is_none());

    let mut items = FileItems::default();
    parse_xml(STRINGS, true, &mut items);
    let target = target_at(&items, at(STRINGS, "greeting", 3)).unwrap();
    assert!(target.declaration.is_some());
    assert!(target_at(&items, at(STRINGS, "Hi", 1)).is_none());
}

#[test]
fn completion_offers_resources_after_an_at_sign() {
    let mut fx = Fixture::new(&[
        ("app/src/main/res/values/strings.xml", STRINGS),
        ("app/src/main/res/values-zh/strings.xml", STRINGS),
        ("lib/src/main/res/values/colors.xml", "<resources><color name=\"brand\"/></resources>"),
    ]);
    let files = fx.scan();
    let from = fx.root.join("app/src/main/res/layout/a.xml");
    let labels = |before: &str| {
        completions(&fx.modules, &files, &from, before)
            .map(|(col, items)| (col, items.into_iter().map(|i| i.0).collect::<Vec<_>>()))
    };
    let all = vec!["@string/greeting".to_owned(), "@color/brand".to_owned()];
    assert_eq!(labels("  android:text=\"@"), Some((16, all.clone())));
    assert_eq!(labels("<item>@str"), Some((6, all)));
    assert_eq!(labels("<item>@string/gre"), Some((6, vec!["@string/greeting".to_owned()])));
    assert_eq!(labels("<item>@color/"), Some((6, vec!["@color/brand".to_owned()])));
    for no in ["android:id=\"@+id/", "text=\"mail@", "text=\"@string/a ", "plain"] {
        assert_eq!(labels(no), None, "{no}");
    }
}
