//! File › New Project (`ide-scaffold`). Its commands run in Restricted Mode: New Project writes
//! only where the user chose and runs no code of an open project.
use super::{blocking, blocking_value};
use crate::Host;
use crate::ops::Channel;
use ide_command::command;

use ide_core::{CancellationToken, IdeResult, IpcPath, RequestId};
use ide_scaffold::{CreateRequest, Field, GeneratorInfo, Requirement, ScaffoldEvent, Values};
use std::path::PathBuf;

/// The project generators File › New Project offers, in list order.
#[command(trust = always)]
pub fn scaffold_catalog() -> Vec<GeneratorInfo> {
    ide_scaffold::catalog()
}

/// The fields a generator's project service adds for `values`; cancellable with
/// `cancel_request(request)`.
#[command(trust = always)]
pub async fn scaffold_options(
    host: &Host,
    generator: String,
    values: Values,
    request: RequestId,
) -> IdeResult<Vec<Field>> {
    // Spring Initializr's Boot versions and dependencies…; empty for other generators.
    let cancel = host.begin_request(request);
    let result = blocking(move || ide_scaffold::options(&generator, &values, &cancel)).await;
    host.end_request(request);
    result
}

/// The programs a generator needs for `values`, and whether they are installed.
#[command(trust = always)]
pub async fn scaffold_requirements(host: &Host, generator: String, values: Values) -> IdeResult<Vec<Requirement>> {
    let configured = configured_goroot(host);
    blocking(move || {
        let goroot = goroot(configured, &generator, &values);
        ide_scaffold::requirements(&generator, &values, goroot.as_deref())
    })
    .await
}

/// The GOROOT chosen in the global settings (those of new projects).
fn configured_goroot(host: &Host) -> Option<PathBuf> {
    host.global_settings.read_effective(|s| ide_sdk::apply::absolute_setting_path(&s.languages.go.goroot))
}

/// The Go a generator that needs `go` runs: the GOROOT chosen in Settings; else `go` from `PATH`,
/// where a version manager picks it for the target folder; else, with no `go` on `PATH` (an app
/// started from the Dock or Finder), the first Go install found on this machine, as listed in
/// Settings › Languages › Go. Blocking: detection runs `go version`.
fn goroot(configured: Option<PathBuf>, generator: &str, values: &Values) -> Option<PathBuf> {
    configured.or_else(|| {
        if !ide_scaffold::needs_program(generator, values, "go") {
            return None;
        }
        let path = ide_core::process::host_var_os("PATH").unwrap_or_default();
        if ide_core::process::find_executable("go", &path).is_some() {
            return None;
        }
        ide_sdk::detect(ide_sdk::SdkKind::Go, None).into_iter().find_map(|sdk| sdk.home.map(IpcPath::into_path_buf))
    })
}

/// Whether a project named `name` cannot be created in `location`: something other than an
/// empty folder is already there.
#[command(trust = always)]
pub async fn scaffold_target_taken(location: PathBuf, name: String) -> IdeResult<bool> {
    blocking_value(move || ide_scaffold::target_taken(&location.join(name.trim()))).await
}

/// The first of `base`, `base1`, `base2`, … that names nothing in `location` yet.
#[command(trust = always)]
pub async fn scaffold_free_name(location: PathBuf, base: String) -> IdeResult<String> {
    blocking_value(move || ide_scaffold::free_name(&location, &base)).await
}

/// Creates a project, streaming progress through `on_event`, and returns its directory,
/// trusted. Cancellable with `cancel_request(request)`; a failed or cancelled run leaves nothing.
#[command(trust = always)]
pub async fn scaffold_create(
    host: &Host,
    req: CreateRequest,
    request: RequestId,
    on_event: Channel<ScaffoldEvent>,
) -> IdeResult<IpcPath> {
    create_project(host, req, request, on_event, host.begin_request(request), false).await
}

/// Creates a project in a new directory. The desktop asks about trust when it opens the result.
/// A separate command keeps an older server from silently accepting an existing empty folder.
#[command(trust = always)]
pub async fn scaffold_create_new(
    host: &Host,
    window: &str,
    req: CreateRequest,
    request: RequestId,
    on_event: Channel<ScaffoldEvent>,
) -> IdeResult<IpcPath> {
    let cancel = host.begin_window_request(window, request);
    create_project(host, req, request, on_event, cancel, true).await
}

async fn create_project(
    host: &Host,
    req: CreateRequest,
    request: RequestId,
    on_event: Channel<ScaffoldEvent>,
    cancel: CancellationToken,
    new_only: bool,
) -> IdeResult<IpcPath> {
    let configured = configured_goroot(host);
    let result = blocking(move || {
        let goroot = goroot(configured, &req.generator, &req.values);
        let create = if new_only { ide_scaffold::create_new } else { ide_scaffold::create };
        create(&req, goroot.as_deref(), &cancel, &|e| {
            let _ = on_event.send(e);
        })
    })
    .await;
    host.end_request(request);
    let dir = result?;
    if !new_only {
        host.set_project_trust(&dir, true, false).await?;
    }
    Ok(dir.into())
}

ide_command::domain!(
    scaffold:
    scaffold_catalog,
    scaffold_create,
    scaffold_create_new,
    scaffold_free_name,
    scaffold_options,
    scaffold_requirements,
    scaffold_target_taken,
);
