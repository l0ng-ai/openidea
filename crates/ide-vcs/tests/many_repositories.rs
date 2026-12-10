#![cfg(unix)]

use ide_vcs::Repo;
use std::process::Command;

#[test]
fn many_repositories_leave_room_for_child_processes() {
    // Lower only the subprocess's limit, independently of the test runner and its other tests.
    if std::env::var_os("OPENIDEA_TEST_LOW_NOFILE").is_none() {
        let result = Command::new("sh")
            .args(["-c", r#"ulimit -n 96 && exec "$0" --exact many_repositories_leave_room_for_child_processes"#])
            .arg(std::env::current_exe().unwrap())
            .env("OPENIDEA_TEST_LOW_NOFILE", "1")
            .output()
            .unwrap();
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stdout));
        return;
    }

    let temp = tempfile::tempdir().unwrap();
    let mut repos = Vec::new();
    for i in 0..128 {
        let path = temp.path().join(i.to_string());
        gix::init(&path).unwrap();
        let repo = Repo::discover(&path).unwrap().unwrap();
        repo.set_execution_allowed(true);
        repo.head().unwrap();
        repos.push(repo);
    }
    assert!(Command::new("git").arg("--version").output().unwrap().status.success());
    for repo in &repos {
        repo.head().unwrap();
    }
}
