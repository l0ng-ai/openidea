//! gopls on a checkout of Go's own source tree (`golang/go`).
//!
//! The tree holds the modules `std` and `cmd`, and so does the selected SDK: with `GOROOT`
//! pointing at the SDK, `go list` reports every package of the tree as an ambiguous import.
//! gopls therefore gets the tree as its `GOROOT`. The tree is usually not built, so the
//! build tools come from the SDK through `-toolexec`, with this executable as the wrapper.

use crate::apply::merge;
use ide_core::settings::Settings;
use ide_language::LanguageServerConfig;
use serde_json::{Map, Value, json};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// First argument of the `-toolexec` wrapper mode: internal to IDE and `go`.
pub const TOOLEXEC_FLAG: &str = "--openidea-go-toolexec";

/// Marks a configuration with the substitution. A user can set the very `GOROOT` and
/// `GOTOOLCHAIN` it sets, and gopls keeps the `buildFlags` it was last given: without a
/// difference in the process environment it wouldn't restart and drop `-toolexec`.
const MARKER_VAR: &str = "OPENIDEA_GO_SOURCE_TREE";

const BUILD_TOOLS: [&str; 4] = ["compile", "asm", "cgo", "link"];

static HELPER: OnceLock<PathBuf> = OnceLock::new();

/// Names the executable `go` runs as the wrapper. Each entry point that handles
/// [`run_toolexec_helper`] calls it once; without it nothing is substituted.
pub fn set_toolexec_helper(path: PathBuf) {
    let _ = HELPER.set(path);
}

pub fn toolexec_helper() -> Option<&'static Path> {
    HELPER.get().map(PathBuf::as_path)
}

/// The source tree holding `server_root`, looking no higher than `root`.
pub fn find(root: &Path, server_root: &Path) -> Option<PathBuf> {
    server_root
        .ancestors()
        .take_while(|dir| dir.starts_with(root))
        .find(|dir| is_source_tree(dir))
        .map(Path::to_path_buf)
}

fn is_source_tree(dir: &Path) -> bool {
    let declares = |go_mod: &str, module: &str| {
        std::fs::read_to_string(dir.join(go_mod)).is_ok_and(|text| directive(&text, "module") == Some(module))
    };
    declares("src/go.mod", "std")
        && declares("src/cmd/go.mod", "cmd")
        && dir.join("src/internal/goversion/goversion.go").is_file()
}

/// The value of the first `name value` line of a `go.mod`.
fn directive<'a>(go_mod: &'a str, name: &str) -> Option<&'a str> {
    go_mod.lines().find_map(|line| {
        let mut words = line.split("//").next()?.split_whitespace();
        (words.next() == Some(name)).then(|| words.next()).flatten().map(|v| v.trim_matches(['"', '`']))
    })
}

/// A Go version ordered as `go` orders it: `1.27` (the language) < `1.27rc1` < `1.27.0`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Version {
    major: u64,
    minor: u64,
    kind: u8,
    number: u64,
}

impl Version {
    const LANGUAGE: u8 = 0;
    const BETA: u8 = 1;
    const RC: u8 = 2;
    const RELEASE: u8 = 3;

    /// `1.26`, `1.26.8`, `go1.27rc1`; `None` for anything else (`devel …`).
    fn parse(text: &str) -> Option<Self> {
        let text = text.strip_prefix("go").unwrap_or(text);
        // Distribution builds append a suffix: `go1.22.2-X:nocoverageredesign`.
        let text = text.split('-').next()?;
        let (major, rest) = text.split_once('.')?;
        let digits = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        let (minor, rest) = rest.split_at(digits);
        let (major, minor) = (major.parse().ok()?, minor.parse().ok()?);
        let (kind, number) = if rest.is_empty() {
            // Before Go 1.21 `1.20` named the release 1.20.0.
            (if (major, minor) < (1, 21) { Self::RELEASE } else { Self::LANGUAGE }, 0)
        } else if let Some(patch) = rest.strip_prefix('.') {
            (Self::RELEASE, patch.parse().ok()?)
        } else if let Some(beta) = rest.strip_prefix("beta") {
            (Self::BETA, beta.parse().ok()?)
        } else {
            (Self::RC, rest.strip_prefix("rc")?.parse().ok()?)
        };
        Some(Self { major, minor, kind, number })
    }
}

