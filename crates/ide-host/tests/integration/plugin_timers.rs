//! `events.schedule` (API 1.21): one-shot timers a plugin sets for itself, fired in the
//! window that set them, replaced by id, cancelled, and dropped with the window.
use ide_core::ipc_path::to_ipc;
use ide_host::plugins::{Consent, PluginHost, PluginWorkspace};
use ide_plugin::{HostError, Invocation, Limits};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Default)]
struct Windows(Mutex<BTreeMap<String, PathBuf>>);

impl PluginWorkspace for Windows {
    fn projects(&self) -> Vec<PathBuf> {
        let mut roots: Vec<PathBuf> = self.0.lock().values().cloned().collect();
        roots.sort();
        roots.dedup();
        roots
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::NotFound("not open".into()))
    }
    fn trusted(&self, _: &Path) -> bool {
        true
    }
    fn project_of(&self, window: &str) -> Option<PathBuf> {
        self.0.lock().get(window).cloned()
    }
    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
}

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
    let base = ide_core::canonicalize(tmp.path()).unwrap();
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

#[test]
fn timer_scheduled_in_activate_fires_with_no_window_or_project() {
    let s = setup();
    let project = s._tmp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let windows = Arc::new(Windows::default());
    windows.0.lock().insert("main".into(), project.clone());
    s.host.set_workspace(Some(windows));

    // Persist an instruction for the next `activate` call, then reload so `activate` runs
    // windowlessly even though `"main"` has `project` open.
    s.run("arm-on-activate", "boot 300").unwrap();
    s.host.reload(ID).unwrap();
    // First command wakes the plugin (`activate` runs with no client and schedules `"boot"`),
    // then schedules a window-scoped timer `"win"` for comparison.
    let inv = Invocation { client: Some("main".into()), workspace_root: Some(project.clone()), ..Default::default() };
    s.host.run_command(ID, "schedule", Some("win 300"), inv.clone()).unwrap();

    s.host.flush_events_at(Instant::now() + Duration::from_secs(2));
    assert!(s.host.wait_events(Duration::from_secs(10)));

    let stored = s.run("fired-contexts", "").unwrap().unwrap();
    let contexts: Vec<(String, Option<String>)> = serde_json::from_str(&stored).unwrap();
    assert_eq!(contexts, vec![("boot".to_owned(), None), ("win".to_owned(), Some(to_ipc(&project)))]);
}
