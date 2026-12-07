//! Deleting an Xcode project's DerivedData (#6665 C6). Clean Build Folder is a run of
//! `ide_run::xcode_clean::KIND`; this is the part a run can't do: moving folders to the Trash.
use crate::Host;
use ide_command::command;
use ide_core::IdeResult;
use std::collections::BTreeMap;
use std::path::PathBuf;

async fn dirs(
    host: &Host,
    window: &str,
    cwd: Option<String>,
    params: BTreeMap<String, String>,
) -> IdeResult<Vec<PathBuf>> {
    let project = host.project(window)?;
    let dir = project.root.join(cwd.unwrap_or_default());
    let cache = project.cache_dir.clone();
    super::blocking(move || ide_run::xcode_clean::derived_data_dirs(&dir, &cache, &params)).await
}

/// The DerivedData folders [`xcode_delete_derived_data`] would delete for an `xcode`
/// configuration (its `cwd` and `params`), for the user to confirm.
#[command(trust = trusted)]
pub async fn xcode_derived_data(
    host: &Host,
    window: &str,
    cwd: Option<String>,
    params: BTreeMap<String, String>,
) -> IdeResult<Vec<String>> {
    Ok(dirs(host, window, cwd, params).await?.iter().map(|d| d.to_string_lossy().into_owned()).collect())
}

/// Moves the configuration's DerivedData folders to the Trash, then restarts sourcekit-lsp: a
/// build server config (xcode-build-server's `build_root`) reads build logs and the index there.
#[command(trust = trusted)]
pub async fn xcode_delete_derived_data(
    host: &Host,
    window: &str,
    cwd: Option<String>,
    params: BTreeMap<String, String>,
) -> IdeResult<Vec<String>> {
    let found = dirs(host, window, cwd, params).await?;
    let deleted = found.clone();
    super::blocking(move || found.iter().try_for_each(|d| ide_vfs::delete(d))).await?;
    let project = host.project(window)?;
    for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
        project.lsp.restart(server.id).await?;
    }
    Ok(deleted.iter().map(|d| d.to_string_lossy().into_owned()).collect())
}

ide_command::domain!(xcode_clean: xcode_derived_data, xcode_delete_derived_data);
