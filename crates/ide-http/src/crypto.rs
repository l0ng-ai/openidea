//! `crypto` / `crypto.hmac` for pre-request scripts. Response handlers do not get this object.
//!
//! Builders accumulate in JavaScript and call [`digest_json`] once from `digest()`.

use crate::budget::Budget;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use md5::Md5;
use serde::Deserialize;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};

#[derive(Deserialize)]
struct Spec {
    alg: String,
    hmac: bool,
    parts: Vec<Part>,
    #[serde(default)]
    secret: Option<Part>,
}

#[derive(Deserialize)]
struct Part {
    k: String,
    v: String,
    #[serde(default)]
    u: bool,
}

/// `spec` is the JSON a builder's `digest()` sends. Returns `{"hex","b64","b64url"}`.
pub(crate) fn digest_json(spec: &str, budget: &Budget) -> Result<String, String> {
    let spec: Spec = serde_json::from_str(spec).map_err(|e| e.to_string())?;
    let data = decode_parts(&spec.parts, budget)?;
    let bytes = if spec.hmac {
        let key = match &spec.secret {
            Some(part) => decode_part(part, budget)?,
            None => Vec::new(),
        };
        hmac_bytes(&spec.alg, &key, &data, budget)?
    } else {
        hash_bytes(&spec.alg, &data, budget)?
    };
    Ok(format!(
        r#"{{"hex":"{}","b64":"{}","b64url":"{}"}}"#,
        to_hex(&bytes),
        STANDARD.encode(&bytes),
        URL_SAFE.encode(&bytes),
    ))
}

fn decode_parts(parts: &[Part], budget: &Budget) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    for part in parts {
        out.extend(decode_part(part, budget)?);
    }
    Ok(out)
}

fn decode_part(part: &Part, budget: &Budget) -> Result<Vec<u8>, String> {
    if !budget.charge(part.v.len() + size_of::<Part>()) {
        return Err("crypto input exceeds budget".into());
    }
    match part.k.as_str() {
        "text" => Ok(part.v.as_bytes().to_vec()),
        "hex" => decode_hex(&part.v, budget),
        "b64" => decode_b64(&part.v, part.u),
        other => Err(format!("unknown crypto input {other}")),
    }
}

fn decode_hex(text: &str, budget: &Budget) -> Result<Vec<u8>, String> {
    let text = text.trim();
    if !text.len().is_multiple_of(2) || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid hex".into());
    }
    (0..text.len())
        .step_by(2)
        .map(|i| {
            if i % 32768 == 0 {
                budget.check().map_err(|e| e.message)?;
            }
            u8::from_str_radix(&text[i..i + 2], 16).map_err(|e| e.to_string())
        })
        .collect()
}

fn decode_b64(text: &str, url_safe: bool) -> Result<Vec<u8>, String> {
    let text = text.trim();
    let decoded = if url_safe {
        URL_SAFE.decode(text).or_else(|_| URL_SAFE_NO_PAD.decode(text))
    } else {
        STANDARD.decode(text).or_else(|_| STANDARD_NO_PAD.decode(text))
    };
    decoded.map_err(|e| e.to_string())
}

fn hash<D: Digest>(data: &[u8], budget: &Budget) -> Result<Vec<u8>, String> {
    let mut digest = D::new();
    for chunk in data.chunks(32768) {
        budget.check().map_err(|e| e.message)?;
        digest.update(chunk);
    }
    Ok(digest.finalize().to_vec())
}

fn hash_bytes(alg: &str, data: &[u8], budget: &Budget) -> Result<Vec<u8>, String> {
    Ok(match alg {
        "sha1" => hash::<Sha1>(data, budget)?,
        "sha256" => hash::<Sha256>(data, budget)?,
        "sha384" => hash::<Sha384>(data, budget)?,
        "sha512" => hash::<Sha512>(data, budget)?,
        "md5" => hash::<Md5>(data, budget)?,
        other => return Err(format!("{other} is not supported in pre-request scripts")),
    })
}

fn hmac_bytes(alg: &str, key: &[u8], data: &[u8], budget: &Budget) -> Result<Vec<u8>, String> {
    match alg {
        "sha1" => mac::<Hmac<Sha1>>(key, data, budget),
        "sha256" => mac::<Hmac<Sha256>>(key, data, budget),
        "sha384" => mac::<Hmac<Sha384>>(key, data, budget),
        "sha512" => mac::<Hmac<Sha512>>(key, data, budget),
        "md5" => mac::<Hmac<Md5>>(key, data, budget),
        other => Err(format!("{other} is not supported in pre-request scripts")),
    }
}

