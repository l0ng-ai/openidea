//! What a dev container may use of this computer's Git. Logins are asked for outside the project,
//! so only this computer's own settings count.

use crate::cli;
use ide_core::{CancellationToken, IdeResult};
use std::collections::BTreeMap;
use std::path::Path;

/// The user name and password for `url` from the user's credential helpers or the IDE's saved ones,
/// without asking anybody. `outside` is a folder in no repository.
pub fn saved_login(outside: &Path, url: &str, cancel: &CancellationToken) -> IdeResult<Option<(String, String)>> {
    let (input, above) = (format!("url={url}\n\n"), outside.parent().unwrap_or(outside));
    let env = [("GIT_CEILING_DIRECTORIES", above.as_os_str())];
    let args = ["credential", "fill"];
    let out = cli::run_capture(outside, &args, Some(input.as_bytes()), cancel, 1 << 20, cli::Credentials::Saved, &env)?;
    let text = out.stdout_str();
    let value = |key: &str| text.lines().find_map(|l| l.strip_prefix(key)?.strip_prefix('=')).map(str::to_owned);
    Ok(value("username").zip(value("password")).filter(|_| out.code == Some(0)))
}

/// The user's own name and email for `project`, `includeIf "gitdir:…"` counted, by Git's keys. Not the
/// repository's own, which the container has.
pub fn user_identity(project: &Path, cancel: &CancellationToken) -> IdeResult<BTreeMap<String, String>> {
    let args = ["config", "-z", "--show-scope", "--includes", "--get-regexp", r"^user\.(name|email)$"];
    let text = cli::run_raw_env_cancellable(project, &args, None, &[], cancel)?.stdout_str();
    let fields: Vec<_> = text.split('\0').collect();
    let own = fields.as_chunks().0.iter().filter(|[scope, _]| matches!(*scope, "system" | "global"));
    Ok(own.filter_map(|[_, entry]| entry.split_once('\n')).map(|(k, v)| (k.to_owned(), v.to_owned())).collect())
}
