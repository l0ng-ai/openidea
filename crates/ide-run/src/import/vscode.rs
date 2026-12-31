//! `.vscode/launch.json`: JSON with comments and trailing commas, `configurations` and
//! `compounds`. Python (`debugpy`, the older `python`) and Node.js (`node`, `pwa-node`,
//! `node-terminal`) launches become run configurations of the matching kind, their attach
//! requests Python Remote Debug / Attach to Node.js configurations. A browser launch
//! (`chrome`, `msedge` and their `pwa-` names) becomes a JavaScript Debug configuration. Go launches
//! become Go Build / Go Test configurations, `remote` attach requests Go Remote. Variables with a fixed
//! meaning (`${workspaceFolder}`, `${userHome}`, `${env:NAME}`…) are replaced when importing;
//! an entry using one that depends on the moment VS Code launches it (`${file}`,
//! `${input:…}`, `${command:…}`) is skipped.

use super::{
    Entry, Found, Origin, SkipReason, command_name, config, dart_package, env_var, flutter_run, join_args, normalize,
    path_from, project_python, relative_to, split_args, working_dir,
};
use crate::RunConfig;
use ide_core::{IdeError, IdeResult};
use serde_json::{Map, Value};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Keys this IDE covers on its own (console, source maps, Django detection, child
/// processes) or that only shape VS Code's UI: left out without a note.
const SILENT: &[&str] = &[
    "name",
    "type",
    "request",
    "presentation",
    "internalConsoleOptions",
    "console",
    "outputCapture",
    "redirectOutput",
    "django",
    "sourceMaps",
    "outFiles",
    "resolveSourceMapLocations",
    "autoAttachChildProcesses",
    "showAsyncStacks",
    "smartStep",
    "windows",
    "osx",
    "linux",
];

const COMMON: &[&str] = &["cwd", "env", "envFile"];
const PYTHON_LAUNCH: &[&str] = &["program", "module", "args", "python", "pythonArgs"];
const PYTHON_ATTACH: &[&str] = &["connect", "host", "port", "pathMappings"];
const NODE_LAUNCH: &[&str] = &["program", "args", "runtimeExecutable", "runtimeArgs"];
const NODE_ATTACH: &[&str] = &["address", "port", "localRoot", "remoteRoot", "restart"];
const NODE_TERMINAL: &[&str] = &["command"];
const BROWSER_LAUNCH: &[&str] = &["url", "webRoot", "runtimeExecutable"];
const DART_LAUNCH: &[&str] = &["program", "args", "toolArgs", "deviceId", "flutterMode"];
const GO_LAUNCH: &[&str] = &["mode", "program", "args", "buildFlags"];
/// `cwd` is where the old adapter looked for the sources: the local side of `remotePath`.
const GO_ATTACH: &[&str] = &["mode", "host", "port", "cwd", "substitutePath", "remotePath"];
const COMPOUND: &[&str] = &["configurations"];

const PACKAGE_MANAGERS: &[&str] = &["npm", "pnpm", "yarn", "bun"];
/// `npm <command>` lines the npm configuration type edits (`src/features/run/types.ts`).
const NPM_COMMANDS: &[&str] = &["run", "test", "start", "install", "ci", "publish", "pack"];

/// Characters that make a `node-terminal` command a shell line rather than a program with arguments.
const SHELL_CHARS: &[char] = &['|', '&', ';', '<', '>', '(', ')', '$', '`', '*', '?', '\n'];

const OS_KEY: &str = if cfg!(windows) {
    "windows"
} else if cfg!(target_os = "macos") {
    "osx"
} else {
    "linux"
};

pub(crate) fn entries(text: &str, root: &Path, env: &BTreeMap<String, String>) -> IdeResult<Vec<Entry>> {
    let json: Value = serde_json::from_str(&ide_core::jsonc::strip(text))
        .map_err(|e| IdeError::invalid(format!(".vscode/launch.json: {e}")))?;
    let windows = cfg!(windows);
    let homes = if windows { ["USERPROFILE", "HOME"] } else { ["HOME", "USERPROFILE"] };
    let home = homes.into_iter().find_map(|k| env_var(env, k, windows));
    let cx = Cx { root: &normalize(root), env, home, machine_values: Cell::new(false) };
    let list = |key: &str| json.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let mut out: Vec<Entry> = list("configurations").iter().map(|v| cx.entry(v)).collect();
    out.extend(list("compounds").iter().map(|v| cx.compound(v)));
    Ok(out)
}

struct Cx<'a> {
    root: &'a Path,
    env: &'a BTreeMap<String, String>,
    home: Option<String>,
    /// The entry being converted used `${env:…}` or `${userHome}`: its values belong to this machine.
    machine_values: Cell<bool>,
}

