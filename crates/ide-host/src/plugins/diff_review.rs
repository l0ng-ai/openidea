//! A review belongs to one plugin and window. Never trust a path, revision or
//! thread permission supplied by the editor when routing an action.
use super::{PluginHost, api::Shared};
use ide_core::{IdeError, IdeResult};
use ide_plugin::{
    DiffReview, DiffReviewAction, DiffReviewEvent, FileDiff, HostError, ReviewSide, WorkbenchEvent, validate_file_diff,
    validate_label,
};
use std::{
    collections::BTreeMap,
    hash::{DefaultHasher, Hash, Hasher},
    time::Duration,
};
use tokio::sync::oneshot;
use uuid::Uuid;

type Reply = oneshot::Sender<IdeResult<DiffReview>>;

pub(super) struct Session {
    pub plugin: String,
    pub client: String,
    key: String,
    path: String,
    lines: [u32; 2],
    permissions: Permissions,
    pending: Option<(String, Reply)>,
    /// Opened by `open-review-diff` rather than a review view's activation, with this diff:
    /// opening the same key, path and diff again reuses the session and so its tab.
    standalone: Option<u64>,
}

impl Session {
    fn awaits(&self, plugin: &str, client: Option<&str>, request: &str) -> bool {
        self.plugin == plugin
            && Some(self.client.as_str()) == client
            && self.pending.as_ref().is_some_and(|(id, tx)| id == request && !tx.is_closed())
    }
}

struct Permissions {
    comment: bool,
    threads: BTreeMap<String, ThreadPermissions>,
}

struct ThreadPermissions {
    reply: bool,
    resolve: bool,
    resolved: bool,
}

fn lines(text: Option<&str>) -> u32 {
    // Match CodeMirror's CR, CRLF and LF splitting, including a final empty line.
    text.map_or(0, |s| s.split(['\r', '\n']).count() as u32 - s.matches("\r\n").count() as u32)
}

fn valid_range(lines: [u32; 2], side: ReviewSide, start: u32, end: u32) -> bool {
    start <= end && end < lines[usize::from(side == ReviewSide::Right)]
}

fn valid_body(body: &str) -> bool {
    body.len() <= 64 * 1024 && !body.trim().is_empty() && !body.contains('\0')
}

impl Permissions {
    fn for_diff(diff: &FileDiff, path: &str, review: &DiffReview) -> Result<([u32; 2], Self), HostError> {
        validate_file_diff(diff, Some(path))?;
        let lines = [lines(diff.left.as_deref()), lines(diff.right.as_deref())];
        Ok((lines, Self::for_review(review, lines)?))
    }

    fn for_review(review: &DiffReview, lines: [u32; 2]) -> Result<Self, HostError> {
        let mut threads = BTreeMap::new();
        let mut bytes = 0;
        let mut count = 0;
        for t in &review.threads {
            validate_label(&t.id, 256)?;
            if t.comments.is_empty() || !valid_range(lines, t.side, t.start, t.end) || threads.contains_key(&t.id) {
                return Err(HostError::Invalid("invalid review thread".into()));
            }
            for c in &t.comments {
                validate_label(&c.author, 128)?;
                validate_label(&c.date, 128)?;
                bytes += c.body.len();
                count += 1;
                if !valid_body(&c.body) || bytes > 1 << 20 || count > 1000 {
                    return Err(HostError::Invalid("invalid or oversized review comments".into()));
                }
            }
            threads.insert(
                t.id.clone(),
                ThreadPermissions { reply: t.can_reply, resolve: t.can_resolve, resolved: t.resolved },
            );
        }
        Ok(Self { comment: review.can_comment, threads })
    }

    fn allows(&self, action: &DiffReviewAction, lines: [u32; 2]) -> bool {
        match action {
            DiffReviewAction::Comment { side, start, end, body } => {
                self.comment && valid_range(lines, *side, *start, *end) && valid_body(body)
            }
            DiffReviewAction::Reply { thread, body } => {
                self.threads.get(thread).is_some_and(|t| t.reply) && valid_body(body)
            }
            DiffReviewAction::SetResolved { thread, resolved } => {
                self.threads.get(thread).is_some_and(|t| t.resolve && t.resolved != *resolved)
            }
        }
    }
}

fn diff_hash(diff: &FileDiff) -> u64 {
    let mut hasher = DefaultHasher::new();
    (&diff.left, &diff.right, &diff.left_label, &diff.right_label, &diff.title).hash(&mut hasher);
    hasher.finish()
}

pub(super) fn valid_forwarded_review(session: &str, diff: &FileDiff, path: &str, review: &DiffReview) -> bool {
    Uuid::try_parse(session).is_ok() && Permissions::for_diff(diff, path, review).is_ok()
}

