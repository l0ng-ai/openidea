//! Memory footprint of everything OpenIDEA runs: the backend, its WebView helper
//! processes, language servers and the processes started by Run / Debug /
//! terminals.
//!
//! Per process the number is what the OS reports as the process's memory:
//! macOS `phys_footprint` (Activity Monitor's "Memory", `footprint -p`),
//! Linux PSS (`/proc/<pid>/smaps_rollup`, else RSS), Windows private bytes.
//! Process trees come from one [`ProcessTable`] snapshot per measurement.
//!
//! WebKit helpers on macOS are XPC services launched by launchd, not our
//! children. Their pids come from each `WKWebView` ([`webkit_process_ids`]):
//! exact per window, and also right for `tauri dev`, where the binary runs
//! under a terminal and responsibility-based matching cannot tell our helpers
//! from those of other apps started by that terminal. Responsibility
//! ([`responsible_webkit_helpers`]) is the fallback for a bundled app.

use ide_core::process::Ownership;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// One row of a process listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcEntry {
    pub pid: u32,
    pub ppid: u32,
    pub name: String,
}

#[derive(Default)]
struct Listing {
    entries: Vec<ProcEntry>,
    groups: HashMap<u32, u32>,
    threads: HashMap<u32, u32>,
}

/// A snapshot of the processes on the machine with their parent links.
#[derive(Clone, Debug, Default)]
pub struct ProcessTable {
    entries: HashMap<u32, ProcEntry>,
    children: HashMap<u32, Vec<u32>>,
    groups: HashMap<u32, u32>,
    threads: HashMap<u32, u32>,
}

impl ProcessTable {
    /// Every process the OS lists (empty where unsupported).
    pub fn snapshot() -> Self {
        let Listing { entries, groups, threads } = imp::list_processes();
        Self { groups, threads, ..Self::from_entries(entries) }
    }

    /// Process group ID from the snapshot, if the OS reported one.
    pub(crate) fn group(&self, pid: u32) -> Option<u32> {
        self.groups.get(&pid).copied()
    }

    #[cfg(test)]
    fn with_groups(mut self, groups: impl IntoIterator<Item = (u32, u32)>) -> Self {
        self.groups.extend(groups);
        self
    }

    /// Thread count recorded during a Windows process snapshot, if available.
    pub fn threads(&self, pid: u32) -> Option<u32> {
        self.threads.get(&pid).copied()
    }

    pub fn from_entries(entries: impl IntoIterator<Item = ProcEntry>) -> Self {
        let mut table = Self::default();
        for e in entries {
            if e.ppid != e.pid {
                table.children.entry(e.ppid).or_default().push(e.pid);
            }
            table.entries.insert(e.pid, e);
        }
        for kids in table.children.values_mut() {
            kids.sort_unstable();
        }
        table
    }

    pub fn get(&self, pid: u32) -> Option<&ProcEntry> {
        self.entries.get(&pid)
    }

    /// Every process in the snapshot, in arbitrary order.
    pub fn entries(&self) -> impl Iterator<Item = &ProcEntry> {
        self.entries.values()
    }

    /// Direct children of `pid`, ascending.
    pub fn children(&self, pid: u32) -> &[u32] {
        self.children.get(&pid).map(Vec::as_slice).unwrap_or_default()
    }

    /// `root` and all its descendants (empty if `root` is not running).
    pub fn tree(&self, root: u32) -> Vec<u32> {
        self.walk(root).0
    }

    fn walk(&self, root: u32) -> (Vec<u32>, HashSet<u32>) {
        if !self.entries.contains_key(&root) {
            return Default::default();
        }
        let mut out = vec![root];
        let mut seen = HashSet::from([root]);
        let mut level = 0;
        while level < out.len() {
            let next = out.len();
            for i in level..next {
                for &child in self.children(out[i]) {
                    if seen.insert(child) {
                        out.push(child);
                    }
                }
            }
            if next - level > 1 {
                out[next..].sort_unstable();
            }
            level = next;
        }
        (out, seen)
    }

    /// Root first, then descendants by level and pid, then detached members by pid.
    pub fn owned_tree(&self, owner: &Ownership) -> Vec<u32> {
        let root = owner.root();
        if matches!(owner, Ownership::Root { .. }) {
            return self.get(root).map(|e| e.pid).into_iter().collect();
        }
        let (mut tree, seen) = self.walk(root);
        if tree.is_empty() {
            return tree;
        }
        let mut detached: Vec<u32> = match owner {
            Ownership::Tree { .. } if self.group(root) == Some(root) => self
                .groups
                .iter()
                .filter_map(|(&pid, &group)| {
                    (group == root && !seen.contains(&pid) && self.entries.contains_key(&pid)).then_some(pid)
                })
                .collect(),
            Ownership::Job { members, .. } | Ownership::JobSubtree { members, .. } => {
                let members: HashSet<_> = members.iter().copied().collect();
                tree.retain(|pid| *pid == root || members.contains(pid));
                if matches!(owner, Ownership::JobSubtree { .. }) {
                    return tree;
                }
                members.difference(&seen).filter(|pid| self.entries.contains_key(pid)).copied().collect()
            }
            _ => return tree,
        };
        detached.sort_unstable();
        tree.extend(detached);
        tree
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MemoryCategory {
    /// The backend and its WebView processes.
    App,
    LanguageServer,
    /// Coding agents (Copilot, Claude Code, Codex, ACP agents…) and their tools/MCP children.
    Agent,
    /// Debug adapters, Run processes, terminal shells and other children.
    Process,
}

/// A process (tree) to attribute, e.g. a language server, agent or terminal and its children.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemoryRoot {
    pub pid: u32,
    pub category: MemoryCategory,
    pub label: String,
    pub detail: Option<String>,
    /// Count the root's descendants too.
    pub with_children: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// One process inside a multi-process [`ProcessMemory`] row: either the root
/// process's own footprint (`is_self = true`) or a descendant process.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProcessChild {
    pub pid: u32,
    pub label: String,
    /// Short, secret-safe context (e.g. `"MCP"`, crate name, script or subcommand).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub detail: Option<String>,
    pub bytes: Option<u64>,
    pub cpu_percent: Option<f32>,
    /// `true` for the row's own top process (showing its self CPU/memory);
    /// `false` for descendant processes.
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub is_self: bool,
}

/// Memory of one row of the breakdown.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemory {
    pub category: MemoryCategory,
    pub label: String,
    /// Project, task, run kind or similar.
    pub detail: Option<String>,
    /// The row's top process (the language server, agent, run or terminal shell).
    pub pid: u32,
    /// Number of processes counted in this row.
    pub processes: u32,
    pub bytes: Option<u64>,
    /// CPU use since the previous measurement, in percent of one core (Activity
    /// Monitor's "% CPU"); `None` on the first measurement of every process.
    pub cpu_percent: Option<f32>,
    /// Per-process breakdown when `processes > 1` (the root process itself plus
    /// its highest-usage descendants). Empty for single-process rows.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub children: Vec<ProcessChild>,
}

/// Maximum number of per-process entries included in [`ProcessMemory::children`].
const MAX_PROCESS_CHILDREN: usize = 12;
/// Descendants at or above this CPU percentage sort ahead of idle ones.
const ACTIVE_CHILD_CPU_PERCENT: f32 = 1.0;

/// Recognises WebView helpers that are our children (WebKitGTK, WebView2).
fn webview_helper_label(name: &str) -> Option<&'static str> {
    let name = name.trim_end_matches(".exe");
    match name {
        "WebKitWebProcess" => Some("Web content"),
        "WebKitNetworkProcess" => Some("Networking"),
        "WebKitGPUProcess" => Some("GPU"),
        "msedgewebview2" => Some("WebView2"),
        _ => None,
    }
}

/// Splits the processes of `self_pid` into rows. Each process is counted once:
/// the backend first, then `roots` in order (WebKit helpers, language servers,
/// agents, runs, terminals), then whatever else descends from the backend, grouped
/// by the backend's direct child and labelled with its process name.
pub fn attribute(
    table: &ProcessTable,
    self_pid: u32,
    roots: &[MemoryRoot],
    footprint: impl Fn(u32) -> Option<u64>,
    cpu: impl FnMut(u32) -> Option<f32>,
) -> Vec<ProcessMemory> {
    attribute_with_labels(table, self_pid, roots, footprint, cpu, |_, name| (name.to_owned(), None))
}

