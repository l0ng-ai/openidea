//! The encoding an XML declaration names.

use encoding_rs::{Encoding, UTF_16BE, UTF_16LE};

/// How far into a document its XML declaration is looked for.
const DECLARATION_LEN: usize = 1024;

/// The encoding named by the XML declaration `bytes` start with (`<?xml … encoding="GBK"?>`).
/// The declaration was just read as ASCII, so UTF-16 cannot be true and is ignored, like an
/// unknown label.
pub fn declared_encoding(bytes: &[u8]) -> Option<&'static Encoding> {
    let head = &bytes[..bytes.len().min(DECLARATION_LEN)];
    let rest = head.trim_ascii_start().strip_prefix(b"<?xml")?;
    let end = rest.windows(2).position(|pair| pair == b"?>")?;
    let attributes = std::str::from_utf8(&rest[..end]).ok()?;
    // `<?xml-stylesheet … encoding="…"?>` is another instruction.
    if !attributes.starts_with(|c: char| c.is_ascii_whitespace()) {
        return None;
    }
    let (_, value) = attributes.split_once("encoding")?;
    let value = value.trim_start().strip_prefix('=')?.trim_start();
    let quote = value.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let (label, _) = value[1..].split_once(quote)?;
    Encoding::for_label_no_replacement(label.trim().as_bytes())
        .filter(|&encoding| encoding != UTF_16LE && encoding != UTF_16BE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::{GBK, UTF_8, WINDOWS_1251, WINDOWS_1252};

    #[test]
    fn reads_the_declaration() {
        for (text, expected) in [
            (r#"<?xml version="1.0" encoding="GBK"?><a/>"#, GBK),
            (r#"<?xml version="1.0" encoding="utf-8" standalone="yes"?><a/>"#, UTF_8),
            ("<?xml version='1.0'\n  encoding = 'windows-1251' ?>\n<a/>", WINDOWS_1251),
            ("\n<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?>", WINDOWS_1252),
        ] {
            assert_eq!(declared_encoding(text.as_bytes()), Some(expected), "{text}");
        }
        // Text after the declaration is in the declared encoding, not in UTF-8.
        assert_eq!(declared_encoding(b"<?xml version=\"1.0\" encoding=\"GBK\"?><a>\xd6\xd0</a>"), Some(GBK));
    }

    #[test]
    fn ignores_everything_else() {
        for text in [
            "",
            "<?xml",
            "<a encoding=\"GBK\"/>",
            r#"<?xml version="1.0"?><a encoding="GBK"/>"#,
            r#"<?xml-stylesheet encoding="GBK"?><a/>"#,
            r#"<?xml version="1.0" encoding="GBK""#,
            r#"<?xml version="1.0" encoding="GBK?>"#,
            r#"<?xml version="1.0" encoding=GBK?>"#,
            r#"<?xml version="1.0" encoding?>"#,
            r#"<?xml version="1.0" encoding=""?>"#,
            r#"<?xml version="1.0" encoding="X-UNKNOWN"?>"#,
            r#"<?xml version="1.0" encoding="UTF-16"?>"#,
            r#"<?xml version="1.0" encoding="ISO-2022-KR"?>"#,
            r#"text <?xml version="1.0" encoding="GBK"?>"#,
        ] {
            assert_eq!(declared_encoding(text.as_bytes()), None, "{text}");
        }
    }
}
