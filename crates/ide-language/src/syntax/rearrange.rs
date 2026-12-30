//! Rearrange Code: class members in arrangement order, each group in its original order.
//!
//! Python: within each class, `__new__` / `__init__` / `__post_init__`, other dunder methods,
//! public, `_protected`, then `__private` methods. The docstring and class attributes before the
//! first method stay put; a method moves with its decorators and the comment lines directly above
//! it; definitions sharing a name (property accessors, `@overload` stubs) move together. A class is
//! left alone when moving could change it: other statements or standalone comments among its
//! methods, or a decorator, default or annotation naming another method.
//!
//! TypeScript and JavaScript: the constructor, then static methods, then instance methods, each
//! public, protected, then private (`private` or `#name`). Fields and static blocks before the
//! first method stay put, since their initializers run in order. A method moves with its
//! decorators and the comments directly above it; overload signatures and a getter/setter pair
//! move together. A class is left alone when a field, static block or index signature sits among
//! its methods, a method name is computed (evaluated in order), or a decorator names another method.
//!
//! Java: constructors, static methods, instance methods, then nested types, each group in its
//! original order. Fields, initializer blocks and unattached comments delimit runs, and only
//! members within a run move. Annotations and directly attached comments move with a member.
//!
//! In every language, a class with a region marker or a comment that turns a tool off or on
//! (`@formatter:off`, `eslint-disable`) among its members is left alone.

use crate::{LanguageId, Syntax};
use std::ops::Range;
use tree_sitter::Node;

impl Syntax {
    /// `text` with its class members rearranged; `None` when nothing moves, the text has syntax
    /// errors, or the language has no arrangement.
    pub fn rearranged(&self, lang: &LanguageId, text: &str) -> Option<String> {
        self.analyze(lang, text, |g, tree, text| match g.spec.name {
            "python" => rearranged_classes(tree.root_node(), text, Arrangement::Python),
            "typescript" | "tsx" | "javascript" => rearranged_classes(tree.root_node(), text, Arrangement::Script),
            "java" => rearranged_classes(tree.root_node(), text, Arrangement::Java),
            _ => None,
        })
    }
}

/// One class whose methods move: their line ranges, the blank lines between them (which stay in
/// place), and the order to write the methods in.
struct Change {
    region: Range<usize>,
    methods: Vec<Range<usize>>,
    gaps: Vec<Range<usize>>,
    order: Vec<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Arrangement {
    Python,
    /// TypeScript, TSX and JavaScript.
    Script,
    Java,
}

/// Every class of the parsed `text` rearranged in one pass: a moved method carries the classes
/// rearranged inside it.
fn rearranged_classes(root: Node, text: &str, arrangement: Arrangement) -> Option<String> {
    if root.has_error() {
        return None;
    }
    let mut changes = Vec::new();
    let mut cursor = root.walk();
    'walk: loop {
        let node = cursor.node();
        // An empty block (`if x:` with nothing under it) is an error the parser lets through.
        if arrangement == Arrangement::Python && node.kind() == "block" && node.named_child_count() == 0 {
            return None;
        }
        let change = match (arrangement, node.kind()) {
            (Arrangement::Python, "class_definition") => class_change(node, text),
            (Arrangement::Script, "class_body") => script_class_change(node, text),
            (
                Arrangement::Java,
                "class_body" | "interface_body" | "enum_body_declarations" | "annotation_type_body",
            ) => {
                changes.extend(java_body_changes(node, text));
                None
            }
            _ => None,
        };
        changes.extend(change);
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                break 'walk;
            }
        }
    }
    if changes.is_empty() {
        return None;
    }
    changes.sort_by_key(|c| c.region.start);
    let mut out = String::with_capacity(text.len());
    emit(text, &changes, 0..text.len(), &mut out);
    (out != text).then_some(out)
}

/// `text[range]` with the changes inside it applied.
fn emit(text: &str, changes: &[Change], range: Range<usize>, out: &mut String) {
    let mut pos = range.start;
    let first = changes.partition_point(|c| c.region.start < range.start);
    for change in &changes[first..] {
        if change.region.start >= range.end {
            break;
        }
        // Inside a change already written, or the change `range` is a method of.
        if change.region.start < pos || change.region.end > range.end {
            continue;
        }
        out.push_str(&text[pos..change.region.start]);
        for (position, &method) in change.order.iter().enumerate() {
            emit(text, changes, change.methods[method].clone(), out);
            if !out.ends_with('\n') {
                out.push('\n');
            }
            if let Some(gap) = change.gaps.get(position) {
                out.push_str(&text[gap.clone()]);
            }
        }
        if !text[..change.region.end].ends_with('\n') {
            out.pop();
        }
        pos = change.region.end;
    }
    out.push_str(&text[pos..range.end]);
}

fn method_name<'a>(member: Node, text: &'a str) -> Option<&'a str> {
    function_of(member)?.child_by_field_name("name").map(|n| &text[n.byte_range()])
}

fn function_of(member: Node) -> Option<Node> {
    match member.kind() {
        "function_definition" => Some(member),
        "decorated_definition" => {
            member.child_by_field_name("definition").filter(|d| d.kind() == "function_definition")
        }
        _ => None,
    }
}

/// Arrangement group of a method name.
fn group(name: &str) -> u8 {
    match name {
        "__new__" | "__init__" | "__post_init__" => 0,
        _ if name.starts_with("__") && name.ends_with("__") => 1,
        _ if name.starts_with("__") => 4,
        _ if name.starts_with('_') => 3,
        _ => 2,
    }
}

fn line_start(text: &str, offset: usize) -> usize {
    text[..offset].rfind('\n').map_or(0, |i| i + 1)
}

