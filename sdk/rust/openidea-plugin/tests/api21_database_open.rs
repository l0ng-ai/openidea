use openidea_plugin::{DatabaseTableRef, Error, host, mock::MockHost};

#[test]
fn open_console_and_table_data_enforce_grants_and_trust() {
    let table =
        DatabaseTableRef { source_id: "primary".into(), catalog: None, schema: "public".into(), table: "users".into() };

    let mock = MockHost::install().with_capabilities(&["project.read"]);
    mock.set_project_root(Some("/project"));
    let p = host::projects().unwrap().remove(0);
    assert!(matches!(p.database_open_console("primary", None, None), Err(Error::Denied(_))));
    assert!(matches!(p.database_open_table_data(&table), Err(Error::Denied(_))));

    let mock = MockHost::install().with_capabilities(&["database.schema", "database.query", "project.read"]);
    mock.set_project_root(Some("/project"));
    let p = host::projects().unwrap().remove(0);
    mock.set_restricted(true);
    assert!(matches!(p.database_open_console("primary", None, None), Err(Error::Denied(_))));
    assert!(matches!(p.database_open_table_data(&table), Err(Error::Denied(_))));

    mock.set_restricted(false);
    p.database_open_console("primary", Some("SELECT 1"), Some("public")).unwrap();
    p.database_open_table_data(&table).unwrap();
    assert_eq!(
        mock.opened_db_consoles(),
        vec![("/project".into(), "primary".into(), Some("SELECT 1".into()), Some("public".into()))]
    );
    assert_eq!(mock.opened_db_tables(), vec![("/project".into(), table)]);
}
