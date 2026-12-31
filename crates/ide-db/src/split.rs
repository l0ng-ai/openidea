//! Splitting SQL scripts into statements (`;`-terminated, or separated across
//! newlines when a complete statement is followed by a new top-level statement),
//! aware of string literals, quoted identifiers, comments and PostgreSQL dollar
//! quoting.
//! MySQL strings take backslash escapes (no `NO_BACKSLASH_ESCAPES`) and double
//! quotes (no `ANSI_QUOTES`), its defaults; the console's lexer.ts reads them alike.
//! Routine and trigger bodies, the mysql client's `DELIMITER` and SQL Server's
//! `GO` end statements where each dialect's own client ends them.
//! Offsets are UTF-16 code units, like everything on the IPC boundary.

use crate::DbDriver;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;

fn cancelled(cancel: Option<&CancellationToken>) -> IdeResult<()> {
    if cancel.is_some_and(CancellationToken::is_cancelled) { Err(IdeError::cancelled()) } else { Ok(()) }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SqlStatement {
    /// UTF-16 offsets of the statement text (whitespace trimmed, `;` excluded except
    /// after an Oracle PL/SQL block, whose `END;` needs it).
    pub from: u32,
    pub to: u32,
    pub text: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Code,
    Single,
    Double,
    Backtick,
    Bracket,
    LineComment,
    BlockComment,
}

/// The routine or trigger body a statement holds: what ends the statement, as its `;` may not.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Body {
    None,
    /// BEGIN … END blocks (and the CASE … END inside them) outside parentheses: psql's rule for
    /// PostgreSQL routines, also read in MySQL routines and every T-SQL statement.
    Blocks,
    /// A SQLite trigger, which only `;` END `;` ends (sqlite3_complete).
    Trigger,
    /// A SQL Server routine: the rest of its batch.
    Batch,
}

// Starts just after the opening `/*`.
fn after_nested_block_comment(mut text: &str) -> &str {
    let mut depth = 1usize;
    while let Some(at) = text.find(['/', '*']) {
        text = &text[at..];
        if let Some(rest) = text.strip_prefix("/*") {
            text = rest;
            depth += 1;
        } else if let Some(rest) = text.strip_prefix("*/") {
            text = rest;
            depth -= 1;
            if depth == 0 {
                return text;
            }
        } else {
            text = &text[1..];
        }
    }
    ""
}

