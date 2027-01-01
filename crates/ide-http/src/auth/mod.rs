//! OAuth 2.0 tokens for `{{$auth.token("id")}}` and `{{$auth.idToken("id")}}`, as in IntelliJ's
//! HTTP Client.
//!
//! `Security.Auth.<id>` of an environment file says how to get a token ([`config`]). Getting one
//! needs the network and preparing a request does not wait for it, so a run has three steps:
//! [`plan`] finds the configurations a request refers to, [`TokenStore::acquire`] gets their
//! tokens, and [`crate::prepare_run`] substitutes them ([`crate::RunInput::auth`]).
//!
//! A sign-in in the web browser ([`sign_in`]) needs the window: it gets
//! [`crate::HttpStreamEvent::SignIn`] and gives the browser's answer to [`TokenStore::answer`].

mod config;
mod sign_in;
mod store;

pub use config::AuthConfiguration;
pub use sign_in::{HttpSignIn, HttpSignInAnswer};
pub use store::{ShowSignIn, TokenStore};

use crate::env::Resolver;
use crate::{EnvSearch, Environments, RunInput, budget, exec, parse};
use ide_core::{CancellationToken, IdeResult};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::rc::Rc;

const PREFIX: &str = "$auth.";

/// Tokens by configuration id.
#[derive(Default, Clone)]
pub struct AuthTokens(HashMap<String, Issued>);

/// The tokens of one configuration.
#[derive(Clone)]
struct Issued {
    access: String,
    id: Option<String>,
    /// `Use ID Token`: `$auth.token` is the ID token.
    use_id: bool,
}

/// Which token a reference stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Token,
    Id,
}

impl AuthTokens {
    /// The token `name` (`$auth.token("id")`) stands for.
    pub(crate) fn get(&self, name: &str) -> Option<&str> {
        let (kind, id) = reference(name)?;
        let issued = self.0.get(id)?;
        if kind == Kind::Id || issued.use_id { issued.id.as_deref() } else { Some(&issued.access) }
    }
}

/// The token and the configuration id in `$auth.token("id")` or `$auth.idToken("id")`.
pub(crate) fn reference(name: &str) -> Option<(Kind, &str)> {
    let function = name.strip_prefix(PREFIX)?;
    let (kind, argument) = match function.strip_prefix("token") {
        Some(argument) => (Kind::Token, argument),
        None => (Kind::Id, function.strip_prefix("idToken")?),
    };
    let argument = argument.trim_start().strip_prefix('(')?.strip_suffix(')')?.trim();
    let id = ['"', '\'']
        .into_iter()
        .find_map(|quote| argument.strip_prefix(quote)?.strip_suffix(quote).filter(|id| !id.contains(quote)))?;
    Some((kind, id))
}

/// The auth configurations that request `input.index` needs a token of. Pre-request scripts do
/// not run, so a reference that only a script puts into a variable is not found.
pub fn plan(
    input: &RunInput<'_>,
    globals: &HashMap<String, String>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<AuthConfiguration>> {
    let budget = Rc::new(budget::Budget::unlimited(cancel));
    let parsed = parse::parse_cancellable(input.text, cancel)?;
    // `prepare_run` reports an index without a request.
    let Some(parse::Entry::Request(raw)) = parsed.entries.get(input.index as usize) else { return Ok(Vec::new()) };
    let envs = Environments::load_for_with_budget(
        input.env_file.or(input.file),
        EnvSearch { project_root: input.root, mount_root: input.env_mount, env_dir: input.env_dir },
        &budget,
    )?;
    let env_vars = envs.variables(input.env);
    let mentions = |text: &String| text.contains(PREFIX);
    let has_template = raw.body.iter().any(|part| matches!(part, parse::BodyPart::Template(_)));
    if !has_template
        && !input.text.contains(PREFIX)
        && !env_vars.values().chain(globals.values()).chain(input.overrides.iter().map(|(_, v)| v)).any(mentions)
    {
        return Ok(Vec::new());
    }
    let resolver = Resolver {
        overrides: input.overrides,
        file_vars: &parsed.variables,
        env: Rc::new(env_vars),
        globals,
        request_vars: &HashMap::new(),
        env_first: input.env.is_some(),
        dynamic: None,
        auth: None,
        budget: Rc::clone(&budget),
    };
    let mut unresolved = BTreeSet::new();
    for text in exec::templates(raw) {
        resolver.substitute(text, &mut unresolved);
    }
    let base_dir = input.file.and_then(Path::parent).or(input.root);
    for part in &raw.body {
        let parse::BodyPart::Template(path) = part else { continue };
        let path = resolver.substitute(path, &mut BTreeSet::new());
        // `prepare_run` reports a file that can't be read.
        let Ok(bytes) = budget.read(&exec::body_file_path(&path, base_dir)) else { continue };
        if let Ok(text) = std::str::from_utf8(&bytes) {
            resolver.substitute(text, &mut unresolved);
        }
    }
    budget.check()?;
    // By id: whether its ID token is needed.
    let mut ids = BTreeMap::new();
    for (kind, id) in unresolved.iter().filter_map(|name| reference(name)) {
        *ids.entry(id).or_insert(false) |= kind == Kind::Id;
    }
    ids.into_iter().map(|(id, id_token)| config::resolve(&envs, input.env, id, id_token)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_name_a_configuration() {
        for name in [r#"$auth.token("my api")"#, "$auth.token('my api')", r#"$auth.token ( "my api" )"#] {
            assert_eq!(reference(name), Some((Kind::Token, "my api")), "{name}");
        }
        assert_eq!(reference(r#"$auth.idToken("a")"#), Some((Kind::Id, "a")));
        for name in [
            "$auth",
            "$auth.token",
            "$auth.token()",
            "$auth.token(id)",
            r#"$auth.token("a", "b")"#,
            r#"$auth.token("a')"#,
            r#"$auth.token(")"#,
            "$auth.idToken()",
            r#"$auth.id("a")"#,
            r#"auth.token("a")"#,
        ] {
            assert_eq!(reference(name), None, "{name}");
        }
    }
}
