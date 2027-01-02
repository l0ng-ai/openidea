//! Agents and how to launch them: the built-in ones, plus user-defined agents from
//! `<config>/agents/<id>.toml` (written by hand, or by installing one from the ACP
//! Registry, see `registry`).

use crate::{
    AcpImportOutcome, AgentCommandReadOnlyReason, AgentExecutable, AgentExecutables, AgentIcon, AgentProvider,
    AgentSource, ClaudeAuthStatus, CustomAgentInput, EnvSecrets, GhAuthAccount, SessionHistory,
};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub(crate) const COPILOT_GITHUB_ACCOUNT_ENV: &str = "OPENIDEA_COPILOT_GITHUB_ACCOUNT";

/// The protocol an agent speaks. Native ones run behind an in-process ACP endpoint
/// (`native`), so tasks see every agent as ACP and read features from its capabilities.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Driver {
    #[default]
    Acp,
    /// `codex app-server`.
    Codex,
    /// `claude` in stream-json mode.
    Claude,
    /// `copilot --headless --no-auto-update --stdio`.
    Copilot,
}

impl Driver {
    /// Whether a model the agent doesn't list can be sent to it, as relay services need. The
    /// others only take a value from the list they report.
    pub(crate) fn accepts_any_model(self) -> bool {
        matches!(self, Driver::Codex | Driver::Claude)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProviderSpec {
    pub id: String,
    pub name: String,
    pub driver: Driver,
    pub command: String,
    pub managed_cli: Option<String>,
    pub args: Vec<String>,
    /// Number of trailing arguments added by the built-in agent's settings.
    pub additional_args_len: usize,
    pub service: Option<ide_ai::ResolvedModel>,
    pub env: Vec<(String, String)>,
    /// How to sign in when the agent reports it needs authentication.
    pub login_hint: String,
    pub source: AgentSource,
    /// The built-in agent an instance copies (its identity); `None` for every other agent.
    pub base: Option<String>,
    pub icon: IconFiles,
}

/// The image files an agent file names for its logo, as written there.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct IconFiles {
    pub light: Option<String>,
    pub dark: Option<String>,
    /// They come from the file of the built-in agent this one copies.
    pub inherited: bool,
}

impl IconFiles {
    fn is_empty(&self) -> bool {
        self.light.is_none() && self.dark.is_none()
    }

    /// The images for the UI. A file that cannot be used leaves the agent with its default logo.
    fn describe(&self, id: &str) -> Option<AgentIcon> {
        let image = |file: &Option<String>| {
            let file = file.as_deref()?;
            read_icon(file).map_err(|e| tracing::warn!("agent {id}: {}", e.message)).ok()
        };
        (!self.is_empty()).then(|| AgentIcon {
            file: self.light.clone().filter(|_| !self.inherited),
            file_dark: self.dark.clone().filter(|_| !self.inherited),
            url: image(&self.light),
            url_dark: image(&self.dark),
            registry_url: None,
        })
    }
}

/// An agent file's icon (an absolute path, or one under `~`) as a `data:` URI.
fn read_icon(file: &str) -> IdeResult<String> {
    let path = PathBuf::from(expand_home(file));
    let image = if path.is_absolute() {
        crate::plugins::icons::read_image_file(&path)
    } else {
        Err("its path is not absolute".into())
    };
    image.map_err(|e| IdeError::invalid(format!("cannot use the icon {file}: {e}")))
}

/// `(id, name, driver, command line, sign-in hint)`. npm adapters are pinned so a
/// session's protocol does not change under the user.
const BUILTIN: &[(&str, &str, Driver, &[&str], &str)] = &[
    ("claude", "Claude Code", Driver::Claude, &["claude"], "Run `claude auth login` in a terminal."),
    ("codex", "Codex", Driver::Codex, &["codex", "app-server"], "Run `codex login` in a terminal."),
    (
        "claude-acp",
        "Claude Code (ACP)",
        Driver::Acp,
        &["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.97.0"],
        "Run `claude auth login` in a terminal.",
    ),
    (
        "codex-acp",
        "Codex (ACP)",
        Driver::Acp,
        &["npx", "-y", "@agentclientprotocol/codex-acp@2.3.0"],
        "Run `codex login` in a terminal.",
    ),
    (
        "deepseek-harness",
        "DeepSeek Harness",
        Driver::Acp,
        &["dsh", "--profile", "acp"],
        "Run `dsh --profile web` in a terminal and sign in.",
    ),
    ("deepcode", "Deep Code", Driver::Acp, &["deepcode", "acp"], "Run `deepcode --plus` in a terminal and sign in."),
    ("gemini", "Gemini CLI", Driver::Acp, &["gemini", "--experimental-acp"], "Run `gemini` in a terminal and sign in."),
    (
        "copilot",
        "GitHub Copilot",
        Driver::Copilot,
        &["copilot", "--headless", "--no-auto-update", "--stdio"],
        "Run `copilot login` in a terminal.",
    ),
    ("cursor", "Cursor", Driver::Acp, &["cursor-agent", "acp"], "Run `cursor-agent login` in a terminal."),
    ("opencode", "OpenCode", Driver::Acp, &["opencode", "acp"], "Run `opencode auth login` in a terminal."),
    ("qwen", "Qwen Code", Driver::Acp, &["qwen", "--experimental-acp"], "Run `qwen` in a terminal and sign in."),
    ("qoder", "Qoder", Driver::Acp, &["qodercli", "--acp"], "Run `qodercli login` in a terminal."),
    ("qodercn", "Qoder CN", Driver::Acp, &["qoderclicn", "--acp"], "Run `qoderclicn login` in a terminal."),
    ("codebuddy", "CodeBuddy Code", Driver::Acp, &["codebuddy", "--acp"], "Run `codebuddy` in a terminal and sign in."),
    ("kimi", "Kimi CLI", Driver::Acp, &["kimi", "acp"], "Run `kimi` in a terminal and sign in."),
    ("trae", "TRAE CLI", Driver::Acp, &["traecli", "acp", "serve"], "Run `traecli` in a terminal and sign in."),
    ("atomcode", "AtomCode", Driver::Acp, &["atomcode", "acp"], "Run `atomcode login` in a terminal."),
    ("goose", "Goose", Driver::Acp, &["goose", "acp"], "Run `goose configure` in a terminal."),
    ("auggie", "Auggie", Driver::Acp, &["auggie", "--acp"], "Run `auggie login` in a terminal."),
    ("kiro", "Kiro", Driver::Acp, &["kiro-cli", "acp"], "Run `kiro-cli login` in a terminal."),
    ("vibe", "Mistral Vibe", Driver::Acp, &["vibe-acp"], "Run `vibe` in a terminal and sign in."),
    ("omp", "OMP", Driver::Acp, &["omp", "acp"], "Run `omp` in a terminal and sign in."),
    ("hermes", "Hermes Agent", Driver::Acp, &["hermes", "acp"], "Run `hermes model` in a terminal."),
    ("antigravity-acp", "Google Antigravity", Driver::Acp, &["agy", "acp"], "Run `agy login` in a terminal."),
    ("jcode", "Jcode", Driver::Acp, &["jcode", "acp"], "Run `jcode login` in a terminal."),
];

fn builtins() -> Vec<ProviderSpec> {
    BUILTIN
        .iter()
        .map(|(id, name, driver, cmd, hint)| ProviderSpec {
            id: (*id).into(),
            name: (*name).into(),
            driver: *driver,
            command: cmd[0].into(),
            managed_cli: None,
            args: cmd[1..].iter().map(|a| (*a).to_owned()).collect(),
            additional_args_len: 0,
            service: None,
            env: Vec::new(),
            login_hint: (*hint).into(),
            source: AgentSource::Builtin,
            base: None,
            icon: IconFiles::default(),
        })
        .collect()
}

impl ProviderSpec {
    /// The built-in id this agent is an instance of, or else its own id.
    pub(crate) fn base_id(&self) -> &str {
        self.base.as_deref().unwrap_or(&self.id)
    }

    pub(crate) fn executable(&self) -> &str {
        self.managed_cli.as_deref().unwrap_or(&self.command)
    }

    pub(crate) fn login_hint(&self, program: &Path) -> String {
        if !program.is_absolute() {
            return self.login_hint.clone();
        }
        let search = ide_core::tool_path::search_path();
        let builtin = builtin_spec(self.base_id());
        let on_path = builtin.as_ref().and_then(|b| ide_core::process::find_executable(&b.command, &search));
        render_login_hint(self, program, on_path.as_deref(), cfg!(windows))
    }

    pub(crate) fn sign_in_message(&self, auth_methods: &[Value]) -> String {
        let name = &self.name;
        let program = Path::new(&self.command);
        let terminal_args = matches!(self.source, AgentSource::Registry { .. })
            .then(|| {
                auth_methods.iter().find_map(|method| {
                    if method.get("type").and_then(Value::as_str) != Some("terminal") {
                        return None;
                    }
                    method.get("args")?.as_array()?.iter().map(Value::as_str).collect::<Option<Vec<_>>>()
                })
            })
            .flatten();
        let hint = match terminal_args {
            Some(args) => {
                let command = render_shell_command(program, args, cfg!(windows));
                format!("Run `{command}` in a terminal.")
            }
            None => self.login_hint(program),
        };
        format!("{name} needs you to sign in. {hint}")
    }

    /// Resolve once before connecting, so authentication guidance names that same install.
    pub(crate) fn resolve_for_launch(self, cwd: &Path) -> Self {
        let strip = prefer_stored_copilot_auth();
        self.resolve_for_launch_base(cwd, strip)
    }

    pub(crate) fn resolve_for_launch_with_copilot_env(
        self,
        cwd: &Path,
        strip_ambient_tokens: bool,
    ) -> Result<Self, String> {
        let is_copilot = is_copilot_provider(self.base_id());
        let account = is_copilot.then(|| copilot_github_account(&self.env)).flatten();
        let explicit_copilot_token =
            self.env.iter().any(|(name, value)| name == "COPILOT_GITHUB_TOKEN" && !value.is_empty());
        let mut resolved = self.resolve_for_launch_base(cwd, strip_ambient_tokens || account.is_some());
        if let Some(account) = account {
            let token = github_token_for_account(&account)?;
            // Keep any project-scoped `GH_TOKEN` untouched so `gh` commands inside Copilot's
            // shell use the project's GitHub account while `COPILOT_GITHUB_TOKEN` bills `account`.
            resolved.env.retain(|(name, _)| !AMBIENT_COPILOT_AUTH_VARS.contains(&name.as_str()));
            resolved.env.push(("COPILOT_GITHUB_TOKEN".into(), token));
        } else if is_copilot
            && !strip_ambient_tokens
            && !explicit_copilot_token
            && ide_core::project_env::github_token(cwd).is_some()
            && let Some(default_token) = default_github_token()
        {
            // A project-scoped `GH_TOKEN` targets repository/PR commands, not Copilot model
            // billing: pin `COPILOT_GITHUB_TOKEN` to the user's global `gh` account when present.
            resolved.env.push(("COPILOT_GITHUB_TOKEN".into(), default_token));
        }
        Ok(resolved)
    }

    fn resolve_for_launch_base(self, cwd: &Path, strip_ambient_tokens: bool) -> Self {
        self.resolve_launch(cwd, strip_ambient_tokens, true)
    }

    /// Without `pick_newest`, a bare command is looked up on `PATH` without comparing the
    /// installs' versions: enough to know whether it starts, and spawns nothing.
    fn resolve_launch(mut self, cwd: &Path, strip_ambient_tokens: bool, pick_newest: bool) -> Self {
        for (_, value) in &mut self.env {
            *value = expand_home(value);
        }
        if let Some(program) = self.managed_cli.take() {
            self.command = program;
        } else if self.driver == Driver::Codex && self.command == "codex" {
            let dirs = codex_install_dirs(&self.env, cwd);
            if pick_newest {
                self.command = crate::native::newest_install_in(&self.command, dirs);
            } else if let Some(program) = crate::native::first_install_in(&self.command, dirs) {
                self.command = program.to_string_lossy().into_owned();
            }
        } else if pick_newest && self.driver != Driver::Acp {
            self.command = crate::native::newest_install(&self.command);
        }
        if is_copilot_provider(self.base_id()) {
            self.env = sanitized_copilot_env(&self.env, cwd, strip_ambient_tokens);
            self.env.retain(|(name, _)| name != COPILOT_GITHUB_ACCOUNT_ENV);
        }
        let program = ide_jsonrpc::resolve_spawn_program(&self.command, &self.env);
        self.command =
            if program.components().count() > 1 && !program.is_absolute() { cwd.join(program) } else { program }
                .to_string_lossy()
                .into_owned();
        self
    }

    pub(crate) fn with_model_service(mut self) -> IdeResult<Self> {
        if let Some(service) = self.service.take() {
            crate::model_services::configure(&service, &mut self)?;
        }
        Ok(self)
    }

    pub(crate) fn prepare_node(self, cwd: &Path) -> IdeResult<Self> {
        let mut this = self.with_model_service()?;
        let mut program = PathBuf::from(&this.command);
        crate::node_runtime::prepare(&this.name, &mut program, &mut this.args, &mut this.env, cwd)?;
        if program != Path::new(&this.command) {
            this.command = program.to_string_lossy().into_owned();
        }
        Ok(this)
    }

    /// Resolves the executable, arguments, and environment to run this agent's interactive
    /// sign-in flow directly in an IDE PTY without shell quoting.
    pub(crate) fn login_launch(&self, cwd: &Path, terminal_auth_args: Option<&[String]>) -> IdeResult<LoginLaunch> {
        self.login_launch_with_host(cwd, terminal_auth_args, None)
    }

    /// Like `login_launch`, with an optional GitHub Enterprise host for `copilot login --host`.
    pub(crate) fn login_launch_with_host(
        &self,
        cwd: &Path,
        terminal_auth_args: Option<&[String]>,
        enterprise_host: Option<&str>,
    ) -> IdeResult<LoginLaunch> {
        let enterprise_host =
            enterprise_host.map(str::trim).filter(|host| !host.is_empty()).map(enterprise_host_url).transpose()?;
        let mut launch =
            self.resolve_login(cwd, terminal_auth_args, true, enterprise_host.as_deref()).ok_or_else(|| {
                IdeError::unavailable(format!("{} cannot be signed in directly from OpenIDEA", self.name))
            })?;
        let mut env = launch.env.into_iter().collect();
        crate::node_runtime::prepare(&self.name, &mut launch.program, &mut launch.args, &mut env, cwd)?;
        launch.env = env.into_iter().collect();
        Ok(launch)
    }

    fn resolve_login(
        &self,
        cwd: &Path,
        terminal_auth_args: Option<&[String]>,
        pick_newest: bool,
        enterprise_host: Option<&str>,
    ) -> Option<LoginLaunch> {
        let search = ide_core::tool_path::search_path();
        let resolve_exe = |cmd: &str, env: &[(String, String)]| -> Option<PathBuf> {
            let spawned = ide_jsonrpc::resolve_spawn_program(cmd, env);
            let candidate =
                if spawned.components().count() > 1 && !spawned.is_absolute() { cwd.join(&spawned) } else { spawned };
            if candidate.is_absolute() && is_executable(&candidate) {
                return Some(candidate);
            }
            ide_core::tool_path::find_command(&candidate.to_string_lossy(), &search, cwd)
        };

        if let Some((separate_cmd, separate_args)) = match self.base_id() {
            "claude-acp" => Some(("claude", &["auth", "login"][..])),
            "codex-acp" => Some(("codex", &["login"][..])),
            "vibe" => Some(("vibe", &[][..])),
            _ => None,
        } {
            let program = resolve_exe(separate_cmd, &self.env)?;
            return Some(LoginLaunch {
                program,
                args: separate_args.iter().map(|s| (*s).to_owned()).collect(),
                env: self.env.iter().map(|(name, value)| (name.clone(), expand_home(value))).collect(),
            });
        }

        if let Some(builtin) = builtin_spec(self.base_id())
            && !(matches!(self.source, AgentSource::Registry { .. }) && registry_uses_separate_binary(self))
        {
            let mut args = terminal_auth_args
                .filter(|_| matches!(self.source, AgentSource::Registry { .. }))
                .map(<[String]>::to_vec)
                .or_else(|| builtin_login_args(&builtin))?;
            let resolved = self.clone().resolve_launch(cwd, true, pick_newest);
            let program = resolve_exe(&resolved.command, &resolved.env)?;
            let mut env: BTreeMap<String, String> = resolved.env.into_iter().collect();
            if is_copilot_provider(self.base_id()) {
                if let Some(host) = enterprise_host
                    && args.first().is_some_and(|arg| arg == "login")
                {
                    args.push("--host".into());
                    args.push(host.to_owned());
                }
                for key in AMBIENT_COPILOT_AUTH_VARS {
                    env.insert(key.to_owned(), String::new());
                }
            }
            return Some(LoginLaunch { program, args, env });
        }

        let args = terminal_auth_args?.to_vec();
        let resolved = self.clone().resolve_launch(cwd, true, pick_newest);
        let program = resolve_exe(&resolved.command, &resolved.env)?;
        Some(LoginLaunch { program, args, env: resolved.env.into_iter().collect() })
    }

