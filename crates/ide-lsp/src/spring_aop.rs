//! Spring AOP markers of a Java document: advised methods with the advices applied to them, and
//! advice methods with the number of the methods they advise. The first source is
//! java-analyzer's `java-analyzer/springAopMarkers`, one request per document; its answer is
//! turned into the server-independent [`SpringAopMarker`]s the gutter shows. An advice's advised
//! methods are unbounded, so the marker only counts them: `java-analyzer/springAopAdvised` fetches
//! them when the user clicks the marker.

use crate::types::{SpringAopAdviceKind, SpringAopDirection, SpringAopMarker, SpringAopTarget};
use crate::{LspManager, Target, lsp};
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, Pos, Range};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

/// `{ textDocument: { uri } }` → `{ markers: [{ range, name, direction, targetCount, targets: [{ location, label, adviceKind, order }] }] }`.
/// `targets` is inline for `toAdvice`; empty for `toAdvised`, where `targetCount` is the number of
/// advised methods.
pub(crate) const METHOD: &str = "java-analyzer/springAopMarkers";
/// `{ textDocument, position }` at an advice method's name → `{ targets: [{ location, label }] }`.
pub(crate) const ADVISED: &str = "java-analyzer/springAopAdvised";
/// Sent by the server, to clients that declare it, when markers of open documents may have changed.
pub(crate) const CHANGED: &str = "java-analyzer/springAopMarkersChanged";
/// The first answer of a large workspace pairs every advised method with its advices.
const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Answer {
    markers: Vec<WireMarker>,
}

#[derive(Deserialize)]
struct WireMarker {
    range: lsp::Range,
    name: String,
    direction: SpringAopDirection,
    #[serde(rename = "targetCount")]
    target_count: u32,
    targets: Vec<WireTarget>,
}

#[derive(Deserialize)]
struct AdvisedAnswer {
    targets: Vec<WireTarget>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTarget {
    location: lsp::Location,
    label: String,
    #[serde(default)]
    advice_kind: Option<SpringAopAdviceKind>,
    #[serde(default)]
    order: Option<i32>,
}

fn convert_target(conv: &crate::convert::Conv<'_>, t: WireTarget) -> Option<SpringAopTarget> {
    Some(SpringAopTarget {
        location: conv.location(&t.location)?,
        label: t.label,
        advice_kind: t.advice_kind,
        order: t.order,
    })
}

impl LspManager {
    /// The document's Spring AOP markers; `None` when no server attached to it provides them
    /// (jdtls, an older java-analyzer, a server not running yet), without asking any server.
    pub async fn spring_aop_markers(
        &self,
        doc: DocId,
        cancel: CancellationToken,
    ) -> IdeResult<Option<Vec<SpringAopMarker>>> {
        let snap = self.snapshot(doc)?;
        // Only an instance the document is open on: waiting for servers to start would hold
        // every Java file of a jdtls project for a background feature.
        let source = self.docs.lock().get(&doc).and_then(|d| {
            d.servers.iter().find_map(|a| {
                let run = a.server.running()?;
                let provides = {
                    let caps = run.caps.read();
                    // AOP markers are implementation navigation: `features` without it leave it out.
                    caps.restriction.implementation() && caps.raw["experimental"][METHOD] == true
                };
                (provides && a.opened_gen == Some(run.generation)).then(|| Target::new(a.server.clone(), run))
            })
        });
        let Some(target) = source else { return Ok(None) };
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
                    let targets: Vec<_> = m.targets.into_iter().filter_map(|t| convert_target(&conv, t)).collect();
                    let keep = match m.direction {
                        SpringAopDirection::ToAdvice => !targets.is_empty(),
                        // Its targets are fetched lazily; the count alone keeps the marker.
                        SpringAopDirection::ToAdvised => m.target_count > 0,
                    };
                    keep.then(|| SpringAopMarker {
                        range: Range::new(pos(m.range.start), pos(m.range.end)),
                        name: m.name,
                        direction: m.direction,
                        target_count: m.target_count,
                        targets,
                    })
                })
                .collect(),
        ))
    }

    /// The methods an advice at `pos` (its name) advises; `None` when no server attached to the
    /// document provides them (jdtls, an older java-analyzer, a server not running yet), without
    /// asking any server. `Some` may be empty when the position is not an advice name.
    pub async fn spring_aop_advised(
        &self,
        doc: DocId,
        pos: Pos,
        cancel: CancellationToken,
    ) -> IdeResult<Option<Vec<SpringAopTarget>>> {
        let snap = self.snapshot(doc)?;
        // Only an instance the document is open on, as for the markers.
        let source = self.docs.lock().get(&doc).and_then(|d| {
            d.servers.iter().find_map(|a| {
                let run = a.server.running()?;
                let provides = {
                    let caps = run.caps.read();
                    // Resolving targets is implementation navigation: `features` without it leave it out.
                    caps.restriction.implementation() && caps.raw["experimental"][ADVISED] == true
                };
                (provides && a.opened_gen == Some(run.generation)).then(|| Target::new(a.server.clone(), run))
            })
        });
        let Some(target) = source else { return Ok(None) };
        let answer: Option<AdvisedAnswer> =
            self.call(&target, ADVISED, snap.pos_params(&target, pos), Some(&cancel), TIMEOUT).await?;
        // Targets are read against the text the request was made for.
        if self.snapshot(doc)?.version != snap.version {
            return Err(IdeError::cancelled());
        }
        let conv = self.conv(target.enc());
        Ok(Some(
            answer.map_or_else(Vec::new, |a| a.targets).into_iter().filter_map(|t| convert_target(&conv, t)).collect(),
        ))
    }
}
