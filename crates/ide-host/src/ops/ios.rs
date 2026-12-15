//! iOS Simulators for Xcode projects, through `xcrun simctl` on the project host.
use crate::Host;
use ide_command::command;
use ide_core::{IdeError, IdeResult};
use ide_run::simulator::{self, IosSimulator};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

/// The available iOS simulators, booted first, then the paired iPhones and iPads; `None` outside
/// macOS or when the project has no Xcode project or workspace at its root. Asked again whenever
/// the chooser opens: `simctl` has no change feed, and one listing takes a fraction of a second.
#[command(trust = trusted)]
pub async fn ios_simulators(host: &Host, window: &str) -> IdeResult<Option<Vec<IosSimulator>>> {
    let root = host.project(window)?.root.clone();
    if !cfg!(target_os = "macos") || !simulator::is_xcode_project(&root) {
        return Ok(None);
    }
    blocking(move || simulator::list(&root)).await.map(Some)
}

/// Boots a simulator; returns once it is booted.
#[command(trust = trusted)]
pub async fn ios_simulator_boot(_host: &Host, udid: String) -> IdeResult<()> {
    blocking(move || simulator::boot(&udid)).await
}

#[command(trust = trusted)]
pub async fn ios_simulator_shutdown(_host: &Host, udid: String) -> IdeResult<()> {
    blocking(move || simulator::shutdown(&udid)).await
}

/// Opens Simulator.app (Device Hub in Xcode 27) of the project's Xcode.
#[command(trust = trusted)]
pub async fn ios_simulator_open_app(host: &Host, window: &str) -> IdeResult<()> {
    let root = host.project(window)?.root.clone();
    blocking(move || simulator::open_app(&root)).await
}

ide_command::domain!(ios: ios_simulators, ios_simulator_boot, ios_simulator_shutdown, ios_simulator_open_app);
