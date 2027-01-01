//! External formatting: resolve a tool, pass unsaved text on stdin, return text without writing files.

use crate::Tools;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_language::FormatterConfig;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// A selection to format. Offsets are UTF-16 code units for Prettier; the
/// one-based line and column values are Unicode code points for Ruff (Black uses the lines).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FormatRange {
    pub start_offset: u32,
    pub end_offset: u32,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
}

/// Walk from the file's directory upward, including workspace parents (monorepos).
pub fn find_up(file: &Path, relative: &Path) -> Option<PathBuf> {
    file.parent()?.ancestors().map(|dir| dir.join(relative)).find(|p| p.is_file())
}

pub fn display_name(tool: &str) -> &str {
    crate::registry::find(tool).map_or(tool, |t| t.display)
}

/// A project's PHP-CS-Fixer: its committed configuration and `vendor/bin/php-cs-fixer`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PhpCsFixer {
    pub config: PathBuf,
    pub bin: PathBuf,
}

/// PHP-CS-Fixer for `file`: the nearest folder above it with `.php-cs-fixer.php` (which wins, as
/// PHP-CS-Fixer documents) or `.php-cs-fixer.dist.php`, and the nearest `vendor/bin/php-cs-fixer`.
/// `None` without both: Reformat Code keeps the language server.
pub fn php_cs_fixer(file: &Path) -> Option<PhpCsFixer> {
    let config = file.parent()?.ancestors().find_map(|dir| {
        [".php-cs-fixer.php", ".php-cs-fixer.dist.php"].iter().map(|name| dir.join(name)).find(|p| p.is_file())
    })?;
    let bin = find_up(file, &Path::new("vendor").join("bin").join("php-cs-fixer"))?;
    Some(PhpCsFixer { config, bin })
}

/// A project's Laravel Pint: `vendor/bin/pint`, the folder that holds `vendor` (Pint runs from it,
/// as `vendor/bin/pint` does), and the configuration it formats with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pint {
    pub bin: PathBuf,
    pub root: PathBuf,
    pub config: PathBuf,
}

/// Laravel Pint for `file`: the nearest `vendor/bin/pint` above it, with `configured` (Settings ›
/// PHP › Laravel Pint), else the `pint.json` beside that `vendor`. `None` without the binary, or
/// without a configured file and that `pint.json`: Reformat Code keeps the language server.
pub fn pint(file: &Path, configured: Option<PathBuf>) -> Option<Pint> {
    let bin = find_up(file, &Path::new("vendor").join("bin").join("pint"))?;
    let root = bin.parent()?.parent()?.parent()?.to_path_buf();
    let config = match configured {
        Some(config) => config,
        None => Some(root.join("pint.json")).filter(|p| p.is_file())?,
    };
    Some(Pint { bin, root, config })
}

impl Pint {
    /// The configuration as Pint is given it: relative to [`Pint::root`] when it is inside it, so
    /// Pint's messages name it briefly, else absolute. An error when the file does not exist:
    /// Pint would quietly format with its default preset.
    pub fn config_argument(&self) -> IdeResult<&Path> {
        if !self.config.is_file() {
            return Err(IdeError::invalid(format!(
                "Laravel Pint: configuration file {} does not exist",
                self.config.display()
            )));
        }
        Ok(self.config.strip_prefix(&self.root).unwrap_or(&self.config))
    }
}

pub(crate) fn package_bin(package: &Path, tool: &str) -> IdeResult<PathBuf> {
    let name = display_name(tool);
    let json: serde_json::Value = serde_json::from_slice(&std::fs::read(package.join("package.json"))?)
        .map_err(|e| IdeError::invalid(format!("{name}: {e}")))?;
    let bin = json["bin"]
        .as_str()
        .or_else(|| json["bin"][tool].as_str())
        .ok_or_else(|| IdeError::invalid(format!("{name}: package has no CLI entry point")))?;
    let path = package.join(bin);
    if !path.is_file() {
        return Err(IdeError::unavailable(format!("{name}: CLI does not exist: {}", path.display())));
    }
    Ok(path)
}

/// Prettier, Ruff and Black format ranges for some languages (`config.range`); oxfmt and Biome
/// format whole files only.
pub fn supports_range(tool: &str, config: &FormatterConfig) -> bool {
    matches!(tool, "prettier" | "ruff" | "black") && config.range
}

fn is_formatter(tool: &str) -> bool {
    crate::registry::find(tool)
        .is_some_and(|t| t.kind == crate::ToolKind::Formatter || matches!(t.name, "ruff" | "biome"))
}

/// The npm package that provides `tool`'s CLI.
fn npm_package(tool: &str) -> &str {
    match tool {
        "biome" => "@biomejs/biome",
        _ => tool,
    }
}

impl Tools {
    /// The IDE's own installation of `tool` outside `node_modules` (Ruff's private virtualenv).
    fn managed_executable(&self, tool: &str) -> Option<PathBuf> {
        let spec = crate::registry::find(tool)?;
        self.exe_in(&crate::managed_bin_dir(&self.root, spec, self.platform)?, spec.commands[0])
    }

    /// Explicit executable/script (for Ruff, also the project environment's copy), then the nearest
    /// project package, then managed tools and PATH.
    pub fn formatter_command(&self, tool: &str, file: &Path, custom: Option<&Path>) -> IdeResult<Command> {
        self.resolve_formatter_command(tool, file, custom).map_err(|e| e.with_tool(tool))
    }

    fn resolve_formatter_command(&self, tool: &str, file: &Path, custom: Option<&Path>) -> IdeResult<Command> {
        if !is_formatter(tool) {
            return Err(IdeError::unavailable(format!("Unknown external formatter: {tool}")));
        }
        let package = Path::new("node_modules").join(npm_package(tool));
        let manifest = package.join("package.json");
        let (path, node) = if let Some(custom) = custom.filter(|p| p.is_dir()) {
            (package_bin(custom, tool)?, true)
        } else if let Some(custom) = custom {
            (custom.to_path_buf(), matches!(custom.extension().and_then(|s| s.to_str()), Some("js" | "cjs" | "mjs")))
        } else if let Some(manifest) = find_up(file, &manifest) {
            (package_bin(manifest.parent().unwrap(), tool)?, true)
        } else if self.root.join(&manifest).is_file() {
            (package_bin(&self.root.join(&package), tool)?, true)
        } else if let Some(path) = self.managed_executable(tool) {
            (path, false)
        } else {
            (self.which(tool).ok_or_else(|| IdeError::missing_tool(tool))?, false)
        };
        if node {
            let name = display_name(tool);
            let node = if path.starts_with(self.root.join("node_modules")) {
                self.node_for_package(&self.root.join(package))
                    .ok_or_else(|| IdeError::missing_tool(crate::node::NAME))?
            } else {
                self.which("node").ok_or_else(|| IdeError::unavailable(format!("{name}: Node.js is required")))?
            };
            let mut cmd = self.command(node);
            cmd.arg(path);
            Ok(cmd)
        } else {
            Ok(self.command(path))
        }
    }
}

