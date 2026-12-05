use openidea_plugin::{Error, Location, Position, Range, SymbolInfo, host, mock::MockHost};

#[test]
fn semantic_queries_enforce_capability_and_trust_and_round_trip() {
    let mock = MockHost::install().with_capabilities(&[]);
    mock.add_project("/proj");
    let p = host::project_of("/proj").unwrap();
    let err = p.lsp_definition("src/Main.java", Position::new(1, 2)).unwrap_err();
    assert!(matches!(err, Error::Denied(_)), "expected Denied, got {err:?}");

    let mock = MockHost::install().with_capabilities(&["code.semantics"]);
    mock.add_project("/proj");
    let p = host::project_of("/proj").unwrap();
    let loc =
        Location { path: "/proj/src/Target.java".into(), range: Range::new(Position::new(3, 0), Position::new(3, 6)) };
    mock.set_lsp_definition("/proj", "src/Main.java", Position::new(1, 2), vec![loc.clone()]);
    mock.set_lsp_type_definition("/proj", "src/Main.java", Position::new(1, 2), vec![loc.clone()]);
    mock.set_lsp_implementations("/proj", "src/Main.java", Position::new(1, 2), vec![loc.clone()]);
    mock.set_lsp_references("/proj", "src/Main.java", Position::new(1, 2), vec![loc.clone(), loc.clone()]);
    mock.set_lsp_hover("/proj", "src/Main.java", Position::new(1, 2), "class Target");
    mock.set_lsp_document_symbols(
        "/proj",
        "jdt://contents/Target.class",
        vec![SymbolInfo { name: "Target".into(), kind: "class".into(), container: None, location: loc }],
    );

    mock.set_restricted(true);
    let restricted = p.lsp_hover_info("src/Main.java", Position::new(1, 2)).unwrap_err();
    assert!(matches!(restricted, Error::Denied(_)), "expected restricted Denied, got {restricted:?}");

    mock.set_restricted(false);
    assert_eq!(p.lsp_definition("src/Main.java", Position::new(1, 2)).unwrap().len(), 1);
    assert_eq!(p.lsp_type_definition("src/Main.java", Position::new(1, 2)).unwrap().len(), 1);
    assert_eq!(p.lsp_implementations("src/Main.java", Position::new(1, 2)).unwrap().len(), 1);
    assert_eq!(p.lsp_references("src/Main.java", Position::new(1, 2), 1).unwrap().len(), 1);
    assert_eq!(p.lsp_hover_info("src/Main.java", Position::new(1, 2)).unwrap().as_deref(), Some("class Target"));
    let syms = p.lsp_document_symbols("jdt://contents/Target.class").unwrap();
    assert_eq!(syms.len(), 1);
    assert_eq!(syms[0].name, "Target");
}
