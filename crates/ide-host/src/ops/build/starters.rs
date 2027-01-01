use super::{CancellationToken, FileEdit, IdeError, IdeResult, Path, PathBuf, Project, WorkspaceEdit};
use ide_build::pom_edit::StarterPom;
use ide_scaffold::DependencyGroup;
use std::collections::BTreeSet;

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringStarters {
    boot_version: String,
    groups: Vec<DependencyGroup>,
    selected: Vec<String>,
    stamp: String,
}

/// Only the latest picker in this project may apply its catalog to its original file.
pub(crate) struct StarterSession {
    stamp: String,
    path: PathBuf,
    available: BTreeSet<String>,
    source: blake3::Hash,
    change: WorkspaceEdit,
}

fn pom_path(project: &Project, path: &Path) -> IdeResult<PathBuf> {
    project.require_trust()?;
    let real = ide_core::canonicalize(path)?;
    if !path.is_absolute()
        || path.file_name() != Some("pom.xml".as_ref())
        || real.file_name() != path.file_name()
        || !real.starts_with(project.root_of(&real))
        || !real.is_file()
    {
        return Err(IdeError::invalid("Expected a pom.xml in the open project"));
    }
    Ok(real)
}

pub(super) fn load(
    project: &Project,
    path: &Path,
    cancel: &CancellationToken,
    fetch: impl FnOnce(&str, &CancellationToken) -> IdeResult<Vec<DependencyGroup>>,
) -> IdeResult<SpringStarters> {
    let path = pom_path(project, path)?;
    let file = FileEdit::Edit { path: path.clone().into(), edits: vec![], version: None };
    let mut change = WorkspaceEdit { files: vec![file], ..Default::default() };
    project.documents.prepare_workspace_edit(&mut change)?;
    let text = project.text_of(&path)?;
    let pom = StarterPom::parse(&text)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut groups = fetch(&pom.version, cancel)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    project.require_trust()?;
    for group in &mut groups {
        group.items.retain(|item| pom.editable(&item.id));
    }
    groups.retain(|group| !group.items.is_empty());
    if groups.is_empty() {
        return Err(IdeError::invalid("No compatible Spring Boot starters were returned"));
    }
    let available = groups.iter().flat_map(|g| g.items.iter().map(|d| d.id.clone())).collect();
    let selected = pom.selected(&available);
    let stamp = uuid::Uuid::new_v4().to_string();
    *project.starter_session.lock() =
        Some(StarterSession { stamp: stamp.clone(), path, available, source: blake3::hash(text.as_bytes()), change });
    Ok(SpringStarters { boot_version: pom.version, groups, selected, stamp })
}

