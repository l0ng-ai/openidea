use super::*;

const URL: &str = "https://github.com/l0ng-ai/openidea-unity.git#stable";

fn manifest(value: &str) -> String {
    format!(
        "{{\n  \"dependencies\": {{\n    \"com.openidea.ide\": \"{value}\",\n    \"com.unity.ugui\": \"2.0.0\"\n  }}\n}}\n"
    )
}

/// The manifest after the edit, which must be valid JSON that needs no further edit.
fn applied(text: &str) -> String {
    let (_, change) = edit(text).unwrap().expect("an edit");
    let mut document = Document::new(text);
    document.apply_edits(&[change]).unwrap();
    let after = document.text();
    let json: serde_json::Value = serde_json::from_str(after.trim_start_matches('\u{feff}')).unwrap();
    assert!(json["dependencies"][NAME].is_string(), "{after}");
    assert_eq!(edit(&after).unwrap(), None, "{after}");
    after
}

#[test]
fn finds_the_package_in_the_manifest() {
    use UnityPackage::*;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    assert_eq!(status(root), Unreadable);
    std::fs::create_dir(root.join("Packages")).unwrap();
    let check = |text: &str, expected| {
        std::fs::write(root.join(MANIFEST), text).unwrap();
        assert_eq!(status(root), expected, "{text}");
    };
    for (value, expected) in [
        (URL, Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git#v1.0.0", Outdated),
        ("https://github.com/l0ng-ai/openidea-unity.git#1.0.0", Outdated),
        ("https://github.com/l0ng-ai/openidea-unity.git#v1.1.0-preview.1", Outdated),
        ("git@github.com:l0ng-ai/openidea-unity.git#v1.0.0", Outdated),
        ("https://github.com/l0ng-ai/openidea-unity.git#v1.10.0", Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git#v2.0.0", Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git#main", Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git#stable", Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git#v1.1.0", Installed),
        ("https://github.com/l0ng-ai/openidea-unity.git", Installed),
        ("https://github.com/someone/fork.git#v1.0.0", Installed),
        ("https://github.com/l0ng-ai/openidea-unity-fork.git#v1.0.0", Installed),
        ("https://example.org/l0ng-ai/openidea-unity.git#v1.0.0", Installed),
        ("file:../l0ng-ai/openidea-unity#v1.0.0", Installed),
        ("file:../openidea-unity", Installed),
        ("1.0.0", Installed),
    ] {
        check(&manifest(value), expected);
    }
    check(r#"{"dependencies":{"com.unity.ugui":"2.0.0"}}"#, Missing);
    check("{}", Missing);
    check("\u{feff}{\"dependencies\":{}}", Missing);
    for invalid in ["", "[]", "{", r#"{"dependencies":[]}"#, r#"{"dependencies":{},}"#] {
        check(invalid, Unreadable);
    }
}

#[test]
fn finds_an_embedded_package_by_its_name() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let package = root.join("Packages/my-clone");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(root.join(MANIFEST), r#"{"dependencies":{}}"#).unwrap();
    std::fs::write(package.join("package.json"), r#"{"name":"com.example.other"}"#).unwrap();
    assert_eq!(status(root), UnityPackage::Missing);
    std::fs::write(package.join("package.json"), r#"{"name":"com.openidea.ide","version":"1.0.0"}"#).unwrap();
    assert_eq!(status(root), UnityPackage::Installed);
}

#[test]
fn adds_only_its_entry_in_the_files_own_layout() {
    let ours = format!("\"{NAME}\": \"{URL}\"");
    for (before, after) in [
        (
            "{\n  \"dependencies\": {\n    \"com.unity.ugui\": \"2.0.0\"\n  },\n  \"testables\": []\n}\n",
            format!(
                "{{\n  \"dependencies\": {{\n    {ours},\n    \"com.unity.ugui\": \"2.0.0\"\n  }},\n  \"testables\": []\n}}\n"
            ),
        ),
        (
            "{\n\t\"dependencies\": {\n\t\t\"b\": \"2\",\n\t\t\"a\": \"1\"\n\t}\n}",
            format!("{{\n\t\"dependencies\": {{\n\t\t{ours},\n\t\t\"b\": \"2\",\n\t\t\"a\": \"1\"\n\t}}\n}}"),
        ),
        (r#"{"dependencies":{"a":"1"}}"#, format!("{{\"dependencies\":{{{ours},\"a\":\"1\"}}}}")),
        (
            "{\n  \"dependencies\": {},\n  \"é\": \"😀\"\n}",
            format!("{{\n  \"dependencies\": {{\n    {ours}\n  }},\n  \"é\": \"😀\"\n}}"),
        ),
        ("{\n  \"dependencies\": {\n  }\n}", format!("{{\n  \"dependencies\": {{\n    {ours}\n  }}\n}}")),
        (
            "{\n  \"testables\": []\n}",
            format!("{{\n  \"dependencies\": {{\n    {ours}\n  }},\n  \"testables\": []\n}}"),
        ),
        ("{\n\t\"dependencies\": {}\n}", format!("{{\n\t\"dependencies\": {{\n\t\t{ours}\n\t}}\n}}")),
        (
            "{\n\t\"testables\": []\n}",
            format!("{{\n\t\"dependencies\": {{\n\t\t{ours}\n\t}},\n\t\"testables\": []\n}}"),
        ),
        ("{}", format!("{{\n  \"dependencies\": {{\n    {ours}\n  }}\n}}")),
        ("{ \"é😀\": 1, \"dependencies\": { \"a\": \"1\" } }", {
            format!("{{ \"é😀\": 1, \"dependencies\": {{ {ours}, \"a\": \"1\" }} }}")
        }),
    ] {
        assert_eq!(applied(before), after);
    }
}

#[test]
fn raises_only_the_version_of_an_older_one() {
    for url in ["https://github.com/l0ng-ai/openidea-unity.git", "git@github.com:l0ng-ai/openidea-unity.git"] {
        let before = manifest(&format!("{url}#v1.0.0"));
        assert_eq!(applied(&before), manifest(&format!("{url}#stable")));
    }
}

#[cfg(unix)]
#[test]
fn refuses_a_linked_manifest() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let target = root.join("other.json");
    std::fs::create_dir(root.join("Packages")).unwrap();
    std::fs::write(&target, "{}").unwrap();
    std::os::unix::fs::symlink(&target, root.join(MANIFEST)).unwrap();
    assert_eq!(status(root), UnityPackage::Unreadable);
    assert!(manifest_path(root).is_err());
}
