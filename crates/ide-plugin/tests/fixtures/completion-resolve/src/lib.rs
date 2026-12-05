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
    fn completion(&mut self, _: &Document, _: Position, _: Option<&str>) -> ResolvableCompletionList {
        ResolvableCompletionList {
            items: vec![ResolvableCompletionItem {
                item: CompletionItem::new("selectByKey", CompletionKind::Method),
                data: Some("token:selectByKey".into()),
            }],
            incomplete: false,
        }
    }

    fn resolve(&mut self, _: &Document, mut entry: ResolvableCompletionItem) -> Result<CompletionItem, Error> {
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

register_plugin!(Fixture, providers, completion_resolve);
