use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::heap_dump::quoted_path;
use crate::listener::is_hotspot;
#[cfg(unix)]
use crate::listener::{START_SLACK, process_start};
use crate::socket::{AttachError, MAX_OUTPUT, jcmd};

/// Default budget for `thread_print`; a dump of a healthy JVM takes milliseconds, so this only
/// bounds a JVM stuck at a safepoint.
pub const THREAD_DUMP_TIMEOUT: Duration = Duration::from_secs(10);

/// System property the IDE adds to a run's JVM so it can be found even when the build tool
/// forks it outside the run's process tree (a Gradle daemon).
pub const RUN_TOKEN_PROPERTY: &str = "-Dopenidea.run.token=";

/// The main classes of the Gradle client that waits for the build. The start scripts of Gradle 8.14
/// and later name none: see [`is_gradle_client`].
const GRADLE_CLIENT_CLASSES: [&str; 2] = ["org.gradle.wrapper.GradleWrapperMain", "org.gradle.launcher.GradleMain"];

/// The main classes of Gradle's other JVMs: the daemon that runs the build, and the workers and Kotlin
/// compile daemon it forks (beside the application under `--no-daemon`).
const GRADLE_BUILD_CLASSES: [&str; 3] = [
    "org.gradle.launcher.daemon.bootstrap.GradleDaemon",
    "worker.org.gradle.process.internal.worker.GradleWorkerMain",
    "org.jetbrains.kotlin.daemon.KotlinCompileDaemon",
];

/// `Thread.print -l` also lists the owned `java.util.concurrent` locks, which deadlock
/// reports need.
pub fn thread_print(pid: u32, timeout: Duration) -> Result<String, AttachError> {
    jcmd(pid, "Thread.print -l", timeout)
}

/// `Thread.dump_to_file -format=json`, the only dump that lists virtual threads (JDK 21+). The
/// JVM writes it into `dir`, an absolute directory; the file is read up to [`MAX_OUTPUT`] and
/// deleted whatever the outcome. Never send it to a VM a debugger holds suspended: 21 and 25 hang
/// the request, and every later attach request behind it, until the VM resumes.
pub fn thread_dump_json(pid: u32, dir: &Path, timeout: Duration) -> Result<String, AttachError> {
    dump_json_with(pid, dir, MAX_OUTPUT, |command| jcmd(pid, command, timeout))
}

fn dump_json_with(
    pid: u32,
    dir: &Path,
    max: usize,
    send: impl FnOnce(&str) -> Result<String, AttachError>,
) -> Result<String, AttachError> {
    // The JVM resolves a relative path against its own working directory.
    if !dir.is_absolute() {
        return Err(AttachError::Protocol(format!("thread dump directory {dir:?} is not absolute")));
    }
    // JDK 21 has no `-overwrite` and writes nothing when the file exists.
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_nanos());
    let path = dir.join(format!("threads-{pid}-{nanos}.json"));
    let command = format!("Thread.dump_to_file -format=json {}", quoted_path(&path, "thread dump")?);
    let _delete = DeleteOnDrop(&path);
    let reply = send(&command)?;
    read_capped(&path, max).map_err(|e| match e {
        AttachError::Io(e) if e.kind() == std::io::ErrorKind::NotFound => {
            AttachError::Protocol(format!("the JVM wrote no thread dump: {}", reply.trim()))
        }
        e => e,
    })
}

fn read_capped(path: &Path, max: usize) -> Result<String, AttachError> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(AttachError::TooLarge);
    }
    String::from_utf8(bytes).map_err(|_| AttachError::Protocol("the thread dump is not UTF-8".into()))
}

struct DeleteOnDrop<'a>(&'a Path);

impl Drop for DeleteOnDrop<'_> {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0);
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProcEntry {
    pub pid: u32,
    pub ppid: u32,
    /// The full argv joined by spaces, as `ps` prints it.
    pub command: String,
}

/// Every process of the machine; empty when `ps` is unavailable.
pub fn process_table() -> Vec<ProcEntry> {
    let Ok(out) = Command::new("ps").args(["-A", "-o", "pid=,ppid=,command="]).output() else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout).lines().filter_map(parse_ps_line).collect()
}

fn parse_ps_line(line: &str) -> Option<ProcEntry> {
    let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
    let (ppid, command) = rest.trim_start().split_once(char::is_whitespace)?;
    Some(ProcEntry { pid: pid.parse().ok()?, ppid: ppid.parse().ok()?, command: command.trim().to_string() })
}