/// Just past the end of the line holding `offset` (a char boundary).
fn line_end(text: &str, offset: usize) -> usize {
    text[offset..].find('\n').map_or(text.len(), |i| offset + i + 1)
}

/// Whether `node` is the first thing on its line.
fn starts_line(node: Node, text: &str) -> bool {
    text[line_start(text, node.start_byte())..node.start_byte()].trim().is_empty()
}

/// Whether the comments `above` sit on the lines right above `node`, at its column.
fn directly_above(above: &[Node], node: Node, text: &str) -> bool {
    let mut next = node;
    above.iter().rev().all(|comment| {
        let fits = comment.start_position().column == node.start_position().column
            && comment.end_position().row + 1 == next.start_position().row
            && starts_line(*comment, text);
        next = *comment;
        fits
    })
}

/// A comment that marks a position rather than describing a method (`# region`, `//#region`,
/// `# fmt: off`, `// prettier-ignore`).
fn is_marker(comment: Node, text: &str) -> bool {
    let body = text[comment.byte_range()].trim_start_matches(['#', '/', '*']).trim_start();
    let body = body.strip_prefix('#').unwrap_or(body);
    ["region", "endregion", "fmt:", "yapf:", "isort:", "<editor-fold", "</editor-fold", "prettier-ignore"]
        .iter()
        .any(|m| body.starts_with(m))
        || is_switch(comment, text)
}

/// Whether a comment turns a tool off or back on for the lines below it (`// @formatter:off`,
/// `// CHECKSTYLE:ON`, `/* eslint-disable */`), unlike one about a single line or declaration
/// (`eslint-disable-next-line`).
fn is_switch(comment: Node, text: &str) -> bool {
    const TOOLS: [&str; 12] = [
        "checkstyle:",
        "checkstyle.",
        "cs",
        "cpd-",
        "spotless:",
        "clang-format ",
        "eslint-",
        "pylint:",
        "ruff:",
        "biome-ignore-",
        "c8 ignore ",
        "v8 ignore ",
    ];
    const STATES: [&str; 7] = ["off", "on", "disable", "enable", "start", "stop", "end"];
    let source = &text[comment.byte_range()];
    if switches_formatter(source) {
        return true;
    }
    let body = source.trim_start_matches(|c: char| matches!(c, '#' | '/' | '*') || c.is_whitespace());
    TOOLS.iter().any(|tool| {
        let Some((name, rest)) = body.split_at_checked(tool.len()) else { return false };
        let rest = if tool.ends_with(':') { rest.trim_start() } else { rest };
        let word = rest.split(|c: char| !c.is_alphanumeric() && c != '-').next().unwrap_or_default();
        name.eq_ignore_ascii_case(tool)
            && STATES.iter().any(|state| word.eq_ignore_ascii_case(state))
            // After code, pylint applies the comment to that line only.
            && (*tool != "pylint:" || starts_line(comment, text))
    })
}

/// Whether the formatter tags in `comment` reach past it. The formatter reads them anywhere in a
/// comment and ends a region at an "on" tag on a later line, so such a pair moves with its comment.
fn switches_formatter(comment: &str) -> bool {
    let mut off = false;
    for line in comment.lines() {
        if off {
            off = !line.contains("@formatter:on");
        } else if line.contains("@formatter:off") {
            off = true;
        } else if line.contains("@formatter:on") {
            return true;
        }
    }
    off
}

/// Pre-order walk of `root`'s subtree, stopping early when `visit` returns true.
fn any_in(root: Node, mut visit: impl FnMut(Node) -> bool) -> bool {
    let mut cursor = root.walk();
    loop {
        if visit(cursor.node()) {
            return true;
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() || cursor.node() == root {
                return false;
            }
        }
    }
}

/// Whether a method's decorators, parameter defaults or annotations name one of `others`: they
/// run when the class body does, so they must stay below what they name.
fn header_names_any(member: Node, text: &str, others: &[&str]) -> bool {
    let mut roots = Vec::new();
    let mut cursor = member.walk();
    roots.extend(member.named_children(&mut cursor).filter(|c| c.kind() == "decorator"));
    if let Some(function) = function_of(member) {
        roots.extend(function.child_by_field_name("return_type"));
        if let Some(params) = function.child_by_field_name("parameters") {
            let mut cursor = params.walk();
            for param in params.named_children(&mut cursor) {
                roots.extend(param.child_by_field_name("type"));
                roots.extend(param.child_by_field_name("value"));
            }
        }
    }
    roots
        .into_iter()
        .any(|root| any_in(root, |node| node.kind() == "identifier" && others.contains(&&text[node.byte_range()])))
}

