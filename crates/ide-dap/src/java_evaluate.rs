//! Expression statements for java-analyzer, whose evaluator deliberately rejects assignments.

use tree_sitter::{Node, Parser};

#[derive(Default)]
pub(crate) struct Frames {
    thread: Option<i64>,
    stop: u64,
    top: Option<i64>,
}

impl Frames {
    pub(crate) fn stopped(&mut self, thread: Option<i64>, stop: u64) {
        self.thread = thread;
        self.stop = stop;
        self.top = None;
    }

    pub(crate) fn stack(&mut self, thread: i64, stop: u64, top: Option<i64>) {
        if self.stop == stop && self.thread == Some(thread) {
            self.top = top;
        }
    }

    pub(crate) fn is_top(&self, frame: i64, stop: u64) -> bool {
        self.stop == stop && self.top == Some(frame)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Statement {
    Evaluate(String),
    Assign { expression: String, target: Target, value: String },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Target {
    Local(String),
    Field { container: String, name: String },
    Element { container: String, index: String },
}

/// Parse the whole fragment before executing anything, so unsupported statements cannot leave
/// a partially executed prefix. Leave unsupported syntax to the adapter's evaluator.
pub(crate) fn statements(input: &str) -> Option<Vec<Statement>> {
    let mut parser = Parser::new();
    parser.set_language(&tree_sitter_java::LANGUAGE.into()).ok()?;
    let input = input.trim();
    let suffix = if input.ends_with([';', '}']) { "" } else { ";" };
    let prefix = "class __Eval { void __eval() ";
    let class_close = " }";
    let source = format!("{prefix}{{ {input}{suffix}\n }}{class_close}");
    let tree = parser.parse(&source, None)?;
    let root = tree.root_node();
    if root.has_error() {
        return None;
    }
    let class = root.named_child(0)?;
    let method = class.child_by_field_name("body")?.named_child(0)?;
    let body = method.child_by_field_name("body")?;
    if body.start_byte() != prefix.len() || body.end_byte() != source.len() - class_close.len() {
        return None;
    }
    let mut result = Vec::new();
    collect(body, &source, &mut result)?;
    match result.as_slice() {
        [] => None,
        [Statement::Evaluate(expr)] if expr == input => None,
        _ => Some(result),
    }
}

fn collect(node: Node<'_>, source: &str, result: &mut Vec<Statement>) -> Option<()> {
    match node.kind() {
        "block" => {
            for child in node.named_children(&mut node.walk()) {
                collect(child, source, result)?;
            }
        }
        "line_comment" | "block_comment" => {}
        "expression_statement" => {
            let expr = node.named_child(0)?;
            let text = |node: Node<'_>| node.utf8_text(source.as_bytes()).ok().map(str::to_owned);
            if expr.kind() == "assignment_expression" {
                if text(expr.child_by_field_name("operator")?)? != "=" {
                    return None;
                }
                let lhs = expr.child_by_field_name("left")?;
                let rhs = expr.child_by_field_name("right")?;
                if has_write(lhs) || has_write(rhs) {
                    return None;
                }
                let target = match lhs.kind() {
                    "identifier" => Target::Local(text(lhs)?),
                    "field_access" => Target::Field {
                        container: text(lhs.child_by_field_name("object")?)?,
                        name: text(lhs.child_by_field_name("field")?)?,
                    },
                    "array_access" => Target::Element {
                        container: text(lhs.child_by_field_name("array")?)?,
                        index: text(lhs.child_by_field_name("index")?)?,
                    },
                    _ => return None,
                };
                result.push(Statement::Assign { expression: text(expr)?, target, value: text(rhs)? });
            } else {
                if has_write(expr) {
                    return None;
                }
                result.push(Statement::Evaluate(text(expr)?));
            }
        }
        _ => return None,
    }
    Some(())
}

fn has_write(node: Node<'_>) -> bool {
    matches!(node.kind(), "assignment_expression" | "update_expression")
        || node.named_children(&mut node.walk()).any(has_write)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_assignment_and_method_statements() {
        assert_eq!(
            statements(r#"args[1] = "sadas";"#),
            Some(vec![Statement::Assign {
                expression: r#"args[1] = "sadas""#.into(),
                target: Target::Element { container: "args".into(), index: "1".into() },
                value: r#""sadas""#.into(),
            }])
        );
        assert_eq!(
            statements("{ count = count + 4; service.refresh(); }"),
            Some(vec![
                Statement::Assign {
                    expression: "count = count + 4".into(),
                    target: Target::Local("count".into()),
                    value: "count + 4".into()
                },
                Statement::Evaluate("service.refresh()".into()),
            ])
        );
    }

    #[test]
    fn parses_nested_targets_and_string_delimiters() {
        let parsed = statements(r#"matrix[lookup("]")][column] = makeName("a=b;")"#).unwrap();
        assert!(matches!(&parsed[0], Statement::Assign { target: Target::Element { container, index }, .. }
            if container == r#"matrix[lookup("]")]"# && index == "column"));
        let parsed = statements("request.user.name = makeName(a == b)").unwrap();
        assert!(matches!(&parsed[0], Statement::Assign { target: Target::Field { container, name }, .. }
            if container == "request.user" && name == "name"));
    }

    #[test]
    fn rejects_unsupported_fragments_before_any_execution() {
        for input in [
            "count += 1",
            "count++",
            "items[i++] = 4",
            "a = b = 3",
            "int value = 2;",
            "count = 2; if (true) count = 3;",
            "count = 2; broken(",
            "count = 2; } void other() { count = 3;",
        ] {
            assert_eq!(statements(input), None, "{input}");
        }
    }

    #[test]
    fn field_assignment_context_is_only_the_last_stopped_threads_top_frame() {
        let mut frames = Frames::default();
        frames.stopped(Some(1), 1);
        frames.stack(1, 1, Some(10));
        frames.stack(2, 1, Some(20));
        assert!(frames.is_top(10, 1));
        assert!(!frames.is_top(20, 1));
        frames.stopped(Some(1), 2);
        frames.stack(1, 2, Some(11));
        frames.stack(1, 1, Some(10));
        assert!(frames.is_top(11, 2));
        assert!(!frames.is_top(10, 2));
        assert!(!frames.is_top(11, 1));
    }
}
