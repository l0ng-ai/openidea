//! Open `git-revision:` documents of a revision that moves (`HEAD`, a branch, a tag) follow it.
//!
//! The diff viewer names a revision pane's document by the revision as written, so `HEAD` stays
//! one document while HEAD moves. Every repository change the project publishes (`VcsChanged`
//! through its sink, see [`RevisionDocuments::observe`]) asks for a refresh: each such document's
//! blob is read again and, when its text, encoding, BOM or line ending changed, replaced in place,
//! which every window showing it receives as an ordinary patch (and `DocEncoding`). A document of
//! a full object id names an immutable blob and is never read again.
//!
//! Refreshes run one at a time on a blocking thread, holding no lock while Git reads: one runs and
//! at most one more waits, and every request made while one runs folds into that waiting one,
//! which starts after the last of them. Passes never overlap, and the last read of a document is
//! always one made after the last change; events that keep coming during a long burst (a rebase)
//! keep starting one pass after another, each reading every open document once.

use super::commands::{read_revision, revision_target};
use crate::Project;
use ide_core::{DocId, EventSink, IdeEvent, IdeResult, SharedSink};
use parking_lot::Mutex;
use std::sync::{Arc, OnceLock, Weak};

/// The refreshes of one project's revision documents.
pub(crate) struct RevisionDocuments {
    project: OnceLock<Weak<Project>>,
    runtime: tokio::runtime::Handle,
    passes: Mutex<Passes>,
    /// The number of the last refresh done.
    done: tokio::sync::watch::Sender<u64>,
}

#[derive(Default)]
struct Passes {
    /// Refreshes asked for so far; a refresh is numbered by this count when it starts.
    requested: u64,
    /// A thread is refreshing; it starts another refresh while `requested` is ahead of it.
    running: bool,
}

impl RevisionDocuments {
    pub(crate) fn new(runtime: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self {
            project: OnceLock::new(),
            runtime,
            passes: Mutex::default(),
            done: tokio::sync::watch::Sender::new(0),
        })
    }

    /// `sink`, asking for a refresh on every repository change sent through it.
    pub(crate) fn observe(self: &Arc<Self>, sink: SharedSink) -> SharedSink {
        Arc::new(Observed { inner: sink, documents: self.clone() })
    }

    /// The project whose documents are refreshed; before this, refreshes find none.
    pub(crate) fn bind(&self, project: &Arc<Project>) {
        let _ = self.project.set(Arc::downgrade(project));
    }

    /// The refreshes asked for so far.
    pub(crate) fn changes(&self) -> u64 {
        self.passes.lock().requested
    }

    /// For a document opened from a read that started when [`Self::changes`] was `changes`: a
    /// refresh asked for since then ran before the document existed, so it is asked for again.
    pub(crate) fn refresh_if_changed_since(self: &Arc<Self>, changes: u64) {
        if self.changes() != changes {
            self.request();
        }
    }

    /// Asks for a refresh and returns its number: the one that starts after this call is it or
    /// a later one.
    fn request(self: &Arc<Self>) -> u64 {
        let mut passes = self.passes.lock();
        passes.requested += 1;
        let number = passes.requested;
        if !passes.running {
            passes.running = true;
            drop(passes);
            let this = self.clone();
            // Detached: the thread ends once no refresh is left to run.
            drop(self.runtime.spawn_blocking(move || this.run()));
        }
        number
    }

    /// Refreshes the open revision documents now (the diff's Refresh) and waits for it.
    pub(crate) async fn refresh(self: &Arc<Self>) {
        let number = self.request();
        let mut done = self.done.subscribe();
        // Fails only once the sender is dropped, and `self` holds it.
        let _ = done.wait_for(|finished| *finished >= number).await;
    }

    fn run(&self) {
        loop {
            let number = self.passes.lock().requested;
            if let Some(project) = self.project.get().and_then(Weak::upgrade) {
                // A refresh that panics fails alone: the next request still gets one.
                let refreshed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| refresh_open(&project)));
                if refreshed.is_err() {
                    tracing::warn!(root = %project.root.display(), "refreshing revision documents panicked");
                }
            }
            self.done.send_replace(number);
            let mut passes = self.passes.lock();
            if passes.requested == number {
                passes.running = false;
                return;
            }
        }
    }
}

struct Observed {
    inner: SharedSink,
    documents: Arc<RevisionDocuments>,
}

impl EventSink for Observed {
    fn emit(&self, event: IdeEvent) {
        if matches!(event, IdeEvent::VcsChanged { .. }) {
            self.documents.request();
        }
        self.inner.emit(event);
    }
}

fn refresh_open(project: &Project) {
    for doc in project.documents.open_documents() {
        if project.closed.is_cancelled() {
            return;
        }
        let Ok(Some(uri)) = project.documents.virtual_uri(doc) else { continue };
        if !uri.starts_with("git-revision:") {
            continue;
        }
        // A document closed meanwhile is gone, and a revision Git no longer resolves (a deleted
        // branch) or cannot read now keeps the text it shows.
        if let Err(error) = refresh_document(project, doc, &uri) {
            tracing::debug!(%uri, %error, "revision document not refreshed");
        }
    }
}

/// Reads `doc`'s revision again and replaces its text when that changed.
fn refresh_document(project: &Project, doc: DocId, uri: &str) -> IdeResult<()> {
    let target = revision_target(uri)?;
    if is_object_id(&target.revision) {
        return Ok(());
    }
    let path = target.repo.join(&target.path);
    // An encoding the user chose decodes the new blob too; otherwise it is detected, as when the
    // document opened: a commit may have converted the file.
    let chosen = project.documents.chosen_encoding(doc)?;
    let (text, encoding, has_bom) =
        match read_revision(Some(project), None, &path, &target.revision, chosen.as_deref())? {
            Some((text, charset, has_bom)) => (text, charset.name().to_ascii_lowercase(), has_bom),
            // Gone from the revision: an empty side, as the diff shows a side it reads itself.
            None => (String::new(), project.documents.snapshot(doc)?.encoding, false),
        };
    // Checked under the document's lock: a project that closed during the read, or an encoding
    // chosen meanwhile, leaves the document as it is.
    let closed = &project.closed;
    let changed =
        project
            .documents
            .replace_virtual_if_changed(doc, &text, &encoding, has_bom, chosen.as_deref(), || !closed.is_cancelled())?;
    // The servers may hold the old revision's text for a click in the pane: give them back the
    // working copy, unless a revision request is running on it. That request puts the working
    // copy back when it ends (a click, a search) or keeps its session, and the next one swaps the
    // pane's new text in, since a swap compares the texts.
    if changed && project.lsp.is_swapped(&path) {
        project.lsp.restore_revision_path(&path, true, None);
    }
    Ok(())
}

/// A full Git object id (SHA-1 or SHA-256): it names one blob forever.
fn is_object_id(revision: &str) -> bool {
    matches!(revision.len(), 40 | 64) && revision.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_full_object_id_names_a_fixed_blob() {
        for (revision, fixed) in [
            ("0123456789abcdef0123456789abcdef01234567", true),
            (&*"ab".repeat(32), true),
            ("HEAD", false),
            ("main", false),
            ("HEAD~1", false),
            ("v1.2", false),
            ("stash@{0}", false),
            ("0123456", false),
            ("0123456789abcdef0123456789abcdef0123456z", false),
        ] {
            assert_eq!(is_object_id(revision), fixed, "{revision}");
        }
    }
}