/// The JVM that runs a run configuration: the deepest HotSpot JVM below `root` that is not
/// Gradle's own (a Maven `spring-boot:run` forks the application under the Maven JVM), else
/// the one carrying `token` (a Gradle daemon forks it outside the run's tree, which then holds
/// only the Gradle client). Ties go to the highest pid. `None` when the token's JVM may be
/// another run's.
pub fn select_run_jvm(
    table: &[ProcEntry],
    root: u32,
    token: Option<&str>,
    is_hotspot: impl Fn(u32) -> bool,
    started: impl Fn(u32) -> Option<SystemTime>,
) -> Option<u32> {
    let tree = process_tree(table, root);
    // The tree first: a token is only as unique as the configuration and project it names.
    let deepest = tree.iter().filter(|(_, entry)| !is_gradle_jvm(&entry.command) && is_hotspot(entry.pid));
    deepest.map(|(depth, entry)| (*depth, entry.pid)).max().map(|(_, pid)| pid).or_else(|| {
        let outside: Vec<_> =
            table.iter().filter(|entry| tree.iter().all(|(_, inside)| inside.pid != entry.pid)).collect();
        let found = daemon_jvms(&outside, token?, root, is_hotspot, started);
        let (last, _) = found.iter().max_by_key(|(entry, _)| entry.pid)?;
        // A daemon runs one build at a time. Another one's application outlives its client while it
        // shuts down. A JVM that an application started has that application's daemon.
        let mut daemons =
            found.iter().map(|(entry, _)| entry.ppid).filter(|ppid| found.iter().all(|(entry, _)| entry.pid != *ppid));
        let daemon = daemons.next()?;
        daemons.all(|other| other == daemon).then_some(last.pid)
    })
}

/// The application JVM a Gradle daemon forked for a delegated run. It is no child of the run's
/// process, so it is told apart from a later process with the same pid by when it started.
#[cfg(unix)]
#[derive(Debug)]
pub struct DaemonJvm {
    pid: u32,
    started: SystemTime,
}

#[cfg(unix)]
impl DaemonJvm {
    /// The JVM that carries `token` and started after `client`, the leader of the run's process
    /// group, outside that group. `None` when several do, or when the Gradle client of another run
    /// does (one that a second IDE started): the token names the configuration, not one run of it.
    pub fn find(token: &str, client: u32) -> Option<Self> {
        let mut table = process_table();
        // SAFETY: plain syscall.
        table.retain(|e| {
            has_token(&e.command, token) && unsafe { libc::getpgid(e.pid as libc::pid_t) } != client as libc::pid_t
        });
        match daemon_jvms(&table.iter().collect::<Vec<_>>(), token, client, is_hotspot, process_start)[..] {
            [(entry, started)] => Some(Self { pid: entry.pid, started }),
            _ => None,
        }
    }

    pub fn is_running(&self) -> bool {
        // Linux derives the start from the boot time, which moves when the clock is adjusted.
        process_start(self.pid)
            .is_some_and(|started| started.duration_since(self.started).unwrap_or_else(|e| e.duration()) <= START_SLACK)
    }
}

/// The application JVMs among `others`, the processes outside a run, that carry the run's `token` and
/// started after `client`, its Gradle client. None while the Gradle client of another run carries it
/// too: any of them may be that run's.
fn daemon_jvms<'a>(
    others: &[&'a ProcEntry],
    token: &str,
    client: u32,
    is_hotspot: impl Fn(u32) -> bool,
    started: impl Fn(u32) -> Option<SystemTime>,
) -> Vec<(&'a ProcEntry, SystemTime)> {
    let Some(since) = started(client) else { return Vec::new() };
    let tagged: Vec<_> = others.iter().filter(|entry| has_token(&entry.command, token)).collect();
    if tagged.iter().any(|entry| is_gradle_client(&entry.command)) {
        return Vec::new();
    }
    tagged
        .into_iter()
        .filter(|entry| !is_gradle_jvm(&entry.command) && is_hotspot(entry.pid))
        .filter_map(|entry| Some((*entry, started(entry.pid)?)))
        .filter(|(_, start)| *start >= since)
        .collect()
}

fn has_token(command: &str, token: &str) -> bool {
    !token.is_empty() && command.split_whitespace().any(|arg| arg.strip_prefix(RUN_TOKEN_PROPERTY) == Some(token))
}

