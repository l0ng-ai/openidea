//! Profile formats: collapsed ("folded") stacks, V8 `.cpuprofile` JSON and
//! `perf script` text.

use crate::ProfileFrameKind;
use crate::tree::{FrameKey, TreeBuilder};
use serde_json::Value;
use std::collections::HashMap;
use std::io::BufRead;
use std::path::{Path, PathBuf};

/// A frame of a collapsed stack: `name (file:line)` (py-spy), otherwise just the name
/// (async-profiler `com/x/Y.m_[j]`, perf / stackcollapse output).
fn folded_frame(raw: &str, base: &Path) -> FrameKey {
    let raw = raw.trim();
    if let Some(open) = raw.rfind(" (")
        && raw.ends_with(')')
    {
        let inner = &raw[open + 2..raw.len() - 1];
        if let Some((file, line)) = inner.rsplit_once(':')
            && let Ok(line) = line.parse::<u32>()
        {
            let p = Path::new(file);
            let file = if p.is_absolute() { p.to_path_buf() } else { base.join(p) };
            return FrameKey {
                name: raw[..open].to_owned(),
                file: Some(file),
                line: Some(line.saturating_sub(1)),
                kind: ProfileFrameKind::Code,
            };
        }
    }
    // async-profiler frame type suffixes (`_[j]` JIT, `_[i]` interpreted, `_[k]` kernel…).
    let name = match raw.rfind("_[") {
        Some(i) if raw.ends_with(']') && raw.len() - i <= 5 => &raw[..i],
        _ => raw,
    };
    FrameKey::named(name)
}

/// The allocated type of an async-profiler allocation leaf (`byte[]_[i]`, `java.lang.String_[k]`).
fn allocated_type(raw: &str) -> Option<&str> {
    let raw = raw.trim();
    let name = raw.strip_suffix("_[i]").or_else(|| raw.strip_suffix("_[k]"))?;
    (!name.is_empty()).then_some(name)
}

/// Adds collapsed stacks (`root;caller;callee <count>` per line). With `allocation_leaf`
/// the last frame of a stack is the allocated type.
pub(crate) fn add_folded(b: &mut TreeBuilder, text: &str, base: &Path, allocation_leaf: bool) {
    for line in text.lines() {
        let line = line.trim_end();
        let Some((stack, count)) = line.rsplit_once(' ') else { continue };
        let Ok(count) = count.trim().parse::<f64>() else { continue };
        if stack.is_empty() || count <= 0.0 {
            continue;
        }
        let mut frames: Vec<&str> = stack.split(';').collect();
        let leaf = if allocation_leaf { frames.last().and_then(|f| allocated_type(f)) } else { None };
        if leaf.is_some() {
            frames.pop();
        }
        let stack = frames.into_iter().map(|f| folded_frame(f, base)).chain(leaf.map(FrameKey::allocated));
        b.add_stack(stack, count);
    }
}

