use openidea_plugin::diagnostics::Document;
use openidea_plugin::providers::{CompletionItem, CompletionKind};
use openidea_plugin::{
    CompletionResolveProvider, ConsoleLinkRule, DatabaseTableRef, Error, Event, EventKind, Location, Position,
    PrepareRename, Range, RenameProvider, ResolvableCompletionItem, ResolvableCompletionList, RunOutputEvent,
    SymbolInfo, TextEdit, host, mock::MockHost,
};

#[test]
fn console_link_rules_and_run_output_work_in_mock() {
    let mock = MockHost::install().with_capabilities(&[]);
    let rule = ConsoleLinkRule::new(r"sqlId=\w+", "mybatis.jump")
        .ignore_case()
        .argument("from-console")
        .tooltip("Jump to mapper SQL")
        .foreground("cyan")
        .style("underline");
    assert!(matches!(host::set_console_links(&[rule.clone()]), Err(Error::Invalid(_))));
    mock.on_own_command("mybatis.jump", |_| Ok(None));
    host::set_console_links(&[rule.clone()]).unwrap();
    assert_eq!(mock.console_links(), [rule]);
    let mut disabled = ConsoleLinkRule::new("ok", "undeclared");
    disabled.enabled = false;
    assert!(matches!(host::set_console_links(&[disabled]), Err(Error::Invalid(_))));
    assert!(matches!(host::set_console_links(&[ConsoleLinkRule::new("", "mybatis.jump")]), Err(Error::Invalid(_))));
    assert!(matches!(host::set_console_links(&[ConsoleLinkRule::new("ok", "")]), Err(Error::Invalid(_))));
    host::set_console_links(&[]).unwrap();
    assert!(mock.console_links().is_empty());

    assert!(matches!(host::subscribe(EventKind::RunOutput), Err(Error::Denied(c)) if c == "run.output"));
    let _mock = mock.with_capabilities(&["run.output"]);
    host::subscribe(EventKind::RunOutput).unwrap();
    let ev = Event::Other {
        kind: "run-output".into(),
        data: r#"{"runId":"run-1","configId":"app","stream":"stdout","text":"SELECT 1"}"#.into(),
    };
    assert_eq!(
        ev.run_output(),
        Some(RunOutputEvent {
            run_id: "run-1".into(),
            config_id: Some("app".into()),
            stream: "stdout".into(),
            text: "SELECT 1".into(),
        })
    );
}