/// Every tool resolves its configuration itself. Prettier's project configuration
/// overrides the editor indentation passed here; oxfmt, Biome and Ruff read their own
/// configuration files. Ruff also discovers the nearest `pyproject.toml`,
/// `ruff.toml`, or `.ruff.toml` from the stdin filename, and Black its `pyproject.toml`.
pub fn arguments(
    tool: &str,
    config: &FormatterConfig,
    file: &Path,
    tab_size: u32,
    insert_spaces: bool,
    range: Option<FormatRange>,
    config_file: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::new();
    if tool == "ruff" {
        args.push("format".into());
        if let Some(config_file) = config_file {
            args.extend(["--config".into(), config_file.as_os_str().to_owned()]);
        }
        args.extend(["--stdin-filename".into(), file.as_os_str().to_owned(), "-".into()]);
        if supports_range(tool, config)
            && let Some(range) = range
        {
            args.extend([
                "--range".into(),
                format!("{}:{}-{}:{}", range.start_line, range.start_col, range.end_line, range.end_col).into(),
            ]);
        }
        return args;
    }
    if tool == "black" {
        args.extend(["--quiet".into(), "--stdin-filename".into(), file.as_os_str().to_owned()]);
        if supports_range(tool, config)
            && let Some(range) = range
        {
            // Inclusive lines: a selection ending at the start of a line leaves that line out.
            let end = if range.end_col == 1 && range.end_line > range.start_line {
                range.end_line - 1
            } else {
                range.end_line
            };
            args.extend(["--line-ranges".into(), format!("{}-{}", range.start_line, end).into()]);
        }
        args.push("-".into());
        return args;
    }
    if tool == "dprint" {
        // dprint finds its configuration from the working directory, the file's folder.
        return vec!["fmt".into(), "--stdin".into(), file.as_os_str().to_owned()];
    }
    if tool == "biome" {
        // Biome finds its `biome.json` and ignore files from the file's path itself.
        let mut path = OsString::from("--stdin-file-path=");
        path.push(file);
        return vec!["format".into(), path];
    }
    if tool == "prettier" {
        // Prettier infers the `angular` parser from a `*.component.html` stdin
        // filename. Pinning `--parser html` overrides that inference and mangles
        // Angular control-flow blocks (`@if`/`@for`) inside component templates,
        // so only pin the parser when the filename cannot infer Angular.
        let angular_template = config.parser == "html"
            && file
                .file_name()
                .is_some_and(|name| name.to_string_lossy().to_ascii_lowercase().ends_with(".component.html"));
        if !angular_template {
            args.extend(["--parser", config.parser.as_str()].map(OsString::from));
        }
        args.extend(
            [
                "--config-precedence",
                "file-override",
                "--tab-width",
                &tab_size.max(1).to_string(),
                "--use-tabs",
                if insert_spaces { "false" } else { "true" },
            ]
            .map(OsString::from),
        );
        // Prettier's default `trailingComma: "all"` applies to the `jsonc` parser: without
        // this, a `.jsonc` file or a `tsconfig.json` is formatted with a trailing comma the
        // `json` parser never adds. A project's own configuration still wins over it.
        if config.parser == "jsonc" {
            args.extend(["--trailing-comma", "none"].map(OsString::from));
        }
    }
    args.extend(["--stdin-filepath".into(), file.as_os_str().to_owned()]);
    if supports_range(tool, config)
        && let Some(range) = range
    {
        args.extend([
            "--range-start".into(),
            range.start_offset.to_string().into(),
            "--range-end".into(),
            range.end_offset.to_string().into(),
        ]);
    }
    // CLI defaults only find ignores in cwd; explicitly pass the nearest ancestor's files.
    for name in [".prettierignore", ".gitignore"] {
        if let Some(path) = find_up(file, Path::new(name)) {
            args.extend(["--ignore-path".into(), path.into_os_string()]);
        }
    }
    args
}

/// The Code Style › Python values the user set, for a file without a Ruff or Black configuration.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PythonStyle {
    pub line_length: Option<u32>,
    pub indent_width: Option<u32>,
    pub use_tabs: Option<bool>,
}

/// [`arguments`] with `style` added as Ruff's `--config` overrides or Black's `--line-length`
/// (Black has no indentation settings).
pub fn with_python_style(tool: &str, mut args: Vec<OsString>, style: PythonStyle) -> Vec<OsString> {
    let settings: Vec<OsString> = match tool {
        "ruff" => [
            style.line_length.map(|n| format!("line-length={n}")),
            style.indent_width.map(|n| format!("indent-width={n}")),
            style.use_tabs.map(|tabs| format!("format.indent-style=\"{}\"", if tabs { "tab" } else { "space" })),
        ]
        .into_iter()
        .flatten()
        .flat_map(|setting| ["--config".into(), setting.into()])
        .collect(),
        "black" => style.line_length.map(|n| vec!["--line-length".into(), n.to_string().into()]).unwrap_or_default(),
        _ => Vec::new(),
    };
    // Ruff's options follow its `format` subcommand.
    let at = usize::from(tool == "ruff").min(args.len());
    args.splice(at..at, settings);
    args
}

/// `ruff check --fix-only` over stdin, honoring the project's exclusions and applying no unsafe fixes.
pub fn ruff_safe_fix_arguments(file: &Path, config_file: Option<&Path>) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["check", "--fix-only", "--force-exclude"].map(OsString::from).into();
    if let Some(config_file) = config_file {
        args.extend(["--config".into(), config_file.as_os_str().to_owned()]);
    }
    args.extend(["--stdin-filename".into(), file.as_os_str().to_owned(), "-".into()]);
    args
}

