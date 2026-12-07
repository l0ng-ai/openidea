use openidea_plugin::{DatabaseColumn, DatabaseTableRef, DatabaseTableSchema, Error, host, mock::MockHost};

#[test]
fn schema_reads_are_project_scoped_separately_granted_and_never_manage_sources() {
    let mock = MockHost::install().with_capabilities(&["database.schema", "project.read"]);
    mock.set_project_root(Some("/project"));
    let table = DatabaseTableRef {
        source_id: "user-created:inventory".into(),
        catalog: None,
        schema: "public".into(),
        table: "users".into(),
    };
    let schema = DatabaseTableSchema {
        columns: vec![DatabaseColumn {
            name: "id".into(),
            data_type: "BIGINT".into(),
            primary_key: true,
            ..Default::default()
        }],
        ..Default::default()
    };
    mock.set_database_table_schema("/project", &table, schema.clone());
    let project = host::projects().unwrap().remove(0);
    assert_eq!(project.database_table_schema(&table).unwrap(), schema);
    assert!(matches!(project.data_sources(), Err(Error::Denied(_))));
    mock.add_project("/other");
    let other = host::projects().unwrap().into_iter().find(|p| p.root().ok().as_deref() == Some("/other")).unwrap();
    assert!(matches!(other.database_table_schema(&table), Err(Error::NotFound(_))));
    mock.set_restricted(true);
    assert!(matches!(project.database_table_schema(&table), Err(Error::Denied(_))));
    mock.set_restricted(false);
    assert!(project.database_table_schema(&DatabaseTableRef { table: "missing".into(), ..table.clone() }).is_err());
}

#[test]
fn project_read_and_source_ownership_do_not_grant_schema_reads() {
    let mock = MockHost::install().with_capabilities(&["project.read", "database.sources"]);
    mock.set_project_root(Some("/project"));
    let p = host::projects().unwrap().remove(0);
    assert!(matches!(p.database_table_schema(&DatabaseTableRef::default()), Err(Error::Denied(_))));
}
