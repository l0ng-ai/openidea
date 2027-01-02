//! Workarounds for `rcjsuen/dockerfile-language-server-nodejs` (`dockerfile-utils`).
//!
//! `dockerfile-utils` enforces the retired Legacy Builder rule that a multi-source
//! `COPY` / `ADD` destination must literally end with `/` or `\` (`ValidationCode::INVALID_DESTINATION`,
//! code 23, hard-coded as `Error` with no server setting). Modern builders (BuildKit,
//! Buildah/Podman, Kaniko) normalize `.` and `..` as directories; upstream fix
//! `rcjsuen/dockerfile-utils#132` stalled unmerged. Drop code 23 only when the
//! destination token resolves to `.` or `..`, keeping real file errors intact.

use crate::text::{DocText, Encoding, col_to_byte};
use lsp_types as lsp;

pub(crate) const LEGACY_SERVER: &str = "dockerfile-language-server";
pub(crate) const MODERN_SERVER: &str = "docker-language-server";

const SOURCE: &str = "dockerfile-utils";
const INVALID_DESTINATION_CODE: i32 = 23;

pub(crate) fn sanitize_diagnostics(
    server_name: &str,
    text: Option<&DocText>,
    enc: Encoding,
    diagnostics: &mut Vec<lsp::Diagnostic>,
) {
    if server_name != LEGACY_SERVER || diagnostics.is_empty() {
        return;
    }
    let Some(text) = text else { return };
    diagnostics.retain(|d| !is_dot_destination_false_positive(d, text, enc));
}

fn is_dot_destination_false_positive(d: &lsp::Diagnostic, text: &DocText, enc: Encoding) -> bool {
    if d.source.as_deref() != Some(SOURCE) || !is_code_23(&d.code) {
        return false;
    }
    if d.range.start.line != d.range.end.line {
        return false;
    }
    let line = text.line(d.range.start.line as usize);
    let start = col_to_byte(line, d.range.start.character as usize, enc);
    let end = col_to_byte(line, d.range.end.character as usize, enc);
    line.get(start..end).is_some_and(is_dot_directory_destination)
}

fn is_code_23(code: &Option<lsp::NumberOrString>) -> bool {
    match code {
        Some(lsp::NumberOrString::Number(n)) => *n == INVALID_DESTINATION_CODE,
        Some(lsp::NumberOrString::String(s)) => s == "23",
        None => false,
    }
}