    /// Asks Claude Code which account its sessions use, with the executable and environment
    /// Sign In runs. `None` when that is unknown, and with a model service, whose key sessions
    /// use instead of the account.
    pub(crate) fn claude_auth_status(&self, cwd: &Path) -> Option<ClaudeAuthStatus> {
        if self.base_id() != "claude" || self.service.is_some() {
            return None;
        }
        let launch = self.resolve_login(cwd, None, true, None)?;
        let stdout = self.status_output(cwd, launch, &["auth", "status"])?;
        parse_claude_auth_status(&stdout)
    }

    fn status_output(&self, cwd: &Path, mut launch: LoginLaunch, args: &[&str]) -> Option<Vec<u8>> {
        launch.args = args.iter().map(|arg| (*arg).to_owned()).collect();
        let mut env = launch.env.into_iter().collect();
        crate::node_runtime::prepare(&self.name, &mut launch.program, &mut launch.args, &mut env, cwd).ok()?;
        let mut cmd = std::process::Command::new(&launch.program);
        cmd.args(&launch.args).current_dir(cwd).envs(ide_core::process::shell_env_in(cwd)).envs(env);
        ide_core::process::prepare_tool(&mut cmd, None);
        let cmd = ide_core::process::own_group(&mut cmd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        // Qoder's account lookup can take longer than a local version probe on Windows.
        let out = if matches!(self.base_id(), "qoder" | "qodercn") {
            crate::native::command_output_with_timeout(cmd, std::time::Duration::from_secs(15))
        } else {
            crate::native::bounded_command_output(cmd)
        }?;
        out.status.success().then_some(out.stdout)
    }

    pub(crate) fn can_sign_in(&self, cwd: &Path, terminal_auth_args: Option<&[String]>) -> bool {
        self.resolve_login(cwd, terminal_auth_args, false, None).is_some()
    }

    /// The installs Executable offers (`managed`: the copy OpenIDEA installed, whether or not
    /// it is in use) and the executable used for sign-in.
    pub(crate) fn executables(
        &self,
        managed: Option<PathBuf>,
        cwd: &Path,
        terminal_auth_args: Option<&[String]>,
    ) -> AgentExecutables {
        let login = self.resolve_login(cwd, terminal_auth_args, true, None);
        let login_program = login.as_ref().map(|launch| launch.program.to_string_lossy().into_owned());
        let Some(builtin) = builtin_spec(self.base_id()) else {
            return AgentExecutables { login_program, ..Default::default() };
        };
        let signed_in = if matches!(self.base_id(), "qoder" | "qodercn") && self.service.is_none() {
            login
                .and_then(|launch| self.status_output(cwd, launch, &["status", "-o", "json"]))
                .and_then(|stdout| parse_qoder_signed_in(&stdout))
        } else {
            None
        };
        // What an empty setting launches: the built-in command, through the managed install when there is one.
        let mut auto = self.clone();
        auto.command = builtin.command.clone();
        auto.managed_cli = managed.as_deref().and_then(Path::to_str).map(str::to_owned);
        let auto = auto.resolve_launch(cwd, false, true).command;
        let real = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let auto = real(Path::new(&auto));
        let dirs = if builtin.driver == Driver::Codex {
            codex_install_dirs(&self.env, cwd)
        } else {
            provider_search_dirs(&self.env)
        };
        let found = managed
            .into_iter()
            .map(|p| {
                let version = crate::native::install_version(&p);
                (p, version, true)
            })
            .chain(crate::native::installs_in(&builtin.command, dirs).into_iter().map(|(p, v)| (p, v, false)));
        let mut seen = Vec::new();
        let installs = found
            .filter(|(p, ..)| {
                let r = real(p);
                let new = !seen.contains(&r);
                seen.push(r);
                new
            })
            .map(|(p, version, managed)| AgentExecutable {
                auto: real(&p) == auto,
                path: p.to_string_lossy().into_owned(),
                version: version.map(|v| v.iter().map(u64::to_string).collect::<Vec<_>>().join(".")),
                managed,
            })
            .collect();
        AgentExecutables { installs, login_program, signed_in }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginLaunch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

fn parse_qoder_signed_in(stdout: &[u8]) -> Option<bool> {
    #[derive(Deserialize)]
    struct Status {
        logged_in: bool,
    }
    serde_json::from_slice::<Status>(stdout).ok().map(|status| status.logged_in)
}

fn parse_claude_auth_status(stdout: &[u8]) -> Option<ClaudeAuthStatus> {
    let status: Value = serde_json::from_slice(stdout).ok()?;
    let text =
        |key: &str| status.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    Some(ClaudeAuthStatus {
        signed_in: status.get("loggedIn")?.as_bool()?,
        email: text("email"),
        organization: text("orgName"),
    })
}

fn builtin_login_args(builtin: &ProviderSpec) -> Option<Vec<String>> {
    let prefix = format!("Run `{}", builtin.command);
    let rest = builtin.login_hint.strip_prefix(&prefix)?.strip_prefix([' ', '`']);
    match rest {
        Some(after_space) if builtin.login_hint[prefix.len()..].starts_with(' ') => {
            let (args, _) = after_space.split_once('`')?;
            Some(args.split_whitespace().map(str::to_owned).collect())
        }
        Some(_) => Some(Vec::new()),
        None => None,
    }
}

const AMBIENT_COPILOT_AUTH_VARS: [&str; 3] = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
static PREFER_STORED_COPILOT_AUTH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Normalizes a GitHub Enterprise Cloud with data residency host (`*.ghe.com`)
/// to the `https://host` form `copilot login --host` expects.
fn enterprise_host_url(raw: &str) -> IdeResult<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    let host = if let Some(host) = lower.strip_prefix("https://") {
        host
    } else if lower.starts_with("http://") {
        return Err(IdeError::invalid("GitHub Enterprise host must use https://"));
    } else {
        lower.as_str()
    };
    let valid_host = host.len() > ".ghe.com".len()
        && host.ends_with(".ghe.com")
        && !host.starts_with('.')
        && !host.contains("..")
        && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.');
    if !valid_host {
        return Err(IdeError::invalid(
            "Enter a GitHub Enterprise host such as https://example.ghe.com (a *.ghe.com host)",
        ));
    }
    Ok(format!("https://{host}"))
}

pub(crate) fn is_copilot_provider(id: &str) -> bool {
    id == "copilot" || id.starts_with("copilot-")
}

pub(crate) fn copilot_github_account(env: &[(String, String)]) -> Option<String> {
    env.iter()
        .rev()
        .find(|(name, _)| name == COPILOT_GITHUB_ACCOUNT_ENV)
        .map(|(_, value)| value.trim())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn find_gh_executable() -> Option<PathBuf> {
    ide_core::tool_path::find_gh_executable()
}

fn is_valid_github_login(account: &str) -> bool {
    let bytes = account.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 39
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
}

fn github_token_for_account(account: &str) -> Result<String, String> {
    if !is_valid_github_login(account) {
        return Err(format!("Invalid GitHub account login: {account}"));
    }
    let program = find_gh_executable()
        .ok_or_else(|| "GitHub CLI (`gh`) is required to select a Copilot GitHub account".to_owned())?;
    let mut command = std::process::Command::new(program);
    ide_core::process::prepare(&mut command);
    command.args(["auth", "token", "--hostname", "github.com", "--user", account]).envs(ide_core::process::shell_env());
    for name in AMBIENT_COPILOT_AUTH_VARS {
        command.env_remove(name);
    }
    let output = command
        .output()
        .map_err(|error| format!("Couldn't read GitHub authentication for account {account}: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!("GitHub CLI has no authenticated account named {account}")
        } else {
            format!("Couldn't use GitHub account {account}: {detail}")
        });
    }
    let token = String::from_utf8(output.stdout)
        .map_err(|_| format!("GitHub CLI returned a non-text token for account {account}"))?;
    let token = token.trim();
    if token.is_empty() {
        return Err(format!("GitHub CLI returned no token for account {account}"));
    }
    Ok(token.to_owned())
}

/// Interactive `gh auth login` launch for adding/switching GitHub CLI accounts in-IDE,
/// with ambient `GITHUB_TOKEN` / `GH_TOKEN` cleared so `gh` does not refuse to run.
pub fn gh_login_launch() -> IdeResult<LoginLaunch> {
    let program = find_gh_executable().ok_or_else(|| IdeError::unavailable("GitHub CLI (`gh`) is not installed"))?;
    let mut env = BTreeMap::new();
    for key in AMBIENT_COPILOT_AUTH_VARS {
        env.insert(key.to_owned(), String::new());
    }
    Ok(LoginLaunch {
        program,
        args: vec!["auth".into(), "login".into(), "--hostname".into(), "github.com".into()],
        env,
    })
}

/// Returns `(gh_installed, authenticated_accounts)` for `github.com` from `gh auth status`,
/// ignoring ambient token environment variables so keyring accounts remain visible.
pub fn gh_authenticated_accounts() -> (bool, Vec<GhAuthAccount>) {
    let Some(program) = find_gh_executable() else {
        return (false, Vec::new());
    };
    let run_gh = |args: &[&str]| -> Option<std::process::Output> {
        let mut command = std::process::Command::new(&program);
        ide_core::process::prepare(&mut command);
        command
            .args(args)
            .envs(ide_core::process::shell_env())
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("NO_COLOR", "1");
        for name in AMBIENT_COPILOT_AUTH_VARS {
            command.env_remove(name);
        }
        command.output().ok()
    };
    if let Some(output) = run_gh(&["auth", "status", "--json", "hosts"]) {
        let stdout = String::from_utf8_lossy(&output.stdout);
        if let Some(accounts) = parse_gh_auth_status_json(&stdout) {
            return (true, accounts);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stderr.contains("unknown flag: --json") {
            return (true, Vec::new());
        }
    }
    let fallback = run_gh(&["auth", "status", "--hostname", "github.com"])
        .map(|out| format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
        .map(|text| parse_gh_auth_status_text(&text))
        .unwrap_or_default();
    (true, fallback)
}

fn parse_gh_auth_status_json(text: &str) -> Option<Vec<GhAuthAccount>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Entry {
        #[serde(default)]
        state: Option<String>,
        #[serde(default)]
        active: bool,
        #[serde(default)]
        login: String,
        #[serde(default)]
        token_source: Option<String>,
    }
    #[derive(Deserialize)]
    struct Response {
        #[serde(default)]
        hosts: BTreeMap<String, Vec<Entry>>,
    }
    let parsed: Response = serde_json::from_str(text.trim()).ok()?;
    let mut accounts: Vec<GhAuthAccount> = Vec::new();
    if let Some(entries) = parsed.hosts.get("github.com") {
        for entry in entries {
            let login = entry.login.trim();
            if login.is_empty() {
                continue;
            }
            if entry.state.as_deref().is_some_and(|s| s != "success") {
                continue;
            }
            // Tokens from the environment (`GH_TOKEN`, `GITHUB_TOKEN`, …) are not keyring accounts.
            if entry.token_source.as_deref().is_some_and(|source| source.ends_with("_TOKEN") || source == "env") {
                continue;
            }
            if let Some(existing) = accounts.iter_mut().find(|a| a.login == login) {
                existing.active |= entry.active;
            } else {
                accounts.push(GhAuthAccount { login: login.to_owned(), active: entry.active });
            }
        }
    }
    Some(accounts)
}

fn parse_gh_auth_status_text(text: &str) -> Vec<GhAuthAccount> {
    let mut accounts: Vec<GhAuthAccount> = Vec::new();
    let mut current: Option<usize> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some((_, rest)) = trimmed.split_once("Logged in to github.com account ") {
            let login = rest.split_whitespace().next().unwrap_or("").trim();
            current = None;
            if !login.is_empty() && !rest.contains("_TOKEN") {
                if let Some(idx) = accounts.iter().position(|a| a.login == login) {
                    current = Some(idx);
                } else {
                    accounts.push(GhAuthAccount { login: login.to_owned(), active: false });
                    current = Some(accounts.len() - 1);
                }
            }
        } else if trimmed.starts_with("- Active account: true")
            && let Some(idx) = current
        {
            accounts[idx].active = true;
        }
    }
    accounts
}

fn default_github_token() -> Option<String> {
    let program = find_gh_executable()?;
    let mut command = std::process::Command::new(program);
    ide_core::process::prepare(&mut command);
    command.args(["auth", "token", "--hostname", "github.com"]).envs(ide_core::process::shell_env());
    for name in AMBIENT_COPILOT_AUTH_VARS {
        command.env_remove(name);
    }
    let output = command.output().ok().filter(|out| out.status.success())?;
    let token = String::from_utf8(output.stdout).ok()?;
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

pub(crate) fn prefer_stored_copilot_auth() -> bool {
    PREFER_STORED_COPILOT_AUTH.load(std::sync::atomic::Ordering::Acquire)
}

pub(crate) fn mark_prefer_stored_copilot_auth() {
    PREFER_STORED_COPILOT_AUTH.store(true, std::sync::atomic::Ordering::Release);
}

pub(crate) fn has_unconfigured_copilot_ambient_token(spec_env: &[(String, String)], cwd: &Path) -> bool {
    AMBIENT_COPILOT_AUTH_VARS.iter().any(|&key| {
        !spec_env.iter().any(|(k, v)| k == key && !v.is_empty())
            && ambient_copilot_env_value(key, cwd).is_some_and(|v| !v.is_empty())
    })
}

fn ambient_copilot_env_value(key: &str, cwd: &Path) -> Option<String> {
    ide_core::process::host_var_os_in(cwd, key).map(|v| v.to_string_lossy().into_owned()).or_else(|| {
        ide_core::process::shell_env().find(|(k, _)| *k == key).map(|(_, v)| v.to_string_lossy().into_owned())
    })
}

/// Builds child environment overrides for `copilot`:
/// - Always clears ambient classic PATs (`ghp_…`), which Copilot CLI unconditionally rejects
///   (`"Classic PATs are not supported"`) instead of falling back to Keychain / `gh` login.
/// - When `strip_ambient_tokens` is true, clears unconfigured ambient `GITHUB_TOKEN` / `GH_TOKEN` /
///   `COPILOT_GITHUB_TOKEN` so Copilot uses its stored login (`~/.copilot` or `gh auth` keyring),
///   while preserving any token explicitly configured in OpenIDEA's agent `spec_env`.
pub(crate) fn sanitized_copilot_env(
    spec_env: &[(String, String)],
    cwd: &Path,
    strip_ambient_tokens: bool,
) -> Vec<(String, String)> {
    sanitize_copilot_env_with(spec_env, strip_ambient_tokens, |key| ambient_copilot_env_value(key, cwd))
}

pub(crate) fn sanitize_copilot_env_with(
    spec_env: &[(String, String)],
    strip_ambient_tokens: bool,
    lookup: impl Fn(&str) -> Option<String>,
) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(spec_env.len() + AMBIENT_COPILOT_AUTH_VARS.len());
    for key in AMBIENT_COPILOT_AUTH_VARS {
        let explicit = spec_env.iter().any(|(k, v)| k == key && !v.is_empty());
        if explicit {
            continue;
        }
        if let Some(val) = lookup(key).filter(|v| !v.is_empty())
            && (strip_ambient_tokens || val.trim().starts_with("ghp_"))
        {
            out.push((key.to_owned(), String::new()));
        }
    }
    out.extend(spec_env.iter().cloned());
    out
}

fn render_login_hint(spec: &ProviderSpec, program: &Path, on_path: Option<&Path>, windows: bool) -> String {
    let Some(builtin) = builtin_spec(spec.base_id()) else { return spec.login_hint.clone() };
    let prefix = format!("Run `{}", builtin.command);
    let Some(rest) = spec.login_hint.strip_prefix(&prefix).filter(|rest| rest.starts_with([' ', '`'])) else {
        return spec.login_hint.clone();
    };
    let same_path = |a: &Path, b: &Path| {
        a == b || ide_core::canonicalize(a).ok().zip(ide_core::canonicalize(b).ok()).is_some_and(|(a, b)| a == b)
    };
    if on_path.is_some_and(|path| same_path(path, program)) {
        return spec.login_hint.clone();
    }
    let (args, suffix) = rest.split_once('`').expect("built-in login hints delimit their command");
    let command = render_shell_command(program, args.split_whitespace(), windows);
    match suffix {
        " in a terminal." => format!("Run `{command}` in a terminal."),
        " in a terminal and sign in." => format!("Run `{command}` in a terminal and sign in."),
        _ => spec.login_hint.clone(),
    }
}

/// The directories a bare agent command is looked up in: the agent's own `PATH` (from its
/// environment), then the IDE's search path.
fn provider_search_dirs(env: &[(String, String)]) -> Vec<PathBuf> {
    let own =
        env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| std::ffi::OsString::from(expand_home(v)));
    let search = ide_core::tool_path::search_path();
    own.iter().chain(std::iter::once(&search)).flat_map(std::env::split_paths).collect()
}

fn codex_install_dirs(env: &[(String, String)], cwd: &Path) -> Vec<PathBuf> {
    let home = env
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("CODEX_HOME"))
        .map(|(_, value)| expand_home(value).into())
        .or_else(|| ide_core::process::host_var_os_in(cwd, "CODEX_HOME"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::home_dir().map(|home| home.join(".codex")));
    let mut dirs: Vec<_> = provider_search_dirs(env)
        .into_iter()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| cwd.join(dir))
        .collect();
    // Codex updates this selection independently of the CLI on PATH.
    let executable = if cfg!(windows) { "codex.exe" } else { "codex" };
    if let Some(bin) = home.map(|home| cwd.join(home).join("packages/app-server-daemon/current/bin"))
        && is_executable(&bin.join(executable))
    {
        dirs.push(bin);
    }
    dirs
}

pub(crate) fn render_shell_command<'a>(
    program: &Path,
    args: impl IntoIterator<Item = &'a str>,
    windows: bool,
) -> String {
    let quote = |word: &str| {
        if windows { format!("'{}'", word.replace('\'', "''")) } else { format!("'{}'", word.replace('\'', "'\\''")) }
    };
    let mut command = format!("{}{}", if windows { "& " } else { "" }, quote(&program.to_string_lossy()));
    for arg in args {
        command.push(' ');
        if !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || "-_=./".contains(c)) {
            command.push_str(arg);
        } else {
            command.push_str(&quote(arg));
        }
    }
    command
}

