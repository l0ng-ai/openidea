use openidea_plugin::{
    ConnectedDataSource, DatabaseQueryColumn, DatabaseQueryResult, DatabaseTableSummary, Error, host, mock::MockHost,
};

#[test]
fn schema_discovery_and_query_execution_enforce_separate_grants_and_trust() {
    let mock = MockHost::install().with_capabilities(&["database.schema", "project.read"]);
    mock.set_project_root(Some("/project"));
    mock.set_connected_data_sources(
        "/project",
        vec![ConnectedDataSource {
            source_id: "primary".into(),
            name: "Primary".into(),
            driver: "postgres".into(),
            database: Some("app".into()),
        }],
    );
    mock.set_database_schemas("/project", "primary", vec!["public".into()]);
    mock.set_database_tables(
        "/project",
        "primary",
        "public",
        vec![DatabaseTableSummary { name: "sys_user".into(), kind: "table".into(), comment: Some("Users".into()) }],
    );

    let p = host::projects().unwrap().remove(0);
    assert_eq!(p.connected_data_sources().unwrap().len(), 1);
    assert_eq!(p.database_schemas("primary").unwrap(), vec!["public"]);
    assert_eq!(p.database_tables("primary", "public").unwrap()[0].name, "sys_user");

    // `database.schema` alone must NOT allow `database.query`.
    assert!(matches!(p.database_execute_query("primary", "SELECT 1", None), Err(Error::Denied(_))));

    let mock_q = MockHost::install().with_capabilities(&["database.query", "project.read"]);
    mock_q.set_project_root(Some("/project"));
    mock_q.set_database_query_result(
        "/project",
        "primary",
        "SELECT id FROM sys_user",
        DatabaseQueryResult {
            columns: vec![DatabaseQueryColumn { name: "id".into(), type_name: "BIGINT".into() }],
            rows: vec![vec![Some("1".into())], vec![Some("2".into())]],
            affected: None,
            has_more: false,
            elapsed_ms: 3,
        },
    );
    let pq = host::projects().unwrap().remove(0);
    let res = pq.database_execute_query("primary", "SELECT id FROM sys_user", Some(1)).unwrap();
    assert_eq!(res.rows.len(), 1);
    assert!(res.has_more);

    mock_q.set_restricted(true);
    assert!(matches!(pq.database_execute_query("primary", "SELECT id FROM sys_user", None), Err(Error::Denied(_))));
}
