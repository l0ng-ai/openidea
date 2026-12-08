//! `git blame --porcelain` parsing, and the revision blames kept while a file is edited.

use crate::BlameLine;
use ide_core::{CancellationToken, IdeResult, IpcPath};
use std::collections::{HashMap, VecDeque};
use std::path::{Component, Path};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

/// Lines of revision blame kept per repository, about 200 bytes each; a larger blame isn't kept.
const KEPT_LINES: usize = 200_000;
/// Revision blames kept per repository, however short.
const KEPT_FILES: usize = 32;

/// A revision's blame and the commit it was blamed at.
pub(crate) struct Blamed {
    pub(crate) commit: String,
    pub(crate) lines: Vec<BlameLine>,
    /// Whether the blamed file has a lone `\r`, checked once.
    pub(crate) lone_cr: std::sync::OnceLock<bool>,
}

pub(crate) type InputStamps = Vec<Option<(std::time::SystemTime, u64)>>;

/// A request's blame: `key` is the whole `git blame` command line with the commit the revision
/// resolved to, `slot` the same with the revision as requested (`HEAD`).
pub(crate) struct BlameKey {
    pub(crate) inputs: InputStamps,
    pub(crate) slot: Vec<String>,
    pub(crate) key: Vec<String>,
}

/// Revision blames, run once and kept: editing a file maps its text onto the kept blame instead
/// of blaming the text again. Identical requests share one running blame; a request whose
/// revision now resolves to another commit (HEAD moved) cancels the older one.
#[derive(Default)]
pub(crate) struct BlameCache {
    state: Mutex<State>,
    done: Condvar,
}

#[derive(Default)]
struct State {
    inputs: InputStamps,
    epoch: u64,
    /// Newest first.
    kept: VecDeque<(Vec<String>, Arc<Blamed>)>,
    running: Vec<Arc<Flight>>,
}

struct Flight {
    slot: Vec<String>,
    key: Vec<String>,
    /// Started before the inputs last changed when older than [`State::epoch`]: not shared.
    epoch: u64,
    cancel: CancellationToken,
    result: OnceLock<IdeResult<Arc<Blamed>>>,
}

impl BlameCache {
    /// The kept blame of `key()`, or the one running for it, or `run`'s. `key` is asked again
    /// when the blame it waited for was cancelled.
    pub(crate) fn get(
        &self,
        key: impl Fn() -> IdeResult<BlameKey>,
        run: impl Fn(&[String], &CancellationToken) -> IdeResult<Blamed>,
    ) -> IdeResult<Arc<Blamed>> {
        loop {
            let BlameKey { slot, key, inputs } = key()?;
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.inputs != inputs {
                state.epoch = state.epoch.wrapping_add(1);
                state.kept.clear();
                state.inputs = inputs;
            }
            if let Some(at) = state.kept.iter().position(|(k, _)| *k == key) {
                let entry = state.kept.remove(at).expect("position is in range");
                let blamed = entry.1.clone();
                state.kept.push_front(entry);
                return Ok(blamed);
            }
            let epoch = state.epoch;
            if let Some(flight) =
                state.running.iter().find(|f| f.key == key && f.epoch == epoch && !f.cancel.is_cancelled()).cloned()
            {
                while flight.result.get().is_none() && !flight.cancel.is_cancelled() {
                    state = self.done.wait(state).unwrap_or_else(|p| p.into_inner());
                }
                match flight.result.get() {
                    Some(result) if !flight.cancel.is_cancelled() => return result.clone(),
                    _ => continue,
                }
            }
            // Blames of this file and revision at another commit are of no use: their callers ask
            // again and join this one. One started before the inputs changed finishes for its own.
            let mut cancelled = false;
            for older in state.running.iter().filter(|f| f.slot == slot && f.key != key) {
                older.cancel.cancel();
                cancelled = true;
            }
            if cancelled {
                self.done.notify_all();
            }
            let flight =
                Arc::new(Flight { slot, key, epoch, cancel: CancellationToken::new(), result: OnceLock::new() });
            state.running.push(flight.clone());
            drop(state);
            let running = Running { cache: self, flight: flight.clone() };
            let result = run(&flight.key, &flight.cancel).map(Arc::new);
            let _ = flight.result.set(result.clone());
            if flight.cancel.is_cancelled() {
                drop(running);
                continue;
            }
            // Kept before it leaves the running ones, so a request in between finds one of them.
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Ok(blamed) = &result
                && state.epoch == epoch
                && blamed.lines.len() <= KEPT_LINES
            {
                state.kept.push_front((flight.key.clone(), blamed.clone()));
                let mut total = 0;
                let keep = state.kept.iter().take_while(|(_, b)| {
                    total += b.lines.len();
                    total <= KEPT_LINES
                });
                let keep = keep.count().min(KEPT_FILES);
                state.kept.truncate(keep);
            }
            drop(state);
            drop(running);
            return result;
        }
    }

