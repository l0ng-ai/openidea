//! Session-scoped read-only staging for external and client-uploaded agent attachments.

use ide_core::{IdeError, IdeResult};
use std::path::{Path, PathBuf};

/// Maximum size of a local external file copied into a task's read-only staging folder.
pub const MAX_STAGE_BYTES: u64 = 50 * 1024 * 1024;

/// Maximum decoded byte size of a client-to-host attachment upload (remote / web / mobile).
pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;

/// Maximum character length kept for a sanitized attachment filename (excluding the hash prefix).
const MAX_NAME_CHARS: usize = 120;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StagedFile {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
    pub mime_type: Option<&'static str>,
}

/// Per-task read-only attachment directory, sibling to `<id>.json` and cleaned up on delete.
pub(crate) fn task_dir(store_dir: &Path, task_id: &str) -> PathBuf {
    store_dir.join(format!("{task_id}.attachments"))
}

/// Shared staging directory for attachments uploaded before a task ID exists (New Task draft).
pub(crate) fn draft_dir(store_dir: &Path) -> PathBuf {
    store_dir.join("_drafts.attachments")
}

/// Whether `task_id` is a safe single path segment with no traversal components.
pub(crate) fn valid_task_id(task_id: &str) -> bool {
    !task_id.is_empty()
        && task_id != "."
        && task_id != ".."
        && !task_id.contains(['/', '\\', '\0'])
        && !task_id.contains("..")
}

/// Reduces an arbitrary filename or path to a safe single-segment basename.
pub(crate) fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or("attachment");
    let mut out = String::with_capacity(base.len().min(MAX_NAME_CHARS));
    for ch in base.chars() {
        if out.chars().count() >= MAX_NAME_CHARS {
            break;
        }
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_matches('.');
    if trimmed.is_empty() { "attachment".into() } else { trimmed.to_owned() }
}

/// Stages `bytes` into `dir` as a content-hashed read-only file, deduplicating identical payloads.
pub(crate) fn stage_bytes(dir: &Path, raw_name: &str, bytes: &[u8]) -> IdeResult<StagedFile> {
    if bytes.len() as u64 > MAX_STAGE_BYTES {
        return Err(IdeError::invalid("attachment exceeds maximum staged file size"));
    }
    ensure_private_dir(dir)?;
    let name = sanitize_filename(raw_name);
    let digest = blake3::hash(bytes).to_hex();
    let short = &digest.as_str()[..12];
    let target = dir.join(format!("{short}-{name}"));
    if !target.exists() {
        let tmp = dir.join(format!(".{short}-{}.tmp", uuid::Uuid::new_v4().simple()));
        std::fs::write(&tmp, bytes)?;
        set_readonly(&tmp, true);
        if let Err(err) = std::fs::rename(&tmp, &target) {
            set_readonly(&tmp, false);
            let _ = std::fs::remove_file(&tmp);
            if !target.exists() {
                return Err(err.into());
            }
        }
    }
    let mime_type = crate::mime_type_for_path(&target);
    Ok(StagedFile { path: target, name, size: bytes.len() as u64, mime_type })
}

/// Copies a file outside the workspace, or one inside an archive (a library's source in its
/// jar, `/m2/lib-sources.jar!/a/B.java`), into `dir` as a read-only snapshot.
pub(crate) fn stage_external_file(dir: &Path, source: &Path, allowed_roots: &[PathBuf]) -> IdeResult<StagedFile> {
    if !ide_vfs::content_path_allowed(source, allowed_roots) {
        return Err(IdeError::invalid("external attachment path is not on an allowed drive or share"));
    }
    let name = source.file_name().and_then(|n| n.to_str()).unwrap_or("attachment");
    if let Some((archive, entry)) = ide_vfs::split_archive_path(source) {
        let (bytes, _) = ide_vfs::read_archive_entry(&archive, &entry)?;
        return stage_bytes(dir, name, &bytes);
    }
    let meta = std::fs::metadata(source)?;
    if !meta.is_file() {
        return Err(IdeError::invalid("attachment path is not a regular file"));
    }
    if meta.len() > MAX_STAGE_BYTES {
        return Err(IdeError::invalid("attachment exceeds maximum staged file size"));
    }
    let bytes = std::fs::read(source)?;
    stage_bytes(dir, name, &bytes)
}

