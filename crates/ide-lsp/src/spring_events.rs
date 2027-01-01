//! Spring event markers of a Java document: the places that publish an event with its listeners,
//! and the listeners with the places that publish their event. The source is java-analyzer's
//! `java-analyzer/springEventMarkers`, one request per document; its answer is turned into the
//! server-independent [`SpringEventMarker`]s the gutter shows.

use crate::types::{SpringEventDirection, SpringEventMarker, SpringEventTarget};
use crate::{LspManager, Target, lsp};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Range};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

/// `{ textDocument: { uri } }` → `{ markers: [{ range, name, direction, targets: [{ location, label }] }] }`.
pub(crate) const METHOD: &str = "java-analyzer/springEventMarkers";
/// Sent by the server, to clients that declare it, when markers of open documents may have changed.
pub(crate) const CHANGED: &str = "java-analyzer/springEventMarkersChanged";
/// The first answer of a large workspace reads every file that publishes or listens.
const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Answer {
    markers: Vec<WireMarker>,
}

#[derive(Deserialize)]
struct WireMarker {
    range: lsp::Range,
    name: String,
    direction: SpringEventDirection,
    targets: Vec<WireTarget>,
}

#[derive(Deserialize)]
struct WireTarget {
    location: lsp::Location,
    label: String,
}

impl LspManager {
    /// The document's Spring event markers; `None` when no server attached to it provides them
    /// (jdtls, an older java-analyzer, a server not running yet), without asking any server.
    pub async fn spring_event_markers(
        &self,
        doc: DocId,
        cancel: CancellationToken,
    ) -> IdeResult<Option<Vec<SpringEventMarker>>> {
        // Only an instance the document is open on: waiting for servers to start would hold
        // every Java file of a jdtls project for a background feature.
        let source = self.docs.lock().get(&doc).and_then(|d| {
            d.servers.iter().find_map(|a| {
                let run = a.server.running()?;
                let provides = {
                    let caps = run.caps.read();
                    // Event navigation is implementation navigation: `features` without it leave it out.
                    caps.restriction.implementation() && caps.raw["experimental"][METHOD] == true
                };
                (provides && a.opened_gen == Some(run.generation)).then(|| Target::new(a.server.clone(), run))
            })
        });
        let Some(target) = source else { return Ok(None) };
        // The gutter shows the working copy. A revision a diff left in the servers goes back first;
        // one still answering a click stays, and putting it back asks for the markers again.
        self.restore_revision(doc);
        let snap = self.snapshot(doc)?;
        if self.is_swapped(&snap.path) {
            return Err(IdeError::cancelled());
        }
        let answer: Option<Answer> =
            self.call(&target, METHOD, json!({ "textDocument": snap.ident() }), Some(&cancel), TIMEOUT).await?;
        // Ranges are read against the text the request was made for.
        if self.snapshot(doc)?.version != snap.version {
            return Err(IdeError::cancelled());
        }
        let enc = target.enc();
        let conv = self.conv(enc);
        let pos = |p| snap.text.lsp_to_ide(enc, p);
        let markers = answer.map_or_else(Vec::new, |a| a.markers);
        Ok(Some(
            markers
                .into_iter()
                .filter_map(|m| {
                    let targets: Vec<_> = m
                        .targets
                        .into_iter()
                        .filter_map(|t| {
                            Some(SpringEventTarget { location: conv.location(&t.location)?, label: t.label })
                        })
                        .collect();
                    (!targets.is_empty()).then(|| SpringEventMarker {
                        range: Range::new(pos(m.range.start), pos(m.range.end)),
                        name: m.name,
                        direction: m.direction,
                        targets,
                    })
                })
                .collect(),
        ))
    }
}
