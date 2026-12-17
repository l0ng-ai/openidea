use super::*;
use crate::unity::editor_version;

fn write(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, text).unwrap();
}

fn meta(guid: &str) -> String {
    format!("fileFormatVersion: 2\nguid: {guid}\n")
}

fn project() -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(temp.path().join("Assets")).unwrap();
    std::fs::create_dir_all(temp.path().join("Packages")).unwrap();
    std::fs::create_dir_all(temp.path().join("ProjectSettings")).unwrap();
    write(temp.path(), "ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 6000.0.62f1\n");
    temp
}

const GAME_GUID: &str = "11111111111111111111111111111111";
const UI_GUID: &str = "22222222222222222222222222222222";
const EXTRA_GUID: &str = "33333333333333333333333333333333";
const DUPLICATE_ONE_GUID: &str = "44444444444444444444444444444444";
const DUPLICATE_TWO_GUID: &str = "55555555555555555555555555555555";

#[test]
fn resolves_packages_from_the_lockfile_and_falls_back_to_the_manifest() {
    let lockfile = r#"{
        "dependencies": {
            "com.unity.ugui": { "version": "2.0.0", "depth": 0, "source": "builtin" },
            "com.example.game": { "version": "1.2.3", "depth": 1, "source": "git" }
        }
    }"#;
    let manifest = r#"{"dependencies": {"com.unity.ugui": "1.0.0", "com.example.game": "file:../game"}}"#;
    let (source, packages) = parse_installed_packages(Some(lockfile), Some(manifest));
    assert_eq!(source, Some(UnityPackageSource::Lockfile));
    assert_eq!(
        packages,
        vec![
            UnityResolvedPackage {
                name: "com.example.game".into(),
                version: "1.2.3".into(),
                source: Some("git".into()),
                depth: Some(1),
            },
            UnityResolvedPackage {
                name: "com.unity.ugui".into(),
                version: "2.0.0".into(),
                source: Some("builtin".into()),
                depth: Some(0),
            },
        ]
    );

    for invalid in
        [None, Some("not json"), Some("{}"), Some(r#"{"dependencies":[]}"#), Some(r#"{"dependencies":{"broken":{}}}"#)]
    {
        let (source, packages) = parse_installed_packages(invalid, Some(manifest));
        assert_eq!(source, Some(UnityPackageSource::Manifest), "{invalid:?}");
        assert_eq!(
            packages,
            vec![
                UnityResolvedPackage {
                    name: "com.example.game".into(),
                    version: "file:../game".into(),
                    source: None,
                    depth: None,
                },
                UnityResolvedPackage {
                    name: "com.unity.ugui".into(),
                    version: "1.0.0".into(),
                    source: None,
                    depth: None
                },
            ]
        );
    }

    let (source, packages) = parse_installed_packages(None, Some(r#"{"dependencies": {"com.a": 1}}"#));
    assert_eq!(source, Some(UnityPackageSource::Manifest));
    assert!(packages.is_empty());
    assert_eq!(parse_installed_packages(None, Some("{")), (None, Vec::new()));
}

#[test]
fn reads_editor_version_and_meta_guids() {
    assert_eq!(editor_version("\u{feff}m_EditorVersion: 2022.3.62f1\r\nignored: x\n").as_deref(), Some("2022.3.62f1"));
    assert_eq!(editor_version("m_EditorVersion:\n"), None);
    assert_eq!(
        parse_meta_guid(&format!("\u{feff}fileFormatVersion: 2\r\nguid: {}\r\n", GAME_GUID.to_uppercase())).as_deref(),
        Some(GAME_GUID)
    );
    assert_eq!(parse_meta_guid("fileFormatVersion: 2\nguid: nope\n"), None);
    assert_eq!(
        parse_meta_guid("guid: 0123456789abcdef0123456789abcdef\n"),
        Some("0123456789abcdef0123456789abcdef".into())
    );
}

#[test]
fn parses_asmdef_and_asmref_with_defaults_and_jsonc() {
    let parsed = parse_asmdef(
        r#"{
            // Unity accepts comments and trailing commas.
            "name": "Game",
            "rootNamespace": "Game.Core",
            "references": ["GUID:22222222222222222222222222222222", "Tools"],
            "includePlatforms": ["Editor"],
            "excludePlatforms": ["Android"],
            "autoReferenced": false,
        }"#,
    )
    .unwrap();
    assert_eq!(
        parsed,
        ParsedAsmdef {
            name: "Game".into(),
            root_namespace: Some("Game.Core".into()),
            references: vec!["GUID:22222222222222222222222222222222".into(), "Tools".into()],
            include_platforms: vec!["Editor".into()],
            exclude_platforms: vec!["Android".into()],
            auto_referenced: false,
        }
    );

    let defaults = parse_asmdef(r#"{"name":"Plain"}"#).unwrap();
    assert_eq!(defaults.name, "Plain");
    assert_eq!(defaults.root_namespace, None);
    assert!(defaults.references.is_empty());
    assert!(defaults.include_platforms.is_empty() && defaults.exclude_platforms.is_empty());
    assert!(defaults.auto_referenced);
    assert!(parse_asmdef("{").is_err());
    assert!(parse_asmdef(r#"{"name":"  "}"#).is_err());

    assert_eq!(
        parse_asmref(r#"{"reference":"GUID:abcdefabcdefabcdefabcdefabcdefab"}"#).unwrap(),
        "GUID:abcdefabcdefabcdefabcdefabcdefab"
    );
    assert!(parse_asmref(r#"{"reference":""}"#).is_err());
    assert!(parse_asmref("[]").is_err());
}

#[test]
fn builds_the_assembly_graph_and_resolves_guids_and_names() {
    let temp = project();
    let root = temp.path();
    write(
        root,
        "Packages/packages-lock.json",
        r#"{"dependencies":{"com.unity.ugui":{"version":"2.0.0","depth":0,"source":"builtin"}}}"#,
    );
    write(
        root,
        "Assets/Core/Game.asmdef",
        r#"{
            "name": "Game",
            "rootNamespace": "Game.Core",
            "references": ["GUID:22222222222222222222222222222222", "UI", "GUID:99999999999999999999999999999999"],
            "includePlatforms": ["Editor"],
            "excludePlatforms": ["iOS"],
            "autoReferenced": false
        }"#,
    );
    write(root, "Assets/Core/Game.asmdef.meta", &meta(GAME_GUID));
    write(root, "Assets/UI/UI.asmdef", r#"{"name":"UI"}"#);
    write(root, "Assets/UI/UI.asmdef.meta", &meta(UI_GUID));
    write(root, "Assets/UI/Extra.asmref", r#"{"reference":"GUID:22222222222222222222222222222222"}"#);
    write(root, "Assets/UI/Extra.asmref.meta", &meta(EXTRA_GUID));
    write(root, "Packages/Embedded/Embedded.asmdef", r#"{"name":"Embedded"}"#);
    write(root, "Packages/Embedded/Embedded.asmdef.meta", &meta("66666666666666666666666666666666"));

    let model = load(root, &[], &CancellationToken::new()).unwrap();
    assert_eq!(model.editor_version.as_deref(), Some("6000.0.62f1"));
    assert_eq!(model.package_source, Some(UnityPackageSource::Lockfile));
    assert_eq!(model.packages.len(), 1);
    assert_eq!(model.packages[0].name, "com.unity.ugui");
    assert_eq!(model.assemblies.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["Game", "UI", "Embedded"]);

    let game = &model.assemblies[0];
    assert_eq!(game.root_namespace.as_deref(), Some("Game.Core"));
    assert_eq!(game.path, "Assets/Core/Game.asmdef");
    assert_eq!(game.guid.as_deref(), Some(GAME_GUID));
    assert_eq!(game.include_platforms, ["Editor"]);
    assert_eq!(game.exclude_platforms, ["iOS"]);
    assert!(!game.auto_referenced);
    assert_eq!(game.references.len(), 3);
    assert_eq!(
        game.references[0],
        UnityAssemblyReference {
            reference: format!("GUID:{UI_GUID}"),
            kind: UnityReferenceKind::Guid,
            resolved: true,
            path: Some("Assets/UI/UI.asmdef".into()),
            assembly: Some("UI".into()),
            guid: Some(UI_GUID.into()),
        }
    );
    assert_eq!(game.references[1].kind, UnityReferenceKind::Name);
    assert!(game.references[1].resolved);
    assert_eq!(game.references[1].path.as_deref(), Some("Assets/UI/UI.asmdef"));
    assert_eq!(game.references[1].assembly.as_deref(), Some("UI"));
    assert_eq!(game.references[2].reference, "GUID:99999999999999999999999999999999");
    assert!(!game.references[2].resolved);
    assert!(game.references[2].path.is_none());

    assert_eq!(model.asmrefs.len(), 1);
    let extra = &model.asmrefs[0];
    assert_eq!(extra.path, "Assets/UI/Extra.asmref");
    assert_eq!(extra.guid.as_deref(), Some(EXTRA_GUID));
    assert!(extra.reference.resolved);
    assert_eq!(extra.reference.path.as_deref(), Some("Assets/UI/UI.asmdef"));
    assert_eq!(extra.reference.assembly.as_deref(), Some("UI"));

    assert_eq!(
        model.diagnostics,
        vec![UnityDiagnostic::UnresolvedReference {
            path: "Assets/Core/Game.asmdef".into(),
            reference: "GUID:99999999999999999999999999999999".into(),
        }]
    );
}

#[test]
fn reports_missing_meta_unresolved_references_invalid_files_and_duplicate_names() {
    let temp = project();
    let root = temp.path();
    write(
        root,
        "Assets/Core/Game.asmdef",
        r#"{"name":"Game","references":["GUID:deadbeefdeadbeefdeadbeefdeadbeef","Nowhere"]}"#,
    );
    write(root, "Assets/Core/Game.asmdef.meta", &meta(GAME_GUID));
    write(root, "Assets/NoMeta/NoMeta.asmdef", r#"{"name":"NoMeta"}"#);
    write(root, "Assets/Duplicates/First.asmdef", r#"{"name":"Shared"}"#);
    write(root, "Assets/Duplicates/First.asmdef.meta", &meta(DUPLICATE_ONE_GUID));
    write(root, "Assets/Duplicates/Second.asmdef", r#"{"name":"Shared"}"#);
    write(root, "Assets/Duplicates/Second.asmdef.meta", &meta(DUPLICATE_TWO_GUID));
    write(root, "Assets/Broken/Broken.asmdef", "{ not json");
    write(root, "Assets/Broken/Broken.asmdef.meta", &meta("77777777777777777777777777777777"));
    write(root, "Assets/Broken/BadMeta.asmdef", r#"{"name":"BadMeta"}"#);
    write(root, "Assets/Broken/BadMeta.asmdef.meta", "fileFormatVersion: 2\n");
    write(root, "Assets/Broken/Link.asmref", r#"{"reference":"GUID:88888888888888888888888888888888"}"#);
    write(root, "Assets/Broken/Link.asmref.meta", &meta("99999999999999999999999999999998"));

    let model = load(root, &[], &CancellationToken::new()).unwrap();
    assert!(model.diagnostics.contains(&UnityDiagnostic::MissingMeta { path: "Assets/NoMeta/NoMeta.asmdef".into() }));
    assert!(model.diagnostics.contains(&UnityDiagnostic::InvalidMeta {
        path: "Assets/Broken/BadMeta.asmdef".into(),
        message: "missing or invalid guid".into(),
    }));
    assert!(model.diagnostics.iter().any(
        |d| matches!(d, UnityDiagnostic::InvalidDefinition { path, .. } if path == "Assets/Broken/Broken.asmdef")
    ));
    assert!(model.diagnostics.contains(&UnityDiagnostic::UnresolvedReference {
        path: "Assets/Core/Game.asmdef".into(),
        reference: "GUID:deadbeefdeadbeefdeadbeefdeadbeef".into(),
    }));
    assert!(model.diagnostics.contains(&UnityDiagnostic::UnresolvedReference {
        path: "Assets/Core/Game.asmdef".into(),
        reference: "Nowhere".into(),
    }));
    assert!(model.diagnostics.contains(&UnityDiagnostic::UnresolvedReference {
        path: "Assets/Broken/Link.asmref".into(),
        reference: "GUID:88888888888888888888888888888888".into(),
    }));
    assert!(model.diagnostics.contains(&UnityDiagnostic::DuplicateAssemblyName {
        name: "Shared".into(),
        paths: vec!["Assets/Duplicates/First.asmdef".into(), "Assets/Duplicates/Second.asmdef".into()],
    }));
    assert_eq!(model.assemblies.len(), 5);
    assert!(!model.asmrefs[0].reference.resolved);
}

#[test]
fn resolves_guid_references_to_asmref_files_and_passes_through_the_assembly() {
    let temp = project();
    let root = temp.path();
    write(root, "Assets/Core/Core.asmdef", r#"{"name":"Core"}"#);
    write(root, "Assets/Core/Core.asmdef.meta", &meta(GAME_GUID));
    write(root, "Assets/Shared/Shared.asmref", r#"{"reference":"GUID:11111111111111111111111111111111"}"#);
    write(root, "Assets/Shared/Shared.asmref.meta", &meta(UI_GUID));
    write(root, "Assets/User/User.asmdef", r#"{"name":"User","references":["GUID:22222222222222222222222222222222"]}"#);
    write(root, "Assets/User/User.asmdef.meta", &meta(EXTRA_GUID));

    let model = load(root, &[], &CancellationToken::new()).unwrap();
    let user = model.assemblies.iter().find(|a| a.name == "User").unwrap();
    let reference = &user.references[0];
    assert!(reference.resolved);
    assert_eq!(reference.path.as_deref(), Some("Assets/Shared/Shared.asmref"));
    assert_eq!(reference.guid.as_deref(), Some(UI_GUID));
    assert_eq!(reference.assembly.as_deref(), Some("Core"));
    assert!(model.diagnostics.is_empty(), "{:?}", model.diagnostics);
}

#[test]
fn skips_non_unity_projects_and_symlinked_directories() {
    let temp = tempfile::tempdir().unwrap();
    assert!(load(temp.path(), &[], &CancellationToken::new()).is_err());

    let temp = project();
    let root = temp.path();
    write(root, "Assets/Hidden/Hidden.asmdef", r#"{"name":"Hidden"}"#);
    write(root, "Assets/Hidden/Hidden.asmdef.meta", &meta(GAME_GUID));
    #[cfg(unix)]
    {
        let linked = root.join("Assets/Linked");
        std::os::unix::fs::symlink(root.join("Assets/Hidden"), &linked).unwrap();
    }
    let model = load(root, &[], &CancellationToken::new()).unwrap();
    assert_eq!(model.assemblies.len(), 1);
}

#[test]
fn respects_ignore_files_project_exclusions_and_cancellation() {
    let temp = project();
    let root = temp.path();
    write(root, ".gitignore", "/Assets/Ignored/\n");
    for folder in ["Library", "Assets/Ignored", "Assets/Excluded", "Assets/.hidden", "Packages/Docs~", "Assets/Core"] {
        write(root, &format!("{folder}/A.asmdef"), r#"{"name":"Core"}"#);
    }
    let cancel = CancellationToken::new();
    let model = load(root, &["Assets/Excluded".into()], &cancel).unwrap();
    assert_eq!(model.assemblies.len(), 1);
    assert_eq!(model.assemblies[0].path, "Assets/Core/A.asmdef");
    cancel.cancel();
    assert_eq!(load(root, &[], &cancel).unwrap_err().kind, IdeError::cancelled().kind);
}

#[test]
fn rejects_oversized_graphs_and_reports_cyclic_asmrefs() {
    let temp = project();
    let root = temp.path();
    write(root, "Assets/Loop.asmref", &format!(r#"{{"reference":"GUID:{GAME_GUID}"}}"#));
    write(root, "Assets/Loop.asmref.meta", &meta(GAME_GUID));
    let model = load(root, &[], &CancellationToken::new()).unwrap();
    assert!(!model.asmrefs[0].reference.resolved);
    assert!(matches!(model.diagnostics.as_slice(), [UnityDiagnostic::UnresolvedReference { .. }]));
    let references = vec!["Missing"; MAX_REFERENCES + 1];
    write(root, "Assets/Huge.asmdef", &serde_json::json!({"name":"Huge", "references":references}).to_string());
    assert!(load(root, &[], &CancellationToken::new()).is_err());
}
