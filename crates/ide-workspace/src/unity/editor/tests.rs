//! The client against a fake Editor: a socket that answers as the OpenIDEA package does.
use super::*;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicUsize;

/// Two processes can share a port: one test at a time.
static PORT: Mutex<()> = Mutex::new(());

/// A process in Unity's place, alive until dropped.
struct Unity(Child);

impl Unity {
    /// The process id gives the port, which another program may hold or Windows may reserve:
    /// tries processes until the port is free.
    fn start() -> Self {
        let mut busy = Vec::new();
        while busy.len() < 100 {
            // Waits for its input to end.
            let mut command = Command::new(if cfg!(windows) { "cmd" } else { "cat" });
            let unity = Self(command.stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap());
            if UdpSocket::bind((Ipv4Addr::LOCALHOST, port(unity.id()))).is_ok() {
                return unity;
            }
            busy.push(unity);
        }
        panic!("no free port for a fake Unity Editor");
    }

    fn id(&self) -> u32 {
        self.0.id()
    }
}

impl Drop for Unity {
    fn drop(&mut self) {
        // Closes its input first.
        _ = self.0.wait();
    }
}

type Hook = Box<dyn Fn() + Send>;

struct FakeEditor {
    words: Arc<Mutex<String>>,
    received: Arc<Mutex<Vec<(i32, String)>>>,
    /// Every datagram, questions included.
    datagrams: Arc<AtomicUsize>,
    /// Runs before a question is answered.
    asked: Arc<Mutex<Option<Hook>>>,
    stop: CancellationToken,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl FakeEditor {
    fn start(pid: u32, project: &Path, words: Option<&str>) -> Self {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, port(pid))).unwrap();
        socket.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
        let (project, answers_state) = (project.to_string_lossy().into_owned(), words.is_some());
        let words = Arc::new(Mutex::new(words.unwrap_or_default().to_owned()));
        let (received, stop) = (Arc::new(Mutex::new(Vec::new())), CancellationToken::new());
        let (state, log, stopped) = (words.clone(), received.clone(), stop.clone());
        let datagrams = Arc::new(AtomicUsize::new(0));
        let count = datagrams.clone();
        let asked: Arc<Mutex<Option<Hook>>> = Arc::default();
        let on_question = asked.clone();
        let thread = std::thread::spawn(move || {
            let mut buffer = [0; 1024];
            while !stopped.is_cancelled() {
                let Ok((length, sender)) = socket.recv_from(&mut buffer) else { continue };
                count.fetch_add(1, Ordering::AcqRel);
                if let Some(run) = &*on_question.lock() {
                    run();
                }
                let (kind, value) = parse(&buffer[..length]).unwrap();
                match kind {
                    PROJECT_PATH => _ = socket.send_to(&message(PROJECT_PATH, &project), sender),
                    STATE if answers_state => _ = socket.send_to(&message(STATE, &state.lock()), sender),
                    STATE => {}
                    _ => log.lock().push((kind, value.to_owned())),
                }
            }
        });
        Self { words, received, datagrams, asked, stop, thread: Some(thread) }
    }

    fn commands(&self) -> Vec<(i32, String)> {
        std::mem::take(&mut self.received.lock())
    }
}

impl Drop for FakeEditor {
    fn drop(&mut self) {
        self.stop.cancel();
        _ = self.thread.take().unwrap().join();
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<UnityEditorState>>);

impl ide_core::EventSink for Events {
    fn emit(&self, event: IdeEvent) {
        if let IdeEvent::UnityEditor { state } = event {
            self.0.lock().push(state);
        }
    }
}

struct Opened {
    editor: Arc<UnityEditor>,
    events: Arc<Events>,
    trusted: Arc<AtomicBool>,
    closed: CancellationToken,
}

impl Opened {
    fn new(root: &Path) -> Self {
        let (events, closed) = (Arc::new(Events::default()), CancellationToken::new());
        let trusted = Arc::new(AtomicBool::new(true));
        let editor = UnityEditor::new(root.to_path_buf(), events.clone(), trusted.clone(), closed.clone());
        editor.follow();
        Self { editor, events, trusted, closed }
    }

