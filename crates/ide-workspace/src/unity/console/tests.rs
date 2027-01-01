use super::*;
use ide_core::event::UnityConsoleLevel;
use serde_json::json;

fn temp_root() -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(temp.path().join("Assets/Scripts")).unwrap();
    std::fs::create_dir_all(temp.path().join("Packages/com.game.runtime")).unwrap();
    temp
}

#[test]
fn parses_entries_levels_stack_frames_and_compiler_messages() {
    let temp = temp_root();
    let root = temp.path();
    let response = json!({
        "entries": [
            {
                "seq": 4,
                "timestampUtc": "2026-01-02T03:04:05Z",
                "level": "warn",
                "logType": "Warning",
                "message": "Player health is low",
                "stackTrace": "UnityEngine.Debug:LogWarning (object)\nPlayer.Update () (at Packages/com.game.runtime/Runtime/Player.cs:14:7)",
                "seeded": false,
            },
            {
                "seq": 5,
                "level": "error",
                "logType": "Error",
                "message": "Assets/Scripts/Player.cs(12,5): error CS1002: ; expected",
                "stackTrace": "",
            },
            {
                "seq": 6,
                "logType": "Exception",
                "message": "Assets\\Scripts\\Win.cs:9 failed",
            },
            {
                "seq": 7,
                "level": "log",
                "message": "Ready: Assets/Art/Player.png is missing",
                "stackTrace": "",
            },
            // Repeated entry in the same response is listed once.
            {
                "seq": 4,
                "level": "warn",
                "message": "Player health is low",
            },
        ],
        "cursor": 7,
        "session": "session-a",
        "reset": false,
        "dropped": false,
        "counts": {"error": 1, "warn": 1, "log": 1},
    });
    let poll = parse_console_poll(root, &response);
    assert_eq!(poll.cursor, Some(7));
    assert_eq!(poll.session.as_deref(), Some("session-a"));
    assert_eq!(poll.counts, Some(ConsoleCounts { errors: 1, warnings: 1, logs: 1 }));
    assert_eq!(poll.entries.len(), 4);

    let warning = &poll.entries[0];
    assert_eq!(warning.seq, 4);
    assert_eq!(warning.level, UnityConsoleLevel::Warning);
    assert_eq!(warning.timestamp.as_deref(), Some("2026-01-02T03:04:05Z"));
    assert!(warning.stack_trace.as_deref().unwrap().contains("UnityEngine.Debug"));
    let location = warning.location.as_ref().unwrap();
    assert_eq!(location.file, root.join("Packages/com.game.runtime/Runtime/Player.cs").to_string_lossy());
    assert_eq!((location.line, location.column), (14, 7));

    let compiler = &poll.entries[1];
    assert_eq!(compiler.level, UnityConsoleLevel::Error);
    let location = compiler.location.as_ref().unwrap();
    assert_eq!(location.file, root.join("Assets/Scripts/Player.cs").to_string_lossy());
    assert_eq!((location.line, location.column), (12, 5));

    let exception = &poll.entries[2];
    assert_eq!(exception.level, UnityConsoleLevel::Error);
    let location = exception.location.as_ref().unwrap();
    assert_eq!(location.file, root.join("Assets/Scripts/Win.cs").to_string_lossy());
    assert_eq!((location.line, location.column), (9, 1));

    let log = &poll.entries[3];
    assert_eq!(log.level, UnityConsoleLevel::Log);
    let location = log.location.as_ref().unwrap();
    assert_eq!(location.file, root.join("Assets/Art/Player.png").to_string_lossy());
    assert_eq!((location.line, location.column), (1, 1));

    // String-encoded results from older pipeline replies decode the same way.
    let encoded = Value::String(response.to_string());
    assert_eq!(parse_console_poll(root, &encoded).entries.len(), 4);
}

#[test]
fn parses_system_frames_before_workspace_frames_and_parenthesized_locations() {
    let temp = temp_root();
    let root = temp.path();
    let stack = "UnityEngine.Debug:LogError (object)\nSystem.Action:Invoke ()\n\
        PlayerController:Update () (at Assets/Scripts/PlayerController.cs:25)\n\
        Other:Call () (at Packages/com.game.runtime/Other.cs:3)";
    let location = parse_stack_location(root, stack).unwrap();
    assert_eq!(location.file, root.join("Assets/Scripts/PlayerController.cs").to_string_lossy());
    assert_eq!((location.line, location.column), (25, 1));

    assert_eq!(
        parse_stack_location(root, "Assets/Scripts/Player.cs(8, 3): warning CS0168: unused"),
        Some(UnityConsoleLocation {
            file: root.join("Assets/Scripts/Player.cs").to_string_lossy().into_owned(),
            line: 8,
            column: 3,
        })
    );
    assert!(parse_stack_location(root, "UnityEngine.Debug:Log (object)").is_none());
}

