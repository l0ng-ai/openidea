//! Project-specific resource rules. Validate engine boundaries before either
//! engine expands a transaction, including batches with unrelated plain files.

use crate::{
    FileMove,
    cocos::{assets as cocos, workspace_edit},
    unity::assets as unity,
};
use ide_core::{FileEdit, IdeError, IdeResult, WorkspaceEdit};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq)]
enum Engine {
    Unity,
    Cocos,
}

fn engine(path: &Path) -> Option<Engine> {
    if unity::project_root(path).is_some() {
        Some(Engine::Unity)
    } else {
        cocos::is_cocos_asset(path).then_some(Engine::Cocos)
    }
}

fn transfer(from: &Path, to: &Path) -> IdeResult<Option<Engine>> {
    match (engine(from), engine(to)) {
        (Some(left), Some(right)) if left != right => {
            Err(IdeError::invalid("Cannot transfer asset metadata between Unity and Cocos Creator"))
        }
        (left, right) => Ok(left.or(right)),
    }
}

pub(super) fn has_move_rules(from: &Path, to: &Path) -> bool {
    engine(from).is_some() || engine(to).is_some()
}

pub(super) fn copy(from: &Path, to: &Path) -> Option<IdeResult<()>> {
    Some(match transfer(from, to).transpose()? {
        Ok(Engine::Unity) => unity::copy(from, to),
        Ok(Engine::Cocos) => cocos::copy(from, to),
        Err(error) => Err(error),
    })
}

/// File documents can supply unsaved bytes. A Cocos copy publishes those
/// bytes and its rewritten metadata together, with both destinations reserved.
pub(crate) fn copy_document(
    from: &Path,
    to: &Path,
    write: impl FnOnce(&Path) -> IdeResult<()>,
    is_open: impl FnOnce(&Path) -> bool,
) -> IdeResult<Option<PathBuf>> {
    if transfer(from, to)? != Some(Engine::Cocos) {
        write(to)?;
        return Ok(None);
    }
    let metadata = cocos::meta_path(to);
    if is_open(&metadata) {
        return Err(IdeError::invalid(format!("{} is already open", metadata.display())));
    }
    cocos::copy_with(from, to, write)?;
    Ok(Some(metadata))
}

pub(super) fn delete(path: &Path) -> Option<IdeResult<()>> {
    Some(match engine(path)? {
        Engine::Unity => unity::delete(path),
        Engine::Cocos => cocos::delete(path),
    })
}

pub(super) fn delete_permanently(path: &Path) -> Option<IdeResult<()>> {
    Some(match engine(path)? {
        Engine::Unity => unity::delete_permanently(path),
        Engine::Cocos => cocos::delete_permanently(path),
    })
}

pub(super) fn deletion_paths(path: &Path) -> Option<IdeResult<Vec<PathBuf>>> {
    Some(match engine(path)? {
        Engine::Unity => unity::deletion_paths(path),
        Engine::Cocos => cocos::deletion_paths(path),
    })
}

pub(super) fn rename_entry(from: &Path, to: &Path) -> Option<IdeResult<()>> {
    Some(match transfer(from, to).transpose()? {
        Ok(Engine::Unity) => unity::move_one(from, to),
        Ok(Engine::Cocos) => cocos::move_one(from, to),
        Err(error) => Err(error),
    })
}

#[derive(Default)]
struct Rules {
    unity: bool,
    cocos: bool,
}

impl Rules {
    fn include(&mut self, rule: Option<Engine>) {
        self.unity |= rule == Some(Engine::Unity);
        self.cocos |= rule == Some(Engine::Cocos);
    }

    fn for_edit(edit: &WorkspaceEdit) -> IdeResult<Self> {
        let mut rules = Self::default();
        for file in &edit.files {
            match file {
                FileEdit::Rename { from, to } => rules.include(transfer(from, to)?),
                FileEdit::Delete { path, .. } => rules.include(engine(path)),
                FileEdit::Create { path, .. } => rules.cocos |= cocos::is_cocos_asset(path),
                _ => {}
            }
        }
        Ok(rules)
    }
}

pub(super) fn expand_moves(moves: &[FileMove]) -> IdeResult<Vec<FileMove>> {
    let mut rules = Rules::default();
    for m in moves {
        rules.include(transfer(&m.from, &m.to)?);
    }
    match (rules.unity, rules.cocos) {
        (false, false) => Ok(moves.to_vec()),
        (true, false) => unity::expand_moves(moves),
        (false, true) => cocos::expand_moves(moves),
        (true, true) => cocos::expand_moves(&unity::expand_moves(moves)?),
    }
}

pub(super) fn validate_workspace_edit_paths(edit: &WorkspaceEdit) -> IdeResult<()> {
    let rules = Rules::for_edit(edit)?;
    if rules.unity {
        unity::validate_workspace_edit_paths(edit)?;
    }
    if rules.cocos {
        workspace_edit::validate_workspace_edit_paths(edit)?;
    }
    Ok(())
}

pub(super) fn expand_workspace_edit(edit: &mut WorkspaceEdit) -> IdeResult<()> {
    let rules = Rules::for_edit(edit)?;
    if rules.unity {
        unity::expand_workspace_edit(edit)?;
    }
    if rules.cocos {
        workspace_edit::expand_workspace_edit(edit)?;
    }
    Ok(())
}
