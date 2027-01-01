//! Reload All Maven Projects in a workspace, sent as the build tool window sends it: one
//! request per member in order, stopping at the first error, the members before the last one
//! without their model. Each test holds on a host whose every request returns its model too:
//! only [`sync_member`] differs.
#![cfg(unix)]

use crate::common;

use ide_build::{BuildModel, BuildTool};
use ide_core::{IdeEvent, IdeResult, RequestId, error::ErrorKind};
use ide_host::{Host, ops};
use ide_workspace::workspace::Workspace;
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime},
};

const WINDOW: &str = "main";

async fn sync_member(
    host: &Host,
    request: RequestId,
    offline: bool,
    profiles: Vec<String>,
    member: &Path,
    want_model: bool,
) -> IdeResult<Option<BuildModel>> {
    let dir = Some(member.to_string_lossy().into_owned());
    ops::build::build_sync(
        host,
        WINDOW,
        BuildTool::Maven,
        request,
        offline,
        profiles,
        dir,
        ops::Channel::new(|_| {}),
        !want_model,
        false,
    )
    .await
}

struct Fixture {
    _temp: tempfile::TempDir,
    base: PathBuf,
    root: PathBuf,
    members: Vec<PathBuf>,
    host: Host,
    roots_changed: Arc<AtomicUsize>,
}

/// Members `m0`, `m1`… each with a POM and the Maven wrapper `wrappers[i]` (run in the member's
/// folder), a trusted workspace of them all, and `settings` applied before it opens.
fn fixture(wrappers: &[&str], settings: impl FnOnce(&Path)) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let members: Vec<_> = (0..wrappers.len()).map(|i| base.join(format!("m{i}"))).collect();
    for (i, (member, script)) in members.iter().zip(wrappers).enumerate() {
        fs::create_dir(member).unwrap();
        let pom = format!("<project><groupId>g</groupId><artifactId>app{i}</artifactId><version>1</version></project>");
        fs::write(member.join("pom.xml"), pom).unwrap();
        fs::write(member.join("mvnw"), format!("#!/bin/sh\n{script}\n")).unwrap();
        fs::set_permissions(member.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();
    }
    settings(&base);
    let root = base.join("workspace");
    Workspace::save(&root, "Build tools", members.clone(), true).unwrap();
    let roots_changed = Arc::new(AtomicUsize::new(0));
    let counter = roots_changed.clone();
    let mut config = common::host_config(&base);
    config.sink_for = Box::new(move |_| {
        let counter = counter.clone();
        Arc::new(move |e| {
            if matches!(e, IdeEvent::ProjectRootsChanged { .. }) {
                counter.fetch_add(1, Ordering::SeqCst);
            }
        })
    });
    let host = Host::new(config);
    for dir in members.iter().chain([&root]) {
        host.trust.decide(dir, true, false).unwrap();
    }
    host.open_project(WINDOW, &root).unwrap();
    roots_changed.store(0, Ordering::SeqCst);
    Fixture { _temp: temp, base, root, members, host, roots_changed }
}

impl Fixture {
    /// Reload All: each member in turn under one request, until one fails.
    async fn reload_all(&self, request: RequestId, offline: bool) -> IdeResult<Option<BuildModel>> {
        let mut last_model = None;
        for (i, member) in self.members.iter().enumerate() {
            last_model = sync_member(&self.host, request, offline, vec![], member, i + 1 == self.members.len()).await?;
        }
        Ok(last_model)
    }

    fn ran(&self, i: usize) -> bool {
        self.members[i].join("ran").exists()
    }

    fn events(&self) -> usize {
        self.roots_changed.load(Ordering::SeqCst)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.host.close_project(WINDOW);
    }
}

