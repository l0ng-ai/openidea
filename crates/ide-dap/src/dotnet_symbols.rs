//! External .NET code under netcoredbg, done on the IDE side because netcoredbg has neither
//! symbol servers nor Source Link: it reads a module's portable PDB only from beside the DLL
//! (or embedded in it), when the module loads, and reports a frame's source as the path the
//! PDB recorded (`/_/src/…` for CI builds).
//!
//! - Symbols: with "Do not step into library scripts" off (`justMyCode: false`), the PDBs of the
//!   app's NuGet DLLs and of the framework assemblies it uses are fetched from the Microsoft and
//!   NuGet symbol servers before launch, cached, and copied beside their DLLs (a framework folder
//!   that isn't writable is reported and skipped). netcoredbg treats every module whose PDB
//!   loads as user code, so leaving the PDBs out is what keeps Just My Code on.
//! - Decompiled: an assembly the servers have no PDB for (or all of them, offline) gets one
//!   from ILSpy (`ilspycmd -genpdb`), whose sequence points are against decompiled C# it embeds.
//!   Placed the same way, so netcoredbg steps through it and binds breakpoints by the PDB's
//!   relative document names (`Ext/Calc.cs`); frames open the embedded text, extracted to the
//!   cache, and breakpoints set there are sent with the relative name.
//! - Source Link: a frame whose recorded path isn't on disk is mapped through its PDB's Source
//!   Link JSON to a URL; `fetch_source` downloads it into the cache, opened read-only.

use crate::StackFrame;
use crate::session::Session;
use ide_core::{IdeError, IdeResult};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

pub(crate) const ADAPTER: &str = "netcoredbg";

/// Symbol servers queried in order (SSQP key layout: `<pdb>/<GUID>FFFFFFFF/<pdb>`).
const SYMBOL_SERVERS: &[&str] =
    &["https://msdl.microsoft.com/download/symbols", "https://symbols.nuget.org/download/symbols"];
/// A module the servers had no PDB for is asked again after this long.
const MISSING_TTL: Duration = Duration::from_secs(24 * 3600);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const PARALLEL: usize = 8;
const MAX_SOURCE: u64 = 20 << 20;
const MAX_PDB: u64 = 512 << 20;
/// Framework assemblies fetched even before a session has seen them load.
const ALWAYS_FRAMEWORK: &[&str] = &["System.Private.CoreLib.dll"];

/// Session-side state: module id → DLL (from `module` events) and each DLL's Source Link map.
#[derive(Default)]
pub(crate) struct DotnetState {
    modules: HashMap<String, PathBuf>,
    links: HashMap<PathBuf, Option<Arc<Map<String, Value>>>>,
    /// Symbols are being fetched for this session (Just My Code off).
    external: bool,
    /// DLL → the folder its decompiled sources were extracted to (`None`: not decompiled).
    decompiled: HashMap<PathBuf, Option<PathBuf>>,
}

static CACHE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// The IDE's cache folder (`<data>/cache`), set once by the host at startup.
pub fn set_cache_root(dir: PathBuf) {
    let _ = CACHE.set(dir);
}

pub(crate) fn cache_root() -> Option<PathBuf> {
    CACHE.get().cloned().or_else(|| dirs::cache_dir().map(|c| c.join("OpenIDEA")))
}

type FindDecompiler = Box<dyn Fn() -> Option<PathBuf> + Send + Sync>;
static DECOMPILER: std::sync::OnceLock<FindDecompiler> = std::sync::OnceLock::new();

/// How to find ILSpy's `ilspycmd` (asked at each launch, so a later install counts), set once
/// by the host: the first call wins, later ones are ignored.
pub fn set_decompiler(find: FindDecompiler) {
    let _ = DECOMPILER.set(find);
}

fn decompiler() -> Option<PathBuf> {
    DECOMPILER.get().and_then(|find| find())
}

// --- PE / PDB ---------------------------------------------------------------------------

/// What a DLL's debug directory says about its PDB.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct DebugInfo {
    /// PDB file name from the CodeView record (directories dropped).
    pub pdb: String,
    /// SSQP key part for a portable PDB: `<GUID>FFFFFFFF`.
    pub key: Option<String>,
    /// `SHA256:<hex>` from the PDB checksum entry (the NuGet symbol server requires it).
    pub checksum: Option<String>,
    /// Raw `MPDB` blob of an embedded PDB.
    pub embedded: Option<Vec<u8>>,
}

fn u16_at(b: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?))
}

fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}

/// GUID bytes as stored (little-endian first three fields) → `XXXXXXXXXXXX…` upper-case.
fn guid_hex(g: &[u8]) -> String {
    let mut out = String::with_capacity(32);
    for i in [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15] {
        out.push_str(&format!("{:02X}", g[i]));
    }
    out
}