/// Whether `id` names a built-in agent that needs no registry install (native drivers
/// other than `copilot`, and `npx -y` adapters). CLI built-ins (`copilot`, `gemini`, …)
/// can be installed and updated from the ACP Registry into `<config>/agents/<id>.toml`.
pub(crate) fn is_builtin(id: &str) -> bool {
    id != "copilot"
        && BUILTIN
            .iter()
            .any(|&(bid, _, driver, cmd, _)| bid == id && (driver != Driver::Acp || cmd.first() == Some(&"npx")))
}

/// Display name of a built-in agent, when `id` is one.
pub(crate) fn builtin_name(id: &str) -> Option<&'static str> {
    BUILTIN.iter().find(|&&(bid, _, _, _, _)| bid == id).map(|&(_, name, _, _, _)| name)
}

/// The built-in spec of `id`.
pub(crate) fn builtin_spec(id: &str) -> Option<ProviderSpec> {
    builtins().into_iter().find(|s| s.id == id)
}

/// The ACP adapters of Claude Code and Codex, which the native drivers replace: they still
/// launch, but are listed only once customized through an agent file or used by a task.
const UNLISTED: &[&str] = &["claude-acp", "codex-acp"];

pub(crate) fn is_unlisted(spec: &ProviderSpec) -> bool {
    UNLISTED.contains(&spec.id.as_str()) && builtin_spec(&spec.id).as_ref() == Some(spec)
}

/// Built-in CLI agents whose ACP Registry archive ships a separate ACP server binary
/// rather than the CLI itself, so the built-in CLI's login subcommand does not apply
/// to a registry install. Newer `antigravity-acp` builds (1.5.32+) ship the CLI itself
/// with `args = ["acp", …]`, unlike legacy `agy_acp_server.par` installs.
fn registry_uses_separate_binary(spec: &ProviderSpec) -> bool {
    spec.id == "antigravity-acp" && !spec.args.iter().any(|a| a == "acp")
}

pub(crate) fn uses_package_runner(command: &str) -> bool {
    matches!(command, "npx" | "bunx" | "uvx")
}

fn allows_additional_args(builtin: &ProviderSpec, driver: Driver) -> bool {
    builtin.driver == Driver::Acp && driver == Driver::Acp && !uses_package_runner(&builtin.command)
}

/// [`describe_with_login`] without a project or terminal sign-in arguments.
#[cfg(test)]
pub(crate) fn describe(spec: &ProviderSpec) -> AgentProvider {
    describe_with_login(spec, Path::new("."), None)
}

/// Public launch metadata, keeping the built-in defaults separate from agent-file overrides;
/// whether it can sign in is resolved for `cwd` and the terminal sign-in arguments.
pub(crate) fn describe_with_login(
    spec: &ProviderSpec,
    cwd: &Path,
    terminal_auth_args: Option<&[String]>,
) -> AgentProvider {
    let builtin = builtin_spec(&spec.id);
    let reason = if matches!(spec.source, AgentSource::Registry { .. }) {
        Some(AgentCommandReadOnlyReason::Registry)
    } else if spec.base.is_some() {
        Some(AgentCommandReadOnlyReason::CustomAgent)
    } else if let Some(default) = &builtin {
        uses_package_runner(&default.command).then_some(AgentCommandReadOnlyReason::PackageRunner)
    } else {
        Some(AgentCommandReadOnlyReason::CustomAgent)
    };
    let additional_args = builtin
        .as_ref()
        .filter(|b| reason.is_none() && allows_additional_args(b, spec.driver))
        .map(|_| spec.args[spec.args.len() - spec.additional_args_len..].to_vec());
    AgentProvider {
        id: spec.id.clone(),
        name: spec.name.clone(),
        command: std::iter::once(spec.executable())
            .chain(spec.args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        program: spec.executable().to_owned(),
        args: spec.args.clone(),
        additional_args,
        default_program: builtin.as_ref().map(|b| b.command.clone()),
        default_args: builtin.as_ref().map(|b| b.args.clone()).unwrap_or_default(),
        login_hint: Some(spec.login_hint(&ide_jsonrpc::resolve_spawn_program(spec.executable(), &spec.env))),
        command_overridden: builtin.as_ref().is_some_and(|b| b.command != spec.command),
        command_editable: reason.is_none(),
        command_read_only_reason: reason,
        installed: if spec.driver == Driver::Codex && spec.executable() == "codex" {
            crate::native::first_install_in("codex", codex_install_dirs(&spec.env, cwd)).is_some()
        } else {
            installed_with_env(spec.executable(), &spec.env)
        },
        cli_install_command: None,
        can_sign_in: spec.can_sign_in(cwd, terminal_auth_args),
        can_check_cli_update: spec.source == AgentSource::Builtin && crate::cli_update::package(&spec.id).is_some(),
        base: spec.base.clone(),
        icon: spec.icon.describe(&spec.id),
        can_duplicate: builtin.is_some(),
        accepts_any_model: spec.driver.accepts_any_model(),
        env: spec.env.iter().cloned().collect(),
        config: vec![],
        thought_levels: BTreeMap::new(),
        commands: vec![],
        subagent_types: vec![],
        source: spec.source.clone(),
        session_history: spec.session_history(),
    }
}

impl ProviderSpec {
    /// What deleting a task can do to this agent's own session records.
    pub(crate) fn session_history(&self) -> SessionHistory {
        // The scanners in `external` know the files of the recorded agents; an ACP agent keeps its
        // sessions itself and is asked to delete them. Whether it says yes is only known once a
        // peer is up, which is why the delete reports what it actually removed.
        if crate::RECORDED_SESSION_AGENTS.contains(&self.base_id()) {
            SessionHistory::Files
        } else if self.driver == Driver::Acp {
            SessionHistory::Protocol
        } else {
            SessionHistory::None
        }
    }
}

/// Overrides built-in `id`'s command through its agent file, preserving other
/// customizations. `None` restores the built-in command and removes a redundant file.
pub(crate) fn set_builtin_command(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    id: &str,
    command: Option<&str>,
) -> IdeResult<()> {
    update_builtin(custom_dir, secrets, id, |agent, builtin| {
        agent.command = command.unwrap_or(&builtin.command).to_owned();
        Ok(())
    })
}

/// Appends arguments to a directly launched built-in ACP agent; an empty list resets them.
pub(crate) fn set_builtin_additional_args(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    id: &str,
    args: Vec<String>,
) -> IdeResult<()> {
    update_builtin(custom_dir, secrets, id, |agent, builtin| {
        if !allows_additional_args(builtin, agent.driver) {
            return Err(IdeError::invalid(format!("{id} does not support additional arguments")));
        }
        agent.additional_args = args;
        Ok(())
    })
}

/// The environment built-in `id` (or an instance of one) starts with, through its agent file
/// (empty clears it).
pub(crate) fn set_builtin_env(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    id: &str,
    env: BTreeMap<String, String>,
) -> IdeResult<()> {
    if builtin_spec(id).is_none() {
        return set_instance_env(custom_dir, secrets, id, env);
    }
    if id == "copilot" {
        let file = custom_dir.join("copilot.toml");
        if file.try_exists()?
            && let mut agent = CustomAgent::read_with(&file, id, secrets).map_err(IdeError::invalid)?
            && agent.registry.is_some()
        {
            let existing = agent.env.clone();
            let mut existing_launch_env = existing.clone();
            let mut next_launch_env = env.clone();
            existing_launch_env.remove(COPILOT_GITHUB_ACCOUNT_ENV);
            next_launch_env.remove(COPILOT_GITHUB_ACCOUNT_ENV);
            if existing_launch_env != next_launch_env {
                return Err(IdeError::invalid(format!("{id} is installed from the ACP Registry")));
            }
            match env.get(COPILOT_GITHUB_ACCOUNT_ENV).filter(|value| !value.trim().is_empty()) {
                Some(account) => {
                    agent.env.insert(COPILOT_GITHUB_ACCOUNT_ENV.into(), account.trim().into());
                }
                None => {
                    agent.env.remove(COPILOT_GITHUB_ACCOUNT_ENV);
                }
            }
            return agent.write(&file).map_err(Into::into);
        }
    }
    update_builtin(custom_dir, secrets, id, |agent, _| {
        agent.env = env;
        Ok(())
    })
}

/// An instance's environment is all its own: never merged with its base's.
fn set_instance_env(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    id: &str,
    env: BTreeMap<String, String>,
) -> IdeResult<()> {
    let id = validated_custom_id(id)?;
    let _lock = lock_custom_agents(custom_dir)?;
    let file = custom_dir.join(format!("{id}.toml"));
    let mut agent = match CustomAgent::read_with(&file, &id, secrets) {
        Ok(agent) if agent.registry.is_none() && agent.base.as_deref().is_some_and(|b| builtin_spec(b).is_some()) => {
            agent
        }
        _ => return Err(IdeError::invalid(format!("{id} is not a built-in agent or an instance of one"))),
    };
    agent.env = env;
    agent.write_with(&file, &id, secrets)
}

/// Changes built-in `id`'s agent file; a file left with only the built-in's values is removed.
fn update_builtin(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    id: &str,
    change: impl FnOnce(&mut CustomAgent, &ProviderSpec) -> IdeResult<()>,
) -> IdeResult<()> {
    let Some(builtin) = builtin_spec(id) else {
        return Err(IdeError::invalid(format!("{id} is not a built-in agent")));
    };
    let file = custom_dir.join(format!("{id}.toml"));
    let mut agent = if file.try_exists()? {
        CustomAgent::read_with(&file, id, secrets).map_err(IdeError::invalid)?
    } else {
        CustomAgent {
            name: Some(builtin.name.clone()),
            base: None,
            driver: builtin.driver,
            command: builtin.command.clone(),
            args: builtin.args.clone(),
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::new(),
            registry: None,
        }
    };
    if agent.registry.is_some() {
        return Err(IdeError::invalid(format!("{id} is installed from the ACP Registry")));
    }
    change(&mut agent, &builtin)?;
    if agent.command == builtin.command
        && agent.name.as_deref() == Some(builtin.name.as_str())
        && agent.driver == builtin.driver
        && agent.args == builtin.args
        && agent.additional_args.is_empty()
        && agent.icon.is_none()
        && agent.icon_dark.is_none()
        && agent.env.is_empty()
    {
        match std::fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        forget_env(secrets, id, &[]);
        return Ok(());
    }
    agent.write_with(&file, id, secrets)
}

/// Project backends can share a config directory. Keep the ID check, credential
/// changes and file write in the same critical section.
fn lock_custom_agents(custom_dir: &Path) -> std::io::Result<std::fs::File> {
    std::fs::create_dir_all(custom_dir)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(custom_dir.join(".custom-agents.lock"))?;
    lock.lock()?;
    Ok(lock)
}

/// Saves a new custom agent; refuses built-in and ACP Registry ids, taken ids
/// and an empty command. The id is also the agent file's name, so it must be
/// a safe file stem. An instance of a built-in (`base`) may leave the command
/// empty to launch as its base does.
pub(crate) fn save_custom(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    input: &CustomAgentInput,
) -> IdeResult<()> {
    let id = validated_custom_id(&input.id)?;
    if builtin_spec(&id).is_some() {
        return Err(IdeError::invalid(format!("{id} is a built-in agent; change its command instead")));
    }
    let base = match input.base.as_deref() {
        Some(base) => {
            Some(builtin_spec(base).ok_or_else(|| IdeError::invalid(format!("{base} is not a built-in agent")))?)
        }
        None => None,
    };
    let inherits = input.command.trim().is_empty();
    if inherits && base.is_none() {
        return Err(IdeError::invalid("the agent command must not be empty"));
    }
    if inherits && !input.args.is_empty() {
        return Err(IdeError::invalid("an agent without its own command takes no arguments"));
    }
    let icon = checked_icon(input.icon.as_deref())?;
    let icon_dark = checked_icon(input.icon_dark.as_deref())?;
    let _lock = lock_custom_agents(custom_dir)?;
    let file = custom_dir.join(format!("{id}.toml"));
    if file.try_exists()? {
        if CustomAgent::read(&file).is_ok_and(|a| a.registry.is_some()) {
            return Err(IdeError::invalid(format!(
                "{id} is installed from the ACP Registry; uninstall it there to replace it"
            )));
        }
        return Err(IdeError::invalid(format!("there is already a custom agent '{id}'")));
    }
    CustomAgent {
        name: Some(input.name.clone()),
        driver: base.as_ref().filter(|_| !inherits).map_or(Driver::Acp, |b| b.driver),
        command: if inherits { String::new() } else { input.command.clone() },
        base: base.map(|b| b.id),
        args: input.args.clone(),
        additional_args: Vec::new(),
        icon,
        icon_dark,
        env: input.env.clone(),
        registry: None,
    }
    .write_with(&file, &id, secrets)
}

/// The icon to save: `None` when empty, an error when the file cannot be used.
fn checked_icon(file: Option<&str>) -> IdeResult<Option<String>> {
    let Some(file) = file.map(str::trim).filter(|file| !file.is_empty()) else { return Ok(None) };
    read_icon(file)?;
    Ok(Some(file.to_owned()))
}

/// Sets or clears the icon file of custom agent `id` (`dark`: the one for dark themes); the rest of
/// its agent file stays.
pub(crate) fn set_custom_icon(custom_dir: &Path, id: &str, dark: bool, icon: Option<&str>) -> IdeResult<()> {
    let id = validated_custom_id(id)?;
    let _lock = lock_custom_agents(custom_dir)?;
    let file = custom_dir.join(format!("{id}.toml"));
    let mut agent = match CustomAgent::read(&file) {
        Ok(agent) if agent.registry.is_none() && builtin_spec(&id).is_none() => agent,
        _ => return Err(IdeError::invalid(format!("{id} is not a custom agent"))),
    };
    *if dark { &mut agent.icon_dark } else { &mut agent.icon } = checked_icon(icon)?;
    Ok(agent.write(&file)?)
}

/// Removes a custom agent's file; refuses built-in, ACP Registry and missing ids.
pub(crate) fn remove_custom(custom_dir: &Path, secrets: Option<&dyn EnvSecrets>, id: &str) -> IdeResult<()> {
    let id = validated_custom_id(id)?;
    let id = id.as_str();
    if builtin_spec(id).is_some() {
        return Err(IdeError::invalid(format!("{id} is a built-in agent and cannot be removed")));
    }
    let _lock = lock_custom_agents(custom_dir)?;
    let file = custom_dir.join(format!("{id}.toml"));
    let agent =
        CustomAgent::read(&file).map_err(|_| IdeError::not_found(format!("there is no custom agent '{id}'")))?;
    if agent.registry.is_some() {
        return Err(IdeError::invalid(format!("{id} is installed from the ACP Registry; uninstall it there")));
    }
    if agent.base.is_some()
        && let Some(store) = secrets
    {
        crate::model_services::detach(store, id)?;
    }
    match std::fs::remove_file(&file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => {
            forget_env(secrets, id, &[]);
            Ok(())
        }
    }
}

/// Imports a JetBrains `acp.json` file's `agent_servers` entries as custom
/// agents, one outcome per entry; entries that collide, lack a command or
/// have no usable name are skipped with a reason.
pub(crate) fn import_acp(
    custom_dir: &Path,
    secrets: Option<&dyn EnvSecrets>,
    text: &str,
) -> IdeResult<Vec<AcpImportOutcome>> {
    #[derive(Deserialize)]
    struct AcpJson {
        #[serde(default)]
        agent_servers: BTreeMap<String, AcpServer>,
    }
    #[derive(Deserialize)]
    struct AcpServer {
        #[serde(default)]
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    }
    let parsed: AcpJson =
        serde_json::from_str(text).map_err(|e| IdeError::invalid(format!("not an acp.json file: {e}")))?;
    let _lock = lock_custom_agents(custom_dir)?;
    let mut outcomes = Vec::with_capacity(parsed.agent_servers.len());
    for (name, server) in parsed.agent_servers {
        let id = slugify_id(&name);
        let mut outcome = AcpImportOutcome { name, id: id.clone(), saved: false, reason: String::new() };
        if id.is_empty() {
            outcome.reason = "the name has no usable characters for an id".to_owned();
        } else if builtin_spec(&id).is_some() {
            outcome.reason = format!("{id} is a built-in agent");
        } else if server.command.trim().is_empty() {
            outcome.reason = "the entry has no command".to_owned();
        } else if custom_dir.join(format!("{id}.toml")).try_exists()? {
            outcome.reason = format!("there is already a custom agent '{id}'");
        } else {
            CustomAgent {
                name: Some(outcome.name.clone()),
                base: None,
                driver: Driver::Acp,
                command: server.command,
                args: server.args,
                additional_args: Vec::new(),
                icon: None,
                icon_dark: None,
                env: server.env,
                registry: None,
            }
            .write_with(&custom_dir.join(format!("{id}.toml")), &id, secrets)?;
            outcome.saved = true;
        }
        outcomes.push(outcome);
    }
    Ok(outcomes)
}

/// A custom agent id doubles as a file stem: letters, digits, `-` and `_` only.
fn validated_custom_id(id: &str) -> IdeResult<String> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Ok(id.to_owned());
    }
    Err(IdeError::invalid(format!("'{id}' is not a usable agent id (letters, digits, '-' and '_' only)")))
}

