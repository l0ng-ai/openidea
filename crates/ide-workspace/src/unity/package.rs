//! The OpenIDEA package for Unity (`l0ng-ai/openidea-unity`) in a project's `Packages/manifest.json`.

use ide_core::{IdeError, IdeResult, Range, TextEdit};
use ide_text::Document;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use specta::Type;
use std::collections::HashMap;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

pub const MANIFEST: &str = "Packages/manifest.json";
const NAME: &str = "com.openidea.ide";
const REPOSITORY: &str = "l0ng-ai/openidea-unity";
/// The oldest version the IDE can control the Editor with; an older tag is offered an update.
const VERSION: Version = Version::new(1, 1, 0);
/// The branch each release moves, so a new release needs no change here.
const BRANCH: &str = "stable";
const SIZE_LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityPackage {
    /// Also when the project takes it from a folder, a fork or an untagged revision.
    Installed,
    Missing,
    /// Added from a tag older than the version the IDE needs.
    Outdated,
    /// The manifest is missing or invalid.
    Unreadable,
}

/// Only modify a regular manifest in this project. A link may point outside the project.
pub fn manifest_path(root: &Path) -> IdeResult<PathBuf> {
    let path = root.join(MANIFEST);
    let metadata = std::fs::symlink_metadata(&path).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => IdeError::not_found("The project has no Packages/manifest.json"),
        _ => e.into(),
    })?;
    if !metadata.is_file() || metadata.len() > SIZE_LIMIT || root.join("Packages").is_symlink() {
        return Err(IdeError::invalid("Packages/manifest.json is not a valid package manifest"));
    }
    Ok(path)
}

pub fn status(root: &Path) -> UnityPackage {
    let declared = manifest_path(root).and_then(|path| edit(&read(&path)?));
    match declared {
        Ok(None) => UnityPackage::Installed,
        // Unity uses an embedded package whatever the manifest says about it.
        _ if is_embedded(root) => UnityPackage::Installed,
        Ok(Some((change, _))) => change,
        Err(_) => UnityPackage::Unreadable,
    }
}

/// The edit of the manifest that adds the package or raises its version, and which of the two it
/// is. `None` when the manifest already has it; a fork, a folder and an untagged revision stay.
pub fn edit(manifest: &str) -> IdeResult<Option<(UnityPackage, TextEdit)>> {
    let invalid = || IdeError::invalid("Packages/manifest.json is not a valid package manifest");
    let json = manifest.trim_start_matches('\u{feff}');
    if manifest.len() as u64 > SIZE_LIMIT {
        return Err(invalid());
    }
    let root: &RawValue = serde_json::from_str(json).map_err(|_| invalid())?;
    let members: HashMap<String, &RawValue> = serde_json::from_str(root.get()).map_err(|_| invalid())?;
    let Some(dependencies) = members.get("dependencies") else {
        let entry = |nl: &str| {
            let indent = nl.strip_prefix('\n').unwrap_or_default();
            format!("\"dependencies\": {{{nl}{indent}{}{nl}}}", entry())
        };
        return Ok(Some((UnityPackage::Missing, insert_first(manifest, root.get(), entry))));
    };
    let packages: HashMap<String, &RawValue> = serde_json::from_str(dependencies.get()).map_err(|_| invalid())?;
    let Some(value) = packages.get(NAME) else {
        return Ok(Some((UnityPackage::Missing, insert_first(manifest, dependencies.get(), |_| entry()))));
    };
    let Some(tag) = outdated_tag(value.get()) else { return Ok(None) };
    let start = offset(manifest, value.get()) + tag.start;
    Ok(Some((UnityPackage::Outdated, replace(manifest, start, start + tag.len(), BRANCH.to_owned()))))
}

fn entry() -> String {
    format!("\"{NAME}\": \"https://github.com/{REPOSITORY}.git#{BRANCH}\"")
}

/// The tag in the JSON string `value`, when it is a version of our repository older than [`VERSION`].
fn outdated_tag(value: &str) -> Option<std::ops::Range<usize>> {
    let (url, tag) = value.strip_suffix('"')?.split_once('#')?;
    let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()?;
    let source = url.strip_prefix('"')?;
    let repo = ["https://github.com/", "git+https://github.com/", "ssh://git@github.com/", "git@github.com:"]
        .iter()
        .find_map(|prefix| source.strip_prefix(prefix))?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    (repo.eq_ignore_ascii_case(REPOSITORY) && version < VERSION).then_some(url.len() + 1..url.len() + 1 + tag.len())
}

/// Puts a member first in `object`, a part of `text`, laid out like the members that follow.
fn insert_first(text: &str, object: &str, member: impl Fn(&str) -> String) -> TextEdit {
    let start = offset(text, object);
    let inner = &object[1..];
    let space = &inner[..inner.len() - inner.trim_start().len()];
    if inner[space.len()..].starts_with('}') {
        let line = &text[text[..start].rfind('\n').map_or(0, |at| at + 1)..];
        let indent = &line[..line.len() - line.trim_start_matches([' ', '\t']).len()];
        let nl = format!("\n{indent}");
        let step = if indent.is_empty() { "  " } else { indent };
        let member = member(&format!("{nl}{step}"));
        return replace(text, start, start + object.len(), format!("{{{nl}{step}{member}{nl}}}"));
    }
    // A one-line object stays one; otherwise the next member's indentation is ours.
    let nl = space.rfind('\n').map_or("", |at| &space[at..]);
    replace(text, start + 1, start + 1, format!("{space}{},", member(nl)))
}

/// Where `part`, a slice of `text`, starts in it.
fn offset(text: &str, part: &str) -> usize {
    part.as_ptr() as usize - text.as_ptr() as usize
}

fn replace(text: &str, from: usize, to: usize, new_text: String) -> TextEdit {
    let document = Document::new(text);
    TextEdit { range: Range::new(document.byte_to_pos(from), document.byte_to_pos(to)), new_text }
}

pub fn is_embedded(root: &Path) -> bool {
    #[derive(Deserialize)]
    struct Package {
        name: String,
    }
    let Ok(entries) = std::fs::read_dir(root.join("Packages")) else { return false };
    entries.flatten().any(|entry| {
        read(&entry.path().join("package.json")).is_ok_and(|text| {
            let text = text.trim_start_matches('\u{feff}');
            serde_json::from_str::<Package>(text).is_ok_and(|package| package.name == NAME)
        })
    })
}

fn read(path: &Path) -> io::Result<String> {
    if !path.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut text = String::new();
    std::fs::File::open(path)?.take(SIZE_LIMIT + 1).read_to_string(&mut text)?;
    Ok(text)
}

#[cfg(test)]
mod tests;
