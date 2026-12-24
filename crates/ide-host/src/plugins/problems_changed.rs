//! `problems-changed-paths` payloads: bounded, deduplicated paths, with a
//! `full` fallback when the host cannot safely name the changed files.
use super::WorkbenchEvent;
use ide_plugin::ProblemsChangedPathsEvent;
use std::collections::HashSet;
use std::path::Path;

/// Most paths one event may carry. Larger bursts become a `full` refresh.
pub(super) const MAX_PATHS: usize = 256;

pub(super) fn full_payload() -> ProblemsChangedPathsEvent {
    ProblemsChangedPathsEvent { paths: Vec::new(), full: true }
}

pub(super) fn full_event() -> WorkbenchEvent {
    WorkbenchEvent::ProblemsChangedPaths(full_payload())
}

/// Bounds a payload: deduplicates paths, drops empty ones, and turns an empty,
/// explicitly full or oversized result into a `full` refresh.
pub(super) fn normalize(payload: ProblemsChangedPathsEvent) -> ProblemsChangedPathsEvent {
    if payload.full {
        return full_payload();
    }
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    for path in payload.paths {
        if path.is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        if paths.len() >= MAX_PATHS {
            return full_payload();
        }
        paths.push(path);
    }
    if paths.is_empty() { full_payload() } else { ProblemsChangedPathsEvent { paths, full: false } }
}

/// Merges `next` into `current`; `full` wins, and a union above the bound
/// becomes `full`.
fn merge_into(current: &mut ProblemsChangedPathsEvent, next: ProblemsChangedPathsEvent) {
    if current.full {
        return;
    }
    let next = normalize(next);
    if next.full {
        *current = full_payload();
        return;
    }
    let mut seen: HashSet<String> = current.paths.iter().cloned().collect();
    for path in next.paths {
        if seen.insert(path.clone()) {
            if current.paths.len() >= MAX_PATHS {
                *current = full_payload();
                return;
            }
            current.paths.push(path);
        }
    }
}

/// Validates paths against the invoking window's workspace root. Paths that
/// escape the root (or cannot be resolved) downgrade the event to `full`
/// instead of failing it, so the plugin still refreshes reliably.
pub(super) fn sanitize(payload: &ProblemsChangedPathsEvent, root: Option<&Path>) -> ProblemsChangedPathsEvent {
    let payload = normalize(payload.clone());
    if payload.full {
        return payload;
    }
    let Some(root) = root else {
        return full_payload();
    };
    if payload.paths.iter().any(|path| ide_plugin::resolve_new_in_root(root, path).is_err()) {
        return full_payload();
    }
    payload
}

/// Folds queued `problems-changed-paths` events into one bounded payload and
/// keeps at most one legacy `problems-changed` notification.
pub(super) fn coalesce(events: &mut Vec<WorkbenchEvent>) {
    let mut merged: Option<ProblemsChangedPathsEvent> = None;
    let mut merged_at = None;
    let mut legacy = false;
    let mut out = Vec::with_capacity(events.len());
    for event in events.drain(..) {
        match event {
            WorkbenchEvent::ProblemsChangedPaths(payload) => {
                if let Some(current) = &mut merged {
                    merge_into(current, payload);
                } else {
                    merged = Some(normalize(payload));
                    merged_at = Some(out.len());
                }
            }
            WorkbenchEvent::ProblemsChanged => {
                if !legacy {
                    legacy = true;
                    out.push(WorkbenchEvent::ProblemsChanged);
                }
            }
            other => out.push(other),
        }
    }
    if let (Some(payload), Some(index)) = (merged, merged_at) {
        out.insert(index, WorkbenchEvent::ProblemsChangedPaths(payload));
    }
    *events = out;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paths(paths: &[&str]) -> ProblemsChangedPathsEvent {
        ProblemsChangedPathsEvent { paths: paths.iter().map(|p| (*p).into()).collect(), full: false }
    }

    #[test]
    fn normalize_dedupes_bounds_and_promotes_empty_to_full() {
        let normalized = normalize(paths(&["a", "", "b", "a"]));
        assert_eq!(normalized, paths(&["a", "b"]));
        assert_eq!(normalize(paths(&[])), full_payload());
        assert_eq!(normalize(ProblemsChangedPathsEvent { paths: vec!["a".into()], full: true }), full_payload());
        let many: Vec<String> = (0..=MAX_PATHS).map(|i| format!("f{i}.rs")).collect();
        assert_eq!(normalize(ProblemsChangedPathsEvent { paths: many, full: false }), full_payload());
    }

    #[test]
    fn coalesce_merges_paths_and_keeps_one_legacy_event() {
        let mut events = vec![
            WorkbenchEvent::ProblemsChanged,
            WorkbenchEvent::ProblemsChangedPaths(paths(&["a", "b"])),
            WorkbenchEvent::ProblemsChanged,
            WorkbenchEvent::ProblemsChangedPaths(paths(&["b", "c"])),
        ];
        coalesce(&mut events);
        assert_eq!(
            events,
            vec![WorkbenchEvent::ProblemsChanged, WorkbenchEvent::ProblemsChangedPaths(paths(&["a", "b", "c"])),]
        );
        let mut full = vec![
            WorkbenchEvent::ProblemsChangedPaths(paths(&["a"])),
            WorkbenchEvent::ProblemsChangedPaths(full_payload()),
        ];
        coalesce(&mut full);
        assert_eq!(full, vec![WorkbenchEvent::ProblemsChangedPaths(full_payload())]);
    }
}