/// Consume an unquoted leading word, leaving quoted identifiers and SQL literals alone.
pub(super) fn clickhouse_keyword<'a>(sql: &mut &'a str) -> Option<&'a str> {
    let mut text = *sql;
    loop {
        text = text.trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
        if let Some(comment) = text.strip_prefix('#').or_else(|| text.strip_prefix("--")) {
            text = comment.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(comment) = text.strip_prefix("/*") {
            text = after_nested_block_comment(comment);
        } else {
            break;
        }
    }
    let end = text.find(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_').unwrap_or(text.len());
    if end == 0 {
        return None;
    }
    let (keyword, rest) = text.split_at(end);
    *sql = rest;
    Some(keyword)
}

/// Every statement of `text` that contains more than whitespace and comments.
pub fn split(text: &str, driver: DbDriver) -> Vec<SqlStatement> {
    split_until(text, driver, None).expect("an uncancellable split")
}

/// [`split`] that also reads DuckDB's `$$ … $$` bodies and `E'…'` escape strings as literals, as the
/// console's lexer does. A DuckDB data source is a `DbDriver::Jdbc` source whose vendor is `duckdb`
/// (`DbDriver` has no variant of its own), so its scripts must ask for this explicitly.
pub fn split_for(text: &str, driver: DbDriver, duckdb: bool) -> Vec<SqlStatement> {
    split_until_for(text, driver, duckdb, None).expect("an uncancellable split")
}

/// [`split`], stopping when `cancel` is set.
pub fn split_until(text: &str, driver: DbDriver, cancel: Option<&CancellationToken>) -> IdeResult<Vec<SqlStatement>> {
    split_until_for(text, driver, false, cancel)
}

/// [`split_until`], with [`split_for`]'s DuckDB literals.
pub fn split_until_for(
    text: &str,
    driver: DbDriver,
    duckdb: bool,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<SqlStatement>> {
    Ok(split_with(text, driver, duckdb, ";".into(), cancel)?.0)
}

/// [`split`] with the mysql client's `delimiter` in effect at the start; also returns the one in
/// effect at the end.
fn char_at(text: &str, i: usize) -> Option<char> {
    text.get(i..)?.chars().next()
}

fn prev_char(text: &str, i: usize) -> Option<char> {
    text.get(..i)?.chars().next_back()
}

fn next_at(text: &str, i: usize) -> usize {
    char_at(text, i).map_or(i.min(text.len()), |c| i + c.len_utf8())
}

fn skip_chars(text: &str, mut i: usize, n: usize) -> usize {
    for _ in 0..n {
        i = next_at(text, i);
    }
    i
}

fn char_n(text: &str, i: usize, n: usize) -> Option<char> {
    char_at(text, skip_chars(text, i, n))
}

fn last_char_at(text: &str, i: usize, n: usize) -> usize {
    if n == 0 {
        return i;
    }
    let after = skip_chars(text, i, n);
    prev_char(text, after).map_or(i, |c| after - c.len_utf8())
}

fn boundary_at_or_after(text: &str, mut i: usize) -> usize {
    i = i.min(text.len());
    while i < text.len() && !text.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Walk `from` to `to` (byte offsets on char boundaries) and return the UTF-16 offset of `to`.
fn utf16_to(text: &str, mut from: usize, mut u16: u32, to: usize) -> u32 {
    let to = boundary_at_or_after(text, to.min(text.len()));
    while from < to {
        let c = char_at(text, from).expect("char boundary");
        u16 += c.len_utf16() as u32;
        from += c.len_utf8();
    }
    u16
}

fn split_with(
    text: &str,
    driver: DbDriver,
    duckdb: bool,
    mut delimiter: String,
    cancel: Option<&CancellationToken>,
) -> IdeResult<(Vec<SqlStatement>, String)> {
    let mysql = driver == DbDriver::Mysql;
    let clickhouse = driver == DbDriver::Clickhouse;
    // PL/SQL: `;` inside BEGIN…END / DECLARE…END blocks does not terminate a statement.
    let plsql = driver == DbDriver::Oracle;
    let snowflake = driver == DbDriver::Snowflake;
    let postgres = driver == DbDriver::Postgres;
    let sqlite = driver == DbDriver::Sqlite;
    let sql_server = driver == DbDriver::SqlServer;
    let nested_comments = clickhouse || postgres || sql_server;
    cancelled(cancel)?;

    let mut out = Vec::new();
    let mut state = State::Code;
    let mut start = 0usize;
    let mut start_u16 = 0u32;
    // Whether the current segment has anything but whitespace / comments.
    let mut has_code = false;
    let mut next_cancel = 4096usize;
    let mut i = 0usize;
    // PL/SQL block depth (BEGIN / CASE / LOOP open, END closes).
    let mut depth = 0usize;
    // Inside a top-level block's declaration section (`DECLARE … BEGIN`).
    let mut declarations = false;
    // The segment is a PL/SQL block: its closing `;` is part of the statement.
    let mut block = false;
    // `CREATE PACKAGE` / `TYPE BODY`: only `/` on its own line (or the end) ends it.
    let mut package = false;
    // The segment is a Snowflake Scripting block (`DECLARE … BEGIN … END`, `BEGIN … END`).
    let mut script = false;
    // The segment may carry a Scripting block as its body (`CREATE TASK … AS BEGIN … END`).
    let mut defines = false;
    // The open string is PostgreSQL's `E'…'`.
    let mut escape_string = false;
    let mut body = Body::None;
    // Block keywords inside parentheses (a parameter named `begin`) count for nothing.
    let mut parens = 0usize;
    // The previous `;` of a SQLite trigger.
    let mut last_semi: Option<usize> = None;
    let mut tracker = StmtTracker::default();
    let routines = postgres || mysql || sqlite || sql_server;
    // The next statement starts at `$at`, with nothing open.
    macro_rules! next_statement {
        ($at:expr) => {{
            let at = boundary_at_or_after(text, $at);
            start_u16 = utf16_to(text, start, start_u16, at);
            start = at;
            has_code = false;
            (depth, declarations, block, package, script, defines) = (0, false, false, false, false, false);
            (body, parens, last_semi) = (Body::None, 0, None);
            tracker = StmtTracker::default();
        }};
    }
    let push = |out: &mut Vec<SqlStatement>, start: usize, start_u16: u32, end: usize, has_code: bool| {
        if !has_code {
            return;
        }
        let start = start.min(text.len());
        let end = end.min(text.len());
        if start > end {
            return;
        }
        let seg = &text[start..end];
        let lead = seg.len() - seg.trim_start().len();
        let trimmed = seg.trim();
        if trimmed.is_empty() {
            return;
        }
        let from = start_u16 + utf16_to(text, start, 0, start + lead);
        let to = from + utf16_to(trimmed, 0, 0, trimmed.len());
        out.push(SqlStatement { from, to, text: trimmed.to_owned() });
    };
    while i < text.len() {
        if i >= next_cancel {
            cancelled(cancel)?;
            next_cancel = i + 4096;
        }
        let c = char_at(text, i).expect("char boundary");
        let next = char_at(text, next_at(text, i));
        // Lines the client reads itself instead of sending them.
        let command = match c {
            'G' | 'g' => sql_server,
            'D' | 'd' => mysql && !has_code,
            _ => false,
        };
        if command && state == State::Code && starts_line(text, i) {
            if let Some(end) = go_line(text, i) {
                // sqlcmd and SSMS send the batch so far.
                push(&mut out, start, start_u16, i, has_code);
                next_statement!(end);
                i = end;
                continue;
            }
            if let Some((set, end)) = delimiter_line(text, i) {
                delimiter = set;
                next_statement!(end);
                i = end;
                continue;
            }
        }
        if state == State::Code && delimiter != ";" && text[i..].starts_with(delimiter.as_str()) {
            push(&mut out, start, start_u16, i, has_code);
            i = skip_chars(text, i, delimiter.chars().count());
            next_statement!(i);
            continue;
        }
        match state {
            State::Code => match c {
                // Semicolon-free statement boundary: previous statement is complete and a new line
                // begins with a top-level statement keyword.
                _ if has_code
                    && !tracker.line_has_code
                    && tracker.split_cut.is_some()
                    && c.is_ascii_alphabetic()
                    && delimiter == ";"
                    && parens == 0
                    && depth == 0
                    && !declarations
                    && !block
                    && !package
                    && !script
                    && matches!(body, Body::None | Body::Blocks)
                    && tracker.should_split_at(text, i, driver) =>
                {
                    let cut = tracker.split_cut.unwrap();
                    push(&mut out, start, start_u16, cut, has_code);
                    next_statement!(cut);
                    continue;
                }
                _ if plsql && !has_code && c.is_alphabetic() => {
                    match plsql_unit(text, i) {
                        Unit::Sql => {}
                        Unit::Block => block = true,
                        Unit::Subprogram => (block, declarations) = (true, true),
                        Unit::Package => (block, package) = (true, true),
                    }
                    has_code = true;
                    // Re-read this character as code (it may start BEGIN / DECLARE).
                    continue;
                }
                _ if snowflake && !has_code && c.is_alphabetic() => {
                    if word_at(text, i, "DECLARE") {
                        (script, block, declarations) = (true, true, true);
                    } else if word_at(text, i, "BEGIN") {
                        // `BEGIN;`, `BEGIN TRANSACTION`… open a transaction; anything else a block.
                        let after = skip_ws(text, skip_chars(text, i, 5));
                        let transaction = char_at(text, after).is_none_or(|c| c == ';')
                            || ["TRANSACTION", "WORK", "NAME"].into_iter().any(|w| word_at(text, after, w));
                        (script, block) = (!transaction, !transaction);
                    } else {
                        defines = ["CREATE", "ALTER", "WITH", "EXECUTE"].into_iter().any(|w| word_at(text, i, w));
                    }
                    has_code = true;
                    // Re-read this character as code (it starts BEGIN / DECLARE).
                    continue;
                }
                _ if routines && !has_code && c.is_alphabetic() => {
                    body = body_of(text, i, driver);
                    has_code = true;
                    // Re-read this character as code.
                    continue;
                }
                ';' => {
                    let ends = delimiter == ";"
                        && depth == 0
                        && !declarations
                        && !package
                        && match body {
                            Body::None | Body::Blocks => true,
                            Body::Trigger => last_semi.is_some_and(|semi| only_end(text, next_at(text, semi), i)),
                            Body::Batch => false,
                        };
                    if ends {
                        push(&mut out, start, start_u16, if block { next_at(text, i) } else { i }, has_code);
                        next_statement!(next_at(text, i));
                    } else {
                        has_code = true;
                        last_semi = Some(i);
                        tracker.on_operator(parens == 0);
                    }
                }
                _ if body == Body::Blocks
                    && parens == 0
                    && ["BEGIN", "CASE", "END"].iter().any(|w| keyword_at(text, i, w)) =>
                {
                    let word_end = scan_word_end(text, i, postgres);
                    let word = &text[i..word_end];
                    i = block_keyword(text, i, driver, &mut depth);
                    has_code = true;
                    tracker.on_word(word, text, next_at(text, i), true, driver);
                }
                // PostgreSQL `E'…'` escape string; DuckDB reads it alike.
                'E' | 'e' if (postgres || duckdb) && next == Some('\'') => {
                    (state, escape_string) = (State::Single, true);
                    has_code = true;
                    tracker.on_value(parens == 0);
                    i = next_at(text, i);
                }
                // Oracle's alternative quoting, `q'[it's]'` or `nq'{…}'`: no `'` or `;` inside ends it.
                'n' | 'N' | 'q' | 'Q' if plsql => {
                    has_code = true;
                    if let Some(end) = alternative_quote_end(text, i) {
                        tracker.on_value(parens == 0);
                        i = end;
                        continue;
                    }
                    let end = scan_word_end(text, i, postgres);
                    tracker.on_word(&text[i..end], text, end, parens == 0, driver);
                    i = end;
                    continue;
                }
                '\'' => {
                    state = State::Single;
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '"' => {
                    state = State::Double;
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '`' if mysql || clickhouse || sqlite => {
                    state = State::Backtick;
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '[' if sqlite || sql_server => {
                    state = State::Bracket;
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '/' if next == Some('*') => {
                    if nested_comments {
                        let rest = after_nested_block_comment(&text[skip_chars(text, i, 2)..]);
                        i = boundary_at_or_after(text, text.len() - rest.len());
                        continue;
                    }
                    // MySQL runs the code of `/*! … */` and MariaDB that of `/*M! … */`: mysqldump's
                    // SETs and triggers are statements made of them alone.
                    if mysql
                        && (char_n(text, i, 2) == Some('!')
                            || (char_n(text, i, 2) == Some('M') && char_n(text, i, 3) == Some('!')))
                    {
                        has_code = true;
                    }
                    state = State::BlockComment;
                    i = next_at(text, i);
                }
                '/' if plsql && ends_line(text, i) && starts_line(text, i) => {
                    // SQL*Plus block terminator: `/` alone on its line ends the statement.
                    push(&mut out, start, start_u16, i, has_code);
                    while char_at(text, i).is_some_and(|c| c != '\n') {
                        i = next_at(text, i);
                    }
                    next_statement!(next_at(text, i));
                }
                // MySQL reads `5--1` as a subtraction.
                '-' if next == Some('-') && (!mysql || mysql_dash_comment(char_n(text, i, 2))) => {
                    state = State::LineComment;
                    i = next_at(text, i);
                }
                '#' if mysql || clickhouse => state = State::LineComment,
                // The `//` of `file://…` (PUT, GET) or another URL is not a comment.
                '/' if snowflake && next == Some('/') && prev_char(text, i) == Some(':') => {
                    has_code = true;
                    tracker.on_operator(parens == 0);
                    i = next_at(text, i);
                }
                '/' if snowflake && next == Some('/') => {
                    state = State::LineComment;
                    i = next_at(text, i);
                }
                '$' if postgres || snowflake || duckdb => {
                    // `$tag$ … $tag$` (tag may be empty); `$1` parameters are not quotes.
                    let rest = &text[i..];
                    let tag_len = rest[1..].find('$').filter(|&n| {
                        rest[1..1 + n].chars().all(|c| c.is_alphanumeric() || c == '_')
                            && !rest[1..1 + n].starts_with(|c: char| c.is_ascii_digit())
                    });
                    has_code = true;
                    if let Some(n) = tag_len {
                        let tag = &rest[..n + 2];
                        let body_start = i + tag.len();
                        let close = text[body_start..].find(tag).map_or(text.len(), |p| body_start + p + tag.len());
                        tracker.on_value(parens == 0);
                        i = boundary_at_or_after(text, close);
                        continue;
                    }
                    tracker.on_operator(parens == 0);
                }
                // An unquoted body: `… AS BEGIN … END`, `… AS DECLARE … BEGIN … END`, an alert's
                // `THEN BEGIN … END`. A column named `begin` is followed by `,`, `)`, `;` or FROM.
                _ if defines && !script && depth == 0 && scripting_body(text, i) => {
                    script = true;
                    let body_at = skip_ws(text, skip_chars(text, i, if word_at(text, i, "AS") { 2 } else { 4 }));
                    declarations = word_at(text, body_at, "DECLARE");
                    tracker.on_code();
                    i = body_at;
                    continue;
                }
                _ if script && word_at(text, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                    tracker.on_code();
                    i = last_char_at(text, i, 5);
                }
                _ if script && word_at(text, i, "CASE") => {
                    depth += 1;
                    tracker.on_code();
                    i = last_char_at(text, i, 4);
                }
                _ if script && word_at(text, i, "END") => {
                    // `END IF` / `FOR` / `WHILE` / `LOOP` / `REPEAT` close statements that opened no
                    // block; `END` and `END CASE` close what BEGIN and CASE opened.
                    let after = skip_ws(text, skip_chars(text, i, 3));
                    let closing =
                        ["IF", "FOR", "WHILE", "LOOP", "REPEAT", "CASE"].into_iter().find(|w| word_at(text, after, w));
                    if matches!(closing, None | Some("CASE")) && depth > 0 {
                        depth -= 1;
                    }
                    tracker.on_code();
                    i = closing.map_or(last_char_at(text, i, 3), |w| last_char_at(text, after, w.len()));
                }
                _ if plsql && word_at(text, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                    has_code = true;
                    tracker.on_code();
                    i = last_char_at(text, i, 5);
                }
                _ if plsql && word_at(text, i, "CASE") => {
                    depth += 1;
                    has_code = true;
                    tracker.on_word("CASE", text, skip_chars(text, i, 4), parens == 0, driver);
                    i = last_char_at(text, i, 4);
                }
                _ if plsql && word_at(text, i, "LOOP") => {
                    depth += 1;
                    has_code = true;
                    tracker.on_code();
                    i = last_char_at(text, i, 4);
                }
                // `DECLARE … BEGIN … END;` is one block: the declarations of a top-level block
                // end at BEGIN, so their `;` must not split it.
                _ if plsql && word_at(text, i, "DECLARE") => {
                    if depth == 0 {
                        declarations = true;
                    }
                    has_code = true;
                    tracker.on_code();
                    i = last_char_at(text, i, 7);
                }
                _ if plsql && word_at(text, i, "END") => {
                    // `END IF` closes an IF (which never opened a block); END LOOP / END CASE
                    // close the block their keyword opened. Other ENDs close a block.
                    let after = skip_ws(text, skip_chars(text, i, 3));
                    let closing = ["LOOP", "CASE", "IF"].into_iter().find(|w| word_at(text, after, w));
                    if closing != Some("IF") && depth > 0 {
                        depth -= 1;
                    }
                    i = closing.map_or(last_char_at(text, i, 3), |w| last_char_at(text, after, w.len()));
                    has_code = true;
                    tracker.on_word("END", text, next_at(text, i), parens == 0, driver);
                }
                '(' => {
                    if parens == 0 {
                        tracker.on_open_paren(text, next_at(text, i), driver);
                    } else {
                        tracker.on_code();
                    }
                    parens += 1;
                    has_code = true;
                }
                ')' => {
                    parens = parens.saturating_sub(1);
                    if parens == 0 {
                        tracker.on_close_paren();
                    } else {
                        tracker.on_code();
                    }
                    has_code = true;
                }
                ']' => {
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '*' => {
                    has_code = true;
                    tracker.on_star(parens == 0);
                }
                '.' => {
                    has_code = true;
                    tracker.on_dot(parens == 0);
                }
                '=' => {
                    has_code = true;
                    tracker.on_equals(parens == 0);
                }
                c if c.is_alphabetic() || c == '_' => {
                    let end = scan_word_end_until(text, i, postgres, cancel)?;
                    has_code = true;
                    tracker.on_word(&text[i..end], text, end, parens == 0, driver);
                    i = end;
                    continue;
                }
                c if c.is_ascii_digit() => {
                    let mut end = next_at(text, i);
                    let mut step = 0usize;
                    while char_at(text, end).is_some_and(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.')) {
                        step += 1;
                        if step.is_multiple_of(4096) {
                            cancelled(cancel)?;
                        }
                        end = next_at(text, end);
                    }
                    has_code = true;
                    tracker.on_value(parens == 0);
                    i = end;
                    continue;
                }
                '?' => {
                    has_code = true;
                    tracker.on_value(parens == 0);
                }
                '\n' => {
                    tracker.on_newline(next_at(text, i));
                }
                c if !c.is_whitespace() => {
                    has_code = true;
                    tracker.on_operator(parens == 0);
                }
                _ => {}
            },
            State::Single => {
                if (mysql || clickhouse || snowflake || escape_string) && c == '\\' {
                    i = next_at(text, i);
                } else if c == '\'' {
                    if next == Some('\'') {
                        i = next_at(text, i);
                    } else {
                        (state, escape_string) = (State::Code, false);
                    }
                }
            }
            State::Double => {
                if (mysql || clickhouse) && c == '\\' {
                    i = next_at(text, i);
                } else if c == '"' {
                    if next == Some('"') {
                        i = next_at(text, i);
                    } else {
                        state = State::Code;
                    }
                }
            }
            State::Backtick => {
                if clickhouse && (c == '\\' || (c == '`' && next == Some('`'))) {
                    i = next_at(text, i);
                } else if c == '`' {
                    state = State::Code;
                }
            }
            State::Bracket => {
                if sql_server && c == ']' && next == Some(']') {
                    i = next_at(text, i);
                } else if c == ']' {
                    state = State::Code;
                }
            }
            State::LineComment => {
                // PostgreSQL ends a `--` comment at `\r` as well as `\n` (`scan.l`:
                // `non_newline [^\n\r]`); MySQL and SQLite read a bare `\r` as comment text.
                if c == '\n' {
                    state = State::Code;
                    tracker.on_newline(next_at(text, i));
                } else if postgres && c == '\r' {
                    state = State::Code;
                    if next != Some('\n') {
                        tracker.on_newline(next_at(text, i));
                    }
                }
            }
            State::BlockComment => {
                if c == '*' && next == Some('/') {
                    state = State::Code;
                    i = next_at(text, i);
                }
            }
        }
        i = next_at(text, i);
    }
    cancelled(cancel)?;
    push(&mut out, start, start_u16, text.len(), has_code);
    Ok((out, delimiter))
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum LastToken {
    #[default]
    None,
    Value,
    Operator,
    Dangling,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum StmtKind {
    #[default]
    Unknown,
    Select,
    With,
    Insert,
    Update,
    Delete,
    Merge,
    Explain,
    Create,
    Alter,
    Transaction,
    Grant,
    Load,
    Vacuum,
    Conditional,
    DeclareSql,
    NoImplicit,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum CreateTarget {
    #[default]
    None,
    Table,
    View,
    Index,
    Type,
    Schema,
    Simple,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AlterTarget {
    NoImplicit,
    Nameless,
    DefaultPrivileges,
    Membership,
    Named,
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum UpsertKind {
    #[default]
    None,
    MysqlDuplicateKey,
    ConflictDo,
}

#[derive(Default)]
struct StmtTracker {
    kind: StmtKind,
    last: LastToken,
    has_body: bool,
    create_target: CreateTarget,
    create_saw_as: bool,
    in_create_schema: bool,
    is_revoke: bool,
    is_set_or_pragma: bool,
    other_awaits_target: bool,
    other_can_embed_stmt: bool,
    from_first: bool,
    insert_multi_table: bool,
    insert_expect_table: bool,
    alter_expect_object: bool,
    alter_expect_name: bool,
    alter_default_privileges: bool,
    alter_is_membership: bool,
    load_saw_into_table: bool,
    load_saw_set: bool,
    vacuum_saw_target: bool,
    prev_was_for: bool,
    prev_was_default: bool,
    prev_was_on: bool,
    prev_was_on_duplicate: bool,
    prev_was_then: bool,
    prev_was_equals: bool,
    prev_was_to: bool,
    prev_was_dot: bool,
    prev_was_from_or_join: bool,
    prev_was_character: bool,
    prev_was_returning_or_unlisten: bool,
    after_set_op: bool,
    expect_upsert_update: UpsertKind,
    expect_set: bool,
    expr_case_depth: usize,
    line_has_code: bool,
    split_cut: Option<usize>,
}

impl StmtTracker {
    fn on_code(&mut self) {
        self.line_has_code = true;
        self.split_cut = None;
    }

    fn on_newline(&mut self, after_newline: usize) {
        if self.line_has_code {
            self.split_cut = Some(after_newline);
            self.line_has_code = false;
        }
    }

    fn clear_word_flags(&mut self) {
        self.prev_was_for = false;
        self.prev_was_default = false;
        self.prev_was_on = false;
        self.prev_was_on_duplicate = false;
        self.prev_was_then = false;
        self.prev_was_equals = false;
        self.prev_was_to = false;
        self.prev_was_dot = false;
        self.prev_was_from_or_join = false;
        self.prev_was_character = false;
        self.prev_was_returning_or_unlisten = false;
    }

    fn on_value(&mut self, top_level: bool) {
        self.on_code();
        if !top_level {
            return;
        }
        self.clear_word_flags();
        self.last = LastToken::Value;
        match self.kind {
            StmtKind::Select | StmtKind::Delete | StmtKind::Other | StmtKind::Transaction => self.has_body = true,
            StmtKind::Insert if self.insert_expect_table => self.insert_expect_table = false,
            StmtKind::Create if matches!(self.create_target, CreateTarget::Simple | CreateTarget::Schema) => {
                self.has_body = true;
            }
            StmtKind::Alter if self.alter_expect_name => self.alter_expect_name = false,
            StmtKind::Load if self.load_saw_into_table => self.has_body = true,
            StmtKind::Vacuum => self.vacuum_saw_target = true,
            _ => {}
        }
    }

    fn on_operator(&mut self, top_level: bool) {
        self.on_code();
        if !top_level {
            return;
        }
        self.clear_word_flags();
        self.last = LastToken::Operator;
    }

    fn on_equals(&mut self, top_level: bool) {
        self.on_code();
        if !top_level {
            return;
        }
        self.clear_word_flags();
        self.prev_was_equals = true;
        self.last = LastToken::Operator;
    }

    fn on_dot(&mut self, top_level: bool) {
        self.on_code();
        if !top_level {
            return;
        }
        self.clear_word_flags();
        self.prev_was_dot = true;
        self.last = LastToken::Operator;
    }

    fn on_star(&mut self, top_level: bool) {
        self.on_code();
        if !top_level {
            return;
        }
        let complete = self.prev_was_returning_or_unlisten || self.prev_was_dot;
        self.clear_word_flags();
        if complete {
            self.last = LastToken::Value;
            if matches!(self.kind, StmtKind::Select | StmtKind::Other) {
                self.has_body = true;
            }
        } else {
            self.last = LastToken::Operator;
        }
    }

    fn on_open_paren(&mut self, text: &str, after_paren: usize, driver: DbDriver) {
        self.on_code();
        self.clear_word_flags();
        self.after_set_op = false;
        if self.kind == StmtKind::Unknown && self.last == LastToken::None {
            let mut pos = skip_ws_and_comments(text, after_paren, driver);
            while char_at(text, pos) == Some('(') {
                pos = skip_ws_and_comments(text, next_at(text, pos), driver);
            }
            if next_word_after(text, pos, driver)
                .is_some_and(|(w, _)| matches_any_ci(w, &["SELECT", "WITH", "VALUES", "TABLE"]))
            {
                self.kind = StmtKind::Select;
                self.has_body = true;
            }
            return;
        }
        match self.kind {
            StmtKind::Select => self.has_body = true,
            StmtKind::Create
                if self.create_saw_as
                    || matches!(self.create_target, CreateTarget::Table | CreateTarget::Index | CreateTarget::Type) =>
            {
                self.has_body = true;
            }
            _ => {}
        }
    }

    fn on_close_paren(&mut self) {
        self.on_code();
        self.clear_word_flags();
        self.last = LastToken::Value;
        if matches!(self.kind, StmtKind::Select | StmtKind::Other) {
            self.has_body = true;
        }
    }

    fn is_complete(&self) -> bool {
        if matches!(self.kind, StmtKind::Unknown | StmtKind::NoImplicit | StmtKind::Conditional | StmtKind::DeclareSql)
        {
            return false;
        }
        if !self.has_body
            || self.last != LastToken::Value
            || self.expr_case_depth > 0
            || self.after_set_op
            || self.expect_upsert_update != UpsertKind::None
            || self.expect_set
        {
            return false;
        }
        true
    }

    fn should_split_at(&self, text: &str, i: usize, driver: DbDriver) -> bool {
        if !self.is_complete() {
            return false;
        }
        let end = scan_word_end(text, i, driver == DbDriver::Postgres);
        let word = &text[i..end];
        self.starts_new_statement(word, text, end, driver)
    }

    fn starts_new_statement(&self, word: &str, text: &str, after: usize, driver: DbDriver) -> bool {
        let mut buf = [0u8; 24];
        let Some(upper) = ascii_upper(word, &mut buf) else {
            return false;
        };
        match upper {
            "SELECT" => {
                if self.from_first || !has_statement_argument(text, after, driver) {
                    return false;
                }
                // MySQL allows `CREATE TABLE t (cols) [options] SELECT …` without `AS`.
                if driver == DbDriver::Mysql
                    && self.kind == StmtKind::Create
                    && self.create_target == CreateTarget::Table
                {
                    return false;
                }
                true
            }
            "WITH" => is_cte_with(text, after, driver),
            "VALUES" => {
                !matches!(self.kind, StmtKind::Insert | StmtKind::Merge)
                    && char_at(text, skip_ws_and_comments(text, after, driver)) == Some('(')
            }
            "INSERT" | "MERGE" => has_statement_argument(text, after, driver),
            "UPDATE" => {
                if !has_statement_argument(text, after, driver) {
                    return false;
                }
                // Oracle `ALTER TABLE … DROP/MOVE/SPLIT/TRUNCATE PARTITION … UPDATE [GLOBAL] INDEXES`.
                if self.kind == StmtKind::Alter
                    && let Some((w, end)) = next_word_after(text, after, driver)
                    && (w.eq_ignore_ascii_case("INDEXES")
                        || (w.eq_ignore_ascii_case("GLOBAL")
                            && next_word_after(text, end, driver)
                                .is_some_and(|(n, _)| n.eq_ignore_ascii_case("INDEXES"))))
                {
                    return false;
                }
                true
            }
            "DELETE" => {
                // `DELETE WHERE …` (Oracle MERGE / ClickHouse ALTER) and `DELETE ROWS` (ON COMMIT) are never standalone.
                has_statement_argument(text, after, driver)
                    && !next_word_after(text, after, driver).is_some_and(|(w, _)| matches_any_ci(w, &["WHERE", "ROWS"]))
            }
            "REPLACE" => {
                let next_pos = skip_ws_and_comments(text, after, driver);
                if char_at(text, next_pos) == Some('(') {
                    return false;
                }
                next_word_after(text, after, driver).is_some_and(|(w, _)| {
                    matches_any_ci(w, &["INTO", "LOW_PRIORITY", "DELAYED"]) || !is_dangling_keyword(w)
                }) || matches!(char_at(text, next_pos), Some('"' | '`' | '['))
            }
            "CREATE" | "GRANT" => !self.in_create_schema && has_statement_argument(text, after, driver),
            "REVOKE" => {
                has_statement_argument(text, after, driver)
                    && !(self.kind == StmtKind::Grant
                        && next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("CURRENT")))
            }
            "ALTER" => {
                let Some((mut next, mut pos)) = next_word_after(text, after, driver) else { return false };
                while matches_any_ci(next, &["ONLINE", "OFFLINE", "IGNORE"]) {
                    let Some((w, p)) = next_word_after(text, pos, driver) else { return false };
                    (next, pos) = (w, p);
                }
                if next.eq_ignore_ascii_case("DEFAULT") {
                    return next_word_after(text, pos, driver)
                        .is_some_and(|(w, _)| w.eq_ignore_ascii_case("PRIVILEGES"));
                }
                is_alter_object(next)
            }
            "DROP" => {
                let Some((mut next, mut pos)) = next_word_after(text, after, driver) else { return false };
                while matches_any_ci(
                    next,
                    &[
                        "TEMPORARY",
                        "TEMP",
                        "MATERIALIZED",
                        "FOREIGN",
                        "EXTERNAL",
                        "DYNAMIC",
                        "PUBLIC",
                        "GLOBAL",
                        "LOCAL",
                        "SHARED",
                        "UNIQUE",
                        "PRIVATE",
                        "SECURE",
                        "TRANSIENT",
                        "VOLATILE",
                        "VIRTUAL",
                    ],
                ) {
                    let Some((w, p)) = next_word_after(text, pos, driver) else { return false };
                    (next, pos) = (w, p);
                }
                if !is_drop_object(next) {
                    return false;
                }
                if self.kind == StmtKind::Alter {
                    if matches_any_ci(
                        next,
                        &[
                            "INDEX",
                            "KEY",
                            "POLICY",
                            "RULE",
                            "TRIGGER",
                            "CONSTRAINT",
                            "COLUMN",
                            "PARTITION",
                            "STATISTICS",
                            "MASKING",
                            "ROW",
                        ],
                    ) {
                        return false;
                    }
                    if self.alter_is_membership
                        && matches_any_ci(
                            next,
                            &["TABLE", "TABLES", "SCHEMA", "USER", "ROLE", "VIEW", "FUNCTION", "SEQUENCE"],
                        )
                    {
                        return false;
                    }
                }
                true
            }
            "TRUNCATE" => {
                has_statement_argument(text, after, driver)
                    && !next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("PARTITION"))
            }
            "RENAME" => next_word_after(text, after, driver)
                .is_some_and(|(w, _)| matches_any_ci(w, &["TABLE", "TABLES", "DATABASE", "VIEW", "DICTIONARY"])),
            "COMMENT" => next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("ON")),
            "USE" => {
                has_non_clause_argument(text, after, driver)
                    && !next_word_after(text, after, driver).is_some_and(|(w, _)| matches_any_ci(w, &["INDEX", "KEY"]))
            }
            "DESC" => {
                let same_line = skip_same_line_ws(text, after);
                let Some(ch) = char_at(text, same_line) else { return false };
                if matches!(ch, '"' | '`' | '[') {
                    return true;
                }
                if ch.is_alphabetic() || ch == '_' {
                    let end = scan_word_end(text, same_line, driver == DbDriver::Postgres);
                    return !is_clause_after_order_by(&text[same_line..end]);
                }
                false
            }
            "SET" => {
                if !has_non_clause_argument(text, after, driver)
                    || matches!(self.kind, StmtKind::Alter | StmtKind::Merge)
                {
                    return false;
                }
                if self.kind == StmtKind::Load && !self.load_saw_set {
                    return false;
                }
                if let Some((next, next_end)) = next_word_after(text, after, driver) {
                    if next.eq_ignore_ascii_case("NULL") {
                        return false;
                    }
                    if next.eq_ignore_ascii_case("DEFAULT")
                        && !next_word_after(text, next_end, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("ROLE"))
                    {
                        return false;
                    }
                }
                true
            }
            "BEGIN" => {
                !next_word_after(text, after, driver).is_some_and(|(w, _)| matches_any_ci(w, &["CATCH", "ATOMIC"]))
            }
            "START" => next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("TRANSACTION")),
            "END" => {
                next_word_after(text, after, driver).is_some_and(|(w, _)| matches_any_ci(w, &["TRANSACTION", "WORK"]))
            }
            "COMMIT" | "ROLLBACK" | "VACUUM" | "REINDEX" => true,
            "RELEASE" => next_word_after(text, after, driver)
                .is_some_and(|(w, _)| w.eq_ignore_ascii_case("SAVEPOINT") || !is_dangling_keyword(w)),
            "EXECUTE" => {
                has_statement_argument(text, after, driver)
                    && !next_word_after(text, after, driver)
                        .is_some_and(|(w, _)| matches_any_ci(w, &["FUNCTION", "PROCEDURE"]))
            }
            "ANALYZE" | "ANALYSE" => {
                if self.kind == StmtKind::Alter || (self.kind == StmtKind::Vacuum && !self.vacuum_saw_target) {
                    return false;
                }
                !next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("PARTITION"))
            }
            "ATTACH" | "DETACH" => {
                self.kind != StmtKind::Alter
                    && has_statement_argument(text, after, driver)
                    && !next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("PARTITION"))
            }
            "RESET" => self.kind != StmtKind::Alter && has_statement_argument(text, after, driver),
            "REFRESH" => next_word_after(text, after, driver).is_some_and(|(w, _)| {
                matches_any_ci(w, &["MATERIALIZED", "DYNAMIC", "TABLE", "VIEW", "PIPE", "STAGE", "EXTERNAL", "ICEBERG"])
            }),
            "LOCK" => {
                next_word_after(text, after, driver).is_some_and(|(w, _)| matches_any_ci(w, &["TABLE", "TABLES"]))
            }
            "UNLOCK" => next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("TABLES")),
            "OPTIMIZE" | "REPAIR" | "CHECK" => {
                self.kind != StmtKind::Alter
                    && next_word_after(text, after, driver)
                        .is_some_and(|(w, _)| matches_any_ci(w, &["TABLE", "TABLES"]))
            }
            "LOAD" => {
                let next_pos = skip_ws_and_comments(text, after, driver);
                char_at(text, next_pos) == Some('\'')
                    || next_word_after(text, after, driver)
                        .is_some_and(|(w, _)| matches_any_ci(w, &["DATA", "XML", "EXTENSION", "INDEX"]))
            }
            "COPY" => {
                has_statement_argument(text, after, driver)
                    && !next_word_after(text, after, driver)
                        .is_some_and(|(w, _)| matches_any_ci(w, &["GRANTS", "CURRENT"]))
            }
            "DO" => {
                let next_pos = skip_ws_and_comments(text, after, driver);
                matches!(char_at(text, next_pos), Some('$' | '\''))
                    || next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("LANGUAGE"))
            }
            "DECLARE" => {
                let next_pos = skip_ws_and_comments(text, after, driver);
                matches!(char_at(text, next_pos), Some('@' | '"' | '`' | '['))
                    || next_word_after(text, after, driver).is_some()
            }
            "IF" => {
                if driver != DbDriver::SqlServer || !has_statement_argument(text, after, driver) {
                    return false;
                }
                // `ALTER TABLE t DROP COLUMN\nIF EXISTS col`: `IF EXISTS <ident>` (not `IF EXISTS (`) is a clause.
                if self.kind == StmtKind::Alter
                    && let Some((w, end)) = next_word_after(text, after, driver)
                    && w.eq_ignore_ascii_case("EXISTS")
                {
                    let after_exists = skip_ws_and_comments(text, end, driver);
                    if char_at(text, after_exists) != Some('(') {
                        return false;
                    }
                }
                true
            }
            "WHILE" => driver == DbDriver::SqlServer && has_statement_argument(text, after, driver),
            "EXPLAIN" | "SHOW" | "DESCRIBE" | "SAVEPOINT" | "CALL" | "EXEC" | "PRAGMA" | "FLUSH" | "KILL"
            | "PREPARE" | "DEALLOCATE" | "LISTEN" | "NOTIFY" | "UNLISTEN" | "DISCARD" | "UNDROP" => {
                has_non_clause_argument(text, after, driver)
            }
            _ => false,
        }
    }

    fn on_word(&mut self, word: &str, text: &str, after: usize, top_level: bool, driver: DbDriver) {
        self.on_code();
        if !top_level {
            return;
        }

        // First top-level word sets the statement kind.
        if self.kind == StmtKind::Unknown && self.last == LastToken::None {
            self.start_statement(word, text, after, driver);
            return;
        }

        let was_dot = self.prev_was_dot;
        let was_from_or_join = self.prev_was_from_or_join;
        let was_for = self.prev_was_for;
        let was_default = self.prev_was_default;
        let was_on = self.prev_was_on;
        let was_on_dup = self.prev_was_on_duplicate;
        let was_then = self.prev_was_then;
        let was_equals = self.prev_was_equals;
        let was_to = self.prev_was_to;
        let was_character = self.prev_was_character;
        self.clear_word_flags();

        // A qualified identifier (`schema.set`, `app.login`, `t.end`, `a.minus`) is never a SQL keyword.
        if was_dot {
            self.last = LastToken::Value;
            if matches!(self.kind, StmtKind::Select | StmtKind::Delete | StmtKind::Other | StmtKind::Transaction) {
                self.has_body = true;
            }
            return;
        }

        // Table name immediately after `FROM` / `JOIN` (e.g. `FROM merge`, `FROM delete`).
        if was_from_or_join {
            if matches_any_ci(word, &["LATERAL", "ONLY"]) {
                self.prev_was_from_or_join = true;
                self.last = LastToken::Dangling;
                return;
            }
            self.last = LastToken::Value;
            if matches!(self.kind, StmtKind::Select | StmtKind::Delete) {
                self.has_body = true;
            }
            return;
        }

        // CASE … END expression tracking outside blocks/parens.
        if word.eq_ignore_ascii_case("CASE") {
            self.expr_case_depth += 1;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("END") {
            self.expr_case_depth = self.expr_case_depth.saturating_sub(1);
            self.last = LastToken::Value;
            if self.kind == StmtKind::Select {
                self.has_body = true;
            }
            return;
        }

        // ClickHouse `INSERT INTO t FORMAT <non-Values>` carries raw unquoted rows until `;`/EOF.
        if driver == DbDriver::Clickhouse && self.kind == StmtKind::Insert && word.eq_ignore_ascii_case("FORMAT") {
            self.has_body = true;
            if !next_word_after(text, after, driver).is_some_and(|(w, _)| w.eq_ignore_ascii_case("VALUES")) {
                self.kind = StmtKind::NoImplicit;
            }
            self.last = LastToken::Dangling;
            return;
        }

        // `EXPLAIN ... <target statement>` transitions to the target statement's kind.
        if self.kind == StmtKind::Explain && is_explain_target(word) {
            self.start_statement(word, text, after, driver);
            return;
        }

        // `WITH cte AS (...) <main query/DML>` transitions to the main statement's kind,
        // unless `word` is itself a CTE name (`WITH delete AS (…)` / `WITH merge AS (…)`).
        if self.kind == StmtKind::With
            && matches_any_ci(word, &["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "VALUES", "TABLE"])
            && !is_cte_name_followed_by_as(text, after, driver)
        {
            self.start_statement(word, text, after, driver);
            return;
        }

        // MySQL `CREATE TABLE (cols) SELECT`, `CREATE TABLE/VIEW … AS SELECT/WITH`, `PREPARE … AS <stmt>`, `DECLARE … FOR SELECT`.
        if self.kind == StmtKind::Create
            && self.create_target == CreateTarget::Table
            && driver == DbDriver::Mysql
            && word.eq_ignore_ascii_case("SELECT")
        {
            self.start_statement(word, text, after, driver);
            return;
        }
        if self.last == LastToken::Dangling
            && ((self.kind == StmtKind::Create
                && matches!(self.create_target, CreateTarget::Table | CreateTarget::View)
                && matches_any_ci(word, &["SELECT", "WITH"]))
                || (self.kind == StmtKind::Other
                    && self.other_can_embed_stmt
                    && matches_any_ci(
                        word,
                        &["SELECT", "WITH", "INSERT", "REPLACE", "UPDATE", "DELETE", "MERGE", "VALUES", "TABLE"],
                    )))
            && (!word.eq_ignore_ascii_case("WITH") || is_cte_with(text, after, driver))
        {
            self.start_statement(word, text, after, driver);
            return;
        }

        // `FROM`-first query (DuckDB): seeing `SELECT` transitions into a normal `SELECT`.
        if self.from_first && word.eq_ignore_ascii_case("SELECT") {
            self.from_first = false;
            self.has_body = false;
            self.last = LastToken::Dangling;
            return;
        }

        // Set operations (`UNION [ALL|DISTINCT|BY NAME]`, `INTERSECT`, `EXCEPT`, `MINUS`).
        if matches_any_ci(word, &["UNION", "INTERSECT", "EXCEPT", "MINUS"]) {
            self.after_set_op = true;
            self.last = LastToken::Dangling;
            return;
        }
        if self.after_set_op {
            if matches_any_ci(word, &["ALL", "DISTINCT", "CORRESPONDING", "BY", "NAME"]) {
                self.last = LastToken::Dangling;
                return;
            }
            self.after_set_op = false;
            if word.eq_ignore_ascii_case("WITH") && is_cte_with(text, after, driver) {
                self.kind = StmtKind::With;
                self.has_body = false;
                self.last = LastToken::Dangling;
                return;
            }
            if matches_any_ci(word, &["SELECT", "VALUES", "TABLE"]) {
                self.last = LastToken::Dangling;
                return;
            }
        }

        // Shared upsert completion (applies even after `INSERT ... WITH ... SELECT` transitioned `kind` to `Select`).
        if self.expect_upsert_update != UpsertKind::None {
            let upsert = self.expect_upsert_update;
            self.expect_upsert_update = UpsertKind::None;
            if word.eq_ignore_ascii_case("NOTHING") {
                self.last = LastToken::Value;
                return;
            }
            if word.eq_ignore_ascii_case("UPDATE") {
                if upsert == UpsertKind::ConflictDo {
                    self.expect_set = true;
                }
                self.last = LastToken::Dangling;
                return;
            }
        }
        if self.expect_set && word.eq_ignore_ascii_case("SET") {
            self.expect_set = false;
            self.last = LastToken::Dangling;
            return;
        }

        // `ON`, `DUPLICATE KEY`, `CHARACTER`, `FOR [NO KEY] UPDATE / SHARE`, `DEFAULT`, `THEN`, `TO`, `RETURNING`.
        if matches_any_ci(word, &["FROM", "JOIN", "STRAIGHT_JOIN", "APPLY"])
            && matches!(
                self.kind,
                StmtKind::Select | StmtKind::Update | StmtKind::Delete | StmtKind::Insert | StmtKind::Merge
            )
        {
            self.prev_was_from_or_join = true;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("CHARACTER") {
            self.prev_was_character = true;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("ON") {
            if was_equals || was_to || self.is_set_or_pragma {
                self.last = LastToken::Value;
                if matches!(self.kind, StmtKind::Select | StmtKind::Other) {
                    self.has_body = true;
                }
            } else {
                self.prev_was_on = true;
                self.last = LastToken::Dangling;
            }
            return;
        }
        if was_on && word.eq_ignore_ascii_case("DUPLICATE") {
            self.prev_was_on_duplicate = true;
            self.last = LastToken::Dangling;
            return;
        }
        if was_on_dup && word.eq_ignore_ascii_case("KEY") {
            self.expect_upsert_update = UpsertKind::MysqlDuplicateKey;
            self.last = LastToken::Dangling;
            return;
        }
        if was_on && self.kind == StmtKind::Alter && word.eq_ignore_ascii_case("CLUSTER") {
            // ClickHouse `ALTER TABLE t ON CLUSTER prod …` names the cluster, not an ALTER action.
            self.alter_expect_name = true;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("FOR") {
            self.prev_was_for = true;
            self.last = LastToken::Dangling;
            return;
        }
        if matches!(self.kind, StmtKind::Select | StmtKind::Insert) && self.has_body && was_for {
            if matches_any_ci(word, &["UPDATE", "SHARE"]) {
                self.last = LastToken::Value;
                return;
            }
            if matches_any_ci(word, &["NO", "KEY"]) {
                self.prev_was_for = true;
                self.last = LastToken::Dangling;
                return;
            }
        }
        if word.eq_ignore_ascii_case("DEFAULT") {
            self.prev_was_default = true;
            self.last =
                if self.kind == StmtKind::Insert && !self.has_body { LastToken::Dangling } else { LastToken::Value };
            return;
        }
        if word.eq_ignore_ascii_case("THEN") {
            self.prev_was_then = true;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("RETURNING") {
            self.prev_was_returning_or_unlisten = true;
            self.last = LastToken::Dangling;
            return;
        }
        if word.eq_ignore_ascii_case("TO") {
            self.prev_was_to = true;
            if self.kind == StmtKind::Grant && !self.is_revoke && !self.has_body {
                self.has_body = true;
            }
            self.last = LastToken::Dangling;
            return;
        }

        // Per-statement-kind body/completeness progression.
        match self.kind {
            StmtKind::Insert => {
                if !self.has_body {
                    if self.insert_expect_table {
                        // Target table name right after `INTO` (even if named `value`, `set`, etc.).
                        self.insert_expect_table = false;
                        self.last = LastToken::Value;
                        return;
                    }
                    if word.eq_ignore_ascii_case("INTO") {
                        self.insert_expect_table = true;
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if matches_any_ci(
                        word,
                        &["OVERWRITE", "LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY", "IGNORE", "OR", "ABORT", "FAIL"],
                    ) {
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if matches_any_ci(word, &["ALL", "FIRST"]) && self.last == LastToken::Dangling {
                        self.insert_multi_table = true;
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if was_default && word.eq_ignore_ascii_case("VALUES") && !self.insert_multi_table {
                        self.has_body = true;
                        self.last = LastToken::Value;
                        return;
                    }
                    if word.eq_ignore_ascii_case("WITH") && is_cte_with(text, after, driver) {
                        self.kind = StmtKind::With;
                        self.has_body = false;
                        self.insert_multi_table = false;
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if self.insert_multi_table {
                        if word.eq_ignore_ascii_case("SELECT") {
                            self.insert_multi_table = false;
                            self.has_body = true;
                            self.last = LastToken::Dangling;
                            return;
                        }
                    } else if matches_any_ci(word, &["VALUES", "VALUE", "SELECT", "TABLE", "SET", "EXEC", "EXECUTE"]) {
                        self.has_body = true;
                        self.last = LastToken::Dangling;
                        return;
                    }
                } else if word.eq_ignore_ascii_case("DO") {
                    self.expect_upsert_update = UpsertKind::ConflictDo;
                    self.last = LastToken::Dangling;
                    return;
                }
            }
            StmtKind::Select if word.eq_ignore_ascii_case("DO") => {
                self.expect_upsert_update = UpsertKind::ConflictDo;
                self.last = LastToken::Dangling;
                return;
            }
            StmtKind::Update => {
                if !self.has_body && word.eq_ignore_ascii_case("SET") {
                    self.has_body = true;
                    self.last = LastToken::Dangling;
                    return;
                }
            }
            StmtKind::Merge => {
                if word.eq_ignore_ascii_case("WHEN") {
                    self.has_body = true;
                    self.last = LastToken::Dangling;
                    return;
                }
                if was_then {
                    if word.eq_ignore_ascii_case("DELETE") {
                        self.last = LastToken::Value;
                        return;
                    }
                    if word.eq_ignore_ascii_case("UPDATE") {
                        self.expect_set = true;
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if word.eq_ignore_ascii_case("INSERT") {
                        self.last = LastToken::Dangling;
                        return;
                    }
                }
                if was_default && word.eq_ignore_ascii_case("VALUES") {
                    self.last = LastToken::Value;
                    return;
                }
            }
            StmtKind::Create => {
                if word.eq_ignore_ascii_case("AS") {
                    self.create_saw_as = true;
                    self.last = LastToken::Dangling;
                    return;
                }
                if self.create_target == CreateTarget::Table
                    && matches_any_ci(word, &["LIKE", "OF", "PARTITION", "CLONE"])
                {
                    self.has_body = true;
                    self.last = LastToken::Dangling;
                    return;
                }
                if matches!(self.create_target, CreateTarget::Simple | CreateTarget::Schema)
                    && !is_create_modifier_or_object(word)
                    && !is_dangling_keyword(word)
                {
                    self.has_body = true;
                    self.last = LastToken::Value;
                    return;
                }
            }
            StmtKind::Alter => {
                if self.alter_default_privileges && matches_any_ci(word, &["GRANT", "REVOKE"]) {
                    self.start_statement(word, text, after, driver);
                    return;
                }
                if !self.has_body {
                    if self.alter_expect_object {
                        if matches_any_ci(word, &["ONLINE", "OFFLINE", "IGNORE"]) {
                            self.last = LastToken::Dangling;
                            return;
                        }
                        self.alter_expect_object = false;
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if self.alter_expect_name {
                        if !matches_any_ci(word, &["IF", "EXISTS", "ONLY"]) {
                            self.alter_expect_name = false;
                        }
                        self.last = LastToken::Value;
                        return;
                    }
                    if !self.alter_default_privileges && is_alter_action(word) {
                        self.has_body = true;
                        self.last = if is_complete_alter_action(word) { LastToken::Value } else { LastToken::Dangling };
                        return;
                    }
                }
                // ClickHouse `ALTER TABLE v MODIFY QUERY SELECT …`.
                if driver == DbDriver::Clickhouse && word.eq_ignore_ascii_case("QUERY") {
                    self.last = LastToken::Dangling;
                    return;
                }
            }
            StmtKind::Grant => {
                if !self.has_body && self.is_revoke && word.eq_ignore_ascii_case("FROM") {
                    self.has_body = true;
                    self.last = LastToken::Dangling;
                    return;
                }
            }
            StmtKind::Load => {
                if !self.load_saw_into_table && word.eq_ignore_ascii_case("TABLE") {
                    self.load_saw_into_table = true;
                    self.last = LastToken::Dangling;
                    return;
                }
                if self.load_saw_into_table && !self.has_body && !is_dangling_keyword(word) {
                    self.has_body = true;
                    self.last = LastToken::Value;
                    return;
                }
                if word.eq_ignore_ascii_case("SET") && !was_character {
                    self.load_saw_set = true;
                    self.last = LastToken::Dangling;
                    return;
                }
            }
            StmtKind::Vacuum => {
                if matches_any_ci(word, &["FULL", "FREEZE", "VERBOSE", "ANALYZE", "ANALYSE"]) {
                    self.last = LastToken::Value;
                    return;
                }
                if !is_dangling_keyword(word) {
                    self.vacuum_saw_target = true;
                    self.last = LastToken::Value;
                    return;
                }
            }
            StmtKind::Transaction => {
                if matches_any_ci(word, &["TRANSACTION", "WORK"]) {
                    self.has_body = true;
                    self.last = LastToken::Value;
                    return;
                }
                if !self.has_body && !is_dangling_keyword(word) {
                    self.has_body = true;
                    self.last = LastToken::Value;
                    return;
                }
            }
            StmtKind::Select | StmtKind::Delete => {
                if !self.has_body && !is_dangling_keyword(word) {
                    self.has_body = true;
                    self.last = LastToken::Value;
                    return;
                }
            }
            StmtKind::Other => {
                if !self.has_body {
                    if self.other_awaits_target && is_ddl_header_word(word) {
                        self.last = LastToken::Dangling;
                        return;
                    }
                    if self.other_awaits_target || !is_dangling_keyword(word) {
                        self.has_body = true;
                        self.last = LastToken::Value;
                        return;
                    }
                    if matches_any_ci(word, &["CREATE", "TABLE", "VIEW", "INDEX", "DATABASE", "SCHEMA", "EXISTS"]) {
                        self.other_awaits_target = true;
                        self.last = LastToken::Dangling;
                        return;
                    }
                }
            }
            StmtKind::Unknown
            | StmtKind::With
            | StmtKind::Explain
            | StmtKind::Conditional
            | StmtKind::DeclareSql
            | StmtKind::NoImplicit => {}
        }

        self.last = if is_dangling_keyword(word) { LastToken::Dangling } else { LastToken::Value };
    }

    fn start_statement(&mut self, word: &str, text: &str, after: usize, driver: DbDriver) {
        self.clear_word_flags();
        self.after_set_op = false;
        self.expect_upsert_update = UpsertKind::None;
        self.expect_set = false;
        self.from_first = false;
        self.insert_multi_table = false;
        self.insert_expect_table = false;
        self.alter_expect_object = false;
        self.alter_expect_name = false;
        self.alter_default_privileges = false;
        self.alter_is_membership = false;
        self.load_saw_into_table = false;
        self.load_saw_set = false;
        self.vacuum_saw_target = false;
        self.create_target = CreateTarget::None;
        self.create_saw_as = false;
        self.is_revoke = false;
        self.is_set_or_pragma = false;
        self.other_awaits_target = false;
        self.other_can_embed_stmt = false;

        let mut buf = [0u8; 24];
        let Some(upper) = ascii_upper(word, &mut buf) else {
            self.kind = StmtKind::Unknown;
            self.has_body = false;
            self.last = LastToken::Value;
            return;
        };

        match upper {
            "SELECT" => {
                self.kind = StmtKind::Select;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "FROM" => {
                self.kind = StmtKind::Select;
                self.from_first = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "WITH" => {
                self.kind = StmtKind::With;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "INSERT" | "REPLACE" => {
                self.kind = StmtKind::Insert;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "UPDATE" => {
                self.kind = StmtKind::Update;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "DELETE" => {
                self.kind = StmtKind::Delete;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "MERGE" => {
                self.kind = StmtKind::Merge;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "EXPLAIN" => {
                self.kind = StmtKind::Explain;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "CREATE" => match classify_create(text, after, driver) {
                None => {
                    self.kind = StmtKind::NoImplicit;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
                Some(target) => {
                    self.kind = StmtKind::Create;
                    self.create_target = target;
                    if target == CreateTarget::Schema
                        && matches!(driver, DbDriver::Postgres | DbDriver::SqlServer | DbDriver::Oracle)
                    {
                        self.in_create_schema = true;
                    }
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
            },
            "ALTER" => match classify_alter(text, after, driver) {
                AlterTarget::NoImplicit => {
                    self.kind = StmtKind::NoImplicit;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
                AlterTarget::Nameless => {
                    self.kind = StmtKind::Alter;
                    self.alter_expect_object = true;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
                AlterTarget::DefaultPrivileges => {
                    self.kind = StmtKind::Alter;
                    self.alter_default_privileges = true;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
                AlterTarget::Membership => {
                    self.kind = StmtKind::Alter;
                    self.alter_expect_object = true;
                    self.alter_expect_name = true;
                    self.alter_is_membership = true;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
                AlterTarget::Named => {
                    self.kind = StmtKind::Alter;
                    self.alter_expect_object = true;
                    self.alter_expect_name = true;
                    self.has_body = false;
                    self.last = LastToken::Dangling;
                }
            },
            "BEGIN" | "COMMIT" | "ROLLBACK" | "END" => {
                self.kind = StmtKind::Transaction;
                self.has_body = true;
                self.last = LastToken::Value;
            }
            "START" | "SAVEPOINT" | "RELEASE" => {
                self.kind = StmtKind::Transaction;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "GRANT" => {
                self.kind = StmtKind::Grant;
                self.is_revoke = false;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "REVOKE" => {
                self.kind = StmtKind::Grant;
                self.is_revoke = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "LOAD" => {
                self.kind = StmtKind::Load;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "VACUUM" => {
                self.kind = StmtKind::Vacuum;
                self.has_body = true;
                self.last = LastToken::Value;
            }
            "IF" | "WHILE" if driver == DbDriver::SqlServer => {
                self.kind = StmtKind::Conditional;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "DECLARE" if driver == DbDriver::SqlServer => {
                self.kind = StmtKind::DeclareSql;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "PREPARE" | "DECLARE" => {
                self.kind = StmtKind::Other;
                self.other_can_embed_stmt = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "ANALYZE" | "ANALYSE" | "REINDEX" | "CHECKPOINT" => {
                self.kind = StmtKind::Other;
                self.has_body = true;
                self.last = LastToken::Value;
            }
            "SET" | "PRAGMA" => {
                self.kind = StmtKind::Other;
                self.is_set_or_pragma = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "UNLISTEN" => {
                self.kind = StmtKind::Other;
                self.prev_was_returning_or_unlisten = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "DROP" | "TRUNCATE" | "RENAME" | "COMMENT" | "UNDROP" | "OPTIMIZE" | "REPAIR" | "CHECK" | "LOCK"
            | "UNLOCK" | "REFRESH" => {
                self.kind = StmtKind::Other;
                self.other_awaits_target = true;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            "SHOW" | "DESCRIBE" | "DESC" | "USE" | "CALL" | "EXEC" | "EXECUTE" | "COPY" | "ATTACH" | "DETACH"
            | "RESET" | "DO" | "DEALLOCATE" | "LISTEN" | "NOTIFY" | "DISCARD" | "FLUSH" | "KILL" | "VALUES"
            | "TABLE" | "FETCH" | "MOVE" | "CLOSE" | "OPEN" | "PUT" | "GET" | "LIST" | "REMOVE" | "IMPORT"
            | "EXPORT" | "INSTALL" | "UNINSTALL" => {
                self.kind = StmtKind::Other;
                self.has_body = false;
                self.last = LastToken::Dangling;
            }
            _ => {
                self.kind = StmtKind::Unknown;
                self.has_body = false;
                self.last = LastToken::Value;
            }
        }
    }
}

fn matches_any_ci(word: &str, candidates: &[&str]) -> bool {
    candidates.iter().any(|c| word.eq_ignore_ascii_case(c))
}

fn has_statement_argument(text: &str, after: usize, driver: DbDriver) -> bool {
    let next = skip_ws_and_comments(text, after, driver);
    char_at(text, next).is_some_and(|c| !matches!(c, ';' | ',' | ')'))
}

/// Like [`has_statement_argument`], and also refuses a `SELECT` continuation clause (`FROM`,
/// `WHERE`, `UNION`…) so bare alias words (`SELECT 1\nSHOW` or `SELECT 1\nSHOW\nFROM t`) never split.
fn has_non_clause_argument(text: &str, after: usize, driver: DbDriver) -> bool {
    if !has_statement_argument(text, after, driver) {
        return false;
    }
    !next_word_after(text, after, driver).is_some_and(|(w, _)| {
        matches_any_ci(
            w,
            &[
                "FROM",
                "WHERE",
                "GROUP",
                "HAVING",
                "ORDER",
                "LIMIT",
                "OFFSET",
                "UNION",
                "INTERSECT",
                "EXCEPT",
                "MINUS",
                "INTO",
                "WINDOW",
                "QUALIFY",
                "FETCH",
                "FOR",
            ],
        )
    })
}

fn scan_word_end_until(text: &str, i: usize, postgres: bool, cancel: Option<&CancellationToken>) -> IdeResult<usize> {
    let mut end = next_at(text, i);
    let mut step = 0usize;
    while let Some(ch) = char_at(text, end) {
        if ch.is_alphanumeric() || ch == '_' || (ch == '$' && (postgres || !text[end..].starts_with("$$"))) {
            step += 1;
            if step.is_multiple_of(4096) {
                cancelled(cancel)?;
            }
            end = next_at(text, end);
        } else {
            break;
        }
    }
    Ok(end)
}

fn scan_word_end(text: &str, i: usize, postgres: bool) -> usize {
    let mut end = next_at(text, i);
    while let Some(ch) = char_at(text, end) {
        if ch.is_alphanumeric() || ch == '_' || (ch == '$' && (postgres || !text[end..].starts_with("$$"))) {
            end = next_at(text, end);
        } else {
            break;
        }
    }
    end
}

fn skip_same_line_ws(text: &str, mut i: usize) -> usize {
    while let Some(c) = char_at(text, i) {
        if c == ' ' || c == '\t' {
            i = next_at(text, i);
        } else {
            break;
        }
    }
    i
}

pub(crate) fn skip_ws_and_comments(text: &str, mut i: usize, driver: DbDriver) -> usize {
    let mysql = driver == DbDriver::Mysql;
    let clickhouse = driver == DbDriver::Clickhouse;
    let snowflake = driver == DbDriver::Snowflake;
    let postgres = driver == DbDriver::Postgres;
    let nested = matches!(driver, DbDriver::Clickhouse | DbDriver::Postgres | DbDriver::SqlServer);
    while i < text.len() {
        let c = char_at(text, i).expect("char boundary");
        if c.is_whitespace() {
            i = next_at(text, i);
            continue;
        }
        let next = char_at(text, next_at(text, i));
        if c == '-' && next == Some('-') && (!mysql || mysql_dash_comment(char_n(text, i, 2))) {
            i = text[i..].find(|ch| ch == '\n' || (postgres && ch == '\r')).map_or(text.len(), |n| i + n + 1);
            continue;
        }
        if c == '#' && (mysql || clickhouse) {
            i = text[i..].find('\n').map_or(text.len(), |n| i + n + 1);
            continue;
        }
        if c == '/' && snowflake && next == Some('/') && prev_char(text, i) != Some(':') {
            i = text[i..].find('\n').map_or(text.len(), |n| i + n + 1);
            continue;
        }
        if c == '/' && next == Some('*') {
            if nested {
                let rest = after_nested_block_comment(&text[skip_chars(text, i, 2)..]);
                i = boundary_at_or_after(text, text.len() - rest.len());
            } else {
                let after_open = skip_chars(text, i, 2);
                i = text[after_open..].find("*/").map_or(text.len(), |n| after_open + n + 2);
            }
            continue;
        }
        break;
    }
    i
}

fn next_word_after(text: &str, i: usize, driver: DbDriver) -> Option<(&str, usize)> {
    let at = skip_ws_and_comments(text, i, driver);
    let c = char_at(text, at)?;
    if !c.is_alphabetic() && c != '_' {
        return None;
    }
    let end = scan_word_end(text, at, driver == DbDriver::Postgres);
    Some((&text[at..end], end))
}

fn skip_quoted_ident(text: &str, i: usize, driver: DbDriver) -> Option<usize> {
    let open = char_at(text, i)?;
    let close = match open {
        '"' => '"',
        '`' if matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse | DbDriver::Sqlite) => '`',
        '[' if matches!(driver, DbDriver::Sqlite | DbDriver::SqlServer) => ']',
        _ => return None,
    };
    let backslash_escape = match open {
        '"' => matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse),
        '`' => driver == DbDriver::Clickhouse,
        _ => false,
    };
    let doubled_escape = match open {
        '"' => true,
        '`' => driver == DbDriver::Clickhouse,
        '[' => driver == DbDriver::SqlServer,
        _ => false,
    };
    let mut j = next_at(text, i);
    while let Some(c) = char_at(text, j) {
        if backslash_escape && c == '\\' {
            j = next_at(text, next_at(text, j));
            continue;
        }
        if c == close {
            let next = next_at(text, j);
            if doubled_escape && char_at(text, next) == Some(close) {
                j = next_at(text, next);
                continue;
            }
            return Some(next);
        }
        j = next_at(text, j);
    }
    None
}

/// Skips a CTE column list `(col1, col2, …)`. Rejects nested `(`, `;`, and unclosed quotes
/// immediately so malformed input can never cause quadratic rescans.
fn skip_cte_col_list(text: &str, i: usize, driver: DbDriver) -> Option<usize> {
    if char_at(text, i) != Some('(') {
        return None;
    }
    let mut j = next_at(text, i);
    while j < text.len() {
        j = skip_ws_and_comments(text, j, driver);
        let c = char_at(text, j)?;
        match c {
            ')' => return Some(next_at(text, j)),
            ',' => j = next_at(text, j),
            '"' => j = skip_quoted_ident(text, j, driver)?,
            '`' if matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse | DbDriver::Sqlite) => {
                j = skip_quoted_ident(text, j, driver)?;
            }
            '[' if matches!(driver, DbDriver::Sqlite | DbDriver::SqlServer) => {
                j = skip_quoted_ident(text, j, driver)?;
            }
            c if c.is_alphabetic() || c == '_' => j = scan_word_end(text, j, driver == DbDriver::Postgres),
            _ => return None,
        }
    }
    None
}

fn ascii_upper<'a>(word: &str, buf: &'a mut [u8; 24]) -> Option<&'a str> {
    let bytes = word.as_bytes();
    if bytes.is_empty() || bytes.len() > buf.len() || !word.is_ascii() {
        return None;
    }
    for (dst, &b) in buf.iter_mut().zip(bytes) {
        *dst = b.to_ascii_uppercase();
    }
    std::str::from_utf8(&buf[..bytes.len()]).ok()
}

/// Whether the word ending at `after` is a CTE name (`name [(cols)] AS [[NOT] MATERIALIZED] (`).
fn is_cte_name_followed_by_as(text: &str, after: usize, driver: DbDriver) -> bool {
    let mut p = skip_ws_and_comments(text, after, driver);
    if char_at(text, p) == Some('(') {
        let Some(end) = skip_cte_col_list(text, p, driver) else { return false };
        p = skip_ws_and_comments(text, end, driver);
    }
    let Some((as_kw, after_as)) = next_word_after(text, p, driver) else { return false };
    if !as_kw.eq_ignore_ascii_case("AS") {
        return false;
    }
    p = skip_ws_and_comments(text, after_as, driver);
    if let Some((w, end)) = next_word_after(text, p, driver) {
        if w.eq_ignore_ascii_case("NOT") {
            if let Some((m, end2)) = next_word_after(text, end, driver)
                && m.eq_ignore_ascii_case("MATERIALIZED")
            {
                p = skip_ws_and_comments(text, end2, driver);
            }
        } else if w.eq_ignore_ascii_case("MATERIALIZED") {
            p = skip_ws_and_comments(text, end, driver);
        }
    }
    char_at(text, p) == Some('(')
}

/// Whether `WITH` starts a CTE (`WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (`),
/// SQL Server `WITH XMLNAMESPACES (…)`, or ClickHouse `WITH <expr> AS <alias>`, as opposed to
/// trailing clauses (`WITH CHECK OPTION`, `WITH NO DATA`, `WITH (NOLOCK)`, `WITH EXECUTE AS OWNER`…).
fn is_cte_with(text: &str, after_with: usize, driver: DbDriver) -> bool {
    let mut pos = skip_ws_and_comments(text, after_with, driver);
    if let Some((w, end)) = next_word_after(text, pos, driver) {
        if driver == DbDriver::SqlServer
            && w.eq_ignore_ascii_case("XMLNAMESPACES")
            && char_at(text, skip_ws_and_comments(text, end, driver)) == Some('(')
        {
            return true;
        }
        if w.eq_ignore_ascii_case("RECURSIVE") {
            pos = skip_ws_and_comments(text, end, driver);
        }
    }
    let name_end = skip_quoted_ident(text, pos, driver).or_else(|| next_word_after(text, pos, driver).map(|(_, e)| e));
    if let Some(after_name) = name_end
        && is_cte_name_followed_by_as(text, after_name, driver)
    {
        return true;
    }
    // ClickHouse expression CTE: `WITH <expr> AS <alias>` on the same line (including `WITH (SELECT 2) AS x`).
    // Skips strings/quoted idents/block comments and stops at line comments, `;`, `\n`, or another `WITH` (linear).
    if driver == DbDriver::Clickhouse {
        if next_word_after(text, pos, driver)
            .is_some_and(|(w, _)| matches_any_ci(w, &["TOTALS", "FILL", "TIES", "CUBE", "ROLLUP"]))
        {
            return false;
        }
        let mut p = pos;
        let mut paren_depth = 0usize;
        while p < text.len() {
            let Some(c) = char_at(text, p) else { break };
            if matches!(c, '\n' | ';' | '#') {
                break;
            }
            let next = char_at(text, next_at(text, p));
            if c == '-' && next == Some('-') {
                break;
            }
            if c == '/' && next == Some('*') {
                let rest = after_nested_block_comment(&text[skip_chars(text, p, 2)..]);
                p = boundary_at_or_after(text, text.len() - rest.len());
                continue;
            }
            if c == '\'' {
                p = next_at(text, p);
                while p < text.len() {
                    let Some(sc) = char_at(text, p) else { break };
                    if sc == '\n' {
                        return false;
                    }
                    if sc == '\\' {
                        p = next_at(text, next_at(text, p));
                    } else if sc == '\'' {
                        p = next_at(text, p);
                        if char_at(text, p) == Some('\'') {
                            p = next_at(text, p);
                        } else {
                            break;
                        }
                    } else {
                        p = next_at(text, p);
                    }
                }
                continue;
            }
            if matches!(c, '"' | '`') {
                let Some(end) = skip_quoted_ident(text, p, driver) else { break };
                p = end;
                continue;
            }
            if c == '(' {
                paren_depth += 1;
                p = next_at(text, p);
                continue;
            }
            if c == ')' {
                paren_depth = paren_depth.saturating_sub(1);
                p = next_at(text, p);
                continue;
            }
            if c.is_alphabetic() || c == '_' {
                let end = scan_word_end(text, p, false);
                let w = &text[p..end];
                if w.eq_ignore_ascii_case("WITH") {
                    // Stopping on another `WITH` bounds total work across any line to O(N).
                    break;
                }
                if paren_depth == 0 && w.eq_ignore_ascii_case("AS") {
                    let after_as = skip_same_line_ws(text, end);
                    return char_at(text, after_as)
                        .is_some_and(|ch| ch.is_alphabetic() || matches!(ch, '_' | '"' | '`'));
                }
                p = end;
                continue;
            }
            p = next_at(text, p);
        }
    }
    false
}

/// Classifies `ALTER …` from its leading target object so routine/alert/task/policy alters stay
/// intact and nameless alters (`SYSTEM`/`SESSION`/`ACCOUNT`) don't consume their action as a name.
fn classify_alter(text: &str, after_alter: usize, driver: DbDriver) -> AlterTarget {
    let mut pos = after_alter;
    let mut buf = [0u8; 24];
    for _ in 0..4 {
        let Some((w, end)) = next_word_after(text, pos, driver) else {
            return AlterTarget::Named;
        };
        let Some(u) = ascii_upper(w, &mut buf) else {
            return AlterTarget::Named;
        };
        match u {
            "ONLINE" | "OFFLINE" | "IGNORE" => pos = end,
            "ALERT" | "TASK" | "PROCEDURE" | "PROC" | "FUNCTION" | "TRIGGER" | "EVENT" | "RULE" | "PACKAGE"
            | "POLICY" | "PIPE" => return AlterTarget::NoImplicit,
            "SYSTEM" | "SESSION" | "ACCOUNT" => return AlterTarget::Nameless,
            "DEFAULT" => return AlterTarget::DefaultPrivileges,
            "PUBLICATION" | "EXTENSION" | "GROUP" | "ROLE" => return AlterTarget::Membership,
            _ => return AlterTarget::Named,
        }
    }
    AlterTarget::Named
}

/// Classifies `CREATE …`: returns `None` for routine/trigger/rule/package/event/task/alert/pipe/policy
/// statements (which must not implicit-split), else the expected structural target.
fn classify_create(text: &str, after_create: usize, driver: DbDriver) -> Option<CreateTarget> {
    let mut pos = after_create;
    let mut buf = [0u8; 24];
    for _ in 0..8 {
        let Some((w, end)) = next_word_after(text, pos, driver) else {
            return Some(CreateTarget::Simple);
        };
        let Some(u) = ascii_upper(w, &mut buf) else {
            return Some(CreateTarget::Simple);
        };
        match u {
            "OR" | "REPLACE" | "ALTER" | "TEMP" | "TEMPORARY" | "UNLOGGED" | "GLOBAL" | "LOCAL" | "UNIQUE"
            | "MATERIALIZED" | "FOREIGN" | "EXTERNAL" | "DYNAMIC" | "VIRTUAL" | "SECURE" | "TRANSIENT" | "VOLATILE"
            | "EDITIONABLE" | "NONEDITIONABLE" | "AGGREGATE" | "PUBLIC" | "PRIVATE" | "CLUSTERED" | "NONCLUSTERED"
            | "FULLTEXT" | "SPATIAL" | "BITMAP" | "MULTISET" | "SET" | "RECURSIVE" | "HYBRID" | "ICEBERG"
            | "CONCURRENTLY" | "CONSTRAINT" => {
                pos = end;
            }
            "DEFINER" => {
                // `DEFINER = 'user' @ 'host'`, `DEFINER = user@host`, `DEFINER = CURRENT_USER()`.
                let mut j = skip_ws_and_comments(text, end, driver);
                if char_at(text, j) == Some('=') {
                    j = skip_ws_and_comments(text, next_at(text, j), driver);
                }
                let skip_atom = |mut k: usize| -> usize {
                    match char_at(text, k) {
                        Some(q @ ('\'' | '"' | '`')) => {
                            k = next_at(text, k);
                            while let Some(c) = char_at(text, k) {
                                k = next_at(text, k);
                                if c == q {
                                    break;
                                }
                            }
                            k
                        }
                        Some(_) => {
                            while let Some(c) = char_at(text, k)
                                && !c.is_whitespace()
                                && !matches!(c, '@' | '(')
                            {
                                k = next_at(text, k);
                            }
                            if char_at(text, k) == Some('(') && char_at(text, next_at(text, k)) == Some(')') {
                                k = next_at(text, next_at(text, k));
                            }
                            k
                        }
                        None => k,
                    }
                };
                j = skip_atom(j);
                let maybe_at = skip_ws_and_comments(text, j, driver);
                if char_at(text, maybe_at) == Some('@') {
                    j = skip_atom(skip_ws_and_comments(text, next_at(text, maybe_at), driver));
                }
                pos = j;
            }
            "PROCEDURE" | "PROC" | "FUNCTION" | "TRIGGER" | "EVENT" | "PACKAGE" | "RULE" | "TASK" | "ALERT"
            | "PIPE" | "POLICY" => {
                return None;
            }
            "TABLE" => return Some(CreateTarget::Table),
            "VIEW" => return Some(CreateTarget::View),
            "INDEX" => return Some(CreateTarget::Index),
            "SCHEMA" => return Some(CreateTarget::Schema),
            "TYPE" => {
                if next_word_after(text, end, driver).is_some_and(|(next, _)| next.eq_ignore_ascii_case("BODY")) {
                    return None;
                }
                return Some(CreateTarget::Type);
            }
            _ => return Some(CreateTarget::Simple),
        }
    }
    Some(CreateTarget::Simple)
}

fn is_explain_target(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "SELECT"
                | "WITH"
                | "INSERT"
                | "REPLACE"
                | "UPDATE"
                | "DELETE"
                | "MERGE"
                | "VALUES"
                | "TABLE"
                | "CREATE"
                | "EXECUTE"
                | "DECLARE"
                | "REFRESH"
        )
    })
}

fn is_alter_object(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "TABLE"
                | "VIEW"
                | "MATERIALIZED"
                | "INDEX"
                | "SCHEMA"
                | "DATABASE"
                | "ROLE"
                | "USER"
                | "GROUP"
                | "FUNCTION"
                | "PROCEDURE"
                | "PROC"
                | "TRIGGER"
                | "SEQUENCE"
                | "TYPE"
                | "DOMAIN"
                | "EXTENSION"
                | "POLICY"
                | "PUBLICATION"
                | "SUBSCRIPTION"
                | "SERVER"
                | "TABLESPACE"
                | "SYSTEM"
                | "SESSION"
                | "EVENT"
                | "WAREHOUSE"
                | "STAGE"
                | "TASK"
                | "ALERT"
                | "PIPE"
                | "STREAM"
                | "INTEGRATION"
                | "ACCOUNT"
                | "MASKING"
                | "ROW"
                | "DYNAMIC"
                | "EXTERNAL"
                | "FOREIGN"
                | "OPERATOR"
                | "AGGREGATE"
                | "COLLATION"
                | "CONVERSION"
                | "LANGUAGE"
                | "LARGE"
                | "ROUTINE"
                | "RULE"
                | "STATISTICS"
                | "TEXT"
                | "PACKAGE"
                | "SYNONYM"
                | "CLUSTER"
                | "PROFILE"
                | "AUDIT"
                | "RESOURCE"
                | "FILE"
                | "TAG"
                | "NETWORK"
                | "SECURITY"
                | "STORAGE"
                | "COMPUTE"
                | "NOTIFICATION"
                | "SECRET"
                | "CATALOG"
                | "NAMESPACE"
        )
    })
}

fn is_drop_object(word: &str) -> bool {
    let mut buf = [0u8; 24];
    is_alter_object(word)
        || ascii_upper(word, &mut buf).is_some_and(|u| {
            matches!(u, "TABLES" | "VIEWS" | "CAST" | "TRANSFORM" | "OWNED" | "DICTIONARY" | "QUOTA" | "SETTINGS")
        })
}

fn is_ddl_header_word(word: &str) -> bool {
    is_drop_object(word)
        || matches_any_ci(
            word,
            &[
                "IF",
                "NOT",
                "EXISTS",
                "TEMPORARY",
                "TEMP",
                "PUBLIC",
                "GLOBAL",
                "LOCAL",
                "UNIQUE",
                "CREATE",
                "ON",
                "OWNED",
                "BY",
                "CONCURRENTLY",
            ],
        )
}

fn is_create_modifier_or_object(word: &str) -> bool {
    is_alter_object(word)
        || matches_any_ci(
            word,
            &[
                "OR",
                "REPLACE",
                "IF",
                "NOT",
                "EXISTS",
                "TEMP",
                "TEMPORARY",
                "UNLOGGED",
                "GLOBAL",
                "LOCAL",
                "UNIQUE",
                "PUBLIC",
                "PRIVATE",
                "SECURE",
                "TRANSIENT",
                "VOLATILE",
                "VIRTUAL",
                "DICTIONARY",
                "QUOTA",
            ],
        )
}

fn is_alter_action(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "ADD"
                | "DROP"
                | "ALTER"
                | "MODIFY"
                | "CHANGE"
                | "RENAME"
                | "SET"
                | "RESET"
                | "OWNER"
                | "ENABLE"
                | "DISABLE"
                | "VALIDATE"
                | "ATTACH"
                | "DETACH"
                | "INHERIT"
                | "NO"
                | "CLUSTER"
                | "REPLICA"
                | "FORCE"
                | "MOVE"
                | "CONVERT"
                | "CHARACTER"
                | "COLLATE"
                | "DEFAULT"
                | "ENGINE"
                | "AUTO_INCREMENT"
                | "COMMENT"
                | "ALGORITHM"
                | "LOCK"
                | "ORDER"
                | "PARTITION"
                | "TRUNCATE"
                | "EXCHANGE"
                | "REORGANIZE"
                | "REBUILD"
                | "COALESCE"
                | "REMOVE"
                | "CHECK"
                | "OPTIMIZE"
                | "REPAIR"
                | "ANALYZE"
                | "IMPORT"
                | "DISCARD"
                | "WITH"
                | "WITHOUT"
                | "COMPILE"
                | "SWAP"
                | "UNSET"
                | "SUSPEND"
                | "RESUME"
                | "GRANT"
                | "REVOKE"
                | "TO"
                | "PASSWORD"
                | "LOGIN"
                | "NOLOGIN"
                | "SUPERUSER"
                | "NOSUPERUSER"
                | "CREATEDB"
                | "NOCREATEDB"
                | "CREATEROLE"
                | "NOCREATEROLE"
                | "CONNECTION"
                | "VALID"
                | "DEPENDS"
                | "UPDATE"
                | "RESTART"
                | "INCREMENT"
                | "MINVALUE"
                | "MAXVALUE"
                | "START"
                | "CACHE"
                | "CYCLE"
                | "OWNED"
                | "FREEZE"
                | "CLEAR"
                | "FLUSH"
                | "KILL"
        )
    })
}

fn is_complete_alter_action(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "COMPILE"
                | "SUSPEND"
                | "RESUME"
                | "LOGIN"
                | "NOLOGIN"
                | "SUPERUSER"
                | "NOSUPERUSER"
                | "CREATEDB"
                | "NOCREATEDB"
                | "CREATEROLE"
                | "NOCREATEROLE"
                | "CYCLE"
                | "RESTART"
        )
    })
}

fn is_clause_after_order_by(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "LIMIT"
                | "OFFSET"
                | "FETCH"
                | "NULLS"
                | "FOR"
                | "UNION"
                | "INTERSECT"
                | "EXCEPT"
                | "MINUS"
                | "INTO"
                | "OPTION"
                | "WINDOW"
                | "HAVING"
                | "WHERE"
                | "GROUP"
                | "ORDER"
                | "SET"
                | "VALUES"
                | "FROM"
                | "JOIN"
                | "ON"
                | "USING"
                | "RETURNING"
                | "SETTINGS"
                | "FORMAT"
                | "QUALIFY"
                | "WITH"
                | "COLLATE"
                | "LOCK"
                | "ASC"
                | "DESC"
                | "FIRST"
                | "LAST"
        )
    })
}

/// Strictly clause/operator/starter keywords that cannot terminate a complete SQL statement.
/// Unreserved nouns commonly used as table/column names (`user`, `event`, `comment`, `type`,
/// `role`, `value`, `key`, `level`…) are deliberately excluded here.
fn is_dangling_keyword(word: &str) -> bool {
    let mut buf = [0u8; 24];
    ascii_upper(word, &mut buf).is_some_and(|u| {
        matches!(
            u,
            "SELECT"
                | "DISTINCT"
                | "WITH"
                | "RECURSIVE"
                | "INSERT"
                | "REPLACE"
                | "INTO"
                | "UPDATE"
                | "DELETE"
                | "MERGE"
                | "USING"
                | "VALUES"
                | "SET"
                | "FROM"
                | "WHERE"
                | "HAVING"
                | "QUALIFY"
                | "JOIN"
                | "INNER"
                | "LEFT"
                | "RIGHT"
                | "FULL"
                | "CROSS"
                | "NATURAL"
                | "OUTER"
                | "LATERAL"
                | "STRAIGHT_JOIN"
                | "APPLY"
                | "SEMI"
                | "ANTI"
                | "AND"
                | "OR"
                | "NOT"
                | "IS"
                | "IN"
                | "LIKE"
                | "ILIKE"
                | "SIMILAR"
                | "BETWEEN"
                | "CASE"
                | "WHEN"
                | "THEN"
                | "ELSE"
                | "CAST"
                | "EXISTS"
                | "ANY"
                | "SOME"
                | "OVER"
                | "WITHIN"
                | "AS"
                | "BY"
                | "ORDER"
                | "GROUP"
                | "PARTITION"
                | "WINDOW"
                | "LIMIT"
                | "OFFSET"
                | "FETCH"
                | "NEXT"
                | "PRIOR"
                | "TO"
                | "OF"
                | "FOR"
                | "DO"
                | "UNION"
                | "INTERSECT"
                | "EXCEPT"
                | "MINUS"
                | "IF"
                | "CREATE"
                | "ALTER"
                | "DROP"
                | "TRUNCATE"
                | "EXPLAIN"
                | "GRANT"
                | "REVOKE"
                | "RETURNING"
                | "WITHOUT"
                | "INTERVAL"
                | "ESCAPE"
                | "COLLATE"
        )
    })
}

/// MySQL starts a `--` line comment only when the character after it is an ASCII space or an
/// ASCII control character: the server checks the next byte with `my_isspace`/`my_iscntrl`.
/// A Unicode space (U+00A0, U+2000…, U+3000…) is an identifier character to the server, so it
/// must not start a comment here either. Both [`split`] and [`mysql_guard`] use this rule.
fn mysql_dash_comment(next: Option<char>) -> bool {
    next.is_none_or(|c| c == ' ' || c.is_ascii_control())
}

/// Whether `/*!` or `/*M!`, whose contents a MySQL/MariaDB server runs as SQL, starts at `i`.
fn executable_comment_start(chars: &[char], i: usize) -> bool {
    chars.get(i) == Some(&'/')
        && chars.get(i + 1) == Some(&'*')
        && (chars.get(i + 2) == Some(&'!')
            || (matches!(chars.get(i + 2), Some('M' | 'm')) && chars.get(i + 3) == Some(&'!')))
}

/// Refuses what a MySQL/MariaDB server runs but [`split`] reads as a comment or a literal:
/// executable comments (`/*! … */`, `/*M! … */`), whose contents the server tokenizes as SQL,
/// and `INTO OUTFILE` / `INTO DUMPFILE`, which write a file on the server. The client cannot
/// switch the server's multi-statement handling off, so a statement handed to a MySQL/MariaDB
/// read-only session must pass this first (with the default quote modes, see
/// `mysql_quote_mode_unsupported` in `conn`).
///
/// Executable comments are refused wherever they appear outside a string or a quoted identifier,
/// even inside a genuine comment: the conservative refusal cannot be bypassed if the comment
/// rules of this guard and the server ever diverge.
pub fn mysql_guard(sql: &str) -> IdeResult<()> {
    let chars: Vec<char> = sql.chars().collect();
    let mut state = State::Code;
    // The last word outside quotes and comments, so `INTO /* … */ OUTFILE` is one clause.
    let mut last = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if !matches!(state, State::Single | State::Double | State::Backtick) && executable_comment_start(&chars, i) {
            return Err(IdeError::invalid(
                "MySQL executable comments (/*! … */ and /*M! … */) are not allowed here: \
                 the server runs their contents as SQL",
            ));
        }
        match state {
            State::Code => match c {
                '\'' => state = State::Single,
                '"' => state = State::Double,
                '`' => state = State::Backtick,
                '#' => state = State::LineComment,
                '-' if next == Some('-') && mysql_dash_comment(chars.get(i + 2).copied()) => {
                    state = State::LineComment;
                    i += 1;
                }
                '/' if next == Some('*') => {
                    state = State::BlockComment;
                    i += 1;
                }
                c if c.is_alphanumeric() || c == '_' || c == '$' => {
                    let start = i;
                    while chars.get(i).is_some_and(|c| c.is_alphanumeric() || *c == '_' || *c == '$') {
                        i += 1;
                    }
                    let word: String = chars[start..i].iter().collect::<String>().to_ascii_uppercase();
                    if matches!(word.as_str(), "OUTFILE" | "DUMPFILE") && last == "INTO" {
                        return Err(IdeError::invalid(
                            "MySQL INTO OUTFILE / INTO DUMPFILE is not allowed here: it writes a file on the server",
                        ));
                    }
                    last = word;
                    continue;
                }
                c if c.is_whitespace() => {}
                _ => last.clear(),
            },
            State::Single => {
                if c == '\\' {
                    i += 1;
                } else if c == '\'' {
                    if next == Some('\'') {
                        i += 1;
                    } else {
                        state = State::Code;
                    }
                }
            }
            State::Double => {
                if c == '\\' {
                    i += 1;
                } else if c == '"' {
                    if next == Some('"') {
                        i += 1;
                    } else {
                        state = State::Code;
                    }
                }
            }
            State::Backtick => {
                if c == '`' {
                    if next == Some('`') {
                        i += 1;
                    } else {
                        state = State::Code;
                    }
                }
            }
            State::LineComment => {
                if c == '\n' {
                    state = State::Code;
                }
            }
            State::BlockComment => {
                if c == '*' && next == Some('/') {
                    state = State::Code;
                    i += 1;
                }
            }
            // MySQL quotes identifiers only with backticks.
            State::Bracket => unreachable!("MySQL has no bracketed identifiers"),
        }
        i += 1;
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Unit {
    Sql,
    /// `DECLARE` / `BEGIN`: an anonymous block.
    Block,
    /// `CREATE PROCEDURE` / `FUNCTION` / `TRIGGER`: declarations up to the body's BEGIN.
    Subprogram,
    /// `CREATE PACKAGE [BODY]` / `TYPE BODY`.
    Package,
}

/// The first `n` words from `i`, upper-cased, as long as only whitespace separates them.
fn leading_words(text: &str, mut i: usize, n: usize) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    while words.len() < n {
        let word: String =
            text[i.min(text.len())..].chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$').collect();
        if word.is_empty() {
            break;
        }
        i = skip_ws(text, i + word.len());
        words.push(word.to_ascii_uppercase());
    }
    words
}

/// What kind of PL/SQL unit, if any, a statement starting at `i` is.
fn plsql_unit(text: &str, i: usize) -> Unit {
    let words = leading_words(text, i, 6);
    let w = |n: usize| words.get(n).map_or("", String::as_str);
    match w(0) {
        "DECLARE" | "BEGIN" => return Unit::Block,
        "CREATE" => {}
        _ => return Unit::Sql,
    }
    let mut n = if (w(1), w(2)) == ("OR", "REPLACE") { 3 } else { 1 };
    if matches!(w(n), "EDITIONABLE" | "NONEDITIONABLE") {
        n += 1;
    }
    match (w(n), w(n + 1)) {
        ("PROCEDURE" | "FUNCTION" | "TRIGGER", _) => Unit::Subprogram,
        ("PACKAGE", _) | ("TYPE", "BODY") => Unit::Package,
        _ => Unit::Sql,
    }
}

/// The body a statement starting at `i` may hold, by the rule of the dialect's own client.
fn body_of(text: &str, i: usize, driver: DbDriver) -> Body {
    let words = leading_words(text, i, 4);
    let w = |n: usize| words.get(n).map_or("", String::as_str);
    match driver {
        // sqlite3: CREATE [TEMP | TEMPORARY] TRIGGER.
        DbDriver::Sqlite => {
            let n = if matches!(w(1), "TEMP" | "TEMPORARY") { 2 } else { 1 };
            if w(0) == "CREATE" && w(n) == "TRIGGER" { Body::Trigger } else { Body::None }
        }
        // psql: CREATE [OR REPLACE] {FUNCTION | PROCEDURE}.
        DbDriver::Postgres => {
            let n = if (w(1), w(2)) == ("OR", "REPLACE") { 3 } else { 1 };
            if w(0) == "CREATE" && matches!(w(n), "FUNCTION" | "PROCEDURE") { Body::Blocks } else { Body::None }
        }
        DbDriver::Mysql if mysql_routine(text, i) => Body::Blocks,
        // A routine must be alone in its batch, so SQL Server reads the rest of it as the body.
        DbDriver::SqlServer => {
            let n = match (w(0), w(1), w(2)) {
                ("CREATE", "OR", "ALTER") => 3,
                ("CREATE" | "ALTER", ..) => 1,
                _ => return Body::Blocks,
            };
            if matches!(w(n), "PROC" | "PROCEDURE" | "FUNCTION" | "TRIGGER") { Body::Batch } else { Body::Blocks }
        }
        _ => Body::None,
    }
}

/// Whether a MySQL statement at `i` creates a stored program:
/// `CREATE [OR REPLACE] [DEFINER = user] [AGGREGATE] {PROCEDURE | FUNCTION | TRIGGER | EVENT}`.
fn mysql_routine(text: &str, mut i: usize) -> bool {
    let word = |i: &mut usize| {
        let word = leading_words(text, *i, 1).pop().unwrap_or_default();
        *i = skip_ws(text, *i + word.len());
        word
    };
    if word(&mut i) != "CREATE" {
        return false;
    }
    let mut next = word(&mut i);
    if next == "OR" && word(&mut i) == "REPLACE" {
        next = word(&mut i);
    }
    if next == "DEFINER" {
        // `= 'name'@'host'`, `name@host`, `CURRENT_USER()`…: up to a blank outside quotes.
        if char_at(text, i) == Some('=') {
            i = skip_ws(text, next_at(text, i));
        }
        while let Some(c) = char_at(text, i)
            && !c.is_whitespace()
        {
            i = next_at(text, i);
            if matches!(c, '\'' | '"' | '`') {
                i = text[i..].find(c).map_or(text.len(), |n| i + n + c.len_utf8());
            }
        }
        i = skip_ws(text, i);
        next = word(&mut i);
    }
    if next == "AGGREGATE" {
        next = word(&mut i);
    }
    matches!(next.as_str(), "PROCEDURE" | "FUNCTION" | "TRIGGER" | "EVENT")
}

/// [`word_at`] for a keyword, which a MySQL / T-SQL `@variable` or a qualified `t.end` is not.
fn keyword_at(text: &str, i: usize, word: &str) -> bool {
    word_at(text, i, word) && prev_char(text, i).is_none_or(|c| c != '@' && c != '.')
}

/// Counts the BEGIN, CASE or END at `i` into the block `depth` of a body. Returns the index of
/// its last character, or of the word after END that belongs to it.
fn block_keyword(text: &str, i: usize, driver: DbDriver, depth: &mut usize) -> usize {
    if word_at(text, i, "BEGIN") {
        // T-SQL's BEGIN TRAN, BEGIN DIALOG… are statements.
        let after = skip_ws(text, skip_chars(text, i, 5));
        let statement = driver == DbDriver::SqlServer
            && ["TRAN", "TRANSACTION", "DISTRIBUTED", "DIALOG", "CONVERSATION"].iter().any(|w| word_at(text, after, w));
        if !statement {
            *depth += 1;
        }
        return last_char_at(text, i, 5);
    }
    if word_at(text, i, "CASE") {
        // Its END closes it, not the block; outside a block it holds no `;` (psql).
        if *depth > 0 {
            *depth += 1;
        }
        return last_char_at(text, i, 4);
    }
    // MySQL's END IF / LOOP / REPEAT / WHILE close statements that opened no block, and T-SQL's
    // END CONVERSATION is a statement; END CASE / TRY / CATCH close what they name.
    let (closing, neutral): (&[&str], &[&str]) = match driver {
        DbDriver::Mysql => (&["CASE"], &["IF", "LOOP", "REPEAT", "WHILE"]),
        DbDriver::SqlServer => (&["TRY", "CATCH"], &["CONVERSATION"]),
        _ => (&[], &[]),
    };
    let after = skip_ws(text, skip_chars(text, i, 3));
    let named = closing.iter().chain(neutral).find(|w| word_at(text, after, w));
    if named.is_none_or(|w| !neutral.contains(w)) {
        *depth = depth.saturating_sub(1);
    }
    named.map_or(last_char_at(text, i, 3), |w| last_char_at(text, after, w.len()))
}

/// The end (`\n` or the end of the text) of a SQL Server `GO` line starting at `i`. As in sqlcmd, a
/// `--` comment may follow GO and `GO;` is SQL. A repeat count (`GO 2`) is not run here: the line
/// is left to the server.
fn go_line(text: &str, i: usize) -> Option<usize> {
    if !word_at(text, i, "GO") {
        return None;
    }
    let end = text[i..].find('\n').map_or(text.len(), |n| i + n);
    let rest = text[skip_chars(text, i, 2)..end].trim_start();
    (rest.is_empty() || rest.starts_with("--")).then_some(end)
}

/// The mysql client's `DELIMITER x` at `i`: the new delimiter and the end of its line, which the
/// command takes whole. An argument the client refuses (none, a backslash) leaves it SQL.
fn delimiter_line(text: &str, i: usize) -> Option<(String, usize)> {
    if !word_at(text, i, "DELIMITER") {
        return None;
    }
    let end = text[i..].find('\n').map_or(text.len(), |n| i + n);
    let line = &text[skip_chars(text, i, "DELIMITER".len())..end];
    let argument = line.strip_prefix([' ', '\t'])?.trim_start_matches([' ', '\t']);
    let delimiter = match argument.chars().next()? {
        quote @ ('\'' | '"' | '`') => argument[1..].split(quote).next().unwrap_or_default(),
        _ => argument.split([' ', '\t', '\r']).next().unwrap_or_default(),
    };
    (!delimiter.is_empty() && !delimiter.contains('\\')).then(|| (delimiter.to_owned(), end))
}

/// Whether only END, blanks and comments lie in `from..to`: the `;` END `;` ending a SQLite trigger.
fn only_end(text: &str, from: usize, to: usize) -> bool {
    let at = past_blanks(text, from, to);
    word_at(text, at, "END") && past_blanks(text, skip_chars(text, at, 3), to) == to
}

/// The first index of `i..to` that is neither whitespace nor in a comment.
fn past_blanks(text: &str, mut i: usize, to: usize) -> usize {
    let starts = |i: usize, s: &str| text.get(i..to).is_some_and(|rest| rest.starts_with(s));
    while i < to {
        let c = char_at(text, i).expect("char boundary");
        if c.is_whitespace() {
            i = next_at(text, i);
        } else if starts(i, "--") {
            i = text[i..to].find('\n').map_or(to, |n| i + n);
        } else if starts(i, "/*") {
            let from = skip_chars(text, i, 2);
            i = text[from..to].find("*/").map_or(to, |n| from + n + 2);
        } else {
            break;
        }
    }
    i
}

/// Whether the characters at `i` are the keyword `word` (identifier bounds respected).
fn word_at(text: &str, i: usize, word: &str) -> bool {
    let (before, after) = (prev_char(text, i), char_at(text, i));
    before.is_none_or(|c| !c.is_alphanumeric() && c != '_' && c != '$')
        && after.is_some_and(|c| c.is_ascii_alphabetic())
        && text[i..].chars().take(word.len()).map(|c| c.to_ascii_uppercase()).eq(word.chars())
        && char_at(text, skip_chars(text, i, word.len())).is_none_or(|c| !c.is_alphanumeric() && c != '_' && c != '$')
}

/// The index just past the Oracle `q'…'` or `nq'…'` literal at `i` (the end when unclosed). Its
/// delimiter closes with `]`, `}`, `)` or `>` after `[`, `{`, `(` or `<`, else with itself.
fn alternative_quote_end(text: &str, i: usize) -> Option<usize> {
    if prev_char(text, i).is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '$' | '#')) {
        return None;
    }
    let q = if matches!(char_at(text, i), Some('n' | 'N')) { next_at(text, i) } else { i };
    if !matches!(char_at(text, q), Some('q' | 'Q')) || char_n(text, q, 1) != Some('\'') {
        return None;
    }
    let close = match char_n(text, q, 2)? {
        '[' => ']',
        '{' => '}',
        '(' => ')',
        '<' => '>',
        c if c.is_whitespace() => return None,
        c => c,
    };
    let mut j = skip_chars(text, q, 3);
    while j < text.len() {
        if char_at(text, j) == Some(close) && char_n(text, j, 1) == Some('\'') {
            return Some(skip_chars(text, j, 2));
        }
        j = next_at(text, j);
    }
    Some(text.len())
}

/// Whether `AS` or `THEN` at `i` is followed by a Snowflake Scripting block.
fn scripting_body(text: &str, i: usize) -> bool {
    let Some(word) = ["AS", "THEN"].into_iter().find(|w| word_at(text, i, w)) else { return false };
    let body = skip_ws(text, skip_chars(text, i, word.len()));
    if word_at(text, body, "DECLARE") {
        return true;
    }
    if !word_at(text, body, "BEGIN") {
        return false;
    }
    let after = skip_ws(text, skip_chars(text, body, 5));
    char_at(text, after).is_some_and(|c| !matches!(c, ',' | ')' | ';')) && !word_at(text, after, "FROM")
}

/// Whether only whitespace follows `i` until the end of its line.
fn ends_line(text: &str, i: usize) -> bool {
    let mut at = next_at(text, i);
    while at < text.len() {
        let c = char_at(text, at).expect("char boundary");
        if c == '\n' {
            return true;
        }
        if !c.is_whitespace() {
            return false;
        }
        at = next_at(text, at);
    }
    true
}

/// Whether only whitespace precedes `i` since the start of its line.
fn starts_line(text: &str, mut i: usize) -> bool {
    while i > 0 {
        let c = prev_char(text, i).expect("char boundary");
        if c == '\n' {
            return true;
        }
        if !c.is_whitespace() {
            return false;
        }
        i -= c.len_utf8();
    }
    true
}

/// The index of the first non-whitespace character at or after `i`.
fn skip_ws(text: &str, mut i: usize) -> usize {
    while i < text.len() {
        let c = char_at(text, i).expect("char boundary");
        if !c.is_whitespace() {
            return i;
        }
        i = next_at(text, i);
    }
    text.len()
}

/// The statement to run for a caret at `offset` (UTF-16): the one containing
/// it, else the nearest one before it (caret after `;` or on a blank line
/// below), else the next one.
pub fn statement_at(text: &str, offset: u32, driver: DbDriver) -> Option<SqlStatement> {
    statement_at_until(text, offset, driver, None).expect("an uncancellable split")
}

/// [`statement_at`], stopping when `cancel` is set.
pub fn statement_at_until(
    text: &str,
    offset: u32,
    driver: DbDriver,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Option<SqlStatement>> {
    statement_at_until_for(text, offset, driver, false, cancel)
}

/// [`statement_at_until`], with [`split_for`]'s DuckDB literals.
pub fn statement_at_until_for(
    text: &str,
    offset: u32,
    driver: DbDriver,
    duckdb: bool,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Option<SqlStatement>> {
    let all = split_until_for(text, driver, duckdb, cancel)?;
    if let Some(s) = all.iter().find(|s| s.from <= offset && offset <= s.to) {
        return Ok(Some(s.clone()));
    }
    // Between statements: the previous one when only whitespace / `;` separates it from the caret.
    let prev = all.iter().rev().find(|s| s.to <= offset);
    let next = all.iter().find(|s| s.from > offset);
    match (prev, next) {
        (Some(p), Some(n)) => {
            let gap = utf16_slice(text, p.to, offset, cancel)?;
            let blank_lines = gap.matches('\n').count();
            if blank_lines <= 1 { Ok(Some(p.clone())) } else { Ok(Some(n.clone())) }
        }
        (Some(p), None) => Ok(Some(p.clone())),
        (None, n) => Ok(n.cloned()),
    }
}

/// Statements overlapping the UTF-16 range `from..to` (a selection): the
/// selected text itself, split.
pub fn statements_in(text: &str, from: u32, to: u32, driver: DbDriver) -> Vec<SqlStatement> {
    statements_in_until(text, from, to, driver, None).expect("an uncancellable split")
}

/// [`statements_in`], stopping when `cancel` is set.
pub fn statements_in_until(
    text: &str,
    from: u32,
    to: u32,
    driver: DbDriver,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<SqlStatement>> {
    statements_in_until_for(text, from, to, driver, false, cancel)
}

/// [`statements_in_until`], with [`split_for`]'s DuckDB literals.
pub fn statements_in_until_for(
    text: &str,
    from: u32,
    to: u32,
    driver: DbDriver,
    duckdb: bool,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Vec<SqlStatement>> {
    let selected = utf16_slice(text, from, to, cancel)?;
    // A DELIMITER above the selection still holds in it.
    let delimiter = if driver == DbDriver::Mysql {
        split_with(utf16_slice(text, 0, from, cancel)?, driver, duckdb, ";".into(), cancel)?.1
    } else {
        ";".into()
    };
    Ok(split_with(selected, driver, duckdb, delimiter, cancel)?
        .0
        .into_iter()
        .map(|s| SqlStatement { from: s.from + from, to: s.to + from, ..s })
        .collect())
}

fn utf16_slice<'a>(text: &'a str, from: u32, to: u32, cancel: Option<&CancellationToken>) -> IdeResult<&'a str> {
    let mut u = 0u32;
    let (mut a, mut b) = (text.len(), text.len());
    for (n, (i, c)) in text.char_indices().enumerate() {
        if n.is_multiple_of(4096) {
            cancelled(cancel)?;
        }
        if u == from && a == text.len() {
            a = i;
        }
        if u == to {
            b = i;
            break;
        }
        u += c.len_utf16() as u32;
    }
    Ok(if a > b { "" } else { &text[a..b] })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_executable_comments_are_refused_outside_literals() {
        for sql in [
            "SELECT 1 /*!50000 , 2 */",
            "/*! START TRANSACTION READ WRITE; DELETE FROM t; */ SELECT 1",
            "SELECT 1 /*M!100000 , 2 */",
            "select 1 /*m! , 2 */",
            // Also inside a genuine comment: the conservative refusal cannot be bypassed by a
            // future difference between the guard's comment rules and the server's.
            "SELECT 1 -- /*! hidden in a comment */",
            "SELECT 1 # /*! hidden in a comment */",
            "SELECT 1 /* /*! inside a block comment */",
        ] {
            let error = mysql_guard(sql).unwrap_err();
            assert!(error.message.contains("executable comments"), "{sql}: {}", error.message);
        }
        // The same text inside a literal or a quoted identifier is data, not code.
        for sql in [
            "SELECT '/*! DELETE FROM t */'",
            "SELECT \"/*M! x */\", `/*! y */` FROM t",
            "SELECT 'it''s /*! fine */'",
            "SELECT 'a\\' /*! still text */'",
        ] {
            mysql_guard(sql).unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
    }

    #[test]
    fn mysql_dash_comment_uses_mysqls_ascii_rule_like_the_splitter() {
        // U+00A0 (NO-BREAK SPACE) and other Unicode spaces do not start a `--` comment on the
        // server: `--` is two minus signs and the executable comment that follows is code.
        for sql in [
            "SELECT 1 --\u{00a0}/*! x */",
            "SELECT 1 --\u{00a0}/*! FROM (SELECT 1 AS \u{00a0}) d; START TRANSACTION READ WRITE; DELETE FROM users; */",
            "SELECT 1 --\u{00a0}/*! FROM (SELECT 1 AS \u{00a0}) d INTO OUTFILE '/tmp/x' */",
            "SELECT 1 --\u{2003}/*M! DELETE FROM users */",
        ] {
            let error = mysql_guard(sql).unwrap_err();
            assert!(error.message.contains("executable comments"), "{sql}: {}", error.message);
        }
        // An ASCII space, tab or control character after `--` is a comment, as before.
        for sql in ["SELECT 1 -- ordinary comment\n+ 1", "SELECT 1 --\tcomment\n+ 1", "SELECT 1 --\n+ 1"] {
            mysql_guard(sql).unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
        // `split` applies the same rule: the text after `--` is code (and the `;` there splits),
        // so the guard is the layer that refuses the executable comment.
        assert_eq!(
            texts("SELECT 5 --\u{00a0} 1; SELECT 2", DbDriver::Mysql),
            vec!["SELECT 5 --\u{00a0} 1", "SELECT 2"]
        );
        assert_eq!(texts("SELECT 5 -- 1; SELECT 2", DbDriver::Mysql), vec!["SELECT 5 -- 1; SELECT 2"]);
    }

    #[test]
    fn mysql_into_outfile_is_refused_outside_literals_and_comments() {
        for sql in [
            "SELECT * FROM t INTO OUTFILE '/tmp/x'",
            "SELECT * FROM t INTO DUMPFILE '/tmp/x'",
            "SELECT * FROM t INTO/**/OUTFILE '/tmp/x'",
            "SELECT * FROM t INTO /* c */\n OUTFILE '/tmp/x'",
            "select * from t into outfile '/tmp/x'",
        ] {
            let error = mysql_guard(sql).unwrap_err();
            assert!(error.message.contains("INTO OUTFILE"), "{sql}: {}", error.message);
        }
        for sql in [
            "SELECT 'INTO OUTFILE /tmp/x'",
            "SELECT 1 AS outfile, 2 AS dumpfile FROM t",
            "SELECT 1 /* INTO OUTFILE '/tmp/x' */",
            "SELECT 1 -- INTO OUTFILE '/tmp/x'",
            "SELECT @outfile FROM t",
        ] {
            mysql_guard(sql).unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
    }

    #[test]
    fn clickhouse_session_settings_split_after_comments_and_quoted_values() {
        let set = "# leading ;\n/* outer /* nested ; */ tail ; */ SET log_comment='a;b', max_threads=1";
        let query = "SELECT getSetting('log_comment')";
        let script = format!("{set}; {query};");
        let statements: Vec<_> = split(&script, DbDriver::Clickhouse).into_iter().map(|item| item.text).collect();
        assert_eq!(statements, [set, query]);
    }

    fn texts(sql: &str, d: DbDriver) -> Vec<String> {
        split(sql, d).into_iter().map(|s| s.text).collect()
    }

    fn texts_for(sql: &str, d: DbDriver, duckdb: bool) -> Vec<String> {
        split_for(sql, d, duckdb).into_iter().map(|s| s.text).collect()
    }

    #[test]
    fn splits_on_semicolons_outside_literals_and_comments() {
        let sql = "select 'a;b' as x; -- c;d\nselect \"x;y\" from t /* ; */;\n\n-- only a comment;\n";
        assert_eq!(texts(sql, DbDriver::Sqlite), vec!["select 'a;b' as x", "-- c;d\nselect \"x;y\" from t /* ; */"]);
    }

    #[test]
    fn mysql_backticks_hashes_and_backslashes() {
        let sql = "select `a;b`, 'it\\'s;' from t # x;y\n; select 2";
        assert_eq!(texts(sql, DbDriver::Mysql), vec!["select `a;b`, 'it\\'s;' from t # x;y", "select 2"]);
    }

    #[test]
    fn clickhouse_backticks_and_escaped_quotes_keep_statements_intact() {
        let query = r#"SELECT `a\`;b`, "c\";d", 'it\'s;safe'; SELECT 2"#;
        assert_eq!(texts(query, DbDriver::Clickhouse), vec![r#"SELECT `a\`;b`, "c\";d", 'it\'s;safe'"#, "SELECT 2"]);
    }

    #[test]
    fn postgres_dollar_quotes() {
        let sql =
            "create function f() returns int as $$ select 1; $$ language sql; select $1::int; do $x$ begin; end $x$";
        assert_eq!(
            texts(sql, DbDriver::Postgres),
            vec![
                "create function f() returns int as $$ select 1; $$ language sql",
                "select $1::int",
                "do $x$ begin; end $x$"
            ]
        );
    }

    #[test]
    fn duckdb_dollar_bodies_and_escape_strings_over_jdbc() {
        // A DuckDB console is a Jdbc source whose vendor is `duckdb`: its `$$ … $$` bodies and
        // `E'…'` escape strings are literals, and a `;` inside them ends no statement.
        let sql = "create or replace macro m(x) as $$ if x > 0 then x; else 0 end $$; select m(1);";
        assert_eq!(
            texts_for(sql, DbDriver::Jdbc, true),
            vec!["create or replace macro m(x) as $$ if x > 0 then x; else 0 end $$", "select m(1)",]
        );
        assert_eq!(
            texts_for("select $$;delete from t$$ as x;", DbDriver::Jdbc, true),
            vec!["select $$;delete from t$$ as x"],
        );
        assert_eq!(
            texts_for("select $b$;select 2$b$ as x; select 3", DbDriver::Jdbc, true),
            vec!["select $b$;select 2$b$ as x", "select 3"],
        );
        assert_eq!(
            texts_for("select E'it\\'s a ; test' as x;", DbDriver::Jdbc, true),
            vec!["select E'it\\'s a ; test' as x"],
        );
        // `$1` parameters and an unterminated $name open no dollar quote.
        assert_eq!(
            texts_for("select $1, $name from t; select 2", DbDriver::Jdbc, true),
            vec!["select $1, $name from t", "select 2"],
        );
        // Plain `split` keeps its behavior, and postgres reads the same text alike either way.
        assert_eq!(texts_for("select $$;$$ as x;", DbDriver::Jdbc, false).len(), 2);
        assert_eq!(texts_for("select $$;$$ as x;", DbDriver::Postgres, true).len(), 1);
        assert_eq!(texts_for("select $$;$$ as x;", DbDriver::Postgres, false).len(), 1);
    }
    #[test]
    fn postgres_and_sql_server_nest_block_comments() {
        let sql = "/* outer /* inner */ ; DELETE FROM b; */ SELECT 1";
        for driver in [DbDriver::Postgres, DbDriver::SqlServer] {
            assert_eq!(texts(&format!("{sql}; SELECT 2"), driver), vec![sql, "SELECT 2"]);
            assert_eq!(statement_at(sql, 25, driver).map(|s| s.text).as_deref(), Some(sql));
            assert_eq!(texts("/* open /* ; */ ; DELETE FROM b", driver), Vec::<String>::new());
        }
        for driver in [DbDriver::Mysql, DbDriver::Sqlite, DbDriver::Oracle, DbDriver::Snowflake] {
            assert_eq!(texts("/* a /* b */ SELECT 1; SELECT 2", driver), vec!["/* a /* b */ SELECT 1", "SELECT 2"]);
        }
    }

    #[test]
    fn postgres_escape_strings_and_dollars_in_names() {
        for sql in [r"SELECT E'it\'s; DELETE FROM b; --'", r"SELECT e'a\\', E'it''s; \';'"] {
            assert_eq!(texts(&format!("{sql}; SELECT 2"), DbDriver::Postgres), vec![sql, "SELECT 2"]);
            assert_eq!(statement_at(sql, 22, DbDriver::Postgres).map(|s| s.text).as_deref(), Some(sql));
        }
        // A backslash is plain in other strings, also after a word that ends in `e`.
        for sql in [r"SELECT 'a\'", r"SELECT date'\'", r"SELECT U&'\'", r#"SELECT "a\""#] {
            assert_eq!(texts(&format!("{sql}; SELECT 2"), DbDriver::Postgres), vec![sql, "SELECT 2"]);
        }
        // A `$` inside a name opens no dollar quote.
        assert_eq!(
            texts("SELECT a$b$ FROM t; SELECT b$b$ FROM t", DbDriver::Postgres),
            vec!["SELECT a$b$ FROM t", "SELECT b$b$ FROM t"]
        );
    }

    #[test]
    fn postgres_line_comments_end_at_a_carriage_return_like_the_server() {
        // `scan.l` reads `\r` as a newline, so the `;` after it ends the statement; MySQL and
        // SQLite keep a bare `\r` inside the comment.
        let sql = "SELECT 1 --\r; SELECT 2";
        assert_eq!(texts(sql, DbDriver::Postgres), vec!["SELECT 1 --", "SELECT 2"]);
        assert_eq!(texts(sql, DbDriver::Mysql), vec![sql]);
        assert_eq!(texts(sql, DbDriver::Sqlite), vec![sql]);
        assert_eq!(texts("SELECT 1 --\r\n; SELECT 2", DbDriver::Postgres), vec!["SELECT 1 --", "SELECT 2"]);
    }

    #[test]
    fn mysql_double_quoted_strings_and_dashes() {
        let sql = r#"SELECT "say \"hi; DELETE FROM b; \"", 'a''b;', "c"";", `d``;`"#;
        assert_eq!(texts(&format!("{sql}; SELECT 2"), DbDriver::Mysql), vec![sql, "SELECT 2"]);
        assert_eq!(statement_at(sql, 24, DbDriver::Mysql).map(|s| s.text).as_deref(), Some(sql));
        // `--` starts a comment only before whitespace, a control character or the end.
        assert_eq!(texts("SELECT 5--1; SELECT 2", DbDriver::Mysql), vec!["SELECT 5--1", "SELECT 2"]);
        for comment in ["-- a;", "--\ta;", "--"] {
            assert_eq!(texts(&format!("SELECT 5 {comment}\n+ 1; SELECT 2"), DbDriver::Mysql).len(), 2);
            assert_eq!(texts(&format!("SELECT 1; {comment}"), DbDriver::Mysql), vec!["SELECT 1"]);
        }
        for driver in [DbDriver::Postgres, DbDriver::Sqlite, DbDriver::SqlServer, DbDriver::Oracle] {
            assert_eq!(texts("SELECT 5--1; SELECT 2", driver), vec!["SELECT 5--1; SELECT 2"]);
        }
    }

    #[test]
    fn bracketed_and_backtick_names() {
        for (sql, driver) in [
            ("SELECT * FROM [a;b]", DbDriver::SqlServer),
            ("SELECT * FROM [a]];'b]", DbDriver::SqlServer),
            ("SELECT * FROM `a;b`, `c``;'d`", DbDriver::Sqlite),
            ("SELECT * FROM [c;d], [it's]", DbDriver::Sqlite),
            ("SELECT * FROM [e[;]", DbDriver::Sqlite),
        ] {
            assert_eq!(texts(&format!("{sql}; SELECT 2"), driver), vec![sql, "SELECT 2"]);
            assert_eq!(statement_at(sql, 16, driver).map(|s| s.text).as_deref(), Some(sql));
        }
        // Array subscripts and literals elsewhere.
        assert_eq!(texts("SELECT a[1; SELECT 2", DbDriver::Postgres), vec!["SELECT a[1", "SELECT 2"]);
        assert_eq!(texts("SELECT [1; SELECT 2", DbDriver::Clickhouse), vec!["SELECT [1", "SELECT 2"]);
    }

    #[test]
    fn a_selection_keeps_literals_whole() {
        let sql = "SELECT 0; SELECT E'\\';'; SELECT 2";
        let s = statements_in(sql, 10, sql.len() as u32, DbDriver::Postgres);
        assert_eq!(s.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), vec!["SELECT E'\\';'", "SELECT 2"]);
    }

    #[test]
    fn utf16_offsets() {
        let sql = "select '😀';\nselect 2;";
        let s = split(sql, DbDriver::Sqlite);
        assert_eq!((s[0].from, s[0].to), (0, 11));
        assert_eq!((s[1].from, s[1].to), (13, 21));
    }

    fn utf16_len(text: &str) -> u32 {
        text.chars().map(|c| c.len_utf16() as u32).sum()
    }

    fn assert_statement_offsets(sql: &str, statements: &[SqlStatement]) {
        let mut search_from = 0usize;
        for statement in statements {
            let at = sql[search_from..]
                .find(&statement.text)
                .unwrap_or_else(|| panic!("missing statement {:?}", statement.text))
                + search_from;
            assert_eq!(statement.from, utf16_len(&sql[..at]), "{:?}", statement.text);
            assert_eq!(statement.to, statement.from + utf16_len(&statement.text), "{:?}", statement.text);
            search_from = at + statement.text.len();
        }
    }

    #[test]
    fn a_large_script_keeps_statement_text_and_utf16_offsets() {
        let mut sql = String::new();
        let mut expected = Vec::new();
        for n in 0..2500 {
            let statement = format!("select '{n}😀' as \"имя\"");
            sql.push_str(&statement);
            sql.push_str(";\n");
            expected.push(statement);
        }
        sql.push_str("/* 😀 /* nested ; */ tail */\nselect 2;\n");
        expected.push("/* 😀 /* nested ; */ tail */\nselect 2".into());
        let statements = split(&sql, DbDriver::Postgres);
        assert_eq!(statements.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), expected);
        assert_statement_offsets(&sql, &statements);

        let procedure = "CREATE PROCEDURE p()\nBEGIN\n  SELECT '😀';\n  SELECT 2;\nEND";
        let mysql = format!("DELIMITER //\n{procedure} //\nDELIMITER ;\nCALL p();\n");
        let mysql_statements = split(&mysql, DbDriver::Mysql);
        assert_eq!(mysql_statements.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), vec![procedure, "CALL p()"]);
        assert_statement_offsets(&mysql, &mysql_statements);

        let whole = statements_in(&sql, 0, utf16_len(&sql), DbDriver::Postgres);
        assert_eq!(whole, statements);
    }

    #[test]
    fn statement_at_caret() {
        let sql = "select 1;\nselect 2;\n\n\nselect 3";
        let at = |o| statement_at(sql, o, DbDriver::Sqlite).map(|s| s.text);
        assert_eq!(at(0).as_deref(), Some("select 1"));
        assert_eq!(at(9).as_deref(), Some("select 1"), "right after ;");
        assert_eq!(at(12).as_deref(), Some("select 2"));
        assert_eq!(at(20).as_deref(), Some("select 2"), "end of line after ;");
        assert_eq!(at(21).as_deref(), Some("select 3"), "after blank lines, the next one");
        assert_eq!(at(30).as_deref(), Some("select 3"));
        assert_eq!(statement_at("  ", 1, DbDriver::Sqlite), None);
    }

    #[test]
    fn selection() {
        let sql = "x; select 1; select 2; y";
        let s = statements_in(sql, 3, 21, DbDriver::Sqlite);
        assert_eq!(s.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), vec!["select 1", "select 2"]);
        assert_eq!((s[1].from, s[1].to), (13, 21));
    }

    #[test]
    fn oracle_keeps_plsql_blocks_as_one_statement() {
        let block = "begin\n  for r in (select 1 from dual) loop\n    null; -- ;\n  end loop;\nend";
        assert_eq!(
            texts(&format!("{block};\nselect 2;"), DbDriver::Oracle),
            vec![format!("{block};"), "select 2".into()]
        );
        let nested = "declare\n  x number;\nbegin\n  if x = 1 then\n    case when x = 2 then\n      null;\n    end case;\n    begin\n      null;\n    end;\n  end if;\nend";
        assert_eq!(
            texts(&format!("{nested};\nselect 3;"), DbDriver::Oracle),
            vec![format!("{nested};"), "select 3".into()]
        );
        // Plain SQL with CASE is unaffected; END IF does not close a block twice.
        assert_eq!(
            texts("select case when a = 1 then 2 end from t; select 2", DbDriver::Oracle),
            vec!["select case when a = 1 then 2 end from t", "select 2"]
        );
    }

    #[test]
    fn oracle_slash_terminator_and_other_drivers_unaffected() {
        // `END;` ends the block; a following `/` (SQL*Plus's own terminator) adds nothing.
        assert_eq!(
            texts("begin\n  null;\nend;\n/\nselect 2", DbDriver::Oracle),
            vec!["begin\n  null;\nend;", "select 2"]
        );
        // A division is not a terminator.
        assert_eq!(texts("select 1 /\n 2 from dual", DbDriver::Oracle), vec!["select 1 /\n 2 from dual"]);
        assert_eq!(texts("select 'a;b' from t; select 2", DbDriver::Oracle), vec!["select 'a;b' from t", "select 2"]);
    }

    #[test]
    fn oracle_create_units_keep_their_declarations_and_end() {
        let proc = "create or replace procedure p(a number) is\n  x number := 1;\nbegin\n  null;\nend p;";
        assert_eq!(texts(&format!("{proc}\nselect 1 from dual;"), DbDriver::Oracle), vec![proc, "select 1 from dual"]);
        let trigger =
            "CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW\nDECLARE n NUMBER;\nBEGIN\n  :new.id := 1;\nEND;";
        assert_eq!(
            texts(&format!("{trigger}\nselect 2 from dual"), DbDriver::Oracle),
            vec![trigger, "select 2 from dual"]
        );
        // Packages end at `/` (or the end of the script), like in SQL*Plus.
        let spec = "create package k as\n  procedure a;\n  function f return number;\nend k;";
        let body = "create package body k as\n  procedure a is begin null; end;\n  function f return number is begin return 1; end;\nbegin\n  null;\nend k;";
        assert_eq!(
            texts(&format!("{spec}\n/\n{body}\n/\nselect 3 from dual;"), DbDriver::Oracle),
            vec![spec, body, "select 3 from dual"]
        );
        // Other CREATE statements and object types stay plain SQL.
        assert_eq!(
            texts(
                "create view v as select 1 x from dual; create type t as object (a number); select 4",
                DbDriver::Oracle
            ),
            vec!["create view v as select 1 x from dual", "create type t as object (a number)", "select 4"]
        );
    }

    #[test]
    fn oracle_alternative_quoting_keeps_quotes_and_semicolons_inside() {
        assert_eq!(
            texts(
                "INSERT INTO t VALUES (q'[it's]');\nINSERT INTO t VALUES ('x');\nSELECT 1 FROM dual;",
                DbDriver::Oracle
            ),
            vec!["INSERT INTO t VALUES (q'[it's]')", "INSERT INTO t VALUES ('x')", "SELECT 1 FROM dual"]
        );
        // `[`, `{`, `(` and `<` close with their pair, any other delimiter with itself.
        for literal in [
            "q'[a';b]'",
            "q'{a';b}'",
            "q'(a';b)'",
            "q'<a';b>'",
            "q'!a';b!'",
            "Q'#a';b#'",
            "nq'[a';b]'",
            "NQ'|a';b|'",
            "q'[a]b';c]'",
            "q'!!'",
        ] {
            assert_eq!(
                texts(&format!("SELECT {literal} FROM dual; SELECT 2 FROM dual"), DbDriver::Oracle),
                vec![format!("SELECT {literal} FROM dual"), "SELECT 2 FROM dual".into()],
                "{literal}"
            );
        }
        let block = "begin\n  x := q'{it's; done}';\nend;";
        assert_eq!(texts(&format!("{block}\nselect 1 from dual"), DbDriver::Oracle), vec![block, "select 1 from dual"]);
        // A `q` that ends a longer word, or stands alone, quotes nothing.
        assert_eq!(
            texts("select xq'[a;' from t; select q, 'b;' q from t; select 3", DbDriver::Oracle),
            vec!["select xq'[a;' from t", "select q, 'b;' q from t", "select 3"]
        );
        // Unclosed, it swallows the rest like any other quote.
        assert_eq!(texts("select q'[a; select 2", DbDriver::Oracle), vec!["select q'[a; select 2"]);
        // Execute at caret and Execute selection read it alike.
        let sql = "SELECT q'[a;b]' FROM dual; SELECT 2 FROM dual";
        assert_eq!(
            statement_at(sql, 12, DbDriver::Oracle).map(|s| s.text).as_deref(),
            Some("SELECT q'[a;b]' FROM dual")
        );
        let s = statements_in(sql, 0, sql.len() as u32, DbDriver::Oracle);
        assert_eq!(
            s.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            vec!["SELECT q'[a;b]' FROM dual", "SELECT 2 FROM dual"]
        );
        // Other dialects have no alternative quoting.
        assert_eq!(texts("select q'[a';b]'; select 2", DbDriver::Sqlite), vec!["select q'[a'", "b]'; select 2"]);
    }

    #[test]
    fn snowflake_bodies_comments_and_escapes_keep_statements_intact() {
        let procedure = "create procedure p() returns string language javascript as $$ var a = 1; return 'x;y'; $$";
        assert_eq!(
            texts(
                &format!("{procedure};\nselect 2; // done; really\nselect $1, 'it\\'s;here' from @stage;"),
                DbDriver::Snowflake
            ),
            vec![procedure, "select 2", "// done; really\nselect $1, 'it\\'s;here' from @stage"]
        );
        assert_eq!(texts("select 1 / 2; select 3", DbDriver::Snowflake), vec!["select 1 / 2", "select 3"]);
    }

    #[test]
    fn snowflake_unquoted_bodies_and_urls_keep_statements_intact() {
        let task = "create task t warehouse = w as\nbegin\n  insert into a values (1);\n  delete from b;\nend";
        assert_eq!(texts(&format!("{task};\nselect 2;"), DbDriver::Snowflake), vec![task, "select 2"]);
        let procedure = "create procedure p() returns number language sql as\ndeclare\n  n number default 1;\nbegin\n  return n;\nend";
        assert_eq!(texts(&format!("{procedure};\nselect 2"), DbDriver::Snowflake), vec![procedure, "select 2"]);
        let alert =
            "create alert a schedule = '1 minute' if (exists (select 1)) then begin insert into h values (1); end";
        assert_eq!(texts(&format!("{alert}; select 2"), DbDriver::Snowflake), vec![alert, "select 2"]);
        // A column or alias named `begin` opens nothing.
        for plain in [
            "create view v as select 1 as begin, 2 as n",
            "create view v as select a as begin from t",
            "with x as (select 1 as begin) select * from x",
        ] {
            assert_eq!(texts(&format!("{plain}; select 2"), DbDriver::Snowflake), vec![plain, "select 2"]);
        }
        assert_eq!(
            texts(
                "put file:///tmp/a.csv @s; get @s/a.csv file:///tmp/; select 1 // note; here\n; select 2",
                DbDriver::Snowflake
            ),
            vec!["put file:///tmp/a.csv @s", "get @s/a.csv file:///tmp/", "select 1 // note; here", "select 2"]
        );
    }

    #[test]
    fn snowflake_scripting_blocks_are_one_statement_and_transactions_are_not() {
        let block = "DECLARE\n  total NUMBER DEFAULT 0;\n  c CURSOR FOR SELECT n FROM t;\nBEGIN\n  FOR r IN c DO\n    \
                     IF (r.n > 1) THEN total := total + r.n; END IF;\n  END FOR;\n  \
                     LET label := CASE WHEN total > 9 THEN 'big' ELSE 'small' END;\n  \
                     BEGIN\n    INSERT INTO log VALUES (:label);\n  EXCEPTION WHEN OTHER THEN RETURN 'failed';\n  END;\n  \
                     RETURN total;\nEND;";
        assert_eq!(texts(&format!("{block}\nselect 2;"), DbDriver::Snowflake), vec![block, "select 2"]);
        let plain = "BEGIN\n  LET x := 1;\n  WHILE (x < 3) DO x := x + 1; END WHILE;\n  RETURN x;\nEND;";
        assert_eq!(
            texts(&format!("select 1;\n{plain}\nselect 3"), DbDriver::Snowflake),
            vec!["select 1", plain, "select 3"]
        );
        for begin in ["begin", "BEGIN TRANSACTION", "begin work", "BEGIN NAME t1"] {
            assert_eq!(
                texts(&format!("{begin};\ninsert into t values (1);\ncommit;"), DbDriver::Snowflake),
                vec![begin, "insert into t values (1)", "commit"]
            );
        }
        assert_eq!(
            texts("select case when a then 1 end, b from t; select 2", DbDriver::Snowflake),
            vec!["select case when a then 1 end, b from t", "select 2"]
        );
    }

    #[test]
    fn sqlite_triggers_end_at_end_semicolon_like_sqlite3() {
        let trigger = "CREATE TRIGGER a_ins AFTER INSERT ON a BEGIN\n  INSERT INTO log VALUES ('inserted ' || NEW.id);\n  \
                       UPDATE a SET n = n + 1 WHERE id = NEW.id;\nEND";
        assert_eq!(
            texts(&format!("CREATE TABLE log (msg TEXT);\n{trigger};\nINSERT INTO a VALUES (1, 0);"), DbDriver::Sqlite),
            vec!["CREATE TABLE log (msg TEXT)", trigger, "INSERT INTO a VALUES (1, 0)"]
        );
        // Only `;` END `;` ends one, whatever CASE … END and comments it holds.
        let temp = "create temp trigger t after insert on a begin\n  select case when new.id > 0 then 1 end;\n  \
                    select 2; -- ; END ;\n  /* END; */ select 3;\nend\n";
        assert_eq!(texts(&format!("{temp};select 4"), DbDriver::Sqlite), vec![temp.trim_end(), "select 4"]);
        // Execute with the caret in the body runs the whole trigger.
        let console = "CREATE TRIGGER users_gone AFTER DELETE ON users BEGIN\n  INSERT INTO audit VALUES ('gone');\n  \
                       DELETE FROM sessions WHERE expires < datetime('now');\nEND;";
        let caret = console.find("FROM sessions").unwrap() as u32;
        let whole = console.trim_end_matches(';');
        assert_eq!(statement_at(console, caret, DbDriver::Sqlite).map(|s| s.text).as_deref(), Some(whole));
        // A transaction's BEGIN … END is no body.
        assert_eq!(texts("BEGIN; DELETE FROM a; END;", DbDriver::Sqlite), vec!["BEGIN", "DELETE FROM a", "END"]);
    }

    #[test]
    fn postgres_begin_atomic_bodies_like_psql() {
        let procedure = "CREATE PROCEDURE insert_data(a integer, b integer)\nLANGUAGE SQL\nBEGIN ATOMIC\n  \
                         INSERT INTO tbl VALUES (a);\n  INSERT INTO tbl VALUES (b);\nEND";
        let function = "create or replace function classify(x integer) returns text language sql\nbegin atomic\n  \
                        select case when x > 0 then 'pos' else 'neg' end;\nend";
        assert_eq!(
            texts(
                &format!("CREATE TABLE tbl (n integer);\n{procedure};\n{function};\nCALL insert_data(1, 2);"),
                DbDriver::Postgres
            ),
            vec!["CREATE TABLE tbl (n integer)", procedure, function, "CALL insert_data(1, 2)"]
        );
        // Words in parentheses count for nothing, and other statements have no body.
        let named = "CREATE FUNCTION f(begin int) RETURNS int LANGUAGE sql RETURN 1";
        assert_eq!(texts(&format!("{named}; SELECT 2"), DbDriver::Postgres), vec![named, "SELECT 2"]);
        assert_eq!(
            texts("BEGIN; CALL insert_data(1, 2); END; SELECT case when true then 1 end", DbDriver::Postgres),
            vec!["BEGIN", "CALL insert_data(1, 2)", "END", "SELECT case when true then 1 end"]
        );
    }

    #[test]
    fn mysql_delimiter_lines_set_the_terminator_like_the_mysql_client() {
        let procedure = "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND";
        assert_eq!(
            texts(&format!("DELIMITER //\n{procedure} //\nDELIMITER ;\nCALL p();"), DbDriver::Mysql),
            vec![procedure, "CALL p()"]
        );
        // mysqldump's `;;`, a quoted delimiter, a lower-case command and what follows the argument.
        for (command, delimiter) in
            [("DELIMITER ;;", ";;"), ("delimiter '$$'", "$$"), ("  DELIMITER $$ -- the rest is ignored", "$$")]
        {
            assert_eq!(
                texts(&format!("{command}\n{procedure}{delimiter}\nSELECT 3{delimiter}"), DbDriver::Mysql),
                vec![procedure, "SELECT 3"],
                "{command}"
            );
        }
        // Only at the start of a statement; an empty or backslashed argument is no command.
        for sql in ["SELECT 1\nDELIMITER //\n", "DELIMITER\n", "DELIMITER \\\\\n"] {
            assert_eq!(texts(&format!("{sql}SELECT 2"), DbDriver::Mysql), vec![format!("{sql}SELECT 2")]);
        }
        // A selection between the DELIMITER lines runs with the delimiter set above it.
        let script = format!("DELIMITER //\n{procedure} //\nSELECT 3 //\nDELIMITER ;");
        let from = script.find("CREATE").unwrap() as u32;
        let to = script.find("\nDELIMITER ;").unwrap() as u32;
        let selected: Vec<_> = statements_in(&script, from, to, DbDriver::Mysql).into_iter().map(|s| s.text).collect();
        assert_eq!(selected, vec![procedure, "SELECT 3"]);
    }

    #[test]
    fn mysql_routine_bodies_keep_their_statements() {
        let trigger =
            "CREATE TRIGGER t_bi BEFORE INSERT ON t FOR EACH ROW BEGIN\n  SET NEW.a = 1;\n  SET NEW.b = 2;\nEND";
        let procedure = "CREATE DEFINER=`root`@`%` PROCEDURE p(IN n INT)\nBEGIN\n  DECLARE i INT DEFAULT 0;\n  \
                         lbl: LOOP\n    SET i = i + 1;\n    IF i >= n THEN LEAVE lbl; END IF;\n  END LOOP lbl;\n  \
                         CASE WHEN i > 1 THEN SELECT 'many'; ELSE SELECT 'one'; END CASE;\n  \
                         SELECT CASE WHEN i = 3 THEN 'three' END AS c;\nEND";
        let event = "CREATE EVENT e ON SCHEDULE EVERY 1 HOUR ENDS NOW() + INTERVAL 1 DAY DO BEGIN DELETE FROM t; END";
        let function = "CREATE DEFINER = CURRENT_USER() FUNCTION f() RETURNS INT DETERMINISTIC BEGIN\n  \
                        SET @begin = 1;\n  RETURN (SELECT t.end FROM t LIMIT 1);\nEND";
        assert_eq!(
            texts(
                &format!("{trigger};\n{procedure};\n{event};\n{function};\nINSERT INTO t (id) VALUES (1);"),
                DbDriver::Mysql
            ),
            vec![trigger, procedure, event, function, "INSERT INTO t (id) VALUES (1)"]
        );
        // Outside a routine BEGIN starts a transaction.
        assert_eq!(texts("BEGIN; DELETE FROM t; COMMIT", DbDriver::Mysql), vec!["BEGIN", "DELETE FROM t", "COMMIT"]);
    }

    #[test]
    fn mysql_executable_comments_are_statements() {
        // Lines of a mysqldump 8.4 dump: its SETs and triggers are code the server runs.
        let trigger = "/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER `orders_ai` AFTER INSERT \
                       ON `orders` FOR EACH ROW BEGIN\n  UPDATE customers SET orders_count = orders_count + 1 WHERE id = \
                       NEW.customer_id;\nEND */";
        let procedure = "CREATE DEFINER=`root`@`localhost` PROCEDURE `add_order`(IN p_id INT)\nBEGIN\n  \
                         INSERT INTO orders (id) VALUES (p_id);\nEND";
        let dump = format!(
            "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n\
             INSERT INTO `orders` VALUES (10,1,'first; with a semicolon');\n\
             /*!50003 SET character_set_client  = latin1 */ ;\nDELIMITER ;;\n{trigger};;\nDELIMITER ;\n\
             /*!50003 DROP PROCEDURE IF EXISTS `add_order` */;\nDELIMITER ;;\n{procedure} ;;\nDELIMITER ;\n\
             /*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;\n/*M!100100 SET @x = 1 */;\n\
             /* a note */;\n-- Dump completed\n"
        );
        assert_eq!(
            texts(&dump, DbDriver::Mysql),
            vec![
                "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */",
                "INSERT INTO `orders` VALUES (10,1,'first; with a semicolon')",
                "/*!50003 SET character_set_client  = latin1 */",
                trigger,
                "/*!50003 DROP PROCEDURE IF EXISTS `add_order` */",
                procedure,
                "/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */",
                "/*M!100100 SET @x = 1 */",
            ]
        );
        // The `;` inside one stays in it, also without DELIMITER.
        let inline = "/*!50003 TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN SET NEW.n = 1; END */";
        assert_eq!(texts(&format!("{inline};\nSELECT 2"), DbDriver::Mysql), vec![inline, "SELECT 2"]);
        // Elsewhere they are comments.
        for driver in [DbDriver::Postgres, DbDriver::Sqlite, DbDriver::SqlServer] {
            assert_eq!(texts("/*!40101 SET NAMES utf8 */;\nSELECT 2", driver), vec!["SELECT 2"]);
        }
    }

    #[test]
    fn sql_server_go_lines_end_batches_like_sqlcmd() {
        let procedure = "CREATE PROCEDURE p AS\nBEGIN\n  SET NOCOUNT ON;\n  SELECT a FROM t;\nEND";
        assert_eq!(
            texts(&format!("CREATE TABLE t (a int)\nGO\n{procedure}\n  go  -- done\nEXEC p\nGo"), DbDriver::SqlServer),
            vec!["CREATE TABLE t (a int)", procedure, "EXEC p"]
        );
        // GO in a string or comment, `GOTO`, `GO 2` (a repeat count) and `GO;` are not batch terminators:
        // each stays intact (never split at `GO`), while a complete statement before `\nSELECT 2` still splits.
        for sql in ["SELECT 'a\nGO\n'", "/* a\nGO\n*/ SELECT 1", "SELECT 1\nGOTO x", "SELECT 1\nGO 2"] {
            assert_eq!(texts(sql, DbDriver::SqlServer), vec![sql]);
            assert_eq!(texts(&format!("{sql}\nSELECT 2"), DbDriver::SqlServer), vec![sql, "SELECT 2"]);
        }
        assert_eq!(texts("SELECT 1\nGO;\nSELECT 2", DbDriver::SqlServer), vec!["SELECT 1\nGO", "SELECT 2"]);
        let script = format!("SELECT 0\nGO\n{procedure}\nGO\nSELECT 3");
        let caret = script.find("SELECT a").unwrap() as u32;
        assert_eq!(statement_at(&script, caret, DbDriver::SqlServer).map(|s| s.text).as_deref(), Some(procedure));
    }

    #[test]
    fn sql_server_routines_run_to_the_end_of_their_batch() {
        for routine in [
            "CREATE PROCEDURE p AS SELECT 1 AS one; SELECT 2 AS two;",
            "create or alter function f() returns int as begin declare @n int = 1; return @n; end;",
            "ALTER PROC p AS SET NOCOUNT ON; SELECT 1",
            "CREATE TRIGGER tr ON t AFTER INSERT AS INSERT INTO log VALUES (1); INSERT INTO log VALUES (2)",
        ] {
            assert_eq!(texts(routine, DbDriver::SqlServer), vec![routine]);
            assert_eq!(texts(&format!("{routine}\nGO\nEXEC p"), DbDriver::SqlServer), vec![routine, "EXEC p"]);
        }
    }

    #[test]
    fn sql_server_blocks_keep_their_statements() {
        let block =
            "IF OBJECT_ID('t') IS NOT NULL\nBEGIN\n  INSERT INTO t VALUES (2);\n  INSERT INTO t VALUES (3);\nEND";
        let tried = "BEGIN TRY\n  SELECT 1/0 AS boom;\nEND TRY\nBEGIN CATCH\n  \
                     SELECT CASE WHEN ERROR_NUMBER() > 0 THEN 1 END;\n  DECLARE @begin int = 1;\nEND CATCH";
        assert_eq!(
            texts(&format!("{block};\n{tried};\nBEGIN TRAN;\nINSERT INTO t VALUES (4);\nCOMMIT;"), DbDriver::SqlServer),
            vec![block, tried, "BEGIN TRAN", "INSERT INTO t VALUES (4)", "COMMIT"]
        );
    }

    #[test]
    fn client_commands_and_bodies_of_other_dialects_are_sql() {
        for driver in [DbDriver::Postgres, DbDriver::Sqlite, DbDriver::Clickhouse, DbDriver::Jdbc] {
            // `GO` is SQL (kept in statement 1), not a SQL Server batch terminator that would discard `GO`.
            assert_eq!(texts("SELECT 1\nGO\nSELECT 2", driver), vec!["SELECT 1\nGO", "SELECT 2"]);
            assert_eq!(texts("DELIMITER //\nSELECT 1 //", driver), vec!["DELIMITER //\nSELECT 1 //"]);
            assert_eq!(texts("CREATE PROCEDURE p AS SELECT 1; SELECT 2", driver).len(), 2);
        }
    }

    #[test]
    fn splits_complete_statements_across_newlines_without_semicolons() {
        let all_drivers = [
            DbDriver::Sqlite,
            DbDriver::Postgres,
            DbDriver::Mysql,
            DbDriver::SqlServer,
            DbDriver::Clickhouse,
            DbDriver::Oracle,
            DbDriver::Snowflake,
            DbDriver::Jdbc,
        ];
        let sql = "SELECT * FROM users WHERE id = 1\nSELECT * FROM orders WHERE total > 10\n\nDELETE FROM sessions WHERE expired = 1";
        for driver in all_drivers {
            let statements = split(sql, driver);
            assert_eq!(
                statements.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
                vec![
                    "SELECT * FROM users WHERE id = 1",
                    "SELECT * FROM orders WHERE total > 10",
                    "DELETE FROM sessions WHERE expired = 1",
                ],
                "{driver:?}"
            );
            assert_statement_offsets(sql, &statements);
        }

        // Same-line keywords do not split without a semicolon.
        assert_eq!(texts("SELECT 1 SELECT 2", DbDriver::Mysql), vec!["SELECT 1 SELECT 2"]);

        // CRLF, mixed semicolons, UTF-16 offsets (emoji/CJK), and bind placeholders (`?`).
        let mixed = "SELECT '你好😀' FROM users WHERE id = ?\r\nUPDATE users SET name = 'a'\r\nSHOW TABLES;\r\nUSE app\r\nSELECT 2";
        let statements = split(mixed, DbDriver::Mysql);
        assert_eq!(
            statements.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            vec![
                "SELECT '你好😀' FROM users WHERE id = ?",
                "UPDATE users SET name = 'a'",
                "SHOW TABLES",
                "USE app",
                "SELECT 2",
            ]
        );
        assert_statement_offsets(mixed, &statements);
    }

    #[test]
    fn keeps_compound_and_multiline_single_statements_whole_without_semicolons() {
        let cases: &[(&str, DbDriver)] = &[
            // INSERT / REPLACE ... SELECT and INSERT ... WITH ... SELECT
            ("INSERT INTO archive (id, name)\nSELECT id, name FROM users WHERE active = 0", DbDriver::Mysql),
            ("INSERT INTO archive\nSELECT * FROM users", DbDriver::Postgres),
            ("REPLACE INTO archive (id)\nSELECT id FROM users", DbDriver::Mysql),
            ("INSERT INTO archive (id)\nWITH src AS (SELECT id FROM users)\nSELECT id FROM src", DbDriver::Postgres),
            ("INSERT INTO t\nSET a = 1, b = 2", DbDriver::Mysql),
            ("INSERT INTO t\nEXEC sp_rows", DbDriver::SqlServer),
            // CTE WITH ... SELECT / INSERT / UPDATE / DELETE / MERGE
            (
                "WITH a AS (\n  SELECT 1 AS id\n),\nb(id) AS NOT MATERIALIZED (\n  SELECT 2\n)\nSELECT * FROM a JOIN b USING (id)",
                DbDriver::Postgres,
            ),
            ("WITH cte AS (SELECT 1 AS id)\nINSERT INTO t (id)\nSELECT id FROM cte", DbDriver::Postgres),
            ("WITH cte AS (SELECT 1 AS id)\nUPDATE t\nSET x = 1 FROM cte WHERE t.id = cte.id", DbDriver::Postgres),
            ("WITH cte AS (SELECT 1 AS id)\nDELETE FROM t USING cte WHERE t.id = cte.id", DbDriver::Postgres),
            // Set operations (UNION / INTERSECT / EXCEPT / MINUS / DuckDB UNION BY NAME)
            ("SELECT 1\nUNION\nSELECT 2\nUNION ALL\nSELECT 3", DbDriver::Postgres),
            ("SELECT 1\nINTERSECT\nSELECT 2\nEXCEPT\nSELECT 3", DbDriver::Postgres),
            ("SELECT 1 FROM dual\nMINUS\nSELECT 2 FROM dual", DbDriver::Oracle),
            ("SELECT 1\nUNION ALL BY NAME\nSELECT 2", DbDriver::Jdbc),
            ("SELECT 1\nUNION\nWITH cte AS (SELECT 2 AS n)\nSELECT n FROM cte", DbDriver::Postgres),
            // CREATE VIEW / TABLE AS SELECT, WITH CHECK OPTION, WITH NO DATA, MySQL COMMENT
            ("CREATE VIEW v AS\nSELECT * FROM users", DbDriver::Postgres),
            ("CREATE MATERIALIZED VIEW mv AS\nSELECT * FROM users\nWITH NO DATA", DbDriver::Postgres),
            ("CREATE VIEW v AS\nSELECT * FROM users\nWITH LOCAL CHECK OPTION", DbDriver::Postgres),
            ("CREATE TABLE t (id INT)\nWITH (fillfactor = 70)", DbDriver::Postgres),
            ("CREATE TABLE t (id INT)\nCOMMENT 'users table'", DbDriver::Mysql),
            ("CREATE TABLE t AS\nSELECT 1", DbDriver::Mysql),
            ("CREATE SEQUENCE seq\nSTART WITH 1\nINCREMENT BY 1", DbDriver::Postgres),
            // EXPLAIN / PREPARE / DECLARE CURSOR
            ("EXPLAIN\nSELECT * FROM users", DbDriver::Mysql),
            ("EXPLAIN ANALYZE\nSELECT * FROM users", DbDriver::Postgres),
            ("EXPLAIN (ANALYZE, BUFFERS)\nWITH c AS (SELECT 1)\nSELECT * FROM c", DbDriver::Postgres),
            ("EXPLAIN QUERY PLAN\nSELECT * FROM users", DbDriver::Sqlite),
            ("EXPLAIN PLAN FOR\nSELECT 1 FROM dual", DbDriver::Oracle),
            ("PREPARE p (int) AS\nSELECT $1", DbDriver::Postgres),
            ("DECLARE c CURSOR FOR\nSELECT * FROM users", DbDriver::Postgres),
            // UPDATE ... SET and UPSERT (PostgreSQL ON CONFLICT, MySQL ON DUPLICATE KEY)
            ("UPDATE users\nSET name = 'alice'\nWHERE id = 1", DbDriver::Postgres),
            (
                "INSERT INTO users (id, name) VALUES (1, 'a')\nON CONFLICT (id)\nDO\nUPDATE\nSET name = 'b'",
                DbDriver::Postgres,
            ),
            ("INSERT INTO users (id, name) VALUES (1, 'a')\nON DUPLICATE KEY\nUPDATE name = 'b'", DbDriver::Mysql),
            // MERGE ... WHEN MATCHED THEN UPDATE / DELETE / INSERT
            (
                "MERGE INTO target t USING source s ON t.id = s.id\nWHEN MATCHED THEN\nUPDATE\nSET t.v = s.v\nWHEN NOT MATCHED THEN\nINSERT (id, v)\nVALUES (s.id, s.v)",
                DbDriver::Postgres,
            ),
            // ALTER TABLE sub-clauses (ALTER COLUMN, DROP COLUMN/INDEX/CONSTRAINT, RENAME, SET, RESET, ATTACH/DETACH)
            ("ALTER TABLE users\nALTER COLUMN name SET NOT NULL", DbDriver::Postgres),
            ("ALTER TABLE users\nDROP COLUMN legacy_id", DbDriver::Postgres),
            ("ALTER TABLE users\nDROP INDEX idx_email", DbDriver::Mysql),
            ("ALTER TABLE users ADD COLUMN a INT,\nDROP COLUMN b", DbDriver::Postgres),
            ("ALTER TABLE users ADD COLUMN a INT\nDROP COLUMN b", DbDriver::Postgres),
            ("ALTER TABLE users\nRENAME COLUMN a TO b", DbDriver::Postgres),
            ("ALTER TABLE users\nSET SCHEMA archive", DbDriver::Postgres),
            ("ALTER SYSTEM\nRESET work_mem", DbDriver::Postgres),
            ("ALTER TABLE parent\nATTACH PARTITION child FOR VALUES IN (1)", DbDriver::Postgres),
            ("ALTER TABLE parent\nDETACH PARTITION child", DbDriver::Postgres),
            (
                "ALTER TABLE u ADD CONSTRAINT fk FOREIGN KEY (t_id) REFERENCES t(id) ON DELETE\nSET NULL",
                DbDriver::Postgres,
            ),
            // ORDER BY ... DESC, MySQL USE INDEX, WITH ROLLUP, SQL Server WITH (NOLOCK), FOR UPDATE, CASE ... END
            ("SELECT * FROM users\nORDER BY id\nDESC", DbDriver::Mysql),
            ("SELECT * FROM users ORDER BY id\nDESC LIMIT 10", DbDriver::Mysql),
            ("SELECT * FROM users\nUSE INDEX (idx_name)\nWHERE name = 'alice'", DbDriver::Mysql),
            ("SELECT dept, count(*) FROM emp GROUP BY dept\nWITH ROLLUP", DbDriver::Mysql),
            ("SELECT * FROM users\nWITH (NOLOCK)\nWHERE id = 1", DbDriver::SqlServer),
            ("SELECT * FROM users\nFOR\nUPDATE", DbDriver::Postgres),
            ("SELECT * FROM users\nOFFSET 10 ROWS\nFETCH NEXT 5 ROWS ONLY", DbDriver::Postgres),
            ("SELECT\n  CASE\n    WHEN a = 1 THEN 'x'\n    ELSE 'y'\n  END\nFROM t", DbDriver::Postgres),
            // GRANT multiline privilege list & WITH GRANT OPTION
            ("GRANT\nSELECT,\nINSERT,\nUPDATE,\nDELETE\nON users\nTO app_user\nWITH GRANT OPTION", DbDriver::Postgres),
            // Single-statement triggers / rules / DuckDB FROM-first / SQL Server IF & DECLARE batch / ClickHouse FORMAT
            ("CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW\nINSERT INTO log VALUES (NEW.id)", DbDriver::Mysql),
            ("CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW\nEXECUTE FUNCTION audit_fn()", DbDriver::Postgres),
            ("CREATE RULE r AS ON INSERT TO x DO\nINSERT INTO log VALUES (NEW.id)", DbDriver::Postgres),
            ("FROM users\nSELECT id, name", DbDriver::Jdbc),
            ("IF @x > 0\nSELECT 1\nELSE\nSELECT 2", DbDriver::SqlServer),
            ("DECLARE @id INT = 42\nSELECT * FROM users WHERE id = @id", DbDriver::SqlServer),
            ("INSERT INTO logs FORMAT CSV\nSELECT,1\nSHOW,2", DbDriver::Clickhouse),
            // Keyword-named columns / trailing operators / literals & parens
            ("SELECT\n  id,\n  update,\n  delete\nFROM events", DbDriver::Postgres),
            ("SELECT * FROM\nupdate\nWHERE\ndelete = 1", DbDriver::Postgres),
            ("SELECT (\nSELECT 1\n)", DbDriver::Postgres),
            ("SELECT 'line1\nSELECT 2'", DbDriver::Mysql),
            ("CREATE PROCEDURE p() WITH EXECUTE AS OWNER AS SELECT 1", DbDriver::SqlServer),
        ];

        for &(sql, driver) in cases {
            assert_eq!(texts(sql, driver), vec![sql], "must not split ({driver:?}):\n{sql}");
        }
    }

    #[test]
    fn splits_after_completed_compound_ddl_dml_and_comments_without_semicolons() {
        // Compound statements followed by another statement split only at the true boundary.
        let pg = "\
CREATE TABLE users (
  id INT PRIMARY KEY,
  name TEXT
)
INSERT INTO users (id, name)
SELECT id, name FROM staging
ON CONFLICT (id) DO
UPDATE
SET name = EXCLUDED.name
WITH active AS (
  SELECT * FROM users WHERE name IS NOT NULL
)
SELECT * FROM active
ORDER BY id
DESC
ALTER TABLE users ADD COLUMN age INT
DROP TABLE staging
BEGIN
UPDATE users SET age = 1 WHERE id = 1
COMMIT
GRANT SELECT ON users TO reader
WITH GRANT OPTION
COMMENT ON TABLE users IS 'accounts'
DO $$ BEGIN PERFORM 1; END $$
SELECT * FROM users FOR UPDATE
SELECT 1";
        let got = split(pg, DbDriver::Postgres);
        assert_eq!(
            got.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            vec![
                "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  name TEXT\n)",
                "INSERT INTO users (id, name)\nSELECT id, name FROM staging\nON CONFLICT (id) DO\nUPDATE\nSET name = EXCLUDED.name",
                "WITH active AS (\n  SELECT * FROM users WHERE name IS NOT NULL\n)\nSELECT * FROM active\nORDER BY id\nDESC",
                "ALTER TABLE users ADD COLUMN age INT",
                "DROP TABLE staging",
                "BEGIN",
                "UPDATE users SET age = 1 WHERE id = 1",
                "COMMIT",
                "GRANT SELECT ON users TO reader\nWITH GRANT OPTION",
                "COMMENT ON TABLE users IS 'accounts'",
                "DO $$ BEGIN PERFORM 1; END $$",
                "SELECT * FROM users FOR UPDATE",
                "SELECT 1",
            ]
        );
        assert_statement_offsets(pg, &got);

        // MySQL upsert + DESC table + SHOW + SET + RENAME TABLE.
        let mysql = "\
INSERT INTO users (id, name) VALUES (1, 'a')
ON DUPLICATE KEY
UPDATE name = 'b'
DESC users
SET @x = 1
RENAME TABLE old_u TO new_u
SELECT @x";
        assert_eq!(
            texts(mysql, DbDriver::Mysql),
            vec![
                "INSERT INTO users (id, name) VALUES (1, 'a')\nON DUPLICATE KEY\nUPDATE name = 'b'",
                "DESC users",
                "SET @x = 1",
                "RENAME TABLE old_u TO new_u",
                "SELECT @x",
            ]
        );

        // Comments: inline comments stay with statement 1; full-line comments attach to statement 2.
        let commented =
            "SELECT * FROM a -- inline for a\n\n-- leading for b\nSELECT * FROM b\n/* block for c */\nSELECT * FROM c";
        let stmts = split(commented, DbDriver::Postgres);
        assert_eq!(
            stmts.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            vec![
                "SELECT * FROM a -- inline for a",
                "-- leading for b\nSELECT * FROM b",
                "/* block for c */\nSELECT * FROM c",
            ]
        );
        assert_statement_offsets(commented, &stmts);

        // Caret-based statement_at and selection statements_in without semicolons.
        let console = "SELECT * FROM users\nSELECT * FROM orders\n\n\nSELECT * FROM items";
        let at =
            |needle: &str| statement_at(console, console.find(needle).unwrap() as u32, DbDriver::Mysql).map(|s| s.text);
        assert_eq!(at("users").as_deref(), Some("SELECT * FROM users"));
        assert_eq!(at("orders").as_deref(), Some("SELECT * FROM orders"));
        assert_eq!(at("items").as_deref(), Some("SELECT * FROM items"));
        let sel = statements_in(console, 0, console.find("\n\n").unwrap() as u32, DbDriver::Mysql);
        assert_eq!(
            sel.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            vec!["SELECT * FROM users", "SELECT * FROM orders"]
        );

        // SQL Server BEGIN TRY … END TRY BEGIN CATCH … END CATCH stays whole, then splits before SELECT.
        let try_catch = "BEGIN TRY\n  SELECT 1\nEND TRY\nBEGIN CATCH\n  SELECT 2\nEND CATCH\nSELECT 3";
        assert_eq!(
            texts(try_catch, DbDriver::SqlServer),
            vec!["BEGIN TRY\n  SELECT 1\nEND TRY\nBEGIN CATCH\n  SELECT 2\nEND CATCH", "SELECT 3"]
        );
        // CREATE VIEW AS (SELECT ...) completes on closing paren.
        let view_paren = "CREATE VIEW v AS\n(SELECT 1)\nSELECT * FROM v";
        assert_eq!(texts(view_paren, DbDriver::Postgres), vec!["CREATE VIEW v AS\n(SELECT 1)", "SELECT * FROM v"]);
    }

    #[test]
    fn r1_regression_tests_for_compound_statements_edge_cases_and_bounds() {
        // P0-1: T-SQL IF / WHILE after a preceding statement splits BEFORE IF/WHILE, never ripping the guard off its body.
        assert_eq!(
            texts("SET @flag = 0\nIF @flag = 1\nBEGIN\n  DELETE FROM users\nEND", DbDriver::SqlServer),
            vec!["SET @flag = 0", "IF @flag = 1\nBEGIN\n  DELETE FROM users\nEND"]
        );
        assert_eq!(
            texts("SELECT @cnt = COUNT(*) FROM users\nIF @cnt > 0\n  DELETE FROM temp_users", DbDriver::SqlServer),
            vec!["SELECT @cnt = COUNT(*) FROM users", "IF @cnt > 0\n  DELETE FROM temp_users"]
        );
        assert_eq!(
            texts("SET @i = 0\nWHILE @i < 10\n  SET @i = @i + 1", DbDriver::SqlServer),
            vec!["SET @i = 0", "WHILE @i < 10\n  SET @i = @i + 1"]
        );

        // P0-2: Valid multi-line DDL/DML statements that must NOT be falsely split.
        let whole_cases: &[(&str, DbDriver)] = &[
            // MySQL CREATE TABLE (cols) SELECT without AS
            ("CREATE TABLE archive (id INT, name VARCHAR(50))\nSELECT id, name FROM users", DbDriver::Mysql),
            // Oracle MERGE ... UPDATE SET ... DELETE WHERE ...
            (
                "MERGE INTO target t USING source s ON (t.id = s.id)\nWHEN MATCHED THEN\n  UPDATE SET t.v = s.v\n  DELETE WHERE t.v = 0",
                DbDriver::Oracle,
            ),
            // Snowflake GRANT OWNERSHIP ... REVOKE/COPY CURRENT GRANTS and CREATE ... COPY GRANTS
            ("GRANT OWNERSHIP ON TABLE my_table\nTO ROLE analyst\nREVOKE CURRENT GRANTS", DbDriver::Snowflake),
            ("GRANT OWNERSHIP ON TABLE my_table\nTO ROLE analyst\nCOPY CURRENT GRANTS", DbDriver::Snowflake),
            ("CREATE OR REPLACE TABLE mytable (id INT)\nCOPY GRANTS", DbDriver::Snowflake),
            // PostgreSQL CREATE SCHEMA with nested CREATE TABLE / VIEW / GRANT
            (
                "CREATE SCHEMA myschema\n  CREATE TABLE t (id INT)\n  CREATE VIEW v AS SELECT * FROM t\n  GRANT SELECT ON v TO reader",
                DbDriver::Postgres,
            ),
            // MySQL LOAD DATA ... SET and LOAD DATA ... REPLACE INTO TABLE
            ("LOAD DATA INFILE '/tmp/data.csv'\nINTO TABLE users\n(a, @b)\nSET b = @b * 2", DbDriver::Mysql),
            ("LOAD DATA INFILE '/tmp/f.csv'\nREPLACE\nINTO TABLE users", DbDriver::Mysql),
            // PostgreSQL VACUUM FULL \n ANALYZE users
            ("VACUUM FULL\nANALYZE users", DbDriver::Postgres),
            // P1-2: CTE named `data` inside UNION and CREATE VIEW
            ("SELECT 1\nUNION\nWITH data AS (SELECT 2 AS n)\nSELECT n FROM data", DbDriver::Postgres),
            ("CREATE VIEW v AS\nWITH data AS (SELECT 1 AS id)\nSELECT id FROM data", DbDriver::Postgres),
            // P1-3: ALTER COLUMN DROP DEFAULT, INSERT ALL/FIRST, ClickHouse ON CLUSTER, PREPARE AS DML, ON COMMIT DELETE ROWS, ALTER DEFAULT PRIVILEGES
            ("ALTER TABLE users\n  ALTER COLUMN status\n  DROP DEFAULT", DbDriver::Postgres),
            ("ALTER PUBLICATION p ADD TABLE t1\nDROP TABLE t2", DbDriver::Postgres),
            ("INSERT ALL\n  INTO t1 (a) VALUES (x)\n  INTO t2 (b) VALUES (y)\nSELECT x, y FROM src", DbDriver::Oracle),
            ("INSERT FIRST\n  WHEN x > 0 THEN INTO t1 (a) VALUES (x)\nSELECT x FROM src", DbDriver::Snowflake),
            ("ALTER TABLE events ON CLUSTER prod\nDELETE WHERE old = 1", DbDriver::Clickhouse),
            ("ALTER TABLE events ON CLUSTER prod\nUPDATE status = 'done' WHERE id = 1", DbDriver::Clickhouse),
            ("PREPARE upd (int, text) AS\nUPDATE users\nSET name = $2\nWHERE id = $1", DbDriver::Postgres),
            ("PREPARE ins (int, text) AS\nINSERT INTO users (id, name)\nSELECT $1, $2", DbDriver::Postgres),
            ("CREATE TEMP TABLE t (id INT)\nON COMMIT\nDELETE ROWS", DbDriver::Postgres),
            (
                "ALTER DEFAULT PRIVILEGES FOR ROLE owner IN SCHEMA public\nGRANT SELECT ON TABLES TO reader",
                DbDriver::Postgres,
            ),
            ("SELECT a, count() FROM t GROUP BY a\nWITH TOTALS", DbDriver::Clickhouse),
        ];
        for &(sql, driver) in whole_cases {
            assert_eq!(texts(sql, driver), vec![sql], "must not split ({driver:?}):\n{sql}");
        }

        // P1-2: CTE named `data` after another statement splits before WITH, not after CTE.
        assert_eq!(
            texts("SELECT * FROM users\nWITH data AS (SELECT id FROM orders)\nSELECT * FROM data", DbDriver::Postgres),
            vec!["SELECT * FROM users", "WITH data AS (SELECT id FROM orders)\nSELECT * FROM data"]
        );

        // P2-1: `= ON`, `SET NOCOUNT ON`, and unreserved table names (`user`, `event`, `comment`, `level`).
        assert_eq!(
            texts("PRAGMA foreign_keys = ON\nSELECT * FROM users", DbDriver::Sqlite),
            vec!["PRAGMA foreign_keys = ON", "SELECT * FROM users"]
        );
        assert_eq!(
            texts("SET enable_seqscan = on\nSELECT * FROM users", DbDriver::Postgres),
            vec!["SET enable_seqscan = on", "SELECT * FROM users"]
        );
        assert_eq!(
            texts("SET NOCOUNT ON\nSELECT * FROM users", DbDriver::SqlServer),
            vec!["SET NOCOUNT ON", "SELECT * FROM users"]
        );
        assert_eq!(
            texts("SELECT * FROM user\nSELECT * FROM event\nSELECT * FROM comment", DbDriver::Postgres),
            vec!["SELECT * FROM user", "SELECT * FROM event", "SELECT * FROM comment"]
        );
        assert_eq!(
            texts("SHOW TRANSACTION ISOLATION LEVEL\nSELECT 1", DbDriver::Postgres),
            vec!["SHOW TRANSACTION ISOLATION LEVEL", "SELECT 1"]
        );

        // P2-2: `RETURNING *`, `UNLISTEN *`, and trailing `]` (arrays / JSON indexing).
        assert_eq!(
            texts("INSERT INTO users (name) VALUES ('alice') RETURNING *\nSELECT * FROM users", DbDriver::Postgres),
            vec!["INSERT INTO users (name) VALUES ('alice') RETURNING *", "SELECT * FROM users"]
        );
        assert_eq!(
            texts("SELECT ARRAY[1, 2, 3]\nSELECT arr[1]\nSELECT '{}'::text[]\nSELECT 2", DbDriver::Postgres),
            vec!["SELECT ARRAY[1, 2, 3]", "SELECT arr[1]", "SELECT '{}'::text[]", "SELECT 2"]
        );
        assert_eq!(
            texts("SELECT [1, 2, 3]\nSELECT v:items[0]\nSELECT 2", DbDriver::Snowflake),
            vec!["SELECT [1, 2, 3]", "SELECT v:items[0]", "SELECT 2"]
        );

        // P2-3: Top-level parenthesized queries.
        assert_eq!(texts("(SELECT 1)\nSELECT 2", DbDriver::Postgres), vec!["(SELECT 1)", "SELECT 2"]);
        assert_eq!(
            texts(
                "(SELECT * FROM a LIMIT 5)\nUNION ALL\n(SELECT * FROM b LIMIT 5)\nSELECT * FROM c",
                DbDriver::Postgres
            ),
            vec!["(SELECT * FROM a LIMIT 5)\nUNION ALL\n(SELECT * FROM b LIMIT 5)", "SELECT * FROM c"]
        );

        // P2-4: `ORDER BY ...` followed by `\nDESC <table>` splits while `\nDESC` / `\nDESC LIMIT 10` stays whole.
        assert_eq!(
            texts("SELECT * FROM users ORDER BY id\nDESC orders", DbDriver::Mysql),
            vec!["SELECT * FROM users ORDER BY id", "DESC orders"]
        );
        assert_eq!(
            texts("SELECT * FROM users ORDER BY id DESC\nDESC orders", DbDriver::Mysql),
            vec!["SELECT * FROM users ORDER BY id DESC", "DESC orders"]
        );
        assert_eq!(
            texts("SELECT * FROM users ORDER BY id\nDESC WITH FILL", DbDriver::Clickhouse),
            vec!["SELECT * FROM users ORDER BY id\nDESC WITH FILL"]
        );

        // P2-5: ClickHouse expression-style `WITH <expr> AS <alias>`.
        assert_eq!(
            texts("SELECT 1\nWITH 10 AS x\nSELECT x + 1", DbDriver::Clickhouse),
            vec!["SELECT 1", "WITH 10 AS x\nSELECT x + 1"]
        );

        // P2-6: `INSERT ... WITH ... SELECT ... ON DUPLICATE KEY UPDATE` and `INSERT ... SELECT ... FOR UPDATE`.
        assert_eq!(
            texts(
                "INSERT INTO t (id)\nWITH src AS (SELECT 1 AS id)\nSELECT id FROM src\nON DUPLICATE KEY UPDATE id = 1\nSELECT 2",
                DbDriver::Mysql
            ),
            vec![
                "INSERT INTO t (id)\nWITH src AS (SELECT 1 AS id)\nSELECT id FROM src\nON DUPLICATE KEY UPDATE id = 1",
                "SELECT 2",
            ]
        );
        assert_eq!(
            texts("INSERT INTO archive (id)\nSELECT id FROM users FOR UPDATE\nSELECT 1", DbDriver::Postgres),
            vec!["INSERT INTO archive (id)\nSELECT id FROM users FOR UPDATE", "SELECT 1"]
        );

        // Additional transitions after completed compound statements.
        assert_eq!(
            texts("CREATE TABLE archive (id INT)\nSELECT id FROM users\nSELECT 1", DbDriver::Mysql),
            vec!["CREATE TABLE archive (id INT)\nSELECT id FROM users", "SELECT 1"]
        );
        assert_eq!(
            texts("VACUUM FULL\nANALYZE users\nSELECT 1", DbDriver::Postgres),
            vec!["VACUUM FULL\nANALYZE users", "SELECT 1"]
        );
        assert_eq!(
            texts(
                "LOAD DATA INFILE '/tmp/d.csv'\nINTO TABLE users\n(a, @b)\nSET b = @b * 2\nSELECT 1",
                DbDriver::Mysql
            ),
            vec!["LOAD DATA INFILE '/tmp/d.csv'\nINTO TABLE users\n(a, @b)\nSET b = @b * 2", "SELECT 1"]
        );

        // P1-1: Pathological unclosed `[` and repeated `WITH a (\n` must finish linearly (no O(N^2) hang).
        let brackets = format!("SELECT 1\nWITH a ({}", "[".repeat(50_000));
        assert_eq!(split(&brackets, DbDriver::Sqlite).len(), 1);
        assert_eq!(split(&brackets, DbDriver::SqlServer).len(), 1);
        let repeated_with = format!("SELECT 1\n{}", "WITH a (\n".repeat(10_000));
        assert_eq!(split(&repeated_with, DbDriver::Postgres).len(), 1);
    }

    #[test]
    fn r2_regression_tests_for_alter_identifiers_cte_names_and_dialects() {
        let whole_cases: &[(&str, DbDriver)] = &[
            // P0-1: Oracle ALTER TABLE … UPDATE [GLOBAL] INDEXES
            ("ALTER TABLE sales\n  DROP PARTITION p_2020\n  UPDATE GLOBAL INDEXES", DbDriver::Oracle),
            ("ALTER TABLE sales\n  MOVE TABLESPACE users\n  UPDATE INDEXES", DbDriver::Oracle),
            // P0-2: Snowflake ALTER ALERT … MODIFY ACTION and ALTER TASK … MODIFY AS BEGIN … END
            ("ALTER ALERT my_alert\n  MODIFY ACTION\n  DELETE FROM stale_cache", DbDriver::Snowflake),
            ("ALTER TABLE v\n  MODIFY QUERY\n  SELECT 1", DbDriver::Clickhouse),
            ("ALTER TASK my_task\n  MODIFY AS\n  BEGIN\n    DELETE FROM old_rows;\n  END", DbDriver::Snowflake),
            // P1-1: MySQL LOAD DATA with CHARACTER SET before SET clause
            (
                "LOAD DATA INFILE '/tmp/data.csv'\nINTO TABLE users\nCHARACTER SET utf8mb4\nFIELDS TERMINATED BY ','\n(a, @b)\nSET b = @b * 2",
                DbDriver::Mysql,
            ),
            // P1-2: ClickHouse comment containing `as <word>` after trailing WITH clause
            ("GRANT SELECT ON db.t TO alice\nWITH GRANT OPTION -- as requested", DbDriver::Clickhouse),
            // P1-3: `INSERT INTO value`, qualified `schema.set`, `app.login`
            ("INSERT INTO value (id, v)\nSELECT 1, 2", DbDriver::Sqlite),
            ("INSERT INTO value (id, v)\nSELECT 1, 2", DbDriver::Postgres),
            ("UPDATE public.set s\nSET s.v = 2", DbDriver::Postgres),
            ("INSERT INTO public.set (id, v)\nSELECT 1, 2", DbDriver::Postgres),
            ("ALTER TABLE app.login\nUPDATE status = 'done' WHERE id = 1", DbDriver::Clickhouse),
            // P1-4: PostgreSQL unreserved DML keyword as CTE name (`WITH delete AS ...`)
            ("WITH delete AS MATERIALIZED (\n  SELECT 1 AS id\n)\nSELECT * FROM delete", DbDriver::Postgres),
            (
                "WITH delete AS (\n  SELECT 1 AS id\n),\nother AS (\n  SELECT 2 AS id\n)\nSELECT * FROM delete JOIN other USING (id)",
                DbDriver::Postgres,
            ),
            // P1-5: Snowflake INSERT OVERWRITE ALL / FIRST
            (
                "INSERT OVERWRITE ALL\n  INTO t1 (a) VALUES (x)\n  INTO t2 (b) VALUES (y)\nSELECT x, y FROM src",
                DbDriver::Snowflake,
            ),
            // P2-1: Snowflake ALTER TABLE … DROP MASKING POLICY / DROP ROW ACCESS POLICY
            ("ALTER TABLE my_table\n  ALTER COLUMN ssn\n  DROP MASKING POLICY", DbDriver::Snowflake),
            ("ALTER TABLE my_table\n  DROP ROW ACCESS POLICY rap", DbDriver::Snowflake),
            // P2-2: MySQL DEFINER with spaces around @ and PostgreSQL CREATE CONSTRAINT TRIGGER
            (
                "CREATE DEFINER = 'root' @ 'localhost' TRIGGER t_ai\nAFTER INSERT ON orders FOR EACH ROW\nINSERT INTO audit VALUES (NEW.id)",
                DbDriver::Mysql,
            ),
            (
                "CREATE CONSTRAINT TRIGGER tr\nAFTER\nINSERT ON accounts\nFOR EACH ROW EXECUTE FUNCTION f()",
                DbDriver::Postgres,
            ),
            // P2-3: SQL Server ALTER TABLE … DROP COLUMN IF EXISTS
            ("ALTER TABLE dbo.users\n  DROP COLUMN\n  IF EXISTS old_col", DbDriver::SqlServer),
            ("ALTER TABLE dbo.users\n  DROP CONSTRAINT\n  IF EXISTS fk_1", DbDriver::SqlServer),
            // PostgreSQL CREATE POLICY … FOR SELECT
            ("CREATE POLICY p ON t\nFOR\nSELECT\nTO public\nUSING (true)", DbDriver::Postgres),
        ];
        for &(sql, driver) in whole_cases {
            assert_eq!(texts(sql, driver), vec![sql], "must not split ({driver:?}):\n{sql}");
        }

        // Qualified `a.minus` and `t.end` must not corrupt set-op or CASE state.
        assert_eq!(
            texts("SELECT a.minus FROM diffs a WHERE a.id = a.minus\nSELECT 2", DbDriver::Postgres),
            vec!["SELECT a.minus FROM diffs a WHERE a.id = a.minus", "SELECT 2"]
        );
        assert_eq!(
            texts("SELECT CASE WHEN x = 1 THEN t.end ELSE t.start END FROM t\nSELECT 2", DbDriver::Postgres),
            vec!["SELECT CASE WHEN x = 1 THEN t.end ELSE t.start END FROM t", "SELECT 2"]
        );

        // `WITH merge AS (...)` stays With until main SELECT, then splits before next SELECT.
        assert_eq!(
            texts("WITH merge AS (SELECT 1 AS id)\nSELECT * FROM merge\nSELECT 2", DbDriver::Sqlite),
            vec!["WITH merge AS (SELECT 1 AS id)\nSELECT * FROM merge", "SELECT 2"]
        );

        // P2-5: Nameless ALTER targets (`SYSTEM`, `SESSION`, `ACCOUNT`) split before following statements.
        assert_eq!(
            texts("ALTER SYSTEM SET work_mem = '64MB'\nSELECT 1", DbDriver::Postgres),
            vec!["ALTER SYSTEM SET work_mem = '64MB'", "SELECT 1"]
        );
        assert_eq!(
            texts("ALTER SYSTEM RESET ALL\nSELECT 1", DbDriver::Postgres),
            vec!["ALTER SYSTEM RESET ALL", "SELECT 1"]
        );
        assert_eq!(
            texts("ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD'\nSELECT SYSDATE FROM dual", DbDriver::Oracle),
            vec!["ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD'", "SELECT SYSDATE FROM dual"]
        );
        assert_eq!(
            texts("ALTER SESSION SET TIMEZONE = 'UTC'\nALTER SESSION SET QUERY_TAG = 'dev'", DbDriver::Snowflake),
            vec!["ALTER SESSION SET TIMEZONE = 'UTC'", "ALTER SESSION SET QUERY_TAG = 'dev'"]
        );
        assert_eq!(
            texts("ALTER ACCOUNT SET TIMEZONE = 'UTC'\nSELECT CURRENT_TIMESTAMP()", DbDriver::Snowflake),
            vec!["ALTER ACCOUNT SET TIMEZONE = 'UTC'", "SELECT CURRENT_TIMESTAMP()"]
        );

        // P3 fixes: non-PG CREATE SCHEMA, DROP/SHOW/TABLE with keyword names, ClickHouse `(SELECT 2) AS x`, Snowflake CLONE, SQL Server XMLNAMESPACES.
        assert_eq!(
            texts("CREATE SCHEMA app\nCREATE TABLE app.users (id INT)", DbDriver::Mysql),
            vec!["CREATE SCHEMA app", "CREATE TABLE app.users (id INT)"]
        );
        assert_eq!(
            texts("DROP TABLE IF EXISTS update\nSELECT 1", DbDriver::Postgres),
            vec!["DROP TABLE IF EXISTS update", "SELECT 1"]
        );
        assert_eq!(
            texts("SHOW CREATE TABLE update\nSELECT 1", DbDriver::Mysql),
            vec!["SHOW CREATE TABLE update", "SELECT 1"]
        );
        assert_eq!(
            texts("SELECT 1\nWITH (SELECT 2) AS x\nSELECT x", DbDriver::Clickhouse),
            vec!["SELECT 1", "WITH (SELECT 2) AS x\nSELECT x"]
        );
        assert_eq!(
            texts("CREATE TABLE t2 CLONE t1\nSELECT 1", DbDriver::Snowflake),
            vec!["CREATE TABLE t2 CLONE t1", "SELECT 1"]
        );
        assert_eq!(
            texts("SELECT 1\nWITH XMLNAMESPACES ('http://example.com' AS ns)\nSELECT * FROM t", DbDriver::SqlServer),
            vec!["SELECT 1", "WITH XMLNAMESPACES ('http://example.com' AS ns)\nSELECT * FROM t"]
        );

        // P1-2: Pathological 50k `WITH`s on one ClickHouse line finishes linearly (no O(N^2) hang).
        let ch_withs = format!("INSERT INTO t {}", "WITH ".repeat(50_000));
        assert_eq!(split(&ch_withs, DbDriver::Clickhouse).len(), 1);

        // R3 fixes: bare unquoted aliases (`EXPLAIN`, `SHOW`), `VALUES (…)` starters, `END TRANSACTION`.
        assert_eq!(
            texts("CREATE TABLE result AS SELECT 1\nEXPLAIN", DbDriver::Sqlite),
            vec!["CREATE TABLE result AS SELECT 1\nEXPLAIN"]
        );
        assert_eq!(texts("SELECT 1\nSHOW", DbDriver::Postgres), vec!["SELECT 1\nSHOW"]);
        assert_eq!(texts("SELECT 1\nSHOW\nFROM t", DbDriver::Postgres), vec!["SELECT 1\nSHOW\nFROM t"]);
        assert_eq!(texts("VALUES (1)\nVALUES (2)", DbDriver::Postgres), vec!["VALUES (1)", "VALUES (2)"]);
        assert_eq!(
            texts("BEGIN\nUPDATE t SET x = 2\nEND TRANSACTION", DbDriver::Sqlite),
            vec!["BEGIN", "UPDATE t SET x = 2", "END TRANSACTION"]
        );
    }

    #[test]
    fn a_cancelled_split_stops_before_returning_statements() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let sql = "SELECT 1; SELECT 2;";
        let error = split_until(sql, DbDriver::Sqlite, Some(&cancel)).unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        let error = statement_at_until(sql, 0, DbDriver::Sqlite, Some(&cancel)).unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        let error = statements_in_until(sql, 0, 8, DbDriver::Sqlite, Some(&cancel)).unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Cancelled);
        assert_eq!(split(sql, DbDriver::Sqlite).len(), 2);
    }
}