#[test]
fn builds_warning_and_error_diagnostics_and_deduplicates_them() {
    let temp = temp_root();
    let root = temp.path();
    let entries = vec![
        UnityConsoleEntry {
            seq: 1,
            level: UnityConsoleLevel::Warning,
            message: "Player health is low\nMore details".to_owned(),
            stack_trace: Some("Player.Update () (at Assets/Scripts/Player.cs:12:5)".to_owned()),
            timestamp: None,
            location: parse_stack_location(root, "Player.Update () (at Assets/Scripts/Player.cs:12:5)"),
        },
        UnityConsoleEntry {
            seq: 2,
            level: UnityConsoleLevel::Error,
            message: "Assets/Scripts/Player.cs(12,5): import failed".to_owned(),
            stack_trace: None,
            timestamp: None,
            location: parse_stack_location(root, "Assets/Scripts/Player.cs(12,5): import failed"),
        },
        // Repeated warning and error entries produce one diagnostic each.
        UnityConsoleEntry {
            seq: 3,
            level: UnityConsoleLevel::Warning,
            message: "Player health is low\nMore details".to_owned(),
            stack_trace: Some("Player.Update () (at Assets/Scripts/Player.cs:12:5)".to_owned()),
            timestamp: None,
            location: parse_stack_location(root, "Player.Update () (at Assets/Scripts/Player.cs:12:5)"),
        },
        UnityConsoleEntry {
            seq: 4,
            level: UnityConsoleLevel::Error,
            message: "Packages/com.game.runtime/Runtime/Player.cs failed".to_owned(),
            stack_trace: Some("Other.Call () (at Packages/com.game.runtime/Runtime/Player.cs:4)".to_owned()),
            timestamp: None,
            location: parse_stack_location(root, "Other.Call () (at Packages/com.game.runtime/Runtime/Player.cs:4)"),
        },
        // Logs and warnings without a workspace frame do not become Problems.
        UnityConsoleEntry {
            seq: 5,
            level: UnityConsoleLevel::Log,
            message: "Ready".to_owned(),
            stack_trace: Some("UnityEngine.Debug:Log (object)".to_owned()),
            timestamp: None,
            location: None,
        },
        UnityConsoleEntry {
            seq: 6,
            level: UnityConsoleLevel::Warning,
            message: "No frame here".to_owned(),
            stack_trace: None,
            timestamp: None,
            location: None,
        },
    ];
    let files = console_diagnostics(root, &entries);
    assert_eq!(files.len(), 2);

    let player = root.join("Assets/Scripts/Player.cs");
    let items = &files[&player];
    assert_eq!(items.len(), 2, "one warning and one error, repeated entries deduplicated");
    assert_eq!(items[0].severity, Severity::Warning);
    assert_eq!(items[0].range, Range::new(Pos::new(11, 4), Pos::new(11, 5)));
    assert_eq!(items[0].message, "Player health is low");
    assert_eq!(items[0].source.as_deref(), Some(CONSOLE_DIAGNOSTICS_SOURCE));
    assert_eq!(items[0].server.as_deref(), Some(CONSOLE_DIAGNOSTICS_SOURCE));
    assert_eq!(items[1].severity, Severity::Error);
    assert_eq!(items[1].range, Range::new(Pos::new(11, 4), Pos::new(11, 5)));
    assert_eq!(items[1].message, "Assets/Scripts/Player.cs(12,5): import failed");

    let package = root.join("Packages/com.game.runtime/Runtime/Player.cs");
    let items = &files[&package];
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].severity, Severity::Error);
    assert_eq!(items[0].range, Range::new(Pos::new(3, 0), Pos::new(3, 1)));
}

#[test]
fn compiler_messages_are_left_to_the_compiler_diagnostics() {
    let temp = temp_root();
    let root = temp.path();
    let entry = |level, message: &str| UnityConsoleEntry {
        seq: 0,
        level,
        message: message.to_owned(),
        stack_trace: None,
        timestamp: None,
        location: parse_stack_location(root, message),
    };
    let files = console_diagnostics(
        root,
        &[
            entry(UnityConsoleLevel::Error, "Assets/Scripts/Player.cs(12,5): error CS1002: ; expected"),
            entry(UnityConsoleLevel::Warning, "Assets\\Scripts\\Player.cs(8, 3): warning CS0168: unused"),
            entry(UnityConsoleLevel::Warning, "\nPackages/com.game.runtime/A.cs(1,1): warning UNT0010: component"),
            // Printed by the game, not by the compiler.
            entry(UnityConsoleLevel::Error, "Assets/Scripts/Player.cs(9,1): error loading the save: missing"),
        ],
    );
    let items: Vec<_> = files.values().flatten().map(|item| item.message.as_str()).collect();
    assert_eq!(items, ["Assets/Scripts/Player.cs(9,1): error loading the save: missing"]);
}