    #[track_caller]
    fn wait_for(&self, expected: UnityEditorState) {
        eventually(|| self.editor.follow() == expected, || format!("{expected:?}, got {:?}", self.editor.follow()));
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

#[track_caller]
fn eventually(mut done: impl FnMut() -> bool, what: impl Fn() -> String) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "expected {}", what());
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn project(pid: u32) -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    for dir in ["Assets", "ProjectSettings", "Library"] {
        std::fs::create_dir(temp.path().join(dir)).unwrap();
    }
    std::fs::write(temp.path().join(super::super::VERSION_FILE), "m_EditorVersion: 6000.7.0f1\n").unwrap();
    write_instance(temp.path(), pid);
    temp
}

fn write_instance(root: &Path, pid: u32) {
    let text = format!("{{\n\t\"process_id\" : {pid},\n\t\"version\" : \"6000.7.0f1\"\n}}");
    std::fs::write(root.join("Library/EditorInstance.json"), text).unwrap();
}

fn connected(words: &str) -> UnityEditorState {
    let is = |word| words.contains(word);
    UnityEditorState::Connected {
        playing: is("playing"),
        paused: is("paused"),
        compiling: is("compiling"),
        compile_errors: is("errors"),
    }
}

#[test]
fn follows_the_editor_and_sends_commands() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let root = project(pid);
    let fake = FakeEditor::start(pid, root.path(), Some(""));
    let opened = Opened::new(root.path());
    opened.wait_for(connected(""));
    // The event follows the state.
    eventually(|| !opened.events.0.lock().is_empty(), || "an event".into());
    assert_eq!(*opened.events.0.lock(), [connected("")]);

    for command in [
        UnityCommand::Refresh,
        UnityCommand::Play,
        UnityCommand::Pause,
        UnityCommand::Unpause,
        UnityCommand::Step,
        UnityCommand::Stop,
    ] {
        opened.editor.send(command).unwrap();
    }
    eventually(|| fake.received.lock().len() == 6, || format!("6 commands, got {:?}", fake.received.lock()));
    let sent = fake.commands();
    assert_eq!(sent.iter().map(|(kind, _)| *kind).collect::<Vec<_>>(), [8, 3, 5, 6, 1000, 4]);
    assert_eq!(sent[0].1, "force");

    // Changed in Unity itself.
    for words in ["playing", "playing paused", "compiling errors", ""] {
        *fake.words.lock() = words.to_owned();
        opened.wait_for(connected(words));
    }
}

#[test]
fn leaves_another_projects_editor_on_the_same_port_alone() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let (root, other) = (project(pid), project(pid));
    let fake = FakeEditor::start(pid, other.path(), Some("playing"));
    let opened = Opened::new(root.path());
    opened.wait_for(UnityEditorState::NotConnected);
    assert!(opened.editor.send(UnityCommand::Stop).is_err());
    opened.editor.refresh_soon();
    std::thread::sleep(REFRESH_DELAY + POLL);
    assert_eq!(fake.commands(), []);
}

#[test]
fn a_stale_instance_file_means_no_editor() {
    let _port = PORT.lock();
    let mut child = Command::new(if cfg!(windows) { "hostname" } else { "true" }).spawn().unwrap();
    let dead = child.id();
    child.wait().unwrap();
    drop(child);
    let root = project(dead);
    assert!(matches!(look(root.path()), Found::NotRunning));
    let error = Opened::new(root.path()).editor.send(UnityCommand::Play).unwrap_err();
    assert_eq!(error.message, "No Unity Editor has this project open");

    for text in ["", "{", "[]", "{\"process_id\": -1}", "{\"process_id\": 0}", "{\"process_id\": 99999999999}"] {
        std::fs::write(root.path().join("Library/EditorInstance.json"), text).unwrap();
        assert!(matches!(look(root.path()), Found::NotRunning), "{text}");
    }
}

#[test]
fn an_editor_without_the_package_or_with_another_one_is_not_connected() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let root = project(pid);
    // 1.0.0 and no package: nothing listens.
    let opened = Opened::new(root.path());
    opened.wait_for(UnityEditorState::NotConnected);
    assert!(opened.editor.send(UnityCommand::Play).is_err());

    // The Visual Studio Editor package knows ProjectPath but not State.
    let fake = FakeEditor::start(pid, root.path(), None);
    assert!(opened.editor.send(UnityCommand::Play).is_err());
    assert_eq!(opened.editor.follow(), UnityEditorState::NotConnected);
    assert_eq!(fake.commands(), []);
    drop(fake);

    // Updating the package connects without reopening the project.
    let _fake = FakeEditor::start(pid, root.path(), Some(""));
    opened.wait_for(connected(""));
}

#[test]
fn reconnects_after_a_domain_reload_and_a_restart() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let root = project(pid);
    let fake = FakeEditor::start(pid, root.path(), Some("playing"));
    let opened = Opened::new(root.path());
    opened.wait_for(connected("playing"));

    // A script saved while Unity reloads for Play mode is imported afterwards, once.
    drop(fake);
    opened.wait_for(UnityEditorState::Reconnecting);
    for _ in 0..3 {
        opened.editor.refresh_soon();
    }
    std::thread::sleep(REFRESH_DELAY * 2);
    let fake = FakeEditor::start(pid, root.path(), Some("playing"));
    opened.wait_for(connected("playing"));
    std::thread::sleep(POLL);
    assert_eq!(fake.commands(), [(REFRESH, String::new())]);

    // Unity closes, which deletes the file, and starts again.
    drop(fake);
    std::fs::remove_file(root.path().join("Library/EditorInstance.json")).unwrap();
    opened.wait_for(UnityEditorState::NotRunning);
    write_instance(root.path(), pid);
    let _fake = FakeEditor::start(pid, root.path(), Some(""));
    opened.wait_for(connected(""));
}