/// Confirmed HotSpot (`is_hotspot`) and, by its command line, not one of Gradle's own JVMs.
pub fn is_application_jvm(pid: u32) -> bool {
    is_hotspot(pid) && !command_line(pid).is_some_and(|command| is_gradle_jvm(&command))
}

fn command_line(pid: u32) -> Option<String> {
    let out = Command::new("ps").args(["-o", "command=", "-p", &pid.to_string()]).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// Whether the JVM runs Gradle. None of those is the application, even when it is the only JVM under
/// the run's root.
fn is_gradle_jvm(command: &str) -> bool {
    is_gradle_client(command) || command.split_whitespace().any(|arg| GRADLE_BUILD_CLASSES.contains(&arg))
}

/// By its main class, or by the `-jar` that Gradle's start scripts put after this property (8.14 to
/// 9.0 with an empty class path in between). An application may have either alone: the build script can
/// hand Gradle's system properties on to it.
fn is_gradle_client(command: &str) -> bool {
    let args: Vec<_> = command.split_whitespace().collect();
    args.iter().enumerate().any(|(at, arg)| {
        GRADLE_CLIENT_CLASSES.contains(arg)
            || (arg.starts_with("-Dorg.gradle.appname=")
                && matches!(args[at + 1..], ["-jar", ..] | ["-classpath", _, "-jar", ..]))
    })
}

/// `root` and everything below it, each with its depth.
fn process_tree(table: &[ProcEntry], root: u32) -> Vec<(usize, &ProcEntry)> {
    let mut children: HashMap<u32, Vec<&ProcEntry>> = HashMap::new();
    for entry in table {
        children.entry(entry.ppid).or_default().push(entry);
    }
    let by_pid: HashMap<u32, &ProcEntry> = table.iter().map(|entry| (entry.pid, entry)).collect();

    let mut seen = HashSet::from([root]);
    let mut queue = VecDeque::from([(root, 0usize)]);
    let mut tree = Vec::new();
    while let Some((pid, depth)) = queue.pop_front() {
        tree.extend(by_pid.get(&pid).map(|entry| (depth, *entry)));
        for child in children.get(&pid).into_iter().flatten() {
            if seen.insert(child.pid) {
                queue.push_back((child.pid, depth + 1));
            }
        }
    }
    tree
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn entry(pid: u32, ppid: u32, command: &str) -> ProcEntry {
        ProcEntry { pid, ppid, command: command.to_string() }
    }

    fn any_pid(_: u32) -> bool {
        true
    }

    /// Processes started in the order of their pids.
    fn by_pid(pid: u32) -> Option<SystemTime> {
        Some(UNIX_EPOCH + Duration::from_secs(pid.into()))
    }

    /// The shell at pid 10 is not a JVM, as the real `is_hotspot` would say.
    fn not_the_shell(pid: u32) -> bool {
        pid != 10
    }

    fn gradle_run() -> Vec<ProcEntry> {
        vec![
            entry(10, 1, "/bin/zsh"),
            entry(11, 10, "/jdk/bin/java -classpath wrapper.jar org.gradle.wrapper.GradleWrapperMain run"),
            entry(50, 40, "/jdk/bin/java -Dopenidea.run.token=cfg-1 -cp app Main"),
        ]
    }

    #[test]
    fn select_falls_back_to_the_token_when_the_tree_holds_only_gradle() {
        let table = gradle_run();
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid), Some(50));
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-2"), not_the_shell, by_pid), None);
    }

    #[test]
    fn select_skips_the_gradle_client_that_carries_the_token() {
        let client = |pid| {
            entry(
                pid,
                10,
                "/jdk/bin/java -Dopenidea.run.token=cfg-1 -classpath wrapper.jar org.gradle.wrapper.GradleWrapperMain run",
            )
        };
        let app = entry(50, 40, "/jdk/bin/java -Dopenidea.run.token=cfg-1 -cp app Main");
        for client_pid in [11, 99] {
            let table = vec![entry(10, 1, "/bin/zsh"), client(client_pid), app.clone()];
            assert_eq!(
                select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid),
                Some(50),
                "client {client_pid}"
            );
        }
        // Only the client carries it: the tree rules apply, which skip the client too.
        let table = vec![entry(10, 1, "/bin/zsh"), client(11), entry(12, 11, "/jdk/bin/java -cp app Main")];
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid), Some(12));
        let alone = vec![entry(10, 1, "/bin/zsh"), client(11)];
        assert_eq!(select_run_jvm(&alone, 10, Some("cfg-1"), not_the_shell, by_pid), None);
        let launcher = entry(13, 10, "java -Dopenidea.run.token=cfg-1 org.gradle.launcher.GradleMain run");
        assert_eq!(select_run_jvm(&[entry(10, 1, "sh"), launcher], 10, Some("cfg-1"), not_the_shell, by_pid), None);
    }

    const TOKEN: &str = "-Dopenidea.run.token=cfg-1";

    fn wrapper_jar_client(pid: u32) -> ProcEntry {
        let jar = "-Dorg.gradle.appname=gradlew -jar /my.jar apps/shop/gradle/wrapper/gradle-wrapper.jar";
        entry(pid, 10, &format!("/jdk/bin/java -Xmx64m {jar} --console=plain {TOKEN} :openideaRun"))
    }

    #[test]
    fn select_skips_a_gradle_client_that_runs_from_a_jar() {
        // The start scripts of Gradle 8.14 and later name no class.
        let gradle = "/jdk/bin/java -Dorg.gradle.appname=gradle -jar /opt/gradle/lib/gradle-gradle-cli-main-9.1.0.jar";
        let with_class_path = gradle.replace("-jar", r#"-classpath \"\" -jar"#);
        for client in [
            wrapper_jar_client(11),
            entry(11, 10, &format!("{gradle} {TOKEN} bootRun")),
            entry(11, 10, &format!("{with_class_path} {TOKEN} bootRun")),
        ] {
            let app = entry(50, 40, &format!("/jdk/bin/java {TOKEN} -cp app Main"));
            let table = [entry(10, 1, "/bin/zsh"), client.clone(), app];
            assert_eq!(select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid), Some(50));
            // While Gradle still builds there is no application, and its client is no substitute.
            assert_eq!(select_run_jvm(&table[..2], 10, Some("cfg-1"), not_the_shell, by_pid), None);
        }
    }

    #[test]
    fn an_application_that_only_mentions_gradle_is_not_gradle() {
        for command in [
            // `bootRun { systemProperties = System.properties }` hands on the daemon's properties.
            "java -Dorg.gradle.appname=gradlew -Dsun.java.command=org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.9.3 -cp app Main",
            "java -cp /p/gradle/wrapper/gradle-wrapper.jar:/p/classes com.example.Main",
            "java -cp app com.example.Main /p/gradle/wrapper/gradle-wrapper.jar",
            "java -cp /lib/org.gradle.launcher.daemon.jar com.example.Main",
            "java -jar /p/app.jar -jar /p/gradle/wrapper/gradle-wrapper.jar",
            "java -cp app com.example.Main -jar /p/gradle/wrapper/gradle-wrapper.jar",
            "java -jar /p/gradle-wrapper-validator-1.0.jar",
        ] {
            assert!(!is_gradle_jvm(command), "{command}");
        }
    }

    #[test]
    fn select_leaves_out_the_application_of_another_run() {
        let app = |pid, daemon| entry(pid, daemon, &format!("/jdk/bin/java {TOKEN} -cp app Main"));
        let select = |rest: &[ProcEntry]| {
            let table = [&[entry(10, 1, "/bin/zsh"), wrapper_jar_client(11)], rest].concat();
            select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid)
        };
        // One build may start several applications; it has its daemon to itself.
        assert_eq!(select(&[app(50, 40), app(51, 40)]), Some(51));
        assert_eq!(select(&[app(50, 40), app(51, 50)]), Some(51));
        // A test worker that the build script hands the same properties.
        let worker = "java -Dopenidea.run.token=cfg-1 worker.org.gradle.process.internal.worker.GradleWorkerMain";
        assert_eq!(select(&[app(50, 40), entry(51, 40, worker)]), Some(50));
        // Older than this run.
        assert_eq!(select(&[app(9, 40)]), None);
        // The other run's client is still there: its application may be the only one so far.
        assert_eq!(select(&[app(50, 40), entry(9, 1, &wrapper_jar_client(9).command)]), None);
        // The other run was stopped: its client is gone and its application still shuts down.
        assert_eq!(select(&[app(50, 40), app(51, 41)]), None);
    }

    #[test]
    fn select_prefers_the_run_tree_over_a_token_elsewhere() {
        // Another worktree's delegated JVM carries the same token as this plain run.
        let table = vec![
            entry(10, 1, "/bin/zsh"),
            entry(11, 10, "/jdk/bin/java -Dopenidea.run.token=cfg-1 -cp app Main"),
            entry(50, 40, "/jdk/bin/java -Dopenidea.run.token=cfg-1 -cp app Main"),
        ];
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-1"), not_the_shell, by_pid), Some(11));
    }

    #[test]
    fn select_picks_deepest_jvm_in_tree() {
        let table = vec![
            entry(10, 1, "/bin/zsh"),
            entry(11, 10, "/jdk/bin/java -classpath maven.jar org.codehaus.plexus.classworlds.launcher.Launcher"),
            entry(12, 11, "/jdk/bin/java -cp app Main"),
        ];
        assert_eq!(select_run_jvm(&table, 10, None, not_the_shell, by_pid), Some(12));
    }

    #[test]
    fn select_ignores_token_substring() {
        let table = vec![entry(50, 1, "java -Dopenidea.run.token=cfg-10 -cp app Main")];
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-1"), any_pid, by_pid), None);
        assert_eq!(select_run_jvm(&table, 10, Some("cfg-10"), any_pid, by_pid), Some(50));
    }

    #[test]
    fn select_none_when_tree_has_no_jvm() {
        let table = vec![entry(10, 1, "/bin/zsh"), entry(11, 10, "/bin/sleep 5"), entry(12, 1, "java -cp app Main")];
        assert_eq!(select_run_jvm(&table, 10, None, |pid| pid == 12, by_pid), None);
    }

    #[test]
    fn select_treats_an_empty_token_as_no_token() {
        // "-Dopenidea.run.token=" with nothing after it must not tag every such process.
        let table =
            vec![entry(50, 1, "java -Dopenidea.run.token= -cp app Main"), entry(10, 1, "sh"), entry(11, 10, "java a")];
        assert_eq!(select_run_jvm(&table, 10, Some(""), not_the_shell, by_pid), Some(11));
    }

    #[test]
    fn select_takes_the_highest_pid_among_equally_deep_jvms() {
        let table = vec![entry(10, 1, "sh"), entry(11, 10, "java a"), entry(12, 10, "java b")];
        assert_eq!(select_run_jvm(&table, 10, None, not_the_shell, by_pid), Some(12));
        let tagged = vec![entry(15, 1, "java -Dopenidea.run.token=t"), entry(17, 1, "java -Dopenidea.run.token=t")];
        assert_eq!(select_run_jvm(&tagged, 10, Some("t"), any_pid, by_pid), Some(17));
    }

    #[test]
    fn select_skips_tagged_processes_that_are_not_a_hotspot_jvm() {
        let table = vec![entry(50, 1, "native -Dopenidea.run.token=t"), entry(10, 1, "sh"), entry(11, 10, "java a")];
        assert_eq!(select_run_jvm(&table, 10, Some("t"), |pid| pid == 11, by_pid), Some(11));
    }

    #[test]
    fn select_includes_the_root_itself() {
        let table = vec![entry(10, 1, "java -cp app Main")];
        assert_eq!(select_run_jvm(&table, 10, None, any_pid, by_pid), Some(10));
    }

    #[test]
    fn select_survives_a_parent_cycle() {
        let table = vec![entry(10, 11, "sh"), entry(11, 10, "java a")];
        assert_eq!(select_run_jvm(&table, 10, None, not_the_shell, by_pid), Some(11));
    }

    /// The path the fake JVM is asked to write, from `Thread.dump_to_file … "<path>"`.
    fn requested_path(command: &str) -> PathBuf {
        PathBuf::from(command.split('"').nth(1).expect("quoted path"))
    }

    fn is_empty(dir: &Path) -> bool {
        std::fs::read_dir(dir).unwrap().next().is_none()
    }

    /// `<tmp>/a b`: the space is what an unquoted path would break on.
    fn dir_with_space() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("a b");
        std::fs::create_dir(&dir).unwrap();
        (root, dir)
    }

    #[test]
    fn json_dump_reads_the_file_and_deletes_it() {
        let (_root, dir) = dir_with_space();
        let mut sent = String::new();
        let json = dump_json_with(42, &dir, 1024, |command| {
            sent = command.to_owned();
            std::fs::write(requested_path(command), "{\"threadDump\":{}}").unwrap();
            Ok(format!("Created {}\n", requested_path(command).display()))
        })
        .unwrap();
        assert_eq!(json, "{\"threadDump\":{}}");
        let prefix = format!("Thread.dump_to_file -format=json \"{}", dir.join("threads-42-").display());
        assert!(sent.starts_with(&prefix) && sent.ends_with(".json\""), "{sent}");
        assert!(is_empty(&dir));
    }

    #[test]
    fn json_dump_file_is_deleted_when_it_is_too_large() {
        let (_root, dir) = dir_with_space();
        let result = dump_json_with(42, &dir, 1024, |command| {
            std::fs::write(requested_path(command), vec![b' '; 1025]).unwrap();
            Ok(String::new())
        });
        assert!(matches!(result, Err(AttachError::TooLarge)), "{result:?}");
        assert!(is_empty(&dir));
    }

    #[test]
    fn json_dump_file_is_deleted_when_the_request_fails() {
        let (_root, dir) = dir_with_space();
        let result = dump_json_with(42, &dir, 1024, |command| {
            // The JVM wrote the file but the reply came too late.
            std::fs::write(requested_path(command), "{}").unwrap();
            Err(AttachError::Timeout)
        });
        assert!(matches!(result, Err(AttachError::Timeout)), "{result:?}");
        assert!(is_empty(&dir));
    }

    #[test]
    fn json_dump_without_a_file_reports_the_reply() {
        let (_root, dir) = dir_with_space();
        // JDK 21 answers result code 0 when it writes nothing.
        let result = dump_json_with(42, &dir, 1024, |_| Ok("/x.json exists, use -overwrite to overwrite\n".into()));
        let Err(AttachError::Protocol(message)) = result else { panic!("{result:?}") };
        assert!(message.contains("exists"), "{message}");
    }

    #[test]
    fn json_dump_refuses_a_relative_directory() {
        let result = dump_json_with(42, Path::new("dumps"), 1024, |_| panic!("sent a relative path"));
        assert!(matches!(result, Err(AttachError::Protocol(_))), "{result:?}");
    }

    #[test]
    fn select_skips_gradle_workers_and_the_kotlin_daemon() {
        // `--no-daemon`: the build's helper JVMs sit beside the application in the run's tree.
        let worker = "/jdk/bin/java -cp gradle-worker.jar worker.org.gradle.process.internal.worker.GradleWorkerMain 'Gradle Worker Daemon 1'";
        let kotlin = "/jdk/bin/java -cp kotlin-compiler-embeddable.jar org.jetbrains.kotlin.daemon.KotlinCompileDaemon --daemon-runFilesPath x";
        let build =
            entry(11, 10, "/jdk/bin/java -cp gradle-launcher.jar org.gradle.launcher.GradleMain --no-daemon run");
        let table = vec![
            entry(10, 1, "/bin/zsh"),
            build.clone(),
            entry(12, 11, "/jdk/bin/java -cp app Main"),
            entry(20, 11, worker),
            entry(21, 11, kotlin),
        ];
        assert_eq!(select_run_jvm(&table, 10, None, not_the_shell, by_pid), Some(12));
        let helpers = vec![entry(10, 1, "/bin/zsh"), build, entry(20, 11, worker), entry(21, 11, kotlin)];
        assert_eq!(select_run_jvm(&helpers, 10, None, not_the_shell, by_pid), None);
    }

    #[cfg(unix)]
    #[test]
    fn command_line_of_a_process_and_a_sleep_is_no_application_jvm() {
        let mut sleep = Command::new("sleep").arg("30").spawn().expect("spawn sleep");
        let pid = sleep.id();
        let (command, application) = (command_line(pid), is_application_jvm(pid));
        let _ = sleep.kill();
        let _ = sleep.wait();
        assert_eq!(command.as_deref(), Some("sleep 30"));
        assert!(!application);
        assert_eq!(command_line(pid), None, "an ended process has no command line");
    }

    #[test]
    fn parses_ps_lines_with_arguments_and_padding() {
        let parsed = parse_ps_line("  123    45 /jdk/bin/java -Dk=v  -cp a b").unwrap();
        assert_eq!(parsed, entry(123, 45, "/jdk/bin/java -Dk=v  -cp a b"));
        assert_eq!(parse_ps_line("  PID PPID COMMAND"), None);
        assert_eq!(parse_ps_line("   7 1"), None);
    }
}
