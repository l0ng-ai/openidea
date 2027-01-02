//! How far each completion candidate's declaration is from the caret, for the relevance order (Sort suggestions alphabetically off).
//!
//! A language server's own order follows its relevance model, which for Python is not the
//! "nearest definition first" order: basedpyright puts every ordinary symbol in the same
//! `12.9999.<name>` bucket, so a module global and a parameter of the function being typed
//! compete on nothing but their names. Ranking needs to know where each candidate is declared,
//! and two sources answer that:
//!
//! - the scope analysis of the document, for parameters and locals — the names that matter most
//!   when writing a call, and the ones the project index does not hold (it indexes module-level
//!   declarations only);
//! - the project index, for imports and module-level names the document does not declare.
//!
//! Both are local lookups, so a completion costs no extra language-server round trip. Distance
//! is a plain integer so the client can rank the list it already has.

use crate::Host;
use ide_core::DocId;
use ide_index::SymbolMatch;
use ide_lsp::types::CompletionItem;
use ide_syntax::Snapshot;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

/// Symbols kept per distinct name asked: enough for the usual overloads and redefinitions.
const PER_NAME: usize = 8;
/// Charged per folder between the two files, so a declaration in a sibling folder outranks one
/// ten folders away whatever their line numbers.
const PER_FOLDER: u32 = 1000;

/// Fills in `distance` on the items whose declaration is known.
///
/// Best effort: without a project, an index entry or a parseable document, the items keep their
/// server order and no distance, and the client ranks those after the measured ones.
pub(crate) fn annotate(host: &Host, window: &str, doc: DocId, caret: u32, items: &mut [CompletionItem]) {
    if items.is_empty() || items.iter().all(|i| i.distance.is_some()) {
        return;
    }
    let Ok(project) = host.project(window) else { return };
    let file = match project.documents.identity(doc) {
        Ok((path, _)) => path,
        // A notebook cell has no file of its own: rank from the notebook's.
        Err(_) => match project.lsp.cell_text(doc) {
            Some(cell) => cell.path,
            None => return,
        },
    };
    let mut known: HashMap<String, u32> = HashMap::new();
    // Locals and parameters first: these are what a call is written from, and the index does not
    // hold them. The analysis reports innermost last, so the last write per name would win — take
    // the smallest distance instead.
    if let Ok(view) = project.documents.text_view(doc) {
        let snapshot = Snapshot::doc(doc, view.version, &view.language, view.text.as_str());
        if let Ok(decls) =
            project.structure.scope_declarations(&snapshot, ide_core::Pos::new(caret, 0), &project.closed)
        {
            for d in decls {
                let distance = caret.abs_diff(d.definition.start.line);
                known.entry(d.name).and_modify(|seen| *seen = (*seen).min(distance)).or_insert(distance);
            }
        }
    }
    annotate_from_index(&project.index, &file, caret, &mut known, items);
    apply(&known, items);
}

fn annotate_from_index(
    index: &ide_index::ProjectIndex,
    file: &Path,
    caret: u32,
    known: &mut HashMap<String, u32>,
    items: &[CompletionItem],
) {
    let names: Vec<String> = {
        let mut seen = HashSet::new();
        items
            .iter()
            .map(candidate_name)
            .filter(|n| !n.is_empty() && !known.contains_key(n) && seen.insert(n.clone()))
            .collect()
    };
    if names.is_empty() {
        return;
    }
    let root = index.root();
    for symbol in index.symbols_named_any(&names, root, PER_NAME) {
        let d = distance(file, caret, &symbol);
        known.entry(symbol.name.clone()).and_modify(|seen| *seen = (*seen).min(d)).or_insert(d);
    }
}

fn apply(known: &HashMap<String, u32>, items: &mut [CompletionItem]) {
    for item in items.iter_mut() {
        if item.distance.is_some() {
            continue;
        }
        if let Some(d) = known.get(&candidate_name(item)) {
            item.distance = Some(*d);
        }
    }
}

/// The name a candidate declares: its plain label, without a call's `(` or a type's `:`.
fn candidate_name(item: &CompletionItem) -> String {
    let raw = item.filter_text.as_deref().unwrap_or(&item.label);
    raw.split('(').next().unwrap_or(raw).trim_end_matches(':').to_owned()
}

/// Line distance within the file, plus a charge per folder between the two files.
/// In the document being edited, lines from the caret; elsewhere, folders apart first.
fn distance(file: &Path, caret: u32, symbol: &SymbolMatch) -> u32 {
    let line = symbol.range.start.line;
    if symbol.path.0 == file {
        return caret.abs_diff(line).min(PER_FOLDER - 1);
    }
    let steps = if same_folder(&symbol.path.0, file) { 1 } else { folder_steps(&symbol.path.0, file) + 1 };
    steps.saturating_mul(PER_FOLDER).saturating_add(line.min(PER_FOLDER - 1))
}

