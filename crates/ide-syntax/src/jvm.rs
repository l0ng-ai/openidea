//! Syntactic presentation of the primary top-level JVM declaration.
use crate::{Snapshot, StructureResult, StructureService};
use ide_core::CancellationToken;
use serde::{Deserialize, Serialize};
use specta::Type;
use tree_sitter::Node;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum JvmTypeKind {
    Class,
    AbstractClass,
    Interface,
    Enum,
    Record,
    Annotation,
    Exception,
    Object,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JvmPresentation {
    pub kind: Option<JvmTypeKind>,
    pub spring_boot: bool,
    pub runnable: bool,
    /// `@Deprecated`, or a Java `@deprecated` Javadoc tag.
    pub deprecated: bool,
}

fn text<'a>(node: Node, source: &'a str) -> &'a str {
    source.get(node.byte_range()).unwrap_or_default()
}

fn children(node: Node) -> Vec<Node> {
    node.children(&mut node.walk()).collect()
}

fn descendant(node: Node<'_>, predicate: &impl Fn(Node<'_>) -> bool) -> bool {
    predicate(node) || node.children(&mut node.walk()).any(|n| descendant(n, predicate))
}

fn keyword(node: Node, source: &str, word: &str) -> bool {
    descendant(node, &|n| {
        n.child_count() == 0 && (n.kind() == word || n.kind().ends_with("_modifier") && text(n, source) == word)
    })
}

fn annotation(node: Node, source: &str, name: &str) -> bool {
    node.named_children(&mut node.walk()).any(|n| {
        if !matches!(n.kind(), "annotation" | "marker_annotation") {
            return false;
        }
        if let Some(id) = n.child_by_field_name("name") {
            return text(id, source).rsplit('.').next() == Some(name);
        }
        // Kotlin: @ -> constructor_invocation -> user_type (or type -> user_type).
        let mut current = n;
        while let Some(first) = current.named_children(&mut current.walk()).next() {
            if matches!(first.kind(), "use_site_target") {
                return false;
            }
            if first.kind() == "user_type" {
                let ids: Vec<_> =
                    first.named_children(&mut first.walk()).filter(|c| c.kind() == "identifier").collect();
                return ids.last().is_some_and(|id| text(*id, source) == name);
            }
            current = first;
        }
        false
    })
}

/// The primary declaration and its single superclass edge, including explicit imports.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct JvmTypeNames {
    pub name: Option<String>,
    super_name: Option<String>,
    wildcard_imports: Vec<String>,
}

impl JvmTypeNames {
    pub fn qualified_base(&self) -> Option<String> {
        let base = self.super_name.as_deref()?;
        if !base.contains('.')
            && let Some((package, _)) = self.name.as_deref()?.rsplit_once('.')
        {
            return Some(format!("{package}.{base}"));
        }
        Some(base.to_owned())
    }

    pub fn imported_base(&self, candidate: &str) -> bool {
        candidate.rsplit_once('.').is_some_and(|(package, name)| {
            self.super_name.as_deref() == Some(name) && self.wildcard_imports.iter().any(|s| s == package)
        })
    }

    /// Only known platform types can establish ancestry without an indexed source file.
    /// An arbitrary class ending in Exception or Error need not extend Throwable.
    pub fn extends_exception(&self) -> bool {
        let Some(base) = self.super_name.as_deref() else { return false };
        known_exception(base)
            || (!base.contains('.') && self.wildcard_imports.iter().any(|p| known_exception(&format!("{p}.{base}"))))
    }
}

fn known_exception(base: &str) -> bool {
    let name = base.strip_prefix("java.lang.").or_else(|| base.strip_prefix("kotlin.")).unwrap_or(base);
    matches!(
        name,
        "Throwable"
            | "Exception"
            | "RuntimeException"
            | "Error"
            | "AssertionError"
            | "IllegalArgumentException"
            | "IllegalStateException"
            | "UnsupportedOperationException"
            | "NullPointerException"
            | "IndexOutOfBoundsException"
            | "ReflectiveOperationException"
            | "java.io.IOException"
            | "java.io.UncheckedIOException"
            | "java.io.FileNotFoundException"
            | "java.io.EOFException"
            | "java.io.InterruptedIOException"
            | "java.util.NoSuchElementException"
            | "java.util.ConcurrentModificationException"
            | "java.util.concurrent.CancellationException"
            | "java.util.concurrent.CompletionException"
            | "java.util.concurrent.ExecutionException"
            | "java.util.concurrent.TimeoutException"
    )
}

