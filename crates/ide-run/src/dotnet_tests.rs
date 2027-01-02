//! Lists a .NET test project's tests without running them (the Unit Tests tool window).
//!
//! The project is built, then its test assembly lists its tests:
//! - VSTest: `dotnet vstest --ListFullyQualifiedTests`, whose fully qualified names keep the
//!   namespace and class for every adapter (`dotnet test --list-tests` prints only the method
//!   for NUnit and MSTest).
//! - Microsoft.Testing.Platform: the test application's server mode (`testing/discoverTests`),
//!   which reports each test's type, method, display name and source location.
//!
//! What a project listed is kept in the project's cache with its assembly's modification time, so
//! the window shows it again at once after a restart and, unless it is refreshed, lists only the
//! projects whose assembly changed since (a build), without building them again.

use ide_core::cli_process::{CliTool, Decoding};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const DOTNET: CliTool = CliTool::new("dotnet", Decoding::ToolOutput);
const BUILD_TIMEOUT: Duration = Duration::from_secs(600);
const LIST_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DotnetTestDiscovery {
    /// The test assembly; TRX reports name it as the tests' `codeBase`.
    pub target_path: String,
    /// The build's errors when the project does not build; its tests are not listed then.
    pub error: Option<String>,
    pub tests: Vec<DiscoveredTest>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredTest {
    /// Fully qualified class name; nested classes are joined with `+`.
    pub class_name: String,
    pub method: String,
    /// A parameterised case's name, when discovery reports cases (NUnit, xUnit v3 on MTP).
    pub case: Option<String>,
    pub file: Option<String>,
    /// 1-based.
    pub line: Option<u32>,
}

fn dotnet(dir: &Path) -> Command {
    let search = ide_core::tool_path::search_path_in(dir);
    let primary = ide_core::tool_path::find_command("dotnet", &search, dir);
    let program = ide_core::tool_path::local_dotnet(dir, primary.as_deref()).or(primary);
    let mut command = Command::new(program.as_deref().unwrap_or(Path::new("dotnet")));
    command.current_dir(dir).envs(ide_core::process::shell_env_in(dir)).envs([
        ("DOTNET_CLI_UI_LANGUAGE", "en"),
        ("DOTNET_NOLOGO", "1"),
        ("DOTNET_CLI_TELEMETRY_OPTOUT", "1"),
    ]);
    command
}

/// A project's last listing: its assembly (and when it was written) and the tests it listed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedDiscovery {
    target_path: String,
    modified_ms: u64,
    mtp: bool,
    tests: Vec<DiscoveredTest>,
}

/// What discovery does for a project, given its last listing and its assembly now.
#[derive(Debug, PartialEq)]
enum Plan {
    /// The assembly is the one listed last time.
    Cached,
    /// The assembly was rebuilt (by a build): list its tests without building.
    List,
    /// Build the project, then list its tests.
    Build,
}

fn plan(cached: Option<&CachedDiscovery>, modified_ms: Option<u64>, refresh: bool) -> Plan {
    match (cached, modified_ms) {
        _ if refresh => Plan::Build,
        (Some(cached), Some(modified)) if cached.modified_ms == modified => Plan::Cached,
        (Some(_), Some(_)) => Plan::List,
        _ => Plan::Build,
    }
}

fn modified_ms(path: &Path) -> Option<u64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    u64::try_from(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis()).ok()
}

fn cache_key(project: &Path, framework: &str) -> String {
    format!("{}|{framework}", project.display())
}

