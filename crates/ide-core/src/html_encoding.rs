//! The encoding an HTML document names in a `<meta>` element.

use encoding_rs::{Encoding, WINDOWS_1252, X_USER_DEFINED};

/// How far into a document HTML's prescan looks for the `<meta>`.
const PRESCAN_LEN: usize = 1024;

/// [`meta_charset`] of `bytes` that start like an HTML document, for text not known to be HTML:
/// a script or a Markdown file can hold a `<meta>` too.
pub fn declared_encoding(bytes: &[u8]) -> Option<&'static Encoding> {
    starts_as_html(prescanned(bytes)).then(|| meta_charset(bytes)).flatten()
}

/// The encoding named by `<meta charset="…">` or
/// `<meta http-equiv="Content-Type" content="…; charset=…">` in the first 1024 bytes, read as HTML's
/// prescan does: UTF-16 cannot be true, as the name was just read as ASCII, and means UTF-8.
pub fn meta_charset(bytes: &[u8]) -> Option<&'static Encoding> {
    let head = prescanned(bytes).to_ascii_lowercase();
    let mut rest = &head[..];
    loop {
        rest = after(rest, b"<")?;
        if rest.starts_with(b"!--") {
            // `<!-->` is a whole comment.
            rest = after(&rest[1..], b"-->")?;
            continue;
        }
        let tag = rest.strip_prefix(b"/").unwrap_or(rest);
        if !tag.first().is_some_and(u8::is_ascii_alphabetic) {
            // `<!doctype>`, `<?php ?>`, or a `<` in text.
            continue;
        }
        let is_meta = take_while(&mut rest, |b| !b.is_ascii_whitespace() && !b"/>".contains(&b)) == b"meta";
        // What looks like a tag in an attribute of another one is not.
        let label = charset_label(&mut rest);
        if is_meta {
            // Cut off before its end.
            if !rest.starts_with(b">") {
                return None;
            }
            if let Some(encoding) = label.and_then(Encoding::for_label_no_replacement) {
                return Some(if encoding == X_USER_DEFINED { WINDOWS_1252 } else { encoding.output_encoding() });
            }
        }
    }
}

fn prescanned(bytes: &[u8]) -> &[u8] {
    &bytes[..bytes.len().min(PRESCAN_LEN)]
}

/// Whether the first tag of `head`, after comments and an XML declaration, is one that starts a page.
fn starts_as_html(head: &[u8]) -> bool {
    let mut rest = head.trim_ascii_start();
    while let Some(next) = if rest.starts_with(b"<!--") {
        after(&rest[2..], b"-->")
    } else if rest.starts_with(b"<?xml") {
        after(rest, b"?>")
    } else {
        None
    } {
        rest = next.trim_ascii_start();
    }
    [&b"<!doctype html"[..], b"<html", b"<head", b"<meta"].iter().any(|start| {
        rest.split_at_checked(start.len()).is_some_and(|(tag, rest)| {
            tag.eq_ignore_ascii_case(start) && !rest.first().is_some_and(u8::is_ascii_alphanumeric)
        })
    })
}

/// What follows the first `pattern` in `text`.
fn after<'a>(text: &'a [u8], pattern: &[u8]) -> Option<&'a [u8]> {
    let at = text.windows(pattern.len()).position(|w| w == pattern)?;
    Some(&text[at + pattern.len()..])
}

/// The encoding label in the lowercase attributes of a `<meta>` at the start of `rest`, which is left
/// at the `>` of the tag, or empty if there is none.
fn charset_label<'a>(rest: &mut &'a [u8]) -> Option<&'a [u8]> {
    let (mut charset, mut content, mut content_type) = (None, None, false);
    while let Some((name, value)) = attribute(rest) {
        match name {
            b"charset" => charset = charset.or(Some(value)),
            b"content" => content = content.or(Some(value)),
            b"http-equiv" => content_type |= value == b"content-type",
            _ => {}
        }
    }
    charset.or_else(|| content.filter(|_| content_type).and_then(charset_in_content))
}

/// Takes the next attribute off `rest`; `None` at the end of the tag.
fn attribute<'a>(rest: &mut &'a [u8]) -> Option<(&'a [u8], &'a [u8])> {
    take_while(rest, |b| b.is_ascii_whitespace() || b == b'/');
    if rest.first().is_none_or(|&b| b == b'>') {
        return None;
    }
    let name = take_while(rest, |b| !b.is_ascii_whitespace() && !b"/>=".contains(&b));
    take_while(rest, |b| b.is_ascii_whitespace());
    let Some(value) = rest.strip_prefix(b"=") else { return Some((name, b"")) };
    *rest = value.trim_ascii_start();
    let value = match rest.first() {
        Some(&quote @ (b'"' | b'\'')) => {
            *rest = &rest[1..];
            let value = take_while(rest, |b| b != quote);
            *rest = rest.get(1..).unwrap_or_default();
            value
        }
        _ => take_while(rest, |b| !b.is_ascii_whitespace() && b != b'>'),
    };
    Some((name, value))
}