/// True when `raw_slice` names `.` or `..` (bare, quoted `"."` / `'..'`, JSON exec
/// string content, or a path whose final segment is `.` / `..` such as `/app/.`).
fn is_dot_directory_destination(raw_slice: &str) -> bool {
    let trimmed = raw_slice.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| trimmed.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(trimmed);
    let tail = unquoted.rsplit(['/', '\\']).next().unwrap_or(unquoted);
    matches!(tail, "." | "..")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text::units;

    const MSG: &str =
        "When using COPY with more than one source file, the destination must be a directory and end with a / or a \\";

    fn diag_for_token(
        line_idx: u32,
        line: &str,
        token: &str,
        enc: Encoding,
        source: Option<&str>,
        code: Option<lsp::NumberOrString>,
    ) -> lsp::Diagnostic {
        let byte_start = line.rfind(token).expect("token in line");
        let byte_end = byte_start + token.len();
        let start = units(&line[..byte_start], enc) as u32;
        let end = units(&line[..byte_end], enc) as u32;
        lsp::Diagnostic {
            range: lsp::Range::new(lsp::Position::new(line_idx, start), lsp::Position::new(line_idx, end)),
            severity: Some(lsp::DiagnosticSeverity::ERROR),
            code,
            source: source.map(str::to_owned),
            message: MSG.to_owned(),
            ..Default::default()
        }
    }

    fn code23_diag(line: &str, token: &str, enc: Encoding) -> lsp::Diagnostic {
        diag_for_token(0, line, token, enc, Some("dockerfile-utils"), Some(lsp::NumberOrString::Number(23)))
    }

    #[test]
    fn filters_dot_and_dotdot_across_shell_quoted_json_and_subpath_forms() {
        let cases = [
            ("COPY go.mod go.sum .", "."),
            ("COPY go.mod go.sum ..", ".."),
            (r#"COPY go.mod go.sum ".""#, r#"".""#),
            ("COPY go.mod go.sum '..'", "'..'"),
            (r#"COPY ["go.mod", "go.sum", "."]"#, "."),
            (r#"COPY ["a", "b", ".."]"#, ".."),
            ("ADD a.tar b.tar .", "."),
            ("COPY go.mod go.sum /app/.", "/app/."),
            ("COPY go.mod go.sum /app/..", "/app/.."),
            (r"COPY go.mod go.sum C:\app\.", r"C:\app\."),
        ];
        for (line, token) in cases {
            let doc = DocText::new(line);
            let mut diags = vec![code23_diag(line, token, Encoding::Utf16)];
            sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut diags);
            assert!(diags.is_empty(), "expected false positive to be filtered for `{line}` (token `{token}`)");
        }

        // String-typed code "23" is also recognized.
        let line = "COPY go.mod go.sum .";
        let doc = DocText::new(line);
        let mut diags = vec![diag_for_token(
            0,
            line,
            ".",
            Encoding::Utf16,
            Some("dockerfile-utils"),
            Some(lsp::NumberOrString::String("23".into())),
        )];
        sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut diags);
        assert!(diags.is_empty());
    }

    #[test]
    fn preserves_real_invalid_destinations_and_other_codes() {
        let real_errors = [
            ("COPY go.mod go.sum not_a_dir", "not_a_dir"),
            (r#"COPY ["go.mod", "go.sum", "not_a_dir"]"#, "not_a_dir"),
            ("COPY go.mod go.sum .env", ".env"),
            ("COPY go.mod go.sum ...", "..."),
            (r#"COPY go.mod go.sum ".'"#, r#".'"#),
            (r#"COPY go.mod go.sum ".'"#, r#"".'"#),
        ];
        for (line, token) in real_errors {
            let doc = DocText::new(line);
            let mut diags = vec![code23_diag(line, token, Encoding::Utf16)];
            sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut diags);
            assert_eq!(diags.len(), 1, "expected real error to be preserved for `{line}` (token `{token}`)");
        }

        // Different code (24) on `.` stays.
        let line = "COPY go.mod go.sum .";
        let doc = DocText::new(line);
        let mut other_code = vec![diag_for_token(
            0,
            line,
            ".",
            Encoding::Utf16,
            Some("dockerfile-utils"),
            Some(lsp::NumberOrString::Number(24)),
        )];
        sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut other_code);
        assert_eq!(other_code.len(), 1);

        // Different diagnostic source stays.
        let mut other_source = vec![diag_for_token(
            0,
            line,
            ".",
            Encoding::Utf16,
            Some("docker-language-server"),
            Some(lsp::NumberOrString::Number(23)),
        )];
        sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut other_source);
        assert_eq!(other_source.len(), 1);

        // Different server name stays untouched.
        let mut other_server = vec![code23_diag(line, ".", Encoding::Utf16)];
        sanitize_diagnostics("docker-language-server", Some(&doc), Encoding::Utf16, &mut other_server);
        assert_eq!(other_server.len(), 1);

        // Multi-line range is never dropped.
        let multi = DocText::new("COPY go.mod \\\n go.sum .");
        let mut multi_diag = vec![lsp::Diagnostic {
            range: lsp::Range::new(lsp::Position::new(0, 0), lsp::Position::new(1, 8)),
            severity: Some(lsp::DiagnosticSeverity::ERROR),
            code: Some(lsp::NumberOrString::Number(23)),
            source: Some("dockerfile-utils".into()),
            message: MSG.to_owned(),
            ..Default::default()
        }];
        sanitize_diagnostics(LEGACY_SERVER, Some(&multi), Encoding::Utf16, &mut multi_diag);
        assert_eq!(multi_diag.len(), 1);
    }

    #[test]
    fn handles_utf8_and_utf16_multibyte_lines_safely() {
        let line = r#"COPY "😀a" "中文b" ."#;
        let doc = DocText::new(line);
        for enc in [Encoding::Utf16, Encoding::Utf8] {
            let mut diags = vec![code23_diag(line, ".", enc)];
            sanitize_diagnostics(LEGACY_SERVER, Some(&doc), enc, &mut diags);
            assert!(diags.is_empty(), "expected `.` on multibyte line to be filtered for {enc:?}");
        }

        // Inverted or out-of-bounds ranges must never panic.
        let mut oob = vec![lsp::Diagnostic {
            range: lsp::Range::new(lsp::Position::new(99, 50), lsp::Position::new(99, 10)),
            severity: Some(lsp::DiagnosticSeverity::ERROR),
            code: Some(lsp::NumberOrString::Number(23)),
            source: Some("dockerfile-utils".into()),
            message: MSG.to_owned(),
            ..Default::default()
        }];
        sanitize_diagnostics(LEGACY_SERVER, Some(&doc), Encoding::Utf16, &mut oob);
        assert_eq!(oob.len(), 1);
    }
}