pub(crate) fn debug_info(pe: &[u8]) -> Option<DebugInfo> {
    if pe.get(..2)? != b"MZ" {
        return None;
    }
    let header = u32_at(pe, 0x3c)? as usize;
    if pe.get(header..header + 4)? != b"PE\0\0" {
        return None;
    }
    let sections = u16_at(pe, header + 6)? as usize;
    let optional_size = u16_at(pe, header + 20)? as usize;
    let optional = header + 24;
    let dirs = optional + if u16_at(pe, optional)? == 0x20b { 112 } else { 96 };
    let (rva, size) = (u32_at(pe, dirs + 6 * 8)?, u32_at(pe, dirs + 6 * 8 + 4)? as usize);
    let table = optional + optional_size;
    let offset = (0..sections).find_map(|i| {
        let s = table + i * 40;
        let (virtual_size, va, raw_size, raw) =
            (u32_at(pe, s + 8)?, u32_at(pe, s + 12)?, u32_at(pe, s + 16)?, u32_at(pe, s + 20)?);
        (va <= rva && rva < va + virtual_size.max(raw_size)).then(|| (rva - va + raw) as usize)
    })?;
    let mut info = DebugInfo::default();
    for e in (0..size / 28).map(|i| offset + i * 28) {
        let (minor, kind, len, ptr) =
            (u16_at(pe, e + 10)?, u32_at(pe, e + 12)?, u32_at(pe, e + 16)? as usize, u32_at(pe, e + 24)? as usize);
        let data = pe.get(ptr..ptr + len)?;
        match kind {
            // CodeView: `RSDS`, GUID, age, path. Minor version `PM` marks a portable PDB.
            2 if data.starts_with(b"RSDS") && data.len() > 24 => {
                let path = &data[24..];
                let path = String::from_utf8_lossy(&path[..path.iter().position(|b| *b == 0).unwrap_or(path.len())]);
                info.pdb = path.rsplit(['/', '\\']).next().unwrap_or_default().to_owned();
                if minor == 0x504d {
                    info.key = Some(format!("{}FFFFFFFF", guid_hex(&data[4..20])));
                }
            }
            17 => info.embedded = Some(data.to_vec()),
            19 => {
                let name_end = data.iter().position(|b| *b == 0)?;
                let hex: String = data[name_end + 1..].iter().map(|b| format!("{b:02X}")).collect();
                info.checksum = Some(format!("{}:{hex}", String::from_utf8_lossy(&data[..name_end])));
            }
            _ => {}
        }
    }
    (!info.pdb.is_empty() || info.embedded.is_some()).then_some(info)
}

/// An embedded PDB: `MPDB`, uncompressed size, deflate stream.
fn inflate_embedded(blob: &[u8]) -> Option<Vec<u8>> {
    if blob.get(..4)? != b"MPDB" {
        return None;
    }
    let size = u32_at(blob, 4)? as u64;
    let mut out = Vec::with_capacity(size.min(MAX_PDB) as usize);
    flate2::read::DeflateDecoder::new(&blob[8..]).take(MAX_PDB).read_to_end(&mut out).ok()?;
    Some(out)
}

/// The Source Link JSON's `documents` map. Its custom debug information blob holds the UTF-8
/// JSON verbatim, so it is found in the PDB's blob heap by its opening.
pub(crate) fn source_link(pdb: &[u8]) -> Option<Map<String, Value>> {
    let mut from = 0;
    while let Some(i) = memchr::memmem::find(&pdb[from..], b"\"documents\"").map(|i| i + from) {
        from = i + 1;
        let start = pdb[..i].iter().rposition(|b| !b.is_ascii_whitespace())?;
        if pdb[start] != b'{' {
            continue;
        }
        let parsed = serde_json::Deserializer::from_slice(&pdb[start..]).into_iter::<Value>().next();
        if let Some(Ok(Value::Object(mut json))) = parsed
            && let Some(Value::Object(docs)) = json.remove("documents")
        {
            return Some(docs);
        }
    }
    None
}

const URL_PATH: &AsciiSet =
    &CONTROLS.add(b' ').add(b'"').add(b'#').add(b'%').add(b'<').add(b'>').add(b'?').add(b'`').add(b'{').add(b'}');

/// A document path → its Source Link URL. `*` keys match a prefix (the longest wins) and
/// the rest of the path replaces the value's `*` with `/` separators; matching ignores ASCII
/// case, as Windows-built PDBs record `C:\…` paths.
pub(crate) fn map_document(docs: &Map<String, Value>, doc: &str) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    for (key, value) in docs {
        let Some(value) = value.as_str() else { continue };
        match key.strip_suffix('*') {
            None if key.eq_ignore_ascii_case(doc) => return Some(value.to_owned()),
            None => {}
            Some(prefix) => {
                let n = prefix.len();
                let matches = doc.len() >= n
                    && doc.is_char_boundary(n)
                    && doc.as_bytes()[..n].eq_ignore_ascii_case(prefix.as_bytes());
                if matches && best.as_ref().is_none_or(|(len, _)| n > *len) {
                    let rest: Vec<String> =
                        doc[n..].split(['/', '\\']).map(|s| utf8_percent_encode(s, URL_PATH).to_string()).collect();
                    best = Some((n, value.replacen('*', &rest.join("/"), 1)));
                }
            }
        }
    }
    best.map(|(_, url)| url)
}

