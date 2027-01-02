use criterion::{Criterion, black_box, criterion_group, criterion_main};
use ide_core::process::OwnershipState;
use ide_dap::testing::local_attach_sessions;
use std::time::Duration;

fn bench_local_debuggee_state(c: &mut Criterion) {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let (manager, sessions) = runtime.block_on(local_attach_sessions(8));
    runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(5), async {
            for &id in &sessions {
                while !matches!(manager.local_debuggee_state(id), OwnershipState::Live(_)) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        })
        .await
        .expect("the adapter did not report all debuggees");
    });

    c.benchmark_group("dap").bench_function("local_debuggee_state_8", |b| {
        b.iter(|| {
            for &id in &sessions {
                black_box(manager.local_debuggee_state(id));
            }
        });
    });

    for id in sessions {
        runtime.block_on(manager.stop(id)).unwrap();
    }
}

criterion_group!(benches, bench_local_debuggee_state);
criterion_main!(benches);
