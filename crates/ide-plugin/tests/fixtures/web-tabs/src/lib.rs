//! Test fixture exercising API 1.23 `[[contributes.webTabs]]` and `views.*-web-tab`.
use openidea_plugin::views::{TabBadge, TabPlacement, View, ViewEvent, Viewport, Views, WebTab, WebTabPatch};
use openidea_plugin::{Error, Invocation, Plugin, host, register_plugin};

#[derive(Default)]
struct WebTabsFixture {
    events: Vec<String>,
}

impl Plugin for WebTabsFixture {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let arg = arg.unwrap_or("");
        match id {
            "open" => {
                let (key, title) = arg.split_once('=').unwrap_or(("ch:general", "#general"));
                let mut tab = WebTab::new("conversation", key, title);
                tab.icon = Some("comment".into());
                tab.params = Some(format!(r#"{{"channel":"{key}"}}"#));
                tab.badge = Some(TabBadge::Accent);
                tab.badge_tooltip = Some("2 mentions".into());
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "open-split" => {
                let (key, title) = arg.split_once('=').unwrap_or(("th:1", "Thread"));
                let mut tab = WebTab::new("conversation", key, title);
                tab.focus = false;
                tab.placement = TabPlacement::SplitRight;
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "open-split-left" => {
                let (key, title) = arg.split_once('=').unwrap_or(("ch:left", "#left"));
                let mut tab = WebTab::new("conversation", key, title);
                tab.placement = TabPlacement::SplitLeft;
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "open-beside-right" => {
                let (key, title) = arg.split_once('=').unwrap_or(("th:beside", "Thread Beside"));
                let mut tab = WebTab::new("conversation", key, title);
                tab.focus = false;
                tab.placement = TabPlacement::BesideRight;
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "open-undeclared" => {
                let tab = WebTab::new("missing", "k1", "Missing");
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "update" => {
                let (key, title) = arg.split_once('=').unwrap_or(("ch:general", "#general (updated)"));
                host::update_web_tab(
                    "conversation",
                    key,
                    &WebTabPatch {
                        title: Some(title.into()),
                        badge: Some(TabBadge::None),
                        badge_tooltip: Some(String::new()),
                        ..WebTabPatch::default()
                    },
                )?;
                Ok(None)
            }
            "close" => {
                host::close_web_tab("conversation", arg)?;
                Ok(None)
            }
            "post" => {
                let (key, message) = arg.split_once('=').unwrap_or(("ch:general", "ping"));
                host::post_tab_message("conversation", key, message)?;
                Ok(None)
            }
            "events" => Ok(Some(self.events.join("\n"))),
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

impl Views for WebTabsFixture {
    fn render(&mut self, _view: &str, _viewport: Option<Viewport>, _ctx: &Invocation) -> Result<View, Error> {
        Ok(View::message("web-tabs"))
    }

    fn handle(&mut self, view: &str, event: ViewEvent, _ctx: &Invocation) -> Result<(), Error> {
        if let Some(msg) = event.tab_message() {
            self.events.push(format!("{view}:msg:{}:{}", msg.key, msg.text));
            host::post_tab_message(view, &msg.key, &format!("echo:{}", msg.text))?;
        } else if let Some(vis) = event.tab_visibility() {
            self.events.push(format!("{view}:vis:{}:{}", vis.key, vis.visible));
        } else if let Some(key) = event.tab_closed() {
            self.events.push(format!("{view}:closed:{key}"));
        }
        Ok(())
    }
}

register_plugin!(WebTabsFixture, views);