/// Turns an `acp.json` server name into a file-stem id (`"My Agent!"` → `"my-agent"`).
pub(crate) fn slugify_id(name: &str) -> String {
    let mut id = String::with_capacity(name.len());
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            id.push(c.to_ascii_lowercase());
        } else if !id.ends_with('-') {
            id.push('-');
        }
    }
    id.trim_matches('-').to_owned()
}

/// An agent file, `<config>/agents/<id>.toml`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CustomAgent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The built-in agent this one is an instance of; without a `command` it launches as the base does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(default, skip_serializing_if = "Driver::is_acp")]
    pub driver: Driver,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// Kept separate from `args` so Settings reset does not erase a hand-written launch line.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_args: Vec<String>,
    /// SVG or PNG file shown as the agent's logo; it does not change how the agent starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// The logo in dark themes.
    #[serde(default, rename = "iconDark", alias = "icon_dark", skip_serializing_if = "Option::is_none")]
    pub icon_dark: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Set when the agent was installed from the ACP Registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry: Option<RegistryRef>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RegistryRef {
    pub id: String,
    pub version: String,
}

impl Driver {
    fn is_acp(&self) -> bool {
        *self == Driver::Acp
    }
}

impl CustomAgent {
    fn icon_files(&self) -> IconFiles {
        IconFiles { light: self.icon.clone(), dark: self.icon_dark.clone(), inherited: false }
    }

    pub(crate) fn read(path: &Path) -> Result<Self, String> {
        let agent = std::fs::read_to_string(path)
            .map_err(|e| e.to_string())
            .and_then(|t| toml::from_str::<CustomAgent>(&t).map_err(|e| e.to_string()))?;
        if agent.command.is_empty() && agent.base.is_none() {
            return Err("missing field `command`".into());
        }
        Ok(agent)
    }

    /// Writes the file atomically (a reader never sees half of it).
    pub(crate) fn write(&self, path: &Path) -> std::io::Result<()> {
        let text = toml::to_string(self).map_err(std::io::Error::other)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("toml.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, path)
    }

    /// Reads agent `id`'s file with its environment values filled in from `secrets`; values
    /// still written in the file (by hand, by an older version) move there first. A registry
    /// install keeps the environment its registry entry gives it in the file.
    pub(crate) fn read_with(path: &Path, id: &str, secrets: Option<&dyn EnvSecrets>) -> Result<Self, String> {
        let mut agent = Self::read(path)?;
        let Some(secrets) = secrets.filter(|_| agent.registry.is_none()) else {
            return Ok(agent);
        };
        let written = agent.env.values().any(|v| !v.is_empty());
        for (name, value) in agent.env.iter_mut() {
            if value.is_empty()
                && let Some(saved) = secrets.get(&env_key(id, name))
            {
                *value = saved;
            }
        }
        if written && let Err(e) = agent.write_with(path, id, Some(secrets)) {
            tracing::warn!("agent {id}: could not move environment values out of {}: {}", path.display(), e.message);
        }
        Ok(agent)
    }

    /// Writes agent `id`'s file with the environment's names only, its values saved in `secrets`.
    pub(crate) fn write_with(&self, path: &Path, id: &str, secrets: Option<&dyn EnvSecrets>) -> IdeResult<()> {
        let Some(secrets) = secrets.filter(|_| self.registry.is_none()) else {
            return Ok(self.write(path)?);
        };
        let mut keys = Vec::with_capacity(self.env.len());
        for (name, value) in &self.env {
            let key = env_key(id, name);
            if value.is_empty() {
                secrets.delete(&key);
            } else if secrets.get(&key).as_deref() != Some(value.as_str()) {
                secrets.set(&key, value)?;
            }
            keys.push(key);
        }
        forget_env(Some(secrets), id, &keys);
        let names = self.env.keys().map(|name| (name.clone(), String::new())).collect();
        Ok(Self { env: names, ..self.clone() }.write(path)?)
    }
}

fn env_key(id: &str, name: &str) -> String {
    format!("agent/{id}/env/{}", name.replace('%', "%25").replace('/', "%2F"))
}

/// Forgets agent `id`'s saved environment values, except `keep`.
fn forget_env(secrets: Option<&dyn EnvSecrets>, id: &str, keep: &[String]) {
    let Some(secrets) = secrets else { return };
    for key in secrets.keys(&format!("agent/{id}/env/")) {
        if !keep.contains(&key) {
            secrets.delete(&key);
        }
    }
}

/// Built-in agents, then the `*.toml` agents of `custom_dir`; a custom agent with a
/// built-in id replaces it. Instances of a built-in (`base`) are resolved last, against
/// the built-in as its own file left it, so file order does not matter.
pub(crate) fn load(custom_dir: Option<&Path>, secrets: Option<&dyn EnvSecrets>) -> Vec<ProviderSpec> {
    let mut specs = builtins();
    let mut files: Vec<PathBuf> = custom_dir
        .and_then(|d| std::fs::read_dir(d).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "toml"))
        .collect();
    files.sort();
    let mut instances = Vec::new();
    for path in files {
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_owned) else { continue };
        let explicit_driver = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| toml::from_str::<toml::Table>(&t).ok())
            .is_some_and(|t| t.contains_key("driver"));
        let agent = match CustomAgent::read_with(&path, &id, secrets) {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!("skipping agent {}: {e}", path.display());
                continue;
            }
        };
        if let Some(base) = agent.base.clone() {
            if builtin_spec(&id).is_some() {
                tracing::warn!("skipping agent {}: a built-in agent cannot have a base", path.display());
            } else if agent.registry.is_some() {
                tracing::warn!("skipping agent {}: an ACP Registry install cannot have a base", path.display());
            } else if builtin_spec(&base).is_none() {
                tracing::warn!("skipping agent {}: {base} is not a built-in agent", path.display());
            } else {
                instances.push((id, agent));
            }
            continue;
        }
        let icon = agent.icon_files();
        let env: Vec<(String, String)> = agent.env.into_iter().collect();
        let source = match agent.registry {
            Some(r) => AgentSource::Registry { version: r.version, update: None },
            None => AgentSource::Custom,
        };
        let mut spec = ProviderSpec {
            name: agent.name.unwrap_or_else(|| id.clone()),
            driver: agent.driver,
            command: agent.command,
            managed_cli: None,
            args: agent.args,
            additional_args_len: 0,
            service: None,
            env,
            login_hint: "Sign in with the agent's own command line first.".into(),
            source,
            base: None,
            icon,
            id,
        };
        match specs.iter_mut().find(|s| s.id == spec.id) {
            Some(existing) => {
                if !(matches!(spec.source, AgentSource::Registry { .. }) && registry_uses_separate_binary(&spec)) {
                    spec.login_hint = existing.login_hint.clone();
                }
                if !explicit_driver && existing.driver == Driver::Copilot && spec.driver == Driver::Acp {
                    // Registry installs (`github-copilot-cli`) record `args = ["--acp"]` with no
                    // `driver`; upgrade them in place to the native headless driver (which
                    // automatically falls back to `--acp`) while keeping the installed executable
                    // path and registry version tracking. Explicit `driver = "acp"` stays ACP.
                    spec.driver = Driver::Copilot;
                    spec.args = crate::native::copilot::headless_args(&spec.args);
                }
                if spec.source == AgentSource::Custom {
                    if allows_additional_args(existing, spec.driver) {
                        spec.additional_args_len = agent.additional_args.len();
                        spec.args.extend(agent.additional_args);
                    }
                    spec.source = AgentSource::Builtin;
                }
                *existing = spec;
            }
            None => specs.push(spec),
        }
    }
    for (id, agent) in instances {
        let own_icon = agent.icon_files();
        let base = agent.base.expect("instances have a base");
        let Some(base_spec) = specs.iter().find(|s| s.id == base && s.base.is_none()) else { continue };
        let (driver, command, args) = if agent.command.is_empty() {
            (base_spec.driver, base_spec.command.clone(), base_spec.args.clone())
        } else {
            (agent.driver, agent.command, agent.args)
        };
        let login_hint = base_spec.login_hint.clone();
        let icon = if own_icon.is_empty() { IconFiles { inherited: true, ..base_spec.icon.clone() } } else { own_icon };
        // Copies of one agent follow it, in the order of their file names.
        let at = specs.iter().rposition(|s| s.base_id() == base).map_or(specs.len(), |i| i + 1);
        specs.insert(
            at,
            ProviderSpec {
                name: agent.name.unwrap_or_else(|| id.clone()),
                driver,
                command,
                managed_cli: None,
                args,
                additional_args_len: 0,
                service: None,
                env: agent.env.into_iter().collect(),
                login_hint,
                source: AgentSource::Custom,
                base: Some(base),
                icon,
                id,
            },
        );
    }
    specs
}

/// `value` with a leading `~` (alone or before a path separator) replaced by the user's home,
/// as a shell does for `NAME=~/path`.
pub(crate) fn expand_home(value: &str) -> String {
    let rest = match value.strip_prefix('~') {
        Some("") => "",
        Some(rest) if rest.starts_with('/') || rest.starts_with('\\') => &rest[1..],
        _ => return value.to_owned(),
    };
    match crate::home_dir() {
        Some(home) if rest.is_empty() => home.to_string_lossy().into_owned(),
        Some(home) => home.join(rest).to_string_lossy().into_owned(),
        None => value.to_owned(),
    }
}

/// Whether `command` resolves to an executable (a path, or a name on [`ide_core::tool_path::search_path`]).
#[cfg(test)]
pub(crate) fn installed(command: &str) -> bool {
    installed_with_env(command, &[])
}