pub(super) fn apply(project: &Project, path: &Path, stamp: &str, selected: &[String]) -> IdeResult<()> {
    let path = pom_path(project, path)?;
    let stale = || IdeError::invalid("The POM changed. Reopen Edit Starters.");
    let mut session = project.starter_session.lock();
    if !session.as_ref().is_some_and(|s| s.stamp == stamp && s.path == path) {
        return Err(stale());
    }
    let mut pending = session.take().ok_or_else(stale)?;
    drop(session);
    let text = project.text_of(&path)?;
    if blake3::hash(text.as_bytes()) != pending.source {
        return Err(stale());
    }
    let edits = StarterPom::parse(&text)?.edits(&pending.available, selected)?;
    if edits.is_empty() {
        return Ok(());
    }
    pending.change.files[0] = FileEdit::Edit { path: path.into(), edits, version: None };
    project.require_trust()?;
    project.documents.apply_workspace_edit(&pending.change)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};
    use std::sync::Arc;
    const WEB: &str = "spring-boot-starter-webmvc";
    const JDBC: &str = "spring-boot-starter-jdbc";

    fn catalog(version: &str, _: &CancellationToken) -> IdeResult<Vec<DependencyGroup>> {
        assert_eq!(version, "4.0.1");
        Ok(vec![DependencyGroup {
            name: "Starters".into(),
            items: [WEB, JDBC]
                .into_iter()
                .map(|id| ide_scaffold::Dependency { id: id.into(), name: id.into(), description: String::new() })
                .collect(),
        }])
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn starters_recheck_trust_and_snapshot_then_apply_one_undoable_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("demo");
        std::fs::create_dir(&root).unwrap();
        let path = root.join("pom.xml");
        let parent = "<parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>4.0.1</version></parent>";
        let web = format!(
            "\t\t<dependency><groupId>org.springframework.boot</groupId><artifactId>{WEB}</artifactId></dependency>\r\n"
        );
        let before = format!(
            "<project xmlns=\"http://maven.apache.org/POM/4.0.0\">\r\n\t{parent}\r\n\t<dependencies>\r\n\t\t<!-- keep -->\r\n\t\t<dependency><groupId>x</groupId><artifactId>other</artifactId></dependency>\r\n{web}\t</dependencies>\r\n</project>\r\n"
        );
        std::fs::write(&path, &before).unwrap();
        let ids = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let sink: ide_core::SharedSink = {
            let ids = ids.clone();
            Arc::new(move |evt| {
                if let ide_core::IdeEvent::WorkspaceEditApplied { id, .. } = evt {
                    ids.lock().push(id);
                }
            })
        };
        let host = Host::new(HostConfig { sink_for: Box::new(move |_| sink.clone()), ..HostConfig::for_test(&base) });
        let project = host.open_project("main", &root).unwrap();
        let cancel = CancellationToken::new();
        let open = || load(&project, &path, &cancel, catalog).unwrap();
        host.set_project_trust(&root, false, false).await.unwrap();
        assert!(load(&project, &path, &cancel, |_, _| panic!("unexpected fetch")).is_err());
        host.set_project_trust(&root, true, false).await.unwrap();
        let outside = base.join("pom.xml");
        std::fs::write(&outside, &before).unwrap();
        assert!(load(&project, &outside, &cancel, |_, _| panic!("unexpected fetch")).is_err());
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(load(&project, &path, &cancelled, |_, _| panic!("unexpected fetch")).is_err());
        let first = open();
        let picker = open();
        assert_eq!(picker.selected, [WEB]);
        assert!(apply(&project, &path, &first.stamp, &[]).is_err());
        std::fs::write(&path, format!("{before}<!-- external -->")).unwrap();
        assert!(apply(&project, &path, &picker.stamp, &[]).is_err());
        assert!(std::fs::read_to_string(&path).unwrap().ends_with("<!-- external -->"));
        std::fs::write(&path, &before).unwrap();
        assert!(apply(&project, &path, &open().stamp, &["unknown".into()]).is_err());
        let picker = open();
        host.set_project_trust(&root, false, false).await.unwrap();
        assert!(apply(&project, &path, &picker.stamp, &[]).is_err());
        host.set_project_trust(&root, true, false).await.unwrap();
        assert!(ids.lock().is_empty());
        apply(&project, &path, &open().stamp, &[JDBC.into()]).unwrap();
        let jdbc = format!(
            "\t\t<dependency>\r\n\t\t\t<groupId>org.springframework.boot</groupId>\r\n\t\t\t<artifactId>{JDBC}</artifactId>\r\n\t\t</dependency>\r\n"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before.replace(&web, &jdbc));
        assert_eq!(ids.lock().len(), 1);
        let id = ids.lock().pop().unwrap();
        project.documents.undo_workspace_edit(id).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);

        for customization in
            ["<scope>test</scope>", "<version>4.0.0</version>", "<exclusions/>", "<classifier>tests</classifier>"]
        {
            let custom = before.replace(&web, &web.replace("</dependency>", &format!("{customization}</dependency>")));
            std::fs::write(&path, &custom).unwrap();
            let picker = open();
            assert!(picker.selected.is_empty());
            assert_eq!(picker.groups[0].items.len(), 1);
            assert_eq!(picker.groups[0].items[0].id, JDBC);
            assert!(apply(&project, &path, &picker.stamp, &[WEB.into()]).is_err());
            apply(&project, &path, &open().stamp, &[JDBC.into()]).unwrap();
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                custom.replace("\t</dependencies>", &format!("{jdbc}\t</dependencies>"))
            );
            let id = ids.lock().pop().unwrap();
            project.documents.undo_workspace_edit(id).unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), custom);
        }
        std::fs::write(&path, &before).unwrap();
        let docs = &project.documents;
        let doc = docs.open(&path).unwrap().id;
        let draft = before.replace("\r\n", "\n").replace("keep", "unsaved");
        docs.replace_all(doc, &draft).unwrap();
        apply(&project, &path, &open().stamp, &[]).unwrap();
        assert_eq!(docs.text_of(&path).unwrap(), draft.replace(&web.replace("\r\n", "\n"), ""));
        assert!(docs.is_dirty(doc).unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        let id = ids.lock().pop().unwrap();
        docs.undo_workspace_edit(id).unwrap();
        assert_eq!(docs.text_of(&path).unwrap(), draft);
        host.close_project("main");
    }
}
