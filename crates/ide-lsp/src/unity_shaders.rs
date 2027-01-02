//! Built-in code intelligence for ShaderLab and HLSL.
//!
//! Neither language has a language server. Completion and hover come from the
//! tables in [`ide_language::shader_languages`]; `#include` navigation resolves
//! Unity's paths without touching a server.

use crate::types::{CompletionItem, CompletionKind, CompletionList, Hover, Markup};
use ide_core::{LanguageId, Location, Pos, Range, ServerId};
use ide_language::shader_languages::{self, UnityKind};
use std::path::{Component, Path, PathBuf};

/// Built-in items use the non-LSP server id, like plugin items.
const BUILTIN_SERVER: ServerId = ServerId(0);

fn item_kind(kind: UnityKind) -> CompletionKind {
    match kind {
        UnityKind::Keyword | UnityKind::Type => CompletionKind::Keyword,
        UnityKind::Function => CompletionKind::Function,
        UnityKind::Variable => CompletionKind::Variable,
        UnityKind::Property => CompletionKind::Property,
    }
}

fn completion_item(doc: &shader_languages::SymbolDoc, range: Range) -> CompletionItem {
    CompletionItem {
        label: doc.name.to_string(),
        label_detail: None,
        label_description: None,
        detail: Some(doc.category.to_string()),
        kind: Some(item_kind(doc.kind)),
        documentation: Some(Markup { kind: "markdown".into(), value: doc.docs.to_string() }),
        sort_text: None,
        filter_text: None,
        preselect: false,
        deprecated: false,
        insert_text: doc.name.to_string(),
        is_snippet: false,
        replace_range: Some(range),
        replace_range_tab: None,
        additional_edits: Vec::new(),
        commit_characters: Vec::new(),
        command: None,
        data: None,
        server: BUILTIN_SERVER,
        distance: None,
    }
}

/// Completion for a ShaderLab or HLSL document; `None` for other languages.
pub(crate) fn completion(language: &LanguageId, text: &str, offset: usize, pos: Pos) -> Option<CompletionList> {
    let docs = shader_languages::completion(language.as_str(), text, offset)?;
    let prefix = shader_languages::word_prefix(text, offset);
    let start = Pos::new(pos.line, pos.col.saturating_sub(prefix.encode_utf16().count() as u32));
    let range = Range::new(start, pos);
    let items = docs.into_iter().map(|doc| completion_item(doc, range)).collect();
    Some(CompletionList { is_incomplete: false, items })
}

/// Hover documentation for a ShaderLab or HLSL document.
pub(crate) fn hover(language: &LanguageId, text: &str, offset: usize) -> Option<Hover> {
    let (markdown, range) = shader_languages::hover(language.as_str(), text, offset)?;
    Some(Hover { contents: Markup { kind: "markdown".into(), value: markdown }, range: Some(range), image: None })
}

/// Go-to-definition on an `#include` path in a ShaderLab or HLSL document.
pub(crate) async fn include_navigation(
    language: &LanguageId,
    root: &Path,
    path: &Path,
    text: &str,
    offset: usize,
) -> Option<Location> {
    if !matches!(language.as_str(), shader_languages::SHADERLAB | shader_languages::HLSL) {
        return None;
    }
    let include = shader_languages::include_at(text, offset)?;
    let target = resolve_include(root, path, include)?;
    if !tokio::fs::metadata(&target).await.ok()?.is_file() {
        return None;
    }
    Some(Location { path: target.into(), range: Range::default(), uri: None })
}

/// Resolves an include relative to the shader, or from the Unity project root
/// for `Assets/...` and `Packages/...` paths. Paths escaping the project are not ours to open.
pub(crate) fn resolve_include(root: &Path, file: &Path, include: &str) -> Option<PathBuf> {
    let include_path = Path::new(include);
    if include_path.is_absolute() {
        return None;
    }
    let project = project_root(root, file);
    let joined = if include.starts_with("Assets/") || include.starts_with("Packages/") {
        project.join(include_path)
    } else {
        file.parent()?.join(include_path)
    };
    let candidate = normalize(&joined)?;
    let base = normalize(&project)?;
    candidate.starts_with(&base).then_some(candidate)
}

