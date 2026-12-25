use openidea_plugin::{Plugin, register_plugin};

#[derive(Default)]
struct Changes;

impl Plugin for Changes {
    fn run_command(
        &mut self,
        id: &str,
        _: &openidea_plugin::Invocation,
        _: Option<&str>,
    ) -> Result<Option<String>, openidea_plugin::Error> {
        if id != "open" {
            return Err(openidea_plugin::Error::NotFound(id.into()));
        }
        let tab = openidea_plugin::views::WebTab::new("comparison", "sample:1", "Compare changes");
        openidea_plugin::host::open_web_tab(&tab)?;
        Ok(None)
    }
}

register_plugin!(Changes);

#[cfg(target_arch = "wasm32")]
mod review {
    use super::Changes;
    use openidea_plugin::change_review::*;
    use std::cell::Cell;

    #[derive(Default)]
    pub struct Pane {
        flat: Cell<bool>,
        collapsed: Cell<bool>,
        third: Cell<bool>,
    }

    impl Guest for Changes {
        type ReviewView = Pane;

        fn open(view: String, _: &Invocation) -> Result<Option<ReviewView>, Error> {
            let supported = view == "changes" || view.starts_with("tab:comparison:");
            Ok(supported.then(|| ReviewView::new(Pane::default())))
        }
    }

    impl Pane {
        fn target(&self, key: &str) -> Result<Target, Error> {
            let comparison = match key {
                "config" if self.third.get() => "config:1-3",
                "config" => "config:1-2",
                "notes" => "notes:added",
                _ => return Err(Error::NotFound(key.into())),
            };
            Ok(Target { row_key: key.into(), comparison_key: comparison.into() })
        }

        fn diff(&self, target: &Target) -> Result<FileDiff, Error> {
            if self.target(&target.row_key)?.comparison_key != target.comparison_key {
                return Err(Error::Stale);
            }
            let notes = target.row_key == "notes";
            Ok(FileDiff {
                left: (!notes).then(|| "timeout = 10\n".into()),
                right: Some(
                    if notes {
                        "Release notes\n"
                    } else if self.third.get() {
                        "timeout = 30\n"
                    } else {
                        "timeout = 20\n"
                    }
                    .into(),
                ),
                left_label: Some("Stage 1".into()),
                right_label: Some(
                    if notes {
                        "Added"
                    } else if self.third.get() {
                        "Stage 3"
                    } else {
                        "Stage 2"
                    }
                    .into(),
                ),
                title: Some(if notes { "notes.md" } else { "config.toml" }.into()),
            })
        }
    }

    impl GuestReviewView for Pane {
        fn render(&self, _: &Invocation) -> Result<Review, Error> {
            let mut rows = Vec::new();
            if !self.flat.get() {
                rows.push(Row::Group(TreeItem {
                    key: "src".into(),
                    parent: None,
                    label: "src".into(),
                    icon: Some("folder".into()),
                    detail: None,
                    expandable: true,
                    expanded: !self.collapsed.get(),
                }));
            }
            for (key, name, status) in [("config", "config.toml", "conflicted"), ("notes", "notes.md", "added")] {
                rows.push(Row::File(File {
                    item: TreeItem {
                        key: key.into(),
                        parent: (!self.flat.get()).then(|| "src".into()),
                        label: name.into(),
                        icon: None,
                        detail: self.flat.get().then(|| "src".into()),
                        expandable: false,
                        expanded: false,
                    },
                    file_name: format!("src/{name}"),
                    status: status.into(),
                    comparison_key: self.target(key)?.comparison_key,
                }));
            }
            Ok(Review {
                rows,
                grouping: if self.flat.get() { "flat" } else { "directory" }.into(),
                toolbar: vec![Button {
                    id: "pair".into(),
                    label: if self.third.get() { "Stage 1 → 2" } else { "Stage 1 → 3" }.into(),
                    icon: None,
                    enabled: true,
                }],
                status: None,
            })
        }

        fn handle(&self, event: Event, _: &Invocation) -> Result<(), Error> {
            match event {
                Event::Tree(ViewEvent::Activate(key)) => {
                    let target = self.target(&key)?;
                    let diff = self.diff(&target)?;
                    open_diff(&target, &diff, diff.title.as_deref())?;
                }
                Event::Tree(ViewEvent::Button(id)) if id == "pair" => self.third.set(!self.third.get()),
                Event::Tree(ViewEvent::Select(_)) => {}
                Event::Tree(ViewEvent::Collapse(_)) | Event::CollapseAll => self.collapsed.set(true),
                Event::Tree(ViewEvent::Expand(_)) | Event::ExpandAll => self.collapsed.set(false),
                Event::SetGrouping(mode) => self.flat.set(mode == "flat"),
                Event::Locate(key) => {
                    if key != self.target("config")?.comparison_key && key != "notes:added" {
                        return Err(Error::NotFound(key));
                    }
                    self.collapsed.set(false);
                }
                // Events added after this plugin was built.
                Event::Other(_) => {}
                _ => return Err(Error::Invalid("unexpected review event".into())),
            }
            Ok(())
        }

        fn read_preview(&self, target: Target, _: &Invocation) -> Result<Preview, Error> {
            Ok(Preview { body: PreviewBody::Diff(self.diff(&target)?), target })
        }
    }

    openidea_plugin::change_review::export!(Changes with_types_in openidea_plugin::change_review);
}