/// `ruff check` that sorts the imports (I) of the text on stdin and removes the unused ones (F401)
/// and prints the result, for Optimize Imports where the Ruff server isn't running. Only those two
/// are fixed, and F401 only where the project's rules check it (it is in Ruff's defaults; an
/// `ignore` or `select` without it keeps the imports). Fixes that remain (unsafe ones, such as
/// re-exports in `__init__.py`) are not errors.
pub fn ruff_organize_imports_arguments(file: &Path, config_file: Option<&Path>) -> Vec<OsString> {
    let mut args: Vec<OsString> =
        ["check", "--extend-select", "I", "--fixable", "I,F401", "--fix", "--exit-zero", "--quiet"]
            .map(OsString::from)
            .into();
    if let Some(config_file) = config_file {
        args.extend(["--config".into(), config_file.as_os_str().to_owned()]);
    }
    args.extend(["--stdin-filename".into(), file.as_os_str().to_owned(), "-".into()]);
    args
}

impl Tools {
    /// `php vendor/bin/php-cs-fixer fix` of `target` with the project's configuration, from the
    /// configuration's folder; `php` is the interpreter chosen in the settings, else the one on `PATH`.
    pub fn php_cs_fixer_command(&self, php: Option<&Path>, fixer: &PhpCsFixer, target: &Path) -> IdeResult<Command> {
        let php = match php {
            Some(php) => php.to_path_buf(),
            None => self.which("php").ok_or_else(|| IdeError::unavailable("PHP-CS-Fixer: PHP is not installed"))?,
        };
        let mut cmd = self.command(php);
        cmd.arg(&fixer.bin)
            .args(["fix", "--config"])
            .arg(&fixer.config)
            .args(["--using-cache=no", "--no-interaction", "--show-progress=none"])
            .arg(target);
        if let Some(dir) = fixer.config.parent() {
            cmd.current_dir(dir);
        }
        Ok(cmd)
    }

    /// `php vendor/bin/pint` of `target` with the project's configuration, from the folder that
    /// holds `vendor`, keeping Pint's cache in `cache` (by default Pint leaves one in the system's
    /// temporary folder per target path); `php` is the interpreter chosen in the settings, else
    /// the one on `PATH`.
    pub fn pint_command(&self, php: Option<&Path>, pint: &Pint, target: &Path, cache: &Path) -> IdeResult<Command> {
        let config = pint.config_argument()?;
        let php = match php {
            Some(php) => php.to_path_buf(),
            None => self.which("php").ok_or_else(|| IdeError::invalid("Laravel Pint: PHP is not installed"))?,
        };
        let mut config_file = OsString::from("--config=");
        config_file.push(config);
        let mut cache_file = OsString::from("--cache-file=");
        cache_file.push(cache);
        let mut cmd = self.command(php);
        cmd.arg(&pint.bin)
            .arg(config_file)
            .arg("--no-interaction")
            .arg(cache_file)
            .arg(target)
            .current_dir(&pint.root)
            // In debug mode Xdebug would try to reach a debugger on every run.
            .env("XDEBUG_MODE", "off");
        Ok(cmd)
    }
}

/// Runs a [`Tools::php_cs_fixer_command`], which rewrites its target file in place.
pub fn run_php_cs_fixer(mut command: Command, cancel: &CancellationToken) -> IdeResult<String> {
    crate::process::run_input(&mut command, "", Duration::from_secs(30), cancel)
        .map_err(|e| IdeError::invalid(format!("PHP-CS-Fixer: {}", e.message.trim())))
}

/// Runs a [`Tools::pint_command`] (or its container form), which rewrites `copy` in place; `copy`
/// is the target as Pint names it.
pub fn run_pint(mut command: Command, copy: &str, cancel: &CancellationToken) -> IdeResult<()> {
    let run = crate::process::collect_input(&mut command, "", Duration::from_secs(30), cancel).map_err(|mut e| {
        e.message = format!("Laravel Pint: {}", e.message.trim());
        e
    })?;
    if run.status.success() {
        return Ok(());
    }
    let stdout = ide_core::output_encoding::decode_console_tool_output(&run.stdout);
    let stderr = ide_core::output_encoding::decode_console_tool_output(&run.stderr);
    let message = match pint_failure(&stdout, &stderr, copy) {
        message if message.is_empty() => format!("Formatter exited with {}", run.status),
        message => message,
    };
    Err(IdeError::invalid(format!("Laravel Pint: {message}")))
}

/// The lines of a failed Pint run's text that reach the user.
const PINT_MESSAGE_LINES: usize = 5;

/// What a failed Pint run reports. Pint prints its errors on stdout: a JSON line when it decides
/// an automated tool runs it, else a summary whose `! <file> <message>` lines name the errors, or
/// a framed message for a configuration it cannot use. The copy is named by its file name, the
/// document's, whichever path Pint prints for it (on macOS `/var/…` is `/private/var/…` to it).
fn pint_failure(stdout: &str, stderr: &str, copy: &str) -> String {
    let name = copy.rsplit(['/', '\\']).next().unwrap_or(copy);
    let report = stdout.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default();
    let messages: Vec<String> = match serde_json::from_str::<serde_json::Value>(report.trim()) {
        Ok(report) => report["errors"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["message"].as_str())
            .map(str::to_owned)
            .collect(),
        Err(_) => {
            let lines: Vec<String> = stdout.lines().map(|line| named(line.trim(), name)).collect();
            let issues: Vec<String> = lines
                .iter()
                .filter_map(|line| line.strip_prefix("! "))
                .map(|issue| issue.strip_prefix(name).unwrap_or(issue).trim_start().to_owned())
                .collect();
            if issues.is_empty() {
                lines
                    .into_iter()
                    .filter(|line| line.chars().any(char::is_alphanumeric) && !line.contains('─'))
                    .collect()
            } else {
                issues
            }
        }
    };
    let lines: Vec<String> = if messages.is_empty() {
        stderr.lines().map(str::trim).filter(|line| !line.is_empty()).map(|line| named(line, name)).collect()
    } else {
        messages
    };
    lines.into_iter().take(PINT_MESSAGE_LINES).collect::<Vec<_>>().join("\n")
}

