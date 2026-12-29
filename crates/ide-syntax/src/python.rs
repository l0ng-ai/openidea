use crate::{Lines, MAX_SYNTAX_ERRORS, StructureError, StructureResult, SyntaxError, SyntaxErrorKind, SyntaxErrors};
use ide_core::CancellationToken;
use ruff_python_ast::{
    ExceptHandler, Expr, PySourceType, Stmt, TypeParams,
    visitor::{self, Visitor},
};
use ruff_python_parser::parse_unchecked_source;
use ruff_text_size::TextRange;
use std::collections::HashSet;

/// Checks that only need the enclosing statements. Name resolution and language
/// version selection belong to the type checker.
#[derive(Default)]
struct StatementChecks {
    in_function: bool,
    in_loop: bool,
    errors: Vec<(TextRange, &'static str)>,
}

impl StatementChecks {
    fn visit_loop(&mut self, body: &[Stmt], otherwise: &[Stmt]) {
        let outer = self.in_loop;
        self.in_loop = true;
        self.visit_body(body);
        // A loop's else suite may still break out of an enclosing loop.
        self.in_loop = outer;
        self.visit_body(otherwise);
    }
}

impl Visitor<'_> for StatementChecks {
    fn visit_expr(&mut self, _: &Expr) {}

    fn visit_stmt(&mut self, stmt: &Stmt) {
        if self.errors.len() > MAX_SYNTAX_ERRORS {
            return;
        }
        match stmt {
            Stmt::FunctionDef(_) | Stmt::ClassDef(_) => {
                let outer = (self.in_function, self.in_loop);
                self.in_function = matches!(stmt, Stmt::FunctionDef(_));
                self.in_loop = false;
                visitor::walk_stmt(self, stmt);
                (self.in_function, self.in_loop) = outer;
            }
            Stmt::For(s) => self.visit_loop(&s.body, &s.orelse),
            Stmt::While(s) => self.visit_loop(&s.body, &s.orelse),
            Stmt::Break(s) if !self.in_loop => self.errors.push((s.range, "'break' outside loop")),
            Stmt::Continue(s) if !self.in_loop => self.errors.push((s.range, "'continue' outside loop")),
            Stmt::Return(s) if !self.in_function => self.errors.push((s.range, "'return' outside function")),
            Stmt::Try(s) => {
                for pair in s.handlers.windows(2) {
                    let ExceptHandler::ExceptHandler(handler) = &pair[0];
                    if handler.type_.is_none() {
                        let keyword = TextRange::at(handler.range.start(), 6.into());
                        self.errors.push((keyword, "Default 'except' must be last"));
                        break;
                    }
                }
                visitor::walk_stmt(self, stmt);
            }
            _ => visitor::walk_stmt(self, stmt),
        }
    }

    fn visit_type_params(&mut self, params: &TypeParams) {
        let mut names = HashSet::new();
        let mut defaulted = false;
        for param in params.iter() {
            if self.errors.len() > MAX_SYNTAX_ERRORS {
                break;
            }
            let name = param.name();
            if !name.is_valid() {
                continue;
            }
            if !names.insert(name.as_str()) {
                self.errors.push((name.range, "Duplicate type parameter"));
            } else if defaulted && param.default().is_none() {
                self.errors.push((name.range, "Non-default type parameter follows default type parameter"));
            }
            defaulted = param.default().is_some();
        }
    }
}

fn diagnostic(lines: &Lines, span: TextRange, message: String) -> SyntaxError {
    SyntaxError {
        range: lines.range(span.start().to_usize(), span.end().to_usize()),
        kind: SyntaxErrorKind::Unexpected,
        expected: None,
        message,
    }
}

pub(super) fn syntax_errors(text: &str, cancel: &CancellationToken) -> StructureResult<SyntaxErrors> {
    if text.len() > ide_language::MAX_PARSE_BYTES {
        return Err(StructureError::TooLarge);
    }
    if cancel.is_cancelled() {
        return Err(StructureError::Cancelled);
    }
    let parsed = parse_unchecked_source(text, PySourceType::Python);
    if cancel.is_cancelled() {
        return Err(StructureError::Cancelled);
    }
    let mut checks = StatementChecks::default();
    checks.visit_body(&parsed.syntax().body);
    if parsed.errors().is_empty() && checks.errors.is_empty() {
        return Ok(SyntaxErrors::default());
    }
    let lines = Lines::new(text);
    let parser = parsed.errors().iter().take(MAX_SYNTAX_ERRORS).map(|e| (e.location, e.error.to_string()));
    let statements = checks.errors.iter().map(|&(range, message)| (range, message.to_owned()));
    let mut errors: Vec<_> =
        parser.chain(statements).map(|(span, message)| diagnostic(&lines, span, message)).collect();
    errors.sort_by_key(|error| error.range.start);
    let truncated = parsed.errors().len() + checks.errors.len() > MAX_SYNTAX_ERRORS;
    errors.truncate(MAX_SYNTAX_ERRORS);
    Ok(SyntaxErrors { errors, truncated })
}