fn take_while<'a>(rest: &mut &'a [u8], matches: impl Fn(u8) -> bool) -> &'a [u8] {
    let (taken, left) = rest.split_at(rest.iter().position(|&b| !matches(b)).unwrap_or(rest.len()));
    *rest = left;
    taken
}

/// The label in `text/html; charset=…`, quoted or not.
fn charset_in_content(content: &[u8]) -> Option<&[u8]> {
    let mut rest = content;
    loop {
        rest = after(rest, b"charset")?.trim_ascii_start();
        let Some(value) = rest.strip_prefix(b"=") else { continue };
        let value = value.trim_ascii_start();
        return match *value.first()? {
            quote @ (b'"' | b'\'') => value[1..].split_at_checked(value[1..].iter().position(|&b| b == quote)?),
            _ => value.split_at_checked(
                value.iter().position(|&b| b.is_ascii_whitespace() || b == b';').unwrap_or(value.len()),
            ),
        }
        .map(|(label, _)| label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::{GBK, SHIFT_JIS, UTF_8, WINDOWS_1251};

    #[test]
    fn reads_the_meta_of_a_page() {
        for (html, expected) in [
            ("<!DOCTYPE html>\n<html><head><meta charset=\"gb2312\">", GBK),
            ("<html lang=ru><META CHARSET=windows-1251 />", WINDOWS_1251),
            ("<head><meta http-equiv=\"Content-Type\" content=\"text/html; charset=Shift_JIS\">", SHIFT_JIS),
            ("<meta name=viewport content=\"width=1\"><meta charset='gbk'>", GBK),
            ("\n<!-- saved from x -->\n<!doctype html PUBLIC \"-//W3C//DTD\"><meta charset=gbk>", GBK),
            ("<?xml version=\"1.0\"?>\n<!DOCTYPE html><html><meta charset=gbk>", GBK),
            ("<html><!-- <meta charset=utf-8> --><meta charset=gbk>", GBK),
            ("<html><!--><meta charset=gbk>", GBK),
            ("<html><meta charset=no-such-name><meta charset=gbk>", GBK),
            ("<html><meta charset=utf-16>", UTF_8),
            ("<html><meta charset=x-user-defined>", WINDOWS_1252),
            // Only a `charset` attribute or the content type names the encoding.
            ("<html><meta name=description content=\"Why charset=utf-8?\"><meta charset=gbk>", GBK),
            ("<html><meta data-charset=utf-8 name=x><meta charset=gbk>", GBK),
            ("<html><meta name=x content=\"a > b\" charset = gbk>", GBK),
            ("<html><meta content='text/html; charset = \"gbk\"' http-equiv=content-type>", GBK),
            ("<html data-page=\"<meta charset=utf-8>\" data-x='<!--'><meta charset=gbk>", GBK),
            ("<html><? a ?>< </p>1<2<meta/charset=gbk>", GBK),
            ("<html><meta = / charset=gbk charset=utf-8/>", GBK),
        ] {
            assert_eq!(declared_encoding(html.as_bytes()), Some(expected), "{html}");
        }
        // A title before the `<meta>` is in the encoding still to be found.
        assert_eq!(declared_encoding(b"<html><title>\xd6\xd0</title><meta charset=gbk>"), Some(GBK));
    }

    #[test]
    fn ignores_everything_else() {
        for html in [
            "",
            "<",
            "<!--",
            "<html>",
            "<html><!-- <meta charset=gbk> -->",
            "<html><!-- <meta charset=gbk>",
            "<html><metadata charset=gbk>",
            "<html><meta charset=\"gbk>",
            "<html><meta charset=gbk",
            "<html><meta charset>",
            "<html><meta charset=>",
            "<html><meta http-equiv=content-type content=\"text/html; charset=\">",
            "<html><meta http-equiv=content-type content=\"text/html; charset='gbk\">",
            "<html><meta content=\"text/html; charset=gbk\">",
            "<html><meta charset=iso-2022-kr>",
            "<html><p>charset=gbk</p>",
        ] {
            assert_eq!(declared_encoding(html.as_bytes()), None, "{html}");
        }
        for text in ["", " "] {
            let padding = " ".repeat(PRESCAN_LEN - "<html><meta charset=gbk>".len());
            let html = format!("<html>{padding}{text}<meta charset=gbk>");
            assert_eq!(declared_encoding(html.as_bytes()), text.is_empty().then_some(GBK));
        }
    }

    #[test]
    fn needs_the_start_of_a_page() {
        for text in [
            "const page = '<html><meta charset=gbk>'",
            "# Encodings\n<meta charset=gbk>",
            "<header><meta charset=gbk></header>",
            "<!-- note -->\ntext <meta charset=gbk>",
            "<svg><meta charset=gbk></svg>",
        ] {
            assert_eq!(declared_encoding(text.as_bytes()), None, "{text}");
            assert_eq!(meta_charset(text.as_bytes()), Some(GBK), "{text}");
        }
    }
}
