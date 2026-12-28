use criterion::{Criterion, black_box, criterion_group, criterion_main};
use ide_core::IdeEvent;
use ide_core::process::OwnershipState;
use ide_run::{ProcessManager, RunConfig, StartOptions};
use std::sync::{Arc, mpsc};
use std::time::Duration;

const CHILD: &str = "OPENIDEA_OWNERSHIP_CHILD";

fn bench_ownership_state(c: &mut Criterion) {
    if std::env::var_os(CHILD).is_some() {
        std::io::stdin().read_line(&mut String::new()).unwrap();
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let config = RunConfig {
        id: "bench".into(),
        name: "bench".into(),
        kind: "shell".into(),
        command: std::env::current_exe().unwrap().to_str().unwrap().into(),
        args: vec![],
        cwd: None,
        env: [(CHILD.into(), "1".into())].into(),
        detected: false,
        is_test: false,
        debug_adapter: None,
        allow_parallel: true,
        extras: Default::default(),
    };
    let manager = ProcessManager::new();
    let (tx, exited) = mpsc::channel();
    let sink = Arc::new(move |event| {
        if let IdeEvent::RunExited { code, .. } = event {
            let _ = tx.send(code);
        }
    });
    let mut runs = Vec::new();
    for _ in 0..8 {
        let run = manager.start(dir.path(), &config, &StartOptions::default(), sink.clone(), Box::new(|_| {})).unwrap();
        runs.push(run.id);
    }
    for &id in &runs {
        assert!(matches!(manager.ownership_state(id), OwnershipState::Live(_)));
    }

    c.benchmark_group("run").bench_function("ownership_state_8", |b| {
        b.iter(|| {
            for &id in &runs {
                black_box(manager.ownership_state(id));
            }
        });
    });

    for &id in &runs {
        manager.close_stdin(id).unwrap();
    }
    for _ in runs {
        assert_eq!(exited.recv_timeout(Duration::from_secs(10)).unwrap(), Some(0));
    }
}

criterion_group!(benches, bench_ownership_state);
criterion_main!(benches);