/// Where a Source Link URL is cached: `<cache>/sourcelink/<host>/<path…>`, keeping the file
/// name so the editor picks the language.
pub(crate) fn source_cache_path(cache: &Path, url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
    let rest = rest.split(['?', '#']).next()?;
    let mut path = cache.join("sourcelink");
    let mut parts = 0;
    for part in rest.split('/').filter(|p| !p.is_empty()) {
        let decoded = percent_encoding::percent_decode_str(part).decode_utf8_lossy();
        let clean: String =
            decoded.chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
        path.push(if clean == "." || clean == ".." { "_" } else { &clean });
        parts += 1;
    }
    (parts >= 2).then_some(path)
}

/// The PDB of `dll` netcoredbg would load: beside it, else embedded.
fn read_pdb(dll: &Path) -> Option<Vec<u8>> {
    let info = debug_info(&std::fs::read(dll).ok()?)?;
    if !info.pdb.is_empty()
        && let Ok(bytes) = std::fs::read(dll.with_file_name(&info.pdb))
    {
        return Some(bytes);
    }
    inflate_embedded(info.embedded.as_deref()?)
}

// --- frames -----------------------------------------------------------------------------

pub(crate) fn on_module_event(s: &Session, body: &Value) {
    let Some(module) = body.get("module") else { return };
    let (Some(id), path) = (module.get("id").and_then(Value::as_str), module.get("path").and_then(Value::as_str))
    else {
        return;
    };
    let mut state = s.dotnet.lock();
    if body.get("reason").and_then(Value::as_str) == Some("removed") {
        state.modules.remove(id);
        return;
    }
    let Some(path) = path.filter(|p| Path::new(p).is_absolute()) else { return };
    state.modules.insert(id.to_owned(), PathBuf::from(path));
    // A framework assembly without symbols: fetched before the next launch.
    let missing = module.get("symbolStatus").and_then(Value::as_str).is_some_and(|s| s.contains("not found"));
    if state.external && missing && in_framework(Path::new(path)) {
        drop(state);
        if let (Some(cache), Some(name)) = (cache_root(), Path::new(path).file_name().and_then(|n| n.to_str())) {
            remember_framework_module(&cache, name);
        }
    }
}

fn in_framework(dll: &Path) -> bool {
    dll.parent().and_then(Path::parent).and_then(Path::parent).and_then(Path::file_name).is_some_and(|n| n == "shared")
}

fn seen_file(cache: &Path) -> PathBuf {
    cache.join("dotnet-symbols").join("framework-modules.txt")
}

fn remember_framework_module(cache: &Path, name: &str) {
    let file = seen_file(cache);
    let known = std::fs::read_to_string(&file).unwrap_or_default();
    if known.lines().any(|l| l == name) {
        return;
    }
    let _ = std::fs::create_dir_all(file.parent().unwrap());
    let _ = std::fs::write(&file, format!("{known}{name}\n"));
}

/// Marks netcoredbg's external frames: a recorded path that isn't on disk gets its Source Link
/// URL (and the cache file as its path), or `missingSource: "source"`; a frame without source
/// (no symbols for its module) gets `missingSource: "symbols"` and the module's file name.
pub(crate) fn annotate(s: &Session, raw: &[Value], frames: &mut [StackFrame]) {
    let Some(cache) = cache_root() else { return };
    for (raw, frame) in raw.iter().zip(frames.iter_mut()) {
        let module =
            raw.get("moduleId").and_then(Value::as_str).and_then(|id| s.dotnet.lock().modules.get(id).cloned());
        let doc = raw.pointer("/source/path").and_then(Value::as_str);
        let Some(doc) = doc else {
            if let Some(dll) = module {
                frame.missing_source = Some("symbols".into());
                frame.module = dll.file_name().map(|n| n.to_string_lossy().into_owned());
                frame.presentation_hint.get_or_insert_with(|| "subtle".into());
            }
            continue;
        };
        if frame.path.as_deref().is_some_and(|p| p.exists()) {
            continue;
        }
        if let Some((dll, root)) = module.as_ref().and_then(|dll| Some((dll, decompiled_root(s, &cache, dll)?)))
            && let Some(path) = relative_inside(&root, doc).filter(|p| p.is_file())
        {
            frame.path = Some(path.into());
            frame.decompiled = true;
            frame.module = dll.file_name().map(|n| n.to_string_lossy().into_owned());
            continue;
        }
        let url = module.and_then(|dll| {
            let docs = s.dotnet.lock().links.get(&dll).cloned();
            let docs = match docs {
                Some(docs) => docs,
                None => {
                    let docs = read_pdb(&dll).and_then(|pdb| source_link(&pdb)).map(Arc::new);
                    s.dotnet.lock().links.insert(dll, docs.clone());
                    docs
                }
            };
            map_document(&*docs?, doc)
        });
        match url.as_deref().and_then(|u| Some((u, source_cache_path(&cache, u)?))) {
            Some((url, path)) => {
                frame.source_url = Some(url.to_owned());
                frame.path = Some(path.into());
            }
            None => frame.missing_source = Some("source".into()),
        }
    }
}