fn url_path(url: &str) -> Option<PathBuf> {
    if let Some(rest) = url.strip_prefix("file://") {
        let decoded = percent_decode(rest);
        // `file:///C:/x` on Windows.
        let trimmed = if decoded.len() > 2 && decoded.as_bytes()[2] == b':' { &decoded[1..] } else { &decoded[..] };
        return Some(PathBuf::from(trimmed));
    }
    let p = Path::new(url);
    p.is_absolute().then(|| p.to_path_buf())
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let Some(hex) = s.get(i + 1..i + 3)
            && let Ok(b) = u8::from_str_radix(hex, 16)
        {
            out.push(b);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Whether a V8 CPU profile has frames from `root` outside `node_modules`.
pub(crate) fn cpuprofile_runs_code_of(json: &str, root: &Path) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(json) else { return false };
    // Node reports real paths (`/private/tmp` for `/tmp` on macOS).
    let real = std::fs::canonicalize(root).ok();
    let roots: Vec<&Path> = std::iter::once(root).chain(real.as_deref()).collect();
    v.get("nodes").and_then(Value::as_array).into_iter().flatten().any(|n| {
        let url = n.pointer("/callFrame/url").and_then(Value::as_str).unwrap_or_default();
        url_path(url).is_some_and(|p| {
            roots
                .iter()
                .any(|r| p.strip_prefix(r).is_ok_and(|rel| !rel.components().any(|c| c.as_os_str() == "node_modules")))
        })
    })
}

/// The file on disk of one `$vscode.locations` entry and its 0-based line. The entry lists a
/// frame's places in order: the source it was mapped to, then the script that ran, which a
/// page serves from a URL and has no file.
fn source_location(entry: &Value) -> Option<(PathBuf, u32)> {
    entry.get("locations")?.as_array()?.iter().find_map(|l| {
        let path = Path::new(l.pointer("/source/path")?.as_str()?);
        let line = l.get("lineNumber")?.as_u64()?;
        path.is_absolute().then(|| (path.to_path_buf(), line.saturating_sub(1) as u32))
    })
}

/// A speedscope file from `dotnet-trace`: one evented profile per thread, each stack starting
/// with `Process… / (Non-Activities) / Threads / Thread (id)` and ending in `CPU_TIME` while the
/// thread ran managed code. Only those intervals count: a blocked or sleeping thread's time
/// (`UNMANAGED_CODE_TIME`) is not CPU time. A stack without a `Thread (…)` frame is skipped.
/// Weights are milliseconds.
pub(crate) fn add_speedscope(b: &mut TreeBuilder, json: &str) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    struct File {
        shared: Shared,
        profiles: Vec<SpeedscopeProfile>,
    }
    #[derive(serde::Deserialize)]
    struct Shared {
        frames: Vec<Named>,
    }
    #[derive(serde::Deserialize)]
    struct Named {
        name: String,
    }
    #[derive(serde::Deserialize)]
    struct SpeedscopeProfile {
        #[serde(default)]
        events: Vec<Event>,
    }
    #[derive(serde::Deserialize)]
    struct Event {
        #[serde(rename = "type")]
        kind: String,
        frame: usize,
        at: f64,
    }
    let file: File = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let name = |i: usize| file.shared.frames.get(i).map(|f| f.name.as_str());
    for profile in &file.profiles {
        let mut stack: Vec<usize> = Vec::new();
        let mut last = None;
        for e in &profile.events {
            if let Some(at) = last
                && e.at > at
                && stack.last().is_some_and(|&f| name(f) == Some("CPU_TIME"))
                && let Some(thread) = stack.iter().position(|&f| name(f).is_some_and(|n| n.starts_with("Thread (")))
                && let Some(frames) = stack.get(thread + 1..stack.len() - 1)
                && !frames.is_empty()
                // A frame index past `shared.frames` makes the interval unreadable: skip it.
                && let Some(names) = frames.iter().map(|&f| name(f)).collect::<Option<Vec<_>>>()
            {
                b.add_stack(names.into_iter().map(FrameKey::named), e.at - at);
            }
            last = Some(e.at);
            match e.kind.as_str() {
                "O" => stack.push(e.frame),
                // A trace cut short by Stop can close frames it never opened.
                "C" => _ = stack.pop(),
                _ => {}
            }
        }
    }
    Ok(())
}

