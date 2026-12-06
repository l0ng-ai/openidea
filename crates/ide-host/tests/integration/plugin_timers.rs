//! `events.schedule` (API 1.21): one-shot timers a plugin sets for itself, fired in the
//! window that set them, replaced by id, cancelled, and dropped with the window.
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Invocation, Limits};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const ID: &str = "timers";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/timers")
}

struct Setup {
    _tmp: tempfile::TempDir,
    host: PluginHost,
}

fn setup() -> Setup {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap();
    let host = PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    host.load_all();
    host.startup_finished();
    host.install_from_dir(&fixture(), &Consent::all()).unwrap();
    Setup { _tmp: tmp, host }
}

impl Setup {
    fn run(&self, command: &str, arg: &str) -> Result<Option<String>, String> {
        let inv = Invocation { client: Some("main".into()), ..Default::default() };
        self.host.run_command(ID, command, Some(arg), inv).map_err(|e| e.message)
    }

    /// Delivers what is due `after` from now, then what the plugin received.
    fn fired_after(&self, after: Duration) -> Vec<String> {
        self.host.flush_events_at(Instant::now() + after);
        assert!(self.host.wait_events(Duration::from_secs(10)));
        let stored = self.run("fired", "").unwrap();
        stored.map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default()
    }
}

#[test]
fn a_timer_fires_once_when_due_and_the_same_id_replaces_it() {
    let s = setup();
    s.run("schedule", "retry 300").unwrap();
    s.run("schedule", "later 300").unwrap();
    s.run("schedule", "later 60000").unwrap();
    assert!(s.fired_after(Duration::ZERO).is_empty(), "nothing is due yet");
    assert_eq!(s.fired_after(Duration::from_secs(2)), ["retry"]);
    assert_eq!(s.fired_after(Duration::from_secs(2)), ["retry"], "a timer fires once");
    assert_eq!(s.fired_after(Duration::from_secs(61)), ["retry", "later"]);
}

#[test]
fn cancelled_timers_and_those_of_a_closed_window_never_fire() {
    let s = setup();
    s.run("schedule", "cancelled 300").unwrap();
    s.run("cancel", "cancelled").unwrap();
    s.run("cancel", "unknown").unwrap();
    s.run("schedule", "closed 300").unwrap();
    s.host.forget_client("main");
    s.host.reopen_client("main");
    assert!(s.fired_after(Duration::from_secs(2)).is_empty());
}

#[test]
fn schedule_checks_its_bounds() {
    let s = setup();
    for arg in ["x 249", "x 86400001", " 1000"] {
        assert!(s.run("schedule", arg).unwrap_err().contains("timer"), "{arg}");
    }
    for i in 0..16 {
        s.run("schedule", &format!("t{i} 1000")).unwrap();
    }
    assert!(s.run("schedule", "t16 1000").unwrap_err().contains("at most 16"));
    s.run("schedule", "t0 2000").unwrap();
}