/// `text` with every path to a file called `name` written as `name` alone.
fn named(text: &str, name: &str) -> String {
    if name.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(name) {
        let (before, after) = rest.split_at(at);
        let start = if before.ends_with(['/', '\\']) {
            before
                .char_indices()
                .rev()
                .find(|(_, c)| c.is_whitespace() || matches!(c, '"' | '\'' | '[' | '('))
                .map_or(0, |(i, c)| i + c.len_utf8())
        } else {
            before.len()
        };
        out.push_str(&before[..start]);
        out.push_str(name);
        rest = &after[name.len()..];
    }
    out.push_str(rest);
    out
}

/// A CSharpier invocation that formats the text of `file` given on stdin.
pub struct CSharpierCommand {
    command: Command,
    /// CSharpier 0.x only: the file, and a plain stdin run that fails on a syntax error.
    legacy: Option<(PathBuf, Command)>,
}

impl Tools {
    /// `dotnet csharpier` when the project's tool manifest lists it (`local`: that version),
    /// else the installed global tool.
    pub fn csharpier_command(&self, file: &Path, local: Option<&str>) -> IdeResult<CSharpierCommand> {
        let base = || -> IdeResult<Command> {
            let mut command = match local {
                Some(_) => {
                    let dotnet = self.which("dotnet").ok_or_else(|| {
                        IdeError::unavailable("CSharpier: the .NET SDK is not installed").with_tool("csharpier")
                    })?;
                    let mut command = self.command(dotnet);
                    command.arg("csharpier");
                    command
                }
                None => self.formatter_command("csharpier", file, None)?,
            };
            // A first-run banner on stdout would end up in the file.
            command.env("DOTNET_NOLOGO", "1");
            // `dotnet` finds the tool manifest from the working directory.
            if let Some(dir) = file.parent() {
                command.current_dir(dir);
            }
            Ok(command)
        };
        let mut command = base()?;
        // 0.x has no `format --stdin-path`; its pipe protocol applies the path's configuration
        // and ignore file.
        let legacy = if local.is_some_and(|version| version.starts_with("0.")) {
            command.arg("--pipe-multiple-files");
            let mut check = base()?;
            check.arg("--write-stdout");
            Some((file.to_path_buf(), check))
        } else {
            command.args(["format", "--stdin-path"]).arg(file);
            None
        };
        Ok(CSharpierCommand { command, legacy })
    }
}

/// The formatted `text`; empty for a file CSharpier ignores (`.csharpierignore`, generated code).
pub fn run_csharpier(csharpier: CSharpierCommand, text: &str, cancel: &CancellationToken) -> IdeResult<String> {
    let CSharpierCommand { command, legacy } = csharpier;
    let Some((file, check)) = legacy else {
        return run("csharpier", command, text, cancel);
    };
    // `path\u{3}text\u{3}` in, the formatted text and `\u{3}` out.
    let input = format!("{}\u{3}{text}\u{3}", file.display());
    let output = run("csharpier", command, &input, cancel)?;
    let formatted = output.trim_end_matches('\u{3}');
    if formatted.is_empty() {
        // Ignored, or a syntax error the pipe reports with exit code 0.
        run("csharpier", check, text, cancel)?;
    }
    Ok(formatted.to_owned())
}

/// `dprint editor-info`: the plugins of the configuration dprint finds. The first run downloads
/// them, hence the longer timeout.
pub fn dprint_editor_info(mut command: Command) -> IdeResult<String> {
    command.arg("editor-info");
    crate::process::run_input(&mut command, "", Duration::from_secs(120), &Default::default())
        .map_err(|e| e.with_tool("dprint"))
}

/// Whether a plugin listed by `dprint editor-info` formats `file`, by its extension or file name.
pub fn dprint_covers(editor_info: &str, file: &Path) -> IdeResult<bool> {
    let info: serde_json::Value = serde_json::from_str(editor_info)
        .map_err(|e| IdeError::invalid(format!("dprint: unexpected editor-info output: {e}")).with_tool("dprint"))?;
    let Some(name) = file.file_name().and_then(|n| n.to_str()) else { return Ok(false) };
    let lower = name.to_lowercase();
    fn strings(v: &serde_json::Value) -> impl Iterator<Item = &str> {
        v.as_array().into_iter().flatten().filter_map(|s| s.as_str())
    }
    Ok(info["plugins"].as_array().into_iter().flatten().any(|plugin| {
        strings(&plugin["fileNames"]).any(|n| n == name)
            || strings(&plugin["fileExtensions"])
                .any(|ext| lower.strip_suffix(&ext.to_lowercase()).is_some_and(|rest| rest.ends_with('.')))
    }))
}