fn type_name(node: Node<'_>, source: &str) -> Option<String> {
    if matches!(node.kind(), "user_type" | "scoped_type_identifier" | "type_identifier")
        && node.byte_range().len() > 1024
    {
        return None;
    }
    match node.kind() {
        "identifier" | "type_identifier" => Some(text(node, source).trim_matches('`').to_owned()),
        "scoped_type_identifier" | "user_type" => {
            if children(node).iter().any(|n| n.kind() == "type_arguments") {
                return None;
            }
            let names: Vec<_> = node.named_children(&mut node.walk()).filter_map(|n| type_name(n, source)).collect();
            (!names.is_empty()).then(|| names.join("."))
        }
        "superclass" | "annotated_type" | "constructor_invocation" | "delegation_specifier" => {
            node.named_children(&mut node.walk()).find_map(|n| type_name(n, source))
        }
        "delegation_specifiers" => {
            // Kotlin can list an interface before its superclass constructor.
            let specs = children(node);
            specs
                .iter()
                .flat_map(|n| children(*n))
                .find(|n| n.kind() == "constructor_invocation")
                .and_then(|n| type_name(n, source))
                .or_else(|| specs.iter().find_map(|n| type_name(*n, source)))
        }
        _ => None,
    }
}

fn type_names(top: Node<'_>, node: Node<'_>, parts: &[Node<'_>], source: &str) -> JvmTypeNames {
    let package = top
        .named_children(&mut top.walk())
        .find(|n| matches!(n.kind(), "package_declaration" | "package_header"))
        .and_then(|n| {
            n.named_children(&mut n.walk())
                .find(|c| matches!(c.kind(), "identifier" | "scoped_identifier" | "qualified_identifier"))
        })
        .map(|n| text(n, source))
        .unwrap_or_default();
    let local = |name: &str| if package.is_empty() { name.to_owned() } else { format!("{package}.{name}") };
    let name = node.child_by_field_name("name").map(|n| local(text(n, source).trim_matches('`')));
    if parts.iter().any(|p| p.kind() == "type_parameters") {
        return JvmTypeNames { name, ..Default::default() };
    }
    let mut wildcard_imports = Vec::new();
    let super_name = parts
        .iter()
        .find(|n| matches!(n.kind(), "superclass" | "delegation_specifiers"))
        .and_then(|n| type_name(*n, source))
        .map(|base| {
            if base.contains('.') {
                return base;
            }
            for import in
                top.named_children(&mut top.walk()).filter(|n| matches!(n.kind(), "import" | "import_declaration"))
            {
                let Some(path) = import.named_child(0) else { continue };
                let full = text(path, source);
                if text(import, source).contains('*') {
                    wildcard_imports.push(full.to_owned());
                    continue;
                }
                let short = import
                    .named_child(1)
                    .map(|alias| text(alias, source))
                    .unwrap_or_else(|| full.rsplit('.').next().unwrap_or(full));
                if short == base {
                    wildcard_imports.clear();
                    return full.to_owned();
                }
            }
            base
        });
    JvmTypeNames { name, super_name, wildcard_imports }
}

fn members(node: Node<'_>) -> Vec<Node<'_>> {
    let mut out = Vec::new();
    for child in node.named_children(&mut node.walk()) {
        if matches!(child.kind(), "method_declaration" | "function_declaration") {
            out.push(child);
        }
        if matches!(child.kind(), "companion_object" | "class_body" | "enum_body_declarations") {
            out.extend(members(child));
        }
    }
    out
}

/// The source up to and including the opening brace of the first type's body, skipping
/// comments, string and character literals and parenthesised arguments (annotations, Kotlin
/// constructors). A file cut off somewhere in its body does not parse as a declaration; this
/// header, closed with `}`, still tells what it declares.
pub fn jvm_type_header(source: &str) -> Option<&str> {
    let b = source.as_bytes();
    let find = |from: usize, needle: &str| source.get(from..)?.find(needle).map(|i| from + i);
    let (mut i, mut parens, mut seen_type) = (0, 0usize, false);
    while i < b.len() {
        match b[i] {
            b'/' if b.get(i + 1) == Some(&b'/') => i = find(i, "\n")?,
            b'/' if b.get(i + 1) == Some(&b'*') => i = find(i + 2, "*/")? + 1,
            b'"' if source[i..].starts_with("\"\"\"") => i = find(i + 3, "\"\"\"")? + 2,
            q @ (b'"' | b'\'') => {
                i += 1;
                while i < b.len() && b[i] != q && b[i] != b'\n' {
                    i += if b[i] == b'\\' { 2 } else { 1 };
                }
            }
            b'(' => parens += 1,
            b')' => parens = parens.saturating_sub(1),
            b'{' if parens == 0 && seen_type => return Some(&source[..=i]),
            c if c.is_ascii_alphabetic() || c == b'_' => {
                let start = i;
                while i + 1 < b.len() && (b[i + 1].is_ascii_alphanumeric() || matches!(b[i + 1], b'_' | b'$')) {
                    i += 1;
                }
                let word = &source[start..=i];
                let declares = matches!(word, "class" | "interface" | "enum" | "record" | "object");
                seen_type |= parens == 0 && declares && (start == 0 || b[start - 1] != b'.');
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The Javadoc right before `node` has a `@deprecated` block tag.
fn javadoc_deprecated(node: Node, source: &str) -> bool {
    let Some(doc) = node.prev_named_sibling().filter(|n| n.kind() == "block_comment") else {
        return false;
    };
    let doc = text(doc, source);
    doc.starts_with("/**")
        && doc.lines().any(|line| {
            let line = line.trim_start().trim_start_matches("/**").trim_start_matches('*').trim_start();
            line.strip_prefix("@deprecated").is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric()))
        })
}

/// A Java `void main(String[] args)`, or `void main()`; a class member needs `public static` and the arguments.
fn java_main(n: Node, source: &str, member: bool) -> bool {
    if n.child_by_field_name("name").is_none_or(|id| text(id, source) != "main")
        || n.child_by_field_name("type").is_none_or(|t| text(t, source) != "void")
    {
        return false;
    }
    let modifiers = children(n).into_iter().find(|m| m.kind() == "modifiers");
    if member && !modifiers.is_some_and(|m| keyword(m, source, "static") && keyword(m, source, "public")) {
        return false;
    }
    n.child_by_field_name("parameters").is_some_and(|p| {
        let args: Vec<_> = p.named_children(&mut p.walk()).collect();
        (!member && args.is_empty())
            || args.len() == 1
                && descendant(args[0], &|t| {
                    t.kind() == "type_identifier" && matches!(text(t, source), "String" | "java.lang.String")
                })
                && (keyword(args[0], source, "[") || keyword(args[0], source, "..."))
    })
}

fn is_type(node: Node) -> bool {
    matches!(
        node.kind(),
        "class_declaration"
            | "interface_declaration"
            | "enum_declaration"
            | "record_declaration"
            | "annotation_type_declaration"
            | "object_declaration"
    )
}

/// The primary top-level type of `top`: the filename-matching declaration wins,
/// otherwise the first type does.
fn classify(grammar: &str, top: Node<'_>, source: &str, stem: &str) -> Option<(JvmPresentation, JvmTypeNames)> {
    let types: Vec<_> = top.named_children(&mut top.walk()).filter(|n| is_type(*n)).collect();
    let node = *types
        .iter()
        .find(|n| n.child_by_field_name("name").is_some_and(|id| text(id, source) == stem))
        .or(types.first())?;
    let parts = children(node);
    let modifiers = parts.iter().find(|n| n.kind() == "modifiers").copied();
    let has = |word| modifiers.is_some_and(|m| keyword(m, source, word));
    let names = type_names(top, node, &parts, source);
    let kind = match node.kind() {
        "annotation_type_declaration" => JvmTypeKind::Annotation,
        "interface_declaration" => JvmTypeKind::Interface,
        "enum_declaration" => JvmTypeKind::Enum,
        "record_declaration" => JvmTypeKind::Record,
        "object_declaration" => JvmTypeKind::Object,
        _ if has("annotation") => JvmTypeKind::Annotation,
        _ if has("enum") => JvmTypeKind::Enum,
        _ if parts.iter().any(|n| n.kind() == "interface") => JvmTypeKind::Interface,
        _ if has("abstract") => JvmTypeKind::AbstractClass,
        _ => JvmTypeKind::Class,
    };
    let spring_boot = modifiers.is_some_and(|m| annotation(m, source, "SpringBootApplication"));
    let body = parts.iter().find(|n| n.kind() == "class_body");
    let runnable = body.is_some_and(|b| {
        members(*b).into_iter().any(|n| {
            if !matches!(n.kind(), "method_declaration" | "function_declaration")
                || n.child_by_field_name("name").is_none_or(|id| text(id, source) != "main")
            {
                return false;
            }
            if grammar == "kotlin" {
                return children(n).iter().any(|m| m.kind() == "modifiers" && annotation(*m, source, "JvmStatic"));
            }
            java_main(n, source, true)
        })
    });
    let deprecated = modifiers.is_some_and(|m| annotation(m, source, "Deprecated"))
        || grammar == "java" && javadoc_deprecated(node, source);
    Some((JvmPresentation { kind: Some(kind), spring_boot, runnable, deprecated }, names))
}

impl StructureService {
    /// Only top-level declarations participate; the filename-matching declaration
    /// wins, otherwise the first type does. Strings/comments never supply evidence.
    pub fn jvm_presentation(
        &self,
        snap: &Snapshot,
        stem: &str,
        cancel: &CancellationToken,
    ) -> StructureResult<JvmPresentation> {
        let (mut presentation, names) = self.jvm_declaration(snap, stem, cancel)?;
        if matches!(presentation.kind, Some(JvmTypeKind::Class | JvmTypeKind::AbstractClass))
            && names.extends_exception()
            && !(presentation.kind == Some(JvmTypeKind::AbstractClass) && snap.language.as_str() == "kotlin")
        {
            presentation.kind = Some(JvmTypeKind::Exception);
        }
        Ok(presentation)
    }

    /// Read the display kind and its inheritance edge in one syntax pass.
    pub fn jvm_declaration(
        &self,
        snap: &Snapshot,
        stem: &str,
        cancel: &CancellationToken,
    ) -> StructureResult<(JvmPresentation, JvmTypeNames)> {
        self.run(snap, cancel, |cx| {
            if !matches!(cx.grammar, "java" | "kotlin") {
                return Ok(Default::default());
            }
            let top = cx.tree.root_node();
            // A compact source file (Java 25, JEP 512): top-level methods belong to the file's implicit class.
            let methods: Vec<_> = top
                .named_children(&mut top.walk())
                .filter(|n| cx.grammar == "java" && n.kind() == "method_declaration")
                .collect();
            if !methods.is_empty() {
                let runnable = methods.iter().any(|n| java_main(*n, snap.text, false));
                return Ok((
                    JvmPresentation { kind: Some(JvmTypeKind::Class), runnable, ..Default::default() },
                    JvmTypeNames::default(),
                ));
            }
            if let Some(found) = classify(cx.grammar, top, snap.text, stem) {
                return Ok(found);
            }
            // Parse errors can swallow the whole declaration into a top-level `ERROR`
            // node (Kotlin 2.2 `$$"…"`, a string that is still being typed). The source
            // up to the type's opening brace still tells what the file declares, and
            // the closed header parses as a declaration of the same kind.
            if top.has_error()
                && let Some(header) = jvm_type_header(snap.text)
            {
                let closed = format!("{header}}}");
                let mut parser = tree_sitter::Parser::new();
                if parser.set_language(cx.language).is_ok()
                    && let Some(tree) = parser.parse(&closed, None)
                {
                    let header_top = tree.root_node();
                    if let Some(found) = classify(cx.grammar, header_top, &closed, stem) {
                        return Ok(found);
                    }
                }
            }
            Ok(Default::default())
        })
    }
}