#[test]
fn semantic_queries_and_database_navigation_respect_capabilities_and_roundtrip() {
    let mock = MockHost::install().with_capabilities(&["project.read"]);
    let p = mock.invocation().project().unwrap();
    let root = p.root().unwrap();
    let pos = Position::new(10, 4);

    assert!(matches!(p.lsp_definition("src/App.java", pos), Err(Error::Denied(c)) if c == "code.semantics"));
    assert!(matches!(p.lsp_hover_info("src/App.java", pos), Err(Error::Denied(c)) if c == "code.semantics"));
    assert!(matches!(p.lsp_document_symbols("jdt://Foo"), Err(Error::Denied(c)) if c == "code.semantics"));
    assert!(matches!(p.database_open_console("pg", None, None), Err(Error::Denied(c)) if c == "database.schema"));

    let tbl = DatabaseTableRef {
        source_id: "pg".into(),
        catalog: Some("main".into()),
        schema: "public".into(),
        table: "users".into(),
    };
    assert!(matches!(p.database_open_table_data(&tbl), Err(Error::Denied(c)) if c == "database.query"));

    let mock = mock.with_capabilities(&["project.read", "code.semantics", "database.schema", "database.query"]);
    let target =
        Location { path: "src/UserMapper.java".into(), range: Range::new(Position::new(2, 0), Position::new(2, 12)) };
    mock.set_lsp_definition(&root, "src/App.java", pos, vec![target.clone()]);
    mock.set_lsp_type_definition(&root, "src/App.java", pos, vec![target.clone()]);
    mock.set_lsp_implementations(&root, "src/App.java", pos, vec![target.clone()]);
    mock.set_lsp_references(&root, "src/App.java", pos, vec![target.clone()]);
    mock.set_lsp_hover(&root, "src/App.java", pos, "```java\nUser findById(Long id)\n```");
    mock.set_lsp_document_symbols(
        &root,
        "jdt://User",
        vec![SymbolInfo { name: "User".into(), kind: "class".into(), container: None, location: target.clone() }],
    );

    assert_eq!(p.lsp_definition("src/App.java", pos).unwrap(), vec![target.clone()]);
    assert_eq!(p.lsp_type_definition("src/App.java", pos).unwrap(), vec![target.clone()]);
    assert_eq!(p.lsp_implementations("src/App.java", pos).unwrap(), vec![target.clone()]);
    assert_eq!(p.lsp_references("src/App.java", pos, 10).unwrap(), vec![target]);
    assert_eq!(p.lsp_hover_info("src/App.java", pos).unwrap().as_deref(), Some("```java\nUser findById(Long id)\n```"));
    assert_eq!(p.lsp_document_symbols("jdt://User").unwrap().len(), 1);

    p.database_open_console("pg", Some("SELECT * FROM users"), Some("public")).unwrap();
    p.database_open_table_data(&tbl).unwrap();
    assert_eq!(
        mock.opened_db_consoles(),
        vec![(root, "pg".into(), Some("SELECT * FROM users".into()), Some("public".into()))]
    );
    assert_eq!(mock.opened_db_tables().len(), 1);
    assert_eq!(mock.opened_db_tables()[0].1, tbl);

    mock.set_restricted(true);
    assert!(matches!(p.lsp_definition("src/App.java", pos), Err(Error::Denied(_))));
}

struct ParityPlugin;

impl RenameProvider for ParityPlugin {
    fn prepare_rename(&mut self, _doc: &Document, at: Position) -> Option<PrepareRename> {
        Some(PrepareRename {
            range: Range::new(at, Position::new(at.line, at.character + 5)),
            placeholder: Some("findAll".into()),
        })
    }

    fn rename(&mut self, doc: &Document, at: Position, new_name: &str) -> Result<Vec<(String, Vec<TextEdit>)>, Error> {
        Ok(vec![(
            doc.path.clone(),
            vec![TextEdit { range: Range::new(at, Position::new(at.line, at.character + 5)), text: new_name.into() }],
        )])
    }
}

impl CompletionResolveProvider for ParityPlugin {
    fn completion(&mut self, _doc: &Document, _at: Position, _trigger: Option<&str>) -> ResolvableCompletionList {
        ResolvableCompletionList {
            items: vec![ResolvableCompletionItem {
                item: CompletionItem::new("selectById", CompletionKind::Method),
                data: Some("mapper:selectById".into()),
            }],
            incomplete: false,
        }
    }

    fn resolve(&mut self, _doc: &Document, mut item: ResolvableCompletionItem) -> Result<CompletionItem, Error> {
        item.item.detail = item.data;
        Ok(item.item)
    }
}

#[test]
fn rename_and_completion_resolve_traits_compile_and_execute() {
    let mut plugin = ParityPlugin;
    let doc = Document {
        path: "src/Mapper.xml".into(),
        language: "xml".into(),
        version: 1,
        text: "<select id=\"findX\"/>".into(),
    };
    let pos = Position::new(0, 12);
    let prep = plugin.prepare_rename(&doc, pos).unwrap();
    assert_eq!(prep.placeholder.as_deref(), Some("findAll"));
    let edits = plugin.rename(&doc, pos, "listAll").unwrap();
    assert_eq!(edits[0].1[0].text, "listAll");

    let list = plugin.completion(&doc, pos, None);
    let resolved = plugin.resolve(&doc, list.items.into_iter().next().unwrap()).unwrap();
    assert_eq!(resolved.detail.as_deref(), Some("mapper:selectById"));
}
