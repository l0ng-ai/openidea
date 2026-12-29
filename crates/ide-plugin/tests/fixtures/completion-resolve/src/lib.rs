use openidea_plugin::providers::{CompletionItem, CompletionKind, Document, Providers};
use openidea_plugin::{
    CompletionResolveProvider, Error, Invocation, Plugin, Position, Range, ResolvableCompletionItem,
    ResolvableCompletionList, TextEdit, host, register_plugin,
};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl Providers for Fixture {}

impl CompletionResolveProvider for Fixture {
    fn completion(&mut self, doc: &Document, _: Position, _: Option<&str>) -> ResolvableCompletionList {
        // `limits`: items at the host's limits and just over them.
        if doc.text == "limits" {
            let item = |label: &str, insert: usize, edits: usize| {
                let mut item = CompletionItem::new(label, CompletionKind::Text);
                item.insert_text = "x".repeat(insert);
                item.additional_edits = edits_at_start(edits);
                ResolvableCompletionItem { item, data: Some(label.into()) }
            };
            let items = vec![
                item("text-at-limit", 64 << 10, 0),
                item("text-over-limit", (64 << 10) + 1, 0),
                item("edits-at-limit", 1, 100),
                item("edits-over-limit", 1, 101),
            ];
            return ResolvableCompletionList { items, incomplete: false };
        }
        let mut listed = CompletionItem::new("listedEdit", CompletionKind::Method);
        listed.additional_edits = edits_at_start(1);
        ResolvableCompletionList {
            items: vec![
                ResolvableCompletionItem {
                    item: CompletionItem::new("selectByKey", CompletionKind::Method),
                    data: Some("token:selectByKey".into()),
                },
                // Listed with one edit, resolves to more than the host takes.
                ResolvableCompletionItem { item: listed, data: Some("resolve:101".into()) },
            ],
            incomplete: false,
        }
    }

    fn resolve(&mut self, _: &Document, mut entry: ResolvableCompletionItem) -> Result<CompletionItem, Error> {
        // `resolve:<n>`: resolves to that many edits.
        if let Some(n) = entry.data.as_deref().and_then(|d| d.strip_prefix("resolve:")) {
            entry.item.additional_edits = edits_at_start(n.parse().unwrap());
            return Ok(entry.item);
        }
        let project = host::projects()?.into_iter().next().ok_or_else(|| Error::NotFound("no project".into()))?;
        let doc = project.read_file("detail.txt")?;
        let token = entry.data.unwrap_or_default();
        entry.item.detail = Some(format!("Resolved:{token}"));
        entry.item.documentation = Some(doc);
        entry.item.additional_edits =
            vec![TextEdit { range: Range::new(Position::new(0, 0), Position::new(0, 0)), text: "// import\n".into() }];
        Ok(entry.item)
    }
}

fn edits_at_start(n: usize) -> Vec<TextEdit> {
    let start = Position::new(0, 0);
    vec![TextEdit { range: Range::new(start, start), text: "e".into() }; n]
}

register_plugin!(Fixture, providers, completion_resolve);
