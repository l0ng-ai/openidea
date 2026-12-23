use openidea_plugin::{
    Decoration, DecorationColors, DecorationFont, DecorationFontFamily, DecorationFontStyle, DecorationFontWeight,
    Error, FontDecoration, FontInlineLabel, Position, Range, host, mock::MockHost,
};

fn font(range: Range, style: &str, font: Option<DecorationFont>) -> FontDecoration {
    FontDecoration {
        range,
        style: style.into(),
        hover: None,
        after: None,
        markdown_hover: None,
        colors: None,
        actions: vec![],
        font,
    }
}

fn label(text: &str, font: Option<DecorationFont>) -> FontInlineLabel {
    FontInlineLabel { position: Position::new(0, 2), text: text.into(), colors: None, font }
}

#[test]
fn font_decorations_validate_and_normalize() {
    let mock = MockHost::install();
    let full = DecorationFont {
        family: Some(DecorationFontFamily::Editor),
        size_percent: Some(150),
        weight: Some(DecorationFontWeight::Bold),
        style: Some(DecorationFontStyle::Italic),
    };
    let mut colored = font(Range::default(), "highlight", Some(full.clone()));
    colored.colors = Some(DecorationColors { foreground: Some("#FFFFFF".into()), background: Some("#D32F2F".into()) });
    host::set_font_decorations(
        "a.txt",
        "typo",
        &[
            colored,
            font(
                Range::default(),
                "",
                Some(DecorationFont { weight: Some(DecorationFontWeight::Semibold), ..Default::default() }),
            ),
            font(Range::default(), "highlight", Some(DecorationFont::default())),
            font(Range::default(), "", None),
        ],
    )
    .unwrap();
    let items = mock.font_decorations().into_values().next().unwrap();
    assert_eq!(items.len(), 3, "an empty style without colors or font is dropped");
    assert_eq!(items[0].font, Some(full.clone()));
    assert_eq!(items[0].colors.as_ref().unwrap().background.as_deref(), Some("#d32f2f"));
    assert_eq!(items[1].style, "");
    assert_eq!(
        items[1].font,
        Some(DecorationFont { weight: Some(DecorationFontWeight::Semibold), ..Default::default() })
    );
    assert_eq!(items[2].font, None, "an empty font override is dropped");

    for size in [49, 201] {
        let err = host::set_font_decorations(
            "a.txt",
            "typo",
            &[font(
                Range::default(),
                "highlight",
                Some(DecorationFont { size_percent: Some(size), ..Default::default() }),
            )],
        )
        .unwrap_err();
        assert!(matches!(err, Error::Invalid(ref m) if m.contains("50-200")), "{size}: {err:?}");
    }
    assert_eq!(mock.font_decorations().into_values().next().unwrap().len(), 3, "a rejected call changes nothing");

    let mut bad_color = font(Range::default(), "highlight", Some(full));
    bad_color.colors = Some(DecorationColors { foreground: Some("red".into()), background: None });
    let err = host::set_font_decorations("a.txt", "typo", &[bad_color]).unwrap_err();
    assert!(matches!(err, Error::Invalid(ref m) if m.contains("decoration color")), "{err:?}");
    assert_eq!(mock.font_decorations().into_values().next().unwrap().len(), 3);
}

#[test]
fn font_sets_share_ids_and_need_project_read() {
    let mock = MockHost::install();
    let plain = Decoration { range: Range::default(), style: "highlight".into(), hover: None, after: None };
    host::set_decorations("a.txt", "typo", &[plain]).unwrap();
    host::set_font_decorations("a.txt", "typo", &[font(Range::default(), "highlight", None)]).unwrap();
    assert!(mock.decorations().is_empty(), "the last call for a set id wins");
    host::set_font_labels("a.txt", "typo", &[label("a", None)]).unwrap();
    assert!(mock.font_decorations().is_empty(), "labels and decorations share the set id namespace");
    host::clear_decorations("typo").unwrap();
    assert!(mock.font_labels().is_empty());

    let _mock = mock.with_capabilities(&[]);
    assert!(matches!(
        host::set_font_decorations("a.txt", "typo", &[]),
        Err(Error::Denied(c)) if c == "project.read"
    ));
    assert!(matches!(
        host::set_font_labels("a.txt", "typo", &[]),
        Err(Error::Denied(c)) if c == "project.read"
    ));
}

#[test]
fn font_labels_validate_text_colors_and_fonts() {
    let mock = MockHost::install();
    let mut first = label(
        "a",
        Some(DecorationFont {
            family: Some(DecorationFontFamily::Ui),
            size_percent: Some(80),
            weight: Some(DecorationFontWeight::Medium),
            style: Some(DecorationFontStyle::Normal),
        }),
    );
    first.colors = Some(DecorationColors { foreground: Some("#101010".into()), background: Some("#FAFAFA".into()) });
    host::set_font_labels(
        "a.txt",
        "jump",
        &[
            first,
            label("s", Some(DecorationFont { style: Some(DecorationFontStyle::Italic), ..Default::default() })),
            label("d", None),
        ],
    )
    .unwrap();
    let items = mock.font_labels().into_values().next().unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].colors.as_ref().unwrap().background.as_deref(), Some("#fafafa"));
    assert_eq!(items[0].font.as_ref().unwrap().family, Some(DecorationFontFamily::Ui));
    assert_eq!(items[1].font.as_ref().unwrap().style, Some(DecorationFontStyle::Italic));
    assert_eq!(items[2].font, None);

    for bad in ["", " ", "123456789", "a\nb"] {
        let err = host::set_font_labels("a.txt", "jump", &[label(bad, None)]).unwrap_err();
        assert!(matches!(err, Error::Invalid(ref m) if m.contains("label")), "{bad:?}: {err:?}");
    }
    let err = host::set_font_labels(
        "a.txt",
        "jump",
        &[label("a", Some(DecorationFont { size_percent: Some(201), ..Default::default() }))],
    )
    .unwrap_err();
    assert!(matches!(err, Error::Invalid(ref m) if m.contains("50-200")), "{err:?}");
    assert_eq!(mock.font_labels().into_values().next().unwrap().len(), 3, "a rejected call changes nothing");
}
