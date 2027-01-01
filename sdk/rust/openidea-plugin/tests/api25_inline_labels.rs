use openidea_plugin::{Decoration, DecorationColors, Error, InlineLabel, Position, Range, host, mock::MockHost};

fn label(text: &str) -> InlineLabel {
    InlineLabel { position: Position::new(0, 2), text: text.into(), colors: None }
}

#[test]
fn inline_labels_validate_text_and_colors() {
    let mock = MockHost::install();
    let colored = InlineLabel {
        colors: Some(DecorationColors { foreground: Some("#FFFFFF".into()), background: Some("#D32F2F".into()) }),
        ..label("ab")
    };
    host::set_inline_labels("a.txt", "jump", &[label("a"), colored]).unwrap();
    let items = mock.inline_labels().into_values().next().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1].colors.as_ref().unwrap().background.as_deref(), Some("#d32f2f"));
    for bad in ["", " ", "123456789", "a\nb", "a\u{2028}b", "a\u{2029}b"] {
        let err = host::set_inline_labels("a.txt", "jump", &[label(bad)]).unwrap_err();
        assert!(matches!(err, Error::Invalid(ref m) if m.contains("label")), "{bad:?}: {err:?}");
    }
    assert_eq!(mock.inline_labels().into_values().next().unwrap().len(), 2, "a rejected call changes nothing");
}

#[test]
fn label_sets_share_ids_with_plain_sets_and_need_project_read() {
    let mock = MockHost::install();
    let plain = Decoration { range: Range::default(), style: "highlight".into(), hover: None, after: None };
    host::set_decorations("a.txt", "jump", &[plain]).unwrap();
    host::set_inline_labels("a.txt", "jump", &[label("a")]).unwrap();
    assert!(mock.decorations().is_empty(), "the last call for a set id wins");
    host::clear_decorations("jump").unwrap();
    assert!(mock.inline_labels().is_empty());
    let _mock = mock.with_capabilities(&[]);
    assert!(matches!(
        host::set_inline_labels("a.txt", "jump", &[]),
        Err(Error::Denied(c)) if c == "project.read"
    ));
}