pub fn run(tool: &str, mut command: Command, text: &str, cancel: &CancellationToken) -> IdeResult<String> {
    crate::process::run_input(&mut command, text, Duration::from_secs(15), cancel).map_err(|e| e.with_tool(tool))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_formatter_is_structured_but_invalid_custom_path_is_not_an_install_prompt() {
        use ide_core::error::{ErrorData, ErrorKind};
        let dir = tempfile::tempdir().unwrap();
        let tools = Tools::with_paths(dir.path().join("tools"), OsString::new(), crate::platform::Platform::current());
        let file = dir.path().join("file.md");
        let missing = tools.formatter_command("prettier", &file, None).unwrap_err();
        assert_eq!(missing.kind, ErrorKind::NotFound);
        assert_eq!(missing.data, Some(ErrorData::Tool { tool: "prettier".into(), missing: true }));
        let custom = tools.formatter_command("prettier", &file, Some(&dir.path().join("absent-prettier"))).unwrap();
        let failure = run("prettier", custom, "text", &Default::default()).unwrap_err();
        assert_eq!(failure.data, Some(ErrorData::Tool { tool: "prettier".into(), missing: false }));
    }

    #[cfg(unix)]
    #[test]
    fn a_formatter_the_ide_installed_in_its_virtualenv_is_found() {
        let dir = tempfile::tempdir().unwrap();
        let tools = Tools::with_paths(dir.path().join("tools"), OsString::new(), crate::platform::Platform::current());
        let file = dir.path().join("main.py");
        assert!(tools.formatter_command("ruff", &file, None).is_err());
        let bin = dir.path().join("tools/ruff/venv/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("ruff"), "").unwrap();
        let command = tools.formatter_command("ruff", &file, None).unwrap();
        assert_eq!(Path::new(command.get_program()), bin.join("ruff"));
    }

    #[cfg(unix)]
    #[test]
    fn stderr_is_preserved_verbatim_even_when_longer_than_four_thousand_characters() {
        let mut command = Command::new("sh");
        command.args(["-c", "i=0; while [ $i -lt 1000 ]; do printf '错误\\n' >&2; i=$((i+1)); done; exit 1"]);
        let failure = run("prettier", command, "", &Default::default()).unwrap_err();
        assert_eq!(failure.message, "错误\n".repeat(1000));
        assert_eq!(failure.data, Some(ide_core::error::ErrorData::Tool { tool: "prettier".into(), missing: false }));
    }

    #[cfg(windows)]
    #[test]
    fn formatter_failure_decodes_windows_launcher_stderr() {
        use ide_core::output_encoding::console_code_page;
        use std::os::windows::process::CommandExt;

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetACP() -> u32;
        }
        let Some(page @ (437 | 850)) = console_code_page() else {
            return;
        };
        // SAFETY: GetACP reads the system ANSI code page and has no preconditions.
        if page == unsafe { GetACP() } {
            return;
        }
        // Give cmd its own console so chcp only changes this launcher's output.
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        let mut command = Command::new("cmd.exe");
        command
            .creation_flags(CREATE_NEW_CONSOLE)
            .args(["/d", "/c"])
            .raw_arg(format!("chcp {page} >nul && 1>&2 echo café& exit /b 1"));
        let output = command.output().unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert_eq!(output.stderr, b"caf\x82\r\n");

        let failure = run("prettier", command, "", &Default::default()).unwrap_err();
        assert_eq!(failure.message, "café\r\n");
    }

    #[test]
    fn discovers_nearest_package_and_ignore_above_nested_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("packages/web/src")).unwrap();
        std::fs::write(root.join(".prettierignore"), "ignored.md").unwrap();
        std::fs::create_dir_all(root.join("node_modules/prettier")).unwrap();
        std::fs::write(root.join("node_modules/prettier/package.json"), "{}").unwrap();
        let file = root.join("packages/web/src/readme.md");
        assert_eq!(find_up(&file, Path::new(".prettierignore")), Some(root.join(".prettierignore")));
        std::fs::write(root.join("packages/web/.prettierignore"), "src/ignored.md").unwrap();
        assert_eq!(find_up(&file, Path::new(".prettierignore")), Some(root.join("packages/web/.prettierignore")));
        assert_eq!(
            find_up(&file, Path::new("node_modules/prettier/package.json")),
            Some(root.join("node_modules/prettier/package.json"))
        );
    }

    #[test]
    fn arguments_use_stdin_config_precedence_and_only_supported_ranges() {
        for (parser, supports_range) in [
            ("markdown", false),
            ("css", false),
            ("yaml", false),
            ("typescript", true),
            ("graphql", true),
            ("vue", true),
        ] {
            let config = FormatterConfig { tool: "prettier".into(), parser: parser.into(), range: supports_range };
            let range = Some(FormatRange {
                start_offset: 3,
                end_offset: 9,
                start_line: 1,
                start_col: 1,
                end_line: 1,
                end_col: 7,
            });
            let args = arguments("prettier", &config, Path::new("/project with spaces/file.md"), 4, false, range, None);
            let args: Vec<_> = args.iter().map(|a| a.to_string_lossy()).collect();
            assert!(args.windows(2).any(|a| a == ["--config-precedence", "file-override"]));
            assert!(args.windows(2).any(|a| a == ["--stdin-filepath", "/project with spaces/file.md"]));
            assert!(args.windows(2).any(|a| a == ["--tab-width", "4"]));
            assert!(args.windows(2).any(|a| a == ["--use-tabs", "true"]));
            assert_eq!(args.contains(&"--range-start".into()), supports_range);
            assert!(!args.contains(&"--write".into()));
        }
    }

    #[test]
    fn prettier_omits_the_html_parser_for_angular_component_templates() {
        let config = FormatterConfig { tool: "prettier".into(), parser: "html".into(), range: false };
        for file in ["/project/src/app/list.component.html", "/project/src/app/List.COMPONENT.HTML"] {
            let args: Vec<_> = arguments("prettier", &config, Path::new(file), 2, true, None, None)
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            // Prettier infers the `angular` parser from `*.component.html`; don't override it.
            assert!(!args.contains(&"--parser".into()), "{file}: {args:?}");
        }
        for file in ["/project/src/index.html", "/project/src/page.shtml", "/project/src/page.html.tmpl"] {
            let args: Vec<_> = arguments("prettier", &config, Path::new(file), 2, true, None, None)
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(args.windows(2).any(|a| a == ["--parser", "html"]), "{file}: {args:?}");
        }
    }

    #[test]
    fn prettier_leaves_trailing_commas_out_of_json_with_comments() {
        for (parser, none) in [("jsonc", true), ("json", false)] {
            let config = FormatterConfig { tool: "prettier".into(), parser: parser.into(), range: true };
            let args: Vec<_> = arguments("prettier", &config, Path::new("/project/tsconfig.json"), 2, true, None, None)
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert_eq!(args.windows(2).any(|a| a == ["--trailing-comma", "none"]), none, "{parser}: {args:?}");
        }
    }

    #[test]
    fn oxfmt_runs_the_nearest_package_without_prettier_flags() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("node_modules/oxfmt/bin")).unwrap();
        std::fs::write(root.join("node_modules/oxfmt/package.json"), r#"{"bin":{"oxfmt":"bin/oxfmt"}}"#).unwrap();
        std::fs::write(root.join("node_modules/oxfmt/bin/oxfmt"), "").unwrap();
        std::fs::write(root.join(".prettierignore"), "dist").unwrap();
        let file = root.join("packages/web/src/app.ts");
        let path = std::env::var_os("PATH").unwrap_or_default();
        let tools = Tools::with_paths(root.join("tools"), path, crate::platform::Platform::current());

        let command = tools.formatter_command("oxfmt", &file, None).unwrap();
        let program = Path::new(command.get_program()).file_stem().unwrap().to_string_lossy().into_owned();
        assert_eq!(program, "node");
        let script: Vec<_> = command.get_args().collect();
        // Compare components: `package_bin` joins the manifest's `bin` entry
        // (`bin/oxfmt`) onto a platform path, so separators differ on Windows.
        assert_eq!(
            Path::new(&script[0]).components().collect::<Vec<_>>(),
            root.join("node_modules/oxfmt/bin/oxfmt").components().collect::<Vec<_>>()
        );

        let config = FormatterConfig { tool: "prettier".into(), parser: "typescript".into(), range: true };
        let range =
            Some(FormatRange { start_offset: 3, end_offset: 9, start_line: 1, start_col: 1, end_line: 1, end_col: 7 });
        let args = arguments("oxfmt", &config, &file, 4, false, range, None);
        let ignore = root.join(".prettierignore").into_os_string();
        assert_eq!(
            args[..4],
            ["--stdin-filepath".into(), file.clone().into_os_string(), "--ignore-path".into(), ignore]
        );
        assert!(args[4..].chunks(2).all(|pair| pair[0] == "--ignore-path"), "{args:?}");
        assert!(!supports_range("oxfmt", &config));

        let unknown = tools.formatter_command("rust-analyzer", &file, None).unwrap_err();
        assert!(unknown.message.contains("Unknown external formatter"), "{}", unknown.message);
    }

    #[test]
    fn biome_runs_the_nearest_biomejs_package_with_the_file_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let package = root.join("node_modules/@biomejs/biome");
        std::fs::create_dir_all(package.join("bin")).unwrap();
        std::fs::write(package.join("package.json"), r#"{"bin":{"biome":"bin/biome"}}"#).unwrap();
        std::fs::write(package.join("bin/biome"), "").unwrap();
        std::fs::write(root.join(".prettierignore"), "dist").unwrap();
        let file = root.join("packages/web/src/app.ts");
        let path = std::env::var_os("PATH").unwrap_or_default();
        let tools = Tools::with_paths(root.join("tools"), path, crate::platform::Platform::current());

        let command = tools.formatter_command("biome", &file, None).unwrap();
        let program = Path::new(command.get_program()).file_stem().unwrap().to_string_lossy().into_owned();
        assert_eq!(program, "node");
        let script: Vec<_> = command.get_args().collect();
        assert_eq!(
            Path::new(&script[0]).components().collect::<Vec<_>>(),
            package.join("bin/biome").components().collect::<Vec<_>>()
        );

        let config = FormatterConfig { tool: "prettier".into(), parser: "typescript".into(), range: true };
        let range =
            Some(FormatRange { start_offset: 3, end_offset: 9, start_line: 1, start_col: 1, end_line: 1, end_col: 7 });
        let mut stdin_path = OsString::from("--stdin-file-path=");
        stdin_path.push(&file);
        // No Prettier ignore files or indentation: Biome reads its own configuration.
        assert_eq!(arguments("biome", &config, &file, 4, false, range, None), ["format".into(), stdin_path]);
        assert!(!supports_range("biome", &config));
    }

    #[test]
    fn dprint_runs_the_nearest_package_on_stdin_for_what_its_plugins_cover() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("node_modules/dprint")).unwrap();
        std::fs::write(root.join("node_modules/dprint/package.json"), r#"{"bin":"bin.cjs"}"#).unwrap();
        std::fs::write(root.join("node_modules/dprint/bin.cjs"), "").unwrap();
        let file = root.join("packages/web/src/app.ts");
        let path = std::env::var_os("PATH").unwrap_or_default();
        let tools = Tools::with_paths(root.join("tools"), path, crate::platform::Platform::current());
        let command = tools.formatter_command("dprint", &file, None).unwrap();
        assert_eq!(Path::new(command.get_program()).file_stem().unwrap(), "node");

        let config = FormatterConfig { tool: "prettier".into(), parser: "typescript".into(), range: true };
        let range =
            Some(FormatRange { start_offset: 3, end_offset: 9, start_line: 1, start_col: 1, end_line: 1, end_col: 7 });
        assert_eq!(
            arguments("dprint", &config, &file, 4, false, range, None),
            ["fmt".into(), "--stdin".into(), file.clone().into_os_string()]
        );
        assert!(!supports_range("dprint", &config));

        let info = r#"{"schemaVersion":5,"plugins":[
            {"fileExtensions":["ts","tsx","d.mts"],"fileNames":[]},
            {"fileExtensions":["toml"],"fileNames":["Dockerfile"]}]}"#;
        let covers = |name: &str| dprint_covers(info, &root.join(name)).unwrap();
        assert!(covers("src/app.ts") && covers("src/App.TSX") && covers("types/x.d.mts"));
        assert!(covers("Cargo.toml") && covers("Dockerfile"));
        assert!(!covers("README.md") && !covers("main.mts") && !covers("ts") && !covers("dockerfile"));
        assert!(!dprint_covers(r#"{"plugins":[]}"#, &file).unwrap());
        let invalid = dprint_covers("No config file found", &file).unwrap_err();
        assert_eq!(invalid.data, Some(ide_core::error::ErrorData::Tool { tool: "dprint".into(), missing: false }));
    }

    #[test]
    fn pint_needs_its_configuration_and_the_project_binary() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("app/Http")).unwrap();
        let file = root.join("app/Http/Kernel.php");
        assert_eq!(pint(&file, None), None);
        std::fs::write(root.join("pint.json"), "{}").unwrap();
        assert_eq!(pint(&file, None), None, "no vendor/bin/pint");
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::write(root.join("vendor/bin/pint"), "").unwrap();
        let found = pint(&file, None).unwrap();
        assert_eq!(found.bin, root.join("vendor/bin/pint"));
        assert_eq!(found.root, root);
        assert_eq!(found.config, root.join("pint.json"));
        // A configured file wins, and needs no pint.json beside vendor.
        std::fs::remove_file(root.join("pint.json")).unwrap();
        assert_eq!(pint(&file, None), None, "no pint.json");
        assert_eq!(pint(&file, Some(root.join("build/pint.json"))).unwrap().config, root.join("build/pint.json"));
        // The nearest vendor/bin/pint above the file decides where pint.json is read.
        std::fs::write(root.join("pint.json"), "{}").unwrap();
        std::fs::create_dir_all(root.join("packages/billing/vendor/bin")).unwrap();
        std::fs::create_dir_all(root.join("packages/billing/src")).unwrap();
        std::fs::write(root.join("packages/billing/vendor/bin/pint"), "").unwrap();
        let nested = root.join("packages/billing/src/Invoice.php");
        assert_eq!(pint(&nested, None), None, "no pint.json beside packages/billing/vendor");
        std::fs::write(root.join("packages/billing/pint.json"), "{}").unwrap();
        let found = pint(&nested, None).unwrap();
        assert_eq!(found.root, root.join("packages/billing"));
        assert_eq!(found.config, root.join("packages/billing/pint.json"));
    }

    #[test]
    fn pint_fixes_its_target_with_the_configuration_from_the_project_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("shop");
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::write(root.join("pint.json"), "{}").unwrap();
        let tools = Tools::with_paths(dir.path().join("tools"), OsString::new(), crate::platform::Platform::current());
        let found = Pint { bin: root.join("vendor/bin/pint"), root: root.clone(), config: root.join("pint.json") };
        let php = dir.path().join("php");
        let target = dir.path().join("copy/Invoice.php");
        let cache = dir.path().join("copy/pint.cache");
        let command = tools.pint_command(Some(&php), &found, &target, &cache).unwrap();
        assert_eq!(Path::new(command.get_program()), php);
        let mut cache_arg = OsString::from("--cache-file=");
        cache_arg.push(&cache);
        // Inside the project the configuration is relative, so Pint's messages name it briefly.
        // One argument with its value, so a name starting with `-` stays the value.
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [
                root.join("vendor/bin/pint").as_os_str(),
                "--config=pint.json".as_ref(),
                "--no-interaction".as_ref(),
                &cache_arg,
                target.as_os_str(),
            ]
        );
        assert_eq!(command.get_current_dir(), Some(root.as_path()));
        assert!(command.get_envs().any(|(k, v)| k == "XDEBUG_MODE" && v == Some("off".as_ref())));

        let shared = dir.path().join("pint.json");
        std::fs::write(&shared, "{}").unwrap();
        let outside = Pint { config: shared.clone(), ..found.clone() };
        let command = tools.pint_command(Some(&php), &outside, &target, &cache).unwrap();
        let mut config_arg = OsString::from("--config=");
        config_arg.push(&shared);
        assert_eq!(command.get_args().nth(1), Some(config_arg.as_os_str()));
        std::fs::write(root.join("-shop.json"), "{}").unwrap();
        let dashed = Pint { config: root.join("-shop.json"), ..found.clone() };
        let command = tools.pint_command(Some(&php), &dashed, &target, &cache).unwrap();
        assert_eq!(command.get_args().nth(1), Some("--config=-shop.json".as_ref()));

        let missing = tools.pint_command(None, &found, &target, &cache).unwrap_err();
        assert_eq!(missing.kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(missing.message, "Laravel Pint: PHP is not installed");
    }

    #[test]
    fn a_configured_pint_file_that_does_not_exist_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let tools = Tools::with_paths(root.join("tools"), OsString::new(), crate::platform::Platform::current());
        let config = root.join("build/pint.json");
        let found = Pint { bin: root.join("vendor/bin/pint"), root: root.to_path_buf(), config: config.clone() };
        let err = tools
            .pint_command(
                Some(&root.join("php")),
                &found,
                &root.join("copy/Invoice.php"),
                &root.join("copy/pint.cache"),
            )
            .unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(err.message, format!("Laravel Pint: configuration file {} does not exist", config.display()));
    }

    /// What Pint 1.32 prints when it cannot fix a file, as people and as automated tools see it.
    const PINT_PARSE_ERROR: &str = "\n  !\n\n  ────────────────────────── Laravel  \n    FAIL   ......... 1 file, 1 error  \n  ! /tmp/format-copy/Invoice.php Parse error: syntax error, unexpected token \"{\", expecting variable on line 2.  \n\n";
    const PINT_PARSE_ERROR_JSON: &str = r#"{"tool":"pint","result":"fail","errors":[{"path":"\/tmp\/format-copy\/Invoice.php","message":"Parse error: syntax error, unexpected token \"{\", expecting variable on line 2."}]}"#;
    const PINT_INVALID_CONFIG: &str = "\n                                                           \n  The configuration file [pint.json] is not valid JSON.  \n                                                           \n\n";

    #[test]
    fn pint_failures_name_the_error_in_each_output_shape() {
        let copy = "/tmp/format-copy/Invoice.php";
        let parse = "Parse error: syntax error, unexpected token \"{\", expecting variable on line 2.";
        assert_eq!(pint_failure(PINT_PARSE_ERROR, "", copy), parse);
        assert_eq!(pint_failure(PINT_PARSE_ERROR_JSON, "", copy), parse);
        assert_eq!(
            pint_failure(PINT_INVALID_CONFIG, "", copy),
            "The configuration file [pint.json] is not valid JSON."
        );
        let unreadable = "\nIn ConfigurationResolver.php line 409:\n\n  The path \"/tmp/format-copy/Invoice.php\" is not readable.  \n\n";
        assert_eq!(
            pint_failure(unreadable, "", copy),
            "In ConfigurationResolver.php line 409:\nThe path \"Invoice.php\" is not readable."
        );
        assert_eq!(
            pint_failure("", "Could not open input file: vendor/bin/pint\n", copy),
            "Could not open input file: vendor/bin/pint"
        );
        assert_eq!(pint_failure("\n  \n", " \n", copy), "");
    }

    #[test]
    fn pint_failures_name_the_copy_by_its_file_name_whatever_path_pint_prints() {
        // macOS: the temporary folder `/var/…` is `/private/var/…` to Pint.
        let copy = "/var/folders/ab/T/.tmpQ1/Invoice.php";
        let printed = PINT_PARSE_ERROR.replace("/tmp/format-copy/", "/private/var/folders/ab/T/.tmpQ1/");
        let parse = "Parse error: syntax error, unexpected token \"{\", expecting variable on line 2.";
        assert_eq!(pint_failure(&printed, "", copy), parse);
        let unreadable = "\n  The path \"/private/var/folders/ab/T/.tmpQ1/Invoice.php\" is not readable.  \n";
        assert_eq!(pint_failure(unreadable, "", copy), "The path \"Invoice.php\" is not readable.");
        // A file name that is only part of another name stays as it is.
        assert_eq!(
            pint_failure("\n  ShopInvoice.php is not readable.\n", "", copy),
            "ShopInvoice.php is not readable."
        );
    }

    #[test]
    fn pint_failures_read_the_report_line_and_keep_the_text_short() {
        let copy = "/tmp/format-copy/Invoice.php";
        // A PHP notice before the report line.
        let noticed =
            format!("PHP Deprecated:  Creation of dynamic property in Unknown on line 0\n{PINT_PARSE_ERROR_JSON}\n");
        assert_eq!(
            pint_failure(&noticed, "", copy),
            "Parse error: syntax error, unexpected token \"{\", expecting variable on line 2."
        );
        let long: String = (1..=40).map(|n| format!("  Trace line {n}\n")).collect();
        assert_eq!(pint_failure(&long, "", copy).lines().count(), 5);
        assert_eq!(pint_failure("", &long, copy).lines().count(), 5);
    }

    #[cfg(unix)]
    #[test]
    fn pint_reports_what_it_prints_on_stdout_when_it_fails() {
        let dir = tempfile::tempdir().unwrap();
        let copy = "/tmp/format-copy/Invoice.php";
        let run = |stdout: &str, code: u8| {
            let out = dir.path().join("stdout");
            std::fs::write(&out, stdout).unwrap();
            let mut command = Command::new("sh");
            command.arg("-c").arg(format!("cat '{}'; exit {code}", out.display()));
            run_pint(command, copy, &Default::default())
        };
        let err = run(PINT_PARSE_ERROR, 1).unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(
            err.message,
            "Laravel Pint: Parse error: syntax error, unexpected token \"{\", expecting variable on line 2."
        );
        let err = run(PINT_PARSE_ERROR_JSON, 1).unwrap_err();
        assert!(err.message.starts_with("Laravel Pint: Parse error: "), "{}", err.message);
        let err = run(PINT_INVALID_CONFIG, 1).unwrap_err();
        assert_eq!(err.message, "Laravel Pint: The configuration file [pint.json] is not valid JSON.");
        let err = run("", 1).unwrap_err();
        assert!(err.message.starts_with("Laravel Pint: ") && err.message.contains("exit"), "{}", err.message);
        // A fixed file: Pint's summary is not an error.
        run("\n  ✓\n", 0).unwrap();
    }

    #[test]
    fn ruff_formats_stdin_and_uses_its_config_and_range_flags() {
        let config = FormatterConfig { tool: "ruff".into(), parser: "python".into(), range: true };
        let file = Path::new("/project with spaces/src/example.py");
        let range = Some(FormatRange {
            start_offset: 10,
            end_offset: 20,
            start_line: 2,
            start_col: 5,
            end_line: 4,
            end_col: 1,
        });
        let config_file = Path::new("/shared/config/ruff.toml");
        let args: Vec<_> = arguments("ruff", &config, file, 4, true, range, Some(config_file))
            .into_iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "format",
                "--config",
                "/shared/config/ruff.toml",
                "--stdin-filename",
                "/project with spaces/src/example.py",
                "-",
                "--range",
                "2:5-4:1",
            ]
        );
        assert!(supports_range("ruff", &config));
        assert!(!args.iter().any(|arg| arg == "--stdin-filepath"));
    }

    #[test]
    fn python_style_becomes_ruff_overrides_or_blacks_line_length() {
        let config = FormatterConfig { tool: "ruff".into(), parser: "python".into(), range: true };
        let file = Path::new("/project/main.py");
        let style = PythonStyle { line_length: Some(100), indent_width: Some(2), use_tabs: Some(true) };
        let args = |tool: &str, style| -> Vec<String> {
            with_python_style(tool, arguments(tool, &config, file, 4, true, None, None), style)
                .into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(
            args("ruff", style)[..7],
            [
                "format",
                "--config",
                "line-length=100",
                "--config",
                "indent-width=2",
                "--config",
                "format.indent-style=\"tab\""
            ]
        );
        assert_eq!(args("black", style)[..3], ["--line-length", "100", "--quiet"]);
        assert_eq!(args("ruff", PythonStyle::default())[1], "--stdin-filename");
        assert_eq!(args("black", PythonStyle { use_tabs: Some(true), ..Default::default() })[0], "--quiet");
    }

    #[test]
    fn black_formats_stdin_with_inclusive_line_ranges() {
        let config = FormatterConfig { tool: "ruff".into(), parser: "python".into(), range: true };
        let file = Path::new("/project/src/example.py");
        let args = |range| -> Vec<String> {
            arguments("black", &config, file, 4, true, range, None)
                .into_iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(args(None), ["--quiet", "--stdin-filename", "/project/src/example.py", "-"]);
        let range = |end_line, end_col| {
            Some(FormatRange { start_offset: 0, end_offset: 0, start_line: 2, start_col: 1, end_line, end_col })
        };
        assert_eq!(args(range(4, 1))[3..], ["--line-ranges", "2-3", "-"]);
        assert_eq!(args(range(4, 6))[3..], ["--line-ranges", "2-4", "-"]);
        assert_eq!(args(range(2, 1))[3..], ["--line-ranges", "2-2", "-"]);
        assert!(supports_range("black", &config));
    }

    #[test]
    fn ruff_applies_only_safe_fixes_to_stdin_with_the_project_config() {
        let file = Path::new("/project with spaces/src/example.py");
        let args = |config: Option<&Path>| -> Vec<String> {
            ruff_safe_fix_arguments(file, config).into_iter().map(|a| a.to_string_lossy().into_owned()).collect()
        };
        assert_eq!(
            args(None),
            ["check", "--fix-only", "--force-exclude", "--stdin-filename", "/project with spaces/src/example.py", "-"]
        );
        assert_eq!(
            args(Some(Path::new("/shared/ruff.toml"))),
            [
                "check",
                "--fix-only",
                "--force-exclude",
                "--config",
                "/shared/ruff.toml",
                "--stdin-filename",
                "/project with spaces/src/example.py",
                "-"
            ]
        );
        assert!(args(None).contains(&"--force-exclude".into()));
        assert!(!args(None).contains(&"--unsafe-fixes".into()));
        assert!(!args(None).contains(&"format".into()));
    }

    #[test]
    fn ruff_organizes_imports_of_stdin_without_failing_on_what_it_cannot_fix() {
        let file = Path::new("/project/src/example.py");
        let args = |config: Option<&Path>| -> Vec<String> {
            ruff_organize_imports_arguments(file, config)
                .into_iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(
            args(None),
            [
                "check",
                "--extend-select",
                "I",
                "--fixable",
                "I,F401",
                "--fix",
                "--exit-zero",
                "--quiet",
                "--stdin-filename",
                "/project/src/example.py",
                "-"
            ]
        );
        assert_eq!(args(Some(Path::new("/shared/ruff.toml")))[8..10], ["--config", "/shared/ruff.toml"]);
    }
}
