use openidea_plugin::diagnostics::Document;
use openidea_plugin::{Error, Position, PrepareRename, Range, RenameProvider, TextEdit};

struct RenameFixture;

impl RenameProvider for RenameFixture {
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

#[test]
fn rename_provider_trait_compiles_and_executes() {
    let mut plugin = RenameFixture;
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
}