    /// Drops the kept blames. Running ones finish for their callers, aren't kept, and aren't
    /// shared with later requests.
    pub(crate) fn forget(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.epoch = state.epoch.wrapping_add(1);
        state.kept.clear();
    }

    /// Whether nothing is kept or running.
    pub(crate) fn is_empty(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.kept.is_empty() && state.running.is_empty()
    }
}

/// Takes a blame out of the running ones when its run ends, also by a panic: its waiters then
/// see it cancelled and ask again.
struct Running<'a> {
    cache: &'a BlameCache,
    flight: Arc<Flight>,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        let mut state = self.cache.state.lock().unwrap_or_else(|p| p.into_inner());
        state.running.retain(|f| !Arc::ptr_eq(f, &self.flight));
        if self.flight.result.get().is_none() {
            self.flight.cancel.cancel();
        }
        self.cache.done.notify_all();
    }
}

#[derive(Default, Clone)]
struct CommitMeta {
    author: String,
    time_ms: f64,
    summary: String,
    origin_path: Option<IpcPath>,
}

/// Parses `git blame --porcelain` output into one entry per final line.
pub(crate) fn parse_porcelain(out: &str, root: &Path, relative_path: &str) -> Vec<BlameLine> {
    let mut metas: HashMap<String, CommitMeta> = HashMap::new();
    let mut lines: Vec<(u32, String, Option<IpcPath>, Option<u32>)> = Vec::new();
    let mut current: Option<(u32, String, Option<u32>)> = None;
    for line in out.split('\n') {
        if line.starts_with('\t') {
            if let Some((number, id, origin_line)) = current.take() {
                let origin = metas.get(&id).and_then(|m| m.origin_path.clone());
                lines.push((number, id, origin, origin_line));
            }
            continue;
        }
        if let Some((_, id, _)) = current.as_ref() {
            let meta = metas.entry(id.clone()).or_default();
            if let Some(v) = line.strip_prefix("author ") {
                meta.author = v.to_string();
            } else if let Some(v) = line.strip_prefix("author-time ") {
                meta.time_ms = v.trim().parse::<f64>().unwrap_or(0.0) * 1000.0;
            } else if let Some(v) = line.strip_prefix("summary ") {
                meta.summary = v.to_string();
            } else if let Some(v) = line.strip_prefix("filename ") {
                // Porcelain repeats the filename at group boundaries when one commit
                // contributed lines from multiple files, even when it omits other metadata.
                let name = crate::patch::git_path(v);
                let path = Path::new(&name);
                meta.origin_path = (name != relative_path
                    && !name.is_empty()
                    && path.components().all(|c| matches!(c, Component::Normal(_))))
                .then(|| root.join(path).into());
            }
            continue;
        }
        // Header: <sha> <orig-line> <final-line> [<group-count>]
        let mut parts = line.split(' ');
        let (Some(sha), Some(orig_line), Some(final_line)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if sha.len() < 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(final_line) = final_line.parse::<u32>() else { continue };
        metas.entry(sha.to_string()).or_default();
        // 1-based in the porcelain header.
        let origin_line = orig_line.parse::<u32>().ok().and_then(|n| n.checked_sub(1));
        current = Some((final_line, sha.to_string(), origin_line));
    }
    lines.sort_by_key(|(n, ..)| *n);
    lines
        .into_iter()
        .map(|(_, sha, origin_path, origin_line)| {
            let meta = metas.get(&sha).cloned().unwrap_or_default();
            BlameLine {
                commit: sha,
                author: meta.author,
                time_ms: meta.time_ms,
                summary: meta.summary,
                origin_path,
                origin_line,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_groups_and_repeats() {
        let sha_a = "a".repeat(40);
        let sha_z = "0".repeat(40);
        let out = format!(
            "{sha_a} 11 17 2\nauthor Ann\nauthor-mail <a@x>\nauthor-time 100\nauthor-tz +0000\nsummary first\nfilename f\n\tl1\n\
             {sha_a} 12 18\n\tl2\n\
             {sha_z} 19 19 1\nauthor Not Committed Yet\nauthor-time 200\nsummary Version of f from f\nfilename f\n\tl3\n"
        );
        let lines = parse_porcelain(&out, Path::new("root"), "f");
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[1].author, "Ann");
        assert_eq!(lines[1].time_ms, 100_000.0);
        assert_eq!(lines[2].author, "Not Committed Yet");
        // Where each line is in the attributed commit's file, 0-based: Show Diff opens there.
        assert_eq!(lines.iter().map(|l| l.origin_line).collect::<Vec<_>>(), [Some(10), Some(11), Some(18)]);
    }
}