#[test]
fn two_projects_reach_their_own_editors() {
    let _port = PORT.lock();
    let unity_a = Unity::start();
    let a = project(unity_a.id());
    let editor_a = FakeEditor::start(unity_a.id(), a.path(), Some("playing"));
    let unity_b = Unity::start();
    let b = project(unity_b.id());
    let editor_b = FakeEditor::start(unity_b.id(), b.path(), Some(""));
    let (opened_a, opened_b) = (Opened::new(a.path()), Opened::new(b.path()));
    opened_a.wait_for(connected("playing"));
    opened_b.wait_for(connected(""));
    opened_a.editor.send(UnityCommand::Stop).unwrap();
    eventually(|| !editor_a.received.lock().is_empty(), || "Stop".into());
    assert_eq!(editor_b.commands(), []);
}

#[test]
fn refreshes_for_saved_assets_only_and_stops_with_the_project() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let root = project(pid);
    let fake = FakeEditor::start(pid, root.path(), Some(""));
    let opened = Opened::new(root.path());
    opened.wait_for(connected(""));
    assert!(opened.editor.imports(&root.path().join("Assets/Scripts/Player.cs")));
    assert!(opened.editor.imports(&root.path().join("Packages/com.example.tool/Tool.cs")));
    assert!(!opened.editor.imports(&root.path().join("README.md")));
    assert!(!opened.editor.imports(Path::new("/elsewhere/Assets/Player.cs")));

    opened.trusted.store(false, Ordering::Release);
    opened.wait_for(UnityEditorState::NotRunning);
    eventually(|| Arc::strong_count(&opened.editor) == 1, || "polling to stop in Restricted Mode".into());
    assert!(!opened.editor.imports(&root.path().join("Assets/Player.cs")));
    opened.trusted.store(true, Ordering::Release);
    opened.wait_for(connected(""));

    opened.closed.cancel();
    eventually(|| Arc::strong_count(&opened.editor) == 1, || "the polling thread to stop".into());
    std::thread::sleep(Duration::from_millis(100));
    let before = fake.datagrams.load(Ordering::Acquire);
    assert!(opened.editor.send(UnityCommand::Play).is_err());
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(fake.datagrams.load(Ordering::Acquire), before, "asked Unity after the project closed");
    drop(fake);
}

#[test]
fn sends_nothing_once_the_project_closes_or_loses_trust_during_a_question() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let root = project(pid);
    let fake = FakeEditor::start(pid, root.path(), Some(""));
    for close in [true, false] {
        // Not followed: only `send` asks.
        let (trusted, closed) = (Arc::new(AtomicBool::new(true)), CancellationToken::new());
        let sink = Arc::new(Events::default());
        let editor = UnityEditor::new(root.path().to_path_buf(), sink, trusted.clone(), closed.clone());
        *fake.asked.lock() = None;
        editor.send(UnityCommand::Pause).unwrap();
        eventually(|| fake.commands().len() == 1, || "Pause".into());

        *fake.asked.lock() =
            Some(Box::new(move || if close { closed.cancel() } else { trusted.store(false, Ordering::Release) }));
        assert!(editor.send(UnityCommand::Play).is_err());
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(fake.commands(), [], "sent after the project {}", if close { "closed" } else { "lost trust" });
    }
}

#[test]
fn follows_unity_projects_only() {
    let _port = PORT.lock();
    let unity = Unity::start();
    let pid = unity.id();
    let temp = tempfile::tempdir().unwrap();
    std::fs::create_dir(temp.path().join("Library")).unwrap();
    write_instance(temp.path(), pid);
    let fake = FakeEditor::start(pid, temp.path(), Some(""));
    let opened = Opened::new(temp.path());
    assert!(opened.editor.send(UnityCommand::Play).is_err());
    assert_eq!(fake.datagrams.load(Ordering::Acquire), 0);
    assert!(!opened.editor.imports(&temp.path().join("Assets/Player.cs")));
    assert_eq!(Arc::strong_count(&opened.editor), 1);
}

#[test]
fn reads_the_packages_datagrams() {
    let bytes = [15, 0, 0, 0, 3, 0, 0, 0, 0x2f, 0xc3, 0xa9];
    assert_eq!(message(PROJECT_PATH, "/é"), bytes);
    assert_eq!(parse(&bytes), Some((PROJECT_PATH, "/é")));
    assert_eq!(parse(&bytes[..7]), None);
    assert_eq!(parse(&bytes[..10]), None);
    assert_eq!(parse(&[1, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]), None);
    assert_eq!((port(45_123), port(999), port(1000)), (56_125, 57_001, 56_002));
}