/// Waits up to 20 s for `path`, which a wrapper creates.
async fn appears(path: &Path) {
    tokio::time::timeout(Duration::from_secs(20), async {
        while !path.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{} never appeared", path.display()));
}

/// A wrapper that runs, then waits until the test creates `go` in its folder.
const GATED: &str = "touch ran started\nwhile [ ! -e go ]; do sleep 0.05; done";
const RUNS: &str = "touch ran";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_member_publishes_before_the_next_one_runs() {
    let f = fixture(&[RUNS, GATED, RUNS], |_| {});
    let request = RequestId::next();
    let reload = f.reload_all(request, true);
    let observe = async {
        appears(&f.members[1].join("started")).await;
        let seen = f.events();
        fs::write(f.members[1].join("go"), "").unwrap();
        seen
    };
    let (result, seen_while_second_runs) = tokio::join!(reload, observe);
    let model = result.unwrap().expect("the last member returns the workspace model");
    assert_eq!(seen_while_second_runs, 1, "the first member published before the second ran");
    assert_eq!(f.events(), 3);
    assert!((0..3).all(|i| f.ran(i)));
    assert_eq!(model, ops::build::build_model(&f.host, WINDOW).await.unwrap());
    assert_eq!(model.maven.unwrap().projects.len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_last_member_returns_the_model() {
    let tree = r#"printf '[INFO] --- dependency:3.8.1:tree (default-cli) @ app0 ---\n[INFO] g:app0:jar:1\n[INFO] \\- g:lib:jar:1:compile\n'"#;
    let f = fixture(&[tree, RUNS, RUNS], |_| {});
    let mut results = Vec::new();
    for skip_intermediate in [true, false] {
        let request = RequestId::next();
        let before = f.events();
        for (i, member) in f.members.iter().enumerate() {
            let last = i + 1 == f.members.len();
            let want_model = last || !skip_intermediate;
            let reply = sync_member(&f.host, request, true, vec![], member, want_model).await.unwrap();
            assert_eq!(reply.is_some(), want_model, "member {i}");
            if last {
                let mut model = reply.unwrap();
                let maven = model.maven.as_mut().unwrap();
                assert!(maven.synced_at.take().is_some());
                assert_eq!(maven.projects[0].dependencies[0].artifact_id, "lib");
                results.push(model);
            }
        }
        assert_eq!(f.events() - before, f.members.len());
    }
    assert_eq!(results[0], results[1]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_removed_meanwhile_stops_the_reload() {
    let f = fixture(&[GATED, RUNS, RUNS], |_| {});
    let reload = f.reload_all(RequestId::next(), true);
    let remove = async {
        appears(&f.members[0].join("started")).await;
        Workspace::save(&f.root, "Build tools", vec![f.members[0].clone(), f.members[2].clone()], false).unwrap();
        fs::write(f.members[0].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, remove);
    assert_eq!(result.unwrap_err().kind, ErrorKind::NotFound);
    assert!(f.ran(0) && !f.ran(1) && !f.ran(2));
    assert_eq!(f.events(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_broken_workspace_file_stops_the_reload_with_its_error() {
    let f = fixture(&[GATED, RUNS, RUNS], |_| {});
    let reload = f.reload_all(RequestId::next(), true);
    let corrupt = async {
        appears(&f.members[0].join("started")).await;
        fs::write(f.root.join(ide_workspace::workspace::FILE), "{ not json").unwrap();
        fs::write(f.members[0].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, corrupt);
    let error = result.unwrap_err();
    assert_ne!(error.kind, ErrorKind::Cancelled, "{error:?}");
    assert!(f.ran(0) && !f.ran(1) && !f.ran(2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_workspace_file_broken_by_a_later_member_keeps_the_earlier_ones_published() {
    let f = fixture(&[RUNS, GATED, RUNS], |_| {});
    let reload = f.reload_all(RequestId::next(), true);
    let corrupt = async {
        appears(&f.members[1].join("started")).await;
        fs::write(f.root.join(ide_workspace::workspace::FILE), "{ not json").unwrap();
        fs::write(f.members[1].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, corrupt);
    assert!(result.is_err());
    assert!(f.ran(0) && f.ran(1) && !f.ran(2));
    assert_eq!(f.events(), 1, "the first member stays published");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_added_meanwhile_is_not_reloaded() {
    let f = fixture(&[GATED, RUNS, RUNS], |_| {});
    let added = f.base.join("added");
    fs::create_dir(&added).unwrap();
    fs::write(added.join("pom.xml"), "<project><artifactId>added</artifactId></project>").unwrap();
    fs::write(added.join("mvnw"), "#!/bin/sh\ntouch ran\n").unwrap();
    fs::set_permissions(added.join("mvnw"), fs::Permissions::from_mode(0o755)).unwrap();
    f.host.trust.decide(&added, true, false).unwrap();
    let reload = f.reload_all(RequestId::next(), true);
    let add = async {
        appears(&f.members[0].join("started")).await;
        let mut all = f.members.clone();
        all.push(added.clone());
        Workspace::save(&f.root, "Build tools", all, false).unwrap();
        fs::write(f.members[0].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, add);
    let model = result.unwrap().unwrap();
    assert!((0..3).all(|i| f.ran(i)));
    assert!(!added.join("ran").exists());
    assert_eq!(model.maven.unwrap().projects.len(), 4, "the model shows the added member");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_reads_its_settings_when_its_turn_comes() {
    let f = fixture(&[GATED, "touch ran\nprintf '%s\\n' \"$@\" > args", RUNS], |_| {});
    let repo = f.base.join("changed-repository");
    let reload = f.reload_all(RequestId::next(), true);
    let change = async {
        appears(&f.members[0].join("started")).await;
        ide_workspace::SettingsStore::load(&f.base.join("config"), Some(&f.members[1]))
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.java.maven.localRepository",
                serde_json::json!(repo.to_string_lossy()),
            )
            .unwrap();
        fs::write(f.members[0].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, change);
    result.unwrap();
    let args = fs::read_to_string(f.members[1].join("args")).unwrap();
    assert!(args.contains(&format!("-Dmaven.repo.local={}", repo.display())), "{args}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failing_build_goes_on_and_a_failing_launch_stops() {
    let f = fixture(&[RUNS, "touch ran\necho broken\nexit 3", RUNS], |_| {});
    let model = f.reload_all(RequestId::next(), true).await.unwrap().unwrap();
    assert!((0..3).all(|i| f.ran(i)));
    assert!(model.maven.unwrap().sync_error.is_some());
    assert_eq!(f.events(), 3);

    let f = fixture(&[RUNS, RUNS, RUNS], |_| {});
    fs::write(f.members[1].join("mvnw"), "#!/missing/maven-interpreter\n").unwrap();
    assert!(f.reload_all(RequestId::next(), true).await.is_err());
    assert!(f.ran(0) && !f.ran(2));
    assert_eq!(f.events(), 1, "the first member stays published");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_without_a_pom_is_published_without_running_maven() {
    let f = fixture(&[RUNS, RUNS, RUNS], |_| {});
    fs::remove_file(f.members[1].join("pom.xml")).unwrap();
    f.reload_all(RequestId::next(), true).await.unwrap();
    assert!(f.ran(0) && !f.ran(1) && f.ran(2));
    assert_eq!(f.events(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changed_profiles_announce_the_roots_before_a_failing_launch() {
    let f = fixture(&[RUNS, RUNS], |_| {});
    fs::write(f.members[1].join("mvnw"), "#!/missing/maven-interpreter\n").unwrap();
    let request = RequestId::next();
    sync_member(&f.host, request, true, vec!["extra".into()], &f.members[0], false).await.unwrap();
    assert_eq!(f.events(), 2, "profiles saved, then the reload published");
    assert!(sync_member(&f.host, request, true, vec!["extra".into()], &f.members[1], true).await.is_err());
    assert_eq!(f.events(), 3, "the second member's profiles are saved before its launch fails");
}

/// A member whose build depends on `g:lib:1-SNAPSHOT`, whose downloaded sources are older than
/// its binary: its wrapper writes new sources when asked for them (gated on `go-sources` when
/// `gate_sources`). The next member's wrapper copies those sources when it starts, and one more
/// member follows. With `behind`, another member runs first.
fn snapshot_fixture(gate_sources: bool, behind: bool) -> (Fixture, PathBuf) {
    let gate = if gate_sources { "touch downloading\nwhile [ ! -e go-sources ]; do sleep 0.05; done\n" } else { "" };
    let first = format!(
        r#"touch ran
for arg do case "$arg" in -DoutputDirectory=*) out="${{arg#*=}}" ;; esac; done
if [ -n "$out" ]; then {gate}printf 'new sources' > "$out/lib-1-SNAPSHOT-sources.jar"; exit 0; fi
printf '[INFO] --- dependency:3.8.1:tree (default-cli) @ app{owner} ---\n[INFO] g:app{owner}:jar:1\n[INFO] \\- g:lib:jar:1-SNAPSHOT:compile\n'"#,
        owner = usize::from(behind),
    );
    let repo = std::cell::OnceCell::new();
    let second = "touch ran started\ncp ../repository/g/lib/1-SNAPSHOT/lib-1-SNAPSHOT-sources.jar seen\nwhile [ ! -e go ]; do sleep 0.05; done";
    let wrappers = [first.as_str(), second, RUNS];
    let wrappers = if behind { [&[RUNS][..], &wrappers].concat() } else { wrappers.to_vec() };
    let f = fixture(&wrappers, |base| {
        let path = base.join("repository");
        let lib = path.join("g/lib/1-SNAPSHOT");
        fs::create_dir_all(&lib).unwrap();
        let sources = lib.join("lib-1-SNAPSHOT-sources.jar");
        fs::write(&sources, b"old sources").unwrap();
        fs::File::options()
            .write(true)
            .open(&sources)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
        fs::write(lib.join("lib-1-SNAPSHOT.jar"), b"new binary").unwrap();
        ide_workspace::SettingsStore::load(&base.join("config"), None)
            .set(
                ide_workspace::SettingsScope::Global,
                "languages.java.maven.localRepository",
                serde_json::json!(path.to_string_lossy()),
            )
            .unwrap();
        repo.set(sources).unwrap();
    });
    (f, repo.into_inner().unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_sources_are_refreshed_before_the_next_member_runs() {
    let (f, sources) = snapshot_fixture(false, false);
    let reload = f.reload_all(RequestId::next(), false);
    let release = async {
        appears(&f.members[1].join("started")).await;
        fs::write(f.members[1].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, release);
    result.unwrap();
    assert_eq!(fs::read(f.members[1].join("seen")).unwrap(), b"new sources");
    assert_eq!(fs::read(&sources).unwrap(), b"new sources");
    assert!(f.ran(2));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_sources_of_a_member_after_others_are_refreshed_before_the_next_member_runs() {
    let (f, sources) = snapshot_fixture(false, true);
    let reload = f.reload_all(RequestId::next(), false);
    let release = async {
        appears(&f.members[2].join("started")).await;
        fs::write(f.members[2].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, release);
    result.unwrap();
    assert_eq!(fs::read(f.members[2].join("seen")).unwrap(), b"new sources");
    assert_eq!(fs::read(&sources).unwrap(), b"new sources");
    assert!(f.ran(3));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_while_sources_download_starts_no_later_member() {
    let (f, sources) = snapshot_fixture(true, false);
    let request = RequestId::next();
    let reload = f.reload_all(request, false);
    let stop = async {
        appears(&f.members[0].join("downloading")).await;
        f.host.cancel_request(request);
        fs::write(f.members[0].join("go-sources"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, stop);
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    assert!(!f.ran(1) && !f.ran(2));
    assert_eq!(fs::read(&sources).unwrap(), b"old sources", "cancelled sources are not swapped in");
}

/// How a reload can be stopped while the second member runs.
enum Stop {
    Button,
    ClientGone,
    ProjectClosed,
}

async fn stopped_while_the_second_member_runs(how: Stop) {
    let (f, sources) = snapshot_fixture(false, false);
    let request = RequestId::next();
    let reload = f.reload_all(request, false);
    let stop = async {
        appears(&f.members[1].join("started")).await;
        match how {
            Stop::Button => f.host.cancel_request(request),
            Stop::ClientGone => f.host.clients_left(&|w| w == WINDOW, &|_| false, false),
            Stop::ProjectClosed => f.host.close_project(WINDOW),
        }
        // The wrapper is killed with the request; this only bounds a wrapper left running.
        fs::write(f.members[1].join("go"), "").unwrap();
    };
    let (result, ()) = tokio::join!(reload, stop);
    assert!(result.is_err());
    assert_eq!(fs::read(&sources).unwrap(), b"new sources", "the first member finished its refresh");
    assert!(!f.ran(2));
    assert_eq!(f.events(), 1, "the first member stays published");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_while_the_second_member_runs_keeps_the_first_ones_refresh() {
    stopped_while_the_second_member_runs(Stop::Button).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_client_while_the_second_member_runs_keeps_the_first_ones_refresh() {
    stopped_while_the_second_member_runs(Stop::ClientGone).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_the_project_while_the_second_member_runs_keeps_the_first_ones_refresh() {
    stopped_while_the_second_member_runs(Stop::ProjectClosed).await;
}

/// An automatic reload sends the members it found stale; Maven runs on those of them it has to:
/// the changed one and the one with a dependency that can have a newer SNAPSHOT.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_automatic_reload_skips_a_member_whose_inputs_are_the_same() {
    let wrapper = r#"touch ran
for arg; do case "$arg" in -Doutput=*) cp pom.xml "${arg#-Doutput=}" ;; esac; done
name=$(sed 's/.*<artifactId>\(app[0-9]\).*/\1/' pom.xml)
printf '%s\n' '[INFO] --- dependency:3.8.1:tree (default-cli) @ app ---' "[INFO] g:$name:jar:1" "[INFO] \- $(cat dep)""#;
    let f = fixture(&[wrapper; 3], |base| {
        // Members with a parent from the repository are listed for every automatic reload.
        let parent = base.join("repository/x/parent/1");
        fs::create_dir_all(&parent).unwrap();
        let pom = "<project><groupId>x</groupId><artifactId>parent</artifactId><version>1</version></project>";
        fs::write(parent.join("parent-1.pom"), pom).unwrap();
        fs::create_dir_all(base.join("repository/x/lib/1")).unwrap();
        fs::write(base.join("repository/x/lib/1/lib-1.jar"), "").unwrap();
        ide_workspace::SettingsStore::load(&base.join("config"), None)
            .set(
                ide_workspace::SettingsScope::Global,
                "languages.java.maven.localRepository",
                serde_json::json!(base.join("repository").to_string_lossy()),
            )
            .unwrap();
        for (i, version) in ["1", "1", "1-SNAPSHOT"].into_iter().enumerate() {
            fs::write(base.join(format!("m{i}/dep")), format!("x:lib:jar:{version}:compile")).unwrap();
            let pom = base.join(format!("m{i}/pom.xml"));
            let parent = "<project><parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent>";
            fs::write(&pom, fs::read_to_string(&pom).unwrap().replace("<project>", parent)).unwrap();
        }
    });
    f.reload_all(RequestId::next(), false).await.unwrap();
    let pom = f.members[1].join("pom.xml");
    fs::write(&pom, fs::read_to_string(&pom).unwrap().replace("</project>", "<name>n</name></project>")).unwrap();
    for member in &f.members {
        fs::remove_file(member.join("ran")).unwrap();
    }
    let stale = ops::build::build_model(&f.host, WINDOW).await.unwrap().maven.unwrap().stale_roots.unwrap();
    assert_eq!(stale.len(), 3);
    let mut model = None;
    let request = RequestId::next();
    for (i, dir) in stale.into_iter().enumerate() {
        let (tool, channel) = (BuildTool::Maven, ops::Channel::new(|_| {}));
        let reply =
            ops::build::build_sync(&f.host, WINDOW, tool, request, false, vec![], Some(dir), channel, i < 2, true)
                .await;
        model = reply.unwrap();
    }
    assert!(!f.ran(0) && f.ran(1) && f.ran(2));
    let maven = model.unwrap().maven.unwrap();
    assert!(!maven.stale && maven.sync_error.is_none());
}