/// Adds a V8 CPU profile (`node --cpu-prof`), weighted by sampled time in milliseconds.
pub(crate) fn add_cpuprofile(b: &mut TreeBuilder, json: &str) -> Result<(), String> {
    let v: Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let nodes = v.get("nodes").and_then(Value::as_array).ok_or("no nodes")?;
    let mut by_id: HashMap<i64, &Value> = HashMap::new();
    let mut parent: HashMap<i64, i64> = HashMap::new();
    for n in nodes {
        let Some(id) = n.get("id").and_then(Value::as_i64) else { continue };
        by_id.insert(id, n);
        for c in n.get("children").and_then(Value::as_array).into_iter().flatten() {
            if let Some(c) = c.as_i64() {
                parent.insert(c, id);
            }
        }
    }
    // Self time per node: sample time deltas (µs); fall back to hit counts.
    let mut self_time: HashMap<i64, f64> = HashMap::new();
    let samples = v.get("samples").and_then(Value::as_array);
    let deltas = v.get("timeDeltas").and_then(Value::as_array);
    match (samples, deltas) {
        (Some(s), Some(d)) if s.len() == d.len() && !s.is_empty() => {
            // `timeDeltas[i]` is the time before sample `i`; it belongs to the previous sample.
            for (i, sample) in s.iter().enumerate() {
                let Some(id) = sample.as_i64() else { continue };
                let dt = d.get(i + 1).and_then(Value::as_f64).unwrap_or(0.0).max(0.0);
                *self_time.entry(id).or_default() += dt / 1000.0;
            }
        }
        _ => {
            for (id, n) in &by_id {
                let hits = n.get("hitCount").and_then(Value::as_f64).unwrap_or(0.0);
                if hits > 0.0 {
                    self_time.insert(*id, hits);
                }
            }
        }
    }
    // A recording made through a debugger (js-debug) says where each frame is in the sources.
    let mapped = v.pointer("/$vscode/locations").and_then(Value::as_array);
    let frame_of = |n: &Value| -> Option<FrameKey> {
        let cf = n.get("callFrame")?;
        let name = cf.get("functionName").and_then(Value::as_str).unwrap_or_default();
        let url = cf.get("url").and_then(Value::as_str).unwrap_or_default();
        if name == "(root)" {
            return None;
        }
        let name = if name.is_empty() { "(anonymous)".to_owned() } else { name.to_owned() };
        let (file, line) = n
            .get("locationId")
            .and_then(Value::as_u64)
            .and_then(|id| mapped?.get(id as usize))
            .and_then(source_location)
            .map(|(file, line)| (Some(file), Some(line)))
            .unwrap_or_else(|| {
                let file = url_path(url);
                let line = file
                    .as_ref()
                    .and(cf.get("lineNumber").and_then(Value::as_i64))
                    .filter(|l| *l >= 0)
                    .map(|l| l as u32);
                (file, line)
            });
        Some(FrameKey { name, file, line, kind: ProfileFrameKind::Code })
    };
    for (id, weight) in self_time {
        if weight <= 0.0 {
            continue;
        }
        let mut chain = Vec::new();
        let mut cur = Some(id);
        let mut guard = 0;
        while let Some(c) = cur {
            if let Some(f) = by_id.get(&c).and_then(|n| frame_of(n)) {
                chain.push(f);
            }
            cur = parent.get(&c).copied();
            guard += 1;
            if guard > 10_000 {
                break;
            }
        }
        chain.reverse();
        b.add_stack(chain, weight);
    }
    Ok(())
}

/// RFC 4180 records, as Python's `csv` module writes them.
fn csv_records(text: &str) -> Vec<Vec<String>> {
    let (mut records, mut record, mut field, mut quoted) = (Vec::new(), Vec::new(), String::new(), false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => field.extend(chars.next()),
            '"' if quoted => quoted = false,
            '"' if field.is_empty() => quoted = true,
            ',' if !quoted => record.push(std::mem::take(&mut field)),
            '\r' if !quoted => {}
            '\n' if !quoted => {
                record.push(std::mem::take(&mut field));
                records.push(std::mem::take(&mut record));
            }
            c => field.push(c),
        }
    }
    if !field.is_empty() || !record.is_empty() {
        record.push(field);
        records.push(record);
    }
    records
}

/// `(function, file, line)` of a memray stack.
type MemrayFrame<'a> = (&'a str, &'a str, u32);

/// The frames of a `stack_trace`. memray escapes nothing, so a frame ends at a `|` that
/// follows `;<line>`; any other `|` belongs to a path.
fn memray_frames(trace: &str) -> Vec<MemrayFrame<'_>> {
    let mut frames = Vec::new();
    let mut start = 0;
    for end in trace.match_indices('|').map(|(i, _)| i).chain([trace.len()]) {
        let frame = trace[start..end].split_once(';').and_then(|(name, rest)| {
            let (file, line) = rest.rsplit_once(';')?;
            Some((name, file, line.parse().ok()?))
        });
        if let Some(frame) = frame {
            frames.push(frame);
            start = end + 1;
        }
    }
    frames
}