pub(crate) fn installed_with_env(command: &str, env: &[(String, String)]) -> bool {
    let p = Path::new(command);
    if p.components().count() > 1 || p.is_absolute() {
        return is_executable(p);
    }
    if let Some((_, path)) = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        && ide_core::process::find_executable(command, std::ffi::OsStr::new(path)).is_some()
    {
        return true;
    }
    ide_core::process::find_executable(command, &ide_core::tool_path::search_path()).is_some()
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn node_agent_login_reports_an_unsatisfied_engine_before_starting() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("bin");
        let package = temp.path().join("lib/node_modules/@qoder-ai/qodercli");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{"name":"@qoder-ai/qodercli","bin":{"qodercli":"cli.js"},"engines":{"node":">=999999"}}"#,
        )
        .unwrap();
        let entry = package.join("cli.js");
        std::fs::write(&entry, "#!/usr/bin/env node\n").unwrap();
        symlink(&entry, bin.join("qodercli")).unwrap();
        std::fs::write(bin.join("node"), "#!/bin/sh\necho v16.20.2\n").unwrap();
        for executable in [entry, bin.join("node")] {
            std::fs::set_permissions(executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(
            temp.path().join("qoder.toml"),
            format!("name = 'Qoder'\ncommand = 'qodercli'\n[env]\nPATH = {:?}\n", bin.to_str().unwrap()),
        )
        .unwrap();

        let error = crate::login_launch_without_project(Some(temp.path()), None, temp.path(), "qoder").unwrap_err();
        assert_eq!(error.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(error.message.contains("Qoder needs Node.js >=999999, found 16.20.2 on PATH"), "{error}");
    }
    use serde_json::json;

    #[test]
    fn hermes_is_built_in_over_acp() {
        let spec = builtin_spec("hermes").unwrap();
        assert_eq!(spec.driver, Driver::Acp);
        let info = describe(&spec);
        assert_eq!((info.name.as_str(), info.command.as_str()), ("Hermes Agent", "hermes acp"));
        assert_eq!(info.login_hint.as_deref(), Some("Run `hermes model` in a terminal."));
    }

    #[test]
    fn antigravity_is_built_in_over_acp() {
        let spec = builtin_spec("antigravity-acp").unwrap();
        assert_eq!(spec.driver, Driver::Acp);
        assert!(!is_builtin("antigravity-acp"));
        let info = describe(&spec);
        assert_eq!((info.name.as_str(), info.command.as_str()), ("Google Antigravity", "agy acp"));
        assert_eq!(info.login_hint.as_deref(), Some("Run `agy login` in a terminal."));
        assert!(info.command_editable);
        assert_eq!(info.additional_args, Some(vec![]));
    }

    #[test]
    fn registry_antigravity_does_not_inherit_cli_login_subcommand() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(if cfg!(windows) { "agy_acp_server.exe" } else { "agy_acp_server.par" });
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        CustomAgent {
            name: Some("Google Antigravity".into()),
            base: None,
            driver: Driver::Acp,
            command: bin.to_string_lossy().into_owned(),
            args: Vec::new(),
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::new(),
            registry: Some(RegistryRef { id: "antigravity-acp".into(), version: "1.5.2".into() }),
        }
        .write(&dir.path().join("antigravity-acp.toml"))
        .unwrap();

        let reg = load(Some(dir.path()), None).into_iter().find(|s| s.id == "antigravity-acp").unwrap();
        assert_eq!(reg.source, AgentSource::Registry { version: "1.5.2".into(), update: None });
        assert_eq!(reg.login_hint, "Sign in with the agent's own command line first.");
        assert_eq!(describe(&reg).login_hint.as_deref(), Some("Sign in with the agent's own command line first."));
        assert!(reg.login_launch(dir.path(), None).is_err());
        let terminal_launch = reg.login_launch(dir.path(), Some(&["--login".into()])).unwrap();
        assert_eq!(terminal_launch.program, bin);
        assert_eq!(terminal_launch.args, ["--login"]);

        let cli_bin = dir.path().join(if cfg!(windows) { "cli_windows_x64.exe" } else { "antigravity" });
        std::fs::write(&cli_bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cli_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        CustomAgent {
            name: Some("Google Antigravity".into()),
            base: None,
            driver: Driver::Acp,
            command: cli_bin.to_string_lossy().into_owned(),
            args: vec!["acp".into(), "--process-per-session".into()],
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::new(),
            registry: Some(RegistryRef { id: "antigravity-acp".into(), version: "1.5.32".into() }),
        }
        .write(&dir.path().join("antigravity-acp.toml"))
        .unwrap();
        let cli_reg = load(Some(dir.path()), None).into_iter().find(|s| s.id == "antigravity-acp").unwrap();
        assert_eq!(cli_reg.source, AgentSource::Registry { version: "1.5.32".into(), update: None });
        assert_eq!(cli_reg.login_hint, "Run `agy login` in a terminal.");
        let cli_login = cli_reg.login_launch(dir.path(), None).unwrap();
        assert_eq!(cli_login.program, cli_bin);
        assert_eq!(cli_login.args, ["login"]);

        std::fs::remove_file(dir.path().join("antigravity-acp.toml")).unwrap();
        let builtin = load(Some(dir.path()), None).into_iter().find(|s| s.id == "antigravity-acp").unwrap();
        assert_eq!(builtin.source, AgentSource::Builtin);
        assert_eq!((builtin.command.as_str(), builtin.args.as_slice()), ("agy", &["acp".to_owned()][..]));
    }

    #[test]
    fn qoder_global_and_cn_editions_are_both_built_in() {
        let info = |id: &str| describe(&load(None, None).into_iter().find(|s| s.id == id).unwrap());
        let (global, cn) = (info("qoder"), info("qodercn"));
        assert_eq!((global.name.as_str(), global.command.as_str()), ("Qoder", "qodercli --acp"));
        assert_eq!((cn.name.as_str(), cn.command.as_str()), ("Qoder CN", "qoderclicn --acp"));
        assert_eq!(global.login_hint.as_deref(), Some("Run `qodercli login` in a terminal."));
    }

    #[test]
    fn qodercn_is_available_without_a_file_and_preserves_existing_customizations() {
        let dir = tempfile::tempdir().unwrap();
        let qodercn = load(None, None).into_iter().find(|s| s.id == "qodercn").unwrap();
        assert_eq!(qodercn.driver, Driver::Acp);
        assert!(!is_unlisted(&qodercn));
        let info = describe(&qodercn);
        assert_eq!(info.name, "Qoder CN");
        assert_eq!(info.command, "qoderclicn --acp");
        assert_eq!(info.source, AgentSource::Builtin);
        assert!(info.command_editable);
        assert_eq!(info.login_hint.as_deref(), Some("Run `qoderclicn login` in a terminal."));

        std::fs::write(
            dir.path().join("qodercn.toml"),
            "command = \"/custom/qoderclicn\"\nargs = [\"--acp\"]\n[env]\nK = \"v\"\n",
        )
        .unwrap();
        let specs = load(Some(dir.path()), None);
        assert_eq!(specs.iter().filter(|s| s.id == "qodercn").count(), 1);
        let custom = specs.iter().find(|s| s.id == "qodercn").unwrap();
        assert_eq!(custom.command, "/custom/qoderclicn");
        assert_eq!(custom.env, [("K".into(), "v".into())]);
        set_builtin_command(dir.path(), None, "qodercn", None).unwrap();
        let reset = load(Some(dir.path()), None).into_iter().find(|s| s.id == "qodercn").unwrap();
        assert_eq!(reset.command, "qoderclicn");
        assert_eq!(reset.args, ["--acp"]);
        assert_eq!(reset.env, custom.env);
    }

    #[test]
    fn every_builtin_login_hint_yields_the_arguments_sign_in_runs() {
        // Sign In runs the arguments in the hint's backticks: rewording a hint must keep that form.
        for spec in builtins() {
            if matches!(spec.id.as_str(), "claude-acp" | "codex-acp" | "vibe") {
                continue;
            }
            assert!(builtin_login_args(&spec).is_some(), "{}: {}", spec.id, spec.login_hint);
        }
        let args = |id: &str| builtin_login_args(&builtin_spec(id).unwrap()).unwrap();
        // Bare `claude` opens a session that never exits when an account is already signed in.
        assert_eq!(args("claude"), ["auth", "login"]);
        assert_eq!(args("copilot"), ["login"]);
        assert_eq!(args("goose"), ["configure"]);
        assert_eq!(args("atomcode"), ["login"]);
        assert_eq!(args("hermes"), ["model"]);
        assert_eq!(args("antigravity-acp"), ["login"]);
        // dsh requires an explicit profile; bare `dsh` exits with an error.
        assert_eq!(args("deepseek-harness"), ["--profile", "web"]);
        assert!(args("qwen").is_empty());
    }

    #[test]
    fn login_hints_cover_all_builtin_commands_and_preserve_separate_login_tools() {
        for spec in builtins() {
            let separate = matches!(spec.id.as_str(), "claude-acp" | "codex-acp" | "vibe");
            for windows in [false, true] {
                let program =
                    if windows { Path::new(r"C:\Agent Tools\renamed.cmd") } else { Path::new("/agent tools/renamed") };
                let hint = render_login_hint(&spec, program, None, windows);
                if separate {
                    assert_eq!(hint, spec.login_hint, "{}", spec.id);
                } else {
                    let prefix =
                        if windows { "Run `& 'C:\\Agent Tools\\renamed.cmd'" } else { "Run `'/agent tools/renamed'" };
                    assert!(hint.starts_with(prefix), "{}: {hint}", spec.id);
                    assert_eq!(
                        render_login_hint(&spec, program, Some(program), windows),
                        spec.login_hint,
                        "a PATH-resolved command stays bare: {}",
                        spec.id
                    );
                    assert_eq!(render_login_hint(&spec, program, Some(Path::new("/other/install")), windows), hint);
                }
            }
        }
    }

    #[test]
    fn login_programs_quote_shell_metacharacters_and_keep_arguments() {
        let cursor = builtin_spec("cursor").unwrap();
        assert_eq!(
            render_login_hint(&cursor, Path::new("/agent's tools/$cli"), None, false),
            "Run `'/agent'\\''s tools/$cli' login` in a terminal."
        );
        assert_eq!(
            render_login_hint(&cursor, Path::new(r"C:\agent's tools\$cli.cmd"), None, true),
            r"Run `& 'C:\agent''s tools\$cli.cmd' login` in a terminal."
        );
        let opencode = builtin_spec("opencode").unwrap();
        assert_eq!(
            render_login_hint(&opencode, Path::new("/registry/opencode"), None, false),
            "Run `'/registry/opencode' auth login` in a terminal."
        );
        let mut custom = cursor;
        custom.id = "custom".into();
        custom.login_hint = "Sign in with the agent's own command line first.".into();
        assert_eq!(render_login_hint(&custom, Path::new("/custom"), None, false), custom.login_hint);
    }

    #[test]
    fn launch_resolution_uses_the_child_path_and_absolutizes_relative_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let mut cursor = builtin_spec("cursor").unwrap();
        let command = if cfg!(windows) { "cursor-agent.cmd" } else { "cursor-agent" };
        let program = dir.path().join(command);
        std::fs::write(&program, "").unwrap();
        cursor.env.push(("PATH".into(), dir.path().to_string_lossy().into_owned()));
        let resolved = cursor.clone().resolve_for_launch(dir.path());
        assert_eq!(Path::new(&resolved.command), program);
        assert!(resolved.sign_in_message(&[]).contains(&*program.to_string_lossy()));
        cursor.command = format!("tools/{command}");
        let resolved = cursor.resolve_for_launch(dir.path());
        assert_eq!(Path::new(&resolved.command), dir.path().join("tools").join(command));
    }

    #[test]
    fn terminal_login_programs_quote_the_binary_and_each_argument() {
        for (windows, expected) in [
            (false, "'/agent'\\''s tools/$cli' auth login --account 'user name' 'a'\\''b' '$token' ''"),
            (true, "& '/agent''s tools/$cli' auth login --account 'user name' 'a''b' '$token' ''"),
        ] {
            assert_eq!(
                render_shell_command(
                    Path::new("/agent's tools/$cli"),
                    ["auth", "login", "--account", "user name", "a'b", "$token", ""],
                    windows
                ),
                expected
            );
        }
        let mut spec = builtin_spec("cursor").unwrap();
        spec.id = "custom".into();
        spec.source = AgentSource::Registry { version: "1.4.5".into(), update: None };
        spec.login_hint = "Sign in with the agent's own command line first.".into();
        for method in [
            json!({"type": "terminal"}),
            json!({"type": "terminal", "args": ["login", null]}),
            json!({"type": "agent", "args": ["login"]}),
        ] {
            assert_eq!(
                spec.sign_in_message(&[method]),
                "Cursor needs you to sign in. Sign in with the agent's own command line first."
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn registry_login_hint_names_the_installed_executable() {
        let mut spec = builtin_spec("cursor").unwrap();
        spec.command = "/registry path/dist-package/cursor-agent".into();
        assert_eq!(
            describe(&spec).login_hint.as_deref(),
            Some("Run `'/registry path/dist-package/cursor-agent' login` in a terminal.")
        );
    }

    #[cfg(unix)]
    #[test]
    fn codex_auto_launch_compares_daemon_and_path_installations() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("cli/codex");
        let home = "codex:home";
        let daemon = dir.path().join(home).join("packages/app-server-daemon/current/bin/codex");
        for (program, version) in [(&cli, "1000.0.0"), (&daemon, "1000.1.0")] {
            std::fs::create_dir_all(program.parent().unwrap()).unwrap();
            std::fs::write(program, format!("#!/bin/sh\necho codex-cli {version}\n")).unwrap();
            std::fs::set_permissions(program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut spec = builtin_spec("codex").unwrap();
        spec.env = vec![("CODEX_HOME".into(), home.into()), ("PATH".into(), "cli".into())];
        let launch = spec.clone().resolve_for_launch(dir.path());
        assert_eq!(Path::new(&launch.command), daemon);
        assert_eq!(launch.args, ["app-server"]);
        assert!(
            spec.executables(None, dir.path(), None)
                .installs
                .iter()
                .any(|install| install.auto && Path::new(&install.path) == daemon)
        );

        let mut pinned = spec.clone();
        pinned.command = cli.to_string_lossy().into_owned();
        assert_eq!(Path::new(&pinned.resolve_for_launch(dir.path()).command), cli);

        std::fs::remove_file(daemon).unwrap();
        assert_eq!(Path::new(&spec.resolve_for_launch(dir.path()).command), cli);
    }

    #[test]
    fn launch_metadata_distinguishes_defaults_overrides_and_read_only_agents() {
        let dir = tempfile::tempdir().unwrap();
        let list = || load(Some(dir.path()), None).iter().map(describe).collect::<Vec<_>>();
        let defaults = list();
        let codex = defaults.iter().find(|p| p.id == "codex").unwrap();
        assert_eq!(codex.program, "codex");
        assert_eq!(codex.default_program.as_deref(), Some("codex"));
        assert_eq!(codex.args, ["app-server"]);
        assert_eq!(codex.default_args, codex.args);
        assert_eq!(codex.command, "codex app-server");
        assert_eq!(codex.login_hint.as_deref(), Some("Run `codex login` in a terminal."));
        assert!(!codex.command_overridden);
        assert!(codex.command_editable);
        for p in &defaults {
            assert_eq!(p.source, AgentSource::Builtin);
            assert!(p.default_program.is_some());
            assert_eq!(p.command_editable, !uses_package_runner(&p.program));
            assert_eq!(
                p.command_read_only_reason,
                uses_package_runner(&p.program).then_some(AgentCommandReadOnlyReason::PackageRunner)
            );
        }
        set_builtin_command(dir.path(), None, "codex", Some("/path with spaces/codex")).unwrap();
        let overridden = list().into_iter().find(|p| p.id == "codex").unwrap();
        assert_eq!(overridden.program, "/path with spaces/codex");
        assert_eq!(overridden.args, codex.args);
        assert_eq!(overridden.default_program, codex.default_program);
        assert!(overridden.command_overridden && overridden.command_editable);
        assert_eq!(overridden.source, AgentSource::Builtin);
        set_builtin_command(dir.path(), None, "codex", Some("codex")).unwrap();
        assert!(!list().iter().find(|p| p.id == "codex").unwrap().command_overridden);
        std::fs::write(
            dir.path().join("gemini.toml"),
            "command = \"/registry/gemini\"\n[registry]\nid = \"gemini\"\nversion = \"1.0\"\n",
        )
        .unwrap();
        let registry = list().into_iter().find(|p| p.id == "gemini").unwrap();
        assert_eq!(registry.default_program.as_deref(), Some("gemini"));
        assert!(!registry.command_editable);
        assert_eq!(registry.command_read_only_reason, Some(AgentCommandReadOnlyReason::Registry));
        assert!(matches!(registry.source, AgentSource::Registry { .. }));
        std::fs::write(dir.path().join("mine.toml"), "command = \"mine\"\n").unwrap();
        let custom = list().into_iter().find(|p| p.id == "mine").unwrap();
        assert_eq!(custom.default_program, None);
        assert_eq!(custom.command_read_only_reason, Some(AgentCommandReadOnlyReason::CustomAgent));
    }

    #[test]
    fn custom_agents_extend_and_override_the_builtins() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
        write("mine.toml", "name = \"Mine\"\ncommand = \"/opt/mine\"\nargs = [\"acp\"]\n[env]\nK = \"v\"\n");
        write("gemini.toml", "command = \"gemini\"\nargs = [\"--acp\"]\n");
        write("broken.toml", "nope = 1\n");
        let specs = load(Some(dir.path()), None);
        let mine = specs.iter().find(|s| s.id == "mine").unwrap();
        assert_eq!((mine.name.as_str(), mine.command.as_str()), ("Mine", "/opt/mine"));
        assert_eq!(mine.env, vec![("K".to_owned(), "v".to_owned())]);
        let gemini = specs.iter().find(|s| s.id == "gemini").unwrap();
        assert_eq!((gemini.name.as_str(), gemini.args.as_slice()), ("gemini", &["--acp".to_owned()][..]));
        assert!(!specs.iter().any(|s| s.id == "broken"));
        assert_eq!(specs.iter().filter(|s| s.id == "claude").count(), 1);
        assert!(!installed("/definitely/not/here"));
        assert!(installed("sh"));
    }

    #[test]
    fn installed_with_env_resolves_executables_on_provider_path() {
        let dir = tempfile::tempdir().unwrap();
        let name = if cfg!(windows) { "fake-agent.cmd" } else { "fake-agent" };
        let exe = dir.path().join(name);
        std::fs::write(&exe, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(!installed("fake-agent"));
        let env = vec![("PATH".to_owned(), dir.path().to_string_lossy().into_owned())];
        assert!(installed_with_env("fake-agent", &env));
    }

    #[test]
    fn set_builtin_env_writes_and_clears_the_environment() {
        let dir = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([("CLAUDE_CODE_ENTRYPOINT".to_owned(), "openidea".to_owned())]);
        set_builtin_env(dir.path(), None, "claude", env.clone()).unwrap();
        let claude = load(Some(dir.path()), None).into_iter().find(|s| s.id == "claude").unwrap();
        assert_eq!(claude.env, vec![("CLAUDE_CODE_ENTRYPOINT".to_owned(), "openidea".to_owned())]);
        assert_eq!(describe(&claude).env, env);
        // The command override and the environment are kept independently.
        set_builtin_command(dir.path(), None, "claude", Some("/opt/claude")).unwrap();
        set_builtin_command(dir.path(), None, "claude", None).unwrap();
        assert!(dir.path().join("claude.toml").is_file());
        set_builtin_env(dir.path(), None, "claude", BTreeMap::new()).unwrap();
        assert!(!dir.path().join("claude.toml").exists());
        set_builtin_env(dir.path(), None, "not-a-builtin", env).unwrap_err();
    }

    #[test]
    fn additional_args_append_and_reset_without_replacing_agent_file_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let omp = || load(Some(root), None).into_iter().find(|spec| spec.id == "omp").unwrap();
        assert_eq!(describe(&omp()).additional_args, Some(vec![]));
        set_builtin_additional_args(root, None, "omp", vec!["--extra".into()]).unwrap();
        assert_eq!(omp().args, ["acp", "--extra"]);
        set_builtin_additional_args(root, None, "omp", vec![]).unwrap();
        assert!(!root.join("omp.toml").exists());

        let file = root.join("omp.toml");
        std::fs::write(
            &file,
            "name = \"My OMP\"\ncommand = \"/opt/my tools/omp\"\nargs = [\"acp\", \"--manual\"]\n[env]\nKEEP = \"value\"\n",
        )
        .unwrap();
        let original = omp();
        let extra = vec!["--label".into(), "two words".into(), String::new()];
        set_builtin_additional_args(root, None, "omp", extra.clone()).unwrap();
        let configured = omp();
        assert_eq!(configured.args, ["acp", "--manual", "--label", "two words", ""]);
        assert_eq!(describe(&configured).additional_args, Some(extra));
        set_builtin_additional_args(root, None, "omp", vec![]).unwrap();
        assert_eq!(omp(), original);
    }

    #[test]
    fn additional_args_cannot_modify_managed_or_non_acp_launches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("gemini.toml"),
            "command = \"gemini\"\nargs = [\"--experimental-acp\"]\n[registry]\nid = \"gemini\"\nversion = \"1\"\n",
        )
        .unwrap();
        std::fs::write(root.join("mine.toml"), "command = \"mine\"\n").unwrap();
        std::fs::write(root.join("omp.toml"), "command = \"omp\"\ndriver = \"codex\"\n").unwrap();
        let before = load(Some(root), None);
        for id in ["gemini", "mine", "omp", "codex", "claude-acp"] {
            let spec = before.iter().find(|spec| spec.id == id).unwrap();
            assert!(describe(spec).additional_args.is_none());
            assert!(set_builtin_additional_args(root, None, id, vec!["--extra".into()]).is_err());
        }
        assert_eq!(load(Some(root), None), before);
    }

    #[test]
    fn registry_copilot_allows_only_the_github_account_override() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("copilot.toml");
        CustomAgent {
            name: Some("GitHub Copilot".into()),
            base: None,
            driver: Driver::Acp,
            command: "/tools/copilot".into(),
            args: vec!["--acp".into()],
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::from([("REGISTRY_SETTING".into(), "kept".into())]),
            registry: Some(RegistryRef { id: "copilot".into(), version: "1.0.0".into() }),
        }
        .write(&file)
        .unwrap();

        set_builtin_env(
            dir.path(),
            None,
            "copilot",
            BTreeMap::from([
                ("REGISTRY_SETTING".into(), "kept".into()),
                (COPILOT_GITHUB_ACCOUNT_ENV.into(), "alice-work".into()),
            ]),
        )
        .unwrap();
        let spec = load(Some(dir.path()), None).into_iter().find(|spec| spec.id == "copilot").unwrap();
        assert_eq!(copilot_github_account(&spec.env).as_deref(), Some("alice-work"));

        set_builtin_env(dir.path(), None, "copilot", BTreeMap::from([("REGISTRY_SETTING".into(), "changed".into())]))
            .unwrap_err();
    }

    #[test]
    fn launch_metadata_never_passes_the_github_account_control_to_copilot() {
        let mut spec = builtin_spec("copilot").unwrap();
        spec.env.push((COPILOT_GITHUB_ACCOUNT_ENV.into(), "alice-work".into()));
        let resolved = spec.resolve_for_launch(Path::new("."));
        assert!(resolved.env.iter().all(|(name, _)| name != COPILOT_GITHUB_ACCOUNT_ENV));
    }

    #[test]
    fn a_leading_tilde_in_the_environment_is_the_home_folder() {
        let home = crate::home_dir().unwrap();
        let mut spec = builtin_spec("claude").unwrap();
        for (name, value) in [("A", "~/.claude-work"), ("B", "~"), ("C", "a~/b"), ("D", "~user/x"), ("E", "/abs")] {
            spec.env.push((name.into(), value.into()));
        }
        let resolved = spec.resolve_for_launch(Path::new("."));
        let value = |name: &str| resolved.env.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone()).unwrap();
        assert_eq!(value("A"), home.join(".claude-work").to_string_lossy());
        assert_eq!(value("B"), home.to_string_lossy());
        assert_eq!((value("C"), value("D"), value("E")), ("a~/b".into(), "~user/x".into(), "/abs".into()));
    }

    #[test]
    fn acp_adapters_of_native_agents_are_unlisted_until_customized() {
        let dir = tempfile::tempdir().unwrap();
        let unlisted =
            |dir: &Path| load(Some(dir), None).into_iter().filter(is_unlisted).map(|s| s.id).collect::<Vec<_>>();
        assert_eq!(unlisted(dir.path()), ["claude-acp", "codex-acp"]);
        set_builtin_env(dir.path(), None, "codex-acp", BTreeMap::from([("A".to_owned(), "1".to_owned())])).unwrap();
        assert_eq!(unlisted(dir.path()), ["claude-acp"]);
    }

    #[test]
    fn set_builtin_command_overrides_and_clears_a_builtin() {
        let dir = tempfile::tempdir().unwrap();
        set_builtin_command(dir.path(), None, "not-a-builtin", Some("/x")).unwrap_err();
        set_builtin_command(dir.path(), None, "claude", Some("/opt/claude")).unwrap();
        let claude = load(Some(dir.path()), None).into_iter().find(|s| s.id == "claude").unwrap();
        assert_eq!((claude.command.as_str(), claude.driver), ("/opt/claude", Driver::Claude));
        assert!(claude.args.is_empty());
        // A registry install is neither overwritten nor removed by a command override.
        let path = dir.path().join("codex.toml");
        CustomAgent {
            name: None,
            base: None,
            driver: Driver::Acp,
            command: "amp".into(),
            args: vec![],
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::new(),
            registry: Some(RegistryRef { id: "amp-acp".into(), version: "1.0.0".into() }),
        }
        .write(&path)
        .unwrap();
        set_builtin_command(dir.path(), None, "codex", Some("/x")).unwrap_err();
        set_builtin_command(dir.path(), None, "codex", None).unwrap_err();
        assert!(path.exists());
        // Clearing (twice) returns the built-in to auto-detection.
        set_builtin_command(dir.path(), None, "claude", None).unwrap();
        set_builtin_command(dir.path(), None, "claude", None).unwrap();
        assert!(!dir.path().join("claude.toml").exists());
        assert_eq!(load(Some(dir.path()), None).iter().find(|s| s.id == "claude").unwrap().command, "claude");
    }

    #[test]
    fn set_builtin_command_preserves_other_customizations_on_save_and_reset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude.toml");
        for field in ["name", "driver", "args", "env", "unnamed"] {
            let mut agent = CustomAgent {
                name: Some("Claude Code".into()),
                base: None,
                driver: Driver::Claude,
                command: "/old/claude".into(),
                args: vec![],
                additional_args: Vec::new(),
                icon: None,
                icon_dark: None,
                env: BTreeMap::new(),
                registry: None,
            };
            match field {
                "name" => agent.name = Some("My Claude".into()),
                "driver" => agent.driver = Driver::Acp,
                "args" => agent.args.push("--verbose".into()),
                "env" => {
                    agent.env.insert("K".into(), "v".into());
                }
                "unnamed" => agent.name = None,
                _ => unreachable!(),
            }
            agent.write(&path).unwrap();

            set_builtin_command(dir.path(), None, "claude", Some("/new/claude")).unwrap();
            agent.command = "/new/claude".into();
            assert_eq!(CustomAgent::read(&path).unwrap(), agent, "{field}");

            set_builtin_command(dir.path(), None, "claude", None).unwrap();
            agent.command = "claude".into();
            assert_eq!(CustomAgent::read(&path).unwrap(), agent, "{field}");
        }
    }

    #[test]
    fn resetting_a_command_only_override_removes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codex.toml");
        std::fs::write(
            &path,
            "name = \"Codex\"\ndriver = \"codex\"\ncommand = \"/custom/codex\"\nargs = [\"app-server\"]\n",
        )
        .unwrap();

        set_builtin_command(dir.path(), None, "codex", None).unwrap();

        assert!(!path.exists());
        assert_eq!(
            load(Some(dir.path()), None).into_iter().find(|s| s.id == "codex").unwrap(),
            builtin_spec("codex").unwrap()
        );
    }

    #[test]
    fn agent_files_round_trip_with_their_registry_table() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agents").join("amp-acp.toml");
        let agent = CustomAgent {
            name: Some("Amp".into()),
            base: None,
            driver: Driver::Acp,
            command: "/data/agents/tools/amp-acp/0.10.0/amp-acp".into(),
            args: vec!["acp".into()],
            additional_args: Vec::new(),
            icon: None,
            icon_dark: None,
            env: BTreeMap::from([("K".to_owned(), "v".to_owned())]),
            registry: Some(RegistryRef { id: "amp-acp".into(), version: "0.10.0".into() }),
        };
        agent.write(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("[registry]") && !text.contains("driver"), "{text}");
        assert_eq!(CustomAgent::read(&path).unwrap(), agent);
        let spec = load(Some(path.parent().unwrap()), None).into_iter().find(|s| s.id == "amp-acp").unwrap();
        assert_eq!(spec.source, AgentSource::Registry { version: "0.10.0".into(), update: None });
        assert!(toml::from_str::<CustomAgent>("command = \"x\"\n[registry]\nid = \"x\"\n").is_err());
    }

    fn custom_input(id: &str) -> CustomAgentInput {
        CustomAgentInput {
            id: id.into(),
            name: "Mine".into(),
            base: None,
            command: "/opt/mine".into(),
            args: vec!["acp".into()],
            env: BTreeMap::from([("K".to_owned(), "v".to_owned())]),
            icon: None,
            icon_dark: None,
        }
    }

    const SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path d="M2 2h12v12z"/></svg>"#;

    fn described(dir: &Path, id: &str) -> AgentProvider {
        describe(&load(Some(dir), None).into_iter().find(|s| s.id == id).unwrap_or_else(|| panic!("{id} is listed")))
    }

    #[test]
    fn an_agent_file_names_its_icon() {
        let dir = tempfile::tempdir().unwrap();
        let (light, dark) = (dir.path().join("logo.svg"), dir.path().join("logo-dark.PNG"));
        std::fs::write(&light, SVG).unwrap();
        std::fs::write(&dark, b"\x89PNG\r\n\x1a\nrest").unwrap();
        std::fs::write(
            dir.path().join("mine.toml"),
            format!("command = '/opt/mine'\nicon = '{}'\niconDark = '{}'\n", light.display(), dark.display()),
        )
        .unwrap();
        std::fs::write(dir.path().join("plain.toml"), "command = '/opt/mine'\n").unwrap();

        let mine = described(dir.path(), "mine");
        let icon = mine.icon.clone().unwrap();
        assert_eq!(icon.file.as_deref(), light.to_str());
        assert_eq!(icon.file_dark.as_deref(), dark.to_str());
        assert!(icon.url.unwrap().starts_with("data:image/svg+xml;base64,"));
        assert!(icon.url_dark.unwrap().starts_with("data:image/png;base64,"));
        // The icon is no part of the launch.
        let plain = described(dir.path(), "plain");
        assert_eq!(plain.icon, None);
        assert_eq!((mine.program, mine.args, mine.env), (plain.program, plain.args, plain.env));
    }

    #[test]
    fn an_icon_that_cannot_be_used_leaves_the_agent_listed_without_it() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str, bytes: &[u8]| {
            let path = dir.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into_owned()
        };
        let mut large = SVG.as_bytes().to_vec();
        large.resize(64 * 1024 + 1, b' ');
        std::fs::create_dir(dir.path().join("folder.svg")).unwrap();
        let cases = [
            ("missing", dir.path().join("gone.svg").to_string_lossy().into_owned()),
            ("folder", dir.path().join("folder.svg").to_string_lossy().into_owned()),
            ("oversized", write("large.svg", &large)),
            ("empty", write("empty.svg", b"")),
            ("not an svg", write("text.svg", b"plain text")),
            ("not a png", write("fake.png", SVG.as_bytes())),
            ("another type", write("logo.gif", b"GIF89a")),
            ("relative", "logo.svg".to_owned()),
            ("a web address", "https://example.com/logo.svg".to_owned()),
        ];
        for (case, icon) in cases {
            std::fs::write(dir.path().join("mine.toml"), format!("command = '/opt/mine'\nicon = '{icon}'\n")).unwrap();
            let mine = described(dir.path(), "mine");
            assert_eq!(mine.program, "/opt/mine", "{case}");
            let described = mine.icon.unwrap();
            assert_eq!((described.file, described.url), (Some(icon), None), "{case}");
        }
    }

    #[test]
    fn custom_agent_icons_are_set_and_cleared_without_touching_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let store = MemorySecrets::default();
        let s = Some(&store as &dyn EnvSecrets);
        let logo = dir.path().join("logo.svg");
        std::fs::write(&logo, SVG).unwrap();
        let logo = logo.to_str().unwrap();
        save_custom(dir.path(), s, &custom_input("mine")).unwrap();
        let file = dir.path().join("mine.toml");
        let before = std::fs::read_to_string(&file).unwrap();
        assert!(!before.contains("icon"), "{before}");

        let set = |id: &str, dark: bool, icon: Option<&str>| set_custom_icon(dir.path(), id, dark, icon);
        set("mine", false, Some(logo)).unwrap();
        set("mine", true, Some(logo)).unwrap();
        let saved = CustomAgent::read_with(&file, "mine", s).unwrap();
        assert_eq!((saved.icon.as_deref(), saved.icon_dark.as_deref()), (Some(logo), Some(logo)));
        assert_eq!((saved.command.as_str(), &saved.env["K"]), ("/opt/mine", &"v".to_owned()));

        // A file that cannot be used is refused, and the saved one stays.
        assert!(set("mine", false, Some("/gone.svg")).is_err());
        assert_eq!(CustomAgent::read(&file).unwrap().icon.as_deref(), Some(logo));
        // One that has gone since does not block clearing the other.
        std::fs::remove_file(logo).unwrap();
        set("mine", true, Some(" ")).unwrap();
        let saved = CustomAgent::read(&file).unwrap();
        assert_eq!((saved.icon.as_deref(), saved.icon_dark), (Some(logo), None));

        set("mine", false, None).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        for id in ["claude", "nobody", "../mine"] {
            assert!(set(id, false, None).is_err(), "{id}");
        }
    }

    #[test]
    fn a_copy_shows_the_icon_of_its_built_in_agent_until_it_has_its_own() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["base", "own"] {
            std::fs::write(dir.path().join(format!("{name}.svg")), SVG.replace("M2", &format!("M{}", name.len())))
                .unwrap();
        }
        let path = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        std::fs::write(
            dir.path().join("claude.toml"),
            format!("driver = 'claude'\ncommand = 'claude'\nicon = '{}'\n", path("base.svg")),
        )
        .unwrap();
        // Saving another setting of the built-in agent keeps the icon.
        set_builtin_env(dir.path(), None, "claude", BTreeMap::from([("A".into(), "b".into())])).unwrap();
        set_builtin_env(dir.path(), None, "claude", BTreeMap::new()).unwrap();
        let copy = |id: &str, icon: Option<String>| CustomAgentInput {
            base: Some("claude".into()),
            command: String::new(),
            args: vec![],
            icon,
            ..custom_input(id)
        };
        save_custom(dir.path(), None, &copy("inherits", None)).unwrap();
        save_custom(dir.path(), None, &copy("own", Some(path("own.svg")))).unwrap();
        assert!(save_custom(dir.path(), None, &copy("broken", Some(path("gone.svg")))).is_err());
        let base = described(dir.path(), "claude").icon.unwrap();
        let inherits = described(dir.path(), "inherits").icon.unwrap();
        assert!(base.url.is_some());
        assert_eq!((inherits.file, &inherits.url), (None, &base.url));
        let own = described(dir.path(), "own").icon.unwrap();
        assert_eq!(own.file, Some(path("own.svg")));
        assert_ne!(own.url, base.url);
    }

    #[test]
    fn custom_agents_save_list_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        save_custom(dir.path(), None, &custom_input("mine")).unwrap();
        let mine = load(Some(dir.path()), None).into_iter().find(|s| s.id == "mine").unwrap();
        assert_eq!((mine.name.as_str(), mine.command.as_str()), ("Mine", "/opt/mine"));
        assert_eq!(mine.env, vec![("K".to_owned(), "v".to_owned())]);
        assert_eq!(mine.source, AgentSource::Custom);
        remove_custom(dir.path(), None, "mine").unwrap();
        assert!(!load(Some(dir.path()), None).iter().any(|s| s.id == "mine"));
        remove_custom(dir.path(), None, "mine").unwrap_err();
    }

    #[test]
    fn custom_agents_refuse_builtin_registry_and_bad_ids() {
        let dir = tempfile::tempdir().unwrap();
        save_custom(dir.path(), None, &custom_input("claude")).unwrap_err();
        save_custom(dir.path(), None, &custom_input("../evil")).unwrap_err();
        save_custom(dir.path(), None, &custom_input("")).unwrap_err();
        let mut empty_command = custom_input("mine");
        empty_command.command = "  ".into();
        save_custom(dir.path(), None, &empty_command).unwrap_err();
        save_custom(dir.path(), None, &custom_input("mine")).unwrap();
        save_custom(dir.path(), None, &custom_input("mine")).unwrap_err();
        remove_custom(dir.path(), None, "claude").unwrap_err();
        // An id that isn't a plain file stem never reaches outside the agents directory.
        let outside = dir.path().join("outside.toml");
        std::fs::write(&outside, "command = \"/bin/sh\"\n").unwrap();
        let agents = dir.path().join("agents");
        std::fs::create_dir(&agents).unwrap();
        remove_custom(&agents, None, "../outside").unwrap_err();
        assert!(outside.exists());
        std::fs::write(
            dir.path().join("amp-acp.toml"),
            "command = \"/registry/amp\"\n[registry]\nid = \"amp-acp\"\nversion = \"1.0\"\n",
        )
        .unwrap();
        save_custom(dir.path(), None, &custom_input("amp-acp")).unwrap_err();
        remove_custom(dir.path(), None, "amp-acp").unwrap_err();
    }

    #[derive(Default)]
    struct MemorySecrets(parking_lot::Mutex<BTreeMap<String, String>>);

    impl EnvSecrets for MemorySecrets {
        fn get(&self, key: &str) -> Option<String> {
            self.0.lock().get(key).cloned()
        }
        fn set(&self, key: &str, value: &str) -> IdeResult<()> {
            self.0.lock().insert(key.to_owned(), value.to_owned());
            Ok(())
        }
        fn delete(&self, key: &str) {
            self.0.lock().remove(key);
        }
        fn keys(&self, prefix: &str) -> Vec<String> {
            self.0.lock().keys().filter(|k| k.starts_with(prefix)).cloned().collect()
        }
    }

    #[test]
    fn model_services_survive_reload_without_changing_legacy_launch_settings() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = MemorySecrets::default();
        let s = Some(&secrets as &dyn EnvSecrets);
        set_builtin_env(dir.path(), s, "claude", BTreeMap::from([("ANTHROPIC_MODEL".into(), "old".into())])).unwrap();
        let copy = CustomAgentInput {
            base: Some("claude".into()),
            command: String::new(),
            args: Vec::new(),
            ..custom_input("work")
        };
        save_custom(dir.path(), s, &copy).unwrap();
        let load_specs = || {
            let mut specs = load(Some(dir.path()), s);
            crate::model_services::attach(&secrets, &mut specs);
            specs
        };
        let original = load_specs();
        assert!(original.iter().all(|spec| spec.service.is_none()));
        secrets.set("model-services/v1", &serde_json::json!({
            "revision":"old","services":[{"id":"service","name":"My service","protocol":"anthropic",
            "baseUrl":"https://example.org","model":"new","agents":["claude","work"],"apiKey":"test-only","hasKey":true}]
        }).to_string()).unwrap();
        let specs = load_specs();
        for spec in specs.iter().filter(|spec| spec.base_id() == "claude") {
            assert_eq!(spec.env, original.iter().find(|other| other.id == spec.id).unwrap().env);
            let launch = spec.clone().with_model_service().unwrap();
            assert!(launch.env.contains(&("ANTHROPIC_MODEL".into(), "new".into())));
            assert!(launch.env.contains(&("ANTHROPIC_API_KEY".into(), "test-only".into())));
        }
        remove_custom(dir.path(), s, "work").unwrap();
        save_custom(dir.path(), s, &copy).unwrap();
        assert!(load_specs().iter().find(|spec| spec.id == "work").unwrap().service.is_none());
    }

    #[test]
    fn environment_values_go_to_the_secrets_and_the_files_keep_the_names() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = MemorySecrets::default();
        let s = Some(&secrets as &dyn EnvSecrets);
        let env = BTreeMap::from([("API_KEY".to_owned(), "v-91f".to_owned()), ("A/B".to_owned(), String::new())]);
        set_builtin_env(dir.path(), s, "claude", env.clone()).unwrap();
        save_custom(dir.path(), s, &CustomAgentInput { env: env.clone(), ..custom_input("mine") }).unwrap();
        for id in ["claude", "mine"] {
            let text = std::fs::read_to_string(dir.path().join(format!("{id}.toml"))).unwrap();
            assert!(text.contains("API_KEY") && !text.contains("v-91f"), "{text}");
            let spec = load(Some(dir.path()), s).into_iter().find(|p| p.id == id).unwrap();
            assert_eq!(describe(&spec).env, env);
        }
        assert_eq!(secrets.keys("agent/"), ["agent/claude/env/API_KEY", "agent/mine/env/API_KEY"]);

        set_builtin_command(dir.path(), s, "claude", Some("/opt/claude")).unwrap();
        assert_eq!(secrets.get("agent/claude/env/API_KEY").as_deref(), Some("v-91f"));
        set_builtin_env(dir.path(), s, "claude", BTreeMap::from([("OTHER".to_owned(), "x".to_owned())])).unwrap();
        assert_eq!(secrets.keys("agent/claude/"), ["agent/claude/env/OTHER"]);
        set_builtin_command(dir.path(), s, "claude", None).unwrap();
        set_builtin_env(dir.path(), s, "claude", BTreeMap::new()).unwrap();
        remove_custom(dir.path(), s, "mine").unwrap();
        assert_eq!(secrets.keys("agent/"), Vec::<String>::new());
    }

    #[test]
    fn values_written_in_agent_files_move_to_the_secrets_unless_installed_from_the_registry() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = MemorySecrets::default();
        let s = Some(&secrets as &dyn EnvSecrets);
        std::fs::write(dir.path().join("mine.toml"), "command = \"/opt/mine\"\n[env]\nK = \"v-91f\"\nS = \"\"\n")
            .unwrap();
        secrets.set("agent/mine/env/S", "saved").unwrap();
        let registry =
            "command = \"/registry/amp\"\n[env]\nR = \"1\"\n[registry]\nid = \"amp-acp\"\nversion = \"1.0\"\n";
        std::fs::write(dir.path().join("amp-acp.toml"), registry).unwrap();
        let specs = load(Some(dir.path()), s);
        assert_eq!(
            specs.iter().find(|p| p.id == "mine").unwrap().env,
            [("K".to_owned(), "v-91f".to_owned()), ("S".to_owned(), "saved".to_owned())]
        );
        assert!(!std::fs::read_to_string(dir.path().join("mine.toml")).unwrap().contains("v-91f"));
        assert_eq!(secrets.keys("agent/"), ["agent/mine/env/K", "agent/mine/env/S"]);
        assert_eq!(std::fs::read_to_string(dir.path().join("amp-acp.toml")).unwrap(), registry);
    }

    #[test]
    fn acp_json_imports_servers_and_skips_collisions() {
        let dir = tempfile::tempdir().unwrap();
        save_custom(dir.path(), None, &custom_input("taken")).unwrap();
        let outcomes = import_acp(
            dir.path(),
            None,
            r#"{"agent_servers": {
                "My Agent!": {"command": "/opt/agent", "args": ["--acp"], "env": {"K": "v"}},
                "taken": {"command": "/opt/taken"},
                "claude": {"command": "/opt/claude"},
                "!!!": {"command": "/opt/noname"},
                "silent": {"args": []}
            }}"#,
        )
        .unwrap();
        let saved: Vec<&str> = outcomes.iter().filter(|o| o.saved).map(|o| o.id.as_str()).collect();
        assert_eq!(saved, ["my-agent"]);
        assert!(outcomes.iter().filter(|o| !o.saved).all(|o| !o.reason.is_empty()));
        let mine = load(Some(dir.path()), None).into_iter().find(|s| s.id == "my-agent").unwrap();
        assert_eq!((mine.name.as_str(), mine.command.as_str()), ("My Agent!", "/opt/agent"));
        assert_eq!(mine.source, AgentSource::Custom);
        import_acp(dir.path(), None, "not json").unwrap_err();
        assert!(import_acp(dir.path(), None, "{}").unwrap().is_empty());
    }

    #[test]
    fn sanitizes_classic_pats_and_ambient_tokens_while_preserving_explicit_agent_env() {
        let lookup = |k: &str| match k {
            "GITHUB_TOKEN" => Some("ghp_classic_pat_123".into()),
            "GH_TOKEN" => Some("gho_oauth_token_456".into()),
            _ => None,
        };
        assert_eq!(sanitize_copilot_env_with(&[], false, lookup), vec![("GITHUB_TOKEN".into(), String::new())]);
        assert_eq!(
            sanitize_copilot_env_with(&[], true, lookup),
            vec![("GH_TOKEN".into(), String::new()), ("GITHUB_TOKEN".into(), String::new())]
        );
        let explicit = vec![("GH_TOKEN".into(), "github_pat_custom".into())];
        assert_eq!(
            sanitize_copilot_env_with(&explicit, true, lookup),
            vec![("GITHUB_TOKEN".into(), String::new()), ("GH_TOKEN".into(), "github_pat_custom".into())]
        );
    }

    #[test]
    fn parses_gh_auth_status_json_and_text_without_ambient_token_entries() {
        let raw = r#"{
            "hosts": {
                "github.com": [
                    {"state": "failed", "active": true, "login": "bad", "tokenSource": "GITHUB_TOKEN"},
                    {"state": "success", "active": true, "login": "alice", "tokenSource": "keyring"},
                    {"state": "success", "active": false, "login": "alice-work", "tokenSource": "keyring"},
                    {"state": "success", "active": false, "login": "env_user", "tokenSource": "GH_TOKEN"}
                ],
                "ghe.example.com": [
                    {"state": "success", "active": true, "login": "corp", "tokenSource": "keyring"}
                ]
            }
        }"#;
        assert_eq!(
            parse_gh_auth_status_json(raw),
            Some(vec![
                GhAuthAccount { login: "alice".into(), active: true },
                GhAuthAccount { login: "alice-work".into(), active: false },
            ])
        );

        let text = "\
github.com
  ✓ Logged in to github.com account env_user (GH_TOKEN)
  - Active account: true
  ✓ Logged in to github.com account alice (keyring)
  - Active account: false
  ✓ Logged in to github.com account alice-work (keyring)
  - Active account: true
