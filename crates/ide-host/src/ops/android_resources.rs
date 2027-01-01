//! Go to definition, find usages, completion, color swatches and string hints between Android
//! resources and the Kotlin, Java and XML using them ([`ide_build::android_resources`]). Every entry point answers
//! `None` / nothing before touching the disk unless the file is Kotlin, Java or XML and the last
//! Gradle sync reported an Android module.

use super::blocking;
use super::lsp::PLUGIN_SERVER;
use crate::{Host, Project};
use ide_build::android_resources::{self as resources, FileItems, FileKind, IndexedFile, ResourceModule, Target};
use ide_core::{CancellationToken, DocId, IdeResult, Location, Pos, Range, RequestId};
use ide_lsp::types::{CompletionItem, CompletionKind, DocumentColor, InlayHint, InlayKind};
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

    fn kind(&self) -> Option<FileKind> {
        self.modules.iter().find_map(|m| m.file_kind(&self.path))
    }

    fn items(&self) -> Option<FileItems> {
        Some(resources::parse(&self.path, self.kind()?, &self.text))
    }

    fn target(&self, pos: Pos) -> Option<Target> {
        resources::target_at(&self.items()?, pos)
    }

    /// The layouts a ViewBinding class or field under the caret comes from.
    fn binding(&self, pos: Pos) -> IdeResult<Option<Vec<Location>>> {
        let Some(FileKind::Code { kotlin }) = self.kind() else { return Ok(None) };
        let Some(binding) = resources::binding_at(&self.text, kotlin, pos) else { return Ok(None) };
        let files = self.scan(false, &CancellationToken::new())?;
        let found = resources::binding_definitions(&self.modules, &files, &self.path, &binding);
        Ok((!found.is_empty()).then(|| locations(found)))
    }

    /// The `android:` attributes (or their values) at the caret of a layout, drawable or manifest.
    fn attributes(&self, pos: Pos, before_line: &str) -> Option<Vec<CompletionItem>> {
        if self.kind()? != FileKind::Xml {
            return None;
        }
        let manifest = self.modules.iter().any(|m| m.manifests.contains(&self.path));
        let module = resources::module_of(&self.modules, &self.path)?;
        let platform = self.modules[module].platform.as_deref()?;
        let sdk = crate::android_env::tools_sdk(&self.project)?;
        let platform = ide_android::platform_dir(&sdk, platform);
        let attrs = self.project.android_resources.lock().attrs(&platform, manifest)?;
        let previous: String = self.text.split_inclusive('\n').take(pos.line as usize).collect();
        let (column, found) = resources::attr_completions(&attrs, manifest, &(previous + before_line))?;
        let replace = Range::new(Pos::new(pos.line, column), pos);
        let items = found.into_iter().map(|a| {
            let mut item = item(a.label.clone(), String::new(), replace);
            item.kind = Some(CompletionKind::Property);
            item.label_description = None;
            item.is_snippet = a.insert.contains("$0");
            item.insert_text = a.insert;
            item.sort_text = Some(format!("{}{}", u8::from(!a.preferred), a.label));
            item
        });
        Some(items.collect())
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
        let Some(target) = caret.target(pos) else { return caret.binding(pos) };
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

/// `@type/name` after an `@` in resource XML, and `android:` attributes and their values in
/// layouts and manifests; empty anywhere else.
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
        let attributes = caret.attributes(pos, &before).unwrap_or_default();
        if !before.contains('@') {
            return Ok(attributes);
        }
        let files = caret.scan(false, &cancel)?;
        let Some((at, found)) = resources::completions(&caret.modules, &files, &caret.path, &before) else {
            return Ok(attributes);
        };
        let replace = Range::new(Pos::new(pos.line, at), pos);
        Ok(found.into_iter().map(|(label, detail)| item(label, detail, replace)).collect())
    })
    .await
    .unwrap_or_default()
}

/// The colors of the color resources a document uses or declares.
pub(crate) async fn colors(host: &Host, window: &str, doc: DocId) -> Vec<DocumentColor> {
    let Ok(project) = host.project(window) else { return Vec::new() };
    blocking(move || {
        let Some(caret) = caret(project, doc)? else { return Ok(Vec::new()) };
        let Some(items) = caret.items().filter(|i| resources::mentions(i, "color")) else { return Ok(Vec::new()) };
        let files = caret.scan(false, &CancellationToken::new())?;
        let found = resources::colors(&caret.modules, &files, &caret.path, &items);
        Ok(found
            .into_iter()
            .map(|(range, [red, green, blue, alpha])| DocumentColor {
                range,
                red,
                green,
                blue,
                alpha,
                server: PLUGIN_SERVER,
                resource: true,
            })
            .collect())
    })
    .await
    .unwrap_or_default()
}

/// The text of the string resources used within `range`, as hints after them.
pub(crate) async fn inlay_hints(host: &Host, window: &str, doc: DocId, range: Range) -> Vec<InlayHint> {
    let Ok(project) = host.project(window) else { return Vec::new() };
    blocking(move || {
        let Some(caret) = caret(project, doc)? else { return Ok(Vec::new()) };
        let Some(items) = caret.items().filter(|i| i.refs.iter().any(|r| r.kind == "string")) else {
            return Ok(Vec::new());
        };
        let files = caret.scan(false, &CancellationToken::new())?;
        let found = resources::string_hints(&caret.modules, &files, &caret.path, &items, range);
        Ok(found
            .into_iter()
            .map(|(position, value)| InlayHint {
                position,
                label: format!("\"{value}\""),
                kind: InlayKind::Other,
                padding_left: true,
                padding_right: false,
                tooltip: None,
                parts: Vec::new(),
                text_edits: Vec::new(),
            })
            .collect())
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