type Res<T> = Result<T, SkipReason>;

fn name_of(v: &Value) -> String {
    v.get("name").and_then(Value::as_str).unwrap_or_default().trim().to_owned()
}

/// String form of a scalar (`"args": [8000]`, `"env": { "DEBUG": true }`).
fn scalar(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// Whether vscode-go reads `program` as an import path (`example.com/app/cmd`) when no such file exists.
fn is_go_import_path(program: &str) -> bool {
    let Some((host, _)) = program.split_once('/') else { return false };
    let Some((domain, tld)) = host.rsplit_once('.') else { return false };
    domain.starts_with(|c: char| c.is_ascii_alphanumeric())
        && domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
        && tld.len() >= 2
        && tld.chars().all(|c| c.is_ascii_alphabetic())
}

/// `npm run dev`-style words: an npm configuration's `(command, args)`, `run-script` read as `run`.
fn npm_line(words: &[String]) -> Option<(String, Vec<String>)> {
    let (exe, rest) = words.split_first()?;
    if !PACKAGE_MANAGERS.contains(&command_name(exe)) {
        return None;
    }
    let mut args = rest.to_vec();
    if args.first().is_some_and(|a| a == "run-script") {
        args[0] = "run".into();
    }
    NPM_COMMANDS.contains(&args.first()?.as_str()).then(|| (exe.clone(), args))
}

impl Cx<'_> {
    /// Replaces the variables in `s`.
    fn expand(&self, s: &str) -> Res<String> {
        let mut out = String::with_capacity(s.len());
        let mut rest = s;
        while let Some(start) = rest.find("${") {
            let Some(len) = rest[start..].find('}') else {
                break;
            };
            out.push_str(&rest[..start]);
            let name = &rest[start + 2..start + len];
            let value = match name {
                "workspaceFolder" | "workspaceRoot" => self.root.to_string_lossy().into_owned(),
                "workspaceFolderBasename" => {
                    self.root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
                }
                "userHome" => {
                    self.machine_values.set(true);
                    self.home.clone().ok_or(SkipReason::Variable { variable: format!("${{{name}}}") })?
                }
                "pathSeparator" | "/" => std::path::MAIN_SEPARATOR.to_string(),
                _ => match name.strip_prefix("env:") {
                    Some(var) => {
                        self.machine_values.set(true);
                        env_var(self.env, var, cfg!(windows)).unwrap_or_default()
                    }
                    None => return Err(SkipReason::Variable { variable: format!("${{{name}}}") }),
                },
            };
            out.push_str(&value);
            rest = &rest[start + len + 1..];
        }
        out.push_str(rest);
        Ok(out)
    }

    fn string(&self, obj: &Map<String, Value>, key: &str) -> Res<Option<String>> {
        match obj.get(key).and_then(scalar) {
            Some(s) if !s.trim().is_empty() => self.expand(&s).map(Some),
            _ => Ok(None),
        }
    }

    /// An array of words, or a string split like a command line.
    fn words(&self, obj: &Map<String, Value>, key: &str) -> Res<Vec<String>> {
        match obj.get(key) {
            Some(Value::Array(items)) => items.iter().filter_map(scalar).map(|s| self.expand(&s)).collect(),
            Some(Value::String(s)) => Ok(split_args(&self.expand(s)?)),
            _ => Ok(Vec::new()),
        }
    }

    /// An absolute path inside the project, written relative to `dir` (the run's working
    /// directory, where the process resolves it); anything else as it is.
    fn path_from(&self, value: String, dir: &Path) -> String {
        path_from(self.root, value, dir)
    }

    /// The working directory (absolute) and the configuration's `cwd` (relative to the root).
    fn cwd(&self, obj: &Map<String, Value>) -> Res<(PathBuf, Option<PathBuf>)> {
        let Some(mut cwd) = self.string(obj, "cwd")? else {
            return Ok((self.root.to_path_buf(), None));
        };
        // vscode-go expands a leading `~`.
        if cwd == "~" || cwd.starts_with("~/") {
            cwd.replace_range(..1, &self.expand("${userHome}")?);
        }
        Ok(working_dir(self.root, &cwd))
    }

    /// `env` (a variable set to itself is inherited anyway) and `envFile`.
    fn environment(&self, obj: &Map<String, Value>, c: &mut RunConfig) -> Res<()> {
        if let Some(Value::Object(env)) = obj.get("env") {
            for (k, v) in env {
                let Some(v) = scalar(v) else { continue };
                let own = format!("${{env:{k}}}");
                if v == own || (cfg!(windows) && v.eq_ignore_ascii_case(&own)) {
                    continue;
                }
                c.env.insert(k.clone(), self.expand(&v)?);
            }
        }
        // One file, or a list of them (Go).
        let files = match obj.get("envFile") {
            Some(Value::Array(files)) => files.iter().filter_map(scalar).collect(),
            other => other.and_then(scalar).into_iter().collect::<Vec<_>>(),
        };
        for file in files.iter().filter(|f| !f.trim().is_empty()) {
            c.extras.env_files.push(self.path_from(self.expand(file)?, self.root));
        }
        Ok(())
    }

    fn entry(&self, v: &Value) -> Entry {
        let name = name_of(v);
        self.machine_values.set(false);
        let result = match v.as_object() {
            Some(obj) if !name.is_empty() => self.convert(&name, &overlay(obj)),
            _ => Err(SkipReason::Invalid),
        };
        let result = result.map(|mut found| {
            // Values of this machine (its environment, its home) stay out of the shared run.toml.
            found.config.extras.local = self.machine_values.get();
            found
        });
        Entry { name, result }
    }

    fn convert(&self, name: &str, obj: &Map<String, Value>) -> Res<Found> {
        let ty = obj.get("type").and_then(Value::as_str).unwrap_or_default();
        let request = match obj.get("request").and_then(Value::as_str).unwrap_or("launch") {
            // The older spelling of a Go remote attach.
            "launch" if ty == "go" && obj.get("mode").is_some_and(|m| m == "remote") => "attach",
            request => request,
        };
        let (mut config, handled) = match (ty, request) {
            ("debugpy" | "python", "launch") => (self.python_launch(name, obj)?, PYTHON_LAUNCH),
            ("debugpy" | "python", "attach") => (self.python_attach(name, obj)?, PYTHON_ATTACH),
            ("node" | "pwa-node", "launch") => (self.node_launch(name, obj)?, NODE_LAUNCH),
            ("node" | "pwa-node", "attach") => (self.node_attach(name, obj)?, NODE_ATTACH),
            ("node-terminal", "launch") => (self.node_terminal(name, obj)?, NODE_TERMINAL),
            ("chrome" | "pwa-chrome" | "msedge" | "pwa-msedge", "launch") => {
                (self.browser_launch(name, obj, ty)?, BROWSER_LAUNCH)
            }
            ("dart", "launch") => (self.dart_launch(name, obj)?, DART_LAUNCH),
            ("go", "launch") => (self.go_launch(name, obj)?, GO_LAUNCH),
            ("go", "attach") => (self.go_attach(name, obj)?, GO_ATTACH),
            (
                "debugpy" | "python" | "node" | "pwa-node" | "node-terminal" | "chrome" | "pwa-chrome" | "msedge"
                | "pwa-msedge" | "dart" | "go",
                other,
            ) => {
                return Err(SkipReason::UnsupportedRequest { request: other.to_owned() });
            }
            (other, _) => return Err(SkipReason::UnsupportedType { type_: other.to_owned() }),
        };
        if request == "launch" {
            if config.cwd.is_none() {
                config.cwd = self.cwd(obj)?.1.map(Into::into);
            }
            self.environment(obj, &mut config)?;
        }
        let mut ignored: Vec<String> = obj
            .keys()
            .filter(|k| {
                let k = k.as_str();
                !SILENT.contains(&k) && !handled.contains(&k) && (request != "launch" || !COMMON.contains(&k))
            })
            .cloned()
            .collect();
        if obj.get("pathMappings").and_then(Value::as_array).is_some_and(|m| m.len() > 1) {
            ignored.push("pathMappings".into());
        }
        if config.kind == "go-remote" {
            let mappings = obj.get("substitutePath").and_then(Value::as_array).map_or(0, Vec::len);
            let mapped = config.extras.params.contains_key("remoteRoot");
            if mappings > 1 || (mappings == 1 && !mapped) {
                ignored.push("substitutePath".into());
            }
            if mappings > 0 && obj.get("remotePath").and_then(Value::as_str).is_some_and(|p| !p.is_empty()) {
                ignored.push("remotePath".into());
            }
        }
        // Run starts Go tests in the package folder whatever `cwd` says; only the debugger uses it.
        if config.kind == "go" && config.is_test && self.string(obj, "cwd")?.is_some() {
            let p = &config.extras.params;
            let param = |key: &str| p.get(key).map_or("", String::as_str);
            let folder = normalize(&self.root.join(param("module")).join(param("target")));
            if self.cwd(obj)?.0 != folder {
                ignored.push("cwd".into());
            }
        }
        // A restart policy's delays and attempts: the option reconnects with js-debug's defaults.
        if handled.contains(&"restart") && obj.get("restart").is_some_and(Value::is_object) {
            ignored.push("restart".into());
        }
        ignored.sort();
        Ok(Found { config, members: Vec::new(), ignored, origin: Origin::default(), run_steps: Vec::new() })
    }

    fn python_launch(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        let (dir, _) = self.cwd(obj)?;
        // `${command:python.interpreterPath}` / `${config:python.defaultInterpreterPath}` name the
        // interpreter VS Code has selected: the project's here. Options after it (`[exe, "-X", "dev"]`) stay.
        let selected = |s: &str| s.starts_with("${command:python.") || s.starts_with("${config:python.");
        let python: Vec<String> = match obj.get("python") {
            Some(Value::Array(items)) => items.iter().filter_map(scalar).collect(),
            Some(v) => scalar(v).into_iter().collect(),
            None => Vec::new(),
        };
        let (command, mut args) = match python.split_first() {
            Some((exe, opts)) => {
                let opts = opts.iter().map(|o| self.expand(o)).collect::<Res<Vec<_>>>()?;
                if exe.trim().is_empty() || selected(exe) {
                    let (exe, mut lead) = project_python(self.root, &dir);
                    lead.extend(opts);
                    (exe, lead)
                } else {
                    (self.path_from(self.expand(exe)?, &dir), opts)
                }
            }
            None => project_python(self.root, &dir),
        };
        args.extend(self.words(obj, "pythonArgs")?);
        let rest = self.words(obj, "args")?;
        let mut kind = "python";
        if let Some(module) = self.string(obj, "module")? {
            if module == "pytest" {
                kind = "pytest";
            }
            args.extend(["-m".to_owned(), module]);
        } else if let Some(program) = self.string(obj, "program")? {
            let mut program = self.path_from(program, &dir);
            // Only `manage.py` in the working directory (`./manage.py` too): the Django forms write `manage.py`.
            let manage = normalize(Path::new(&program)) == Path::new("manage.py");
            if manage && rest.first().is_some_and(|a| a == "test") {
                kind = "django-test";
                program = "manage.py".into();
            } else if manage && rest.first().is_some_and(|a| a == "runserver") {
                kind = "django";
                program = "manage.py".into();
            }
            args.push(program);
        } else {
            return Err(SkipReason::NothingToRun);
        }
        args.extend(rest.into_iter().map(|a| self.path_from(a, &dir)));
        let mut c = config(name, kind, command, args, Some("debugpy"));
        c.is_test = kind != "python" && kind != "django";
        Ok(c)
    }

    fn python_attach(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        if obj.contains_key("processId") {
            return Err(SkipReason::UnsupportedAttach);
        }
        // `listen`: the program connects with `debugpy.connect` (Python Debug Server).
        let (kind, connect) = match obj.get("listen").and_then(Value::as_object) {
            Some(listen) => ("python-debug-server", listen),
            None => ("python-remote", obj.get("connect").and_then(Value::as_object).unwrap_or(obj)),
        };
        let mut host = self.string(connect, "host")?.unwrap_or_else(|| "localhost".into());
        // VS Code's `listen.host` is where the adapter binds; the configuration names the address the
        // program connects to, which a wildcard is not: left at localhost for the user to change.
        if kind == "python-debug-server" && matches!(host.as_str(), "0.0.0.0" | "::" | "[::]") {
            host = "localhost".into();
        }
        let Some(port) = self.string(connect, "port")? else {
            return Err(SkipReason::UnsupportedAttach);
        };
        let mut c = config(name, kind, String::new(), Vec::new(), Some("debugpy"));
        c.extras.params = BTreeMap::from([("host".into(), host), ("port".into(), port)]);
        if let Some(Value::Object(m)) = obj.get("pathMappings").and_then(|m| m.get(0)) {
            self.roots(m, &mut c)?;
        }
        Ok(c)
    }

    fn node_launch(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        let (dir, _) = self.cwd(obj)?;
        let exe = self.string(obj, "runtimeExecutable")?.map(|e| self.path_from(e, &dir));
        let mut args = self.words(obj, "runtimeArgs")?;
        let program = self.string(obj, "program")?.map(|p| self.path_from(p, &dir));
        if exe.is_none() && program.is_none() {
            return Err(SkipReason::NothingToRun);
        }
        args.extend(program);
        args.extend(self.words(obj, "args")?.into_iter().map(|a| self.path_from(a, &dir)));
        let exe = exe.unwrap_or_else(|| "node".into());
        let words: Vec<String> = std::iter::once(exe.clone()).chain(args.iter().cloned()).collect();
        Ok(match npm_line(&words) {
            Some((command, args)) => npm_config(name, command, args),
            None => config(name, "node", exe, args, Some("js-debug")),
        })
    }

    fn node_attach(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        if obj.contains_key("processId") {
            return Err(SkipReason::UnsupportedAttach);
        }
        let host = self.string(obj, "address")?.unwrap_or_else(|| "localhost".into());
        let port = self.string(obj, "port")?.unwrap_or_else(|| "9229".into());
        let mut c = config(name, "node-remote", String::new(), Vec::new(), Some("js-debug"));
        c.extras.params = BTreeMap::from([("host".into(), host), ("port".into(), port)]);
        // Reconnect automatically: `true`, or a restart policy object (its delays are noted as ignored).
        if matches!(obj.get("restart"), Some(Value::Bool(true) | Value::Object(_))) {
            c.extras.params.insert("restart".into(), "true".into());
        }
        self.roots(obj, &mut c)?;
        Ok(c)
    }

    /// A page opened in Chrome or Edge with the debugger attached: a JavaScript Debug configuration.
    fn browser_launch(&self, name: &str, obj: &Map<String, Value>, ty: &str) -> Res<RunConfig> {
        let Some(url) = self.string(obj, "url")? else {
            return Err(SkipReason::NothingToRun);
        };
        let browser = if ty.ends_with("msedge") { "edge" } else { "chrome" };
        let mut c = config(name, "js-browser", String::new(), Vec::new(), Some("js-debug"));
        c.extras.params = BTreeMap::from([("url".into(), url), ("browser".into(), browser.into())]);
        if let Some(web_root) = self.string(obj, "webRoot")? {
            let web_root = self.path_from(web_root, self.root);
            if web_root != "." {
                c.extras.params.insert("webRoot".into(), web_root);
            }
        }
        // A browser program path; `stable`, `canary` and the like are js-debug's own names.
        if let Some(exe) = self.string(obj, "runtimeExecutable")?
            && (exe.contains('/') || exe.contains('\\'))
        {
            c.extras.params.insert("runtimeExecutable".into(), exe);
        }
        Ok(c)
    }

    /// Dart Code's launch: `flutter run` in a Flutter app's package, else `dart run`.
    /// In Dart Code, Flutter `toolArgs` and `args` both pass flags to `flutter run`; normalize
    /// them into the canonical order expected by `flutterType.ts` (`-t`, `-d`, mode, `--flavor=`).
    fn dart_launch(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        let (dir, _) = self.cwd(obj)?;
        let program = self.string(obj, "program")?;
        // Relative to `cwd`, or to the workspace folder as Dart Code resolves it.
        let file = |p: &str| {
            let base = [&dir, self.root].into_iter().find(|b| b.join(p).is_file()).unwrap_or(&dir);
            normalize(&base.join(p))
        };
        let mut entry = file(program.as_deref().unwrap_or("lib/main.dart"));
        let tool_args = self.words(obj, "toolArgs")?;
        let args = self.words(obj, "args")?;
        match dart_package(self.root, &entry) {
            Some((package, true)) => {
                let mut device = self.string(obj, "deviceId")?.filter(|d| !d.trim().is_empty());
                let mut mode = self.string(obj, "flutterMode")?.filter(|m| matches!(m.as_str(), "profile" | "release"));
                let mut flavor: Option<String> = None;
                let mut other = Vec::new();
                let mut iter = tool_args.into_iter().chain(args);
                while let Some(arg) = iter.next() {
                    match arg.as_str() {
                        "-t" | "--target" => {
                            if let Some(val) = iter.next() {
                                entry = file(&val);
                            }
                        }
                        _ if arg.starts_with("--target=") => {
                            entry = file(&arg["--target=".len()..]);
                        }
                        "-d" | "--device-id" => {
                            if let Some(val) = iter.next()
                                && !val.trim().is_empty()
                            {
                                device = Some(val);
                            }
                        }
                        _ if arg.starts_with("--device-id=") => {
                            let val = &arg["--device-id=".len()..];
                            if !val.trim().is_empty() {
                                device = Some(val.to_owned());
                            }
                        }
                        "--debug" => mode = None,
                        "--profile" => mode = Some("profile".to_owned()),
                        "--release" => mode = Some("release".to_owned()),
                        "--flavor" => {
                            if let Some(val) = iter.next()
                                && !val.trim().is_empty()
                            {
                                flavor = Some(val);
                            }
                        }
                        _ if arg.starts_with("--flavor=") => {
                            let val = &arg["--flavor=".len()..];
                            if !val.trim().is_empty() {
                                flavor = Some(val.to_owned());
                            }
                        }
                        "--dart-entrypoint-args" => {
                            other.push(arg);
                            if let Some(val) = iter.next() {
                                other.push(val);
                            }
                        }
                        _ => other.push(arg),
                    }
                }
                let mut extra = Vec::new();
                if let Some(d) = device {
                    extra.extend(["-d".to_owned(), d]);
                }
                if let Some(m) = mode {
                    extra.push(format!("--{m}"));
                }
                if let Some(f) = flavor {
                    extra.push(format!("--flavor={f}"));
                }
                extra.extend(other);
                let (package, _) = dart_package(self.root, &entry).unwrap_or((package, true));
                Ok(flutter_run(name, self.root, &package, &entry, extra))
            }
            _ if program.is_none() => Err(SkipReason::NothingToRun),
            _ => {
                let mut words = vec!["run".to_owned()];
                words.extend(tool_args);
                words.push(self.path_from(entry.to_string_lossy().into_owned(), &dir));
                words.extend(args.into_iter().map(|a| self.path_from(a, &dir)));
                Ok(config(name, "dart", "dart".into(), words, Some("dart")))
            }
        }
    }

    /// vscode-go's launch: `program` is a package folder, a `.go` file or an import path. Without
    /// `cwd` the program runs in its own folder.
    fn go_launch(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        let mode = obj.get("mode").and_then(Value::as_str).filter(|m| !m.is_empty()).unwrap_or("auto");
        let Some(program) = self.string(obj, "program")? else {
            return Err(SkipReason::NothingToRun);
        };
        let test = match mode {
            "test" => true,
            "debug" => false,
            "auto" => program.ends_with("_test.go"),
            // `exec`, `core` and `replay` debug a binary or a recording there already is.
            other => return Err(SkipReason::UnsupportedRequest { request: other.to_owned() }),
        };
        let path = normalize(&self.root.join(&program));
        let mut folder = self.root;
        let mut module = None;
        let (scope, target) = if is_go_import_path(&program) && !path.exists() {
            ("package", program)
        } else {
            let file = path.extension().is_some_and(|e| e == "go") && !path.is_dir();
            folder = if file { path.parent().unwrap_or(&path) } else { &path };
            // The build runs in the folder's module, which may be nested in the project.
            let inside = folder.starts_with(self.root);
            let build_dir = folder
                .ancestors()
                .take_while(|d| !inside || d.starts_with(self.root))
                .find(|d| d.join("go.mod").is_file())
                .unwrap_or(if inside { self.root } else { folder });
            module = working_dir(self.root, &build_dir.to_string_lossy()).1;
            // Tests run by package, also when the launch names one of its files.
            let (scope, target) = if file && !test { ("file", path.as_path()) } else { ("directory", folder) };
            let target = relative_to(target, build_dir).unwrap_or(program);
            // `./` as `go` wants a folder; the bare name could also be the value of a build flag.
            (scope, if scope == "directory" && target != "." { format!("./{target}") } else { target })
        };
        let tool_args = self.words(obj, "buildFlags")?;
        let folder = working_dir(self.root, &folder.to_string_lossy());
        let own_cwd = self.string(obj, "cwd")?.is_some();
        let (dir, cwd) = if own_cwd { self.cwd(obj)? } else { folder.clone() };
        let mut program_args = self.words(obj, "args")?;
        // `go test` runs in the package folder whatever `cwd` says: paths stay absolute there.
        if !test || dir == folder.0 {
            program_args = program_args.into_iter().map(|a| self.path_from(a, &dir)).collect();
        }
        let mut args = vec![if test { "test" } else { "build" }.to_owned()];
        args.extend(tool_args.iter().cloned());
        args.push(target.clone());
        if test && !program_args.is_empty() {
            args.push("-args".to_owned());
            args.extend(program_args.iter().cloned());
        }
        let mut c = config(name, "go", "go".into(), args, Some("delve"));
        c.is_test = test;
        c.cwd = cwd.map(Into::into);
        let mut params = BTreeMap::from([
            ("goKind".to_owned(), if test { "test" } else { "build" }.to_owned()),
            ("scope".to_owned(), scope.to_owned()),
            ("target".to_owned(), target),
            ("toolArgs".to_owned(), join_args(&tool_args)),
            ("programArgs".to_owned(), join_args(&program_args)),
            ("module".to_owned(), module.map(|m| m.to_string_lossy().into_owned()).unwrap_or_default()),
            ("useTags".to_owned(), "true".to_owned()),
        ]);
        if !test {
            params.insert("runAfterBuild".to_owned(), "true".to_owned());
        }
        if !program_args.is_empty() {
            params.insert("programArgv".to_owned(), serde_json::to_string(&program_args).unwrap_or_default());
        }
        // Without `module` its readers take `cwd` for it: empty, for the project root, stays.
        params.retain(|key, value| key == "module" || !value.is_empty());
        c.extras.params = params;
        Ok(c)
    }

    /// `mode: remote` connects to a headless Delve server; the default, `local`, to a process id.
    fn go_attach(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        if obj.get("mode").is_none_or(|m| m != "remote") {
            return Err(SkipReason::UnsupportedAttach);
        }
        let host = self.string(obj, "host")?.unwrap_or_else(|| "127.0.0.1".into());
        let port = self.string(obj, "port")?.unwrap_or_else(|| "2345".into());
        let mut c = config(name, "go-remote", String::new(), Vec::new(), Some("delve"));
        c.extras.params = BTreeMap::from([("host".into(), host), ("port".into(), port)]);
        let (local, remote) = match obj.get("substitutePath").and_then(|m| m.get(0)) {
            Some(first) => (first.get("from"), first.get("to")),
            None => (obj.get("cwd"), obj.get("remotePath")),
        };
        if let Some(remote) = remote.filter(|r| r.as_str().is_some_and(|r| !r.trim().is_empty())) {
            let mut roots = Map::from_iter([("remoteRoot".to_owned(), remote.clone())]);
            roots.extend(local.map(|l| ("localRoot".to_owned(), l.clone())));
            self.roots(&roots, &mut c)?;
        }
        Ok(c)
    }

    /// `localRoot` (relative to the project root, empty for the root itself) and `remoteRoot`.
    fn roots(&self, obj: &Map<String, Value>, c: &mut RunConfig) -> Res<()> {
        if let Some(local) = self.string(obj, "localRoot")? {
            let local = self.path_from(local, self.root);
            if local != "." {
                c.extras.params.insert("localRoot".into(), local);
            }
        }
        if let Some(remote) = self.string(obj, "remoteRoot")? {
            c.extras.params.insert("remoteRoot".into(), remote);
        }
        Ok(())
    }

    /// A command typed into a terminal VS Code debugs: an npm script, a program with
    /// arguments, or a shell line (run by the shell, without the debugger).
    fn node_terminal(&self, name: &str, obj: &Map<String, Value>) -> Res<RunConfig> {
        let Some(line) = self.string(obj, "command")? else {
            return Err(SkipReason::NothingToRun);
        };
        let words = split_args(&line);
        let shell = line.contains(SHELL_CHARS) || words.first().is_some_and(|w| w.contains('='));
        if shell {
            return Ok(config(name, "shell", line.trim().to_owned(), Vec::new(), None));
        }
        if let Some((command, args)) = npm_line(&words) {
            return Ok(npm_config(name, command, args));
        }
        let Some((exe, args)) = words.split_first() else {
            return Err(SkipReason::NothingToRun);
        };
        Ok(config(name, "shell", exe.clone(), args.to_vec(), Some("js-debug")))
    }

    fn compound(&self, v: &Value) -> Entry {
        let name = name_of(v);
        let result = match (v.as_object(), v.get("configurations").and_then(Value::as_array)) {
            (Some(obj), Some(list)) if !name.is_empty() => {
                // Members are names, or `{ "name", "folder" }` in multi-root workspaces.
                let members: Vec<String> = list
                    .iter()
                    .filter_map(|m| m.as_str().or_else(|| m.get("name").and_then(Value::as_str)))
                    .map(str::to_owned)
                    .collect();
                let mut ignored: Vec<String> = obj
                    .keys()
                    .filter(|k| !SILENT.contains(&k.as_str()) && !COMPOUND.contains(&k.as_str()))
                    .cloned()
                    .collect();
                ignored.sort();
                Ok(Found {
                    config: config(&name, "compound", String::new(), Vec::new(), None),
                    members,
                    ignored,
                    origin: Origin::default(),
                    run_steps: Vec::new(),
                })
            }
            _ => Err(SkipReason::Invalid),
        };
        Entry { name, result }
    }
}