fn poll(root: &Path, response: Value) -> ConsolePoll {
    parse_console_poll(root, &response)
}

#[test]
fn tracker_deduplicates_repeated_polls_and_clears_diagnostics_on_a_clean_poll() {
    let temp = temp_root();
    let root = temp.path();
    let error_entry = json!({
        "seq": 1,
        "level": "error",
        "message": "NullReferenceException: Boom",
        "stackTrace": "Player.Update () (at Assets/Scripts/Player.cs:7)",
    });
    let log_entry = json!({"seq": 2, "level": "log", "message": "Started"});
    let mut tracker = ConsoleTracker::default();
    assert_eq!(tracker.request(), (None, None));

    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [error_entry, log_entry],
                "cursor": 2,
                "session": "s1",
                "counts": {"error": 1, "warn": 0, "log": 1},
            }),
        ),
    );
    assert_eq!(update.entries.len(), 2);
    let player = root.join("Assets/Scripts/Player.cs");
    assert_eq!(update.diagnostics[&player].len(), 1);
    assert_eq!(update.diagnostics[&player][0].severity, Severity::Error);
    assert_eq!(tracker.request(), (Some(2), Some("s1".to_owned())));

    // A repeated response containing the same sequence numbers emits and lists nothing twice.
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [error_entry],
                "cursor": 2,
                "session": "s1",
                "counts": {"error": 1, "warn": 0, "log": 1},
            }),
        ),
    );
    assert!(update.entries.is_empty());
    assert_eq!(update.diagnostics[&player].len(), 1);

    // Clearing the Unity Console makes the next poll clean: stale problems disappear.
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [],
                "cursor": 2,
                "session": "s1",
                "counts": {"error": 0, "warn": 0, "log": 0},
            }),
        ),
    );
    assert!(update.entries.is_empty());
    assert!(update.diagnostics.is_empty());

    // New plain logs keep the console clean and still appear in the output view.
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [{"seq": 3, "level": "log", "message": "Clean again"}],
                "cursor": 3,
                "session": "s1",
                "counts": {"error": 0, "warn": 0, "log": 1},
            }),
        ),
    );
    assert_eq!(update.entries.len(), 1);
    assert_eq!(update.entries[0].message, "Clean again");
    assert!(update.diagnostics.is_empty());
}

#[test]
fn tracker_clears_when_the_editor_console_is_empty_though_the_capture_buffer_is_not() {
    let temp = temp_root();
    let root = temp.path();
    let player = root.join("Assets/Scripts/Player.cs");
    let warning = json!({
        "seq": 1,
        "level": "warn",
        "message": "Player health is low",
        "stackTrace": "Player.Update () (at Assets/Scripts/Player.cs:3)",
    });
    let mut tracker = ConsoleTracker::default();
    let mut apply = |entries: Value, shown: Value| {
        let response = json!({
            "entries": entries,
            "cursor": 1,
            "session": "s1",
            "counts": {"error": 0, "warn": 1, "log": 0},
            "groundTruth": shown,
        });
        tracker.apply(root, poll(root, response)).diagnostics
    };
    let shown = json!({"consoleErrors": 0, "consoleWarnings": 1, "consoleLogs": 0});
    assert_eq!(apply(json!([warning]), shown.clone())[&player].len(), 1);
    assert_eq!(apply(json!([]), shown)[&player].len(), 1, "still in the Console");
    // Counts that were not reported clear nothing.
    assert_eq!(apply(json!([]), json!({"consoleLogs": 0}))[&player].len(), 1);

    let cleared = json!({"consoleErrors": 0, "consoleWarnings": 0, "consoleLogs": 2});
    assert!(apply(json!([]), cleared.clone()).is_empty());
    assert!(apply(json!([warning]), cleared).is_empty(), "the buffer returns a cleared entry again");
}

