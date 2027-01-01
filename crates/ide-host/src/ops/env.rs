//! Reload Environment: new child processes get the login shell's current environment
//! (and, on the remote server, the project's `remoteEnv`) without a restart.
use crate::Host;
use crate::environment::EnvReloaded;
use ide_command::command;
use ide_core::{IdeEvent, IdeResult};
use std::sync::Arc;

/// Reload Environment: new child processes get the login shell's current environment
/// (and the project's `remoteEnv` on a remote host); running ones keep theirs.
#[command(trust = always)]
pub async fn env_reload(host: &Arc<Host>, window: &str) -> IdeResult<EnvReloaded> {
    // Re-reads the login shell (and the window's project `remoteEnv` where it applies);
    // running terminals and processes keep their environment.
    let root = host.project(window).ok().filter(|p| !p.light && p.is_trusted()).map(|p| p.root.clone());
    let sink = host.window_sink(window);
    let h = host.clone();
    host.blocking(move || {
        let reloaded = h.environment.reload(root.as_deref(), &sink, || {
            // The login shell is every project's: their Android SDK and `PATH` follow it.
            ide_core::project_env::host_changed();
            for project in h.projects() {
                crate::android_env::apply(&project);
            }
        })?;
        // Toolchain discovery reads `PATH`, `VIRTUAL_ENV` and the other variables: detect again.
        crate::ops::sdk::invalidate_sdk_detect_cache();
        // The SDK Settings › Android shows may come from the login shell or an `.envrc` even where
        // `apply` stored nothing new: an open page asks again (no file is read for the others).
        for project in h.projects().into_iter().filter(|p| !p.light) {
            project.sink.emit(IdeEvent::AndroidSdkChanged { root: project.root.clone().into() });
        }
        Ok(reloaded)
    })
    .await
}

ide_command::domain!(env: env_reload);
