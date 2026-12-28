//! `cargo bench -p ide-host`: the plugin runtime budgets, checked by `pnpm perf:rust` against
//! `perf/budgets.json` › rust (`plugins/…`).
//!
//! - `load_50`: start-up load of 50 installed plugins (20 with code, 10
//!   languages with a syntax provider, 10 icon themes, 10 declarations only),
//!   from the contribution index; no Wasm is instantiated.
//! - `cold_activation`: an idle-reclaimed plugin's next command: activation
//!   from the precompiled component plus the call.
//! - `syntax_highlights_2k_lines`: an edit-path call (Solidity highlighting).
//! - `run_metrics_tick_8x1` and `run_metrics_tick_8x8`: one pass of the run-metrics thread
//!   over eight runs with one or eight processes each.

use criterion::{
    BatchSize, BenchmarkGroup, Criterion, black_box, criterion_group, criterion_main, measurement::WallTime,
};
use ide_core::process::{Ownership, OwnershipState};
use ide_core::{LanguageId, RunId};
use ide_host::plugins::{Consent, PluginHost};
use ide_plugin::{Invocation, Limits, RunMetricsEvent};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap()
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().flatten() {
        let name = e.file_name();
        if matches!(name.to_str(), Some("target" | "src" | "Cargo.lock" | ".gitignore")) {
            continue;
        }
        let dst = to.join(&name);
        if e.path().is_dir() { copy_dir(&e.path(), &dst) } else { std::fs::copy(e.path(), &dst).map(|_| ()).unwrap() }
    }
}

/// A copy of `src` installed under a new id (and new language / theme ids).
fn variant(work: &Path, src: &Path, n: usize, rename: &[(&str, String)]) -> PathBuf {
    let dir = work.join(format!("pkg{n}"));
    copy_dir(src, &dir);
    for file in ["plugin.toml", "languages/solidity.toml"] {
        let path = dir.join(file);
        if let Ok(mut text) = std::fs::read_to_string(&path) {
            for (from, to) in rename {
                text = text.replace(from, to);
            }
            std::fs::write(&path, text).unwrap();
        }
    }
    dir
}

/// An icon theme package of about a hundred file icons, like a real icon pack.
fn icon_theme(work: &Path) -> PathBuf {
    const ICONS: usize = 106;
    let dir = work.join("icons-src");
    std::fs::create_dir_all(dir.join("icons")).unwrap();
    let mut defs = serde_json::Map::new();
    let mut exts = serde_json::Map::new();
    for i in 0..ICONS {
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3" fill="#{:06x}"/><path fill="#fff" fill-opacity=".4" d="M4 1h5.6L13 4.4V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/></svg>"##,
            i * 2654435 % 0xff_ffff
        );
        std::fs::write(dir.join(format!("icons/i{i}.svg")), svg).unwrap();
        defs.insert(format!("i{i}"), format!("icons/i{i}.svg").into());
        exts.insert(format!("x{i}"), format!("i{i}").into());
    }
    let theme = serde_json::json!({ "iconDefinitions": defs, "file": "i0", "fileExtensions": exts });
    std::fs::write(dir.join("icons/theme.json"), theme.to_string()).unwrap();
    std::fs::write(
        dir.join("plugin.toml"),
        "id = \"bench.icons\"\nname = \"Icons\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.iconThemes]]\nid = \"material\"\nlabel = \"Icons\"\npath = \"icons/theme.json\"\n",
    )
    .unwrap();
    dir
}

fn sink() -> Arc<dyn ide_host::plugins::PluginEventSink> {
    Arc::new(|_: Option<&str>, _| {})
}