fn same_folder(a: &Path, b: &Path) -> bool {
    a.parent().zip(b.parent()).is_some_and(|(x, y)| x == y)
}

/// Folders from `a`'s to `b`'s directory, counted after dropping their common ancestors.
fn folder_steps(a: &Path, b: &Path) -> u32 {
    let one = components(a.parent().unwrap_or(Path::new("/")));
    let two = components(b.parent().unwrap_or(Path::new("/")));
    let common = one.iter().zip(two.iter()).take_while(|(x, y)| x == y).count();
    (one.len() - common + two.len() - common) as u32
}

fn components(path: &Path) -> Vec<PathBuf> {
    path.components().filter(|c| !matches!(c, Component::CurDir)).map(|c| PathBuf::from(c.as_os_str())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::{Pos, Range};
    use std::sync::Arc;

    fn symbol(path: &str, line: u32) -> SymbolMatch {
        SymbolMatch {
            name: "x".into(),
            kind: ide_core::SymbolKind::Variable,
            container: None,
            path: ide_core::IpcPath(PathBuf::from(path)),
            rel_path: String::new(),
            range: Range { start: Pos::new(line, 0), end: Pos::new(line, 1) },
            definition: true,
            flavor: None,
            score: 0,
            indices: Default::default(),
        }
    }

    #[test]
    fn a_declaration_in_the_edited_file_is_as_far_as_its_lines_from_the_caret() {
        let file = Path::new("/p/src/main.ts");
        // The caret on line 5: a name declared on line 4 is nearer than one at the top of the file.
        assert_eq!(distance(file, 5, &symbol("/p/src/main.ts", 4)), 1);
        assert_eq!(distance(file, 5, &symbol("/p/src/main.ts", 0)), 5);
        assert_eq!(distance(file, 5, &symbol("/p/src/main.ts", 9)), 4);
        // Another file stays behind every declaration of this one.
        assert!(distance(file, 5, &symbol("/p/src/util.ts", 0)) > distance(file, 5, &symbol("/p/src/main.ts", 900)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn annotate_reuses_the_cached_syntax_tree() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        // Line 3 (0-based) is `return arg`, inside `f`.
        std::fs::write(root.join("main.py"), "def f(arg):\n    x = 1\n    y = 2\n    return arg\n").unwrap();
        let host = crate::Host::new(crate::HostConfig {
            local_data_dir: base.join("local"),
            ..crate::HostConfig::for_test(&base)
        });
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let doc = crate::ops::doc::doc_open(&host, "main", root.join("main.py")).await.unwrap();
        let item = || CompletionItem {
            insert_text: "arg".into(),
            label: "arg".into(),
            label_detail: None,
            label_description: None,
            detail: None,
            kind: None,
            documentation: None,
            sort_text: None,
            filter_text: None,
            preselect: false,
            deprecated: false,
            is_snippet: false,
            replace_range: None,
            replace_range_tab: None,
            additional_edits: Vec::new(),
            commit_characters: Vec::new(),
            command: None,
            data: None,
            server: crate::ops::lsp::PLUGIN_SERVER,
            distance: None,
        };

        // The first scope query parses the open document once, from scratch, and stores the tree.
        let before_view = project.documents.text_view(doc.id).unwrap();
        let before = project.syntax.stats();
        let mut items = [item()];
        annotate(&host, "main", doc.id, 3, &mut items);
        assert!(items[0].distance.is_some(), "the parameter is ranked from the document's scope");
        let after = project.syntax.stats();
        assert_eq!(after.full_parses - before.full_parses, 1, "{before:?} -> {after:?}");
        assert!(after.hits >= before.hits, "{before:?} -> {after:?}");

        // The next query reuses that tree: no new parse, a cache hit.
        let mut items = [item()];
        annotate(&host, "main", doc.id, 3, &mut items);
        assert!(items[0].distance.is_some());
        let reused = project.syntax.stats();
        assert_eq!(reused.full_parses, after.full_parses, "{after:?} -> {reused:?}");
        assert!(reused.hits > after.hits, "{after:?} -> {reused:?}");
        // Both queries read the same version's text without copying it again.
        let after_view = project.documents.text_view(doc.id).unwrap();
        assert!(Arc::ptr_eq(&before_view.text, &after_view.text), "the query must reuse the cached text");
        host.shutdown().await;
    }
}