/// The newest `go` line of the tree's two modules, as written. A module without a readable
/// one doesn't count: `go` checks the version itself and says what is wrong.
fn required_version(tree: &Path) -> Option<(Version, String)> {
    ["src/go.mod", "src/cmd/go.mod"]
        .iter()
        .filter_map(|go_mod| {
            let text = std::fs::read_to_string(tree.join(go_mod)).ok()?;
            let line = directive(&text, "go")?;
            Some((Version::parse(line)?, line.to_owned()))
        })
        .max_by_key(|(version, _)| *version)
}

/// The first line of `<SDK>/VERSION`, without the `go` prefix.
fn sdk_version(sdk: &Path) -> Option<String> {
    let text = std::fs::read_to_string(sdk.join("VERSION")).ok()?;
    let version = text.lines().next()?.trim();
    Some(version.strip_prefix("go").unwrap_or(version).to_owned())
}

/// Whether one `pkg/tool/<os>_<arch>` of the installation has all the tools a load needs.
/// Which one `go` will ask for isn't known without running it.
fn has_build_tools(install: &Path) -> bool {
    std::fs::read_dir(install.join("pkg/tool")).is_ok_and(|dirs| {
        dirs.flatten().any(|dir| BUILD_TOOLS.iter().all(|tool| dir.path().join(crate::exe(tool)).is_file()))
    })
}