fn mac<M: Mac + KeyInit>(key: &[u8], data: &[u8], budget: &Budget) -> Result<Vec<u8>, String> {
    let mut mac = M::new_from_slice(key).map_err(|e| e.to_string())?;
    for chunk in data.chunks(32768) {
        budget.check().map_err(|e| e.message)?;
        mac.update(chunk);
    }
    Ok(mac.finalize().into_bytes().to_vec())
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0xf) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse::Script;
    use crate::script::{PreRequestError, run_handlers, run_http_pre_request};
    use ide_core::CancellationToken;
    use std::collections::HashMap;

    const JEFE: &str = "what do ya want for nothing?";

    fn expr(body: &str) -> String {
        let http = format!("< {{%\nrequest.variables.set(\"out\", {body});\n%}}\nGET https://example.com/\n");
        let out = run_http_pre_request(&http, &HashMap::new(), &HashMap::new(), false, None, &CancellationToken::new())
            .unwrap_or_else(|e| panic!("{e:?}"));
        out.request_vars["out"].clone()
    }

    fn err(source: &str) -> String {
        let http = format!("< {{%\n{source}\n%}}\nGET https://example.com/\n");
        match run_http_pre_request(&http, &HashMap::new(), &HashMap::new(), false, None, &CancellationToken::new()) {
            Err(PreRequestError::Failed(message)) => message,
            other => panic!("expected a script error, got {other:?}"),
        }
    }

    #[test]
    fn hmac_sha256_rfc4231() {
        let hex =
            expr(&format!(r#"crypto.hmac.sha256().withTextSecret("Jefe").updateWithText("{JEFE}").digest().toHex()"#));
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn hmac_sha384_rfc4231() {
        let hex =
            expr(&format!(r#"crypto.hmac.sha384().withTextSecret("Jefe").updateWithText("{JEFE}").digest().toHex()"#));
        assert_eq!(
            hex,
            "af45d2e376484031617f78d2b58a6b1b9c7ef464f5a01b47e42ec3736322445e8e2240ca5e69e2c78b3239ecfab21649"
        );
    }

    #[test]
    fn hmac_sha512_rfc4231() {
        let hex =
            expr(&format!(r#"crypto.hmac.sha512().withTextSecret("Jefe").updateWithText("{JEFE}").digest().toHex()"#));
        assert_eq!(
            hex,
            "164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea2505549758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737"
        );
    }

    #[test]
    fn hmac_sha1_and_md5_spec_vectors() {
        let sha1 =
            expr(&format!(r#"crypto.hmac.sha1().withTextSecret("Jefe").updateWithText("{JEFE}").digest().toHex()"#));
        assert_eq!(sha1, "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");
        let md5 =
            expr(&format!(r#"crypto.hmac.md5().withTextSecret("Jefe").updateWithText("{JEFE}").digest().toHex()"#));
        assert_eq!(md5, "750c783e6ab0b503eaa86e310a5db738");
    }

    #[test]
    fn hashes_of_abc() {
        let cases = [
            ("sha1", "a9993e364706816aba3e25717850c26c9cd0d89d"),
            ("sha256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            (
                "sha384",
                "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
            ),
            (
                "sha512",
                "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
            ),
            ("md5", "900150983cd24fb0d6963f7d28e17f72"),
        ];
        for (alg, hex) in cases {
            assert_eq!(expr(&format!(r#"crypto.{alg}().updateWithText("abc").digest().toHex()"#)), hex, "{alg}");
        }
    }

    #[test]
    fn hex_key_split_updates_and_base64() {
        let b64 = expr(
            r#"crypto.hmac.sha256().withHexSecret("4a656665").updateWithText("what do ya want ").updateWithText("for nothing?").digest().toBase64()"#,
        );
        assert_eq!(b64, "W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM=");
    }

    #[test]
    fn hex_and_base64_inputs_match_text() {
        let text = expr(r#"crypto.sha256().updateWithText("abc").digest().toHex()"#);
        assert_eq!(expr(r#"crypto.sha256().updateWithHex("616263").digest().toHex()"#), text);
        assert_eq!(expr(r#"crypto.sha256().updateWithBase64("YWJj").digest().toHex()"#), text);
        assert_eq!(expr(r#"crypto.sha256().updateWithHex("61").updateWithHex("6263").digest().toHex()"#), text);
    }

    #[test]
    fn url_safe_base64_round_trips_key_and_data() {
        // Standard `++//` and url-safe `--__` are the same three bytes.
        let hex = expr(r#"crypto.sha256().updateWithBase64("--__", true).digest().toHex()"#);
        let standard = expr(r#"crypto.sha256().updateWithBase64("++//", false).digest().toHex()"#);
        assert_eq!(hex, standard);
        assert_eq!(hex, to_hex(Sha256::digest([0xfb, 0xef, 0xff]).as_slice()));
        let mac =
            expr(r#"crypto.hmac.sha256().withBase64Secret("--__", true).updateWithBase64("++//").digest().toHex()"#);
        let mac_std = expr(
            r#"crypto.hmac.sha256().withBase64Secret("++//", false).updateWithBase64("--__", true).digest().toHex()"#,
        );
        assert_eq!(mac, mac_std);
        let mut expected = Hmac::<Sha256>::new_from_slice(&[0xfb, 0xef, 0xff]).unwrap();
        expected.update(&[0xfb, 0xef, 0xff]);
        assert_eq!(mac, to_hex(expected.finalize().into_bytes().as_slice()));
    }

    #[test]
    fn windows_1251_names_the_encoding() {
        let message = err(r#"crypto.sha256().updateWithText("abc", "windows-1251")"#);
        assert!(message.contains("windows-1251"), "{message}");
    }

    #[test]
    fn utf8_matches_the_default_encoding() {
        let http = r#"< {%
var a = crypto.sha256().updateWithText("abc", "UTF8").digest().toHex();
var b = crypto.sha256().updateWithText("abc").digest().toHex();
var c = crypto.sha256().updateWithText("abc", "utf-8").digest().toHex();
if (a !== b || b !== c) throw new Error(a + " " + b + " " + c);
request.variables.set("out", a);
%}
GET https://example.com/
"#;
        let out = run_http_pre_request(http, &HashMap::new(), &HashMap::new(), false, None, &CancellationToken::new())
            .unwrap_or_else(|e| panic!("{e:?}"));
        assert_eq!(out.request_vars["out"], "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn jetbrains_hmac_example_signs_the_substituted_body() {
        let http = r#"< {%
const signature = crypto.hmac.sha256()
    .withTextSecret(request.environment.get("secret"))
    .updateWithText(request.body.tryGetSubstituted())
    .digest().toHex();
request.variables.set("signature", signature);
const hash = crypto.sha256()
    .updateWithText(request.body.tryGetSubstituted())
    .digest().toHex();
request.variables.set("hash", hash);
request.variables.set("body", request.body.tryGetSubstituted());
%}
POST https://example.com/x
Content-Type: application/json

{
  "prop": "value"
}
"#;
        let env = HashMap::from([("secret".into(), "topsecret".into())]);
        let out = run_http_pre_request(http, &env, &HashMap::new(), true, None, &CancellationToken::new())
            .unwrap_or_else(|e| panic!("{e:?}"));
        let body = out.request_vars["body"].as_str();
        assert_eq!(body, "{\n  \"prop\": \"value\"\n}");
        let expected_hash = to_hex(Sha256::digest(body.as_bytes()).as_slice());
        assert_eq!(out.request_vars["hash"], expected_hash);
        let mut mac = Hmac::<Sha256>::new_from_slice(b"topsecret").unwrap();
        mac.update(body.as_bytes());
        assert_eq!(out.request_vars["signature"], to_hex(mac.finalize().into_bytes().as_slice()));
    }

    #[test]
    fn response_handler_has_no_crypto() {
        let response = crate::exec::HttpResponse {
            status: 200,
            status_text: "OK".into(),
            version: "HTTP/1.1".into(),
            headers: vec![],
            content_type: None,
            redirects: vec![],
            body: Some("{}".into()),
            size: 2.0,
            size_at_least: false,
            truncated: false,
            saved_to: None,
            raw_body_saved: false,
            stopped: false,
            ttfb_ms: 1.0,
            total_ms: 1.0,
            grpc: None,
        };
        let mut globals = HashMap::new();
        let result =
            run_handlers(&[Script::Inline("crypto.sha256()".into())], Some(&response), "", &mut globals, None).unwrap();
        let message = result.error.unwrap_or_default();
        assert!(message.contains("crypto"), "{message}");
    }
}
