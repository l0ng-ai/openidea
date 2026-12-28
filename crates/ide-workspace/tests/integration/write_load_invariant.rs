//! Invariant: any workspace metadata a write path accepts must load back cleanly,
//! otherwise the folder becomes impossible to open (issue #7728).
use ide_workspace::workspace::Workspace;
use std::path::{Path, PathBuf};

#[test]
fn every_accepted_write_loads_back() {
    let tmp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(tmp.path()).unwrap();
    // Layout: base/{proj, proj/sub, ws, other}
    let proj = base.join("proj");
    let sub = base.join("proj/sub");
    let ws_loc = base.join("ws");
    let other = base.join("other");
    for p in [&proj, &sub, &other] {
        std::fs::create_dir_all(p).unwrap();
    }

    // Creation attempts a user can produce from the New Workspace dialog.
    let creations: Vec<(&Path, Vec<PathBuf>)> = vec![
        (proj.as_path(), vec![proj.clone()]), // workspace == its only project
        (proj.as_path(), vec![]),             // container inside a project
        (proj.as_path(), vec![sub.clone()]),  // linking a subfolder of itself
        (proj.as_path(), vec![base.clone()]), // linking its parent
        (ws_loc.as_path(), vec![proj.clone(), ws_loc.clone()]), // linking itself plus a project
        (ws_loc.as_path(), vec![base.clone()]), // linking the parent
    ];
    for (loc, projects) in &creations {
        let _ = std::fs::remove_dir_all(loc.join(".openidea"));
        let result = Workspace::save(loc, "W", projects.clone(), true);
        if let Ok(saved) = result {
            let loaded = Workspace::load(loc).expect("accepted creation must load back");
            assert_eq!(loaded, Some(saved), "accepted creation at {} must load back", loc.display());
        }
        let _ = std::fs::remove_dir_all(loc.join(".openidea"));
    }

    // Create a clean container, then exercise update/attach sequences.
    std::fs::create_dir_all(ws_loc.join(".openidea")).unwrap();
    let saved = Workspace::save(&ws_loc, "W", vec![], true).unwrap();
    assert_eq!(Workspace::load(&ws_loc).unwrap(), Some(saved));

    let updates: Vec<Vec<PathBuf>> = vec![
        vec![proj.clone()],
        vec![sub.clone()],
        vec![base.clone()],
        vec![ws_loc.clone()],
        vec![ws_loc.clone(), proj.clone()],
        vec![proj.clone(), ws_loc.clone()],
    ];
    for projects in &updates {
        if let Ok(updated) = Workspace::save(&ws_loc, "W", projects.clone(), false) {
            let loaded = Workspace::load(&ws_loc).expect("accepted update must load back");
            assert_eq!(loaded, Some(updated), "accepted update {:?} must load back", projects);
        }
    }
    for path in [sub.clone(), base.clone(), other.clone(), proj.clone()] {
        if let Ok(attached) = Workspace::attach(&ws_loc, "W", vec![ws_loc.clone(), path.clone()]) {
            let loaded = Workspace::load(&ws_loc).expect("accepted attach must load back");
            assert_eq!(loaded, Some(attached), "accepted attach of {} must load back", path.display());
        }
    }
}
