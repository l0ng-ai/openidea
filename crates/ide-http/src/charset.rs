//! The character encoding of a response body: the one its `Content-Type`, its byte order mark or
//! the document itself declares.

use encoding_rs::{DecoderResult, Encoding, UTF_8};

/// The encoding the `charset` parameter of `content_type` names, when the Encoding Standard knows
/// the name.
pub(crate) fn from_content_type(content_type: &str) -> Option<&'static Encoding> {
    content_type.split(';').skip(1).find_map(|parameter| {
        let (name, value) = parameter.split_once('=')?;
        if !name.trim().eq_ignore_ascii_case("charset") {
            return None;
        }
        Encoding::for_label_no_replacement(value.trim().trim_matches('"').as_bytes())
    })
}

/// Whether `head`, the start of a body, is text in `encoding`; its last character may be cut.
pub(crate) fn starts_as_text(encoding: &'static Encoding, head: &[u8]) -> bool {
    let mut decoder = encoding.new_decoder_without_bom_handling();
    let capacity = decoder.max_utf8_buffer_length_without_replacement(head.len()).unwrap_or_default();
    let (result, _) = decoder.decode_to_string_without_replacement(head, &mut String::with_capacity(capacity), false);
    !matches!(result, DecoderResult::Malformed(..))
}

/// `bytes` as text, in the encoding of their byte order mark, else of `content_type`'s `charset`,
/// else of an HTML `<meta>` or an XML declaration, else UTF-8. Malformed bytes become U+FFFD.
pub(crate) fn decode(content_type: Option<&str>, bytes: &[u8]) -> String {
    let declared = content_type.and_then(|ct| from_content_type(ct).or_else(|| in_document(ct, bytes)));
    declared.unwrap_or(UTF_8).decode(bytes).0.into_owned()
}

/// Stateful decoder for streamed text chunks so multibyte characters split across network reads
/// decode cleanly instead of producing replacement characters.
pub(crate) struct StreamDecoder {
    decoder: encoding_rs::Decoder,
}

impl StreamDecoder {
    pub(crate) fn new(content_type: Option<&str>) -> Self {
        let encoding = content_type.and_then(from_content_type).unwrap_or(UTF_8);
        Self { decoder: encoding.new_decoder() }
    }

    /// Decodes the next chunk, keeping any incomplete trailing multibyte sequence buffered until
    /// more bytes arrive.
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.decode_chunk(bytes, false)
    }

    /// Flushes any trailing incomplete sequence at stream end.
    pub(crate) fn finish(&mut self) -> String {
        self.decode_chunk(&[], true)
    }

    fn decode_chunk(&mut self, bytes: &[u8], last: bool) -> String {
        let Some(capacity) = self.decoder.max_utf8_buffer_length(bytes.len()) else {
            return String::new();
        };
        let mut out = String::with_capacity(capacity);
        let (_result, _read, _had_errors) = self.decoder.decode_to_string(bytes, &mut out, last);
        out
    }
}

fn in_document(content_type: &str, bytes: &[u8]) -> Option<&'static Encoding> {
    let essence = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let named = if essence == "text/html" {
        meta_charset(bytes)
    } else if essence.ends_with("/xml") || essence.ends_with("+xml") {
        xml_encoding(bytes)
    } else {
        None
    };
    // Text that names its encoding in ASCII is not UTF-16, whatever the name says; HTML reads it as UTF-8.
    named.map(Encoding::output_encoding)
}

/// `<meta charset="…">` or `<meta http-equiv="Content-Type" content="…; charset=…">` in the first
/// 1024 bytes, where HTML's prescan looks for it.
fn meta_charset(bytes: &[u8]) -> Option<&'static Encoding> {
    let head = bytes[..bytes.len().min(1024)].to_ascii_lowercase();
    head.split(|&b| b == b'<').skip(1).find_map(|tag| {
        let attributes = tag.strip_prefix(b"meta")?;
        if !attributes.first().is_some_and(|&b| b.is_ascii_whitespace() || b == b'/') {
            return None;
        }
        let end = attributes.iter().position(|&b| b == b'>').unwrap_or(attributes.len());
        named(&attributes[..end], b"charset")
    })
}

