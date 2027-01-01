//! API 1.28: definition can name the hover source range.
use openidea_plugin::mock::MockHost;
use openidea_plugin::providers::{DefinitionOrigin, Document, Providers};
use openidea_plugin::{Location, Position, Range};

struct Classes;
impl Providers for Classes {
    fn definition_origin(&mut self, doc: &Document, at: Position) -> DefinitionOrigin {
        let origin = Range { start: Position::new(0, 13), end: Position::new(0, 37) };
        if at.character < 13 || at.character >= 37 {
            return DefinitionOrigin::default();
        }
        DefinitionOrigin {
            targets: vec![Location {
                path: doc.path.replace(".wxml", ".wxss"),
                range: Range { start: Position::new(0, 1), end: Position::new(0, 25) },
            }],
            origin: Some(origin),
        }
    }
}

struct Legacy;
impl Providers for Legacy {
    fn definition(&mut self, _: &Document, _: Position) -> Vec<Location> {
        vec![Location {
            path: "/p/a.wxss".into(),
            range: Range { start: Position::new(0, 1), end: Position::new(0, 5) },
        }]
    }
}

#[test]
fn definition_origin_defaults_to_definition_without_a_range() {
    let mock = MockHost::install();
    mock.open_editor("/p/a.wxml", "xml", r#"<view class="header-notification-icon" />"#, &[]);
    let found = mock.definition_origin(&mut Classes, Position::new(0, 20)).unwrap();
    assert_eq!(found.origin, Some(Range { start: Position::new(0, 13), end: Position::new(0, 37) }));
    assert_eq!(found.targets.len(), 1);

    let legacy = mock.definition_origin(&mut Legacy, Position::new(0, 20)).unwrap();
    assert_eq!(legacy.origin, None);
    assert_eq!(legacy.targets.len(), 1);
}
