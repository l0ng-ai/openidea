//! Turn stats derived from the usage samples an agent publishes while it works.
//!
//! ACP's `usage_update` carries `{ used, size }` (context window use) and, with jcode,
//! the token counters of the running request in `_meta."com.jcode/tokenUsage"`. The
//! counters arrive several times per turn, so deltas between consecutive samples
//! measure output speed; `_meta` (and each of its fields) is optional everywhere: an
//! older agent still reports context usage, just nothing else.

use crate::model::{AgentSample, AgentTurnStats};
use serde_json::Value;

/// How many samples are kept per session: enough for the last-interval numbers, without
/// growing with turn length.
const KEPT_SAMPLES: usize = 32;

/// The samples of one session's running turn. `now_ms` is the arrival time of a sample:
/// the wire carries no timestamps, so elapsed time is measured between arrivals.
#[derive(Default)]
pub(crate) struct TurnStats {
    samples: Vec<(f64, AgentSample)>,
}

impl TurnStats {
    /// Folds one `usage_update`: its standard fields plus the `com.jcode/tokenUsage`
    /// detail from `_meta` when the agent sent one. Returns the derived stats when the
    /// update reported anything usable.
    pub fn sample(&mut self, update: &Value, now_ms: f64) -> Option<AgentTurnStats> {
        let sample = sample_of(update)?;
        self.samples.push((now_ms, sample));
        self.samples.drain(..self.samples.len().saturating_sub(KEPT_SAMPLES));
        self.stats()
    }

    /// A new turn started: the previous turn's samples no longer measure it.
    pub fn reset(&mut self) {
        self.samples.clear();
    }

    /// The stats of the samples seen so far; `None` before the first usable sample.
    pub fn stats(&self) -> Option<AgentTurnStats> {
        let (time, last) = self.samples.last().copied()?;
        let stats = AgentTurnStats {
            context_used: last.used,
            context_size: last.size,
            cache_hit: cache_hit(&last),
            tokens_per_s: self.interval_tps(),
            average_tps: self.average_tps(),
            sample: last,
        };
        time.is_finite().then_some(stats)
    }

    /// Tokens per second between the two latest samples that carry an output count.
    fn interval_tps(&self) -> Option<f64> {
        let [prev, current] = self.samples[self.samples.len().checked_sub(2)?..] else {
            return None;
        };
        tps(prev.1, current.1, current.0 - prev.0)
    }

    /// Output tokens per second over the whole turn: first to latest sample with one.
    fn average_tps(&self) -> Option<f64> {
        let first = self.samples.iter().find(|(_, s)| s.output.is_some())?;
        let (time, last) = self.samples.last().copied()?;
        tps(first.1, last, time - first.0)
    }
}

/// `delta_output / elapsed_seconds`; `None` when either sample lacks an output count,
/// no time passed or output went backwards (a sample that resets the counter).
fn tps(prev: AgentSample, current: AgentSample, elapsed_ms: f64) -> Option<f64> {
    let (Some(prev_output), Some(output)) = (prev.output, current.output) else {
        return None;
    };
    let delta = output.checked_sub(prev_output)?;
    (delta > 0 && elapsed_ms > 0.0).then_some(delta as f64 / (elapsed_ms / 1000.0))
}

/// `cache_read / (input + cache_read + cache_creation)` of the latest sample that has
/// any cache counter; `None` when none did (an agent that caches nothing) or the sum is 0.
fn cache_hit(sample: &AgentSample) -> Option<f64> {
    // No cache counter at all: the agent caches nothing, so there is no ratio to report.
    let read = sample.cache_read?;
    let creation = sample.cache_creation.unwrap_or(0);
    let input = sample.input.unwrap_or(0);
    let total = read + creation + input;
    (total > 0).then_some(read as f64 / total as f64)
}

/// One `usage_update`: the standard `used`/`size`, with the counters of
/// `_meta."com.jcode/tokenUsage"` when the agent sent them.
fn sample_of(update: &Value) -> Option<AgentSample> {
    let u64_of = |v: &Value, key: &str| v.get(key).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
    let used = u64_of(update, "used")?;
    let size = u64_of(update, "size")?;
    if size == 0 {
        return None;
    }
    let detail = update.get("_meta").and_then(|m| m.get("com.jcode/tokenUsage")).filter(|d| d.is_object());
    Some(AgentSample {
        used,
        size,
        input: detail.and_then(|d| u64_of(d, "input")),
        output: detail.and_then(|d| u64_of(d, "output")),
        cache_read: detail.and_then(|d| u64_of(d, "cache_read_input")),
        cache_creation: detail.and_then(|d| u64_of(d, "cache_creation_input")),
    })
}
