use crate::common;

use ide_host::Host;
use ide_host::ops::db;
use std::sync::Arc;

#[tokio::test]
async fn new_query_consoles_are_numbered_after_the_default_one() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let host = Arc::new(Host::new(common::host_config(base)));
    let root = base.join("data/consoles/db/pg");
    let names = |paths: Vec<ide_core::IpcPath>| -> Vec<String> {
        paths.iter().map(|p| p.0.file_name().unwrap().to_string_lossy().into_owned()).collect()
    };
    assert!(db::db_consoles(&host, "pg".into(), false).await.unwrap().is_empty());
    // The first new console is the default one, then console_1, console_2…
    let first = db::db_consoles(&host, "pg".into(), true).await.unwrap();
    assert_eq!(names(first.clone()), ["console.sql"]);
    assert_eq!(first[0].0, root.join("console.sql"));
    assert_eq!(names(db::db_consoles(&host, "pg".into(), true).await.unwrap()), ["console.sql", "console_1.sql"]);
    let all = db::db_consoles(&host, "pg".into(), true).await.unwrap();
    assert_eq!(names(all.clone()), ["console.sql", "console_1.sql", "console_2.sql"]);
    // Numbers sort numerically, and the default console path is the first one.
    std::fs::write(all[0].0.with_file_name("console_10.sql"), "").unwrap();
    assert_eq!(names(db::db_consoles(&host, "pg".into(), false).await.unwrap())[3], "console_10.sql");
    assert_eq!(db::db_console_path(&host, "pg".into()).await.unwrap().0, all[0].0);
    // Each database of a source has its own consoles.
    assert!(db::db_consoles(&host, "pg:other".into(), false).await.unwrap().is_empty());
    assert!(db::db_consoles(&host, "../x".into(), true).await.is_err());
}

#[tokio::test]
async fn consoles_root_is_the_directory_listed_in_the_project_view() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let host = Arc::new(Host::new(common::host_config(base)));
    let root = db::db_consoles_dir(&host).await.unwrap();
    assert_eq!(root.0, base.join("data/consoles/db"));
    assert!(root.0.is_dir());
}