/// The methods of `class` in arrangement order; `None` when they already are or moving them could
/// change the class.
fn class_change(class: Node, text: &str) -> Option<Change> {
    let body = class.child_by_field_name("body")?;
    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();
    let first = members.iter().position(|m| method_name(*m, text).is_some())?;
    if members.iter().any(|m| m.kind() == "comment" && is_marker(*m, text)) {
        return None;
    }
    // The comments directly above the first method move with it.
    let mut lead = first;
    while lead > 0
        && members[lead - 1].kind() == "comment"
        && directly_above(&members[lead - 1..first], members[first], text)
    {
        lead -= 1;
    }
    // Compare identifier spellings directly. Python's NFKC-equivalent spellings can differ here.
    let mut methods = Vec::new();
    let mut comments: Vec<Node> = members[lead..first].to_vec();
    for member in &members[first..] {
        if member.kind() == "comment" {
            comments.push(*member);
            continue;
        }
        let name = method_name(*member, text)?;
        let column = member.start_position().column;
        // Methods at different columns: indentation Python would reject.
        if column != members[first].start_position().column {
            return None;
        }
        // A dedented comment the parser put inside the method belongs to the class.
        let class_comment = any_in(*member, |n| n.kind() == "comment" && n.start_position().column <= column);
        if !starts_line(*member, text) || !directly_above(&comments, *member, text) || class_comment {
            return None;
        }
        let start = comments.first().map_or(member.start_byte(), |c| c.start_byte());
        methods.push((*member, name, line_start(text, start)));
        comments.clear();
    }
    // A comment after the last method belongs to no method.
    if !comments.is_empty() {
        return None;
    }
    for (member, name, _) in &methods {
        let others: Vec<&str> = methods.iter().map(|m| m.1).filter(|n| n != name).collect();
        if header_names_any(*member, text, &others) {
            return None;
        }
    }
    // Same-named definitions form one unit, placed by its first definition.
    let mut units: Vec<(u8, &str, Vec<usize>)> = Vec::new();
    for (i, (_, name, _)) in methods.iter().enumerate() {
        let name = *name;
        match units.iter_mut().find(|u| u.1 == name) {
            Some(unit) => unit.2.push(i),
            None => units.push((group(name), name, vec![i])),
        }
    }
    units.sort_by_key(|u| u.0);
    let order: Vec<usize> = units.into_iter().flat_map(|u| u.2).collect();
    if order.iter().enumerate().all(|(i, &m)| i == m) {
        return None;
    }
    let methods: Vec<Range<usize>> =
        methods.iter().map(|(member, _, start)| *start..line_end(text, member.end_byte())).collect();
    let mut gaps = Vec::new();
    for pair in methods.windows(2) {
        // Only blank lines between methods; anything else stays where it is, with the class.
        if pair[0].end > pair[1].start || !text[pair[0].end..pair[1].start].trim().is_empty() {
            return None;
        }
        gaps.push(pair[0].end..pair[1].start);
    }
    Some(Change { region: methods[0].start..methods.last()?.end, methods, gaps, order })
}

/// A TypeScript / JavaScript class member that moves: a method, an overload signature or an
/// abstract method.
fn is_script_method(member: Node) -> bool {
    matches!(member.kind(), "method_definition" | "method_signature" | "abstract_method_signature")
}

/// Arrangement group of a TypeScript / JavaScript method, and its name; `None` for a computed name.
fn script_group<'a>(member: Node, text: &'a str) -> Option<(u8, bool, &'a str)> {
    let name = member.child_by_field_name("name")?;
    if !matches!(name.kind(), "property_identifier" | "private_property_identifier" | "string" | "number") {
        return None;
    }
    let name = &text[name.byte_range()];
    let mut cursor = member.walk();
    let mut is_static = false;
    let mut visibility = 0;
    for child in member.children(&mut cursor) {
        match child.kind() {
            "static" => is_static = true,
            "accessibility_modifier" => {
                visibility = match &text[child.byte_range()] {
                    "protected" => 1,
                    "private" => 2,
                    _ => 0,
                }
            }
            _ => {}
        }
    }
    if name.starts_with('#') {
        visibility = 2;
    }
    let group = match (name, is_static) {
        ("constructor", false) => 0,
        (_, true) => 1 + visibility,
        (_, false) => 4 + visibility,
    };
    Some((group, is_static, name))
}

/// Whether the comments and decorators `attached` lead into `member`: each on the line right above
/// the next (a decorator may share its line), the first one starting its line.
fn leads_into(attached: &[Node], member: Node, text: &str) -> bool {
    let mut next = member;
    for prev in attached.iter().rev() {
        let same_line = prev.kind() == "decorator" && prev.end_position().row == next.start_position().row;
        if !same_line && prev.end_position().row + 1 != next.start_position().row {
            return false;
        }
        next = *prev;
    }
    starts_line(next, text)
}