/// Why the tree can't be analysed with the `go` gopls would run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Problem {
    NoGo,
    /// A `go` outside an installation: a version manager's shim or a wrapper script.
    Shim {
        go: PathBuf,
    },
    OldSdk {
        sdk: PathBuf,
        version: String,
        required: String,
    },
    IncompleteSdk {
        sdk: PathBuf,
    },
    /// The tree's own `go` comes first and its build is partial.
    IncompleteTree,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Applied {
    pub go: PathBuf,
    /// The SDK's version; `None` for the tree's own `go`.
    pub version: Option<String>,
    /// The SDK's `pkg/tool` and the wrapper; `None` for the tree's own `go`.
    pub toolexec: Option<(PathBuf, PathBuf)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Status {
    Applied(Applied),
    /// Left alone for this reason: the user's own settings, or a path `go` can't be given.
    Skipped(&'static str),
    /// `path_from_server_settings`: the `PATH` that was searched is the one of
    /// Settings › Language Servers, so choosing another SDK wouldn't change anything.
    Unavailable {
        problem: Problem,
        path_from_server_settings: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub tree: PathBuf,
    pub status: Status,
}

/// Points an already configured gopls at the source tree it serves. Runs after Settings ›
/// Language Servers have been applied, so it sees what gopls will get. `None`: not a source
/// tree (or no wrapper), `cfg` untouched. Reads files only: the hook calling it also runs
/// once per file of Inspect Code's scope.
pub fn configure_gopls(
    cfg: &mut LanguageServerConfig,
    root: &Path,
    server_root: &Path,
    settings: &Settings,
    helper: Option<&Path>,
) -> Option<Outcome> {
    let helper = helper?;
    let tree = find(root, server_root)?;
    let status = apply(cfg, &tree, server_root, settings, helper);
    Some(Outcome { tree, status })
}

fn apply(
    cfg: &mut LanguageServerConfig,
    tree: &Path,
    server_root: &Path,
    settings: &Settings,
    helper: &Path,
) -> Status {
    let effective = match Effective::of(cfg) {
        Ok(effective) => effective,
        Err(reason) => return Status::Skipped(reason),
    };
    let server = settings.language_servers.get(&cfg.name);
    if let Some(reason) = user_override(cfg, server_root, settings, &effective) {
        return Status::Skipped(reason);
    }
    let path_from_server_settings = server.is_some_and(|ls| ls.env.keys().any(|k| is_var(k, "PATH")));
    let unavailable = |problem| Status::Unavailable { problem, path_from_server_settings };

    let search = env_value(&cfg.env, "PATH")
        .map(OsString::from)
        .unwrap_or_else(|| ide_core::tool_path::search_path_in(server_root));
    let Some(go) = ide_core::tool_path::find_command("go", &search, server_root) else {
        return unavailable(Problem::NoGo);
    };
    let real = dunce::canonicalize(&go).unwrap_or_else(|_| go.clone());
    let install = real
        .parent()
        .filter(|bin| real.file_name().is_some_and(|n| n == crate::exe("go").as_str()) && bin.ends_with("bin"))
        .and_then(Path::parent);
    let real_tree = dunce::canonicalize(tree).unwrap_or_else(|_| tree.to_path_buf());
    let applied = if install == Some(real_tree.as_path()) {
        if !has_build_tools(tree) {
            return unavailable(Problem::IncompleteTree);
        }
        Applied { go: real.clone(), version: None, toolexec: None }
    } else {
        // Shims aren't followed: asking one for its GOROOT means running it.
        let Some(sdk) = install.filter(|dir| dir.join("VERSION").is_file()) else {
            return unavailable(Problem::Shim { go });
        };
        let version = sdk_version(sdk);
        if let Some(found) = version.as_deref().and_then(Version::parse)
            && let Some((required, line)) = required_version(tree)
            && found < required
        {
            let problem =
                Problem::OldSdk { sdk: sdk.to_path_buf(), version: version.unwrap_or_default(), required: line };
            return unavailable(problem);
        }
        if !has_build_tools(sdk) {
            return unavailable(Problem::IncompleteSdk { sdk: sdk.to_path_buf() });
        }
        let tools = sdk.join("pkg").join("tool");
        let Some(flag) = toolexec_flag(helper, &tree.join("pkg").join("tool"), &tools) else {
            return Status::Skipped("a path with both kinds of quotes can't be passed to -toolexec");
        };
        add_build_flag(cfg, &effective, flag);
        Applied { go: real.clone(), version, toolexec: Some((tools, helper.to_path_buf())) }
    };
    let tree = tree.to_string_lossy().into_owned();
    cfg.env.insert("GOROOT".into(), tree.clone());
    cfg.env.insert("GOTOOLCHAIN".into(), "local".into());
    cfg.env.insert(MARKER_VAR.into(), tree);
    Status::Applied(applied)
}

fn is_var(key: &str, name: &str) -> bool {
    if cfg!(windows) { key.eq_ignore_ascii_case(name) } else { key == name }
}

fn env_value<'a>(env: impl IntoIterator<Item = (&'a String, &'a String)>, name: &str) -> Option<&'a str> {
    env.into_iter().find(|(k, _)| is_var(k, name)).map(|(_, v)| v.as_str())
}

/// What gopls ends up with from `initializationOptions` and the block of settings it is
/// answered with on `workspace/configuration`.
struct Effective {
    /// Where that block is in the merged settings (mirrors `ide-lsp`'s `configuration`).
    block: &'static [&'static str],
    /// The name the block writes `buildFlags` under.
    flags_key: String,
    flags: Vec<Value>,
    env: Map<String, Value>,
}

impl Effective {
    fn of(cfg: &LanguageServerConfig) -> Result<Self, &'static str> {
        let init =
            cfg.initialization_options.as_ref().and_then(|v| serde_json::to_value(v).ok()).unwrap_or(Value::Null);
        let mut all = init.clone();
        if let Some(settings) = &cfg.settings {
            merge(&mut all, settings.clone());
        }
        let block: &[&str] = if all.pointer("/settings/gopls").is_some() {
            &["settings", "gopls"]
        } else if all.get("gopls").is_some() {
            &["gopls"]
        } else {
            &[]
        };
        let values = block.iter().try_fold(&all, |v, key| v.get(key)).and_then(Value::as_object);
        let Some(values) = values else { return Err("the gopls settings are not an object") };
        let init = init.as_object();
        let init_flags = init.map(|o| dotted(o, "buildFlags")).transpose()?.flatten();
        let init_env = init.map(|o| dotted(o, "env")).transpose()?.flatten();
        let block_flags = dotted(values, "buildFlags")?;
        let block_env = dotted(values, "env")?;
        let flags = match block_flags.or(init_flags) {
            Some((_, value)) => value.as_array().cloned().ok_or("buildFlags is not a list")?,
            None => Vec::new(),
        };
        let mut env = init_env.and_then(|(_, v)| v.as_object()).cloned().unwrap_or_default();
        if let Some(over) = block_env.and_then(|(_, v)| v.as_object()) {
            env.extend(over.clone());
        }
        let flags_key = block_flags.map_or("buildFlags", |(key, _)| key).to_owned();
        Ok(Self { block, flags_key, flags, env })
    }
}

/// gopls reads a setting by the part of its name after the last dot (`build.env` is `env`),
/// and which of two such keys wins is undefined.
fn dotted<'a>(object: &'a Map<String, Value>, name: &str) -> Result<Option<(&'a str, &'a Value)>, &'static str> {
    let mut found = object.iter().filter(|(key, _)| key.rsplit('.').next() == Some(name));
    let first = found.next();
    if found.next().is_some() {
        return Err("the gopls settings have the same option under two names");
    }
    Ok(first.map(|(k, v)| (k.as_str(), v)))
}

