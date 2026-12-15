//! Test fixture exercising API 1.23 `[[contributes.webTabs]]` and `views.*-web-tab`.
use openidea_plugin::views::{TabBadge, TabPlacement, View, ViewEvent, Viewport, Views, WebTab, WebTabPatch};
use openidea_plugin::{Error, Invocation, Plugin, host, register_plugin};

/// Complete 1×1 RGBA PNG (70 bytes: signature, IHDR, zlib-compressed IDAT, IEND).
const VALID_1X1_PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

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
            "open-icon" => {
                let mut parts = arg.splitn(3, '|');
                let key = parts.next().filter(|s| !s.is_empty()).unwrap_or("ch:brand");
                let title = parts.next().filter(|s| !s.is_empty()).unwrap_or("#brand");
                let icon = parts.next().unwrap_or("web/icons/brand.svg");
                let mut tab = WebTab::new("conversation", key, title);
                tab.icon = Some(icon.into());
                host::open_web_tab(&tab)?;
                Ok(None)
            }
            "open-raster" => {
                let mut parts = arg.splitn(3, '|');
                let key = parts.next().filter(|s| !s.is_empty()).unwrap_or("dm:avatar");
                let title = parts.next().filter(|s| !s.is_empty()).unwrap_or("@alex");
                let icon_data = parts.next().unwrap_or(VALID_1X1_PNG);
                let mut tab = WebTab::new("conversation", key, title);
                tab.icon = Some("web/icons/brand.svg".into());
                tab.icon_data = Some(icon_data.into());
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
            "update-icon" => {
                let mut parts = arg.splitn(3, '|');
                let key = parts.next().unwrap_or("ch:brand");
                let opt = |raw: Option<&str>| match raw {
                    None | Some("-") => None,
                    Some("PNG") => Some(VALID_1X1_PNG.to_owned()),
                    Some(v) => Some(v.to_owned()),
                };
                let icon = opt(parts.next());
                let icon_data = opt(parts.next());
                host::update_web_tab("conversation", key, &WebTabPatch { icon, icon_data, ..WebTabPatch::default() })?;
                Ok(None)
            }
            "set-badge" => {
                let mut parts = arg.splitn(4, '|');
                let key = parts.next().unwrap_or("ch:general");
                let tone = match parts.next().unwrap_or("accent") {
                    "none" => TabBadge::None,
                    "neutral" => TabBadge::Neutral,
                    "accent" => TabBadge::Accent,
                    "warning" => TabBadge::Warning,
                    "danger" => TabBadge::Danger,
                    "success" => TabBadge::Success,
                    _ => TabBadge::Accent,
                };
                let text = match parts.next() {
                    None | Some("-") => None,
                    Some(v) => Some(v),
                };
                let tooltip = match parts.next() {
                    None | Some("-") => None,
                    Some(v) => Some(v),
                };
                host::set_web_tab_badge("conversation", key, tone, text, tooltip)?;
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
