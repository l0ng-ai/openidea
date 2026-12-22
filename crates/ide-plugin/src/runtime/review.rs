//! Live guest resources belong to one runtime and one originating tool-window mount.
use super::{CallError, GuestError, Invocation, MAX_VIEW_ITEMS, Runtime, StoreData, event_to_wit_view, wit_types};
use crate::{FileDiff, ViewButton, ViewEvent, ViewTreeItem};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use wasmtime::component::{Resource, ResourceAny};

pub(super) use self::bindings::exports::openidea::plugin::change_review_provider as provider;
use self::bindings::openidea::plugin::{change_review_types as wit, change_review_views};
pub(super) use change_review_views::add_to_linker;

mod bindings {
    wasmtime::component::bindgen!({
        world: "change-review", path: "../../wit",
        imports: { default: trappable },
        with: {
            "openidea:plugin/types": crate::wit_host::bindings::openidea::plugin::types,
            "openidea:plugin/workspace": crate::wit_host::bindings::openidea::plugin::workspace,
            "openidea:plugin/editor": crate::wit_host::bindings::openidea::plugin::editor,
            "openidea:plugin/invocation": crate::wit_host::bindings::openidea::plugin::invocation,
            "openidea:plugin/process": crate::wit_host::bindings::openidea::plugin::process,
            "openidea:plugin/detail-types": crate::wit_host::bindings::openidea::plugin::detail_types,
            "openidea:plugin/views": crate::wit_host::bindings::openidea::plugin::views,
            "openidea:plugin/view-types": crate::wit_host::views_bindings::openidea::plugin::view_types,
        },
    });
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum ReviewRequest {
    Open,
    Render,
    Preview(ReviewTarget),
    Activate(ReviewTarget),
    Tree(ViewEvent),
    GroupByDirectory(bool),
    ExpandAll,
    CollapseAll,
    Locate(String),
    Close,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewTarget {
    pub row_key: String,
    pub comparison_key: String,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum ReviewReply {
    Mounted(String),
    Fallback,
    Model(ReviewModel),
    Message(String),
    Diff(FileDiff),
    Opened {
        diff: FileDiff,
        name: Option<String>,
    },
    Discussion {
        session: String,
        diff: FileDiff,
        path: String,
        review: crate::DiffReview,
        #[specta(optional)]
        at: Option<crate::DiffPosition>,
    },
    Done,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewModel {
    pub rows: Vec<ReviewRow>,
    pub directory: bool,
    pub toolbar: Vec<ViewButton>,
    pub status: Option<String>,
}

#[derive(Clone, Debug, Serialize, Type)]
pub struct ReviewRow {
    pub item: ViewTreeItem,
    pub file: Option<ReviewFile>,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFile {
    pub name: String,
    pub comparison_key: String,
    pub status: ReviewStatus,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    Conflicted,
    TypeChanged,
}

fn invalid(reason: &str) -> CallError {
    CallError::Guest(GuestError::Invalid(reason.into()))
}

fn valid(text: &str) -> bool {
    !text.is_empty() && text.len() <= 1024 && !text.contains(['\0', '\r', '\n'])
}

impl TryFrom<wit::Review> for ReviewModel {
    type Error = CallError;

    fn try_from(model: wit::Review) -> Result<Self, Self::Error> {
        if model.rows.len() > MAX_VIEW_ITEMS || model.toolbar.len() > 32 {
            return Err(invalid("review exceeds row or button limit"));
        }
        let mut rows = Vec::with_capacity(model.rows.len());
        let mut depths = HashMap::new();
        let mut comparisons = HashSet::new();
        for row in model.rows {
            let (item, file) = match row {
                wit::Row::Group(item) => (item, None),
                wit::Row::File(f) => {
                    if !valid(&f.file_name)
                        || !valid(&f.comparison_key)
                        || !comparisons.insert(f.comparison_key.clone())
                        || f.item.expandable
                        || f.item.expanded
                    {
                        return Err(invalid("invalid review file or duplicate comparison"));
                    }
                    let status = match f.status.as_str() {
                        "added" => ReviewStatus::Added,
                        "deleted" => ReviewStatus::Deleted,
                        "renamed" => ReviewStatus::Renamed,
                        "copied" => ReviewStatus::Copied,
                        "untracked" => ReviewStatus::Untracked,
                        "conflicted" => ReviewStatus::Conflicted,
                        "type-changed" => ReviewStatus::TypeChanged,
                        // `modified`, and statuses added after this IDE.
                        _ => ReviewStatus::Modified,
                    };
                    (f.item, Some(ReviewFile { name: f.file_name, comparison_key: f.comparison_key, status }))
                }
            };
            let depth = match &item.parent {
                None => 0,
                Some(parent) => {
                    depths.get(parent).copied().flatten().ok_or_else(|| invalid("invalid review parent"))? + 1
                }
            };
            if depth > 128
                || !valid(&item.key)
                || !valid(&item.label)
                || item.detail.as_ref().is_some_and(|s| s.len() > 4096)
                || item.icon.as_ref().is_some_and(|s| !valid(s))
                || depths.insert(item.key.clone(), file.is_none().then_some(depth)).is_some()
            {
                return Err(invalid("invalid or duplicate review row"));
            }
            rows.push(ReviewRow {
                item: ViewTreeItem {
                    key: item.key,
                    parent: item.parent,
                    label: item.label,
                    icon: item.icon,
                    detail: item.detail,
                    expandable: item.expandable,
                    expanded: item.expanded,
                },
                file,
            });
        }
        let mut ids = HashSet::new();
        let mut toolbar = Vec::new();
        for b in model.toolbar {
            if !valid(&b.id)
                || !ids.insert(b.id.clone())
                || !valid(&b.label)
                || b.icon.as_ref().is_some_and(|s| !valid(s))
            {
                return Err(invalid("invalid review button"));
            }
            toolbar.push(ViewButton { id: b.id, label: b.label, icon: b.icon, enabled: b.enabled });
        }
        if model.status.as_ref().is_some_and(|s| s.len() > 4096) {
            return Err(invalid("review status too long"));
        }
        Ok(Self { rows, toolbar, status: model.status, directory: model.grouping != "flat" })
    }
}

// Capture the import as the activation's reply. Only the originating UI can
// consume it, after checking its live mount and pending selection again.
pub(super) struct Activation {
    target: ReviewTarget,
    opened: Option<ReviewReply>,
}

impl change_review_views::Host for StoreData {
    fn open_diff(
        &mut self,
        target: wit::Target,
        diff: wit::FileDiff,
        name: Option<String>,
    ) -> wasmtime::Result<Result<(), wit_types::Error>> {
        let Some(activation) = &mut self.review_activation else {
            return Ok(Err(wit_types::Error::Invalid("outside review activation".into())));
        };
        Ok(activation.capture(&target, diff.into(), name))
    }
}

impl StoreData {
    pub(crate) fn open_diff_review(
        &mut self,
        diff: FileDiff,
        key: String,
        path: String,
        review: crate::DiffReview,
        at: Option<crate::DiffPosition>,
    ) -> Result<(), crate::HostError> {
        let client = self.invocation.client.as_deref().ok_or(crate::HostError::Cancelled)?;
        if self.review_activation.as_ref().is_some_and(|a| a.opened.is_some()) {
            return Err(crate::HostError::Invalid("review activation already opened a diff".into()));
        }
        let standalone = self.review_activation.is_none();
        let session = self.host.register_diff_review(client, &diff, key, &path, &review, standalone)?;
        if let Some(activation) = &mut self.review_activation {
            activation.opened = Some(ReviewReply::Discussion { session, diff, path, review, at });
        } else {
            self.host.show_diff_review(client, session, diff, path, review, at);
        }
        Ok(())
    }
}

impl Activation {
    fn capture(&mut self, target: &wit::Target, diff: FileDiff, name: Option<String>) -> Result<(), wit_types::Error> {
        if self.opened.is_some() || !self.target.matches(target) {
            return Err(wit_types::Error::Stale);
        }
        crate::validate_file_diff(&diff, name.as_deref()).map_err(crate::wit_host::to_wit)?;
        self.opened = Some(ReviewReply::Opened { diff, name });
        Ok(())
    }
}

impl ReviewTarget {
    fn matches(&self, other: &wit::Target) -> bool {
        self.row_key == other.row_key && self.comparison_key == other.comparison_key
    }
}

pub(super) type Mounts = HashMap<String, Mount>;

pub(super) struct Mount {
    client: String,
    root: Option<PathBuf>,
    view: String,
    resource: ResourceAny,
    rows: HashMap<String, Option<String>>,
    buttons: HashSet<String>,
}

impl Mount {
    fn event(&self, request: ReviewRequest) -> Result<wit::Event, CallError> {
        use ReviewRequest as R;
        Ok(match request {
            R::Tree(e)
                if match &e {
                    ViewEvent::Select { key } | ViewEvent::Expand { key } | ViewEvent::Collapse { key } => {
                        self.rows.contains_key(key)
                    }
                    ViewEvent::Button { id } => self.buttons.contains(id),
                    _ => false,
                } =>
            {
                wit::Event::Tree(event_to_wit_view(e))
            }
            R::Activate(t) => wit::Event::Tree(event_to_wit_view(ViewEvent::Activate { key: t.row_key })),
            R::GroupByDirectory(on) => wit::Event::SetGrouping(if on { "directory" } else { "flat" }.into()),
            R::ExpandAll => wit::Event::ExpandAll,
            R::CollapseAll => wit::Event::CollapseAll,
            R::Locate(key) if valid(&key) => wit::Event::Locate(key),
            _ => return Err(invalid("invalid review event")),
        })
    }
}

impl Runtime {
    pub fn review(
        &mut self,
        view: &str,
        id: &str,
        request: ReviewRequest,
        inv: Invocation,
    ) -> Result<ReviewReply, CallError> {
        use ReviewRequest as R;
        if self.exports.review.is_none() {
            return Err(CallError::missing_export("change-review-provider"));
        }
        let client = inv.client.clone().ok_or_else(|| invalid("a review needs a window"))?;
        let root = inv.workspace_root.clone();
        if matches!(request, R::Open) {
            if self.reviews.len() >= 128 {
                return Err(invalid("too many open reviews"));
            }
            let resource = self
                .call("review.open", inv, self.limits.timeout, |e, store| {
                    let ctx = store.data_mut().new_invocation()?;
                    let result =
                        e.review.as_ref().unwrap().call_open(&mut *store, view, Resource::new_borrow(ctx.rep()));
                    store.data_mut().drop_invocation(ctx);
                    result
                })?
                .map_err(|err| CallError::Guest(err.into()))?;
            let Some(resource) = resource else { return Ok(ReviewReply::Fallback) };
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let id = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
            self.reviews.insert(
                id.clone(),
                Mount { client, root, view: view.into(), resource, rows: HashMap::new(), buttons: HashSet::new() },
            );
            return Ok(ReviewReply::Mounted(id));
        }
        let mount = self
            .reviews
            .get(id)
            .filter(|m| m.view == view && m.client == client && m.root == root)
            .ok_or(CallError::Guest(GuestError::Stale))?;
        let resource = mount.resource;
        if let R::Preview(target) | R::Activate(target) = &request
            && mount.rows.get(&target.row_key).and_then(Option::as_ref) != Some(&target.comparison_key)
        {
            return Err(CallError::Guest(GuestError::Stale));
        }
        match request {
            R::Close => {
                self.drop_review(id)?;
                Ok(ReviewReply::Done)
            }
            R::Render => {
                let model = self
                    .call("review.render", inv, self.limits.timeout, |e, store| {
                        let ctx = store.data_mut().new_invocation()?;
                        let result = e.review.as_ref().unwrap().review_view().call_render(
                            &mut *store,
                            resource,
                            Resource::new_borrow(ctx.rep()),
                        );
                        store.data_mut().drop_invocation(ctx);
                        result
                    })?
                    .map_err(|err| CallError::Guest(err.into()))?;
                let model = ReviewModel::try_from(model)?;
                let mount = self.reviews.get_mut(id).unwrap();
                mount.rows = model
                    .rows
                    .iter()
                    .map(|r| (r.item.key.clone(), r.file.as_ref().map(|f| f.comparison_key.clone())))
                    .collect();
                mount.buttons = model.toolbar.iter().filter(|b| b.enabled).map(|b| b.id.clone()).collect();
                Ok(ReviewReply::Model(model))
            }
            R::Preview(target) => {
                let reply = self
                    .call("review.preview", inv, self.limits.timeout, |e, store| {
                        let ctx = store.data_mut().new_invocation()?;
                        let result = e.review.as_ref().unwrap().review_view().call_read_preview(
                            &mut *store,
                            resource,
                            &wit::Target {
                                row_key: target.row_key.clone(),
                                comparison_key: target.comparison_key.clone(),
                            },
                            Resource::new_borrow(ctx.rep()),
                        );
                        store.data_mut().drop_invocation(ctx);
                        result
                    })?
                    .map_err(|err| CallError::Guest(err.into()))?;
                if !target.matches(&reply.target) {
                    return Err(CallError::Guest(GuestError::Stale));
                }
                match reply.body {
                    wit::PreviewBody::Message(text) if text.len() <= 4096 => Ok(ReviewReply::Message(text)),
                    wit::PreviewBody::Message(_) => Err(invalid("review message too long")),
                    wit::PreviewBody::Diff(diff) => Ok(ReviewReply::Diff(diff.into())),
                    wit::PreviewBody::Other(e) => Ok(ReviewReply::Message(format!(
                        "This preview needs a newer version of OpenIDEA ({}).",
                        e.kind.chars().take(64).collect::<String>()
                    ))),
                }
            }
            event => {
                let activation = match &event {
                    R::Activate(target) => Some(Activation { target: target.clone(), opened: None }),
                    _ => None,
                };
                // An embedded page can request a file without a user gesture.
                let automatic = view.starts_with("tab:") && matches!(event, R::Locate(_));
                let event = mount.event(event)?;
                let (result, opened) = self.call("review.handle", inv, self.limits.timeout, |e, store| {
                    let ctx = store.data_mut().new_invocation()?;
                    store.data_mut().interactive = !automatic;
                    store.data_mut().user_invoked = !automatic;
                    store.data_mut().review_activation = activation;
                    let result = e.review.as_ref().unwrap().review_view().call_handle(
                        &mut *store,
                        resource,
                        &event,
                        Resource::new_borrow(ctx.rep()),
                    );
                    let opened = store.data_mut().review_activation.take().and_then(|a| a.opened);
                    if !matches!(&result, Ok(Ok(())))
                        && let Some(ReviewReply::Discussion { session, .. }) = &opened
                        && let Some(client) = store.data().invocation.client.as_deref()
                    {
                        store.data().host.close_diff_review(client, session);
                    }
                    store.data_mut().drop_invocation(ctx);
                    Ok((result?, opened))
                })?;
                result.map_err(|err| CallError::Guest(err.into()))?;
                Ok(opened.unwrap_or(ReviewReply::Done))
            }
        }
    }

    fn drop_review(&mut self, id: &str) -> Result<(), CallError> {
        if let Some(mount) = self.reviews.remove(id) {
            self.call("review.close", Invocation::default(), self.limits.timeout, |_, store| {
                mount.resource.resource_drop(store)
            })?;
        }
        Ok(())
    }

    pub fn close_reviews(&mut self, window: &str) -> Result<(), CallError> {
        let ids: Vec<_> = self.reviews.iter().filter(|(_, m)| m.client == window).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.drop_review(&id)?;
        }
        Ok(())
    }

    pub(crate) fn has_reviews(&self) -> bool {
        !self.reviews.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_open_does_not_consume_the_activation() {
        let target = wit::Target { row_key: "file".into(), comparison_key: "pair".into() };
        let mut activation = Activation {
            target: ReviewTarget { row_key: target.row_key.clone(), comparison_key: target.comparison_key.clone() },
            opened: None,
        };
        let diff = FileDiff { right: Some("added".into()), ..Default::default() };
        assert!(matches!(activation.capture(&target, FileDiff::default(), None), Err(wit_types::Error::Invalid(_))));
        assert!(matches!(
            activation.capture(&target, diff.clone(), Some("bad\nname".into())),
            Err(wit_types::Error::Invalid(_))
        ));
        activation.capture(&target, diff.clone(), Some("file".into())).unwrap();
        assert!(matches!(activation.capture(&target, diff, None), Err(wit_types::Error::Stale)));
    }
}