fn install_50(plugins: &Path, work: &Path) {
    let host = PluginHost::new(plugins.to_path_buf(), sink(), Limits::default()).unwrap();
    host.load_all();
    let root = repo();
    let mut n = 0;
    let mut install = |src: PathBuf, rename: Vec<(&str, String)>| {
        let pkg = variant(work, &src, n, &rename);
        n += 1;
        host.install_from_dir(&pkg, &Consent::default()).unwrap();
    };
    for i in 0..20 {
        install(
            root.join("crates/ide-plugin/tests/fixtures/hello"),
            vec![("id = \"hello\"", format!("id = \"bench.hello{i}\""))],
        );
    }
    for i in 0..10 {
        install(
            root.join("crates/ide-plugin/tests/fixtures/solidity"),
            vec![
                ("test.solidity", format!("bench.solidity{i}")),
                ("id = \"solidity\"", format!("id = \"solidity{i}\"")),
                ("extensions = [\"sol\"]", format!("extensions = [\"sol{i}\"]")),
                ("on-language:solidity", format!("on-language:solidity{i}")),
                ("id = \"forge-", format!("id = \"f{i}-")),
                ("id = \"hardhat-", format!("id = \"h{i}-")),
            ],
        );
    }
    let icons = icon_theme(work);
    for i in 0..10 {
        install(
            icons.clone(),
            vec![("bench.icons", format!("bench.icons{i}")), ("id = \"material\"", format!("id = \"material{i}\""))],
        );
    }
    for i in 0..10 {
        let dir = work.join(format!("static{i}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("plugin.toml"),
            format!(
                "id = \"bench.static{i}\"\nname = \"Static {i}\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
                 [[contributes.commands]]\nid = \"a\"\ntitle = \"Static {i}: A\"\nwhen = \"editorLang == rust\"\n"
            ),
        )
        .unwrap();
        host.install_from_dir(&dir, &Consent::default()).unwrap();
    }
}

fn metrics_children(count: usize, grandchildren: usize) -> Vec<Child> {
    let exe = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    for _ in 0..count {
        let child = Command::new(&exe)
            .env("OPENIDEA_METRICS_CHILD", grandchildren.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        children.push(child);
    }
    for child in &mut children {
        let mut stdout = BufReader::new(child.stdout.as_mut().unwrap());
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "ready");
    }
    children
}

fn bench_run_metrics_tick(g: &mut BenchmarkGroup<'_, WallTime>) {
    for (name, rows) in [("run_metrics_tick_8x1", 1), ("run_metrics_tick_8x8", 8)] {
        let mut children = metrics_children(8, rows - 1);
        let tmp = tempfile::tempdir().unwrap();
        let host = Arc::new(PluginHost::new(tmp.path().join("plugins"), sink(), Limits::default()).unwrap());
        let fixture = repo().join("crates/ide-plugin/tests/fixtures/run-metrics");
        host.install_from_dir(&fixture, &Consent::all()).unwrap();
        let invoke = |command| {
            let inv = Invocation { client: Some("main".into()), ..Default::default() };
            host.run_command("test.run-metrics", command, None, inv).unwrap()
        };
        invoke("subscribe");
        for (id, child) in (1..).zip(&children) {
            let pid = child.id();
            host.track_run_metrics("main", RunId(id), move || OwnershipState::Live(Ownership::Tree { root: pid }));
        }

        let mut now = Instant::now();
        let drain = || {
            assert!(host.wait_events(Duration::from_secs(5)));
            invoke("drain").unwrap()
        };
        host.sample_run_metrics_at(now);
        host.flush_events_at(now);
        let events: Vec<RunMetricsEvent> = serde_json::from_str(&drain()).unwrap();
        let samples = events.iter().filter_map(|e| match e {
            RunMetricsEvent::Sample { processes, truncated: false, .. } => Some(processes.len()),
            _ => None,
        });
        assert_eq!(samples.collect::<Vec<_>>(), vec![rows; children.len()]);

        g.bench_function(name, |b| {
            b.iter_batched(
                || {
                    drain();
                    now += Duration::from_secs(1);
                    now
                },
                |tick| host.sample_run_metrics_at(tick),
                BatchSize::PerIteration,
            )
        });
        for child in &mut children {
            assert!(child.wait().unwrap().success());
        }
    }
}

fn bench(c: &mut Criterion) {
    if let Ok(count) = std::env::var("OPENIDEA_METRICS_CHILD") {
        let mut children = metrics_children(count.parse().unwrap(), 0);
        println!("ready");
        std::io::stdout().flush().unwrap();
        std::io::stdin().read_line(&mut String::new()).unwrap();
        for child in &mut children {
            assert!(child.wait().unwrap().success());
        }
        return;
    }

    let tmp = tempfile::tempdir().unwrap();
    let plugins = tmp.path().join("plugins");
    install_50(&plugins, &tmp.path().join("work"));

    let mut g = c.benchmark_group("plugins");
    g.sample_size(20);
    g.bench_function("load_50", |b| {
        b.iter(|| {
            let host = PluginHost::new(plugins.clone(), sink(), Limits::default()).unwrap();
            host.load_all();
            assert_eq!(host.instances(), 0, "start-up instantiates no Wasm");
            black_box(host.list(None).plugins.len())
        })
    });

    let limits = Limits { idle_timeout: Some(Duration::ZERO), ..Limits::default() };
    let host = Arc::new(PluginHost::new(plugins.clone(), sink(), limits).unwrap());
    host.load_all();
    host.warm_component_cache();
    g.bench_function("cold_activation", |b| {
        b.iter(|| {
            host.tick();
            // Fails for want of an editor, after activating and running.
            let r = host.run_command("bench.hello0", "word-count", None, Invocation::default());
            black_box(r.is_err())
        })
    });

    let provider = host.syntax_provider();
    let lang = LanguageId::new("solidity0");
    let unit = "contract Token {\n    uint256 public total;\n    mapping(address => uint256) balances;\n    event Sent(address to, uint256 v);\n    function send(address to, uint256 v) public returns (bool) {\n        // move funds\n        balances[to] += v;\n        emit Sent(to, v);\n        return true;\n    }\n}\n";
    let text = unit.repeat(2000 / unit.lines().count());
    assert!(provider.highlights(&lang, &text).is_some());
    g.bench_function("syntax_highlights_2k_lines", |b| {
        b.iter(|| black_box(provider.highlights(&lang, &text).map(|t| t.len())))
    });
    bench_run_metrics_tick(&mut g);
    g.finish();
}

criterion_group!(benches, bench);
criterion_main!(benches);
