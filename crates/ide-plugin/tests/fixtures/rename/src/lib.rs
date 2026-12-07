//! API 1.21 fixture for `rename-provider`: prepare-rename and cross-file workspace rename,
//! co-exported alongside `providers`.
use openidea_plugin::providers::{Document, Providers};
use openidea_plugin::{
    Error, Invocation, Plugin, Position, PrepareRename, Range, RenameProvider, TextEdit, host, register_plugin,
};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl Providers for Fixture {}

fn find_symbol(text: &str, needle: &str) -> Option<Range> {
    for (line_idx, line) in text.lines().enumerate() {
        if let Some(byte_col) = line.find(needle) {
            let start_col = line[..byte_col].encode_utf16().count() as u32;
            let len_utf16 = needle.encode_utf16().count() as u32;
            return Some(Range::new(
                Position::new(line_idx as u32, start_col),
                Position::new(line_idx as u32, start_col + len_utf16),
            ));
        }
    }
    None
}

impl RenameProvider for Fixture {
    fn prepare_rename(&mut self, doc: &Document, _at: Position) -> Option<PrepareRename> {
        let range = find_symbol(&doc.text, "symOld")?;
        Some(PrepareRename { range, placeholder: Some("symOld".into()) })
    }

    fn rename(&mut self, doc: &Document, _at: Position, new_name: &str) -> Result<Vec<(String, Vec<TextEdit>)>, Error> {
        let Some(range) = find_symbol(&doc.text, "symOld") else {
            return Ok(Vec::new());
        };
        if new_name == "__escape__" {
            return Ok(vec![(
                "../outside.txt".into(),
                vec![TextEdit { range: Range::new(Position::new(0, 0), Position::new(0, 0)), text: "bad".into() }],
            )]);
        }
        // Verifies Invocation carries project context & capability enforcement inside rename.
        let project = host::projects()?.into_iter().next().ok_or_else(|| Error::NotFound("no project".into()))?;
        let root = project.root()?;
        let sibling = format!("{}/sibling.txt", root.trim_end_matches('/'));
        let sibling_text = project.read_file("sibling.txt")?;
        let mut out = vec![(doc.path.clone(), vec![TextEdit { range, text: new_name.into() }])];
        if let Some(sib_range) = find_symbol(&sibling_text, "symOld") {
            out.push((sibling, vec![TextEdit { range: sib_range, text: new_name.into() }]));
        }
        Ok(out)
    }
}

register_plugin!(Fixture, providers, rename);