/// Like [`attribute`], using `describe(pid, fallback_name)` to produce safe
/// `(label, detail)` pairs for descendant processes inside multi-process rows.
pub fn attribute_with_labels(
    table: &ProcessTable,
    self_pid: u32,
    roots: &[MemoryRoot],
    footprint: impl Fn(u32) -> Option<u64>,
    mut cpu: impl FnMut(u32) -> Option<f32>,
    describe: impl Fn(u32, &str) -> (String, Option<String>),
) -> Vec<ProcessMemory> {
    let mut claimed = HashSet::from([self_pid]);
    let mut out = Vec::new();
    let mut push = |category, label: String, detail, pids: Vec<u32>| {
        let measured: Vec<(u32, Option<u64>, Option<f32>, bool)> =
            pids.iter().enumerate().map(|(i, &p)| (p, footprint(p), cpu(p), i == 0)).collect();
        let mut total_bytes: Option<u64> = None;
        let mut total_cpu: Option<f32> = None;
        for &(_, b, c, _) in &measured {
            if let Some(b) = b {
                total_bytes = Some(total_bytes.unwrap_or(0).saturating_add(b));
            }
            if let Some(c) = c {
                total_cpu = Some(total_cpu.unwrap_or(0.0) + c);
            }
        }
        let children = if measured.len() > 1 {
            let mut ranked = measured;
            ranked.sort_by(|a, b| {
                let a_active = a.2.unwrap_or(0.0) >= ACTIVE_CHILD_CPU_PERCENT;
                let b_active = b.2.unwrap_or(0.0) >= ACTIVE_CHILD_CPU_PERCENT;
                b_active
                    .cmp(&a_active)
                    .then_with(|| {
                        if a_active {
                            b.2.unwrap_or(0.0).total_cmp(&a.2.unwrap_or(0.0))
                        } else {
                            std::cmp::Ordering::Equal
                        }
                    })
                    .then_with(|| b.1.unwrap_or(0).cmp(&a.1.unwrap_or(0)))
                    .then_with(|| b.2.unwrap_or(0.0).total_cmp(&a.2.unwrap_or(0.0)))
                    .then_with(|| b.3.cmp(&a.3))
                    .then_with(|| a.0.cmp(&b.0))
            });
            if ranked.len() > MAX_PROCESS_CHILDREN {
                let self_pos = ranked.iter().position(|entry| entry.3);
                if let Some(pos) = self_pos
                    && pos >= MAX_PROCESS_CHILDREN
                {
                    let self_entry = ranked[pos];
                    ranked.truncate(MAX_PROCESS_CHILDREN - 1);
                    ranked.push(self_entry);
                } else {
                    ranked.truncate(MAX_PROCESS_CHILDREN);
                }
            }
            ranked
                .into_iter()
                .map(|(p, bytes, cpu_percent, is_self)| {
                    let raw_name = table.get(p).map(|e| e.name.as_str()).unwrap_or("");
                    let (child_label, child_detail) = if is_self {
                        let self_label = if raw_name.is_empty() { label.clone() } else { raw_name.to_owned() };
                        (self_label, None)
                    } else {
                        describe(p, raw_name)
                    };
                    ProcessChild { pid: p, label: child_label, detail: child_detail, bytes, cpu_percent, is_self }
                })
                .collect()
        } else {
            Vec::new()
        };
        out.push(ProcessMemory {
            category,
            label,
            detail,
            pid: pids[0],
            processes: pids.len() as u32,
            bytes: total_bytes,
            cpu_percent: total_cpu,
            children,
        });
    };
    push(MemoryCategory::App, "Backend".into(), None, vec![self_pid]);

    for r in roots {
        let pids = if r.with_children {
            table.tree(r.pid)
        } else if r.pid != 0 && (table.get(r.pid).is_some() || table.entries.is_empty()) {
            vec![r.pid]
        } else {
            Vec::new()
        };
        let pids: Vec<u32> = pids.into_iter().filter(|p| claimed.insert(*p)).collect();
        if !pids.is_empty() {
            push(r.category, r.label.clone(), r.detail.clone(), pids);
        }
    }

    for &child in table.children(self_pid) {
        let pids: Vec<u32> = table.tree(child).into_iter().filter(|p| claimed.insert(*p)).collect();
        if pids.is_empty() {
            continue;
        }
        let name = table.get(child).map(|e| e.name.clone()).unwrap_or_default();
        match webview_helper_label(&name) {
            Some(label) => push(MemoryCategory::App, label.into(), None, pids),
            None => push(MemoryCategory::Process, name, None, pids),
        }
    }
    out
}

/// Secret-safe `(label, detail)` for one descendant process inside OpenIDEA's tree,
/// enriched from its command line when the OS exposes it.
pub fn process_label(pid: u32, fallback_name: &str) -> (String, Option<String>) {
    match imp::command_args(pid) {
        Some(args) if !args.is_empty() => describe_argv(&args, fallback_name),
        _ => (fallback_name.to_owned(), None),
    }
}

fn file_basename(raw: &str) -> &str {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

fn strip_pkg_version(pkg: &str) -> &str {
    if let Some(rest) = pkg.strip_prefix('@') {
        if let Some(slash) = rest.find('/')
            && let Some(at) = rest[slash + 1..].find('@')
        {
            return &pkg[..1 + slash + 1 + at];
        }
        return pkg;
    }
    pkg.split('@').next().unwrap_or(pkg)
}

fn url_host(raw: &str) -> Option<&str> {
    let rest = raw.strip_prefix("https://").or_else(|| raw.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next()?;
    // Strip any `user:pass@` credentials before displaying the host.
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = host_port.split(':').next()?;
    let valid = !host.is_empty()
        && host.len() <= 64
        && (host.contains('.') || host.eq_ignore_ascii_case("localhost"))
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.');
    valid.then_some(host)
}

fn is_safe_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && !s.starts_with('-')
        && !s.contains("..")
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@' | b'/'))
}

fn is_plain_subcommand(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 24
        && s.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn describe_npm_exec<'a>(tokens: impl IntoIterator<Item = &'a str>) -> Option<(String, Option<String>)> {
    let mut it = tokens.into_iter().peekable();
    while let Some(tok) = it.next() {
        if tok == "--package" || tok == "-p" {
            let _ = it.next();
            continue;
        }
        if tok.starts_with('-') {
            continue;
        }
        let pkg = strip_pkg_version(tok);
        if !is_safe_token(pkg) {
            return None;
        }
        if pkg == "mcp-remote"
            && let Some(host) = it.next().and_then(url_host)
        {
            return Some(("npm exec".into(), Some(format!("mcp-remote · {host}"))));
        }
        return Some(("npm exec".into(), Some(pkg.to_owned())));
    }
    None
}

/// Extracts a short, secret-safe `(label, detail)` from a process's argv.
/// Never surfaces raw flags, OAuth JSON, query strings, inline code or file paths.
pub(crate) fn describe_argv(argv: &[String], fallback_name: &str) -> (String, Option<String>) {
    let Some(first) = argv.first().map(String::as_str).filter(|s| !s.is_empty()) else {
        return (fallback_name.to_owned(), None);
    };

    // Node/npm rewrites `process.title` (argv[0]) to `"npm exec <pkg> ..."`.
    if let Some(rest) = first.strip_prefix("npm exec ")
        && let Some(described) = describe_npm_exec(rest.split_whitespace())
    {
        return described;
    }
    if let Some(rest) = first.strip_prefix("npx ")
        && let Some(described) = describe_npm_exec(rest.split_whitespace())
    {
        return described;
    }

    let exe = file_basename(first);
    let display_exe = if fallback_name.is_empty() { exe } else { fallback_name };
    let exe_lower = exe.trim_end_matches(".exe").to_ascii_lowercase();
    let rest = &argv[1..];

    if matches!(exe_lower.as_str(), "openidea" | "openidea-server" | "openidea_dogfood")
        && rest.iter().any(|a| a == "--mcp-stdio")
    {
        return ("openidea".into(), Some("MCP".into()));
    }

    if exe_lower == "rustc" {
        let mut i = 0;
        while i < rest.len() {
            let arg = rest[i].as_str();
            let crate_name = arg
                .strip_prefix("--crate-name=")
                .or_else(|| (arg == "--crate-name").then(|| rest.get(i + 1).map(String::as_str)).flatten());
            if let Some(name) = crate_name
                && is_safe_token(name)
                && !name.contains('/')
            {
                return (display_exe.to_owned(), Some(name.to_owned()));
            }
            i += 1;
        }
        return (display_exe.to_owned(), None);
    }

    if matches!(exe_lower.as_str(), "java" | "javaw") {
        let mut i = 0;
        while i < rest.len() {
            let arg = rest[i].as_str();
            if arg == "-jar" {
                if let Some(jar) = rest.get(i + 1).map(|p| file_basename(p))
                    && !jar.is_empty()
                    && jar.len() <= 64
                {
                    return (display_exe.to_owned(), Some(jar.to_owned()));
                }
                break;
            }
            if matches!(
                arg,
                "-cp" | "-classpath" | "-p" | "--module-path" | "-m" | "--module" | "--add-opens" | "--add-exports"
            ) {
                i += 2;
                continue;
            }
            if arg.starts_with('-') || arg.starts_with('@') {
                i += 1;
                continue;
            }
            if arg.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'$')) {
                let short = if arg.len() > 32 { arg.rsplit('.').next().unwrap_or(arg) } else { arg };
                if !short.is_empty() && short.len() <= 48 {
                    return (display_exe.to_owned(), Some(short.to_owned()));
                }
            }
            break;
        }
        return (display_exe.to_owned(), None);
    }

    let is_python = exe_lower == "python" || exe_lower == "python3" || exe_lower.starts_with("python3.");
    let is_js_runtime = matches!(exe_lower.as_str(), "node" | "nodejs" | "bun" | "deno");
    if is_js_runtime || is_python || matches!(exe_lower.as_str(), "ruby" | "perl" | "php") {
        let mut i = 0;
        while i < rest.len() {
            let arg = rest[i].as_str();
            if matches!(arg, "-e" | "--eval" | "-c" | "-p" | "--print") {
                return (display_exe.to_owned(), None);
            }
            if is_python && arg == "-m" {
                if let Some(module) = rest.get(i + 1).map(String::as_str)
                    && is_safe_token(module)
                    && !module.contains('/')
                {
                    return (display_exe.to_owned(), Some(module.to_owned()));
                }
                return (display_exe.to_owned(), None);
            }
            if matches!(arg, "-r" | "--require" | "--import" | "--loader" | "--conditions" | "--env-file" | "-C") {
                i += 2;
                continue;
            }
            if arg.starts_with('-') {
                i += 1;
                continue;
            }
            if matches!(exe_lower.as_str(), "bun" | "deno") && matches!(arg, "run" | "x" | "exec") {
                i += 1;
                continue;
            }
            if matches!(exe_lower.as_str(), "bun" | "deno") && arg == "eval" {
                return (display_exe.to_owned(), None);
            }
            let script = file_basename(arg);
            if script.is_empty() || script == "-" {
                return (display_exe.to_owned(), None);
            }
            if script == "mcp-remote" {
                let host = rest.get(i + 1).and_then(|u| url_host(u)).map(str::to_owned);
                return ("mcp-remote".into(), host);
            }
            if script.len() <= 48 && !script.contains('=') {
                return (display_exe.to_owned(), Some(script.to_owned()));
            }
            break;
        }
        return (display_exe.to_owned(), None);
    }

    if exe_lower == "npx" {
        if let Some(described) = describe_npm_exec(rest.iter().map(String::as_str)) {
            return described;
        }
        return (display_exe.to_owned(), None);
    }

    if matches!(
        exe_lower.as_str(),
        "cargo"
            | "git"
            | "mise"
            | "cua-driver"
            | "npm"
            | "pnpm"
            | "yarn"
            | "go"
            | "dotnet"
            | "uv"
            | "docker"
            | "kubectl"
            | "gh"
    ) {
        let mut i = 0;
        while i < rest.len() {
            let arg = rest[i].as_str();
            if exe_lower == "git"
                && matches!(arg, "-c" | "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--config-env")
            {
                i += 2;
                continue;
            }
            if exe_lower == "cargo" && (arg.starts_with('+') || matches!(arg, "-Z" | "--manifest-path" | "--color")) {
                i += if arg.starts_with('+') { 1 } else { 2 };
                continue;
            }
            if arg.starts_with('-') {
                i += 1;
                continue;
            }
            if exe_lower == "npm"
                && arg == "exec"
                && let Some(described) = describe_npm_exec(rest[i + 1..].iter().map(String::as_str))
            {
                return described;
            }
            if is_plain_subcommand(arg) {
                return (display_exe.to_owned(), Some(arg.to_owned()));
            }
            break;
        }
    }

    (display_exe.to_owned(), None)
}

