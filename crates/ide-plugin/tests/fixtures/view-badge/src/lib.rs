use openidea_plugin::views::{Body, ListItem, View, ViewEvent, Viewport, Views};
use openidea_plugin::{Error, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct ViewBadgeFixture;

impl Plugin for ViewBadgeFixture {
    fn run_command(&mut self, id: &str, _inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        match id {
            "set" => {
                let raw = arg.unwrap_or("findings=12");
                if let Some((view, badge)) = raw.split_once('=') {
                    host::set_view_badge(view, Some(badge))?;
                } else {
                    host::set_view_badge(raw, None)?;
                }
                Ok(None)
            }
            "set-undeclared" => {
                host::set_view_badge("missing", Some("1"))?;
                Ok(None)
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

impl Views for ViewBadgeFixture {
    fn render(&mut self, view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        host::set_view_badge(view, Some("4"))?;
        Ok(View {
            toolbar: vec![],
            body: Body::List(vec![ListItem::new("item-1", "Sample finding")]),
            status: Some("4 findings".into()),
        })
    }

    fn handle(&mut self, _view: &str, _event: ViewEvent, _ctx: &Invocation) -> Result<(), Error> {
        Ok(())
    }
}

register_plugin!(ViewBadgeFixture, views);
