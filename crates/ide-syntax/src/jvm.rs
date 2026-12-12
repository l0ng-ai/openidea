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

fn exception_base(node: Node, source: &str) -> bool {
    if matches!(node.kind(), "type_arguments" | "value_arguments" | "explicit_delegation") {
        return false;
    }
    if matches!(node.kind(), "type_identifier" | "user_type" | "scoped_type_identifier") {
        let name = if node.kind() == "user_type" || node.kind() == "scoped_type_identifier" {
            node.named_children(&mut node.walk())
                .filter(|n| matches!(n.kind(), "identifier" | "type_identifier"))
                .last()
                .map(|n| text(n, source))
                .unwrap_or_default()
        } else {
            text(node, source)
        };
        return name.ends_with("Exception") || name.ends_with("Error") || name == "Throwable";
    }
    node.named_children(&mut node.walk()).any(|n| exception_base(n, source))
}

/// The simple name of the first type named in `node`, ignoring generic arguments and call
/// arguments. `superclass` is `Box<RuntimeException>` → `Box`, not `RuntimeException`; a scoped
/// `java.lang.RuntimeException` → `RuntimeException`.
fn first_type_name(node: Node<'_>, source: &str) -> Option<String> {
    match node.kind() {
        "type_arguments" | "value_arguments" | "explicit_delegation" | "type_parameter" => return None,
        "identifier" | "type_identifier" => {
            let name = text(node, source);
            return (!name.is_empty()).then(|| name.to_string());
        }
        "scoped_type_identifier" => {
            return node
                .named_children(&mut node.walk())
                .filter(|n| matches!(n.kind(), "identifier" | "type_identifier"))
                .last()
                .map(|n| text(n, source).to_string());
        }
        _ => {}
    }
    node.named_children(&mut node.walk()).find_map(|n| first_type_name(n, source))
}

/// The simple name of the file's primary type and its direct superclass, for resolving
/// exception inheritance across files (a subclass of an exception is itself an exception).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct JvmTypeNames {
    pub name: Option<String>,
    pub super_name: Option<String>,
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

impl StructureService {
    /// Names of the file's primary declaration and its direct superclass. Uses the same
    /// declaration selection as `jvm_presentation` (filename match first, else first type).
    pub fn jvm_type_names(
        &self,
        snap: &Snapshot,
        stem: &str,
        cancel: &CancellationToken,
    ) -> StructureResult<JvmTypeNames> {
        self.run(snap, cancel, |cx| {
            if !matches!(cx.grammar, "java" | "kotlin") {
                return Ok(JvmTypeNames::default());
            }
            let top = cx.tree.root_node();
            let types: Vec<_> = top.named_children(&mut top.walk()).filter(|n| is_type(*n)).collect();
            let Some(node) = types
                .iter()
                .find(|n| n.child_by_field_name("name").is_some_and(|id| text(id, snap.text) == stem))
                .or(types.first())
                .copied()
            else {
                return Ok(JvmTypeNames::default());
            };
            let name = node.child_by_field_name("name").map(|n| text(n, snap.text).to_string());
            let parts = children(node);
            let supertype = parts.iter().find(|n| matches!(n.kind(), "superclass" | "delegation_specifiers"));
            let super_name = supertype.and_then(|s| first_type_name(*s, snap.text));
            Ok(JvmTypeNames { name, super_name })
        })
    }

    /// Only top-level declarations participate; the filename-matching declaration
    /// wins, otherwise the first type does. Strings/comments never supply evidence.
    pub fn jvm_presentation(
        &self,
        snap: &Snapshot,
        stem: &str,
        cancel: &CancellationToken,
    ) -> StructureResult<JvmPresentation> {
        self.run(snap, cancel, |cx| {
            if !matches!(cx.grammar, "java" | "kotlin") {
                return Ok(JvmPresentation::default());
            }
            let top = cx.tree.root_node();
            // A compact source file (Java 25, JEP 512): top-level methods belong to the file's implicit class.
            let methods: Vec<_> = top
                .named_children(&mut top.walk())
                .filter(|n| cx.grammar == "java" && n.kind() == "method_declaration")
                .collect();
            if !methods.is_empty() {
                let runnable = methods.iter().any(|n| java_main(*n, snap.text, false));
                return Ok(JvmPresentation { kind: Some(JvmTypeKind::Class), runnable, ..Default::default() });
            }
            let types: Vec<_> = top.named_children(&mut top.walk()).filter(|n| is_type(*n)).collect();
            let Some(node) = types
                .iter()
                .find(|n| n.child_by_field_name("name").is_some_and(|id| text(id, snap.text) == stem))
                .or(types.first())
                .copied()
            else {
                return Ok(JvmPresentation::default());
            };
            let parts = children(node);
            let modifiers = parts.iter().find(|n| n.kind() == "modifiers").copied();
            let has = |word| modifiers.is_some_and(|m| keyword(m, snap.text, word));
            let supertype = parts.iter().find(|n| matches!(n.kind(), "superclass" | "delegation_specifiers"));
            let exception = supertype.is_some_and(|s| exception_base(*s, snap.text));
            let kind = match node.kind() {
                "annotation_type_declaration" => JvmTypeKind::Annotation,
                "interface_declaration" => JvmTypeKind::Interface,
                "enum_declaration" => JvmTypeKind::Enum,
                "record_declaration" => JvmTypeKind::Record,
                "object_declaration" => JvmTypeKind::Object,
                _ if has("annotation") => JvmTypeKind::Annotation,
                _ if has("enum") => JvmTypeKind::Enum,
                _ if parts.iter().any(|n| n.kind() == "interface") => JvmTypeKind::Interface,
                _ if cx.grammar == "kotlin" && has("abstract") => JvmTypeKind::AbstractClass,
                _ if exception => JvmTypeKind::Exception,
                _ if has("abstract") => JvmTypeKind::AbstractClass,
                _ => JvmTypeKind::Class,
            };
            let spring_boot = modifiers.is_some_and(|m| annotation(m, snap.text, "SpringBootApplication"));
            let body = parts.iter().find(|n| n.kind() == "class_body");
            let runnable = body.is_some_and(|b| {
                members(*b).into_iter().any(|n| {
                    if !matches!(n.kind(), "method_declaration" | "function_declaration")
                        || n.child_by_field_name("name").is_none_or(|id| text(id, snap.text) != "main")
                    {
                        return false;
                    }
                    if cx.grammar == "kotlin" {
                        return children(n)
                            .iter()
                            .any(|m| m.kind() == "modifiers" && annotation(*m, snap.text, "JvmStatic"));
                    }
                    java_main(n, snap.text, true)
                })
            });
            let deprecated = modifiers.is_some_and(|m| annotation(m, snap.text, "Deprecated"))
                || cx.grammar == "java" && javadoc_deprecated(node, snap.text);
            Ok(JvmPresentation { kind: Some(kind), spring_boot, runnable, deprecated })
        })
    }
}