#[cfg(any(target_os = "macos", test))]
fn parse_procargs2(data: &[u8]) -> Option<Vec<String>> {
    if data.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes(data[..4].try_into().ok()?);
    if argc <= 0 {
        return None;
    }
    let limit = (argc as usize).min(16);
    let mut pos = 4;
    // Skip exec_path up to the first NUL, then any alignment NUL padding.
    pos += data[pos..].iter().position(|&b| b == 0)?;
    while pos < data.len() && data[pos] == 0 {
        pos += 1;
    }
    let mut args = Vec::with_capacity(limit);
    for _ in 0..limit {
        if pos >= data.len() {
            break;
        }
        let end = data[pos..].iter().position(|&b| b == 0).map_or(data.len(), |n| pos + n);
        args.push(String::from_utf8_lossy(&data[pos..end]).into_owned());
        pos = end.saturating_add(1);
    }
    (!args.is_empty()).then_some(args)
}

/// Resource counters for one process, excluding its children.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProcessCounters {
    /// Resident memory in bytes, or None when the OS cannot report it.
    pub resident_bytes: Option<u64>,
    /// Number of threads, or None when unavailable.
    pub threads: Option<u32>,
}

/// Windows uses the caller's snapshot for process membership and thread counts.
/// Other systems query the process directly.
pub fn process_counters(pid: u32, table: Option<&ProcessTable>) -> ProcessCounters {
    imp::process_counters(pid, table)
}

/// Path of the running executable, if the OS permits reading it.
pub fn exe_path(pid: u32) -> Option<PathBuf> {
    imp::exe_path(pid)
}

/// CPU load per process from the change of its CPU time between measurements.
#[derive(Debug, Default)]
pub struct CpuSampler {
    last: HashMap<u32, CpuSample>,
}

#[derive(Clone, Copy, Debug)]
struct CpuSample {
    time: Duration,
    at: Instant,
    percent: Option<f32>,
}

/// Shorter gaps (several windows polling at once) keep the previous value
/// instead of measuring over a few milliseconds.
const MIN_CPU_INTERVAL: Duration = Duration::from_millis(500);

impl CpuSampler {
    /// Percent of one core used by `pid` since its previous sample.
    pub fn percent(&mut self, pid: u32) -> Option<f32> {
        self.record(pid, cpu_time(pid)?, Instant::now())
    }

    /// Compute usage from a CPU reading at a shared sampling instant.
    pub fn record(&mut self, pid: u32, time: Duration, at: Instant) -> Option<f32> {
        let percent = match self.last.get(&pid) {
            Some(prev) if at.duration_since(prev.at) < MIN_CPU_INTERVAL => return prev.percent,
            // A reused pid restarts its CPU time.
            Some(prev) if time >= prev.time => {
                Some((time - prev.time).as_secs_f32() / at.duration_since(prev.at).as_secs_f32() * 100.0)
            }
            _ => None,
        };
        self.last.insert(pid, CpuSample { time, at, percent });
        percent
    }

    /// Forget processes outside this series even if the OS still lists them.
    pub fn retain_pids(&mut self, pids: &[u32]) {
        self.last.retain(|pid, _| pids.contains(pid));
    }

    /// Forgets processes that are no longer listed.
    pub fn retain(&mut self, table: &ProcessTable) {
        if !table.entries.is_empty() {
            self.last.retain(|pid, _| table.get(*pid).is_some());
        }
    }
}

/// CPU time (user + system) `pid` has used so far.
pub fn cpu_time(pid: u32) -> Option<Duration> {
    imp::cpu_time(pid)
}

