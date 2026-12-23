use openidea_plugin::{ActionableDecoration, CardAction, Error, Range, StyledDecoration, host, mock::MockHost};

fn actionable(command: &str) -> ActionableDecoration {
    ActionableDecoration {
        range: Range::default(),
        style: "highlight".into(),
        hover: None,
        after: None,
        markdown_hover: Some("**recorded**".into()),
        colors: None,
        actions: vec![CardAction {
            icon: None,
            label: "Continue".into(),
            tooltip: None,
            command: command.into(),
            argument: None,
        }],
    }
}

#[test]
fn actionable_decorations_carry_card_actions_and_need_project_read() {
    let mock = MockHost::install();
    host::set_actionable_decorations("a.txt", "handoff", &[actionable("continue")]).unwrap();
    let items = mock.actionable_decorations().into_values().next().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].actions[0].command, "continue");
    assert_eq!(items[0].actions[0].label, "Continue");
    assert_eq!(items[0].markdown_hover.as_deref(), Some("**recorded**"));
    let _mock = mock.with_capabilities(&[]);
    assert!(matches!(
        host::set_actionable_decorations("a.txt", "handoff", &[]),
        Err(Error::Denied(c)) if c == "project.read"
    ));
}

#[test]
fn actionable_decoration_bounds_are_enforced() {
    let mock = MockHost::install();
    host::set_actionable_decorations("a.txt", "handoff", &[actionable("continue")]).unwrap();
    let before = mock.actionable_decorations();

    let base = actionable("continue");
    // API 1.26 allows 8 actions per decoration (4 before).
    let mut nine = base.clone();
    nine.actions = vec![base.actions[0].clone(); 9];
    let mut empty_label = base.clone();
    empty_label.actions[0].label = String::new();
    let mut big_label = base.clone();
    big_label.actions[0].label = "x".repeat(65);
    let mut wide_label = base.clone();
    wide_label.actions[0].label = "é".repeat(33); // 66 bytes, 33 chars: the bound is bytes
    let mut control_label = base.clone();
    control_label.actions[0].label = "Go\u{85}".into();
    let mut big_tooltip = base.clone();
    big_tooltip.actions[0].tooltip = Some("t".repeat(257));
    let mut big_arg = base.clone();
    big_arg.actions[0].argument = Some("x".repeat(4097));
    for bad in [nine, empty_label, big_label, wide_label, control_label, big_tooltip, big_arg] {
        assert!(host::set_actionable_decorations("a.txt", "handoff", &[bad]).is_err());
        assert_eq!(mock.actionable_decorations(), before, "a rejected call changes nothing");
    }

    // A rejected call must not withdraw another kind sharing the set id either.
    let styled = StyledDecoration {
        range: Range::default(),
        style: "highlight".into(),
        hover: None,
        after: None,
        markdown_hover: None,
        colors: None,
    };
    host::set_styled_decorations("a.txt", "todo", &[styled]).unwrap();
    let mut bad = base.clone();
    bad.actions[0].label = String::new();
    assert!(host::set_actionable_decorations("a.txt", "todo", &[bad]).is_err());
    assert_eq!(mock.styled_decorations().len(), 1);

    // Exactly at the bounds is accepted: 8 actions, 64 label bytes, 256 tooltip bytes, 4 KiB argument.
    let mut max = base;
    max.actions = vec![
        CardAction {
            icon: None,
            label: "é".repeat(32),
            tooltip: Some("t".repeat(256)),
            command: "continue".into(),
            argument: Some("x".repeat(4096)),
        };
        8
    ];
    host::set_actionable_decorations("a.txt", "handoff", &[max]).unwrap();
}

#[test]
fn actionable_sets_share_ids_and_limits_with_other_sets() {
    let mock = MockHost::install();
    let styled = StyledDecoration {
        range: Range::default(),
        style: "highlight".into(),
        hover: None,
        after: None,
        markdown_hover: None,
        colors: None,
    };
    host::set_styled_decorations("a.txt", "todo", &[styled]).unwrap();
    host::set_actionable_decorations("a.txt", "todo", &[actionable("continue")]).unwrap();
    assert!(mock.styled_decorations().is_empty(), "the last call for a set id wins");
    assert_eq!(mock.actionable_decorations().len(), 1);
    for i in 0..49 {
        host::set_decorations("a.txt", &format!("set{i}"), &[]).unwrap();
    }
    assert!(host::set_actionable_decorations("a.txt", "overflow", &[]).is_err());
    host::clear_decorations("todo").unwrap();
    assert!(mock.actionable_decorations().is_empty());
}