/// Whether `path` sits inside any of `roots` (resolving symlinks when possible).
pub(crate) fn is_within_any(path: &Path, roots: &[PathBuf]) -> bool {
    let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    roots.iter().any(|root| {
        let base = dunce::canonicalize(root).unwrap_or_else(|_| root.clone());
        resolved == base || resolved.starts_with(&base)
    })
}

/// Removes a staging directory even when its staged files are marked read-only.
pub(crate) fn remove_dir(dir: &Path) {
    if !dir.exists() {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            set_readonly(&path, false);
        }
    }
    let _ = std::fs::remove_dir_all(dir);
}

fn ensure_private_dir(dir: &Path) -> IdeResult<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn set_readonly(path: &Path, readonly: bool) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = if readonly { 0o444 } else { 0o600 };
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    {
        if let Ok(mut perms) = std::fs::metadata(path).map(|m| m.permissions()) {
            perms.set_readonly(readonly);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An archive with one stored entry: `a/B.java`, `class B {}`.
    const LIB_JAR: &[u8] = b"PK\x03\x04\x14\x00\x00\x00\x00\x00\x00\x00!P<\xa4`z\x0b\x00\x00\x00\x0b\x00\x00\x00\x08\x00\x00\x00a/B.javaclass B {}\nPK\x01\x02\x14\x03\x14\x00\x00\x00\x00\x00\x00\x00!P<\xa4`z\x0b\x00\x00\x00\x0b\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x80\x01\x00\x00\x00\x00a/B.javaPK\x05\x06\x00\x00\x00\x00\x01\x00\x01\x006\x00\x00\x001\x00\x00\x00\x00\x00";

    #[test]
    fn sanitizes_unsafe_filenames() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("C:\\Users\\a\\my:file?.pdf"), "my_file_.pdf");
        assert_eq!(sanitize_filename("..."), "attachment");
        assert_eq!(sanitize_filename("report final.pdf"), "report final.pdf");
        assert!(!valid_task_id("../escape"));
        assert!(!valid_task_id("a/b"));
        assert!(valid_task_id("task-123"));
    }

    #[test]
    fn stages_deduplicated_readonly_files_and_cleans_them_up() {
        let dir = tempfile::tempdir().unwrap();
        let stage = task_dir(dir.path(), "t1");
        let a = stage_bytes(&stage, "spec.pdf", b"%PDF-1.4\n").unwrap();
        let b = stage_bytes(&stage, "spec.pdf", b"%PDF-1.4\n").unwrap();
        assert_eq!(a.path, b.path);
        assert_eq!(a.size, 9);
        assert_eq!(a.mime_type, Some("application/pdf"));
        assert!(std::fs::metadata(&a.path).unwrap().permissions().readonly());

        remove_dir(&stage);
        assert!(!stage.exists());
    }

    #[test]
    fn stages_external_file_and_detects_root_membership() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("repo");
        let outside = dir.path().join("downloads");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let inside_file = workspace.join("a.rs");
        let outside_file = outside.join("data.csv");
        std::fs::write(&inside_file, "fn main() {}").unwrap();
        std::fs::write(&outside_file, "x,y\n1,2\n").unwrap();

        assert!(is_within_any(&inside_file, std::slice::from_ref(&workspace)));
        assert!(!is_within_any(&outside_file, std::slice::from_ref(&workspace)));

        let stage = task_dir(dir.path(), "t2");
        let staged = stage_external_file(&stage, &outside_file, &[workspace]).unwrap();
        assert_eq!(staged.name, "data.csv");
        assert_eq!(staged.mime_type, Some("text/csv"));
        assert_eq!(std::fs::read(&staged.path).unwrap(), b"x,y\n1,2\n");
        assert!(std::fs::metadata(&staged.path).unwrap().permissions().readonly());
    }

    #[test]
    fn stages_a_library_source_inside_its_jar() {
        let dir = tempfile::tempdir().unwrap();
        let jar = dir.path().join("lib-sources.jar");
        std::fs::write(&jar, LIB_JAR).unwrap();
        let stage = task_dir(dir.path(), "t3");
        let entry = |name| ide_vfs::archive_entry_path(&jar, name);
        let staged = stage_external_file(&stage, &entry("a/B.java"), &[]).unwrap();
        assert_eq!(staged.name, "B.java");
        assert_eq!(std::fs::read(&staged.path).unwrap(), b"class B {}\n");
        assert!(stage_external_file(&stage, &entry("a/Missing.java"), &[]).is_err());
    }
}