/// Ends `pid` and every process it started, children first: a polite request
/// (`SIGTERM`), then a forced kill after `grace` for whatever is still running.
/// Refuses (returns false) unless `pid` descends from `self_pid`.
pub fn end_process_tree(self_pid: u32, pid: u32, grace: Duration) -> bool {
    let table = ProcessTable::snapshot();
    if pid == self_pid || !table.tree(self_pid).contains(&pid) {
        return false;
    }
    let pids: Vec<u32> = table.tree(pid).into_iter().rev().collect();
    for &p in &pids {
        imp::terminate(p, false);
    }
    let deadline = Instant::now() + grace;
    loop {
        let now = ProcessTable::snapshot();
        let left: Vec<u32> = pids.iter().copied().filter(|p| now.get(*p).is_some()).collect();
        if left.is_empty() {
            return true;
        }
        if Instant::now() >= deadline {
            for p in left {
                imp::terminate(p, true);
            }
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Bytes the OS attributes to `pid` (see the module docs); `None` when the
/// process is gone or not readable.
pub fn footprint_bytes(pid: u32) -> Option<u64> {
    imp::footprint_bytes(pid)
}

/// Fast O(1) resident memory estimate for scanning many external processes
/// without walking every mapping (`/proc/<pid>/statm` on Linux).
pub fn fast_resident_bytes(pid: u32) -> Option<u64> {
    imp::fast_resident_bytes(pid)
}

/// Processes serving one `WKWebView` (0 = none / unknown).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WebKitPids {
    pub web_content: u32,
    pub gpu: u32,
    pub networking: u32,
}

/// Asks a `WKWebView` for its WebContent, GPU and Networking process ids
/// (`_webProcessIdentifier` & co., WebKit SPI that Safari's tooling uses).
/// Selectors the running WebKit lacks yield 0.
///
/// # Safety
/// `webview` must be a live `WKWebView*`, and this must run on the main thread.
#[cfg(target_os = "macos")]
pub unsafe fn webkit_process_ids(webview: *mut std::ffi::c_void) -> WebKitPids {
    // SAFETY: forwarded from the caller.
    unsafe { imp::webkit_process_ids(webview) }
}

/// Fallback when the WebView cannot be asked: WebKit helpers whose
/// "responsible process" is us. Only meaningful when we are our own
/// responsible process (a bundled app), not under a terminal in `tauri dev`.
/// Returns `(pid, label)` pairs.
pub fn responsible_webkit_helpers(table: &ProcessTable, self_pid: u32) -> Vec<(u32, &'static str)> {
    let Some(responsible) = imp::responsible_pid(self_pid) else { return Vec::new() };
    if responsible != self_pid {
        return Vec::new();
    }
    let mut out: Vec<(u32, &'static str)> = table
        .entries
        .values()
        .filter_map(|e| {
            let label = match e.name.as_str() {
                n if n.starts_with("com.apple.WebKit.WebContent") => "Web content",
                n if n.starts_with("com.apple.WebKit.GPU") => "GPU",
                n if n.starts_with("com.apple.WebKit.Networking") => "Networking",
                _ => return None,
            };
            (imp::responsible_pid(e.pid) == Some(self_pid)).then_some((e.pid, label))
        })
        .collect();
    out.sort_unstable();
    out
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
mod imp {
    use super::{Listing, ProcEntry, WebKitPids};
    use std::ffi::{c_char, c_void};

    const PROC_PIDTBSDINFO: i32 = 3;
    const PROC_PIDTASKINFO: i32 = 4;
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;

    /// Layout of proc_taskinfo in `<sys/proc_info.h>`.
    #[repr(C)]
    #[derive(Default)]
    struct ProcTaskInfo {
        sizes_and_times: [u64; 6],
        policy_through_csw: [i32; 9],
        threadnum: i32,
        numrunning: i32,
        priority: i32,
    }

    const RUSAGE_INFO_V4: i32 = 4;
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;
    const MAX_PROCARGS_BYTES: usize = 256 * 1024;
    /// Index of `ri_phys_footprint` in `rusage_info_v4` read as u64 words
    /// (16-byte uuid, then user/system time, idle/interrupt wakeups, pageins,
    /// wired size, resident size).
    const PHYS_FOOTPRINT_WORD: usize = 9;
    const RESIDENT_SIZE_WORD: usize = 8;

    /// `struct proc_bsdinfo` from `<sys/proc_info.h>` (pbi_ppid is word 4).
    #[repr(C)]
    struct ProcBsdInfo {
        flags_to_svgid: [u32; 12],
        comm: [u8; 16],
        name: [u8; 32],
        rest: [u32; 5],
        nice: i32,
        start_tvsec: u64,
        start_tvusec: u64,
    }

    unsafe extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut c_void, size: u32) -> i32;
        fn proc_listallpids(buffer: *mut c_void, size: i32) -> i32;
        fn proc_pidinfo(pid: i32, flavor: i32, arg: u64, buffer: *mut c_void, size: i32) -> i32;
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut c_void) -> i32;
        fn sysctl(
            name: *const i32,
            namelen: u32,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *const c_void,
            newlen: usize,
        ) -> i32;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
        fn kill(pid: i32, signal: i32) -> i32;
    }

    #[repr(C)]
    #[derive(Default)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_msgSend();
        fn sel_registerName(name: *const c_char) -> *const c_void;
    }

    /// `RTLD_DEFAULT` on Darwin.
    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

    fn c_name(bytes: &[u8]) -> String {
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..end]).into_owned()
    }

    pub(super) fn list_processes() -> Listing {
        // SAFETY: a null buffer asks for the number of pids.
        let n = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        if n <= 0 {
            return Listing::default();
        }
        let mut pids = vec![0i32; n as usize + 64];
        let bytes = (pids.len() * std::mem::size_of::<i32>()) as i32;
        // SAFETY: `pids` is a writable buffer of `bytes` bytes.
        let n = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(n.max(0) as usize);
        let size = std::mem::size_of::<ProcBsdInfo>() as i32;
        let mut groups = super::HashMap::new();
        let entries = pids
            .into_iter()
            .filter(|&p| p > 0)
            .filter_map(|pid| {
                // SAFETY: an all-zero proc_bsdinfo is a valid value of this plain C struct.
                let mut info: ProcBsdInfo = unsafe { std::mem::zeroed() };
                // SAFETY: `info` is a writable buffer of `size` bytes for PROC_PIDTBSDINFO.
                let got =
                    unsafe { proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, (&mut info as *mut ProcBsdInfo).cast(), size) };
                (got == size).then(|| {
                    groups.insert(pid as u32, info.rest[1]); // pbi_pgid
                    let name = c_name(&info.name);
                    ProcEntry {
                        pid: pid as u32,
                        ppid: info.flags_to_svgid[4],
                        name: if name.is_empty() { c_name(&info.comm) } else { name },
                    }
                })
            })
            .collect();
        Listing { entries, groups, ..Listing::default() }
    }

    fn rusage(pid: u32) -> Option<[u64; 64]> {
        let mut info = [0u64; 64];
        // SAFETY: `info` (512 bytes) is larger than `rusage_info_v4`.
        let rc = unsafe { proc_pid_rusage(pid as i32, RUSAGE_INFO_V4, info.as_mut_ptr().cast()) };
        (rc == 0).then_some(info)
    }

    pub fn footprint_bytes(pid: u32) -> Option<u64> {
        Some(rusage(pid)?[PHYS_FOOTPRINT_WORD])
    }

    pub fn process_counters(pid: u32, _table: Option<&super::ProcessTable>) -> super::ProcessCounters {
        let mut info = ProcTaskInfo::default();
        let size = std::mem::size_of::<ProcTaskInfo>() as i32;
        // SAFETY: info is a writable proc_taskinfo with the exact size passed to proc_pidinfo.
        let got = unsafe { proc_pidinfo(pid as i32, PROC_PIDTASKINFO, 0, (&raw mut info).cast(), size) };
        super::ProcessCounters {
            resident_bytes: rusage(pid).map(|usage| usage[RESIDENT_SIZE_WORD]),
            threads: (got == size).then_some(info.threadnum).and_then(|n| n.try_into().ok()),
        }
    }

    pub fn exe_path(pid: u32) -> Option<super::PathBuf> {
        use std::os::unix::ffi::OsStringExt;
        let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
        // SAFETY: buf has the full capacity required by proc_pidpath.
        let n = unsafe { proc_pidpath(pid.try_into().ok()?, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if n <= 0 {
            return None;
        }
        buf.truncate(n as usize);
        Some(std::ffi::OsString::from_vec(buf).into())
    }

    pub fn fast_resident_bytes(pid: u32) -> Option<u64> {
        footprint_bytes(pid)
    }

    /// `ri_user_time + ri_system_time` (words 2 and 3), in Mach absolute time units.
    pub fn cpu_time(pid: u32) -> Option<std::time::Duration> {
        static TIMEBASE: std::sync::OnceLock<(u64, u64)> = std::sync::OnceLock::new();
        let &(numer, denom) = TIMEBASE.get_or_init(|| {
            let mut tb = MachTimebaseInfo::default();
            // SAFETY: `tb` is a writable mach_timebase_info_data_t.
            let ok = unsafe { mach_timebase_info(&mut tb) } == 0 && tb.denom != 0;
            if ok { (tb.numer as u64, tb.denom as u64) } else { (1, 1) }
        });
        let info = rusage(pid)?;
        let ticks = info[2].saturating_add(info[3]);
        Some(std::time::Duration::from_nanos((ticks as u128 * numer as u128 / denom as u128) as u64))
    }

    pub fn terminate(pid: u32, force: bool) {
        // SAFETY: plain syscall.
        unsafe { kill(pid as i32, if force { 9 } else { 15 }) };
    }

    /// Reads the leading argv strings of `pid` via `KERN_PROCARGS2` without spawning a subprocess.
    pub fn command_args(pid: u32) -> Option<Vec<String>> {
        let mib = [CTL_KERN, KERN_PROCARGS2, i32::try_from(pid).ok()?];
        let mut size = 0usize;
        // SAFETY: querying the required buffer size with a null output pointer.
        if unsafe { sysctl(mib.as_ptr(), 3, std::ptr::null_mut(), &mut size, std::ptr::null(), 0) } != 0
            || !(4..=MAX_PROCARGS_BYTES).contains(&size)
        {
            return None;
        }
        let mut buf = vec![0u8; size];
        // SAFETY: `buf` is a writable buffer of `size` bytes.
        if unsafe { sysctl(mib.as_ptr(), 3, buf.as_mut_ptr().cast(), &mut size, std::ptr::null(), 0) } != 0 {
            return None;
        }
        buf.truncate(size);
        super::parse_procargs2(&buf)
    }

    /// `responsibility_get_pid_responsible_for_pid` (libsystem SPI used by
    /// Activity Monitor), looked up at run time so a missing symbol only
    /// disables the fallback.
    pub fn responsible_pid(pid: u32) -> Option<u32> {
        type F = unsafe extern "C" fn(i32) -> i32;
        static FN: std::sync::OnceLock<Option<F>> = std::sync::OnceLock::new();
        let f = FN.get_or_init(|| {
            // SAFETY: dlsym with RTLD_DEFAULT and a NUL-terminated name.
            let p = unsafe { dlsym(RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr()) };
            // SAFETY: the symbol has this C signature (pid_t -> pid_t).
            (!p.is_null()).then(|| unsafe { std::mem::transmute::<*mut c_void, F>(p) })
        });
        // SAFETY: plain C call taking and returning a pid.
        let r = unsafe { (*f)?(pid as i32) };
        (r > 0).then_some(r as u32)
    }

    pub unsafe fn webkit_process_ids(webview: *mut c_void) -> WebKitPids {
        if webview.is_null() {
            return WebKitPids::default();
        }
        type Responds = unsafe extern "C" fn(*mut c_void, *const c_void, *const c_void) -> bool;
        type GetPid = unsafe extern "C" fn(*mut c_void, *const c_void) -> i32;
        // SAFETY: objc_msgSend must be called through a cast to the method's signature.
        let responds: Responds = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        // SAFETY: as above.
        let get_pid: GetPid = unsafe { std::mem::transmute(objc_msgSend as unsafe extern "C" fn()) };
        let query = |name: &std::ffi::CStr| -> u32 {
            // SAFETY: NUL-terminated selector names; `webview` is a live object
            // (caller contract) and the selector is only sent when implemented.
            unsafe {
                let responds_sel = sel_registerName(c"respondsToSelector:".as_ptr());
                let sel = sel_registerName(name.as_ptr());
                if !responds(webview, responds_sel, sel) {
                    return 0;
                }
                get_pid(webview, sel).max(0) as u32
            }
        };
        WebKitPids {
            web_content: query(c"_webProcessIdentifier"),
            gpu: query(c"_gpuProcessIdentifier"),
            networking: query(c"_networkProcessIdentifier"),
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::{Listing, ProcEntry};

    /// `/proc/<pid>/stat`: `pid (comm) state ppid pgrp …`; comm may contain spaces and parens.
    fn parse_stat(pid: u32, text: &str) -> Option<(ProcEntry, u32)> {
        let open = text.find('(')?;
        let close = text.rfind(')')?;
        let name = text.get(open + 1..close)?.to_owned();
        let mut rest = text.get(close + 1..)?.split_whitespace();
        rest.next()?; // state
        let ppid = rest.next()?.parse().ok()?;
        let group = rest.next()?.parse().ok()?;
        Some((ProcEntry { pid, ppid, name }, group))
    }

    pub(super) fn list_processes() -> Listing {
        let Ok(dir) = std::fs::read_dir("/proc") else { return Listing::default() };
        let mut groups = super::HashMap::new();
        let entries = dir
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
            .filter_map(|pid| {
                let (entry, group) = parse_stat(pid, &std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)?;
                groups.insert(pid, group);
                Some(entry)
            })
            .collect();
        Listing { entries, groups, ..Listing::default() }
    }

    fn status_threads(text: &str) -> Option<u32> {
        text.lines().find_map(|line| line.strip_prefix("Threads:"))?.trim().parse().ok()
    }

    pub fn process_counters(pid: u32, _table: Option<&super::ProcessTable>) -> super::ProcessCounters {
        let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) else { return Default::default() };
        super::ProcessCounters { resident_bytes: kb_field(&status, "VmRSS:"), threads: status_threads(&status) }
    }

    pub fn exe_path(pid: u32) -> Option<super::PathBuf> {
        std::fs::read_link(format!("/proc/{pid}/exe")).ok()
    }

    fn kb_field(text: &str, key: &str) -> Option<u64> {
        let line = text.lines().find(|l| l.starts_with(key))?;
        let kb: u64 = line[key.len()..].split_whitespace().next()?.parse().ok()?;
        Some(kb * 1024)
    }

    pub fn footprint_bytes(pid: u32) -> Option<u64> {
        if let Ok(text) = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup"))
            && let Some(pss) = kb_field(&text, "Pss:")
        {
            return Some(pss);
        }
        kb_field(&std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?, "VmRSS:")
    }

    pub fn fast_resident_bytes(pid: u32) -> Option<u64> {
        kb_field(&std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?, "VmRSS:")
    }

    pub fn responsible_pid(_pid: u32) -> Option<u32> {
        None
    }

    unsafe extern "C" {
        fn sysconf(name: i32) -> i64;
        fn kill(pid: i32, signal: i32) -> i32;
    }
    const SC_CLK_TCK: i32 = 2;

    /// `utime + stime` of `/proc/<pid>/stat` (fields 14 and 15, in clock ticks).
    fn stat_ticks(text: &str) -> Option<u64> {
        let mut rest = text.get(text.rfind(')')? + 1..)?.split_whitespace().skip(11);
        Some(rest.next()?.parse::<u64>().ok()? + rest.next()?.parse::<u64>().ok()?)
    }

    pub fn cpu_time(pid: u32) -> Option<std::time::Duration> {
        static HZ: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
        // SAFETY: plain libc call.
        let hz =
            *HZ.get_or_init(|| u64::try_from(unsafe { sysconf(SC_CLK_TCK) }).ok().filter(|&h| h > 0).unwrap_or(100));
        let ticks = stat_ticks(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)?;
        Some(std::time::Duration::from_nanos(ticks * 1_000_000_000 / hz))
    }

    pub fn terminate(pid: u32, force: bool) {
        // SAFETY: plain syscall.
        unsafe { kill(pid as i32, if force { 9 } else { 15 }) };
    }

    /// Reads the leading argv strings of `pid` from `/proc/<pid>/cmdline`.
    pub fn command_args(pid: u32) -> Option<Vec<String>> {
        use std::io::Read;
        let file = std::fs::File::open(format!("/proc/{pid}/cmdline")).ok()?;
        let mut buf = Vec::new();
        file.take(16 * 1024).read_to_end(&mut buf).ok()?;
        let args: Vec<String> = buf
            .split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .take(16)
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect();
        (!args.is_empty()).then_some(args)
    }

    #[cfg(test)]
    #[test]
    fn status_threads_parses_the_threads_line() {
        assert_eq!(status_threads("Name:\tThreads: 9\nThreads:\t17\nVmRSS: 100 kB\n"), Some(17));
    }

    #[cfg(test)]
    #[test]
    fn status_without_threads_is_none() {
        assert_eq!(status_threads("VmRSS: 100 kB\n"), None);
        assert_eq!(status_threads("Threads:\tunknown\n"), None);
    }

    #[cfg(test)]
    #[test]
    fn reads_cpu_ticks_from_stat() {
        let text = "7 (a (b) c) S 3 7 7 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 1 0";
        assert_eq!(stat_ticks(text), Some(300));
    }

    #[cfg(test)]
    #[test]
    fn parses_stat_with_parens_in_name() {
        let (e, _) = parse_stat(7, "7 (a (b) c) S 3 7 7 0").unwrap();
        assert_eq!((e.ppid, e.name.as_str()), (3, "a (b) c"));
    }

    #[cfg(test)]
    #[test]
    fn parse_stat_reads_the_group() {
        let (_, group) = parse_stat(7, "7 (a (b) c) S 3 5 9 0").unwrap();
        assert_eq!(group, 5);
    }
}

#[cfg(any(windows, test))]
fn windows_process_counters(
    pid: u32,
    table: Option<&ProcessTable>,
    working_set: impl FnOnce() -> Option<u64>,
) -> ProcessCounters {
    // OpenProcess can still open a terminated process while another handle keeps it alive.
    if table.is_some_and(|t| t.get(pid).is_none()) {
        return ProcessCounters::default();
    }
    ProcessCounters { resident_bytes: working_set(), threads: table.and_then(|t| t.threads(pid)) }
}

#[cfg(windows)]
#[allow(non_snake_case, unsafe_code)]
mod imp {
    use super::{Listing, ProcEntry};
    use std::ffi::c_void;

    const TH32CS_SNAPPROCESS: u32 = 0x2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;

    #[repr(C)]
    struct ProcessEntry32W {
        dwSize: u32,
        cntUsage: u32,
        th32ProcessID: u32,
        th32DefaultHeapID: usize,
        th32ModuleID: u32,
        cntThreads: u32,
        th32ParentProcessID: u32,
        pcPriClassBase: i32,
        dwFlags: u32,
        szExeFile: [u16; 260],
    }

    /// `PROCESS_MEMORY_COUNTERS_EX`.
    #[repr(C)]
    #[derive(Default)]
    struct ProcessMemoryCountersEx {
        cb: u32,
        PageFaultCount: u32,
        PeakWorkingSetSize: usize,
        WorkingSetSize: usize,
        QuotaPeakPagedPoolUsage: usize,
        QuotaPagedPoolUsage: usize,
        QuotaPeakNonPagedPoolUsage: usize,
        QuotaNonPagedPoolUsage: usize,
        PagefileUsage: usize,
        PeakPagefileUsage: usize,
        PrivateUsage: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(process: *mut c_void, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        fn K32GetProcessMemoryInfo(process: *mut c_void, counters: *mut c_void, cb: u32) -> i32;
        fn GetProcessTimes(
            process: *mut c_void,
            creation: *mut u64,
            exit: *mut u64,
            kernel: *mut u64,
            user: *mut u64,
        ) -> i32;
        fn TerminateProcess(process: *mut c_void, code: u32) -> i32;
    }

    const PROCESS_TERMINATE: u32 = 0x1;

    pub(super) fn list_processes() -> Listing {
        // SAFETY: plain Win32 call; the handle is closed below.
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return Listing::default();
        }
        let mut out = Listing::default();
        // SAFETY: an all-zero PROCESSENTRY32W is valid; dwSize is set before use.
        let mut e: ProcessEntry32W = unsafe { std::mem::zeroed() };
        e.dwSize = std::mem::size_of::<ProcessEntry32W>() as u32;
        // SAFETY: `snap` is a valid snapshot and `e` a writable entry with dwSize set.
        let mut ok = unsafe { Process32FirstW(snap, &mut e) };
        while ok != 0 {
            out.threads.insert(e.th32ProcessID, e.cntThreads);
            let end = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            out.entries.push(ProcEntry {
                pid: e.th32ProcessID,
                ppid: e.th32ParentProcessID,
                name: String::from_utf16_lossy(&e.szExeFile[..end]),
            });
            // SAFETY: as above.
            ok = unsafe { Process32NextW(snap, &mut e) };
        }
        // SAFETY: `snap` was returned by CreateToolhelp32Snapshot.
        unsafe { CloseHandle(snap) };
        out
    }

    fn memory_info(pid: u32) -> Option<ProcessMemoryCountersEx> {
        // SAFETY: plain Win32 call; the handle is closed below.
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() {
            return None;
        }
        let mut c =
            ProcessMemoryCountersEx { cb: std::mem::size_of::<ProcessMemoryCountersEx>() as u32, ..Default::default() };
        // SAFETY: `h` is a process handle and `c` a writable counters struct with `cb` set.
        let ok = unsafe { K32GetProcessMemoryInfo(h, (&raw mut c).cast(), c.cb) };
        // SAFETY: `h` came from OpenProcess.
        unsafe { CloseHandle(h) };
        (ok != 0).then_some(c)
    }

    pub fn footprint_bytes(pid: u32) -> Option<u64> {
        Some(memory_info(pid)?.PrivateUsage as u64)
    }

    pub fn process_counters(pid: u32, table: Option<&super::ProcessTable>) -> super::ProcessCounters {
        super::windows_process_counters(pid, table, || memory_info(pid).map(|info| info.WorkingSetSize as u64))
    }

    // Same reader as ide-dap's attach::windows_processes::image_path, which keeps its own copy
    // because ide-dap depends on this crate only on Unix.
    pub fn exe_path(pid: u32) -> Option<super::PathBuf> {
        use std::os::windows::ffi::OsStringExt;
        // SAFETY: the returned handle is closed below.
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 32 * 1024];
        let mut len = buf.len() as u32;
        // SAFETY: h has query access and len is the capacity in UTF-16 code units.
        let ok = unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) };
        // SAFETY: h came from OpenProcess.
        unsafe { CloseHandle(h) };
        (ok != 0).then(|| std::ffi::OsString::from_wide(&buf[..len as usize]).into())
    }

    pub fn fast_resident_bytes(pid: u32) -> Option<u64> {
        footprint_bytes(pid)
    }

    /// Kernel + user time from `GetProcessTimes` (100 ns units).
    pub fn cpu_time(pid: u32) -> Option<std::time::Duration> {
        // SAFETY: plain Win32 call; the handle is closed below.
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() {
            return None;
        }
        let (mut creation, mut exit, mut kernel, mut user) = (0u64, 0u64, 0u64, 0u64);
        // SAFETY: `h` is a process handle; the FILETIMEs are written as u64s.
        let ok = unsafe { GetProcessTimes(h, &mut creation, &mut exit, &mut kernel, &mut user) };
        // SAFETY: `h` came from OpenProcess.
        unsafe { CloseHandle(h) };
        (ok != 0).then(|| std::time::Duration::from_nanos(kernel.saturating_add(user).saturating_mul(100)))
    }

    /// Windows has no polite request for a console process; both steps terminate it.
    pub fn terminate(pid: u32, _force: bool) {
        // SAFETY: plain Win32 call; the handle is closed below.
        let h = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if h.is_null() {
            return;
        }
        // SAFETY: `h` is a process handle opened with PROCESS_TERMINATE.
        unsafe { TerminateProcess(h, 1) };
        // SAFETY: `h` came from OpenProcess.
        unsafe { CloseHandle(h) };
    }

    pub fn responsible_pid(_pid: u32) -> Option<u32> {
        None
    }

    pub fn command_args(_pid: u32) -> Option<Vec<String>> {
        None
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod imp {
    use super::Listing;

    pub(super) fn list_processes() -> Listing {
        Listing::default()
    }
    pub fn process_counters(_pid: u32, _table: Option<&super::ProcessTable>) -> super::ProcessCounters {
        Default::default()
    }
    pub fn exe_path(_pid: u32) -> Option<super::PathBuf> {
        None
    }
    pub fn footprint_bytes(_pid: u32) -> Option<u64> {
        None
    }
    pub fn fast_resident_bytes(_pid: u32) -> Option<u64> {
        None
    }
    pub fn cpu_time(_pid: u32) -> Option<std::time::Duration> {
        None
    }
    pub fn terminate(_pid: u32, _force: bool) {}
    pub fn responsible_pid(_pid: u32) -> Option<u32> {
        None
    }
    pub fn command_args(_pid: u32) -> Option<Vec<String>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(pid: u32, ppid: u32, name: &str) -> ProcEntry {
        ProcEntry { pid, ppid, name: name.into() }
    }

    /// 100 = OpenIDEA; 200 jdtls (java) with a child; 300 rust-analyzer with a
    /// proc-macro server; 400 a terminal shell running cargo → rustc; 500 a
    /// debug adapter; 600 a WebView2-style child; 900 an unrelated process.
    fn table() -> ProcessTable {
        ProcessTable::from_entries([
            e(1, 0, "launchd"),
            e(100, 1, "openidea"),
            e(200, 100, "java"),
            e(201, 200, "java-helper"),
            e(300, 100, "rust-analyzer"),
            e(301, 300, "rust-analyzer-proc-macro-srv"),
            e(400, 100, "zsh"),
            e(401, 400, "cargo"),
            e(402, 401, "rustc"),
            e(500, 100, "codelldb"),
            e(600, 100, "msedgewebview2.exe"),
            e(601, 600, "msedgewebview2.exe"),
            e(700, 1, "com.apple.WebKit.WebContent"),
            e(900, 1, "Safari"),
        ])
    }

    fn mb(pid: u32) -> Option<u64> {
        (pid != 401).then_some(pid as u64 * 1_000_000)
    }

    fn root(pid: u32, category: MemoryCategory, label: &str, with_children: bool) -> MemoryRoot {
        MemoryRoot { pid, category, label: label.into(), detail: None, with_children }
    }

    #[test]
    fn tree_includes_descendants_and_survives_cycles() {
        let t = table();
        assert_eq!(t.tree(400), vec![400, 401, 402]);
        assert!(t.tree(4242).is_empty());
        let cyclic = ProcessTable::from_entries([e(1, 2, "a"), e(2, 1, "b")]);
        assert_eq!(cyclic.tree(1), vec![1, 2]);
    }

    #[test]
    fn owned_tree_of_a_tree_lists_the_root_then_descendants_breadth_first() {
        let t = ProcessTable::from_entries([e(9, 0, "root"), e(3, 9, "b"), e(2, 9, "a"), e(8, 2, "d"), e(5, 3, "c")]);
        assert_eq!(t.owned_tree(&Ownership::Tree { root: 9 }), [9, 2, 3, 5, 8]);
    }

    #[test]
    fn owned_tree_of_a_tree_adds_orphans_of_the_root_group() {
        let t = table().with_groups([(400, 400), (401, 400), (700, 400), (200, 400), (900, 900)]);
        assert_eq!(t.owned_tree(&Ownership::Tree { root: 400 }), [400, 401, 402, 200, 700]);
    }

    #[test]
    fn owned_tree_of_a_tree_ignores_the_group_of_a_root_that_does_not_lead_one() {
        let t = table().with_groups([(400, 100), (500, 100), (600, 400)]);
        assert_eq!(t.owned_tree(&Ownership::Tree { root: 400 }), [400, 401, 402]);
    }

    #[test]
    fn owned_tree_of_a_job_lists_every_member_root_first() {
        let job = Ownership::Job { root: 100, members: vec![900, 301, 100, 200, 999, 300, 700, 300], partial: false };
        assert_eq!(table().owned_tree(&job), [100, 200, 300, 301, 700, 900]);
    }

    #[test]
    fn owned_tree_of_a_job_subtree_keeps_only_descendants_in_the_job() {
        let job = Ownership::JobSubtree { root: 400, members: vec![100, 400, 401, 900], partial: false };
        assert_eq!(table().owned_tree(&job), [400, 401]);
    }

    #[test]
    fn owned_tree_of_a_root_is_the_root_alone() {
        assert_eq!(table().owned_tree(&Ownership::Root { root: 400 }), [400]);
    }

    #[test]
    fn owned_tree_of_a_missing_root_is_empty() {
        for owner in [
            Ownership::Root { root: 99 },
            Ownership::Tree { root: 99 },
            Ownership::Job { root: 99, members: vec![400], partial: true },
            Ownership::JobSubtree { root: 99, members: vec![400], partial: true },
        ] {
            assert!(table().owned_tree(&owner).is_empty());
        }
    }

    #[test]
    fn owned_tree_survives_a_parent_cycle() {
        let t = ProcessTable::from_entries([e(2, 3, "a"), e(3, 2, "b")]);
        assert_eq!(t.owned_tree(&Ownership::Tree { root: 2 }), [2, 3]);
    }

    #[cfg(unix)]
    #[test]
    fn a_child_in_its_own_group_is_found_by_group() {
        use std::process::Command;

        if let Some(ready) = std::env::var_os("OPENIDEA_GROUP_CHILD") {
            let output = Command::new("sh").args(["-c", "sleep 30 >/dev/null 2>&1 & echo $!"]).output().unwrap();
            assert!(output.status.success());
            std::fs::write(ready, output.stdout).unwrap();
            std::thread::sleep(Duration::from_secs(30));
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", "memory::tests::a_child_in_its_own_group_is_found_by_group"])
            .env("OPENIDEA_GROUP_CHILD", &ready);
        let mut child = ide_core::process::own_group(&mut cmd).spawn().unwrap();
        let root = child.id();
        let deadline = Instant::now() + Duration::from_secs(10);
        let orphan = loop {
            if let Ok(text) = std::fs::read_to_string(&ready)
                && let Some(pid) = text.strip_suffix('\n')
            {
                break pid.parse::<u32>().ok();
            }
            if Instant::now() >= deadline {
                break None;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let t = ProcessTable::snapshot();
        ide_core::process::kill_tree(&mut child);
        let orphan = orphan.expect("the shell started a child before exiting");
        assert_eq!(t.group(root), Some(root));
        assert_eq!(t.group(orphan), Some(root));
        assert!(!t.tree(root).contains(&orphan));
        assert_eq!(t.owned_tree(&Ownership::Tree { root }), [root, orphan]);
    }

    #[test]
    fn groups_every_process_once() {
        let t = table();
        let mut jdtls = root(200, MemoryCategory::LanguageServer, "jdtls", true);
        jdtls.detail = Some("idea".into());
        let roots = [
            root(700, MemoryCategory::App, "Web content", false),
            jdtls,
            root(300, MemoryCategory::LanguageServer, "rust-analyzer", true),
            root(400, MemoryCategory::Process, "Terminal: zsh", true),
            // Gone since the snapshot: no row.
            root(800, MemoryCategory::Process, "Run: old", true),
            // Already counted under rust-analyzer: no row.
            root(301, MemoryCategory::Process, "dup", true),
        ];
        let rows = attribute(&t, 100, &roots, mb, |pid| (pid == 300 || pid == 301).then_some(25.0));
        let summary: Vec<(MemoryCategory, &str, u32, Option<u64>)> =
            rows.iter().map(|r| (r.category, r.label.as_str(), r.processes, r.bytes)).collect();
        assert_eq!(
            summary,
            vec![
                (MemoryCategory::App, "Backend", 1, Some(100_000_000)),
                (MemoryCategory::App, "Web content", 1, Some(700_000_000)),
                (MemoryCategory::LanguageServer, "jdtls", 2, Some(401_000_000)),
                (MemoryCategory::LanguageServer, "rust-analyzer", 2, Some(601_000_000)),
                // 401 has no readable footprint; the row still counts it.
                (MemoryCategory::Process, "Terminal: zsh", 3, Some(802_000_000)),
                (MemoryCategory::Process, "codelldb", 1, Some(500_000_000)),
                (MemoryCategory::App, "WebView2", 2, Some(1_201_000_000)),
            ]
        );
        assert_eq!(rows[2].detail.as_deref(), Some("idea"));
        let pids: Vec<u32> = rows.iter().map(|r| r.pid).collect();
        assert_eq!(pids, vec![100, 700, 200, 300, 400, 500, 600]);
        assert_eq!(rows[3].cpu_percent, Some(50.0));
        assert_eq!(rows[2].cpu_percent, None);
        assert!(!rows.iter().any(|r| r.label == "Safari"));
    }

    #[test]
    fn unreadable_rows_have_no_bytes() {
        let t = table();
        let rows = attribute(&t, 100, &[root(401, MemoryCategory::Process, "cargo", false)], mb, |_| None);
        let cargo = rows.iter().find(|r| r.label == "cargo").unwrap();
        assert_eq!((cargo.processes, cargo.bytes), (1, None));
    }

    #[test]
    fn cpu_history_keeps_only_the_sampled_pids() {
        let mut sampler = CpuSampler::default();
        let now = Instant::now();
        let second = Duration::from_secs(1);
        sampler.record(1, Duration::ZERO, now);
        sampler.record(2, Duration::ZERO, now);
        sampler.retain_pids(&[2]);
        assert_eq!(sampler.record(1, second, now + second), None);
        assert_eq!(sampler.record(2, second, now + second), Some(100.0));
        sampler.retain_pids(&[]);
        assert!(sampler.last.is_empty());
    }

    #[test]
    fn cpu_percent_comes_from_the_change_in_cpu_time() {
        let mut s = CpuSampler::default();
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        assert_eq!(s.record(7, ms(1000), t0), None, "first sample has nothing to compare with");
        assert_eq!(s.record(7, ms(1500), t0 + ms(1000)), Some(50.0));
        assert_eq!(s.record(7, ms(1900), t0 + ms(1100)), Some(50.0), "too soon: previous value");
        assert_eq!(s.record(7, ms(3500), t0 + ms(2000)), Some(200.0), "two busy cores");
        assert_eq!(s.record(7, ms(10), t0 + ms(3000)), None, "pid reused by a new process");
        s.retain(&ProcessTable::from_entries([e(8, 1, "other")]));
        assert_eq!(s.record(7, ms(500), t0 + ms(4000)), None, "forgotten once unlisted");
    }

    #[test]
    fn ends_only_descendants() {
        let me = std::process::id();
        assert!(!end_process_tree(me, me, Duration::ZERO));
        assert!(!end_process_tree(me, 1, Duration::ZERO));
    }

    #[cfg(unix)]
    #[test]
    fn ends_a_child_and_its_children() {
        let mut child = std::process::Command::new("sh").args(["-c", "sleep 30 & wait"]).spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while ProcessTable::snapshot().children(child.id()).is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let sleeper = ProcessTable::snapshot().children(child.id())[0];
        assert!(end_process_tree(std::process::id(), child.id(), Duration::from_secs(2)));
        assert!(child.wait().is_ok());
        assert!(ProcessTable::snapshot().get(sleeper).is_none(), "grandchild ended too");
    }

    #[test]
    fn process_counters_counts_new_threads_of_this_process() {
        use std::sync::Barrier;

        // Isolate the thread count from other tests running in parallel.
        if std::env::var_os("OPENIDEA_COUNT_THREADS").is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "memory::tests::process_counters_counts_new_threads_of_this_process"])
                .env("OPENIDEA_COUNT_THREADS", "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let read = || process_counters(std::process::id(), Some(&ProcessTable::snapshot()));
        let before = read();
        let barrier = Barrier::new(4);
        let after = std::thread::scope(|scope| {
            for _ in 0..3 {
                scope.spawn(|| {
                    barrier.wait();
                    barrier.wait();
                });
            }
            barrier.wait();
            let counters = read();
            barrier.wait();
            counters
        });
        assert_eq!(after.threads.unwrap(), before.threads.unwrap() + 3);
        assert!(after.resident_bytes.is_some_and(|bytes| bytes > 0));
    }

    #[test]
    fn windows_counters_only_read_processes_in_the_supplied_snapshot() {
        let mut table = ProcessTable::from_entries([e(7, 1, "child")]);
        table.threads.insert(7, 3);
        let missing = windows_process_counters(8, Some(&table), || panic!("queried an unlisted process"));
        assert_eq!(missing, ProcessCounters::default());
        let listed = windows_process_counters(7, Some(&table), || Some(32_768));
        assert_eq!(listed, ProcessCounters { resident_bytes: Some(32_768), threads: Some(3) });
        let direct = windows_process_counters(8, None, || Some(32_768));
        assert_eq!(direct, ProcessCounters { resident_bytes: Some(32_768), threads: None });
    }

    #[test]
    fn a_missing_process_has_no_counters() {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "no_such_test"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        let table = ProcessTable::snapshot();
        if table.get(pid).is_some() {
            // The OS may already have reused the child's PID.
            return;
        }
        let counters = process_counters(pid, Some(&table));
        assert_eq!(counters.resident_bytes, None);
        assert_eq!(counters.threads, None);
        assert_eq!(exe_path(pid), None);
    }

    #[test]
    fn exe_path_of_a_child_is_its_program() {
        if std::env::var_os("OPENIDEA_WAIT_FOR_STDIN").is_some() {
            std::io::stdin().read_line(&mut String::new()).unwrap();
            return;
        }
        let program = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(&program)
            .args(["--exact", "memory::tests::exe_path_of_a_child_is_its_program"])
            .env("OPENIDEA_WAIT_FOR_STDIN", "1")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let path = exe_path(child.id());
        assert!(child.wait().unwrap().success());
        assert_eq!(path.unwrap().canonicalize().unwrap(), program.canonicalize().unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn snapshot_threads_match_this_process() {
        let pid = std::process::id();
        let table = ProcessTable::snapshot();
        assert!(table.threads(pid).is_some_and(|n| n >= 1));
        assert_eq!(process_counters(pid, Some(&table)).threads, table.threads(pid));
        assert_eq!(process_counters(pid, None).threads, None);
    }

    #[test]
    fn measures_this_process() {
        if cfg!(any(target_os = "macos", target_os = "linux", windows)) {
            let me = std::process::id();
            let t = ProcessTable::snapshot();
            assert!(t.get(me).is_some(), "own pid listed");
            let bytes = footprint_bytes(me).expect("own footprint");
            assert!(bytes > 1 << 16 && bytes < 1 << 40, "{bytes}");
            let before = cpu_time(me).expect("own CPU time");
            let spin = Instant::now();
            let mut used = Duration::ZERO;
            // Windows counts CPU time in 15.6 ms ticks, and a busy machine gives this thread few of them.
            while used <= Duration::from_millis(10) && spin.elapsed() < Duration::from_secs(10) {
                used = cpu_time(me).unwrap() - before;
            }
            assert!(used > Duration::from_millis(10) && used < Duration::from_secs(5), "{used:?}");
        }
        if cfg!(target_os = "macos") {
            assert!(imp::responsible_pid(std::process::id()).is_some(), "responsibility SPI resolved");
        }
        if cfg!(any(target_os = "macos", target_os = "linux")) {
            let args = imp::command_args(std::process::id()).expect("own command_args");
            assert!(!args.is_empty());
        }
    }

    #[test]
    fn populates_sorted_children_and_keeps_self_under_cap() {
        let mut entries = vec![e(1, 0, "launchd"), e(100, 1, "openidea"), e(200, 100, "copilot")];
        for i in 1..=15 {
            entries.push(e(200 + i, 200, "rustc"));
        }
        let t = ProcessTable::from_entries(entries);
        let agent = MemoryRoot {
            pid: 200,
            category: MemoryCategory::Agent,
            label: "GitHub Copilot".into(),
            detail: Some("Fix perf · checkout-api".into()),
            with_children: true,
        };
        let rows = attribute_with_labels(
            &t,
            100,
            &[agent],
            |pid| Some(if pid == 200 { 100_000_000 } else { (pid as u64) * 10_000_000 }),
            |pid| match pid {
                200 => Some(0.0),
                215 => Some(128.0),
                201..=214 => Some(10.0 + (pid - 200) as f32),
                _ => None,
            },
            |pid, name| (name.to_owned(), Some(format!("crate_{pid}"))),
        );
        let backend = &rows[0];
        assert!(backend.children.is_empty(), "single-process rows omit children");

        let copilot = &rows[1];
        assert_eq!(copilot.category, MemoryCategory::Agent);
        assert_eq!(copilot.processes, 16);
        assert_eq!(copilot.children.len(), MAX_PROCESS_CHILDREN);
        assert_eq!(copilot.children[0].pid, 215, "highest active CPU child sorts first");
        assert_eq!(copilot.children[0].detail.as_deref(), Some("crate_215"));
        assert!(!copilot.children[0].is_self);
        let self_row = copilot.children.iter().find(|c| c.is_self).expect("self row preserved under cap");
        assert_eq!(self_row.pid, 200);
        assert_eq!(self_row.label, "copilot");
        assert_eq!(self_row.detail, None);
        assert_eq!(self_row.bytes, Some(100_000_000));
    }

    #[test]
    fn describes_argv_safely_without_leaking_secrets_or_paths() {
        let s = |xs: &[&str]| xs.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            describe_argv(
                &s(&[
                    "npm exec mcp-remote@0.1.38 https://user:secret@mcp.example.com/v1/mcp?token=abc 3118 --static-oauth-client-info {\"client_id\":\"x\"}"
                ]),
                "node"
            ),
            ("npm exec".into(), Some("mcp-remote · mcp.example.com".into()))
        );
        assert_eq!(
            describe_argv(&s(&["npm exec @azure/mcp@latest server start"]), "node"),
            ("npm exec".into(), Some("@azure/mcp".into()))
        );
        assert_eq!(
            describe_argv(
                &s(&[
                    "/opt/bin/node",
                    "/home/dev/.npm/_npx/123/node_modules/.bin/mcp-remote",
                    "https://mcp.example.org/mcp?k=1"
                ]),
                "node"
            ),
            ("mcp-remote".into(), Some("mcp.example.org".into()))
        );
        assert_eq!(
            describe_argv(
                &s(&["/opt/bin/node", "/home/dev/.npm/_npx/123/node_modules/.bin/azmcp", "server", "start"]),
                "node"
            ),
            ("node".into(), Some("azmcp".into()))
        );
        assert_eq!(
            describe_argv(
                &s(&["/Applications/OpenIDEA.app/Contents/MacOS/openidea", "--mcp-stdio", "--project", "/work/app"]),
                "openidea"
            ),
            ("openidea".into(), Some("MCP".into()))
        );
        assert_eq!(
            describe_argv(&s(&["/toolchain/bin/rustc", "--crate-name", "ide_agent", "--edition=2024"]), "rustc"),
            ("rustc".into(), Some("ide_agent".into()))
        );
        assert_eq!(
            describe_argv(&s(&["/toolchain/bin/cargo", "+nightly", "test", "--release", "-p", "ide-agent"]), "cargo"),
            ("cargo".into(), Some("test".into()))
        );
        assert_eq!(
            describe_argv(&s(&["/usr/bin/git", "-C", "/work/app", "-c", "user.name=Dev", "status"]), "git"),
            ("git".into(), Some("status".into()))
        );
        assert_eq!(
            describe_argv(
                &s(&["/opt/bin/python3", "-u", "/work/app/scripts/watch.py", "--api-key", "supersecret"]),
                "Python"
            ),
            ("Python".into(), Some("watch.py".into()))
        );
        assert_eq!(
            describe_argv(&s(&["/opt/bin/python3", "-c", "print('secret_token')"]), "Python"),
            ("Python".into(), None)
        );
        assert_eq!(
            describe_argv(&s(&["/usr/bin/java", "-Xmx2g", "-jar", "/opt/tools/server.jar"]), "java"),
            ("java".into(), Some("server.jar".into()))
        );
        assert_eq!(describe_argv(&s(&["/opt/bin/mise", "mcp"]), "mise"), ("mise".into(), Some("mcp".into())));
    }

    #[test]
    fn parses_procargs2_layout() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&2i32.to_ne_bytes());
        buf.extend_from_slice(b"/opt/bin/node\0\0\0/opt/bin/node\0/work/script.js\0ENV=1\0");
        assert_eq!(parse_procargs2(&buf), Some(vec!["/opt/bin/node".into(), "/work/script.js".into()]));
        assert_eq!(parse_procargs2(&[0, 0]), None);
    }
}