/// `-toolexec`, `--toolexec=…`.
fn is_toolexec(flag: &str) -> bool {
    flag.starts_with('-') && flag.trim_start_matches('-').split('=').next() == Some("toolexec")
}

fn goflags_have_toolexec(flags: &str) -> bool {
    flags.split_whitespace().any(|word| is_toolexec(word.trim_start_matches(['\'', '"'])))
}

/// The substitution rests on `GOROOT`, `GOTOOLCHAIN=local` and `-toolexec`; a user who set
/// one of them gets the settings exactly as written.
fn user_override(
    cfg: &LanguageServerConfig,
    server_root: &Path,
    settings: &Settings,
    effective: &Effective,
) -> Option<&'static str> {
    let server = settings.language_servers.get(&cfg.name).map(|ls| &ls.env);
    // Checked directly: a nested `{"gopls": …}` block hides the flat `env` they are put in.
    let modules = &settings.languages.go.modules.env;
    let gopls = |name: &str| effective.env.iter().find(|(k, _)| is_var(k, name)).and_then(|(_, v)| v.as_str());
    let user_values = |name: &str| {
        [server.and_then(|env| env_value(env, name)), env_value(modules, name), gopls(name)].into_iter().flatten()
    };
    if user_values("GOROOT").next().is_some() {
        return Some("GOROOT is set by hand");
    }
    if user_values("GOTOOLCHAIN").any(|v| v != "local") {
        return Some("GOTOOLCHAIN is set by hand");
    }
    let in_flags = effective.flags.iter().filter_map(Value::as_str).any(is_toolexec);
    let goflags = gopls("GOFLAGS").or_else(|| env_value(&cfg.env, "GOFLAGS")).map(str::to_owned).or_else(|| {
        ide_core::process::host_var_os_in(server_root, "GOFLAGS").map(|v| v.to_string_lossy().into_owned())
    });
    if in_flags
        || goflags.as_deref().is_some_and(goflags_have_toolexec)
        || env_value(modules, "GOFLAGS").is_some_and(goflags_have_toolexec)
    {
        return Some("-toolexec is set by hand");
    }
    None
}