/// The methods of a TypeScript / JavaScript class body in arrangement order; `None` when they
/// already are or moving them could change the class.
fn script_class_change(body: Node, text: &str) -> Option<Change> {
    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();
    let first = members.iter().position(|m| is_script_method(*m))?;
    if members.iter().any(|m| m.kind() == "comment" && is_marker(*m, text)) {
        return None;
    }
    let attachable = |m: &Node| matches!(m.kind(), "comment" | "decorator");
    let mut lead = first;
    while lead > 0 && attachable(&members[lead - 1]) && leads_into(&members[lead - 1..first], members[first], text) {
        lead -= 1;
    }
    // (member, group, static, name, first line, decorators)
    let column = members[lead].start_position().column;
    let mut methods = Vec::new();
    let mut attached: Vec<Node> = members[lead..first].to_vec();
    let mut previous_row = None;
    for member in &members[first..] {
        // A comment after a member on its last line is part of that member's lines.
        if member.kind() == "comment" && previous_row == Some(member.start_position().row) {
            continue;
        }
        if attachable(member) {
            attached.push(*member);
            continue;
        }
        previous_row = Some(member.end_position().row);
        // A field, static block or index signature among the methods stays where it is: leave the class.
        if !is_script_method(*member) {
            return None;
        }
        let (group, is_static, name) = script_group(*member, text)?;
        let head = attached.first().copied().unwrap_or(*member);
        if head.start_position().column != column || !leads_into(&attached, *member, text) {
            return None;
        }
        let mut cursor = member.walk();
        let mut decorators: Vec<Node> = attached.iter().copied().filter(|n| n.kind() == "decorator").collect();
        decorators.extend(member.children(&mut cursor).filter(|c| c.kind() == "decorator"));
        methods.push((*member, group, is_static, name, head, decorators));
        attached.clear();
    }
    if !attached.is_empty() {
        return None;
    }
    // Decorators run while the class is defined: one naming another method stays below it.
    for (_, _, _, name, _, decorators) in &methods {
        let others: Vec<&str> = methods.iter().map(|m| m.3).filter(|n| n != name).collect();
        let names_other = decorators.iter().any(|d| {
            any_in(*d, |n| {
                matches!(n.kind(), "identifier" | "property_identifier") && others.contains(&&text[n.byte_range()])
            })
        });
        if names_other {
            return None;
        }
    }
    // Adjacent overloads and accessor pairs are one block, spacing inside it kept.
    let mut blocks: Vec<(u8, bool, &str, Range<usize>)> = Vec::new();
    for (member, group, is_static, name, head, _) in &methods {
        let range = line_start(text, head.start_byte())..line_end(text, member.end_byte());
        match blocks.last_mut() {
            Some(last) if last.1 == *is_static && last.2 == *name => last.3.end = range.end,
            _ => blocks.push((*group, *is_static, name, range)),
        }
    }
    // Same-named blocks elsewhere join the first one.
    let mut units: Vec<(u8, bool, &str, Vec<usize>)> = Vec::new();
    for (i, (group, is_static, name, _)) in blocks.iter().enumerate() {
        match units.iter_mut().find(|u| u.1 == *is_static && u.2 == *name) {
            Some(unit) => unit.3.push(i),
            None => units.push((*group, *is_static, name, vec![i])),
        }
    }
    units.sort_by_key(|u| u.0);
    let order: Vec<usize> = units.into_iter().flat_map(|u| u.3).collect();
    if order.iter().enumerate().all(|(i, &m)| i == m) {
        return None;
    }
    let ranges: Vec<Range<usize>> = blocks.into_iter().map(|b| b.3).collect();
    // A method moved to the top would continue a field left open above it when it starts with an
    // operator: `x = 1` then `*gen() {}` reads as `1 * gen()`.
    let children: Vec<Node> = body.children(&mut body.walk()).filter(|n| n.kind() != "comment").collect();
    let top = children.iter().find(|n| n.start_byte() >= ranges[order[0]].start);
    let above = children.iter().rev().find(|n| n.end_byte() <= ranges[0].start);
    if order[0] != 0
        && top.is_some_and(|n| n.child(0).is_some_and(|c| matches!(&text[c.byte_range()], "*" | "in" | "instanceof")))
        && !above.is_some_and(|n| n.kind() == "class_static_block" || text[n.byte_range()].ends_with(['{', ';']))
    {
        return None;
    }
    // Whole lines move: what shares the last method's last line (the closing brace, a comment
    // running on below it) stays at the end, so the last method must too.
    let end = ranges.last()?.end;
    if order.last() != Some(&(ranges.len() - 1))
        && (end >= body.end_byte()
            || body.children(&mut body.walk()).any(|n| n.start_byte() < end && n.end_byte() > end))
    {
        return None;
    }
    let mut gaps = Vec::new();
    for pair in ranges.windows(2) {
        // Only blank lines between methods; anything else stays with the class.
        if pair[0].end > pair[1].start || !text[pair[0].end..pair[1].start].trim().is_empty() {
            return None;
        }
        gaps.push(pair[0].end..pair[1].start);
    }
    Some(Change { region: ranges[0].start..ranges.last()?.end, methods: ranges, gaps, order })
}

/// Java declarations that can be ordered inside a contiguous class-body run.
fn java_member_group(member: Node) -> Option<u8> {
    match member.kind() {
        "constructor_declaration" | "compact_constructor_declaration" => Some(0),
        "method_declaration" => {
            let mut cursor = member.walk();
            let is_static = member.children(&mut cursor).filter(|child| child.kind() == "modifiers").any(|modifiers| {
                let mut cursor = modifiers.walk();
                modifiers.children(&mut cursor).any(|modifier| modifier.kind() == "static")
            });
            Some(if is_static { 1 } else { 2 })
        }
        "class_declaration"
        | "interface_declaration"
        | "annotation_type_declaration"
        | "enum_declaration"
        | "record_declaration" => Some(3),
        _ => None,
    }
}

fn java_comment(node: Node) -> bool {
    matches!(node.kind(), "line_comment" | "block_comment")
}

fn java_doc_comment(comment: Node, text: &str) -> bool {
    let source = &text[comment.byte_range()];
    source.starts_with("/**") || source.starts_with("///")
}

/// Whole lines owned by this declaration, including complete attached comment nodes.
fn java_member_range(members: &[Node], index: usize, text: &str) -> Option<Range<usize>> {
    let member = members[index];
    if !starts_line(member, text) {
        return None;
    }

    let mut head = member;
    let mut leading = members[..index].iter().rev().copied().take_while(|&node| java_comment(node));
    while let Some(comment) = leading.next() {
        let is_doc = java_doc_comment(comment, text);
        // Documentation can belong to a declaration even with blank lines before it.
        let leading_doc =
            is_doc && starts_line(comment, text) && comment.end_position().row < head.start_position().row;
        if leading_doc || directly_above(&[comment], head, text) {
            head = comment;
        } else {
            // Leave the declaration in place if its documentation did not move with it.
            if is_doc || leading.any(|node| java_doc_comment(node, text)) {
                return None;
            }
            break;
        }
    }

    let mut tail = member;
    for &comment in &members[index + 1..] {
        if !java_comment(comment) || comment.start_position().row != tail.end_position().row {
            break;
        }
        // Inline documentation may describe the following declaration.
        if java_doc_comment(comment, text) {
            return None;
        }
        tail = comment;
    }
    let end = line_end(text, tail.end_byte());
    if !text[tail.end_byte()..end].trim().is_empty() {
        return None;
    }
    let start = line_start(text, head.start_byte());
    if head.prev_sibling().is_some_and(|node| node.end_byte() > start)
        || tail.next_sibling().is_some_and(|node| node.start_byte() < end)
    {
        return None;
    }
    Some(start..end)
}