/// Adds `memray transform csv`: one row per allocation site with its `size` in bytes and a
/// leaf-first `stack_trace` of `function;file;line` joined by `|`. The frames of `launcher`
/// and `runpy` below the program are left out. memray gives the line being executed, not the
/// function's, so a function (name and file) is one frame at its first line seen; two methods
/// of the same name in one file share it.
pub(crate) fn add_memray_csv(b: &mut TreeBuilder, text: &str, base: &Path, launcher: &Path) -> Result<(), String> {
    let records = csv_records(text);
    let header = records.first().ok_or("it is empty")?;
    let column = |name: &str| header.iter().position(|h| h == name).ok_or(format!("it has no `{name}` column"));
    let (size, trace) = (column("size")?, column("stack_trace")?);
    // `<out>/python_profile.py`, compared without what is above `<out>` (`/var` is `/private/var`).
    let tail: PathBuf = launcher.parent().and_then(Path::file_name).into_iter().chain(launcher.file_name()).collect();
    let mut stacks: Vec<(Vec<MemrayFrame>, f64)> = Vec::new();
    let mut first_line: HashMap<(&str, &str), u32> = HashMap::new();
    for row in &records[1..] {
        let (Some(bytes), Some(trace)) = (row.get(size).and_then(|v| v.parse::<f64>().ok()), row.get(trace)) else {
            // A capture cut short (the disk filled) ends in a partial row.
            continue;
        };
        let mut frames: Vec<MemrayFrame> = memray_frames(trace);
        frames.reverse();
        let own = frames
            .iter()
            .take_while(|(name, file, _)| {
                // `runpy` is frozen from 3.11 on, a file before.
                let runpy = *file == "<frozen runpy>"
                    || (Path::new(file).ends_with("runpy.py")
                        && ["_run_code", "_run_module_code", "run_path"].contains(name));
                runpy || Path::new(file).ends_with(&tail)
            })
            .count();
        // What the launcher itself allocated is not the program's.
        if own > 0 && own == frames.len() {
            continue;
        }
        frames.drain(..own);
        for &(name, file, line) in &frames {
            let first = first_line.entry((name, file)).or_insert(line);
            *first = (*first).min(line);
        }
        stacks.push((frames, bytes));
    }
    for (frames, bytes) in stacks {
        if frames.is_empty() {
            // A thread that runs no Python code.
            b.add_stack([FrameKey::named("<no Python stack>")], bytes);
            continue;
        }
        let stack = frames.into_iter().map(|(name, file, _)| {
            let source = (!file.starts_with('<')).then(|| base.join(file));
            let line = source.as_ref().map(|_| first_line[&(name, file)].saturating_sub(1));
            FrameKey { name: name.to_owned(), file: source, line, kind: ProfileFrameKind::Code }
        });
        b.add_stack(stack, bytes);
    }
    Ok(())
}

