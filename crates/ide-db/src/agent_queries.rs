//! Queries agents may run on a database whose session the IDE can't verify to be read-only.
//! The project's data source file is portable and agents can write it, so the permission belongs
//! to this machine, to one data source and to the server it names.
use crate::{DataSource, DbDriver, DbManager, QueryResult, conn, local_settings::persist_local};
use ide_core::{CancellationToken, IdeError, IdeResult};
use std::path::PathBuf;

/// SQL Server has no read-only session, and some servers that speak the MySQL protocol (StarRocks)
/// don't report theirs.
fn applies(source: &DataSource) -> bool {
    matches!(source.driver, DbDriver::SqlServer | DbDriver::Mysql) && source.plugin_owner.is_none()
}

impl DbManager {
    fn agent_query_permission(&self, source: &DataSource) -> IdeResult<(PathBuf, String)> {
        let dir = &self.global.as_ref().ok_or_else(|| IdeError::invalid("Local database settings unavailable"))?.0;
        let internal = |e: serde_json::Error| IdeError::internal(e.to_string());
        let key = serde_json::to_vec(&((!source.global).then_some(&self.root), &source.id)).map_err(internal)?;
        let server = (source.driver, &source.host, source.port, &source.user, &source.url);
        let server = serde_json::to_vec(&server).map_err(internal)?;
        Ok((
            dir.join("database-agent-queries").join(blake3::hash(&key).to_hex().as_str()),
            blake3::hash(&server).to_string(),
        ))
    }

    /// Whether the user lets agents query `source` without a verified read-only session. Off until
    /// then, and again when the data source names another server or user.
    pub fn agent_queries_allowed(&self, source: &DataSource) -> bool {
        applies(source)
            && self
                .agent_query_permission(source)
                .is_ok_and(|(file, server)| std::fs::read_to_string(file).is_ok_and(|allowed| allowed == server))
    }

    /// Called only for the switch in the data source dialog.
    pub fn allow_agent_queries(&self, source: &DataSource, allow: bool) -> IdeResult<()> {
        let (file, server) = self.agent_query_permission(source)?;
        if allow {
            if !applies(source) {
                return Err(IdeError::invalid("This database doesn't need the permission"));
            }
            return persist_local(&file, server.as_bytes());
        }
        match std::fs::remove_file(file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    /// Runs one query of an agent in an ordinary session. Its text is checked for statements that
    /// write; only the database account can guarantee more. Not recorded in the query history.
    pub async fn execute_agent_query(
        &self,
        id: &str,
        statement: &str,
        max_rows: usize,
        cancel: &CancellationToken,
    ) -> IdeResult<QueryResult> {
        let source = self.source(id)?;
        if !self.agent_queries_allowed(&source) {
            return Err(conn::read_only_unsupported(source.driver));
        }
        validate_agent_query(statement, source.driver)?;
        self.connection_cancellable(id, cancel).await?.pool.execute_from(statement, 0, max_rows, cancel).await
    }
}

/// Refuses `statement` unless it reads as one query: no `WITH … DELETE`, no `SELECT … INTO`.
pub fn validate_agent_query(statement: &str, driver: DbDriver) -> IdeResult<()> {
    if conn::agent_query(statement, driver) {
        return Ok(());
    }
    Err(IdeError::invalid("the statement is not a single query, or contains a keyword that can write"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_query_that_writes_nothing_passes() {
        let passes = |sql: &str, driver| validate_agent_query(sql, driver).is_ok();
        for sql in [
            "SELECT TOP 10 [update], 'drop table t' FROM dbo.orders -- delete",
            "WITH recent AS (SELECT id FROM orders) SELECT * FROM recent ORDER BY id OFFSET 5 ROWS FETCH NEXT 5 ROWS ONLY",
        ] {
            assert!(passes(sql, DbDriver::SqlServer), "{sql}");
        }
        for sql in [
            "WITH old AS (SELECT * FROM t) DELETE FROM old",
            "WITH old AS (SELECT * FROM t) UPDATE old SET a = 1",
            "SELECT * INTO copy FROM t",
            // T-SQL needs no separator between statements.
            "SELECT 1 DROP TABLE t",
            "SELECT 1\nTRUNCATE TABLE t",
            "SELECT 1 EXEC sp_who",
            "SELECT 1 ALTER TABLE t ADD b int",
            "SELECT 1 GRANT CONTROL TO guest",
            "SELECT 1 SHUTDOWN",
            "SELECT 1; SELECT 2",
        ] {
            assert!(!passes(sql, DbDriver::SqlServer), "{sql}");
        }
        for sql in ["EXPLAIN SELECT 1", "WITH a AS (SELECT 1) SELECT * FROM a", "SELECT `drop`, `use` FROM t"] {
            assert!(passes(sql, DbDriver::Mysql), "{sql}");
        }
        for sql in ["EXPLAIN DELETE FROM t", "SELECT 1 INTO OUTFILE '/tmp/x'", "SELECT 1 /*! INTO OUTFILE 'x' */"] {
            assert!(!passes(sql, DbDriver::Mysql), "{sql}");
        }
    }

    #[test]
    fn the_permission_stays_on_this_machine_and_with_the_server() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = |root: &str| {
            let data = tmp.path().join("data");
            let ssh = std::sync::Arc::new(ide_ssh::SshManager::new(data.join("ssh-passwords.json")));
            DbManager::new(tmp.path().join(root), data.join("db-passwords.json"), data.join("db-history.json"), ssh)
                .with_global_sources(tmp.path().join("app"))
        };
        let (db, other) = (manager("project"), manager("other"));
        let source = DataSource {
            id: "ms".into(),
            driver: DbDriver::SqlServer,
            host: "db.example".into(),
            ..Default::default()
        };
        // Nothing in the data source itself turns it on.
        assert!(!db.agent_queries_allowed(&DataSource { read_only: true, ..source.clone() }));
        db.allow_agent_queries(&source, true).unwrap();
        assert!(db.agent_queries_allowed(&source));
        assert!(db.agent_queries_allowed(&DataSource { name: "Renamed".into(), ..source.clone() }));
        // A query can pick another database of the server.
        assert!(db.agent_queries_allowed(&DataSource { database: "archive".into(), ..source.clone() }));
        assert!(!other.agent_queries_allowed(&source));
        for changed in [
            DataSource { host: "prod.example".into(), ..source.clone() },
            DataSource { user: "sa".into(), ..source.clone() },
            DataSource { id: "copy".into(), ..source.clone() },
        ] {
            assert!(!db.agent_queries_allowed(&changed));
        }
        assert!(db.allow_agent_queries(&DataSource { driver: DbDriver::Postgres, ..source.clone() }, true).is_err());
        db.allow_agent_queries(&source, false).unwrap();
        db.allow_agent_queries(&source, false).unwrap();
        assert!(!db.agent_queries_allowed(&source));
    }
}
