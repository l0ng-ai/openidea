//! Local History beyond single files: folders, labels, restoring deleted files.
use crate::Host;
use ide_command::command;

use ide_core::IdeResult;
use ide_workspace::DirectoryHistory;
use std::path::PathBuf;

use super::blocking;

/// Show History on a folder: snapshots of the files under it (deleted ones included) and labels.
#[command(trust = always)]
pub async fn history_list_dir(host: &Host, window: &str, path: PathBuf) -> IdeResult<DirectoryHistory> {
    let project = host.project(window)?;
    blocking(move || project.history.list_dir(&path)).await
}

/// Local History › Put Label…: a named point in the history of every file.
#[command(trust = always)]
pub async fn history_put_label(host: &Host, window: &str, label: String) -> IdeResult<()> {
    let project = host.project(window)?;
    host.blocking(move || project.history.put_label(&project.root, &label)).await
}

/// Revert to a snapshot: writes its content to `path` (re-creating a deleted
/// file and its folders); an open editor updates in place.
#[command(trust = always)]
pub async fn history_restore(host: &Host, window: &str, path: PathBuf, id: String) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        let text = project.history.content(&id)?;
        if let Some(doc) = project.documents.by_path(&path) {
            project.documents.replace_all(doc, &text)?;
            return project.documents.save(doc);
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if !path.exists() {
            // An empty file would open with the defaults for new files, not the file's own BOM,
            // line endings and encoding.
            if project.history.restore_deleted(&path, &id)? {
                return Ok(());
            }
            ide_vfs::create_file(&path)?;
        }
        let doc = project.documents.open(&path)?.id;
        let result = project.documents.replace_all(doc, &text).and_then(|_| project.documents.save(doc));
        project.documents.close(doc);
        result
    })
    .await
}

ide_command::domain!(history: history_list_dir, history_put_label, history_restore);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostConfig;
    use ide_core::{ChangeSet, TextChange};
    use std::fs;

    /// Opens `path` in the editor, adds `text` at its end and saves it.
    fn append_and_save(project: &crate::Project, path: &std::path::Path, text: &str) -> ide_core::DocId {
        let info = project.documents.open(path).unwrap();
        let end = info.text.encode_utf16().count() as u32;
        let edit = ChangeSet { changes: vec![TextChange { from: end, to: end, insert: text.into() }] };
        project.documents.edit(info.id, info.version, edit).unwrap();
        project.documents.save(info.id).unwrap();
        info.id
    }

    /// Deletes `path` outside the IDE (a branch switch, `git rm`) unless it is gone already, then
    /// reverts it to its "Deleted" entry in Local History.
    async fn revert_deleted(host: &Host, path: &std::path::Path) -> Vec<u8> {
        let project = host.project("main").unwrap();
        if path.exists() {
            fs::remove_file(path).unwrap();
            project.history.note_removed(&[path.to_path_buf()]).unwrap();
        }
        let entries = project.history.list(path).unwrap();
        let deleted = entries.into_iter().find(|e| e.label == ide_workspace::history::DELETED).unwrap();
        history_restore(host, "main", path.to_path_buf(), deleted.id).await.unwrap();
        fs::read(path).unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn reverting_a_deleted_file_writes_back_its_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        // Excluded from the watcher, whose own snapshots would race the test's.
        let dir = root.join("node_modules");
        fs::create_dir_all(&dir).unwrap();
        let host = Host::new(HostConfig::for_test(&base));
        let project = host.open_project("main", &root).unwrap();
        let mut wrong = Vec::new();
        let mut check = |name: &str, restored: Vec<u8>, expected: &[u8]| {
            if restored != expected {
                wrong.push(format!("{name}: {:?}", String::from_utf8_lossy(&restored)));
            }
        };

        let (gbk, _, _) = encoding_rs::GBK.encode("// 中文注释，用于测试文件编码的检测与保存。\nclass A {}\n");
        for (name, bytes) in [
            ("run.bat", b"@echo off\r\necho one\r\n".to_vec()),
            ("bom.txt", b"\xEF\xBB\xBFline one\nline two\n".to_vec()),
            ("Legacy.java", gbk.into_owned()),
        ] {
            let path = dir.join(name);
            fs::write(&path, &bytes).unwrap();
            project.documents.close(append_and_save(&project, &path, "// edited\n"));
            let saved = fs::read(&path).unwrap();
            check(name, revert_deleted(&host, &path).await, &saved);
        }

        // Saved again with only its line endings changed: the same text in other bytes.
        let path = dir.join("converted.txt");
        fs::write(&path, "one\n").unwrap();
        let doc = append_and_save(&project, &path, "two\n");
        project.documents.set_line_ending(doc, ide_text::LineEnding::CrLf).unwrap();
        project.documents.save(doc).unwrap();
        project.documents.close(doc);
        check("converted.txt", revert_deleted(&host, &path).await, b"one\r\ntwo\r\n");

        // Deleted in the Project view, which keeps the file's bytes for its Undo.
        let path = dir.join("never-opened.bat");
        fs::write(&path, b"echo crlf\r\n").unwrap();
        project.history.capture_deletion_undo(std::slice::from_ref(&path), 10);
        fs::remove_file(&path).unwrap();
        check("never-opened.bat", revert_deleted(&host, &path).await, b"echo crlf\r\n");

        host.close_project("main");
        assert!(wrong.is_empty(), "restored with other bytes: {wrong:#?}");
    }
}