/// The Unity project that holds `file`: its nearest ancestor with `Assets` or
/// `Packages`, else the folder before the path's first `Assets` / `Packages`
/// component, else the workspace root.
fn project_root(root: &Path, file: &Path) -> PathBuf {
    for ancestor in file.ancestors() {
        if ancestor.join("Assets").is_dir() || ancestor.join("Packages").is_dir() {
            return ancestor.to_path_buf();
        }
    }
    let mut prefix = PathBuf::new();
    for component in file.components() {
        if let Component::Normal(name) = component
            && (name == "Assets" || name == "Packages")
        {
            return if prefix.as_os_str().is_empty() { root.to_path_buf() } else { prefix };
        }
        prefix.push(component.as_os_str());
    }
    root.to_path_buf()
}

/// Lexical `..`/`.` resolution; fails only when `..` climbs above a relative root.
fn normalize(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_replaces_the_whole_prefix() {
        let text = "/* 𐐀 */ #inc";
        let list = completion(&LanguageId::new("hlsl"), text, text.len(), Pos::new(0, 13)).unwrap();
        let item = list.items.iter().find(|item| item.label == "#include").unwrap();
        let range = item.replace_range.unwrap();
        assert_eq!(range.start, ide_core::Pos::new(0, 9));
        assert_eq!(range.end, ide_core::Pos::new(0, 13));
    }

    #[test]
    fn built_in_completion_items_carry_documentation() {
        let language = LanguageId::new("hlsl");
        let list = completion(&language, "ler", 3, Pos::new(0, 3)).unwrap();
        let item = list.items.iter().find(|item| item.label == "lerp").unwrap();
        assert_eq!(item.kind, Some(CompletionKind::Function));
        assert_eq!(item.detail.as_deref(), Some("HLSL intrinsic"));
        assert!(item.documentation.as_ref().unwrap().value.contains("Linear interpolation"));
        assert_eq!(item.server, BUILTIN_SERVER);

        assert!(completion(&LanguageId::new("uss"), "col", 3, Pos::new(0, 3)).is_none());
    }

    #[test]
    fn built_in_hover_covers_unity_variables() {
        let language = LanguageId::new("shaderlab");
        let text = "float t = _Time.y;";
        let hover = hover(&language, text, 12).unwrap();
        assert_eq!(hover.contents.kind, "markdown");
        assert!(hover.contents.value.contains("Unity built-in shader variable"));
        assert_eq!(hover.range.unwrap().start, ide_core::Pos::new(0, 10));
    }

    #[tokio::test]
    async fn resolves_relative_and_package_includes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let shader = root.join("Assets/Shaders/Lit.shader");
        let common = root.join("Assets/Shaders/Common.hlsl");
        let shared = root.join("Assets/Shared/Shared.hlsl");
        let package = root.join("Packages/com.foo/ShaderLibrary/Core.hlsl");
        for path in [&shader, &common, &shared, &package] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }

        let language = LanguageId::new("shaderlab");
        for (line, expected) in [
            ("#include \"Common.hlsl\"", &common),
            ("#include \"../Shared/Shared.hlsl\"", &shared),
            ("#include <Packages/com.foo/ShaderLibrary/Core.hlsl>", &package),
        ] {
            let text = format!("{line}\n");
            let offset = text.find('"').or_else(|| text.find('<')).unwrap() + 3;
            let found = include_navigation(&language, root, &shader, &text, offset).await.unwrap();
            assert_eq!(PathBuf::from(found.path.to_string_lossy().as_ref()), *expected, "{line}");
        }

        let escaping = "#include \"../../../Outside.hlsl\"\n";
        let offset = escaping.find("Outside").unwrap();
        assert!(include_navigation(&language, root, &shader, escaping, offset).await.is_none());
        assert!(resolve_include(root, &shader, "../../../Outside.hlsl").is_none());

        let not_on_path = "#include \"Common.hlsl\"\n";
        assert!(include_navigation(&language, root, &shader, not_on_path, 0).await.is_none());
    }

    #[tokio::test]
    async fn include_navigation_ignores_other_languages() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let file = root.join("Assets/Core.uss");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "").unwrap();
        let text = "#include \"Common.hlsl\"\n";
        let offset = text.find("Common").unwrap();
        assert!(
            include_navigation(&LanguageId::new("uss"), root, &file, text, offset).await.is_none(),
            "only ShaderLab and HLSL navigate #include"
        );
    }
}
