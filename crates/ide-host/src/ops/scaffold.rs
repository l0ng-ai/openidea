//! File › New Project (`ide-scaffold`). Its commands run in Restricted Mode: New Project writes
//! only where the user chose and runs no code of an open project.
use super::{blocking, blocking_value};
use crate::Host;
use crate::ops::Channel;
use ide_command::command;

use ide_core::{IdeResult, IpcPath, RequestId};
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
    let goroot = goroot(host);
    blocking(move || ide_scaffold::requirements(&generator, &values, goroot.as_deref())).await
}

/// The GOROOT chosen in the global settings (those of new projects). Without one, `go` comes
/// from `PATH`, where a version manager picks it for the target folder.
fn goroot(host: &Host) -> Option<PathBuf> {
    host.global_settings.read_effective(|s| ide_sdk::apply::absolute_setting_path(&s.languages.go.goroot))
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
    // Trusted because the user just created it; a failed or cancelled run leaves no files behind.
    let cancel = host.begin_request(request);
    let goroot = goroot(host);
    let result = blocking(move || {
        ide_scaffold::create(&req, goroot.as_deref(), &cancel, &|e| {
            let _ = on_event.send(e);
        })
    })
    .await;
    host.end_request(request);
    let dir = result?;
    host.set_project_trust(&dir, true, false).await?;
    Ok(dir.into())
}

ide_command::domain!(
    scaffold:
    scaffold_catalog,
    scaffold_create,
    scaffold_free_name,
    scaffold_options,
    scaffold_requirements,
    scaffold_target_taken,
);
