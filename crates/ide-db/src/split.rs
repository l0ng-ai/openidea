//! Splitting SQL scripts into statements (`;`-terminated), aware of string
//! literals, quoted identifiers, comments and PostgreSQL dollar quoting.
//! MySQL strings take backslash escapes (no `NO_BACKSLASH_ESCAPES`) and double
//! quotes (no `ANSI_QUOTES`), its defaults; the console's lexer.ts reads them alike.
//! Offsets are UTF-16 code units, like everything on the IPC boundary.

use crate::DbDriver;
use serde::{Deserialize, Serialize};
use specta::Type;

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
    let mysql = driver == DbDriver::Mysql;
    let clickhouse = driver == DbDriver::Clickhouse;
    // PL/SQL: `;` inside BEGIN…END / DECLARE…END blocks does not terminate a statement.
    let plsql = driver == DbDriver::Oracle;
    let snowflake = driver == DbDriver::Snowflake;
    let postgres = driver == DbDriver::Postgres;
    let sqlite = driver == DbDriver::Sqlite;
    let sql_server = driver == DbDriver::SqlServer;
    let nested_comments = clickhouse || postgres || sql_server;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    // UTF-16 offset of each char index (plus the end).
    let mut u16_at = Vec::with_capacity(chars.len() + 1);
    let mut u = 0u32;
    for &(_, c) in &chars {
        u16_at.push(u);
        u += c.len_utf16() as u32;
    }
    u16_at.push(u);
    let byte_at = |i: usize| chars.get(i).map_or(text.len(), |c| c.0);

    let mut out = Vec::new();
    let mut state = State::Code;
    let mut start = 0usize;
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
    let push = |out: &mut Vec<SqlStatement>, s: usize, e: usize, has_code: bool| {
        if !has_code {
            return;
        }
        let seg = &text[byte_at(s)..byte_at(e)];
        let lead = seg.len() - seg.trim_start().len();
        let trimmed = seg.trim();
        if trimmed.is_empty() {
            return;
        }
        let lead_chars = seg[..lead].chars().count();
        let len_chars = trimmed.chars().count();
        out.push(SqlStatement {
            from: u16_at[s + lead_chars],
            to: u16_at[s + lead_chars + len_chars],
            text: trimmed.to_owned(),
        });
    };
    while i < chars.len() {
        let c = chars[i].1;
        let next = chars.get(i + 1).map(|c| c.1);
        match state {
            State::Code => match c {
                _ if plsql && !has_code && c.is_alphabetic() => {
                    match plsql_unit(&chars, i) {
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
                    if word_at(&chars, i, "DECLARE") {
                        (script, block, declarations) = (true, true, true);
                    } else if word_at(&chars, i, "BEGIN") {
                        // `BEGIN;`, `BEGIN TRANSACTION`… open a transaction; anything else a block.
                        let after = skip_ws(&chars, i + 5);
                        let transaction = chars.get(after).is_none_or(|&(_, c)| c == ';')
                            || ["TRANSACTION", "WORK", "NAME"].into_iter().any(|w| word_at(&chars, after, w));
                        (script, block) = (!transaction, !transaction);
                    } else {
                        defines = ["CREATE", "WITH", "EXECUTE"].into_iter().any(|w| word_at(&chars, i, w));
                    }
                    has_code = true;
                    // Re-read this character as code (it starts BEGIN / DECLARE).
                    continue;
                }
                ';' if depth == 0 && !declarations && !package => {
                    push(&mut out, start, if block { i + 1 } else { i }, has_code);
                    start = i + 1;
                    has_code = false;
                    block = false;
                    script = false;
                    defines = false;
                }
                ';' => has_code = true,
                // Words are read whole: the `E` of `E'…'` starts one, and a `$` inside one quotes nothing.
                _ if postgres && (c.is_alphabetic() || c == '_') => {
                    has_code = true;
                    if matches!(c, 'E' | 'e') && next == Some('\'') {
                        (state, escape_string) = (State::Single, true);
                        i += 1;
                    } else {
                        while chars.get(i + 1).is_some_and(|&(_, c)| c.is_alphanumeric() || matches!(c, '_' | '$')) {
                            i += 1;
                        }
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
                        let rest = after_nested_block_comment(&text[byte_at(i + 2)..]);
                        let end = text.len() - rest.len();
                        i = chars.partition_point(|&(offset, _)| offset < end);
                        continue;
                    }
                    state = State::BlockComment;
                    i += 1;
                }
                '/' if plsql && ends_line(&chars, i) && starts_line(&chars, i) => {
                    // SQL*Plus block terminator: `/` alone on its line ends the statement.
                    push(&mut out, start, i, has_code);
                    while chars.get(i).is_some_and(|&(_, c)| c != '\n') {
                        i += 1;
                    }
                    start = i + 1;
                    has_code = false;
                    depth = 0;
                    declarations = false;
                    block = false;
                    package = false;
                }
                // MySQL reads `5--1` as a subtraction.
                '-' if next == Some('-')
                    && (!mysql || chars.get(i + 2).is_none_or(|&(_, c)| c == ' ' || c.is_ascii_control())) =>
                {
                    state = State::LineComment;
                    i += 1;
                }
                '#' if mysql || clickhouse => state = State::LineComment,
                // The `//` of `file://…` (PUT, GET) or another URL is not a comment.
                '/' if snowflake && next == Some('/') && chars[..i].last().is_some_and(|&(_, c)| c == ':') => {
                    has_code = true;
                    i += 1;
                }
                '/' if snowflake && next == Some('/') => {
                    state = State::LineComment;
                    i += 1;
                }
                '$' if postgres || snowflake => {
                    // `$tag$ … $tag$` (tag may be empty); `$1` parameters are not quotes.
                    let rest = &text[byte_at(i)..];
                    let tag_len = rest[1..].find('$').filter(|&n| {
                        rest[1..1 + n].chars().all(|c| c.is_alphanumeric() || c == '_')
                            && !rest[1..1 + n].starts_with(|c: char| c.is_ascii_digit())
                    });
                    has_code = true;
                    if let Some(n) = tag_len {
                        let tag = &rest[..n + 2];
                        let body_start = byte_at(i) + tag.len();
                        let close = text[body_start..].find(tag).map_or(text.len(), |p| body_start + p + tag.len());
                        // Jump to the char at byte `close`.
                        while i < chars.len() && chars[i].0 < close {
                            i += 1;
                        }
                        continue;
                    }
                }
                // An unquoted body: `… AS BEGIN … END`, `… AS DECLARE … BEGIN … END`, an alert's
                // `THEN BEGIN … END`. A column named `begin` is followed by `,`, `)`, `;` or FROM.
                _ if defines && !script && depth == 0 && scripting_body(&chars, i) => {
                    script = true;
                    let body = skip_ws(&chars, i + if word_at(&chars, i, "AS") { 2 } else { 4 });
                    declarations = word_at(&chars, body, "DECLARE");
                    i = body - 1;
                }
                _ if script && word_at(&chars, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                }
                _ if script && word_at(&chars, i, "CASE") => depth += 1,
                _ if script && word_at(&chars, i, "END") => {
                    // `END IF` / `FOR` / `WHILE` / `LOOP` / `REPEAT` close statements that opened no
                    // block; `END` and `END CASE` close what BEGIN and CASE opened.
                    let after = skip_ws(&chars, i + 3);
                    let closing = ["IF", "FOR", "WHILE", "LOOP", "REPEAT", "CASE"]
                        .into_iter()
                        .find(|w| word_at(&chars, after, w));
                    if matches!(closing, None | Some("CASE")) && depth > 0 {
                        depth -= 1;
                    }
                    i = closing.map_or(i + 3, |w| after + w.len()) - 1;
                }
                _ if plsql && word_at(&chars, i, "BEGIN") => {
                    depth += 1;
                    declarations = false;
                    has_code = true;
                }
                _ if plsql && word_at(&chars, i, "CASE") || plsql && word_at(&chars, i, "LOOP") => {
                    depth += 1;
                    has_code = true;
                }
                // `DECLARE … BEGIN … END;` is one block: the declarations of a top-level block
                // end at BEGIN, so their `;` must not split it.
                _ if plsql && word_at(&chars, i, "DECLARE") => {
                    if depth == 0 {
                        declarations = true;
                    }
                    has_code = true;
                }
                _ if plsql && word_at(&chars, i, "END") => {
                    // `END IF` closes an IF (which never opened a block); END LOOP / END CASE
                    // close the block their keyword opened. Other ENDs close a block.
                    let after = skip_ws(&chars, i + 3);
                    let closing = ["LOOP", "CASE", "IF"].into_iter().find(|w| word_at(&chars, after, w));
                    if closing != Some("IF") && depth > 0 {
                        depth -= 1;
                    }
                    i = closing.map_or(i + 3, |w| after + w.len()) - 1;
                    has_code = true;
                }
                c if !c.is_whitespace() => has_code = true,
                _ => {}
            },
            State::Single => {
                if (mysql || clickhouse || snowflake || escape_string) && c == '\\' {
                    i += 1;
                } else if c == '\'' {
                    if next == Some('\'') {
                        i += 1;
                    } else {
                        (state, escape_string) = (State::Code, false);
                    }
                }
            }
            State::Double => {
                if (mysql || clickhouse) && c == '\\' {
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
                if clickhouse && (c == '\\' || (c == '`' && next == Some('`'))) {
                    i += 1;
                } else if c == '`' {
                    state = State::Code;
                }
            }
            State::Bracket => {
                if sql_server && c == ']' && next == Some(']') {
                    i += 1;
                } else if c == ']' {
                    state = State::Code;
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
        }
        i += 1;
    }
    push(&mut out, start, chars.len(), has_code);
    out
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

/// What kind of PL/SQL unit, if any, a statement starting at `i` is.
fn plsql_unit(chars: &[(usize, char)], mut i: usize) -> Unit {
    let mut words: Vec<String> = Vec::new();
    while words.len() < 6 {
        let word: String = chars[i.min(chars.len())..]
            .iter()
            .map(|&(_, c)| c)
            .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$')
            .collect();
        if word.is_empty() {
            break;
        }
        i = skip_ws(chars, i + word.chars().count());
        words.push(word.to_ascii_uppercase());
    }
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

/// Whether the characters at `i` are the keyword `word` (identifier bounds respected).
fn word_at(chars: &[(usize, char)], i: usize, word: &str) -> bool {
    let (before, after) = (chars[..i].last().map(|&(_, c)| c), chars.get(i).map(|&(_, c)| c));
    before.is_none_or(|c| !c.is_alphanumeric() && c != '_' && c != '$')
        && after.is_some_and(|c| c.is_ascii_alphabetic())
        && chars[i..].iter().take(word.len()).map(|&(_, c)| c.to_ascii_uppercase()).eq(word.chars())
        && chars.get(i + word.len()).is_none_or(|&(_, c)| !c.is_alphanumeric() && c != '_' && c != '$')
}

/// Whether `AS` or `THEN` at `i` is followed by a Snowflake Scripting block.
fn scripting_body(chars: &[(usize, char)], i: usize) -> bool {
    let Some(word) = ["AS", "THEN"].into_iter().find(|w| word_at(chars, i, w)) else { return false };
    let body = skip_ws(chars, i + word.len());
    if word_at(chars, body, "DECLARE") {
        return true;
    }
    if !word_at(chars, body, "BEGIN") {
        return false;
    }
    let after = skip_ws(chars, body + 5);
    chars.get(after).is_some_and(|&(_, c)| !matches!(c, ',' | ')' | ';')) && !word_at(chars, after, "FROM")
}

/// Whether only whitespace follows `i` until the end of its line.
fn ends_line(chars: &[(usize, char)], i: usize) -> bool {
    chars[i + 1..].iter().take_while(|&&(_, c)| c != '\n').all(|&(_, c)| c.is_whitespace())
}

/// Whether only whitespace precedes `i` since the start of its line.
fn starts_line(chars: &[(usize, char)], i: usize) -> bool {
    chars[..i].iter().rev().take_while(|&&(_, c)| c != '\n').all(|&(_, c)| c.is_whitespace())
}

/// The index of the first non-whitespace character at or after `i`.
fn skip_ws(chars: &[(usize, char)], i: usize) -> usize {
    chars[i..].iter().position(|&(_, c)| !c.is_whitespace()).map_or(chars.len(), |n| i + n)
}

/// The statement to run for a caret at `offset` (UTF-16): the one containing
/// it, else the nearest one before it (caret after `;` or on a blank line
/// below), else the next one.
pub fn statement_at(text: &str, offset: u32, driver: DbDriver) -> Option<SqlStatement> {
    let all = split(text, driver);
    if let Some(s) = all.iter().find(|s| s.from <= offset && offset <= s.to) {
        return Some(s.clone());
    }
    // Between statements: the previous one when only whitespace / `;` separates it from the caret.
    let prev = all.iter().rev().find(|s| s.to <= offset);
    let next = all.iter().find(|s| s.from > offset);
    match (prev, next) {
        (Some(p), Some(n)) => {
            let gap = utf16_slice(text, p.to, offset);
            let blank_lines = gap.matches('\n').count();
            if blank_lines <= 1 { Some(p.clone()) } else { Some(n.clone()) }
        }
        (Some(p), None) => Some(p.clone()),
        (None, n) => n.cloned(),
    }
}

/// Statements overlapping the UTF-16 range `from..to` (a selection): the
/// selected text itself, split.
pub fn statements_in(text: &str, from: u32, to: u32, driver: DbDriver) -> Vec<SqlStatement> {
    let selected = utf16_slice(text, from, to);
    split(selected, driver).into_iter().map(|s| SqlStatement { from: s.from + from, to: s.to + from, ..s }).collect()
}

fn utf16_slice(text: &str, from: u32, to: u32) -> &str {
    let mut u = 0u32;
    let (mut a, mut b) = (text.len(), text.len());
    for (i, c) in text.char_indices() {
        if u == from && a == text.len() {
            a = i;
        }
        if u == to {
            b = i;
            break;
        }
        u += c.len_utf16() as u32;
    }
    if a > b { "" } else { &text[a..b] }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