fn read_cache(file: &Path) -> BTreeMap<String, CachedDiscovery> {
    std::fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn update_cache(file: &Path, key: String, entry: Option<CachedDiscovery>) {
    let mut cache = read_cache(file);
    match entry {
        Some(entry) => cache.insert(key, entry),
        None => cache.remove(&key),
    };
    let Ok(bytes) = serde_json::to_vec(&cache) else { return };
    let tmp = file.with_extension("json.tmp");
    if file.parent().is_some_and(|dir| std::fs::create_dir_all(dir).is_ok())
        && std::fs::write(&tmp, bytes).is_ok()
        && std::fs::rename(&tmp, file).is_err()
    {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Lists `project`'s tests, reusing its last listing (kept in `cache`) while its assembly is
/// unchanged and listing a rebuilt assembly without building; `refresh` builds it first.
pub fn discover(
    project: &Path,
    framework: &str,
    cache: &Path,
    refresh: bool,
    cancel: &CancellationToken,
) -> IdeResult<DotnetTestDiscovery> {
    let key = cache_key(project, framework);
    let cached = read_cache(cache).remove(&key);
    let modified = cached.as_ref().and_then(|c| modified_ms(Path::new(&c.target_path)));
    match (plan(cached.as_ref(), modified, refresh), cached, modified) {
        (Plan::Cached, Some(cached), _) => {
            return Ok(DotnetTestDiscovery { target_path: cached.target_path, error: None, tests: cached.tests });
        }
        (Plan::List, Some(cached), Some(modified)) => {
            let assembly = Path::new(&cached.target_path);
            let tests = if cached.mtp { mtp_tests(assembly, cancel)? } else { vstest_tests(assembly, cancel)? };
            let target_path = cached.target_path.clone();
            update_cache(cache, key, Some(CachedDiscovery { modified_ms: modified, tests: tests.clone(), ..cached }));
            return Ok(DotnetTestDiscovery { target_path, error: None, tests });
        }
        _ => {}
    }
    let (found, mtp) = build_and_list(project, framework, cancel)?;
    let entry = match (&found.error, modified_ms(Path::new(&found.target_path))) {
        (None, Some(modified_ms)) => Some(CachedDiscovery {
            target_path: found.target_path.clone(),
            modified_ms,
            mtp,
            tests: found.tests.clone(),
        }),
        _ => None,
    };
    update_cache(cache, key, entry);
    Ok(found)
}

/// Builds `project` (Debug, `framework` or its first one) and lists the tests of its assembly;
/// also whether the assembly is a Microsoft.Testing.Platform application.
fn build_and_list(
    project: &Path,
    framework: &str,
    cancel: &CancellationToken,
) -> IdeResult<(DotnetTestDiscovery, bool)> {
    let dir = project.parent().ok_or_else(|| IdeError::invalid("Invalid .NET project path"))?;
    let mut build = dotnet(dir);
    build.arg("build").arg(project).args([
        "-nologo",
        "-p:Configuration=Debug",
        // With -getProperty, MSBuild only evaluates unless a target is named.
        "-t:Build",
        "-getProperty:TargetPath",
        "-getProperty:TargetFrameworks",
        "-getProperty:IsTestingPlatformApplication",
    ]);
    if !framework.is_empty() {
        build.arg(format!("-p:TargetFramework={framework}"));
    }
    let output = DOTNET.run(build, BUILD_TIMEOUT, Some(cancel))?;
    if !output.success {
        let error = Some(build_errors(&format!("{}\n{}", output.stdout, output.stderr)));
        return Ok((DotnetTestDiscovery { error, ..Default::default() }, false));
    }
    let json: Value = serde_json::from_str(output.stdout.trim())
        .map_err(|_| IdeError::invalid(format!("Unexpected dotnet build output: {}", output.stdout.trim())))?;
    let property = |name: &str| json["Properties"][name].as_str().unwrap_or_default().trim().to_owned();
    let target_path = property("TargetPath");
    if target_path.is_empty() {
        // A multi-targeting project has no TargetPath of its own: list its first framework's tests.
        let first = property("TargetFrameworks").split(';').map(str::trim).find(|f| !f.is_empty()).map(str::to_owned);
        return match first {
            Some(first) if framework.is_empty() => build_and_list(project, &first, cancel),
            _ => Err(IdeError::invalid("The project has no build output")),
        };
    }
    let mtp = property("IsTestingPlatformApplication").eq_ignore_ascii_case("true");
    let tests =
        if mtp { mtp_tests(Path::new(&target_path), cancel)? } else { vstest_tests(Path::new(&target_path), cancel)? };
    Ok((DotnetTestDiscovery { target_path, error: None, tests }, mtp))
}

/// The build's `error` lines (each once), or the end of its output when it printed none.
pub fn build_errors(output: &str) -> String {
    let mut errors: Vec<&str> = Vec::new();
    for line in output.lines().map(str::trim) {
        if (line.contains(": error ") || line.starts_with("error ")) && !errors.contains(&line) {
            errors.push(line);
        }
    }
    if errors.is_empty() {
        let lines: Vec<&str> = output.lines().filter(|l| !l.trim().is_empty()).collect();
        errors = lines[lines.len().saturating_sub(20)..].to_vec();
    }
    errors.truncate(20);
    errors.join("\n")
}

fn vstest_tests(assembly: &Path, cancel: &CancellationToken) -> IdeResult<Vec<DiscoveredTest>> {
    let dir = assembly.parent().ok_or_else(|| IdeError::invalid("Invalid test assembly path"))?;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let list = std::env::temp_dir().join(format!(
        "openidea-tests-{}-{}.txt",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut command = dotnet(dir);
    command
        .arg("vstest")
        .arg(assembly)
        .arg("--ListFullyQualifiedTests")
        .arg(format!("--ListTestsTargetPath:{}", list.display()));
    let output = DOTNET.run(command, LIST_TIMEOUT, Some(cancel));
    let names = std::fs::read_to_string(&list);
    let _ = std::fs::remove_file(&list);
    let output = output?;
    let names = names.map_err(|_| {
        IdeError::invalid(format!(
            "Test discovery failed: {}",
            build_errors(&format!("{}\n{}", output.stdout, output.stderr))
        ))
    })?;
    Ok(names.lines().filter_map(vstest_test).collect())
}

/// `Ns.Class+Nested.Method` or, for an NUnit case, `Ns.Class.Method(1, "a.b")`.
pub fn vstest_test(name: &str) -> Option<DiscoveredTest> {
    let name = name.trim();
    let head = &name[..name.find('(').unwrap_or(name.len())];
    let (class_name, method) = head.rsplit_once('.')?;
    if class_name.is_empty() || method.is_empty() {
        return None;
    }
    let case = name[class_name.len() + 1..].to_owned();
    Some(DiscoveredTest {
        class_name: class_name.to_owned(),
        method: method.to_owned(),
        case: (case != method).then_some(case),
        file: None,
        line: None,
    })
}

/// A test node of `testing/testUpdates/tests`.
pub fn mtp_test(node: &Value) -> Option<DiscoveredTest> {
    if node["node-type"].as_str() != Some("action") {
        return None;
    }
    let class_name = node["location.type"].as_str().filter(|s| !s.is_empty())?;
    let method = node["location.method"].as_str()?;
    let method = method[..method.find('(').unwrap_or(method.len())].trim();
    let display = node["display-name"].as_str().unwrap_or(method);
    let shown = display.strip_prefix(class_name).and_then(|s| s.strip_prefix('.')).unwrap_or(display);
    Some(DiscoveredTest {
        class_name: class_name.to_owned(),
        method: method.to_owned(),
        case: (shown != method).then(|| shown.to_owned()),
        file: node["location.file"].as_str().map(str::to_owned),
        line: node["location.line-start"].as_u64().map(|l| l as u32),
    })
}

fn mtp_tests(assembly: &Path, cancel: &CancellationToken) -> IdeResult<Vec<DiscoveredTest>> {
    let dir = assembly.parent().ok_or_else(|| IdeError::invalid("Invalid test assembly path"))?;
    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let mut command = dotnet(dir);
    command
        .arg(assembly)
        .args(["--server", "--client-host", "127.0.0.1", "--client-port", &port.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    ide_core::process::prepare(ide_core::process::own_group(&mut command));
    let mut child =
        command.spawn().map_err(|e| IdeError::unavailable(format!("could not run the test application: {e}")))?;
    let result = (|| {
        let deadline = Instant::now() + LIST_TIMEOUT;
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(e.into()),
            }
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if child.try_wait()?.is_some() {
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                return Err(IdeError::invalid(format!("The test application exited: {}", stderr.trim())));
            }
            if Instant::now() >= deadline {
                return Err(IdeError::unavailable("The test application did not respond in time"));
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(Duration::from_millis(200)))?;
        let mut rpc = Rpc { reader: BufReader::new(stream.try_clone()?), writer: stream, cancel, deadline };
        rpc.send(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "processId": std::process::id(),
            "clientInfo": {"name": "OpenIDEA", "version": "1"},
            "capabilities": {"testing": {"debuggerProvider": false}},
        }}))?;
        rpc.response(1, |_| {})?;
        let run_id = "00000000-0000-4000-8000-000000000001";
        rpc.send(&json!({"jsonrpc": "2.0", "id": 2, "method": "testing/discoverTests", "params": {"runId": run_id}}))?;
        let mut tests = Vec::new();
        rpc.response(2, |message| {
            if message["method"] == "testing/testUpdates/tests" && message["params"]["runId"] == run_id {
                let changes = message["params"]["changes"].as_array().into_iter().flatten();
                tests.extend(changes.filter_map(|change| mtp_test(&change["node"])));
            }
        })?;
        let _ = rpc.send(&json!({"jsonrpc": "2.0", "method": "exit", "params": {}}));
        Ok(tests)
    })();
    let exit = Instant::now() + Duration::from_secs(5);
    while child.try_wait().ok().flatten().is_none() && Instant::now() < exit && result.is_ok() {
        std::thread::sleep(Duration::from_millis(20));
    }
    ide_core::process::terminate_tree(&mut child, Duration::from_millis(20));
    result
}

/// JSON-RPC over `Content-Length` framing, as Microsoft.Testing.Platform's server mode speaks it.
struct Rpc<'a> {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    cancel: &'a CancellationToken,
    deadline: Instant,
}

impl Rpc<'_> {
    fn send(&mut self, message: &Value) -> IdeResult<()> {
        let body = message.to_string();
        write!(self.writer, "Content-Length: {}\r\n\r\n{body}", body.len())?;
        Ok(self.writer.flush()?)
    }

    /// Reads messages (handing each to `on_message`) until the response to request `id`.
    fn response(&mut self, id: u64, mut on_message: impl FnMut(&Value)) -> IdeResult<Value> {
        loop {
            let message = self.read()?;
            if message["id"].as_u64() == Some(id) && message.get("method").is_none() {
                if let Some(error) = message.get("error") {
                    return Err(IdeError::invalid(format!("Test discovery failed: {}", error["message"])));
                }
                return Ok(message);
            }
            on_message(&message);
        }
    }

    fn read(&mut self) -> IdeResult<Value> {
        let mut length = None;
        let mut line = String::new();
        loop {
            line.clear();
            self.retry(|reader| reader.read_line(&mut line))?;
            if line.is_empty() {
                return Err(IdeError::invalid("The test application closed the connection"));
            }
            let header = line.trim();
            if header.is_empty() && length.is_some() {
                break;
            }
            if let Some((name, value)) = header.split_once(':')
                && name.trim().eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse::<usize>().ok();
            }
        }
        let mut body = vec![0; length.unwrap_or_default()];
        let mut read = 0;
        while read < body.len() {
            let n = self.retry(|reader| reader.read(&mut body[read..]))?;
            if n == 0 {
                return Err(IdeError::invalid("The test application closed the connection"));
            }
            read += n;
        }
        serde_json::from_slice(&body).map_err(|e| IdeError::invalid(format!("Invalid test platform message: {e}")))
    }

    /// Repeats a read that timed out, until cancelled or past the deadline.
    fn retry<T>(&mut self, mut read: impl FnMut(&mut BufReader<TcpStream>) -> std::io::Result<T>) -> IdeResult<T> {
        loop {
            match read(&mut self.reader) {
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                other => return Ok(other?),
            }
            if self.cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if Instant::now() >= self.deadline {
                return Err(IdeError::unavailable("The test application did not respond in time"));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listing(modified_ms: u64) -> CachedDiscovery {
        CachedDiscovery {
            target_path: "/p/bin/Debug/net9.0/Shop.Tests.dll".into(),
            modified_ms,
            mtp: false,
            tests: vec![DiscoveredTest {
                class_name: "Shop.OrderTests".into(),
                method: "Totals".into(),
                ..Default::default()
            }],
        }
    }

    #[test]
    fn discovery_reuses_an_unchanged_assemblys_listing_and_relists_a_rebuilt_one() {
        assert_eq!(plan(Some(&listing(5)), Some(5), false), Plan::Cached);
        // A build wrote the assembly again: list it, no second build.
        assert_eq!(plan(Some(&listing(5)), Some(9), false), Plan::List);
        // Refresh, nothing listed yet, or the assembly is gone: build.
        assert_eq!(plan(Some(&listing(5)), Some(5), true), Plan::Build);
        assert_eq!(plan(None, None, false), Plan::Build);
        assert_eq!(plan(Some(&listing(5)), None, false), Plan::Build);
    }

    #[test]
    fn a_listing_survives_a_restart_while_its_assembly_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let assembly = dir.path().join("Shop.Tests.dll");
        std::fs::write(&assembly, b"MZ").unwrap();
        let cache = dir.path().join("cache").join("dotnet-tests.json");
        let project = dir.path().join("missing").join("Shop.Tests.csproj");
        let stored = CachedDiscovery {
            target_path: assembly.display().to_string(),
            modified_ms: modified_ms(&assembly).unwrap(),
            ..listing(0)
        };
        update_cache(&cache, cache_key(&project, ""), Some(stored.clone()));
        // No dotnet runs: the project doesn't even exist, only its listing does.
        let found = discover(&project, "", &cache, false, &CancellationToken::new()).unwrap();
        assert_eq!((found.target_path, found.error, found.tests), (stored.target_path, None, stored.tests));
        assert_eq!(read_cache(&cache).len(), 1);
    }

    #[test]
    fn vstest_names_keep_namespace_nested_class_and_cases() {
        let t = vstest_test("Shop.Orders.OrderTests+Nested.Inner").unwrap();
        assert_eq!(
            (t.class_name.as_str(), t.method.as_str(), t.case),
            ("Shop.Orders.OrderTests+Nested", "Inner", None)
        );
        let t = vstest_test(r#"Shop.Billing.InvoiceTests.Positive(1.5,"a.b")"#).unwrap();
        assert_eq!(t.class_name, "Shop.Billing.InvoiceTests");
        assert_eq!(t.method, "Positive");
        assert_eq!(t.case.as_deref(), Some(r#"Positive(1.5,"a.b")"#));
        assert!(vstest_test("Orphan").is_none());
        assert!(vstest_test("").is_none());
    }

    #[test]
    fn mtp_nodes_give_type_method_case_and_location() {
        let node = json!({"node-type": "action", "display-name": "Shop.Orders.OrderTests.Positive(n: 1)",
            "location.type": "Shop.Orders.OrderTests", "location.method": "Positive(System.Int32)",
            "location.file": "/src/T.cs", "location.line-start": 5});
        let t = mtp_test(&node).unwrap();
        assert_eq!(t.method, "Positive");
        assert_eq!(t.case.as_deref(), Some("Positive(n: 1)"));
        assert_eq!((t.file.as_deref(), t.line), (Some("/src/T.cs"), Some(5)));
        // MSTest names a test by its method alone.
        let plain = json!({"node-type": "action", "display-name": "Counts", "location.type": "A.B", "location.method": "Counts"});
        assert_eq!(mtp_test(&plain).unwrap().case, None);
        assert!(mtp_test(&json!({"node-type": "group", "location.type": "A"})).is_none());
    }

    #[test]
    fn build_errors_are_listed_once() {
        let out =
            "x.cs(1,2): error CS1002: ; expected [p.csproj]\nwarn\nx.cs(1,2): error CS1002: ; expected [p.csproj]\n";
        assert_eq!(build_errors(out), "x.cs(1,2): error CS1002: ; expected [p.csproj]");
        assert_eq!(build_errors("a\n\nb\n"), "a\nb");
    }
}