// --- downloads --------------------------------------------------------------------------

fn client() -> IdeResult<reqwest::Client> {
    ide_http::client::shared()
}

/// Downloads a Source Link file into the cache (once); returns its path.
pub async fn fetch_source(url: &str) -> IdeResult<PathBuf> {
    let cache = cache_root().ok_or_else(|| IdeError::unavailable("No cache folder for downloaded sources"))?;
    fetch_source_into(&client()?, &cache, url).await
}

pub(crate) async fn fetch_source_into(client: &reqwest::Client, cache: &Path, url: &str) -> IdeResult<PathBuf> {
    let dest = source_cache_path(cache, url).ok_or_else(|| IdeError::invalid(format!("Not a source URL: {url}")))?;
    if dest.is_file() {
        return Ok(dest);
    }
    let response = client.get(url).timeout(REQUEST_TIMEOUT).send().await.map_err(|e| network_error(url, &e))?;
    let status = response.status();
    if matches!(status.as_u16(), 401 | 403) {
        return Err(IdeError::unavailable(format!(
            "{url} needs authentication ({status}); private repositories aren't supported yet"
        )));
    }
    if status.as_u16() == 404 {
        return Err(IdeError::not_found(format!(
            "{url} was not found (404): the repository may be private, moved, or the commit gone"
        )));
    }
    if !status.is_success() {
        return Err(IdeError::unavailable(format!("{url}: the server answered {status}")));
    }
    // A sign-in page served with 200 (Azure DevOps, some proxies) is not the source.
    let html = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.starts_with("text/html"));
    if html {
        return Err(IdeError::unavailable(format!(
            "{url} answered with a web page, likely a sign-in: private repositories aren't supported yet"
        )));
    }
    if response.content_length().is_some_and(|n| n > MAX_SOURCE) {
        return Err(IdeError::unavailable(format!("{url}: the file is larger than {} MB", MAX_SOURCE >> 20)));
    }
    let bytes = response.bytes().await.map_err(|e| network_error(url, &e))?;
    write_atomic(&dest, &bytes)?;
    Ok(dest)
}

fn network_error(url: &str, e: &reqwest::Error) -> IdeError {
    if e.is_connect() || e.is_timeout() {
        IdeError::unavailable(format!("Could not reach {} (offline?)", host_of(url)))
    } else {
        IdeError::unavailable(format!("{url}: {e}"))
    }
}

fn host_of(url: &str) -> &str {
    url.split("://").nth(1).and_then(|r| r.split('/').next()).unwrap_or(url)
}