";
        assert_eq!(
            parse_gh_auth_status_text(text),
            vec![
                GhAuthAccount { login: "alice".into(), active: false },
                GhAuthAccount { login: "alice-work".into(), active: true },
            ]
        );
    }

    #[test]
    fn login_launch_resolves_paths_with_spaces_and_clears_ambient_copilot_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let app_support = dir.path().join("Application Support/copilot");
        std::fs::create_dir_all(&app_support).unwrap();
        let bin = app_support.join(if cfg!(windows) { "copilot.cmd" } else { "copilot" });
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut spec = builtin_spec("copilot").unwrap();
        spec.command = bin.to_string_lossy().into_owned();
        spec.source = AgentSource::Registry { version: "1.0.115".into(), update: None };
        let launch = spec.login_launch(dir.path(), None).unwrap();
        assert_eq!(launch.program, bin);
        assert_eq!(launch.args, ["login"]);
        assert_eq!(launch.env.get("GITHUB_TOKEN").map(String::as_str), Some(""));
        assert_eq!(launch.env.get("GH_TOKEN").map(String::as_str), Some(""));
        assert_eq!(launch.env.get("COPILOT_GITHUB_TOKEN").map(String::as_str), Some(""));

        let enterprise = spec.login_launch_with_host(dir.path(), None, Some(" Example.GHE.COM/ ")).unwrap();
        assert_eq!(enterprise.args, ["login", "--host", "https://example.ghe.com"]);
        assert_eq!(enterprise.env.get("GITHUB_TOKEN").map(String::as_str), Some(""));
        assert!(spec.login_launch_with_host(dir.path(), None, Some("https://github.com")).is_err());
        assert!(spec.login_launch_with_host(dir.path(), None, Some("http://example.ghe.com")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn executables_offer_the_managed_install_and_each_one_on_path() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let write = |path: &Path, version: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, format!("#!/bin/sh\necho {version}\n")).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let managed = dir.path().join("managed/bin/claude");
        let (old, new) = (dir.path().join("old/claude"), dir.path().join("new/claude"));
        write(&managed, "3.0.1");
        write(&old, "1.0.0");
        write(&new, "2.0.0");
        let path = std::env::join_paths([old.parent().unwrap(), new.parent().unwrap()]).unwrap();
        let mut spec = builtin_spec("claude").unwrap();
        spec.managed_cli = Some(managed.to_string_lossy().into_owned());
        spec.env = vec![
            ("PATH".into(), path.to_string_lossy().into_owned()),
            ("CLAUDE_CONFIG_DIR".into(), "/home/me/.claude 4".into()),
        ];
        let found = spec.executables(Some(managed.clone()), dir.path(), None);
        let ours: Vec<_> = found
            .installs
            .iter()
            .filter(|i| i.path.starts_with(&*dir.path().to_string_lossy()))
            .map(|i| (i.path.as_str(), i.version.as_deref(), i.managed, i.auto))
            .collect();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let (managed_s, old_s, new_s) = (s(&managed), s(&old), s(&new));
        assert_eq!(
            ours,
            [
                (managed_s.as_str(), Some("3.0.1"), true, true),
                (old_s.as_str(), Some("1.0.0"), false, false),
                (new_s.as_str(), Some("2.0.0"), false, false),
            ]
        );
        assert_eq!(found.login_program.as_deref(), Some(managed_s.as_str()));
        let serialized = serde_json::to_string(&found).unwrap();
        assert!(!serialized.contains("CLAUDE_CONFIG_DIR"));
        assert!(!serialized.contains("/home/me/.claude 4"));
    }

    fn write_agent(dir: &Path, id: &str, text: &str) {
        std::fs::write(dir.join(format!("{id}.toml")), text).unwrap();
    }

    fn spec_of(dir: &Path, id: &str) -> Option<ProviderSpec> {
        load(Some(dir), None).into_iter().find(|s| s.id == id)
    }

    #[test]
    fn instances_inherit_the_base_launch_whatever_the_file_order() {
        let dir = tempfile::tempdir().unwrap();
        let instance =
            "base = \"claude\"\nname = \"Claude Work\"\n[env]\nCLAUDE_CONFIG_DIR = \"/home/me/.claude-work\"\n";
        // `a-claude` sorts before the base's own file, `z-claude` after it.
        write_agent(dir.path(), "a-claude", instance);
        write_agent(dir.path(), "z-claude", instance);
        write_agent(
            dir.path(),
            "claude",
            "name = \"Claude Code\"\ndriver = \"claude\"\ncommand = \"/opt/claude\"\n[env]\nB = \"1\"\n",
        );
        let builtin = builtin_spec("claude").unwrap();
        for id in ["a-claude", "z-claude"] {
            let spec = spec_of(dir.path(), id).unwrap();
            assert_eq!((spec.driver, spec.command.as_str()), (Driver::Claude, "/opt/claude"), "{id}");
            assert_eq!(spec.args, builtin.args);
            assert_eq!(spec.env, [("CLAUDE_CONFIG_DIR".to_owned(), "/home/me/.claude-work".to_owned())]);
            assert_eq!(spec.login_hint, builtin.login_hint);
            assert_eq!(
                (&spec.source, spec.base.as_deref(), spec.base_id()),
                (&AgentSource::Custom, Some("claude"), "claude")
            );
            assert_eq!(spec.name, "Claude Work");
        }
        std::fs::remove_file(dir.path().join("claude.toml")).unwrap();
        assert_eq!(spec_of(dir.path(), "a-claude").unwrap().command, "claude");
    }

    #[test]
    fn instances_follow_their_base_in_the_list() {
        let dir = tempfile::tempdir().unwrap();
        write_agent(dir.path(), "z-claude", "base = \"claude\"\n");
        write_agent(dir.path(), "a-claude", "base = \"claude\"\n");
        write_agent(dir.path(), "codex-2", "base = \"codex\"\n");
        write_agent(dir.path(), "mine", "command = \"/opt/mine\"\n");
        let ids: Vec<String> = load(Some(dir.path()), None).into_iter().map(|s| s.id).collect();
        let at = |id: &str| ids.iter().position(|i| i == id).unwrap();
        assert_eq!((at("a-claude"), at("z-claude")), (at("claude") + 1, at("claude") + 2));
        assert_eq!(at("codex-2"), at("codex") + 1);
        assert_eq!(at("mine"), ids.len() - 1);
    }

    #[test]
    fn an_instance_with_its_own_command_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        write_agent(
            dir.path(),
            "codex-2",
            "base = \"codex\"\ndriver = \"codex\"\ncommand = \"/opt/codex2\"\nargs = [\"app-server\", \"-v\"]\n",
        );
        write_agent(dir.path(), "codex", "driver = \"codex\"\ncommand = \"/opt/codex\"\nargs = [\"app-server\"]\n");
        let spec = spec_of(dir.path(), "codex-2").unwrap();
        assert_eq!((spec.driver, spec.command.as_str()), (Driver::Codex, "/opt/codex2"));
        assert_eq!(spec.args, ["app-server", "-v"]);
        assert_eq!(spec.base.as_deref(), Some("codex"));
        assert_eq!(spec.login_hint, builtin_spec("codex").unwrap().login_hint);
    }

    #[test]
    fn invalid_instances_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        write_agent(dir.path(), "unknown-base", "base = \"nope\"\n");
        write_agent(dir.path(), "first", "base = \"claude\"\n");
        write_agent(dir.path(), "chained", "base = \"first\"\n");
        write_agent(dir.path(), "codex", "base = \"claude\"\n");
        write_agent(dir.path(), "no-command", "name = \"Nothing\"\n");
        let specs = load(Some(dir.path()), None);
        let ids: Vec<&str> = specs.iter().filter(|s| s.source != AgentSource::Builtin).map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["first"]);
        assert_eq!(specs.iter().find(|s| s.id == "codex").unwrap(), &builtin_spec("codex").unwrap());
    }

    #[test]
    fn save_custom_writes_instances() {
        let dir = tempfile::tempdir().unwrap();
        let instance = |id: &str, base: &str| CustomAgentInput {
            base: Some(base.into()),
            command: String::new(),
            args: Vec::new(),
            ..custom_input(id)
        };
        save_custom(dir.path(), None, &instance("work", "claude")).unwrap();
        let text = std::fs::read_to_string(dir.path().join("work.toml")).unwrap();
        assert!(text.contains("base = \"claude\"") && !text.contains("command") && !text.contains("driver"), "{text}");
        let spec = spec_of(dir.path(), "work").unwrap();
        assert_eq!(
            (spec.driver, spec.command.as_str(), spec.base.as_deref()),
            (Driver::Claude, "claude", Some("claude"))
        );

        save_custom(dir.path(), None, &CustomAgentInput { command: "/opt/codex".into(), ..instance("own", "codex") })
            .unwrap();
        let own = spec_of(dir.path(), "own").unwrap();
        assert_eq!((own.driver, own.command.as_str()), (Driver::Codex, "/opt/codex"));

        save_custom(dir.path(), None, &instance("work", "claude")).unwrap_err();
        save_custom(dir.path(), None, &instance("other", "nope")).unwrap_err();
        save_custom(dir.path(), None, &instance("other", "work")).unwrap_err();
        save_custom(dir.path(), None, &instance("codex", "claude")).unwrap_err();
        save_custom(dir.path(), None, &CustomAgentInput { args: vec!["x".into()], ..instance("other", "claude") })
            .unwrap_err();
        assert!(!dir.path().join("other.toml").exists());
    }

    #[test]
    fn instances_describe_their_base() {
        let dir = tempfile::tempdir().unwrap();
        write_agent(dir.path(), "work", "base = \"claude\"\n");
        save_custom(dir.path(), None, &custom_input("mine")).unwrap();
        let info = |id: &str| describe(&spec_of(dir.path(), id).unwrap());
        let work = info("work");
        assert_eq!(work.base.as_deref(), Some("claude"));
        assert!(!work.can_duplicate && !work.can_check_cli_update && !work.command_editable);
        assert_eq!(work.command_read_only_reason, Some(AgentCommandReadOnlyReason::CustomAgent));
        assert_eq!(work.login_hint.as_deref(), Some("Run `claude auth login` in a terminal."));
        let claude = info("claude");
        assert!(claude.can_duplicate && claude.base.is_none());
        let mine = info("mine");
        assert!(!mine.can_duplicate && mine.base.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn instances_sign_in_with_their_own_environment() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("claude");
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_agent(dir.path(), "claude", &format!("driver = \"claude\"\ncommand = {:?}\n", bin.to_string_lossy()));
        write_agent(dir.path(), "work", "base = \"claude\"\n[env]\nCLAUDE_CONFIG_DIR = \"/home/me/.claude-work\"\n");
        let spec = spec_of(dir.path(), "work").unwrap();
        assert!(spec.can_sign_in(dir.path(), None));
        let launch = spec.login_launch(dir.path(), None).unwrap();
        assert_eq!(launch.program, bin);
        assert_eq!(launch.args, ["auth", "login"]);
        assert_eq!(launch.env.get("CLAUDE_CONFIG_DIR").map(String::as_str), Some("/home/me/.claude-work"));
    }

    #[test]
    fn qoder_status_requires_an_explicit_sign_in_flag() {
        assert_eq!(parse_qoder_signed_in(br#"{"logged_in":true,"username":"example"}"#), Some(true));
        assert_eq!(parse_qoder_signed_in(br#"{"logged_in":false}"#), Some(false));
        for unknown in ["", "not logged in", "{}", r#"{"logged_in":"false"}"#] {
            assert_eq!(parse_qoder_signed_in(unknown.as_bytes()), None);
        }
    }

    #[test]
    fn qoder_status_uses_the_configured_sign_in_program_and_environment() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join(if cfg!(windows) { "local cli.cmd" } else { "local cli" });
        #[cfg(windows)]
        std::fs::write(
            &bin,
            "@echo off\r\nif not \"%~1 %~2 %~3\"==\"status -o json\" exit /b 2\r\necho {\"logged_in\":%TEST_SIGNED_IN%}\r\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(
                &bin,
                "#!/bin/sh\n[ \"$*\" = 'status -o json' ] || exit 2\nprintf '{\"logged_in\":%s}' \"$TEST_SIGNED_IN\"\n",
            )
            .unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut spec = builtin_spec("qodercn").unwrap();
        spec.command = bin.to_string_lossy().into_owned();
        spec.env = vec![("TEST_SIGNED_IN".into(), "true".into()), ("PATH".into(), dir.path().display().to_string())];
        let found = spec.executables(None, dir.path(), None);
        assert_eq!(found.login_program.as_deref(), bin.to_str());
        assert_eq!(found.signed_in, Some(true));
    }

    #[test]
    fn claude_auth_status_needs_only_the_signed_in_flag() {
        let parse =
            |text: &str| parse_claude_auth_status(text.as_bytes()).map(|s| (s.signed_in, s.email, s.organization));
        assert_eq!(
            parse(r#"{"loggedIn": true, "email": "alice@example.com", "orgName": "Example"}"#),
            Some((true, Some("alice@example.com".into()), Some("Example".into())))
        );
        assert_eq!(parse(r#"{"loggedIn": true, "authMethod": "api_key", "email": null}"#), Some((true, None, None)));
        assert_eq!(parse(r#"{"loggedIn": true, "email": " ", "orgName": 1}"#), Some((true, None, None)));
        assert_eq!(parse(r#"{"loggedIn": false}"#), Some((false, None, None)));
        for unknown in ["", "Not logged in", "[]", r#"{"email": "alice@example.com"}"#, r#"{"loggedIn": "yes"}"#] {
            assert!(parse(unknown).is_none(), "{unknown}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn claude_auth_status_asks_the_agents_own_executable_and_environment() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("claude");
        std::fs::write(
            &bin,
            "#!/bin/sh\n[ \"$*\" = \"auth status\" ] || exit 2\n\
             printf '{\"loggedIn\": true, \"email\": \"%s\"}' \"$CLAUDE_CONFIG_DIR\"\nexit \"${STATUS_EXIT:-0}\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let command = format!("command = {:?}\n", bin.to_string_lossy());
        write_agent(dir.path(), "claude", &format!("driver = \"claude\"\n{command}"));
        write_agent(dir.path(), "work", "base = \"claude\"\n[env]\nCLAUDE_CONFIG_DIR = \"/work\"\n");
        write_agent(
            dir.path(),
            "failing",
            "base = \"claude\"\n[env]\nCLAUDE_CONFIG_DIR = \"/work\"\nSTATUS_EXIT = \"1\"\n",
        );
        write_agent(dir.path(), "qwen", &format!("driver = \"acp\"\n{command}"));
        let status = |id: &str| spec_of(dir.path(), id).unwrap().claude_auth_status(dir.path());
        let work = status("work").expect("status");
        assert!(work.signed_in);
        assert_eq!(work.email.as_deref(), Some("/work"));
        assert!(status("failing").is_none(), "a non-zero exit is unknown");
        assert!(status("qwen").is_none(), "only Claude Code is asked");

        let mut with_service = spec_of(dir.path(), "work").unwrap();
        with_service.service = Some(ide_ai::ResolvedModel {
            protocol: ide_ai::AiProtocol::Anthropic,
            base_url: "https://example.org".into(),
            api_key: Some("test-key".into()),
            model: "custom/model".into(),
            overrides: Default::default(),
            siblings: Vec::new(),
        });
        assert!(with_service.claude_auth_status(dir.path()).is_none(), "sessions use the service's key");
    }

    #[cfg(unix)]
    #[test]
    fn describe_with_login_uses_terminal_auth_arguments() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("mine");
        std::fs::write(&bin, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut input = custom_input("mine");
        input.command = bin.to_string_lossy().into_owned();
        input.args = Vec::new();
        save_custom(dir.path(), None, &input).unwrap();
        let spec = spec_of(dir.path(), "mine").unwrap();
        assert!(!describe(&spec).can_sign_in);
        assert!(describe_with_login(&spec, dir.path(), Some(&["login".to_owned()])).can_sign_in);
    }

    #[test]
    fn instance_environment_is_set_and_forgotten_through_the_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = MemorySecrets::default();
        let s = Some(&secrets as &dyn EnvSecrets);
        let instance = CustomAgentInput {
            base: Some("copilot".into()),
            command: String::new(),
            args: Vec::new(),
            env: BTreeMap::new(),
            ..custom_input("copilot-work")
        };
        save_custom(dir.path(), s, &instance).unwrap();
        let env = BTreeMap::from([
            (COPILOT_GITHUB_ACCOUNT_ENV.to_owned(), "octo-work".to_owned()),
            ("COPILOT_HOME".to_owned(), "/home/me/.copilot-work".to_owned()),
        ]);
        set_builtin_env(dir.path(), s, "copilot-work", env.clone()).unwrap();
        let text = std::fs::read_to_string(dir.path().join("copilot-work.toml")).unwrap();
        assert!(text.contains("base = \"copilot\"") && !text.contains("octo-work"), "{text}");
        let spec = load(Some(dir.path()), s).into_iter().find(|p| p.id == "copilot-work").unwrap();
        assert_eq!(describe(&spec).env, env);
        assert_eq!(copilot_github_account(&spec.env).as_deref(), Some("octo-work"));
        assert!(load(Some(dir.path()), s).iter().find(|p| p.id == "copilot").unwrap().env.is_empty());

        save_custom(dir.path(), s, &custom_input("mine")).unwrap();
        set_builtin_env(dir.path(), s, "mine", env.clone()).unwrap_err();
        write_agent(dir.path(), "bad-base", "base = \"nope\"\n");
        set_builtin_env(dir.path(), s, "bad-base", env).unwrap_err();
        assert!(secrets.keys("agent/bad-base/").is_empty());
        remove_custom(dir.path(), s, "copilot-work").unwrap();
        assert!(!dir.path().join("copilot-work.toml").exists());
        assert!(secrets.keys("agent/copilot-work/").is_empty());
    }
}
