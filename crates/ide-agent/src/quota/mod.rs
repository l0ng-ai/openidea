//! Subscription windows for connected agents. Never query the IDE user's account
//! for a remote process or a different model service.
use super::AgentSource;
use super::provider::{Driver, ProviderSpec};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::io::AsyncReadExt;

mod account;
mod parse;
#[cfg(test)]
mod tests;

const MAX_BODY: u64 = 512 * 1024;

pub(super) enum Source {
    Native,
    Agent(Box<ProviderSpec>),
    Service(account::Api, String),
}

impl Source {
    pub(super) fn for_session(spec: ProviderSpec, remote: bool) -> Option<Self> {
        if let Some(service) = &spec.service {
            if remote {
                return None;
            }
            let api = account::Api::service(&service.base_url)?;
            return Some(Self::Service(api, service.api_key.clone().filter(|key| !key.is_empty())?));
        }
        if spec.driver != Driver::Acp {
            return Some(Self::Native);
        }
        if remote || (spec.source == AgentSource::Custom && spec.base.is_none()) {
            return None;
        }
        match spec.base_id() {
            "codex-acp" | "claude-acp" | "opencode" | "cursor" | "kimi" | "gemini" | "hermes" | "omp" | "jcode" => {
                Some(Self::Agent(Box::new(spec)))
            }
            // Legacy ACP Registry builds shipped `agy_acp_server.par` (no `acp` subcommand or `usage`).
            "antigravity-acp" if spec.args.iter().any(|a| a == "acp") => Some(Self::Agent(Box::new(spec))),
            _ => None,
        }
    }

    pub(super) async fn read(&self, model: Option<&str>) -> Option<Value> {
        match self {
            Self::Native => None,
            Self::Service(api, key) => api.read(key).await,
            Self::Agent(spec) => {
                let env = Environment(&spec.env);
                match spec.base_id() {
                    "cursor" => account::cursor(&env).await,
                    "kimi" => account::kimi(&env).await,
                    "opencode" => account::opencode(&env, model).await,
                    "codex-acp" => account::codex(&env).await,
                    "claude-acp" => account::claude(&env).await,
                    "gemini" => account::gemini(&env).await,
                    "antigravity-acp" => {
                        let home = env.home()?;
                        let run = |args: &[&str]| {
                            let mut command = tokio::process::Command::new(&spec.command);
                            command.envs(spec.env.iter().map(|(k, v)| (k, v))).current_dir(&home);
                            command.args(args);
                            output(command)
                        };
                        let bytes = match run(&["usage", "--json"]).await {
                            Some(bytes) => bytes,
                            // Antigravity CLIs before 1.5.22 lack the `usage` subcommand.
                            None => run(&["-p", "/usage", "--output-format", "json"]).await?,
                        };
                        let data = serde_json::from_slice(&bytes).ok()?;
                        parse::cli("antigravity-acp", &data, model)
                    }
                    id => {
                        let mut command = tokio::process::Command::new(&spec.command);
                        command.envs(spec.env.iter().map(|(k, v)| (k, v))).current_dir(env.home()?);
                        command.args(["usage", "--json"]);
                        let selection = match id {
                            "omp" => {
                                command.arg("--redact");
                                model.and_then(|m| m.split_once('/'))
                            }
                            "hermes" => model.and_then(|m| m.split_once(':')),
                            _ => None,
                        };
                        if let Some((provider, _)) = selection {
                            if provider.is_empty()
                                || provider.starts_with('-')
                                || provider.contains(char::is_whitespace)
                            {
                                return None;
                            }
                            command.arg("--provider").arg(provider);
                        }
                        let data = serde_json::from_slice(&output(command).await?).ok()?;
                        parse::cli(id, &data, model)
                    }
                }
            }
        }
    }
}

struct Environment<'a>(&'a [(String, String)]);
impl Environment<'_> {
    fn get(&self, key: &str) -> Option<String> {
        self.0
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .or_else(|| std::env::var(key).ok())
            .filter(|v| !v.trim().is_empty())
    }
    fn home(&self) -> Option<PathBuf> {
        self.get("HOME").or_else(|| self.get("USERPROFILE")).map(PathBuf::from).filter(|p| p.is_absolute())
    }
}

async fn file(path: &Path) -> Option<Value> {
    if !path.is_absolute() {
        return None;
    }
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() || meta.len() > MAX_BODY {
        return None;
    }
    let mut buf = Vec::new();
    tokio::fs::File::open(path).await.ok()?.take(MAX_BODY + 1).read_to_end(&mut buf).await.ok()?;
    serde_json::from_slice(&buf).ok()
}

async fn output(mut command: tokio::process::Command) -> Option<Vec<u8>> {
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child =
        command.kill_on_drop(true).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut buf = Vec::new();
    child.stdout.take()?.take(MAX_BODY + 1).read_to_end(&mut buf).await.ok()?;
    if buf.len() as u64 > MAX_BODY || !child.wait().await.ok()?.success() {
        return None;
    }
    Some(buf)
}
