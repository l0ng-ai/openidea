//! Keep psql restricted for the entire restore, even for pg_dump files that supply their own key.
use ide_core::{IdeError, IdeResult};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use tokio::io::AsyncReadExt;

pub(super) type Script = tokio::io::Take<tokio::fs::File>;

/// Open once. Pass only the selected byte range to stdin, without rewriting the SQL or COPY data.
pub(super) fn script(path: &Path) -> IdeResult<Script> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.read(true).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(IdeError::invalid("Choose a regular SQL file"));
    }
    let mut head = vec![0; meta.len().min(65536) as usize];
    file.read_exact(&mut head)?;
    let info = super::info_of(&head);
    if info.creates_database || matches!(info.kind, super::DbDumpKind::PostgresArchive | super::DbDumpKind::MysqlSql) {
        return Err(IdeError::invalid("Choose plain SQL for the approved database without CREATE DATABASE"));
    }
    let (start, end) = body(&mut file, &head, meta.len())?;
    file.seek(SeekFrom::Start(start))?;
    Ok(tokio::fs::File::from_std(file).take(end - start))
}

// Match only pg_dump's outer pair. Never accept its key as the key of our psql session.
// Other backslash commands, including a mid-dump reconnect, still face psql's own restriction.
fn body(file: &mut std::fs::File, head: &[u8], len: u64) -> IdeResult<(u64, u64)> {
    let invalid = || IdeError::invalid("Incomplete or mismatched pg_dump restriction markers");
    for newline in ["\n", "\r\n"] {
        let header = "--\n-- PostgreSQL database dump\n--\n\n\\restrict ".replace('\n', newline);
        let Some(rest) = head.strip_prefix(header.as_bytes()) else { continue };
        let key = rest.split(|&b| b == b'\n').next().unwrap_or_default();
        let key = key.strip_suffix(b"\r").unwrap_or(key);
        if key.is_empty() || key.len() > 1024 || !key.iter().all(u8::is_ascii_alphanumeric) {
            return Err(invalid());
        }
        let key = std::str::from_utf8(key).map_err(|_| invalid())?;
        let start = (header.len() + key.len() + newline.len()) as u64;
        let footer =
            format!("\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict {key}\n\n").replace('\n', newline);
        let end = len.checked_sub(footer.len() as u64).filter(|&n| n >= start).ok_or_else(invalid)?;
        file.seek(SeekFrom::Start(end))?;
        let mut tail = vec![0; footer.len()];
        file.read_exact(&mut tail)?;
        if tail != footer.as_bytes() || !rest[key.len()..].starts_with(newline.as_bytes()) {
            return Err(invalid());
        }
        // Keep the newline before the footer so the final COPY terminator remains intact.
        return Ok((start, end + newline.len() as u64));
    }
    Ok((0, len))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_removes_the_outer_pair_and_preserves_copy_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dump.sql");
        let body = "\nCOPY t FROM stdin;\n42\n\\.\nSELECT '\\restrict text';\n";
        let dump = format!(
            "--\n-- PostgreSQL database dump\n--\n\n\\restrict Demo9\n{body}--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict Demo9\n\n"
        );
        for (input, expected) in [
            (dump.clone(), body.to_owned()),
            (dump.replace('\n', "\r\n"), body.replace('\n', "\r\n")),
            (body.to_owned(), body.to_owned()),
            (dump.replace("42", "\\connect other"), body.replace("42", "\\connect other")),
        ] {
            std::fs::write(&path, input).unwrap();
            let mut sql = String::new();
            script(&path).unwrap().read_to_string(&mut sql).await.unwrap();
            assert_eq!(sql, expected);
        }
        for input in [
            dump.replace("\\unrestrict Demo9", "\\unrestrict Wrong"),
            format!("{dump}\\connect other\n"),
            dump.replace("COPY t FROM stdin;", "CREATE DATABASE other;"),
            dump.replace("\\restrict Demo9", "\\restrict Demo9 extra"),
            "PGDMP".into(),
        ] {
            std::fs::write(&path, input).unwrap();
            assert!(script(&path).is_err());
        }
    }
}
