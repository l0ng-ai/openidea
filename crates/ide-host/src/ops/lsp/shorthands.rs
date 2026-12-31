//! Only the renamed side of a JavaScript / TypeScript shorthand changes
//! (`ide_syntax::StructureService::split_shorthands`); the servers replace it as a whole.

use crate::Project;
use ide_core::{CancellationToken, FileEdit, IdeError, IdeResult, Pos, Range, WorkspaceEdit};
use ide_syntax::{ShorthandEdit, Snapshot, StructureError};
use rayon::prelude::*;
use std::path::Path;

/// Rewrites the shorthands of a rename to `new_name`, asked for at `origin`. `false` when some
/// stay as the servers wrote them, because the code does not tell which side was meant.
pub(super) fn split(
    project: &Project,
    origin: (&Path, Pos),
    new_name: &str,
    edit: &mut WorkspaceEdit,
    cancel: &CancellationToken,
) -> IdeResult<bool> {
    edit.files
        .par_iter_mut()
        .map(|file| match file {
            FileEdit::Edit { path, edits, .. } => {
                let at = (dunce::simplified(path) == dunce::simplified(origin.0)).then_some(origin.1);
                split_file(project, path, at, new_name, edits, cancel)
            }
            _ => Ok(true),
        })
        .try_reduce(|| true, |a, b| Ok(a && b))
}

fn split_file(
    project: &Project,
    path: &Path,
    origin: Option<Pos>,
    new_name: &str,
    edits: &mut Vec<ide_core::TextEdit>,
    cancel: &CancellationToken,
) -> IdeResult<bool> {
    // By name only: files of other languages are not read.
    if !project.structure.has_shorthands(&project.languages.detect(path, None)) {
        return Ok(true);
    }
    let doc = project.documents.by_path(path).and_then(|id| Some((id, project.documents.text_snapshot(id).ok()?)));
    let (language, text) = match &doc {
        Some((_, snap)) => (snap.language.clone(), snap.text.clone()),
        None => {
            let Ok(text) = project.text_of(path) else { return Ok(false) };
            (project.languages.detect(path, text.lines().next()), text)
        }
    };
    let snap = match &doc {
        Some((id, open)) => Snapshot::doc(*id, open.version, &language, &text),
        None => Snapshot::text(&language, &text),
    };
    let renamed: Vec<usize> = (0..edits.len()).filter(|&i| edits[i].new_text == new_name).collect();
    let ranges: Vec<Range> = renamed.iter().map(|&i| edits[i].range).collect();
    let split = match project.structure.split_shorthands(&snap, &ranges, origin, cancel) {
        Ok(split) => split,
        Err(StructureError::Cancelled) => return Err(IdeError::cancelled()),
        Err(StructureError::Unsupported) => return Ok(true),
        Err(StructureError::TooLarge) => return Ok(false),
    };
    let old_name = split.name;
    for (&i, change) in renamed.iter().zip(split.edits).rev() {
        match change {
            ShorthandEdit::Whole => {}
            ShorthandEdit::Property => edits[i].new_text = format!("{new_name}: {old_name}"),
            ShorthandEdit::Variable => edits[i].new_text = format!("{old_name}: {new_name}"),
            ShorthandEdit::Keep => drop(edits.remove(i)),
        }
    }
    Ok(split.certain)
}
