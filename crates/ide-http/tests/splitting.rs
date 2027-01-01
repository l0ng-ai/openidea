//! How tricky files split into requests. `scriptScan.test.ts` checks the editor against the
//! same cases.

#[derive(serde::Deserialize)]
struct Case {
    name: String,
    text: String,
    /// 0-based lines of the request and `run` entries.
    #[serde(default)]
    lines: Vec<u32>,
    #[serde(default)]
    runs: Vec<u32>,
    error: Option<String>,
}

#[test]
fn splitting_corpus() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("fixtures/splitting.json")).unwrap();
    for case in cases {
        let found = ide_http::parse::requests(&case.text);
        match (&case.error, found) {
            (Some(expected), Err(error)) => {
                assert!(error.message.contains(expected.as_str()), "{}: {}", case.name, error.message)
            }
            (None, Ok(entries)) => {
                let lines: Vec<u32> = entries.iter().map(|entry| entry.line).collect();
                let runs: Vec<u32> =
                    entries.iter().filter(|entry| entry.kind == "run").map(|entry| entry.line).collect();
                assert_eq!((lines, runs), (case.lines, case.runs), "{}", case.name);
            }
            (_, found) => panic!("{}: {found:?}", case.name),
        }
    }
}

#[test]
fn scripts_end_url_continuations() {
    use ide_http::parse::{Script, parse};
    for url in ["/?", "/?a=1&"] {
        for marker in ["<", ">"] {
            let file = parse(&format!("POST {url}\n  {marker} {{%\nX: hidden\n\nsecret()\n%}}\nY: visible")).unwrap();
            let req = file.request(0);
            assert_eq!(req.block.url, url);
            assert_eq!(req.headers, [("Y".into(), "visible".into())]);
            assert!(req.body.is_empty());
            if marker == ">" {
                assert_eq!(req.handlers, [Script::Inline("X: hidden\n\nsecret()".into())]);
            }
        }
    }
}

#[test]
fn handler_keeps_legacy_trimming() {
    use ide_http::parse::{Script, parse};
    let file = parse("GET /\n\n> {%\nconst s = `one\n    two`;\n%}").unwrap();
    assert_eq!(file.request(0).handlers, [Script::Inline("const s = `one\ntwo`;".into())]);
}

#[test]
fn bom_and_tab_directives() {
    let file =
        ide_http::parse::parse("\u{feff}< {%\nimport hidden.http\n%}\nimport\ta.http\nrun\t#login\nGET /").unwrap();
    assert_eq!(file.request(0).pre_scripts.len(), 1);
    assert_eq!(file.imports.len(), 1);
    assert_eq!(file.imports[0].path, "a.http");
    assert_eq!(file.entries.len(), 2);
}