/// Writes the effective `buildFlags` and `flag` into the block gopls is answered with.
fn add_build_flag(cfg: &mut LanguageServerConfig, effective: &Effective, flag: String) {
    let mut flags = effective.flags.clone();
    flags.push(json!(flag));
    let mut layer = json!({ effective.flags_key.as_str(): flags });
    for key in effective.block.iter().rev() {
        layer = json!({ *key: layer });
    }
    let mut settings = cfg.settings.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
    merge(&mut settings, layer);
    cfg.settings = Some(settings);
}

/// `go` splits the value on spaces, honouring either kind of quotes and no escapes.
fn quote(path: &Path) -> Option<String> {
    let path = path.to_string_lossy();
    let mark = ['\'', '"'].into_iter().find(|mark| !path.contains(*mark))?;
    Some(format!("{mark}{path}{mark}"))
}

fn toolexec_flag(helper: &Path, tree_tools: &Path, sdk_tools: &Path) -> Option<String> {
    Some(format!("-toolexec={} {TOOLEXEC_FLAG} {} {}", quote(helper)?, quote(tree_tools)?, quote(sdk_tools)?))
}

/// The SDK's copy of `tool` when it is one of the tree's `pkg/tool/<os>_<arch>/`; `None`
/// for anything else (`clang` under cgo).
fn sdk_tool(tool: &str, tree_tools: &str, sdk_tools: &Path, windows: bool) -> Option<PathBuf> {
    let parts = |path: &'_ str| -> Vec<String> {
        path.split(|c| c == '/' || (windows && c == '\\'))
            .filter(|p| !p.is_empty())
            .map(|p| if windows { p.to_lowercase() } else { p.to_owned() })
            .collect()
    };
    let (tool_parts, dir_parts) = (parts(tool), parts(tree_tools));
    if tool_parts.len() != dir_parts.len() + 2 || !tool_parts.starts_with(&dir_parts) {
        return None;
    }
    let mut names: Vec<&str> =
        tool.rsplit(|c| c == '/' || (windows && c == '\\')).filter(|p| !p.is_empty()).take(2).collect();
    names.reverse();
    Some(names.into_iter().fold(sdk_tools.to_path_buf(), |path, name| path.join(name)))
}

/// Runs the tool `go` asked for when the process was started as its `-toolexec` wrapper,
/// returning the exit code; `None` otherwise. Entry points call it before anything else, so
/// a tool's `--help` or `-V=full` never reaches their own argument parsing.
pub fn run_toolexec_helper() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != TOOLEXEC_FLAG {
        return None;
    }
    let (Some(tree_tools), Some(sdk_tools), Some(tool)) = (args.next(), args.next(), args.next()) else {
        eprintln!("{TOOLEXEC_FLAG}: missing arguments");
        return Some(2);
    };
    let sdk_tools = PathBuf::from(sdk_tools);
    let program = match sdk_tool(&tool.to_string_lossy(), &tree_tools.to_string_lossy(), &sdk_tools, cfg!(windows)) {
        Some(program) if program.is_file() => program,
        Some(program) => {
            eprintln!("OpenIDEA: {} is missing from the Go SDK tools in {}", program.display(), sdk_tools.display());
            return Some(1);
        }
        None => PathBuf::from(tool),
    };
    Some(run(&program, args))
}

/// The environment is left as `go` made it for the tool.
#[cfg(unix)]
fn run(program: &Path, args: impl Iterator<Item = OsString>) -> i32 {
    use std::os::unix::process::CommandExt;
    let error = std::process::Command::new(program).args(args).exec();
    eprintln!("OpenIDEA: cannot run {}: {error}", program.display());
    1
}

#[cfg(windows)]
fn run(program: &Path, args: impl Iterator<Item = OsString>) -> i32 {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new(program);
    // Without it a console flashes for every tool run from the desktop app.
    command.args(args).creation_flags(ide_core::process::CREATE_NO_WINDOW);
    match command.status() {
        Ok(status) => status.code().unwrap_or(1),
        Err(error) => {
            eprintln!("OpenIDEA: cannot run {}: {error}", program.display());
            1
        }
    }
}

#[cfg(test)]
mod tests;
