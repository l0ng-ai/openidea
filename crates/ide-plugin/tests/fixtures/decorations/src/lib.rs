//! Minimal plugin API 1.21 example: push a line-end label whose hover is Markdown,
//! ranges painted in the plugin's own colors, and hover-card actions that run a
//! declared command.

use openidea_plugin::{
    ActionableDecoration, CardAction, DecorationColors, Error, Event, EventKind, Invocation, MarkdownDecoration,
    Plugin, Position, Range, StyledDecoration, host, register_plugin,
};

#[derive(Default)]
struct Decorations {
    seen: Vec<String>,
}

impl Plugin for Decorations {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "publish" => {
                let path = arg.ok_or_else(|| Error::Invalid("a project file path is required".into()))?;
                host::set_markdown_decorations(
                    path,
                    "example",
                    &[MarkdownDecoration {
                        range: Range::new(Position::new(0, 0), Position::new(0, 1)),
                        style: "highlight".into(),
                        hover: Some("model-x generated this line".into()),
                        after: Some(" + model-x".into()),
                        markdown_hover: Some("**model-x** generated this line\n\n- prompt: add a greeting".into()),
                    }],
                )?;
                Ok(None)
            }
            "styled" => {
                let path = arg.ok_or_else(|| Error::Invalid("a project file path is required".into()))?;
                let todo = |range, foreground: Option<&str>, background: &str| StyledDecoration {
                    range,
                    style: String::new(),
                    hover: Some("TODO".into()),
                    after: None,
                    markdown_hover: None,
                    colors: Some(DecorationColors {
                        foreground: foreground.map(Into::into),
                        background: Some(background.into()),
                    }),
                };
                host::set_styled_decorations(
                    path,
                    "example",
                    &[
                        todo(Range::new(Position::new(0, 0), Position::new(0, 1)), Some("#1A1A1A"), "#FFEB3B"),
                        todo(Range::new(Position::new(0, 1), Position::new(0, 2)), None, "#00e5ff80"),
                    ],
                )?;
                Ok(None)
            }
            "actionable" => {
                let path = arg.ok_or_else(|| Error::Invalid("a project file path is required".into()))?;
                host::set_actionable_decorations(
                    path,
                    "example",
                    &[ActionableDecoration {
                        range: Range::new(Position::new(0, 0), Position::new(0, 1)),
                        style: "highlight".into(),
                        hover: Some("model-x generated this line".into()),
                        after: Some(" + model-x".into()),
                        markdown_hover: Some("**model-x** generated this line".into()),
                        colors: None,
                        actions: vec![CardAction {
                            icon: None,
                            label: "Continue".into(),
                            tooltip: Some("Ask model-x to continue".into()),
                            command: "continue".into(),
                            argument: Some("more".into()),
                        }],
                    }],
                )?;
                Ok(None)
            }
            // Publishes an actionable set the host must refuse: `<mode> <path>`.
            "actionable-bad" => {
                let arg = arg.ok_or_else(|| Error::Invalid("expected <mode> <path>".into()))?;
                let (mode, path) =
                    arg.split_once(' ').ok_or_else(|| Error::Invalid("expected <mode> <path>".into()))?;
                let action = |command: &str, label: &str, argument: Option<String>| CardAction {
                    icon: None,
                    label: label.into(),
                    tooltip: None,
                    command: command.into(),
                    argument,
                };
                let actions = match mode {
                    "undeclared" => vec![action("no-such-command", "Go", None)],
                    "five" => (0..5).map(|i| action("continue", &format!("A{i}"), None)).collect(),
                    "empty-label" => vec![action("continue", "", None)],
                    "big-label" => vec![action("continue", &"x".repeat(65), None)],
                    "control-label" => vec![action("continue", "Go\u{85}", None)],
                    "big-tooltip" => {
                        vec![CardAction { tooltip: Some("t".repeat(257)), ..action("continue", "Go", None) }]
                    }
                    "big-arg" => vec![action("continue", "Go", Some("x".repeat(5 * 1024)))],
                    other => return Err(Error::Invalid(format!("unknown mode {other}"))),
                };
                host::set_actionable_decorations(
                    path,
                    "example",
                    &[ActionableDecoration {
                        range: Range::new(Position::new(0, 0), Position::new(0, 1)),
                        style: "highlight".into(),
                        hover: None,
                        after: None,
                        markdown_hover: None,
                        colors: None,
                        actions,
                    }],
                )?;
                Ok(None)
            }
            "continue" => Ok(Some("continued".into())),
            "clear" => {
                host::clear_decorations("example")?;
                Ok(None)
            }
            "subscribe-problems-paths" => host::subscribe(EventKind::ProblemsChangedPaths).map(|()| None),
            "subscribe-problems" => host::subscribe(EventKind::ProblemsChanged).map(|()| None),
            "drain-problems" => Ok(Some(std::mem::take(&mut self.seen).join("\n"))),
            "read-problems" => {
                let path = arg.filter(|p| !p.is_empty());
                Ok(Some(format!("{:?}", host::problems(path)?)))
            }
            other => Err(Error::NotFound(format!("command {other}"))),
        }
    }

    fn handle_events(&mut self, events: &[Event], _inv: &Invocation) {
        for event in events {
            match event {
                Event::ProblemsChangedPaths(change) => {
                    self.seen.push(format!("paths:{}:{}", change.full, change.paths.join(",")));
                }
                Event::Other { kind, data } if kind == "problems-changed" => {
                    self.seen.push(format!("legacy:{data}"));
                }
                _ => {}
            }
        }
    }
}

register_plugin!(Decorations);