fn npm_config(name: &str, command: String, args: Vec<String>) -> RunConfig {
    config(name, "npm", command, args, Some("js-debug"))
}

/// The entry with its block for this OS (`"linux": { … }`) merged over it, as VS Code does.
fn overlay(obj: &Map<String, Value>) -> Map<String, Value> {
    let mut out = obj.clone();
    if let Some(Value::Object(os)) = obj.get(OS_KEY) {
        for (k, v) in os {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_like_a_shell() {
        assert_eq!(
            split_args(r#"next dev --port "3 000" 'a b' c\ d"#),
            ["next", "dev", "--port", "3 000", "a b", "c d"]
        );
        assert_eq!(split_args(r#"x "" y"#), ["x", "", "y"]);
        assert_eq!(split_args("--a 1 \\\n  --na\\\nme \"b \\\nc\" \\\n"), ["--a", "1", "--name", "b c"]);
        assert_eq!(split_args("'a\\\nb' c\\\\\nd"), ["a\\\nb", "c\\", "d"]);
    }

    fn cx_expand(env: &[(&str, &str)], text: &str) -> String {
        let env: BTreeMap<String, String> = env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        let cx = Cx { root: Path::new("/p"), env: &env, home: None, machine_values: Cell::new(false) };
        let out = cx.expand(text).unwrap();
        assert!(cx.machine_values.get() == text.contains("${env:"));
        out
    }

    #[test]
    fn an_unclosed_variable_is_kept_as_written() {
        assert_eq!(cx_expand(&[], "abc${foo"), "abc${foo");
        assert_eq!(cx_expand(&[], "${workspaceFolder}/x ${y"), "/p/x ${y");
    }

    #[test]
    fn joined_words_split_back() {
        let words = ["-ldflags=-X main.v=1", "", "it's", r"C:\src", "$HOME", "a\"b", "plain"].map(str::to_owned);
        assert_eq!(split_args(&join_args(&words)), words);
    }

    #[test]
    fn go_import_paths_start_with_a_domain() {
        for path in ["github.com/a/b", "example.com/cmd", "go.my-corp.io/x"] {
            assert!(is_go_import_path(path), "{path}");
        }
        for path in ["cmd/server", "./cmd", "../x", "main.go", "v1.2/cmd", ".hidden/x", "/abs/x", "github.com"] {
            assert!(!is_go_import_path(path), "{path}");
        }
    }

    #[test]
    fn windows_variable_names_ignore_case() {
        let env = BTreeMap::from([("Path".to_owned(), r"C:\bin".to_owned())]);
        assert_eq!(env_var(&env, "PATH", true).as_deref(), Some(r"C:\bin"));
        assert_eq!(env_var(&env, "PATH", false), None);
        assert_eq!(env_var(&env, "Path", false).as_deref(), Some(r"C:\bin"));
        assert_eq!(cx_expand(&[("A", "1")], "${env:A}-${env:B}"), "1-");
    }
}
