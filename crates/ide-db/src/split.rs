//! Splitting SQL scripts into statements (`;`-terminated), aware of string
//! literals, quoted identifiers, comments and PostgreSQL dollar quoting.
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

/// [`split`], stopping when `cancel` is set.
pub fn split_until(text: &str, driver: DbDriver, cancel: Option<&CancellationToken>) -> IdeResult<Vec<SqlStatement>> {
    Ok(split_with(text, driver, ";".into(), cancel)?.0)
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
        if i.is_multiple_of(4096) {
            cancelled(cancel)?;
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
                        defines = ["CREATE", "WITH", "EXECUTE"].into_iter().any(|w| word_at(text, i, w));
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
                    }
                }
                _ if body == Body::Blocks
                    && parens == 0
                    && ["BEGIN", "CASE", "END"].iter().any(|w| keyword_at(text, i, w)) =>
                {
                    i = block_keyword(text, i, driver, &mut depth);
                    has_code = true;
                }
                // Words are read whole: the `E` of `E'…'` starts one, and a `$` inside one quotes nothing.
                _ if postgres && (c.is_alphabetic() || c == '_') => {
                    has_code = true;
                    if matches!(c, 'E' | 'e') && next == Some('\'') {
                        (state, escape_string) = (State::Single, true);
                        i = next_at(text, i);
                    } else {
                        while char_at(text, next_at(text, i))
                            .is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '$'))
                        {
                            i = next_at(text, i);
                        }
                    }
                }
                // Oracle's alternative quoting, `q'[it's]'` or `nq'{…}'`: no `'` or `;` inside ends it.
                'n' | 'N' | 'q' | 'Q' if plsql => {
                    has_code = true;
                    if let Some(end) = alternative_quote_end(text, i) {
                        i = end;
                        continue;
                    }
                }
                '\'' => {
                    state = State::Single;
                    has_code = true;
                }
                '"' => {
                    state = State::Double;
                    has_code = true;
                }
                '`' if mysql || clickhouse || sqlite => {
                    state = State::Backtick;
                    has_code = true;
                }
                '[' if sqlite || sql_server => {
                    state = State::Bracket;
                    has_code = true;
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
                    let at = next_at(text, i);
                    start_u16 = utf16_to(text, start, start_u16, at);
                    start = at;
                    has_code = false;
                    depth = 0;
                    declarations = false;
                    block = false;
                    package = false;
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
                    i = next_at(text, i);
                }
                '/' if snowflake && next == Some('/') => {
                    state = State::LineComment;
                    i = next_at(text, i);
                }
                '$' if postgres || snowflake => {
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
                        i = boundary_at_or_after(text, close);
                        continue;
                    }
                }
                // An unquoted body: `… AS BEGIN … END`, `… AS DECLARE … BEGIN … END`, an alert's
                // `THEN BEGIN … END`. A column named `begin` is followed by `,`, `)`, `;` or FROM.
                _ if defines && !script && depth == 0 && scripting_body(text, i) => {
                    script = true;
                    let body_at = skip_ws(text, skip_chars(text, i, if word_at(text, i, "AS") { 2 } else { 4 }));
                    declarations = word_at(text, body_at, "DECLARE");
                    i = body_at;
                    continue;
                }
                _ if script && word_at(text, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                }
                _ if script && word_at(text, i, "CASE") => depth += 1,
                _ if script && word_at(text, i, "END") => {
                    // `END IF` / `FOR` / `WHILE` / `LOOP` / `REPEAT` close statements that opened no
                    // block; `END` and `END CASE` close what BEGIN and CASE opened.
                    let after = skip_ws(text, skip_chars(text, i, 3));
                    let closing =
                        ["IF", "FOR", "WHILE", "LOOP", "REPEAT", "CASE"].into_iter().find(|w| word_at(text, after, w));
                    if matches!(closing, None | Some("CASE")) && depth > 0 {
                        depth -= 1;
                    }
                    i = closing.map_or(last_char_at(text, i, 3), |w| last_char_at(text, after, w.len()));
                }
                _ if plsql && word_at(text, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                    has_code = true;
                }
                _ if plsql && word_at(text, i, "CASE") || plsql && word_at(text, i, "LOOP") => {
                    depth += 1;
                    has_code = true;
                }
                // `DECLARE … BEGIN … END;` is one block: the declarations of a top-level block
                // end at BEGIN, so their `;` must not split it.
                _ if plsql && word_at(text, i, "DECLARE") => {
                    if depth == 0 {
                        declarations = true;
                    }
                    has_code = true;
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
                }
                '(' => {
                    parens += 1;
                    has_code = true;
                }
                ')' => {
                    parens = parens.saturating_sub(1);
                    has_code = true;
                }
                c if !c.is_whitespace() => has_code = true,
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
                if c == '\n' || (postgres && c == '\r') {
                    state = State::Code;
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
    push(&mut out, start, start_u16, text.len(), has_code);
    Ok((out, delimiter))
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
    let all = split_until(text, driver, cancel)?;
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
    let selected = utf16_slice(text, from, to, cancel)?;
    // A DELIMITER above the selection still holds in it.
    let delimiter = if driver == DbDriver::Mysql {
        split_with(utf16_slice(text, 0, from, cancel)?, driver, ";".into(), cancel)?.1
    } else {
        ";".into()
    };
    Ok(split_with(selected, driver, delimiter, cancel)?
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
        // GO in a string or comment, `GOTO`, `GO 2` (a repeat count) and `GO;` are left to the server.
        for sql in ["SELECT 'a\nGO\n'", "/* a\nGO\n*/ SELECT 1", "SELECT 1\nGOTO x", "SELECT 1\nGO 2"] {
            assert_eq!(texts(&format!("{sql}\nSELECT 2"), DbDriver::SqlServer), vec![format!("{sql}\nSELECT 2")]);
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
            assert_eq!(texts("SELECT 1\nGO\nSELECT 2", driver), vec!["SELECT 1\nGO\nSELECT 2"]);
            assert_eq!(texts("DELIMITER //\nSELECT 1 //", driver), vec!["DELIMITER //\nSELECT 1 //"]);
            assert_eq!(texts("CREATE PROCEDURE p AS SELECT 1; SELECT 2", driver).len(), 2);
        }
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
