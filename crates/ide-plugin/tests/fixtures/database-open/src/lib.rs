use openidea_plugin::{DatabaseTableRef, Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct DatabaseOpenFixture;

impl Plugin for DatabaseOpenFixture {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let project = inv.project().ok_or("no project")?;
        let source_id = arg.unwrap_or("test-db");
        match id {
            "open-console" => project.database_open_console(source_id, Some("SELECT 1"), Some("main")).map(|()| None),
            "open-table" => project
                .database_open_table_data(&DatabaseTableRef {
                    source_id: source_id.into(),
                    catalog: None,
                    schema: "main".into(),
                    table: "users".into(),
                })
                .map(|()| None),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(DatabaseOpenFixture);