fn java_run_change(run: Vec<(u8, Range<usize>)>) -> Option<Change> {
    let mut order: Vec<usize> = (0..run.len()).collect();
    order.sort_by_key(|&index| run[index].0);
    if order.iter().enumerate().all(|(position, &index)| position == index) {
        return None;
    }
    let methods: Vec<_> = run.into_iter().map(|(_, range)| range).collect();
    let gaps = methods.windows(2).map(|pair| pair[0].end..pair[1].start).collect();
    Some(Change { region: methods.first()?.start..methods.last()?.end, methods, gaps, order })
}

/// Reorders runs separated only by blank lines. Other declarations and standalone comments stay
/// in place as boundaries.
fn java_body_changes(body: Node, text: &str) -> Vec<Change> {
    let mut cursor = body.walk();
    let members: Vec<_> = body.named_children(&mut cursor).collect();
    if members.iter().any(|&node| java_comment(node) && is_marker(node, text)) {
        return Vec::new();
    }

    let mut changes = Vec::new();
    let mut run: Vec<(u8, Range<usize>)> = Vec::new();
    for (index, &member) in members.iter().enumerate() {
        if java_comment(member) {
            continue;
        }
        let Some(group) = java_member_group(member) else {
            changes.extend(java_run_change(std::mem::take(&mut run)));
            continue;
        };
        let Some(range) = java_member_range(&members, index, text) else { continue };
        if let Some((_, previous)) = run.last()
            && (previous.end > range.start || !text[previous.end..range.start].trim().is_empty())
        {
            changes.extend(java_run_change(std::mem::take(&mut run)));
        }
        run.push((group, range));
    }
    changes.extend(java_run_change(run));
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rearranged(text: &str) -> Option<String> {
        Syntax::default().rearranged(&LanguageId::new("python"), text)
    }

    #[test]
    fn methods_follow_the_arrangement_with_their_decorators_and_comments() {
        let text = r#"class Task:
    """A task."""

    done = False

    def _mark(self):
        pass

    # Shown in lists.
    @property
    def title(self):
        return self._title

    def __repr__(self):
        return "Task"

    def __secret(self):
        pass

    def __init__(self, title):
        self._title = title
"#;
        let expected = r#"class Task:
    """A task."""

    done = False

    def __init__(self, title):
        self._title = title

    def __repr__(self):
        return "Task"

    # Shown in lists.
    @property
    def title(self):
        return self._title

    def _mark(self):
        pass

    def __secret(self):
        pass
"#;
        assert_eq!(rearranged(text).as_deref(), Some(expected));
        assert_eq!(rearranged(expected), None);
    }

    #[test]
    fn same_named_definitions_move_together_and_nested_classes_are_rearranged() {
        let text = "class A:\n    def _helper(self): ...\n    @property\n    def x(self): ...\n    @x.setter\n    def x(self, v): ...\n    def __init__(self):\n        class B:\n            def b(self): ...\n            def __init__(self): ...\n";
        let expected = "class A:\n    def __init__(self):\n        class B:\n            def __init__(self): ...\n            def b(self): ...\n    @property\n    def x(self): ...\n    @x.setter\n    def x(self, v): ...\n    def _helper(self): ...\n";
        assert_eq!(rearranged(text).as_deref(), Some(expected));
        assert_eq!(rearranged(expected), None);
    }

    #[test]
    fn non_ascii_text_and_a_missing_final_newline_are_kept() {
        let text = "class A:\n    def b(self):\n        self.名前 = 1  # 名前\n\n    def __init__(self):\n        self.x = 1  # 初始化";
        let expected = "class A:\n    def __init__(self):\n        self.x = 1  # 初始化\n\n    def b(self):\n        self.名前 = 1  # 名前";
        assert_eq!(rearranged(text).as_deref(), Some(expected));
    }

    #[test]
    fn classes_that_moving_could_change_stay() {
        for text in [
            // A statement among the methods.
            "class A:\n    def b(self): ...\n    alias = b\n    def __init__(self): ...\n",
            // A decorator, a default and a registration naming another method.
            "class A:\n    def _retry(fn): return fn\n    @_retry\n    def fetch(self): ...\n",
            "class A:\n    def _default(self): ...\n    def run(self, cb=_default): ...\n",
            "class A:\n    @singledispatchmethod\n    def _visit(self, x): ...\n    @_visit.register\n    def visit_int(self, x: int): ...\n",
            // A section comment or region markers apart from the methods.
            "class A:\n    def b(self): ...\n\n    # ---- construction ----\n\n    def __init__(self): ...\n",
            "class A:\n    # region api\n    def b(self): ...\n    # endregion\n    def __init__(self): ...\n",
            "class A:\n    def b(self): ...\n    # fmt: off\n    def __init__(self): ...\n",
            // Two definitions on one line, and broken syntax.
            "class A:\n    def _b(self): pass; def a(self): pass\n",
            "class A:\n    def b(self): ...\n    def a(self\n    def __init__(self): ...\n",
            "class A:\n    def _b(self):\n        if x:\n\n    def a(self):\n        pass\n",
        ] {
            assert_eq!(rearranged(text), None, "{text}");
        }
        assert_eq!(Syntax::default().rearranged(&LanguageId::new("rust"), "fn main() {}\n"), None);
    }

    #[test]
    fn a_hash_line_inside_a_string_is_not_a_comment() {
        let text = "class A:\n    SQL = \"\"\"\n    # not a comment\"\"\"\n    def b(self): ...\n    def __init__(self): ...\n";
        let expected = "class A:\n    SQL = \"\"\"\n    # not a comment\"\"\"\n    def __init__(self): ...\n    def b(self): ...\n";
        assert_eq!(rearranged(text).as_deref(), Some(expected));
    }

    #[test]
    fn unicode_names_in_method_headers_match_their_source_spelling() {
        let text = "class A:\n    def _装飾(fn): return fn\n    @_装飾\n    def public(self): ...\n";
        assert_eq!(rearranged(text), None);
    }

    #[test]
    fn constructor_methods_keep_their_relative_order() {
        let text = "class A:\n    def b(self): ...\n    def __post_init__(self): ...\n    def __init__(self): ...\n    def __new__(cls): ...\n";
        let expected = "class A:\n    def __post_init__(self): ...\n    def __init__(self): ...\n    def __new__(cls): ...\n    def b(self): ...\n";
        assert_eq!(rearranged(text).as_deref(), Some(expected));
    }

    #[test]
    fn many_classes_are_rearranged_in_one_parse() {
        let class = "class A:\n    def c(self): ...\n    def _b(self): ...\n    def __init__(self): ...\n\n";
        let sorted = "class A:\n    def __init__(self): ...\n    def c(self): ...\n    def _b(self): ...\n\n";
        let started = std::time::Instant::now();
        assert_eq!(rearranged(&class.repeat(3000)), Some(sorted.repeat(3000)));
        // Linear: well under a second in release builds; a reparse per class took minutes.
        assert!(started.elapsed().as_secs() < 30);
    }

    fn script(lang: &str, text: &str) -> Option<String> {
        Syntax::default().rearranged(&LanguageId::new(lang), text)
    }

    #[test]
    fn java_classes_order_constructors_static_methods_instance_methods_and_nested_types() {
        let text = "class A {\n  private void validate() {}\n  public A() {}\n  public void generate() {}\n  static void prepare() {}\n  class Nested {}\n}\n";
        let expected = "class A {\n  public A() {}\n  static void prepare() {}\n  private void validate() {}\n  public void generate() {}\n  class Nested {}\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_fields_and_initializers_are_boundaries_and_keep_their_order() {
        let text = "class A {\n  void z() {}\n  int first = 1;\n  void b() {}\n  A() {}\n  void a() {}\n  static {}\n  void c() {}\n  static void s() {}\n  class Nested {}\n}\n";
        let expected = "class A {\n  void z() {}\n  int first = 1;\n  A() {}\n  void b() {}\n  void a() {}\n  static {}\n  static void s() {}\n  void c() {}\n  class Nested {}\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_attached_javadoc_annotations_and_comments_move_with_members() {
        let text = "class A {\n  /** Runs the operation. */\n  @Deprecated\n  void run() {}\n  A() {}\n  // Creates a helper.\n  class Helper {}\n}\n";
        let expected = "class A {\n  A() {}\n  /** Runs the operation. */\n  @Deprecated\n  void run() {}\n  // Creates a helper.\n  class Helper {}\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_fixed_comments_and_invalid_classes_are_not_reordered() {
        let section = "class A {\n  void run() {}\n  // section note\n\n  A() {}\n}\n";
        assert_eq!(script("java", section), None);
        let broken = "class A {\n  void run() {}\n  A( {\n}\n";
        assert_eq!(script("java", broken), None);
    }

    #[test]
    fn java_record_compact_constructors_and_nested_types_are_stable() {
        let text = "record A(int value) {\n  void run() {}\n  static class Nested {}\n  A { if (value < 0) throw new IllegalArgumentException(); }\n  static void prepare() {}\n  interface Helper {}\n}\n";
        let expected = "record A(int value) {\n  A { if (value < 0) throw new IllegalArgumentException(); }\n  static void prepare() {}\n  void run() {}\n  static class Nested {}\n  interface Helper {}\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_enums_and_nested_bodies_are_rearranged() {
        let text = "enum A { ONE;\n  void run() {}\n  A() {}\n  static void prepare() {}\n  class Nested { void run() {} A() {} }\n}\n";
        let expected = "enum A { ONE;\n  A() {}\n  static void prepare() {}\n  void run() {}\n  class Nested { void run() {} A() {} }\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_members_sharing_a_line_or_with_standalone_comments_are_safe() {
        let text = "class A {\n  void run() {}\n  A() {} void helper() {}\n}\n";
        assert_eq!(script("java", text), None);
        let text = "class A {\n  void run() {}\n  static void prepare() {}\n  // section note\n\n  A() {}\n}\n";
        let expected = "class A {\n  static void prepare() {}\n  void run() {}\n  // section note\n\n  A() {}\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
    }

    #[test]
    fn java_leaves_ambiguous_trailing_comments_and_region_markers_in_place() {
        for text in [
            "class A {\n  void run() {}\n  A() {} /* note */ int fixed = 1;\n}\n",
            "class A {\n  void run() {} /** Constructor docs. */\n  A() {}\n}\n",
            "class A {\n  // region methods\n  void run() {}\n  // endregion\n  A() {}\n}\n",
        ] {
            assert_eq!(script("java", text), None, "{text}");
        }
    }

    #[test]
    fn comments_that_switch_a_tool_off_and_on_keep_the_class_in_place() {
        for (off, on) in [
            ("// @formatter:off", "// @formatter:on"),
            ("//@formatter:off", "//@formatter:on"),
            ("/* @formatter:off */", "/* @formatter:on */"),
            ("/**\n   * Keep the table.\n   * @formatter:off\n   */", "// @formatter:on"),
            ("// @formatter:off (until @formatter:on)", "// @formatter:on"),
            ("/* @formatter:on\n   * @formatter:off */", "// @formatter:on"),
            ("// CHECKSTYLE:OFF", "// CHECKSTYLE:ON"),
            ("// checkstyle:off: MagicNumber", "// checkstyle:on: MagicNumber"),
            ("// CHECKSTYLE.OFF: MagicNumber", "// CHECKSTYLE.ON: MagicNumber"),
            ("// CSOFF: MagicNumber", "// CSON: MagicNumber"),
            ("// CPD-OFF", "// CPD-ON"),
            ("// spotless:off", "// spotless:on"),
            ("// clang-format off", "// clang-format on"),
        ] {
            let methods = format!("class A {{\n  {off}\n  void run() {{}}\n  {on}\n  A() {{}}\n}}\n");
            assert_eq!(script("java", &methods), None, "{methods}");
            // Around a field: the closing comment sits right above a method.
            let field =
                format!("class A {{\n  {off}\n  int[] m = {{1,  2}};\n  {on}\n  void run() {{}}\n  A() {{}}\n}}\n");
            assert_eq!(script("java", &field), None, "{field}");
        }
        for (off, on) in [
            ("/* eslint-disable no-console */", "/* eslint-enable no-console */"),
            ("// biome-ignore-start lint: generated", "// biome-ignore-end lint: generated"),
            ("/* v8 ignore start */", "/* v8 ignore stop */"),
            ("// @formatter:off", "// @formatter:on"),
        ] {
            let text = format!("class A {{\n  {off}\n  run() {{}}\n  {on}\n  constructor() {{}}\n}}\n");
            assert_eq!(script("typescript", &text), None, "{text}");
            assert_eq!(script("javascript", &text), None, "{text}");
        }
        for (off, on) in [
            ("# pylint: disable=invalid-name", "# pylint: enable=invalid-name"),
            ("# pylint:disable=invalid-name", "# pylint:enable=invalid-name"),
            ("# ruff: disable[N802]", "# ruff: enable[N802]"),
            ("# @formatter:off", "# @formatter:on"),
        ] {
            let text = format!(
                "class A:\n    x = 1\n    {off}\n    def b(self): ...\n    {on}\n    def __init__(self): ...\n"
            );
            assert_eq!(rearranged(&text), None, "{text}");
        }
    }

    #[test]
    fn comments_about_one_method_move_with_it() {
        for comment in [
            "// eslint-disable-next-line no-console",
            "/* v8 ignore next */",
            "// Formats with clang-format off by default.",
        ] {
            let text = format!("class A {{\n  {comment}\n  run() {{}}\n  constructor() {{}}\n}}\n");
            let expected = format!("class A {{\n  constructor() {{}}\n  {comment}\n  run() {{}}\n}}\n");
            assert_eq!(script("typescript", &text), Some(expected));
        }
        let text = "class A {\n  b() {} // eslint-disable-line no-empty-function\n  constructor() {}\n}\n";
        let expected = "class A {\n  constructor() {}\n  b() {} // eslint-disable-line no-empty-function\n}\n";
        assert_eq!(script("typescript", text).as_deref(), Some(expected));
        // A table kept as typed inside one Javadoc comment, and a mention of a tool.
        for comment in [
            "/**\n   * @formatter:off\n   * a | b\n   * @formatter:on\n   */",
            "// Checkstyle requires this one.",
            "// Checkstyle on CI requires this one.",
            "// ESLint on save leaves this alone.",
            "//noinspection unused",
        ] {
            let text = format!("class A {{\n  {comment}\n  void run() {{}}\n  A() {{}}\n}}\n");
            let expected = format!("class A {{\n  A() {{}}\n  {comment}\n  void run() {{}}\n}}\n");
            assert_eq!(script("java", &text), Some(expected));
        }
        // After code, pylint reads the comment for that line only.
        let text = "class A:\n    x = 1  # pylint: disable=invalid-name\n    # pylint: disable-next=invalid-name\n    def b(self): ...\n    def __init__(self): ...\n";
        let expected = "class A:\n    x = 1  # pylint: disable=invalid-name\n    def __init__(self): ...\n    # pylint: disable-next=invalid-name\n    def b(self): ...\n";
        assert_eq!(rearranged(text).as_deref(), Some(expected));
    }

    #[test]
    fn java_moves_a_complete_multiline_trailing_comment_with_its_member() {
        let text = "class A {\n  void run() {} /* attached\n    continuation */\n  A() {}\n}\n";
        let expected = "class A {\n  A() {}\n  void run() {} /* attached\n    continuation */\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn java_does_not_move_a_fixed_declaration_sharing_a_trailing_comment_line() {
        let text = "class A {\n  void run() {}\n  A() {} /* note */ int fixed = 1;\n}\n";
        assert_eq!(script("java", text), None);
    }

    #[test]
    fn java_keeps_leading_documentation_and_complete_trailing_comments_with_their_members() {
        let text = "class A {\n  /** Runs the operation. */\n\n  void run() {} /* one */ // two\n  A() {}\n}\n";
        let expected = "class A {\n  A() {}\n  /** Runs the operation. */\n\n  void run() {} /* one */ // two\n}\n";
        assert_eq!(script("java", text).as_deref(), Some(expected));
        assert_eq!(script("java", expected), None);
    }

    #[test]
    fn typescript_methods_follow_constructor_static_then_instance_by_visibility() {
        let text = r#"class Store {
  private items: string[] = [];
  static count = 0;

  @log()
  private load(): void {}

  // Adds one.
  add(item: string): void;
  add(items: string[]): void;
  add(x: string | string[]) {}

  protected get size() { return 1; }
  protected set size(v: number) {}

  static create(): Store { return new Store(); }

  #secret() {}

  constructor(readonly name: string) {}

  private static reset() {}
}
"#;
        let expected = r#"class Store {
  private items: string[] = [];
  static count = 0;

  constructor(readonly name: string) {}

  static create(): Store { return new Store(); }

  private static reset() {}

  // Adds one.
  add(item: string): void;
  add(items: string[]): void;
  add(x: string | string[]) {}

  protected get size() { return 1; }
  protected set size(v: number) {}

  @log()
  private load(): void {}

  #secret() {}
}
"#;
        assert_eq!(script("typescript", text).as_deref(), Some(expected));
        assert_eq!(script("typescript", expected), None);
    }

    #[test]
    fn javascript_and_jsx_classes_are_rearranged_too() {
        let text = "class A {\n  #p() {}\n  render() { return <div />; }\n  static of() {}\n  constructor() {}\n}\n";
        let expected =
            "class A {\n  constructor() {}\n  static of() {}\n  render() { return <div />; }\n  #p() {}\n}\n";
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
        assert_eq!(script("javascriptreact", text).as_deref(), Some(expected));
        let tsx = "const A = class {\n  b() { return <B />; }\n  constructor() {}\n};\n";
        let tsx_expected = "const A = class {\n  constructor() {}\n  b() { return <B />; }\n};\n";
        assert_eq!(script("typescriptreact", tsx).as_deref(), Some(tsx_expected));
    }

    #[test]
    fn script_classes_that_could_change_are_left_alone() {
        for text in [
            // A field among the methods: its initializer runs in order.
            "class A {\n  b() {}\n  x = 1;\n  constructor() {}\n}\n",
            // A static block among the methods.
            "class A {\n  b() {}\n  static {}\n  constructor() {}\n}\n",
            // A computed name is evaluated in order.
            "class A {\n  [key]() {}\n  constructor() {}\n}\n",
            // A decorator naming another method.
            "class A {\n  @bind(A.prototype.b) a() {}\n  constructor() {}\n  b() {}\n}\n",
            // A region marker.
            "class A {\n  // #region helpers\n  b() {}\n  // #endregion\n  constructor() {}\n}\n",
            // Two members on one line.
            "class A {\n  b() {} constructor() {}\n}\n",
            // The closing brace on the last method's line would move with it.
            "class A {\n  b() {}\n  constructor() {} }\n",
            "const A = class {\n  b() {}\n  constructor() {} };",
            // So would the first line of a comment running on below it.
            "class A {\n  b() {}\n  constructor() {}; /* note\n  */\n}\n",
            // A generator moved below a field without a semicolon would continue its initializer,
            // and so would one moved above the semicolon ending it.
            "class A {\n  x = 1\n  #p() {}\n  *gen() {}\n}\n",
            "class A {\n  x = {}\n  #p() {}\n  *gen() {}\n}\n",
            "class A {\n  x = 1\n  #p() {}\n  in(a) {}\n}\n",
            "class A {\n  x = 1\n  #p() {}\n  instanceof(a) {}\n}\n",
            "class A {\n  x = 1\n  /* c */ ;\n  #p() {}\n  *gen() {}\n}\n",
            // A syntax error anywhere in the file.
            "class A {\n  b() {}\n  constructor() {}\n}\nlet = ;\n",
        ] {
            assert_eq!(script("typescript", text), None, "{text}");
            assert_eq!(script("javascript", text), None, "{text}");
        }
    }

    #[test]
    fn decorators_on_the_method_line_and_trailing_comments_move_with_their_method() {
        let text = "class A {\n  @log b() {} // second\n  constructor() {}\n}\n";
        let expected = "class A {\n  constructor() {}\n  @log b() {} // second\n}\n";
        assert_eq!(script("typescript", text).as_deref(), Some(expected));
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
    }

    #[test]
    fn a_last_method_sharing_its_line_stays_last() {
        let text = "class A {\n  b() {}\n  static of() {}\n  c() {} }";
        assert_eq!(script("typescript", text).as_deref(), Some("class A {\n  static of() {}\n  b() {}\n  c() {} }"));
        let text = "class A {\n  b() {}\n  static of() {}\n  c() {} /* note\n  */\n}\n";
        let expected = "class A {\n  static of() {}\n  b() {}\n  c() {} /* note\n  */\n}\n";
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
        // Below the last method's line: an empty class element, or a space only JavaScript knows.
        let text = "class A {\n  b() {}\n  constructor() {}\n  ;\n}\n";
        assert_eq!(script("typescript", text).as_deref(), Some("class A {\n  constructor() {}\n  b() {}\n  ;\n}\n"));
        let text = "class A {\n  b() {}\n  constructor() {}\n  \u{feff}}\n";
        assert_eq!(
            script("javascript", text).as_deref(),
            Some("class A {\n  constructor() {}\n  b() {}\n  \u{feff}}\n")
        );
    }

    #[test]
    fn a_generator_moves_to_the_top_only_below_a_closed_member() {
        let text = "class A {\n  x = 1;\n  #p() {}\n  *gen() {}\n}\n";
        let expected = "class A {\n  x = 1;\n  *gen() {}\n  #p() {}\n}\n";
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
        let text = "class A {\n  static {}\n  #p() {}\n  *gen() {}\n}\n";
        let expected = "class A {\n  static {}\n  *gen() {}\n  #p() {}\n}\n";
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
        // The first method stays first, so the field's line ending is untouched.
        let text = "class A {\n  x = 1\n  /* c */ ;\n  constructor() {}\n  #p() {}\n  *gen() {}\n}\n";
        let expected = "class A {\n  x = 1\n  /* c */ ;\n  constructor() {}\n  *gen() {}\n  #p() {}\n}\n";
        assert_eq!(script("typescript", text).as_deref(), Some(expected));
        assert_eq!(script("javascript", text).as_deref(), Some(expected));
    }

    #[test]
    fn static_and_instance_methods_with_one_name_stay_separate() {
        let text = "class A {\n  of() {}\n  static of() {}\n}\n";
        assert_eq!(script("typescript", text).as_deref(), Some("class A {\n  static of() {}\n  of() {}\n}\n"));
    }
}
