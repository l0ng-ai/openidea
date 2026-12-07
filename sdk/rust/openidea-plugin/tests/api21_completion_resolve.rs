use openidea_plugin::providers::{CompletionItem, CompletionKind, Document};
use openidea_plugin::{CompletionResolveProvider, Error, Position, ResolvableCompletionItem, ResolvableCompletionList};

struct Demo;

impl CompletionResolveProvider for Demo {
    fn completion(&mut self, _: &Document, _: Position, _: Option<&str>) -> ResolvableCompletionList {
        ResolvableCompletionList {
            items: vec![ResolvableCompletionItem {
                item: CompletionItem::new("selectUser", CompletionKind::Method),
                data: Some("mapper.xml#selectUser".into()),
            }],
            incomplete: false,
        }
    }

    fn resolve(&mut self, _: &Document, mut entry: ResolvableCompletionItem) -> Result<CompletionItem, Error> {
        entry.item.detail = entry.data;
        entry.item.documentation = Some("Lazy SQL preview".into());
        Ok(entry.item)
    }
}

#[test]
fn completion_resolve_trait_preserves_data_and_resolves_lazily() {
    let mut demo = Demo;
    let doc = Document {
        path: "/proj/UserMapper.java".into(),
        language: "java".into(),
        version: 1,
        text: "interface UserMapper {}".into(),
    };
    let list = demo.completion(&doc, Position::new(0, 0), None);
    assert_eq!(list.items.len(), 1);
    assert_eq!(list.items[0].data.as_deref(), Some("mapper.xml#selectUser"));
    let resolved = demo.resolve(&doc, list.items.into_iter().next().unwrap()).unwrap();
    assert_eq!(resolved.detail.as_deref(), Some("mapper.xml#selectUser"));
    assert_eq!(resolved.documentation.as_deref(), Some("Lazy SQL preview"));
}
