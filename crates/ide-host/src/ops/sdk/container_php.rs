//! The PHP of a Docker or Compose run target: its version and the Xdebug it loads, read by
//! running it once in a new container (the image's entrypoint and the service's dependencies
//! skipped), removed when it exits. Nothing is installed in the container.

use crate::Host;
use ide_command::command;
use ide_core::remote_settings::{RunTarget, RunTargetKind};
use ide_core::{IdeError, IdeResult};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

/// Building or pulling the image may come first.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// What a run target's PHP is.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContainerPhp {
    /// The run target's id and name.
    pub target: String,
    pub name: String,
    pub php_version: String,
    /// The Xdebug version; `None`: not loaded.
    pub xdebug: Option<String>,
}

/// Answers by project and target, as the target was configured when it was asked: a container
/// takes seconds to start, and the settings page asks each time it is shown.
static KNOWN: LazyLock<Mutex<HashMap<(PathBuf, String), ContainerPhp>>> = LazyLock::new(Default::default);

fn key(root: &Path, target: &RunTarget) -> (PathBuf, String) {
    (root.to_path_buf(), serde_json::to_string(target).unwrap_or_default())
}

/// The version of the PHP of the run target `target` (a Docker or Compose one) and of the Xdebug
/// it loads. Asked once per target configuration; `refresh` asks again (after the image changed).
#[command(trust = trusted)]
pub async fn sdk_container_php(host: &Host, window: &str, target: String, refresh: bool) -> IdeResult<ContainerPhp> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let settings = project.settings.effective();
    let target = ide_remote::service::run_target(&settings, &target)?;
    if !matches!(target.kind, RunTargetKind::Docker | RunTargetKind::Compose) {
        return Err(IdeError::invalid(format!("Run target '{}' is not a container", target.name)));
    }
    let key = key(&project.root, &target);
    if !refresh && let Some(known) = KNOWN.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(known.clone());
    }
    let endpoint = crate::ops::run::container::endpoint(&host.data_dir, &target)?;
    let root = project.root.clone();
    let found = host.blocking(move || probe(&endpoint, &root, &target)).await?;
    KNOWN.lock().unwrap_or_else(|e| e.into_inner()).insert(key, found.clone());
    Ok(found)
}

fn probe(endpoint: &ide_docker::DockerEndpoint, root: &Path, target: &RunTarget) -> IdeResult<ContainerPhp> {
    let args = ide_remote::docker::php_probe_args(target, root, ide_sdk::php::XDEBUG_PROBE)?;
    let out = ide_docker::cli(endpoint, Some(root), &args, PROBE_TIMEOUT, None)?;
    let (php_version, xdebug) = ide_sdk::php::parse_xdebug(&out).ok_or_else(|| {
        IdeError::invalid(format!("The PHP of run target '{}' printed no version: {out}", target.name))
    })?;
    Ok(ContainerPhp { target: target.id.clone(), name: target.name.clone(), php_version, xdebug })
}

ide_command::domain!(sdk_container_php: sdk_container_php);