impl Shared {
    /// A standalone review (`open-review-diff`) of a key, path and diff already open in
    /// this window keeps its session: the tab is reused and shows the new snapshot.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn register_diff_review(
        &self,
        plugin: &str,
        client: &str,
        diff: &FileDiff,
        key: String,
        path: &str,
        review: &DiffReview,
        standalone: bool,
    ) -> Result<String, HostError> {
        validate_label(&key, 256)?;
        let (lines, permissions) = Permissions::for_diff(diff, path, review)?;
        let standalone = standalone.then(|| diff_hash(diff));
        let mut sessions = self.diff_reviews.lock();
        if self.client_closed(client) {
            return Err(HostError::Cancelled);
        }
        if standalone.is_some()
            && let Some((id, session)) = sessions.iter_mut().find(|(_, s)| {
                s.plugin == plugin && s.client == client && s.standalone == standalone && s.key == key && s.path == path
            })
        {
            session.permissions = permissions;
            return Ok(id.clone());
        }
        if sessions.values().filter(|s| s.plugin == plugin && s.client == client).count() >= 32 {
            return Err(HostError::Invalid("at most 32 open review diffs".into()));
        }
        let session = Uuid::new_v4().to_string();
        sessions.insert(
            session.clone(),
            Session {
                plugin: plugin.into(),
                client: client.into(),
                key,
                path: path.to_owned(),
                lines,
                permissions,
                pending: None,
                standalone,
            },
        );
        Ok(session)
    }

    pub(super) fn close_diff_review(&self, client: &str, session: &str) {
        let mut sessions = self.diff_reviews.lock();
        if sessions.get(session).is_some_and(|s| s.client == client) {
            sessions.remove(session);
        }
    }

    // Checked again on the actor, since a queued request may outlive its tab or plugin.
    pub(super) fn review_request_live(&self, plugin: &str, client: Option<&str>, request: &str) -> bool {
        self.diff_reviews.lock().values().any(|s| s.awaits(plugin, client, request))
    }

    pub(super) fn reply_diff_review(
        &self,
        plugin: &str,
        client: &str,
        request: &str,
        reply: Result<DiffReview, String>,
    ) -> Result<(), HostError> {
        let mut sessions = self.diff_reviews.lock();
        let session = sessions
            .values_mut()
            .find(|s| s.awaits(plugin, Some(client), request))
            .ok_or_else(|| HostError::NotFound("unknown review request".into()))?;
        let (_, tx) = session.pending.take().expect("matching pending request");
        let result = match &reply {
            Ok(review) => Permissions::for_review(review, session.lines).map(Some),
            Err(message) => validate_label(message, 1024).map(|()| None),
        };
        let permissions = match result {
            Ok(p) => p,
            Err(e) => {
                let _ = tx.send(Err(IdeError::invalid(e.to_string())));
                return Err(e);
            }
        };
        tx.send(reply.map_err(IdeError::invalid)).map_err(|_| HostError::Cancelled)?;
        if let Some(p) = permissions {
            session.permissions = p;
        }
        Ok(())
    }
}

impl PluginHost {
    pub fn close_diff_review(&self, client: &str, session: &str) {
        self.shared.close_diff_review(client, session);
    }

    pub async fn diff_review_action(
        &self,
        client: &str,
        session: &str,
        action: DiffReviewAction,
    ) -> IdeResult<DiffReview> {
        let (tx, rx) = oneshot::channel();
        let (plugin, event) = {
            let mut sessions = self.shared.diff_reviews.lock();
            let s = sessions
                .get_mut(session)
                .filter(|s| s.client == client)
                .ok_or_else(|| IdeError::not_found("unknown review session"))?;
            if !s.permissions.allows(&action, s.lines) {
                return Err(IdeError::invalid("invalid review action"));
            }
            // One mutation at a time: replies replace the complete snapshot.
            if s.pending.as_ref().is_some_and(|(_, tx)| !tx.is_closed()) {
                return Err(IdeError::invalid("a review action is pending"));
            }
            let request_id = Uuid::new_v4().to_string();
            s.pending = Some((request_id.clone(), tx));
            (s.plugin.clone(), DiffReviewEvent { request_id, key: s.key.clone(), path: s.path.clone(), action })
        };
        self.post_owned_event(&plugin, client, WorkbenchEvent::DiffReviewAction(event));
        self.event_wake().notify();
        tokio::time::timeout(Duration::from_secs(30), rx)
            .await
            .map_err(|_| IdeError::internal("review action timed out"))?
            .map_err(|_| IdeError::cancelled())?
    }
}