/// The `encoding` of an XML declaration: `<?xml version="1.0" encoding="…"?>`.
fn xml_encoding(bytes: &[u8]) -> Option<&'static Encoding> {
    let declaration = bytes.strip_prefix(b"<?xml")?;
    let end = declaration.windows(2).position(|w| w == b"?>")?;
    named(&declaration[..end], b"encoding")
}

/// The encoding labelled by `name="…"`, `name='…'` or an unquoted `name=…` in `text`, found the way
/// HTML extracts a charset from a `<meta>` element.
fn named(text: &[u8], name: &[u8]) -> Option<&'static Encoding> {
    let mut rest = text;
    loop {
        let at = rest.windows(name.len()).position(|w| w == name)?;
        rest = rest[at + name.len()..].trim_ascii_start();
        let Some(value) = rest.strip_prefix(b"=") else { continue };
        let value = value.trim_ascii_start();
        let label = match *value.first()? {
            quote @ (b'"' | b'\'') => {
                let value = &value[1..];
                &value[..value.iter().position(|&b| b == quote)?]
            }
            _ => value.split(|&b| b.is_ascii_whitespace() || b";\"'".contains(&b)).next()?,
        };
        return Encoding::for_label_no_replacement(label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::{GBK, SHIFT_JIS, WINDOWS_1252};

    #[test]
    fn reads_the_charset_parameter() {
        for (content_type, encoding) in [
            ("text/plain; charset=ISO-8859-1", Some(WINDOWS_1252)),
            ("text/html;charset=\"Shift_JIS\"", Some(SHIFT_JIS)),
            ("application/json; q=1; CHARSET = gbk ", Some(GBK)),
            ("text/plain; charset=utf8", Some(UTF_8)),
            ("text/plain; charset=no-such-encoding", None),
            // A name the Encoding Standard maps to `replacement` would decode to one U+FFFD.
            ("text/plain; charset=iso-2022-kr", None),
            ("text/plain", None),
            ("charset=gbk", None),
        ] {
            assert_eq!(from_content_type(content_type), encoding, "{content_type}");
        }
    }

    #[test]
    fn tells_text_in_the_given_encoding() {
        assert!(starts_as_text(UTF_8, "caf\u{e9}".as_bytes()));
        // Where a body was cut.
        assert!(starts_as_text(UTF_8, &"caf\u{e9}".as_bytes()[..4]));
        assert!(!starts_as_text(UTF_8, b"caf\xe9!"));
        assert!(starts_as_text(WINDOWS_1252, b"caf\xe9!"));
        assert!(starts_as_text(GBK, b"\xd6\xd0\xce"));
        assert!(!starts_as_text(GBK, b"\xd6\x00"));
    }

    #[test]
    fn a_byte_order_mark_wins() {
        assert_eq!(decode(Some("text/plain; charset=ISO-8859-1"), b"\xef\xbb\xbfcaf\xc3\xa9"), "caf\u{e9}");
        assert_eq!(decode(Some("application/json"), b"\xff\xfe{\x00}\x00"), "{}");
        assert_eq!(decode(None, b"\xef\xbb\xbf{}"), "{}");
    }

    #[test]
    fn without_a_declaration_the_text_is_utf8() {
        assert_eq!(decode(Some("text/plain"), "caf\u{e9}".as_bytes()), "caf\u{e9}");
        assert_eq!(decode(Some("text/plain"), b"caf\xe9"), "caf\u{fffd}");
        assert_eq!(decode(Some("text/plain; charset=bogus"), b"caf\xe9"), "caf\u{fffd}");
        assert_eq!(decode(None, b"caf\xc3"), "caf\u{fffd}");
        // `<meta>` counts in HTML only, the XML declaration in XML only.
        assert_eq!(decode(Some("text/plain"), b"<meta charset=gbk>\xd6\xd0"), "<meta charset=gbk>\u{fffd}\u{fffd}");
        assert_eq!(
            decode(Some("text/html"), b"<?xml encoding=\"gbk\"?>\xd6\xd0"),
            "<?xml encoding=\"gbk\"?>\u{fffd}\u{fffd}"
        );
    }

    #[test]
    fn finds_the_meta_charset_of_html() {
        let gbk = |html: &str| decode(Some("text/html"), &[html.as_bytes(), b"\xd6\xd0"].concat());
        for html in [
            "<meta charset=gbk>",
            "<!doctype html><html><head><META CHARSET=\"GBK\">",
            "<meta name=viewport content=\"width=device-width\"><meta charset='gbk'/>",
            "<meta http-equiv=\"Content-Type\" content=\"text/html; charset=gbk\">",
            "<meta content='text/html;charset = gbk' http-equiv=content-type>",
        ] {
            assert_eq!(gbk(html), format!("{html}\u{4e2d}"), "{html}");
        }
        for html in ["<metadata charset=gbk>", "<meta charset=\"gbk>", "<p>charset=gbk</p>"] {
            assert_eq!(gbk(html), format!("{html}\u{fffd}\u{fffd}"), "{html}");
        }
        // Only the first 1024 bytes are searched.
        let late = format!("{}<meta charset=gbk>", " ".repeat(1024));
        assert_eq!(gbk(&late), format!("{late}\u{fffd}\u{fffd}"));
        // A page whose `<meta>` says UTF-16 was readable as ASCII, so it is UTF-8.
        assert_eq!(
            decode(Some("text/html"), "<meta charset=utf-16>caf\u{e9}".as_bytes()),
            "<meta charset=utf-16>caf\u{e9}"
        );
    }

    #[test]
    fn finds_the_encoding_of_an_xml_declaration() {
        for content_type in ["application/xml", "text/xml", "application/atom+xml; type=feed"] {
            let xml = b"<?xml version=\"1.0\" encoding='windows-1252' standalone=\"yes\"?><a>\x80</a>";
            assert_eq!(
                decode(Some(content_type), xml),
                "<?xml version=\"1.0\" encoding='windows-1252' standalone=\"yes\"?><a>\u{20ac}</a>",
                "{content_type}"
            );
        }
        // The header's charset comes first.
        let xml = b"<?xml version=\"1.0\" encoding=\"gbk\"?><a>caf\xe9</a>";
        assert_eq!(
            decode(Some("text/xml; charset=iso-8859-1"), xml),
            "<?xml version=\"1.0\" encoding=\"gbk\"?><a>caf\u{e9}</a>"
        );
    }

    #[test]
    fn stream_decoder_handles_multibyte_chars_split_across_chunks() {
        let mut decoder = StreamDecoder::new(Some("text/event-stream; charset=utf-8"));
        let source = "data: 你好🚀\n\n";
        let mut out = String::new();
        for byte in source.as_bytes() {
            out.push_str(&decoder.push(&[*byte]));
        }
        out.push_str(&decoder.finish());
        assert_eq!(out, source);

        // GBK split between lead and trail bytes.
        let mut gbk = StreamDecoder::new(Some("text/plain; charset=gbk"));
        assert_eq!(gbk.push(&[0xd6]), "");
        assert_eq!(gbk.push(&[0xd0]), "\u{4e2d}");
        assert_eq!(gbk.finish(), "");

        // Incomplete trailing UTF-8 sequence flushes as replacement char on finish.
        let mut cut = StreamDecoder::new(Some("text/plain"));
        assert_eq!(cut.push(&[0xe4, 0xbd]), "");
        assert_eq!(cut.finish(), "\u{fffd}");
    }
}