/// Adds `perf script` output: one sample per blank-line separated block,
/// a header line followed by leaf-first frames `  addr symbol+0x1f (dso)`.
/// Holds one sample at a time, so `text` can be of any length.
pub(crate) fn add_perf_script(b: &mut TreeBuilder, mut text: impl BufRead) -> std::io::Result<()> {
    let mut frames: Vec<FrameKey> = Vec::new();
    let mut in_sample = false;
    let mut flush = |frames: &mut Vec<FrameKey>| {
        if !frames.is_empty() {
            b.add_stack(frames.drain(..).rev(), 1.0);
        }
    };
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if text.read_until(b'\n', &mut bytes)? == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&bytes);
        if line.trim().is_empty() {
            flush(&mut frames);
            in_sample = false;
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            flush(&mut frames);
            in_sample = true;
            continue;
        }
        if !in_sample {
            continue;
        }
        let mut parts = line.trim().splitn(2, ' ');
        let _addr = parts.next();
        let rest = parts.next().unwrap_or("[unknown]").trim();
        // Drop the `(dso)` and the `+0x…` offset.
        let sym = rest.rfind(" (").map_or(rest, |i| &rest[..i]);
        let sym = sym.rfind("+0x").map_or(sym, |i| &sym[..i]);
        let sym = if sym.is_empty() { "[unknown]" } else { sym };
        frames.push(FrameKey::named(sym));
    }
    flush(&mut frames);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProfileMode;

    #[test]
    fn allocation_leaves_become_types() {
        let mut b = TreeBuilder::new();
        let text = "Alloc.main;Alloc.garbage;byte[]_[i] 541064184\n\
                    Alloc.main;Alloc.strings;java/lang/StringBuilder.toString;java.lang.String_[i] 6815731\n\
                    Alloc.main;Alloc.retained;byte[]_[k] 4112\n\
                    java.lang.String_[i] 524287\n";
        add_folded(&mut b, text, Path::new("/p"), true);
        let p = b.finish("async-profiler", "bytes", ProfileMode::Allocations);
        assert_eq!(p.total, 541064184.0 + 6815731.0 + 4112.0 + 524287.0);
        let kind = |n: &str| p.frames.iter().find(|f| f.name == n).unwrap().kind;
        assert_eq!(kind("byte[]"), ProfileFrameKind::AllocatedType);
        assert_eq!(kind("java.lang.String"), ProfileFrameKind::AllocatedType);
        assert_eq!(kind("Alloc.garbage"), ProfileFrameKind::Code);
        assert_eq!(kind("java/lang/StringBuilder.toString"), ProfileFrameKind::Code);
        assert_eq!(p.frames.iter().filter(|f| f.name == "byte[]").count(), 1, "_[i] and _[k] are one type");
    }

    #[test]
    fn cpu_mode_keeps_kernel_leaf_as_code() {
        let mut b = TreeBuilder::new();
        add_folded(&mut b, "java/lang/Thread.run;__psynch_cvwait_[k] 3\n", Path::new("/p"), false);
        let p = b.finish("async-profiler", "samples", ProfileMode::Cpu);
        assert!(p.frames.iter().all(|f| f.kind == ProfileFrameKind::Code));
        assert!(p.frames.iter().any(|f| f.name == "__psynch_cvwait"));
    }

    #[test]
    fn folded_stacks_with_py_spy_and_async_profiler_frames() {
        let mut b = TreeBuilder::new();
        let text = "<module> (main.py:10);compute (/abs/lib.py:5) 3\n\
                    <module> (main.py:10) 1\n\
                    java/lang/Thread.run_[j];com/x/App.work_[i] 2\n\
                    garbage\n";
        add_folded(&mut b, text, Path::new("/proj"), false);
        let p = b.finish("t", "samples", ProfileMode::Cpu);
        assert_eq!(p.total, 6.0);
        let compute = p.frames.iter().find(|f| f.name == "compute").unwrap();
        assert_eq!(compute.file.as_deref(), Some(Path::new("/abs/lib.py")));
        assert_eq!(compute.line, Some(4));
        let module = p.frames.iter().find(|f| f.name == "<module>").unwrap();
        assert_eq!(module.file.as_deref(), Some(Path::new("/proj/main.py")));
        assert!(p.frames.iter().any(|f| f.name == "com/x/App.work"));
    }

    #[test]
    fn cpuprofile_project_code_detection() {
        let profile = |url: &str| {
            format!(r#"{{"nodes":[{{"id":1,"callFrame":{{"functionName":"f","url":"{url}","lineNumber":0}}}}]}}"#)
        };
        let root = Path::new("/work/app");
        assert!(cpuprofile_runs_code_of(&profile("file:///work/app/src/index.ts"), root));
        assert!(!cpuprofile_runs_code_of(&profile("file:///work/app/node_modules/pnpm/dist/pnpm.cjs"), root));
        assert!(!cpuprofile_runs_code_of(&profile("file:///home/u/.cache/node/corepack/pnpm/lib/main.js"), root));
        assert!(!cpuprofile_runs_code_of(&profile("node:internal/main"), root));
    }

    #[test]
    fn cpuprofile_weights_by_time() {
        let json = r#"{"nodes":[
            {"id":1,"callFrame":{"functionName":"(root)","url":"","lineNumber":-1},"children":[2]},
            {"id":2,"callFrame":{"functionName":"main","url":"file:///app/my%20dir/index.js","lineNumber":3},"children":[3,4]},
            {"id":3,"callFrame":{"functionName":"","url":"file:///app/my%20dir/index.js","lineNumber":7}},
            {"id":4,"callFrame":{"functionName":"(garbage collector)","url":"","lineNumber":-1}}],
            "startTime":0,"endTime":10,"samples":[3,3,2,4],"timeDeltas":[0,1000,2000,500]}"#;
        let mut b = TreeBuilder::new();
        add_cpuprofile(&mut b, json).unwrap();
        let p = b.finish("node", "ms", ProfileMode::Cpu);
        // Sample i gets delta i+1: 3→1ms, 3→2ms, 2→0.5ms, 4→0.
        assert!((p.total - 3.5).abs() < 1e-9);
        let main = p.frames.iter().find(|f| f.name == "main").unwrap();
        assert_eq!(main.file.as_deref(), Some(Path::new("/app/my dir/index.js")));
        assert_eq!(main.line, Some(3));
        assert!(p.frames.iter().any(|f| f.name == "(anonymous)"));
        assert!(add_cpuprofile(&mut TreeBuilder::new(), "{}").is_err());
    }

    #[test]
    fn cpuprofile_frames_take_the_source_a_debugger_mapped_them_to() {
        // js-debug's recording of a page: scripts are URLs, and `$vscode.locations` holds where
        // each frame is in the sources (1-based lines), first the mapped file, then the script.
        let json = r#"{"nodes":[
            {"id":1,"callFrame":{"functionName":"(root)","url":"","lineNumber":-1},"children":[2,3,4]},
            {"id":2,"callFrame":{"functionName":"increment","url":"http://localhost:5173/src/App.vue","lineNumber":40},"hitCount":3,"locationId":0},
            {"id":3,"callFrame":{"functionName":"inline","url":"http://localhost:5173/","lineNumber":9},"hitCount":1,"locationId":1},
            {"id":4,"callFrame":{"functionName":"(idle)","url":"","lineNumber":-1},"hitCount":1,"locationId":2}],
            "$vscode":{"rootPath":"/work/shop","locations":[
              {"locations":[
                {"lineNumber":13,"columnNumber":10,"source":{"path":"/work/shop/src/App.vue","sourceReference":0}},
                {"lineNumber":41,"columnNumber":21,"source":{"path":"localhost꞉5173/src/App.vue","sourceReference":7}}]},
              {"locations":[{"lineNumber":10,"columnNumber":1,"source":{"path":"localhost꞉5173/","sourceReference":9}}]},
              {"locations":[]}]}}"#;
        let app = if cfg!(windows) { r"C:\work\shop\src\App.vue" } else { "/work/shop/src/App.vue" };
        let json = json.replace("\"/work/shop/src/App.vue\"", &serde_json::to_string(app).unwrap());
        let mut b = TreeBuilder::new();
        add_cpuprofile(&mut b, &json).unwrap();
        let p = b.finish("node", "samples", ProfileMode::Cpu);
        let frame = |name: &str| p.frames.iter().find(|f| f.name == name).unwrap();
        assert_eq!(frame("increment").file.as_deref(), Some(Path::new(app)));
        assert_eq!(frame("increment").line, Some(12));
        // No file on disk behind the frame: it stays without one.
        assert_eq!((frame("inline").file.as_deref(), frame("inline").line), (None, None));
        assert_eq!(frame("(idle)").file, None);
    }

    #[test]
    fn cpuprofile_without_deltas_uses_hit_counts() {
        let json = r#"{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","url":""},"children":[2]},
            {"id":2,"callFrame":{"functionName":"f","url":"node:internal/x"},"hitCount":4}]}"#;
        let mut b = TreeBuilder::new();
        add_cpuprofile(&mut b, json).unwrap();
        let p = b.finish("node", "samples", ProfileMode::Cpu);
        assert_eq!(p.total, 4.0);
        assert_eq!(p.frames.iter().find(|f| f.name == "f").unwrap().file, None);
    }

    #[test]
    fn perf_script_blocks_become_stacks() {
        let text = "app 123 100.0:     250000 cpu-clock:\n\
                    \t    55d0c1 app::work+0x12 (/bin/app)\n\
                    \t    55d0b0 main+0x20 (/bin/app)\n\
                    \n\
                    app 123 100.1:     250000 cpu-clock:\n\
                    \t    55d0b0 main+0x20 (/bin/app)\n\
                    \t    ffffff [unknown] ([kernel.kallsyms])\n";
        let mut b = TreeBuilder::new();
        add_perf_script(&mut b, text.as_bytes()).unwrap();
        let p = b.finish("perf", "samples", ProfileMode::Cpu);
        assert_eq!(p.total, 2.0);
        let root = &p.nodes[0];
        let names: Vec<&str> =
            root.children.iter().map(|c| p.frames[p.nodes[*c as usize].frame as usize].name.as_str()).collect();
        assert!(names.contains(&"main") && names.contains(&"[unknown]"));
        assert!(p.frames.iter().any(|f| f.name == "app::work"));
    }

    #[test]
    fn perf_script_text_is_read_leniently() {
        // Not UTF-8, CRLF, no `+0x…`, no symbol at all, frames without a header, no final newline.
        let text = b"\t  1 stray+0x1 (/bin/app)\n\
                     app 1 1.0: cpu-clock:\r\n\t  1 caf\xe9+0x1 (/bin/app)\r\n\t  2 main (/bin/app)\r\n\r\n\
                     app 1 1.1: cpu-clock:\n\t  3\n\t  2 main (/bin/app)";
        let mut b = TreeBuilder::new();
        add_perf_script(&mut b, &text[..]).unwrap();
        let p = b.finish("perf", "samples", ProfileMode::Cpu);
        assert_eq!(p.total, 2.0);
        let names: Vec<&str> = p.frames.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, ["all", "main", "caf\u{fffd}", "[unknown]"]);
    }

    const MEMRAY: &str = "allocator,num_allocations,size,tid,thread_name,stack_trace\r\n";

    fn memray(rows: &str) -> Result<crate::Profile, String> {
        let mut b = TreeBuilder::new();
        add_memray_csv(&mut b, &format!("{MEMRAY}{rows}"), Path::new("/p"), Path::new("/tmp/run1/python_profile.py"))?;
        Ok(b.finish("memray", "bytes", crate::ProfileMode::Allocations))
    }

    fn frame<'a>(p: &'a crate::Profile, name: &str) -> &'a crate::ProfileFrame {
        p.frames.iter().find(|f| f.name == name).unwrap_or_else(|| panic!("no {name}"))
    }

    #[test]
    fn memray_stacks_are_leaf_first_and_lose_the_launcher() {
        let p = memray(concat!(
            // Two lines of `grow`, called from the module; below it the launcher and runpy.
            "MALLOC,2,100,1,0x1,grow;/p/a.py;7|<module>;main.py;3|run_path;<frozen runpy>;294|run;/private/tmp/run1/python_profile.py;55\r\n",
            "MALLOC,1,50,1,0x1,grow;/p/a.py;5|<module>;main.py;3|run;/tmp/run1/python_profile.py;55\r\n",
            // The launcher's own, a thread without Python frames, `-c` code and a frozen module.
            "MALLOC,1,999,1,0x1,main;/tmp/run1/python_profile.py;130\r\n",
            "MALLOC,1,8,2,0x2,\r\n",
            "MALLOC,1,4,1,0x1,f;<frozen os>;3|<module>;<string>;0\r\n",
        ))
        .unwrap();
        assert_eq!(p.total, 162.0);
        let grow = frame(&p, "grow");
        assert_eq!(grow.file.as_deref(), Some(Path::new("/p/a.py")));
        assert_eq!(grow.line, Some(4), "one frame at the first line seen");
        assert_eq!(p.methods.iter().filter(|m| p.frames[m.frame as usize].name == "grow").count(), 1);
        assert_eq!(
            frame(&p, "<module>").file.as_deref(),
            Some(Path::new("/p/main.py")),
            "relative to the run's folder"
        );
        assert!(p.frames.iter().all(|f| f.name != "run_path" && f.name != "main" && f.name != "run"));
        assert_eq!((frame(&p, "f").file.clone(), frame(&p, "f").line), (None, None));
        frame(&p, "<no Python stack>");
    }

    #[test]
    fn memray_quoted_fields_non_ascii_names_and_the_users_own_launcher_name() {
        let p = memray(concat!(
            "MALLOC,1,10,1,\"worker, \"\"2\"\"\nx\",\"成长;/p/数据, 一;x/a.py;2\"\n",
            "MALLOC,1,5,1,0x1,mine;/p/python_profile.py;9\n",
            // Cut short while being written.
            "MALLOC,1,7\n",
        ))
        .unwrap();
        assert_eq!(p.total, 15.0);
        assert_eq!(frame(&p, "成长").file.as_deref(), Some(Path::new("/p/数据, 一;x/a.py")));
        frame(&p, "mine");
    }

    #[test]
    fn memray_pipes_in_paths_and_unfrozen_runpy() {
        let p = memray(concat!(
            "MALLOC,1,10,1,0x1,f;/p/a|b/x.py;2|<module>;/p/a|b/x.py;4|_run_code;/usr/lib/python3.10/runpy.py;86",
            "|run;/tmp/run1/python_profile.py;55\n",
        ))
        .unwrap();
        assert_eq!(frame(&p, "f").file.as_deref(), Some(Path::new("/p/a|b/x.py")));
        assert_eq!(p.frames.len(), 3, "all, f and <module>: {:?}", p.frames);
    }

    #[test]
    fn memray_reports_without_rows_or_columns() {
        assert!(memray("").unwrap().methods.is_empty());
        let mut b = TreeBuilder::new();
        let parse = |b: &mut TreeBuilder, text| add_memray_csv(b, text, Path::new("/p"), Path::new("/o/l.py"));
        assert!(parse(&mut b, "").is_err());
        assert!(parse(&mut b, "a,b\n1,2\n").unwrap_err().contains("size"));
    }
}