#[tokio::test(flavor = "multi_thread")]
async fn consoles_created_at_once_get_their_own_files() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let host = Arc::new(Host::new(common::host_config(base)));
    let mut calls = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let host = host.clone();
        calls.spawn(async move { db::db_consoles(&host, "pg".into(), true).await });
    }
    while let Some(call) = calls.join_next().await {
        call.unwrap().unwrap();
    }
    let mut names: Vec<_> = std::fs::read_dir(base.join("data/consoles/db/pg"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    let mut expected: Vec<_> = (1..8).map(|n| format!("console_{n}.sql")).collect();
    expected.insert(0, "console.sql".into());
    expected.sort();
    assert_eq!(names, expected);
}

#[tokio::test]
async fn an_existing_console_keeps_its_text() {
    let tmp = tempfile::tempdir().unwrap();
    let host = Host::new(common::host_config(tmp.path()));
    let console = db::db_console_path(&host, "pg".into()).await.unwrap().0;
    std::fs::write(&console, "select 1;").unwrap();
    db::db_console_path(&host, "pg".into()).await.unwrap();
    db::db_consoles(&host, "pg".into(), true).await.unwrap();
    assert_eq!(std::fs::read_to_string(&console).unwrap(), "select 1;");
}

#[tokio::test]
async fn consoles_list_custom_named_sql_files_after_numbered_consoles() {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let host = Host::new(common::host_config(base));
    let dir = base.join("data/consoles/db/pg");
    std::fs::create_dir_all(&dir).unwrap();
    for file in ["console.sql", "console_2.sql", "console_10.sql", "zebra.sql", "Alpha.sql", "notes.txt"] {
        std::fs::write(dir.join(file), "").unwrap();
    }
    let names: Vec<String> = db::db_consoles(&host, "pg".into(), false)
        .await
        .unwrap()
        .iter()
        .map(|p| p.0.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["console.sql", "console_2.sql", "console_10.sql", "Alpha.sql", "zebra.sql"]);
}

#[test]
fn jetbrains_consoles_import_once_without_overwriting_existing_content() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    let newer_ide = tmp.path().join("IntelliJIdea2025.1");
    let older_ide = tmp.path().join("IntelliJIdea2024.3");

    let uuid_a = "11111111-2222-3333-4444-555555555555";
    let uuid_b = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    // uuid_a exists in both IDEs: the newer one wins.
    let newer_a = newer_ide.join("consoles/db").join(uuid_a);
    let older_a = older_ide.join("consoles/db").join(uuid_a);
    let older_b = older_ide.join("consoles/db").join(uuid_b);
    for dir in [&newer_a, &older_a, &older_b] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(newer_a.join("console.sql"), "select 'newer';").unwrap();
    std::fs::write(newer_a.join("reports.sql"), "select * from reports;").unwrap();
    std::fs::write(newer_a.join("ignore.txt"), "not sql").unwrap();
    std::fs::write(older_a.join("console.sql"), "select 'older';").unwrap();
    std::fs::write(older_a.join("stale.sql"), "select 'stale';").unwrap();
    std::fs::write(older_b.join("console.sql"), "select 'from older ide';").unwrap();
    std::fs::write(older_b.join("custom.sql"), "select 42;").unwrap();

    // Existing non-empty file in dest stays untouched; existing 0-byte console.sql gets populated.
    let dest_a = data_dir.join("consoles/db").join(format!("jetbrains-{uuid_a}"));
    let dest_b = data_dir.join("consoles/db").join(format!("jetbrains-{uuid_b}"));
    std::fs::create_dir_all(&dest_a).unwrap();
    std::fs::create_dir_all(&dest_b).unwrap();
    std::fs::write(dest_a.join("console.sql"), "select 'user edit';").unwrap();
    std::fs::write(dest_b.join("console.sql"), "").unwrap();

    let ids = vec![
        format!("jetbrains-{}", uuid_a.to_uppercase()),
        format!("jetbrains-{uuid_b}"),
        "plain-source".into(),
        "jetbrains-not-a-uuid".into(),
    ];
    let first = db::import_jetbrains_consoles_from(&data_dir, &[newer_ide.clone(), older_ide.clone()], &ids).unwrap();
    assert_eq!(std::fs::read_to_string(dest_a.join("console.sql")).unwrap(), "select 'user edit';");
    assert_eq!(std::fs::read_to_string(dest_a.join("reports.sql")).unwrap(), "select * from reports;");
    assert!(!dest_a.join("stale.sql").exists(), "older IDE files are not merged when newer IDE has the UUID");
    assert!(!dest_a.join("ignore.txt").exists(), "only .sql files are imported");
    assert_eq!(std::fs::read_to_string(dest_b.join("console.sql")).unwrap(), "select 'from older ide';");
    assert_eq!(std::fs::read_to_string(dest_b.join("custom.sql")).unwrap(), "select 42;");
    assert!(first.created.contains(&dest_a.join("reports.sql")));
    assert!(first.created.contains(&dest_b.join("custom.sql")));
    assert!(first.modified.contains(&dest_b.join("console.sql")));
    // The import marker lives beside `consoles/db`, never inside the Project View consoles root.
    assert!(data_dir.join("consoles/jetbrains-imported.json").is_file());
    assert!(!data_dir.join("consoles/db/jetbrains-imported.json").exists());

    // Deleting an imported file must not recreate it on subsequent imports.
    std::fs::remove_file(dest_a.join("reports.sql")).unwrap();
    let second = db::import_jetbrains_consoles_from(&data_dir, &[newer_ide, older_ide], &ids).unwrap();
    assert!(second.created.is_empty() && second.modified.is_empty());
    assert!(!dest_a.join("reports.sql").exists());
}