fn write_atomic(dest: &Path, bytes: &[u8]) -> IdeResult<()> {
    let dir = dest.parent().ok_or_else(|| IdeError::invalid("no parent folder"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = tempfile::NamedTempFile::new_in(dir)?;
    std::fs::write(tmp.path(), bytes)?;
    tmp.persist(dest).map_err(|e| IdeError::from(e.error))?;
    Ok(())
}

/// A DLL whose PDB the symbol servers may have.
#[derive(Debug)]
struct Target {
    dll: PathBuf,
    info: DebugInfo,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct PrefetchReport {
    pub loaded: usize,
    /// PDBs put beside their DLLs (taken back when Just My Code is on again).
    pub placed: Vec<PathBuf>,
    pub missing: Vec<String>,
    /// DLLs left without a PDB (none on the servers, or offline), for ILSpy.
    pub unplaced: Vec<PathBuf>,
    /// DLLs given an ILSpy PDB, and those ILSpy failed on.
    pub decompiled: Vec<String>,
    pub not_decompiled: Vec<String>,
    /// ilspycmd isn't installed.
    pub no_decompiler: bool,
    pub offline: bool,
    /// Framework folders the PDBs couldn't be written to.
    pub read_only: BTreeSet<PathBuf>,
}

/// DLLs beside `program` and the framework assemblies it runs on (System.Private.CoreLib and
/// those seen loading without symbols before) that have a portable PDB not beside them yet.
fn targets(program: &Path, framework_dirs: &[PathBuf], cache: &Path) -> Vec<Target> {
    let mut dlls: Vec<PathBuf> = program
        .parent()
        .and_then(|d| std::fs::read_dir(d).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("dll")))
        .collect();
    let seen = std::fs::read_to_string(seen_file(cache)).unwrap_or_default();
    let names: BTreeSet<&str> = ALWAYS_FRAMEWORK.iter().copied().chain(seen.lines().map(str::trim)).collect();
    for dir in framework_dirs {
        dlls.extend(names.iter().filter(|n| !n.is_empty() && !n.contains(['/', '\\'])).map(|n| dir.join(n)));
    }
    dlls.into_iter()
        .filter_map(|dll| {
            let info = debug_info(&std::fs::read(&dll).ok()?)?;
            let wanted = info.key.is_some() && info.embedded.is_none() && !dll.with_file_name(&info.pdb).exists();
            wanted.then_some(Target { dll, info })
        })
        .collect()
}

/// Fetches and places the PDBs of `targets`. Cached PDBs are copied without a request; a
/// connection failure stops asking (offline).
async fn place_symbols(
    client: &reqwest::Client,
    cache: &Path,
    servers: &[&str],
    targets: Vec<Target>,
) -> PrefetchReport {
    use futures::StreamExt;
    let offline = AtomicBool::new(false);
    let results: Vec<(Target, Result<bool, PlaceError>)> = futures::stream::iter(targets)
        .map(|t| {
            let offline = &offline;
            async move {
                let r = place_one(client, cache, servers, &t, offline).await;
                (t, r)
            }
        })
        .buffer_unordered(PARALLEL)
        .collect()
        .await;
    let mut report = PrefetchReport { offline: offline.load(Ordering::Relaxed), ..Default::default() };
    for (t, r) in results {
        match r {
            Ok(true) => {
                report.loaded += 1;
                report.placed.push(t.dll.with_file_name(&t.info.pdb));
            }
            Ok(false) => {
                report.missing.push(t.info.pdb);
                report.unplaced.push(t.dll);
            }
            Err(PlaceError::Offline) => report.unplaced.push(t.dll),
            Err(PlaceError::Failed) => {}
            Err(PlaceError::ReadOnly) => {
                report.read_only.insert(t.dll.parent().map(Path::to_path_buf).unwrap_or_default());
            }
        }
    }
    report.missing.sort();
    report
}

enum PlaceError {
    Offline,
    ReadOnly,
    /// ILSpy couldn't make a PDB.
    Failed,
}

async fn place_one(
    client: &reqwest::Client,
    cache: &Path,
    servers: &[&str],
    t: &Target,
    offline: &AtomicBool,
) -> Result<bool, PlaceError> {
    let Some(key) = t.info.key.as_deref() else { return Ok(false) };
    let lower = t.info.pdb.to_ascii_lowercase();
    let entry = cache.join("dotnet-symbols").join(&lower).join(key);
    let cached = entry.join(&t.info.pdb);
    let missing_marker = entry.join("missing");
    if !cached.is_file() {
        let fresh_miss = std::fs::metadata(&missing_marker)
            .and_then(|m| m.modified())
            .is_ok_and(|t| SystemTime::now().duration_since(t).unwrap_or_default() < MISSING_TTL);
        if fresh_miss {
            return Ok(false);
        }
        let mut found = None;
        for server in servers {
            if offline.load(Ordering::Relaxed) {
                return Err(PlaceError::Offline);
            }
            let mut request = client.get(format!("{server}/{lower}/{key}/{lower}")).timeout(REQUEST_TIMEOUT);
            if let Some(checksum) = &t.info.checksum {
                request = request.header("SymbolChecksum", checksum);
            }
            match request.send().await {
                Ok(r) if r.status().is_success() => {
                    if let Ok(bytes) = r.bytes().await
                        && bytes.len() as u64 <= MAX_PDB
                        && bytes.starts_with(b"BSJB")
                    {
                        found = Some(bytes);
                        break;
                    }
                }
                Ok(_) => {}
                Err(e) if e.is_connect() || e.is_timeout() => {
                    offline.store(true, Ordering::Relaxed);
                    return Err(PlaceError::Offline);
                }
                Err(_) => {}
            }
        }
        match found {
            Some(bytes) => {
                let _ = write_atomic(&cached, &bytes);
            }
            None => {
                let _ = std::fs::create_dir_all(&entry);
                let _ = std::fs::write(&missing_marker, b"");
                return Ok(false);
            }
        }
    }
    let beside = t.dll.with_file_name(&t.info.pdb);
    match std::fs::read(&cached).map_err(IdeError::from).and_then(|b| write_atomic(&beside, &b)) {
        Ok(()) => Ok(true),
        Err(_) => Err(PlaceError::ReadOnly),
    }
}

/// The shared framework folders `program` runs on: each framework its `runtimeconfig.json`
/// names (plus Microsoft.NETCore.App under it), resolved against `dotnet --list-runtimes`
/// the way the default roll-forward does (lowest minor at or above, latest patch).
fn framework_dirs(program: &Path, runtimes: &str) -> Vec<PathBuf> {
    let stem = program.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let Ok(config) = std::fs::read_to_string(program.with_file_name(format!("{stem}.runtimeconfig.json"))) else {
        return Vec::new();
    };
    let Ok(config) = serde_json::from_str::<Value>(&config) else { return Vec::new() };
    let options = config.get("runtimeOptions");
    let mut wanted: Vec<(String, String)> = options
        .and_then(|o| o.get("frameworks").and_then(Value::as_array).cloned())
        .or_else(|| options.and_then(|o| o.get("framework")).map(|f| vec![f.clone()]))
        .unwrap_or_default()
        .iter()
        .filter_map(|f| Some((f.get("name")?.as_str()?.to_owned(), f.get("version")?.as_str()?.to_owned())))
        .collect();
    if let Some((_, version)) = wanted.first().cloned()
        && !wanted.iter().any(|(n, _)| n == "Microsoft.NETCore.App")
    {
        wanted.push(("Microsoft.NETCore.App".into(), version));
    }
    let installed: Vec<(&str, Vec<u64>, PathBuf)> = runtimes
        .lines()
        .filter_map(|l| {
            let (name, rest) = l.trim().split_once(' ')?;
            let (version, dir) = rest.split_once(" [")?;
            let parts = version.split(['.', '-']).take(3).map(|p| p.parse().ok()).collect::<Option<Vec<u64>>>()?;
            Some((name, parts, Path::new(dir.trim_end_matches(']')).join(version)))
        })
        .collect();
    wanted
        .iter()
        .filter_map(|(name, version)| {
            let want: Vec<u64> = version.split(['.', '-']).take(2).filter_map(|p| p.parse().ok()).collect();
            let (major, minor) = (*want.first()?, *want.get(1).unwrap_or(&0));
            let candidates = installed.iter().filter(|(n, v, _)| n == name && v[0] == major && v[1] >= minor);
            let lowest = candidates.clone().map(|(_, v, _)| v[1]).min()?;
            candidates.filter(|(_, v, _)| v[1] == lowest).max_by_key(|(_, v, _)| v[2]).map(|(_, _, d)| d.clone())
        })
        .collect()
}

/// Before netcoredbg launches `program` with Just My Code off: puts the PDBs of external
/// assemblies beside them, reporting on the debug console. Cancelled with the startup.
pub(crate) async fn prefetch(s: &Arc<Session>, program: &Path) {
    s.dotnet.lock().external = true;
    let Some(cache) = cache_root() else { return };
    let client = match client() {
        Ok(c) => c,
        Err(e) => return say(s, &format!("Symbols not loaded: {e}\n")),
    };
    let (program, cwd, env) = (program.to_owned(), s.spec.cwd.clone(), s.spec.env.clone());
    let cache2 = cache.clone();
    let found = tokio::task::spawn_blocking(move || {
        let runtimes = list_runtimes(&cwd, &env);
        targets(&program, &framework_dirs(&program, &runtimes), &cache2)
    })
    .await
    .unwrap_or_default();
    if found.is_empty() {
        return;
    }
    say(s, &format!("Loading symbols for {} external assemblies…\n", found.len()));
    let mut report = place_symbols(&client, &cache, SYMBOL_SERVERS, found).await;
    // Framework PDBs are always on Microsoft's server; decompiling CoreLib would take minutes.
    let unplaced: Vec<PathBuf> =
        std::mem::take(&mut report.unplaced).into_iter().filter(|d| !in_framework(d)).collect();
    if !unplaced.is_empty() {
        match decompiler() {
            Some(ilspy) => {
                say(s, &format!("Decompiling {} assemblies without symbols with ILSpy…\n", unplaced.len()));
                place_decompiled(&ilspy, &cache, unplaced, DECOMPILE_TIMEOUT, &mut report).await;
            }
            None => report.no_decompiler = true,
        }
    }
    record_placed(&cache, &report.placed);
    for line in report_lines(&report) {
        say(s, &line);
    }
}

// --- decompiled -------------------------------------------------------------------------

const DECOMPILE_PARALLEL: usize = 4;
/// An assembly ILSpy hasn't finished by then is left without symbols (stepped over).
const DECOMPILE_TIMEOUT: Duration = Duration::from_secs(120);

/// Where ILSpy's PDB for an assembly is cached, inside the symbol servers' entry for it.
fn decompiled_pdb(cache: &Path, info: &DebugInfo) -> Option<PathBuf> {
    let entry = cache.join("dotnet-symbols").join(info.pdb.to_ascii_lowercase()).join(info.key.as_deref()?);
    Some(entry.join("decompiled").join(&info.pdb))
}

const SOURCES: &str = "dotnet-decompiled";

/// Where its embedded sources are extracted: `<cache>/dotnet-decompiled/<pdb>/<key>/<document>`.
fn decompiled_sources(cache: &Path, info: &DebugInfo) -> Option<PathBuf> {
    Some(cache.join(SOURCES).join(info.pdb.to_ascii_lowercase()).join(info.key.as_deref()?))
}

/// The document name netcoredbg knows a decompiled source by (the PDB's relative name; a full
/// path elsewhere doesn't bind), for a breakpoint set in an extracted file.
pub(crate) fn breakpoint_document(path: &Path) -> Option<PathBuf> {
    let rest = path.strip_prefix(cache_root()?.join(SOURCES)).ok()?;
    let parts: Vec<_> = rest.components().skip(2).map(|c| c.as_os_str().to_string_lossy()).collect();
    (!parts.is_empty()).then(|| PathBuf::from(parts.join("/")))
}

/// A relative PDB document name under `root`; `None` for absolute or `..` names.
fn relative_inside(root: &Path, doc: &str) -> Option<PathBuf> {
    let mut path = root.to_path_buf();
    for part in doc.split(['/', '\\']) {
        if part.is_empty() || part == "." || part == ".." || part.contains(':') {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

/// The folder holding `dll`'s decompiled sources when the PDB beside it is ILSpy's, extracting
/// them the first time.
fn decompiled_root(s: &Session, cache: &Path, dll: &Path) -> Option<PathBuf> {
    if let Some(known) = s.dotnet.lock().decompiled.get(dll) {
        return known.clone();
    }
    let root = (|| {
        let info = debug_info(&std::fs::read(dll).ok()?)?;
        let generated = std::fs::read(decompiled_pdb(cache, &info)?).ok()?;
        if std::fs::read(dll.with_file_name(&info.pdb)).ok()? != generated {
            return None;
        }
        let root = decompiled_sources(cache, &info)?;
        if !root.is_dir() {
            extract_sources(&generated, &root)?;
        }
        Some(root)
    })();
    s.dotnet.lock().decompiled.insert(dll.to_owned(), root.clone());
    root
}

/// Writes `pdb`'s embedded sources under `root` (all at once: a half-written folder never shows).
fn extract_sources(pdb: &[u8], root: &Path) -> Option<()> {
    let parent = root.parent()?;
    std::fs::create_dir_all(parent).ok()?;
    let tmp = tempfile::tempdir_in(parent).ok()?;
    for (doc, text) in crate::portable_pdb::embedded_sources(pdb)? {
        let Some(path) = relative_inside(tmp.path(), &doc) else { continue };
        std::fs::create_dir_all(path.parent()?).ok()?;
        std::fs::write(&path, text).ok()?;
    }
    // Another session may have extracted it meanwhile: theirs is the same.
    let _ = std::fs::rename(tmp.keep(), root);
    root.is_dir().then_some(())
}

/// Gives `dlls` ILSpy's PDB (generated once per assembly identity, cached) beside them.
async fn place_decompiled(
    ilspy: &Path,
    cache: &Path,
    dlls: Vec<PathBuf>,
    limit: Duration,
    report: &mut PrefetchReport,
) {
    use futures::StreamExt;
    let results: Vec<(PathBuf, Result<PathBuf, PlaceError>)> = futures::stream::iter(dlls)
        .map(|dll| async move {
            let r = decompile_one(ilspy, cache, &dll, limit).await;
            (dll, r)
        })
        .buffer_unordered(DECOMPILE_PARALLEL)
        .collect()
        .await;
    for (dll, r) in results {
        let name = dll.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        match r {
            Ok(pdb) => {
                report.placed.push(pdb);
                report.decompiled.push(name);
            }
            Err(PlaceError::ReadOnly) => {
                report.read_only.insert(dll.parent().map(Path::to_path_buf).unwrap_or_default());
            }
            Err(_) => report.not_decompiled.push(name),
        }
    }
    report.decompiled.sort();
    report.not_decompiled.sort();
}

async fn decompile_one(ilspy: &Path, cache: &Path, dll: &Path, limit: Duration) -> Result<PathBuf, PlaceError> {
    let info = std::fs::read(dll).ok().and_then(|b| debug_info(&b)).ok_or(PlaceError::Failed)?;
    let cached = decompiled_pdb(cache, &info).ok_or(PlaceError::Failed)?;
    if !cached.is_file() {
        let dir = cached.parent().ok_or(PlaceError::Failed)?;
        std::fs::create_dir_all(dir).map_err(|_| PlaceError::Failed)?;
        let out = tempfile::tempdir_in(dir).map_err(|_| PlaceError::Failed)?;
        let mut c = std::process::Command::new(ilspy);
        c.arg("-genpdb").arg("-o").arg(out.path()).arg(dll);
        let mut c = ide_core::process::prepare_tool_async(c, None).await.map_err(|_| PlaceError::Failed)?;
        c.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped());
        // Dropping the future on timeout kills ilspycmd.
        let output = tokio::time::timeout(limit, tokio::process::Command::from(c).kill_on_drop(true).output()).await;
        match output {
            Err(_) => {
                tracing::debug!("ilspycmd -genpdb {}: no result after {limit:?}", dll.display());
                return Err(PlaceError::Failed);
            }
            Ok(Ok(o)) if o.status.success() => {}
            Ok(Ok(o)) => {
                tracing::debug!("ilspycmd -genpdb {}: {}", dll.display(), String::from_utf8_lossy(&o.stderr));
                return Err(PlaceError::Failed);
            }
            Ok(Err(e)) => {
                tracing::debug!("ilspycmd -genpdb {}: {e}", dll.display());
                return Err(PlaceError::Failed);
            }
        }
        let pdb = std::fs::read_dir(out.path())
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdb")))
            .ok_or(PlaceError::Failed)?;
        std::fs::rename(pdb, &cached).map_err(|_| PlaceError::Failed)?;
    }
    let beside = dll.with_file_name(&info.pdb);
    let bytes = std::fs::read(&cached).map_err(|_| PlaceError::Failed)?;
    write_atomic(&beside, &bytes).map_err(|_| PlaceError::ReadOnly)?;
    Ok(beside)
}

fn placed_file(cache: &Path) -> PathBuf {
    cache.join("dotnet-symbols").join("placed.txt")
}

fn record_placed(cache: &Path, placed: &[PathBuf]) {
    if placed.is_empty() {
        return;
    }
    let file = placed_file(cache);
    let mut known: BTreeSet<String> =
        std::fs::read_to_string(&file).unwrap_or_default().lines().map(str::to_owned).collect();
    known.extend(placed.iter().map(|p| p.to_string_lossy().into_owned()));
    let _ = std::fs::create_dir_all(file.parent().unwrap());
    let _ = std::fs::write(&file, known.into_iter().map(|l| l + "\n").collect::<String>());
}

/// Removes the PDBs an earlier session put into `dirs` (they are cached): netcoredbg treats a
/// module whose PDB loads as user code, so Just My Code only holds without them. PDBs that
/// were there before (built or shipped with a package) are never listed, so never removed.
pub(crate) fn withdraw(cache: &Path, dirs: &[PathBuf]) -> usize {
    let file = placed_file(cache);
    let Ok(text) = std::fs::read_to_string(&file) else { return 0 };
    let (ours, others): (Vec<&str>, Vec<&str>) =
        text.lines().partition(|l| Path::new(l).parent().is_some_and(|d| dirs.iter().any(|x| x == d)));
    let removed = ours.iter().filter(|p| std::fs::remove_file(p).is_ok()).count();
    let _ = std::fs::write(&file, others.iter().map(|l| format!("{l}\n")).collect::<String>());
    removed
}

/// Before netcoredbg launches `program` with Just My Code on: takes back the PDBs a session
/// with it off put beside the app's and its framework's DLLs.
pub(crate) async fn withdraw_for(s: &Arc<Session>, program: &Path) {
    let Some(cache) = cache_root() else { return };
    if std::fs::metadata(placed_file(&cache)).map_or(true, |m| m.len() == 0) {
        return;
    }
    let (program, cwd, env) = (program.to_owned(), s.spec.cwd.clone(), s.spec.env.clone());
    let _ = tokio::task::spawn_blocking(move || {
        let mut dirs = framework_dirs(&program, &list_runtimes(&cwd, &env));
        dirs.extend(program.parent().map(Path::to_path_buf));
        withdraw(&cache, &dirs)
    })
    .await;
}

pub(crate) fn report_lines(r: &PrefetchReport) -> Vec<String> {
    let mut out = Vec::new();
    if r.loaded > 0 {
        out.push(format!("Loaded symbols for {} assemblies.\n", r.loaded));
    }
    if !r.missing.is_empty() {
        // Some may be decompiled below: only the others are stepped over.
        let skipped = if r.decompiled.is_empty() {
            ": their code is stepped over."
        } else {
            ". Those not decompiled below are stepped over."
        };
        out.push(format!("No symbols on the symbol servers for {}{skipped}\n", r.missing.join(", ")));
    }
    if !r.decompiled.is_empty() {
        out.push(format!(
            "Decompiled {} with ILSpy: their code is stepped through as decompiled C#.\n",
            r.decompiled.join(", ")
        ));
    }
    if !r.not_decompiled.is_empty() {
        out.push(format!("ILSpy couldn't decompile {}: their code is stepped over.\n", r.not_decompiled.join(", ")));
    }
    if r.no_decompiler {
        out.push("Install ILSpy (ilspycmd, Settings › Languages & Frameworks › Language Servers) to step through assemblies without symbols as decompiled C#.\n".into());
    }
    if r.offline {
        out.push(
            "The symbol servers can't be reached (offline?): external code without symbols is stepped over.\n".into(),
        );
    }
    for dir in &r.read_only {
        out.push(format!(
            "Can't write symbols into {} (read-only .NET install): its framework code is stepped over.\n",
            dir.display()
        ));
    }
    out
}

fn say(s: &Session, text: &str) {
    s.emit(ide_core::event::DebugEvent::Output { category: "console".into(), output: text.to_owned() });
}

fn list_runtimes(cwd: &Path, env: &[(String, String)]) -> String {
    let mut c = std::process::Command::new("dotnet");
    c.arg("--list-runtimes").current_dir(cwd).envs(env.iter().cloned());
    if !env.iter().any(|(k, _)| k.eq_ignore_ascii_case("PATH")) {
        c.env("PATH", ide_core::tool_path::search_path_in(cwd));
    }
    ide_core::process::prepare_tool(&mut c, None);
    c.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default()
}

#[cfg(test)]
#[path = "dotnet_symbols_tests.rs"]
mod tests;
