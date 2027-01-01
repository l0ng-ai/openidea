//! `window-focused` (API 1.26): each window that takes the focus is announced once, in that window.
use crate::common;

use ide_host::plugins::{Consent, HostWorkspace, PluginEvent, PluginHost};
use ide_host::{Host, HostConfig};
use ide_plugin::{EventKind, Limits, WorkbenchEvent};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

#[tokio::test(flavor = "multi_thread")]
async fn each_focused_window_is_announced_once_in_that_window() {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap();
    let host =
        Arc::new(Host::new(HostConfig { local_data_dir: tmp.path().join("local"), ..common::host_config(tmp.path()) }));
    for (window, project) in [("main", "a"), ("second", "b")] {
        std::fs::create_dir(root.join(project)).unwrap();
        host.open_project(window, &root.join(project)).unwrap();
    }
    std::fs::create_dir(root.join("c")).unwrap();

    let items = Arc::new(Mutex::new(Vec::new()));
    let sink = items.clone();
    let plugins = Arc::new(
        PluginHost::new(
            tmp.path().join("plugins"),
            Arc::new(move |client: Option<&str>, event| {
                if let PluginEvent::WindowStatusItemChanged { item: Some(item), .. } = event {
                    sink.lock().unwrap().push((client.unwrap_or_default().to_owned(), item.text));
                }
            }),
            Limits { timeout: Duration::from_secs(5), ..Default::default() },
        )
        .unwrap(),
    );
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    host.set_plugin_host(&plugins);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/window-focus");
    plugins.install_from_dir(&fixture, &Consent::all()).unwrap();
    // The declared activation alone makes the windows report their focus.
    assert!(plugins.event_kinds().contains(&EventKind::WindowFocused));

    let focus = |window: &'static str| {
        let (plugins, items) = (plugins.clone(), items.clone());
        async move {
            tokio::task::spawn_blocking(move || {
                plugins.post_window_events(window, vec![WorkbenchEvent::WindowFocused], None);
                assert!(plugins.wait_events(Duration::from_secs(5)));
                std::mem::take(&mut *items.lock().unwrap())
            })
            .await
            .unwrap()
        }
    };
    let shown = |window: &str, text: &str| vec![(window.to_owned(), text.to_owned())];

    // The first focus starts the plugin, which never ran a command.
    assert_eq!(focus("main").await, shown("main", "1 a"));
    // Back from another application, or a second report of the same focus.
    assert_eq!(focus("main").await, []);
    assert_eq!(focus("second").await, shown("second", "2 b"));
    assert_eq!(focus("main").await, shown("main", "3 a"));

    // Another project in the focused window, and a new window under a closed one's label.
    host.open_project("main", &root.join("c")).unwrap();
    assert_eq!(focus("main").await, shown("main", "4 c"));
    plugins.forget_client("main");
    plugins.reopen_client("main");
    assert_eq!(focus("main").await, shown("main", "5 c"));

    // A restarted instance knows nothing about the windows.
    plugins.set_enabled("test.window-focus", false).unwrap();
    plugins.set_enabled("test.window-focus", true).unwrap();
    assert_eq!(focus("main").await, shown("main", "1 c"));
}