#[test]
fn tracker_rebuilds_diagnostics_on_reset_and_session_changes() {
    let temp = temp_root();
    let root = temp.path();
    let player = root.join("Assets/Scripts/Player.cs");
    let mut tracker = ConsoleTracker::default();
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [{
                    "seq": 1,
                    "level": "warning",
                    "message": "Old warning",
                    "stackTrace": "Player.Update () (at Assets/Scripts/Player.cs:3)",
                }],
                "cursor": 1,
                "session": "s1",
                "counts": {"error": 0, "warn": 1, "log": 0},
            }),
        ),
    );
    assert_eq!(update.diagnostics[&player].len(), 1);

    // A reset response replaces the retained snapshot instead of keeping stale problems.
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [{
                    "seq": 5,
                    "level": "warning",
                    "message": "Assets/Scripts/Player.cs(9,2): warning NEW: different",
                }],
                "cursor": 5,
                "session": "s1",
                "reset": true,
                "dropped": true,
                "counts": {"error": 0, "warn": 1, "log": 0},
            }),
        ),
    );
    assert_eq!(update.entries.len(), 1);
    assert_eq!(update.diagnostics[&player].len(), 1);
    assert_eq!(update.diagnostics[&player][0].message, "Assets/Scripts/Player.cs(9,2): warning NEW: different");

    // A new session re-emits its tail even when sequence numbers restart at 1.
    let update = tracker.apply(
        root,
        poll(
            root,
            json!({
                "entries": [{
                    "seq": 1,
                    "level": "error",
                    "message": "New session error",
                    "stackTrace": "Player.Update () (at Assets/Scripts/Player.cs:4)",
                }],
                "cursor": 1,
                "session": "s2",
                "counts": {"error": 1, "warn": 0, "log": 0},
            }),
        ),
    );
    assert_eq!(update.entries.len(), 1);
    assert_eq!(update.diagnostics[&player].len(), 1);
    assert_eq!(update.diagnostics[&player][0].severity, Severity::Error);
    assert_eq!(update.diagnostics[&player][0].message, "New session error");
}

fn log_entry(seq: u64) -> UnityConsoleEntry {
    UnityConsoleEntry {
        seq,
        level: UnityConsoleLevel::Log,
        message: format!("line {seq}"),
        stack_trace: None,
        timestamp: None,
        location: None,
    }
}

fn warning_entry(seq: u64) -> UnityConsoleEntry {
    UnityConsoleEntry {
        seq,
        level: UnityConsoleLevel::Warning,
        message: "Player health is low".to_owned(),
        stack_trace: Some("Player.Update () (at Assets/Scripts/Player.cs:12)".to_owned()),
        timestamp: None,
        location: None,
    }
}

#[test]
fn tracker_bounds_dedup_keys_and_drops_them_on_a_clean_poll() {
    let temp = temp_root();
    let root = temp.path();
    let mut tracker = ConsoleTracker::default();
    // 31 polls of 200 distinct log entries: 6,200 entries over the session's lifetime.
    for batch in 0..31u64 {
        let entries: Vec<_> = (0..200).map(|i| log_entry(batch * 200 + i + 1)).collect();
        let update = tracker.apply(
            root,
            ConsolePoll {
                entries,
                cursor: Some((batch + 1) * 200),
                session: Some("s1".to_owned()),
                counts: Some(ConsoleCounts { errors: 0, warnings: 0, logs: 200 }),
                ..Default::default()
            },
        );
        assert_eq!(update.entries.len(), 200);
        assert!(tracker.seen.len() <= 200, "keys are bounded by the latest poll");
    }
    assert_eq!(tracker.seen.len(), 200);
    let update = tracker.apply(
        root,
        ConsolePoll {
            entries: Vec::new(),
            cursor: Some(6200),
            session: Some("s1".to_owned()),
            counts: Some(ConsoleCounts::default()),
            ..Default::default()
        },
    );
    assert!(update.entries.is_empty());
    assert!(tracker.seen.is_empty(), "a clean poll releases every de-duplication key");
    assert!(tracker.retained.is_empty());
    assert!(update.diagnostics.is_empty());
}

#[test]
fn repeated_warning_messages_map_to_one_diagnostic() {
    let temp = temp_root();
    let root = temp.path();
    let player = root.join("Assets/Scripts/Player.cs");

    // 200 reports of the same warning (unique sequence numbers) still make one diagnostic.
    let entries: Vec<_> = (1..=200).map(warning_entry).collect();
    let files = console_diagnostics(root, &entries);
    assert_eq!(files[&player].len(), 1);

    let mut tracker = ConsoleTracker::default();
    for poll_index in 0..200u64 {
        let entries = vec![warning_entry(poll_index + 1)];
        let update = tracker.apply(
            root,
            ConsolePoll {
                entries,
                cursor: Some(poll_index + 1),
                session: Some("s1".to_owned()),
                counts: Some(ConsoleCounts { errors: 0, warnings: 1, logs: 0 }),
                ..Default::default()
            },
        );
        assert_eq!(tracker.retained.len(), 1);
        assert_eq!(update.diagnostics[&player].len(), 1);
    }
    let update = tracker.apply(
        root,
        ConsolePoll {
            entries: Vec::new(),
            cursor: Some(200),
            session: Some("s1".to_owned()),
            counts: Some(ConsoleCounts::default()),
            ..Default::default()
        },
    );
    assert!(tracker.retained.is_empty());
    assert!(update.diagnostics.is_empty());
}
