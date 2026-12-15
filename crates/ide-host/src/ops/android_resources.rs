//! Go to definition, find usages and `@type/name` completion between Android resources and the
//! Kotlin, Java and XML using them ([`ide_build::android_resources`]). Every entry point answers
//! `None` / nothing before touching the disk unless the file is Kotlin, Java or XML and the last
//! Gradle sync reported an Android module.

use super::blocking;
use super::lsp::PLUGIN_SERVER;
use crate::{Host, Project};
use ide_build::android_resources::{self as resources, IndexedFile, ResourceModule, Target};
use ide_core::{CancellationToken, DocId, IdeResult, Location, Pos, Range, RequestId};
use ide_lsp::types::{CompletionItem, CompletionKind};
use std::path::PathBuf;
use std::sync::Arc;

struct Caret {
    project: Arc<Project>,
    path: PathBuf,
    text: String,
    modules: Vec<ResourceModule>,
}

/// The document, when it is a resource file or a source of an Android module. The text is copied
/// only once the project turns out to have Android modules.
fn caret(project: Arc<Project>, doc: DocId) -> IdeResult<Option<Caret>> {
    if !matches!(project.documents.language(doc)?.0.as_str(), "kotlin" | "java" | "xml") {
        return Ok(None);
    }
    let settings = project.settings.effective();
    let modules = resources::modules(&ide_build::reported_gradle_projects(
        &project.root,
        &project.build_cache_dir(),
        &settings.languages.java.gradle,
    ));
    if modules.is_empty() {
        return Ok(None);
    }
    let path = project.documents.identity(doc)?.0;
    if !modules.iter().any(|m| m.file_kind(&path).is_some()) {
        return Ok(None);
    }
    let snap = project.documents.text_snapshot(doc)?;
    Ok((!snap.large).then(|| Caret { project, path, text: snap.text, modules }))
}

impl Caret {
    fn scan(&self, code: bool, cancel: &CancellationToken) -> IdeResult<Vec<IndexedFile>> {
        let documents = &self.project.documents;
        self.project.android_resources.lock().scan(&self.modules, code, &|path| documents.text_of(path), cancel)
    }

    fn target(&self, pos: Pos) -> Option<Target> {
        let kind = self.modules.iter().find_map(|m| m.file_kind(&self.path))?;
        resources::target_at(&resources::parse(&self.path, kind, &self.text), pos)
    }
}

fn locations(found: Vec<(PathBuf, Range)>) -> Vec<Location> {
    found.into_iter().map(|(path, range)| Location::file(path, range)).collect()
}

/// Where the resource under the caret is declared; a declaration answers itself, which the
/// editor turns into Show Usages. `None`: not a resource, the language server answers.
pub(crate) async fn definition(host: &Host, window: &str, doc: DocId, pos: Pos) -> Option<Vec<Location>> {
    let project = host.project(window).ok()?;
    blocking(move || {
        let Some(caret) = caret(project, doc)? else { return Ok(None) };
        let Some(target) = caret.target(pos) else { return Ok(None) };
        if let Some(declaration) = &target.declaration {
            return Ok(Some(vec![Location::file(caret.path.clone(), declaration.range)]));
        }
        let files = caret.scan(false, &CancellationToken::new())?;
        let found = resources::definitions(&caret.modules, &files, &caret.path, &target);
        Ok((!found.is_empty()).then(|| locations(found)))
    })
    .await
    .ok()
    .flatten()
}

/// Uses of the resource under the caret across code and XML; `None` when it is not one, so the
/// language server's own answer (and error) stands.
pub(crate) async fn references(
    host: &Host,
    window: &str,
    request: RequestId,
    doc: DocId,
    pos: Pos,
    include_declaration: bool,
) -> IdeResult<Option<Vec<Location>>> {
    let Ok(project) = host.project(window) else { return Ok(None) };
    let resource = blocking(move || Ok(caret(project, doc)?.and_then(|c| c.target(pos).map(|t| (c, t)))));
    let Ok(Some((caret, target))) = resource.await else { return Ok(None) };
    let cancel = host.begin_request(request);
    let result = blocking(move || {
        let files = caret.scan(true, &cancel)?;
        let found = resources::references(&caret.modules, &files, &caret.path, &target, include_declaration);
        Ok(Some(locations(found)))
    })
    .await;
    host.end_request(request);
    result
}

/// `@type/name` after an `@` in resource XML; empty anywhere else.
pub(crate) async fn completions(
    host: &Host,
    window: &str,
    doc: DocId,
    pos: Pos,
    cancel: CancellationToken,
) -> Vec<CompletionItem> {
    let Ok(project) = host.project(window) else { return Vec::new() };
    blocking(move || {
        if project.documents.language(doc)?.0 != "xml" {
            return Ok(Vec::new());
        }
        let Some(caret) = caret(project, doc)? else { return Ok(Vec::new()) };
        let line = caret.text.split('\n').nth(pos.line as usize).unwrap_or_default();
        let mut units = 0;
        let before: String = line
            .chars()
            .take_while(|c| {
                units += c.len_utf16() as u32;
                units <= pos.col
            })
            .collect();
        if !before.contains('@') {
            return Ok(Vec::new());
        }
        let files = caret.scan(false, &cancel)?;
        let Some((at, found)) = resources::completions(&caret.modules, &files, &caret.path, &before) else {
            return Ok(Vec::new());
        };
        let replace = Range::new(Pos::new(pos.line, at), pos);
        Ok(found.into_iter().map(|(label, detail)| item(label, detail, replace)).collect())
    })
    .await
    .unwrap_or_default()
}

fn item(label: String, detail: String, replace: Range) -> CompletionItem {
    CompletionItem {
        insert_text: label.clone(),
        label,
        label_detail: None,
        label_description: Some(detail),
        detail: None,
        kind: Some(CompletionKind::Reference),
        documentation: None,
        sort_text: None,
        filter_text: None,
        preselect: false,
        deprecated: false,
        is_snippet: false,
        replace_range: Some(replace),
        replace_range_tab: None,
        additional_edits: Vec::new(),
        commit_characters: Vec::new(),
        command: None,
        data: None,
        // No server to resolve it with: the plugin branch returns an item without data as it is.
        server: PLUGIN_SERVER,
        distance: None,
    }
}
