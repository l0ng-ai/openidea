//! Select the document's formatting provider before executing it on this host.

use crate::Host;
use ide_core::event::NotifyLevel;
use ide_core::settings::{
    BIOME_LANGUAGES, ExternalFormatter, LanguagesSettings, PhpFormatterChoice, PhpSettings, Settings,
};
use ide_core::{
    CancellationToken, ChangeSet, DocId, FileEdit, IdeError, IdeEvent, IdeResult, IpcPath, LanguageId, Pos, Range,
    ServerId, TextEdit,
};
use ide_language::{LanguageConfig, PhpAlignment, Syntax};
use ide_lsp::types::{CodeAction, FormatOptions};
use ide_tools::{Tools, formatter};
use std::path::{Path, PathBuf};

const OXFMT_CONFIGS: [&str; 4] = [".oxfmtrc.json", ".oxfmtrc.jsonc", "oxfmt.config.ts", "oxfmt.config.mts"];
/// A Biome configuration, or Biome installed as a project dependency (it then uses its defaults).
const BIOME_MARKERS: [&str; 3] = ["biome.json", "biome.jsonc", "node_modules/@biomejs/biome/package.json"];

/// dprint's configuration files, and dprint installed as a project dependency.
const DPRINT_MARKERS: [&str; 5] =
    ["dprint.json", ".dprint.json", "dprint.jsonc", ".dprint.jsonc", "node_modules/dprint/package.json"];

/// CSharpier's configuration and ignore files.
const CSHARPIER_CONFIGS: [&str; 5] =
    [".csharpierrc", ".csharpierrc.json", ".csharpierrc.yaml", ".csharpierrc.yml", ".csharpierignore"];

/// The version of CSharpier in the `dotnet` tool manifest that applies to `file`: the nearest one
/// in the project that lists it, up to a manifest marked `isRoot` (as `dotnet` searches).
fn local_csharpier(file: &Path, root: &Path) -> Option<String> {
    for dir in file.parent()?.ancestors().take_while(|dir| dir.starts_with(root)) {
        let mut is_root = false;
        // .NET 10's `dotnet new tool-manifest` writes the second location.
        for manifest in [dir.join(".config").join("dotnet-tools.json"), dir.join("dotnet-tools.json")] {
            let Some(json) = std::fs::read_to_string(manifest).ok().and_then(|text| {
                let text = text.trim_start_matches('\u{feff}');
                serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(text)).ok()
            }) else {
                continue;
            };
            let tool = json["tools"].as_object().and_then(|tools| {
                tools.iter().find(|(name, _)| name.eq_ignore_ascii_case("csharpier")).map(|(_, tool)| tool)
            });
            if let Some(tool) = tool {
                return Some(tool["version"].as_str().unwrap_or_default().to_owned());
            }
            is_root |= json["isRoot"] == serde_json::Value::Bool(true);
        }
        if is_root {
            break;
        }
    }
    None
}

/// CSharpier for a `.cs` file of a project that uses it. `None` keeps the language server: another
/// language, a project without CSharpier, or only its configuration with no CSharpier installed.
fn csharpier_for(tools: &Tools, file: &Path, root: &Path) -> Option<IdeResult<formatter::CSharpierCommand>> {
    if !file.extension().is_some_and(|e| e.eq_ignore_ascii_case("cs")) {
        return None;
    }
    let local = local_csharpier(file, root);
    if local.is_none() && find_in_project(file, root, &CSHARPIER_CONFIGS).is_none() {
        return None;
    }
    match tools.csharpier_command(file, local.as_deref()) {
        Err(_) if local.is_none() => None,
        command => Some(command),
    }
}

/// The nearest of `names` in `file`'s folder or above, up to the project `root` (none outside it).
fn find_in_project(file: &Path, root: &Path, names: &[&str]) -> Option<PathBuf> {
    file.parent()?
        .ancestors()
        .take_while(|dir| dir.starts_with(root))
        .find_map(|dir| names.iter().map(|name| dir.join(name)).find(|p| p.is_file()))
}

fn dprint_project(file: &Path, root: &Path) -> bool {
    find_in_project(file, root, &DPRINT_MARKERS).is_some()
}

/// `dprint editor-info` results by configuration file (the project root without one) and the
/// configuration's modification time. Failures are kept too: an offline plugin download would
/// otherwise time out again on every format.
// ponytail: `extends` files and a configuration outside the project are not watched; editing one needs a change of the project's file (or a restart).
type EditorInfo = (Option<std::time::SystemTime>, IdeResult<String>);
static DPRINT_EDITOR_INFO: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<PathBuf, EditorInfo>>> =
    std::sync::LazyLock::new(Default::default);

/// Whether the dprint configuration found for `file` (from its folder, as dprint finds it) has a
/// plugin for it. `retry` runs `editor-info` again after a remembered failure.
fn dprint_covers(tools: &Tools, custom: Option<&Path>, file: &Path, root: &Path, retry: bool) -> IdeResult<bool> {
    let dir = file.parent().ok_or_else(|| IdeError::invalid("dprint: file has no directory"))?;
    let config = find_in_project(file, root, &DPRINT_MARKERS[..4]);
    let modified = config.as_ref().and_then(|c| std::fs::metadata(c).and_then(|m| m.modified()).ok());
    let key = config.unwrap_or_else(|| root.to_path_buf());
    let cached = {
        let cache = DPRINT_EDITOR_INFO.lock().unwrap_or_else(|e| e.into_inner());
        cache.get(&key).filter(|(at, info)| *at == modified && !(retry && info.is_err())).map(|(_, info)| info.clone())
    };
    let info = cached.unwrap_or_else(|| {
        let info = tools.formatter_command("dprint", file, custom).and_then(|mut command| {
            command.current_dir(dir);
            formatter::dprint_editor_info(command)
        });
        DPRINT_EDITOR_INFO.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (modified, info.clone()));
        info
    })?;
    formatter::dprint_covers(&info, file)
}

/// Reformat Code uses Biome below a Biome configuration or installation, unless the nearest
/// configuration turns its formatter off (Biome lints, another tool formats).
fn biome_formats(file: &Path) -> bool {
    let config = ["biome.json", "biome.jsonc"]
        .iter()
        .filter_map(|name| formatter::find_up(file, Path::new(name)))
        .max_by_key(|path| path.components().count());
    match config {
        Some(config) => !std::fs::read_to_string(&config)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(&text)).ok())
            .is_some_and(|v| v.pointer("/formatter/enabled") == Some(&serde_json::Value::Bool(false))),
        None => BIOME_MARKERS.iter().any(|name| formatter::find_up(file, Path::new(name)).is_some()),
    }
}

const PRETTIER_CONFIGS: [&str; 18] = [
    ".prettierrc",
    ".prettierrc.json",
    ".prettierrc.json5",
    ".prettierrc.yaml",
    ".prettierrc.yml",
    ".prettierrc.toml",
    ".prettierrc.js",
    ".prettierrc.cjs",
    ".prettierrc.mjs",
    ".prettierrc.ts",
    ".prettierrc.cts",
    ".prettierrc.mts",
    "prettier.config.js",
    "prettier.config.cjs",
    "prettier.config.mjs",
    "prettier.config.ts",
    "prettier.config.cts",
    "prettier.config.mts",
];

/// A Prettier configuration applies to `file`: a configuration file or a `prettier` key in a
/// `package.json` above it.
fn prettier_configured(file: &Path) -> bool {
    PRETTIER_CONFIGS.iter().any(|name| formatter::find_up(file, Path::new(name)).is_some())
        || file.ancestors().skip(1).any(|dir| {
            std::fs::read_to_string(dir.join("package.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                .is_some_and(|v| v.get("prettier").is_some())
        })
}

/// The languages whose server formats in the IDE's code style (`ts_code_style`).
const CODE_STYLE_LANGUAGES: [&str; 4] = ["javascript", "javascriptreact", "typescript", "typescriptreact"];

/// In Automatic mode, the project's own configuration of `tool` wins over the TypeScript server,
/// whose output follows the IDE's code style. Not before the tool is installed (`resolves`): a fresh
/// clone keeps formatting with the server until `npm install`.
fn project_takes_over(tool: ExternalFormatter, language: &str, file: &Path, resolves: impl FnOnce() -> bool) -> bool {
    CODE_STYLE_LANGUAGES.contains(&language) && project_configured(tool, file) && resolves()
}

/// Format on save runs the external tool: its own setting, or the editor's when the tool takes over
/// from the language server (Black, dprint, or a project configuration), so saving keeps formatting.
fn runs_on_save(tool: ExternalFormatter, run_on_save: bool, takes_over: bool, format_on_save: bool) -> bool {
    run_on_save
        || ((matches!(tool, ExternalFormatter::Black | ExternalFormatter::Dprint) || takes_over) && format_on_save)
}

/// On save, the language server formats in place of the external tool selected for the file (if
/// any): Format on save runs it, as does that tool's own Run on save. Without a replaced tool it
/// follows Format on save only.
fn lsp_runs_on_save(replaced: Option<ExternalFormatter>, settings: &LanguagesSettings, format_on_save: bool) -> bool {
    match replaced {
        // The server now formats in the tool's place, so Format on save keeps running.
        Some(tool) => runs_on_save(tool, settings.formatter(tool).run_on_save, true, format_on_save),
        None => format_on_save,
    }
}

/// The project configures `tool`. Every formatter needs an arm. dprint is chosen before this check
/// (`dprint_project`), so it never reaches it.
fn project_configured(tool: ExternalFormatter, file: &Path) -> bool {
    match tool {
        ExternalFormatter::Prettier => prettier_configured(file),
        ExternalFormatter::Oxfmt => {
            OXFMT_CONFIGS.iter().any(|name| formatter::find_up(file, Path::new(name)).is_some())
        }
        ExternalFormatter::Biome => biome_formats(file),
        ExternalFormatter::Ruff | ExternalFormatter::Black | ExternalFormatter::Dprint => false,
    }
}

/// The `pyproject.toml` Black reads for `file`, in the project root Black finds: the nearest folder
/// with `.git`, `.hg`, or a `pyproject.toml` that has `[tool.black]` (one without it is skipped).
/// `None` when that root has no `pyproject.toml`: Black then reads the user's configuration.
fn black_pyproject(file: &Path) -> Option<PathBuf> {
    let mut dirs = file.parent()?.ancestors();
    let root = dirs
        .find(|d| {
            d.join(".git").exists()
                || d.join(".hg").is_dir()
                || ide_sdk::apply::toml_has_table(&d.join("pyproject.toml"), "tool.black")
        })
        .or_else(|| file.parent()?.ancestors().last())?;
    Some(root.join("pyproject.toml")).filter(|p| p.is_file())
}

/// Black formats files whose project configures it (`[tool.black]`).
fn black_configured(file: &Path) -> bool {
    black_pyproject(file).is_some_and(|p| ide_sdk::apply::toml_has_table(&p, "tool.black"))
}

/// The single user configuration directory the formatter searches.
fn user_config_dir(tool: &str, cwd: &Path) -> Option<PathBuf> {
    if cfg!(windows) {
        return if tool == "black" { dirs::home_dir() } else { dirs::config_dir() };
    }
    let xdg = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    xdg_user_config_dir(tool, cwd, xdg.as_deref(), dirs::home_dir().as_deref())
}

fn xdg_user_config_dir(tool: &str, cwd: &Path, xdg: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = xdg.filter(|dir| tool == "black" || dir.is_absolute()) {
        if let Ok(relative) = dir.strip_prefix("~") {
            return home.map(|home| home.join(relative));
        }
        return Some(cwd.join(dir));
    }
    home.map(|home| home.join(".config"))
}

fn user_configured(tool: &str, dir: Option<&Path>) -> bool {
    let Some(dir) = dir else { return false };
    let names: &[&str] = match tool {
        "ruff" => &["ruff/.ruff.toml", "ruff/ruff.toml", "ruff/pyproject.toml"],
        "black" if cfg!(windows) => &[".black"],
        "black" => &["black"],
        _ => &[],
    };
    names.iter().any(|name| dir.join(name).is_file())
}

/// Whether Ruff finds a configuration of the project for `file`: `ruff.toml`, `.ruff.toml` or a
/// `pyproject.toml` with `[tool.ruff]` in its folder or above.
fn ruff_project_configured(file: &Path) -> bool {
    file.parent().into_iter().flat_map(Path::ancestors).any(|dir| {
        dir.join("ruff.toml").is_file()
            || dir.join(".ruff.toml").is_file()
            || ide_sdk::apply::toml_has_table(&dir.join("pyproject.toml"), "tool.ruff")
    })
}

/// The indentation and line length for `tool`, unless a configuration of the project or the user
/// decides them (or the Ruff configuration directory is set): the file's `.editorconfig`, then
/// what was set on the Code Style › Python page, as the editor indents.
fn python_style_for(
    tool: &str,
    file: &Path,
    configured: bool,
    settings: &Settings,
    editorconfig: Option<&ide_workspace::editorconfig::EditorConfigProps>,
    user_dir: Option<&Path>,
) -> formatter::PythonStyle {
    let has_config = configured
        || match tool {
            "ruff" => ruff_project_configured(file) || user_configured("ruff", user_dir),
            // Black reads the user's configuration only when its project root has no pyproject.toml.
            "black" => match black_pyproject(file) {
                Some(pyproject) => ide_sdk::apply::toml_has_table(&pyproject, "tool.black"),
                None => user_configured("black", user_dir),
            },
            _ => true,
        };
    if has_config {
        return formatter::PythonStyle::default();
    }
    // Only what was set: the global hard wrap (120) is not Ruff's or Black's default (88).
    let page = settings.editor.code_style.languages.get("python");
    let ec = editorconfig;
    formatter::PythonStyle {
        line_length: ec.and_then(|e| e.max_line_length).or(page.and_then(|s| s.hard_wrap_at)),
        indent_width: ec.and_then(|e| e.indent_size.or(e.tab_width)).or(page.and_then(|s| s.indent.or(s.tab_size))),
        use_tabs: ec
            .and_then(|e| e.indent_style)
            .map(|style| style == ide_workspace::editorconfig::IndentStyle::Tab)
            .or(page.and_then(|s| s.use_tab)),
    }
}

/// `tool` installed in the environment of the interpreter nearest to `near` (`svc/.venv/bin/ruff` or
/// `svc/.venv/bin/black`), or in `Scripts` for conda and pixi environments on Windows.
fn interpreter_tool(root: &Path, near: Option<&Path>, settings: &Settings, tool: &str) -> Option<PathBuf> {
    let python = ide_sdk::apply::python_interpreter_near(root, near, settings)?;
    let dir = python.parent()?;
    let exe = if cfg!(windows) { format!("{tool}.exe") } else { tool.to_owned() };
    [dir.join(&exe), dir.join("Scripts").join(&exe)].into_iter().find(|p| p.is_file())
}

/// Formatters print nothing for a file their configuration excludes (Black's `force-exclude`):
/// that output must not replace the file.
fn excluded_output(text: &str, formatted: &str) -> bool {
    formatted.is_empty() && !text.trim().is_empty()
}

fn supports_external_format(language: &LanguageConfig, tool: ExternalFormatter) -> bool {
    match language.formatter.as_ref().map(|f| f.tool.as_str()) {
        Some("prettier") if tool == ExternalFormatter::Biome => BIOME_LANGUAGES.contains(&language.id.as_str()),
        Some("prettier") => matches!(tool, ExternalFormatter::Prettier | ExternalFormatter::Oxfmt),
        Some("ruff") => matches!(tool, ExternalFormatter::Ruff | ExternalFormatter::Black),
        _ => false,
    }
}

/// The entry of the formatters' language lists that covers `language`. MDX was part of Markdown
/// and follows its entry, so lists saved before it had its own language keep formatting it.
fn formatter_language(language: &str) -> &str {
    if language == "mdx" { "markdown" } else { language }
}

/// The external formatter of a file, for a language with an external formatter.
/// `forced` names the tool (Reformat with Prettier, oxfmt, Biome, Ruff, or Black). Ruff is
/// the base formatter for Python, replaced by Black when configured or selected; Biome,
/// then oxfmt, can replace Prettier for their
/// languages when configured or selected. A tool that cannot format the language is
/// rejected even when explicitly requested.
fn external_tool(
    forced: Option<ExternalFormatter>,
    language: Option<&LanguageConfig>,
    file: &Path,
    settings: &LanguagesSettings,
) -> IdeResult<Option<ExternalFormatter>> {
    use ExternalFormatter::{Biome, Black, Oxfmt, Prettier, Ruff};
    let Some(language) = language.filter(|l| l.formatter.is_some()) else {
        return match forced {
            Some(tool) => Err(IdeError::invalid(format!(
                "{} cannot format {} files",
                formatter::display_name(tool.name()),
                language.map_or("these", |l| l.name.as_str())
            ))),
            None => Ok(None),
        };
    };
    if let Some(tool) = forced {
        return if supports_external_format(language, tool) {
            Ok(Some(tool))
        } else {
            Err(IdeError::invalid(format!(
                "{} cannot format {} files",
                formatter::display_name(tool.name()),
                language.name
            )))
        };
    }
    let id = formatter_language(language.id.as_str());
    let enabled = |tool| settings.formatter(tool).languages.iter().any(|l| l == id);
    if language.formatter.as_ref().is_some_and(|f| f.tool == "ruff") {
        let black = enabled(Black).then_some(Black);
        let ruff = enabled(Ruff).then_some(Ruff);
        // An explicit selection on either page wins over the other tool's configuration
        // probe: Ruff chosen on its page formats even below a [tool.black] pyproject,
        // Black chosen on its page formats without one. A tool whose languages opt the
        // language out stays out. Automatic keeps the probe: a project with [tool.black]
        // wants Black; both pages explicit falls back to that answer.
        return Ok(if settings.black.prefer {
            black.or(ruff)
        } else if settings.ruff.prefer {
            ruff
        } else if black.is_some() && black_configured(file) {
            black
        } else {
            ruff
        });
    }
    let found = |names: &[&str]| names.iter().any(|name| formatter::find_up(file, Path::new(name)).is_some());
    let biome = enabled(Biome) && supports_external_format(language, Biome);
    Ok(if biome && (settings.biome.prefer || biome_formats(file)) {
        Some(Biome)
    } else if enabled(Oxfmt) && (settings.oxfmt.prefer || found(&OXFMT_CONFIGS)) {
        Some(Oxfmt)
    } else {
        enabled(Prettier).then_some(Prettier)
    })
}

fn codepoint_col(line: &str, utf16_col: u32) -> u32 {
    let mut units = 0;
    for (index, ch) in line.chars().enumerate() {
        if units >= utf16_col {
            return index as u32;
        }
        units += ch.len_utf16() as u32;
    }
    line.chars().count() as u32
}

fn format_range(text: &ide_text::Document, range: Range) -> formatter::FormatRange {
    let position = |pos: Pos| {
        let line = text.line(pos.line).unwrap_or_default();
        (pos.line + 1, codepoint_col(&line, pos.col) + 1)
    };
    let (start_line, start_col) = position(range.start);
    let (end_line, end_col) = position(range.end);
    formatter::FormatRange {
        start_offset: text.pos_to_offset(range.start),
        end_offset: text.pos_to_offset(range.end),
        start_line,
        start_col,
        end_line,
        end_col,
    }
}

/// The PHP formatter Reformat Code runs instead of the language server.
#[derive(Debug)]
enum PhpFormatter {
    CsFixer(formatter::PhpCsFixer),
    Pint(formatter::Pint),
}

impl PhpFormatter {
    fn name(&self) -> &'static str {
        match self {
            Self::CsFixer(_) => "PHP-CS-Fixer",
            Self::Pint(_) => "Laravel Pint",
        }
    }
}

/// The PHP formatter Settings › PHP chooses for `path`. PHP-CS-Fixer takes `.php` files (Blade
/// templates too) of a project with its configuration and `vendor/bin/php-cs-fixer`, Laravel Pint
/// PHP files of one with `vendor/bin/pint` and its configuration; `Auto` prefers PHP-CS-Fixer.
/// `Auto` takes Pint only when the configuration it would use is a file: the one set in the
/// settings, else `pint.json` beside `vendor`. A configured file that does not exist leaves Pint
/// not set up, with no fallback to `pint.json`; chosen explicitly, Pint names the missing file
/// when it runs. `None` leaves the file to the next formatter; an error when the chosen tool takes
/// the file but the project does not set it up.
fn php_formatter(
    path: &Path,
    language: &LanguageId,
    root: &Path,
    php: &PhpSettings,
) -> IdeResult<Option<PhpFormatter>> {
    let takes_cs_fixer = path.extension().is_some_and(|e| e == "php");
    let takes_pint = language.as_str() == "php";
    let cs_fixer = || takes_cs_fixer.then(|| formatter::php_cs_fixer(path)).flatten().map(PhpFormatter::CsFixer);
    let pint = || {
        let configured = || ide_sdk::apply::setting_path(root, &php.pint_config);
        takes_pint.then(|| formatter::pint(path, configured())).flatten()
    };
    let not_set_up = |name: &str, binary: &str, configuration: &str| {
        IdeError::invalid(format!(
            "{name} is selected to reformat PHP files, but the project has no {binary} or no {configuration}"
        ))
    };
    Ok(match php.formatter {
        PhpFormatterChoice::Auto => {
            cs_fixer().or_else(|| pint().filter(|pint| pint.config_argument().is_ok()).map(PhpFormatter::Pint))
        }
        PhpFormatterChoice::PhpCsFixer if takes_cs_fixer => Some(
            cs_fixer()
                .ok_or_else(|| not_set_up("PHP-CS-Fixer", "vendor/bin/php-cs-fixer", ".php-cs-fixer(.dist).php"))?,
        ),
        PhpFormatterChoice::Pint if takes_pint => Some(PhpFormatter::Pint(pint().ok_or_else(|| {
            let configuration = match php.pint_config.trim() {
                "" => "pint.json",
                configured => configured,
            };
            not_set_up("Laravel Pint", "vendor/bin/pint", configuration)
        })?)),
        PhpFormatterChoice::PhpCsFixer | PhpFormatterChoice::Pint | PhpFormatterChoice::LanguageServer => None,
    })
}

/// The edits a PHP formatter makes to the unsaved text: it fixes a temporary copy with the file's
/// name (from stdin it doesn't fix anything), so the file on disk stays as it is. `fix` runs the
/// formatter on the copy, given the copy's folder and name.
fn copy_edits(
    tool: &str,
    path: &Path,
    unsaved: &str,
    fix: impl FnOnce(&Path, &std::ffi::OsStr) -> IdeResult<()>,
) -> IdeResult<Vec<TextEdit>> {
    let name = path.file_name().ok_or_else(|| IdeError::invalid(format!("{tool}: file has no name")))?;
    let dir = tempfile::tempdir()?;
    // The tools name the copy by its real path (on macOS `/var/…` is `/private/var/…`).
    let folder = ide_core::canonicalize(dir.path())?;
    let copy = folder.join(name);
    std::fs::write(&copy, unsaved)?;
    fix(&folder, name)?;
    fixed_edits(unsaved, &std::fs::read_to_string(&copy)?)
}

/// The edits PHP-CS-Fixer makes to the unsaved text, through [`copy_edits`].
fn php_cs_fixer_edits(
    tools: &Tools,
    php: Option<&Path>,
    fixer: &formatter::PhpCsFixer,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    copy_edits("PHP-CS-Fixer", path, unsaved, |dir, name| {
        formatter::run_php_cs_fixer(tools.php_cs_fixer_command(php, fixer, &dir.join(name))?, &Default::default())
            .map(drop)
    })
}

/// Where a container finds the copy PHP-CS-Fixer fixes.
const PHP_CS_FIXER_COPY: &str = "/openidea-php-cs-fixer";

/// [`php_cs_fixer_edits`] with the PHP of `target`, the container or WSL run target PHP runs in:
/// for a container the folder of the copy is mounted for this run; for WSL it is read through its
/// Linux path. The configuration and `vendor` are in the project.
fn php_cs_fixer_container_edits(
    data_dir: &Path,
    root: &Path,
    target: &ide_core::remote_settings::RunTarget,
    fixer: &formatter::PhpCsFixer,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    copy_edits("PHP-CS-Fixer", path, unsaved, |dir, name| {
        let php = crate::ops::run::container::PhpSandbox::open(data_dir, root, target)?;
        let (copy_dir, volumes) = php.temp_dir(dir, PHP_CS_FIXER_COPY)?;
        let args = [
            php.path(&fixer.bin)?,
            "fix".into(),
            "--config".into(),
            php.path(&fixer.config)?,
            "--using-cache=no".into(),
            "--no-interaction".into(),
            "--show-progress=none".into(),
            format!("{copy_dir}/{}", name.to_string_lossy()),
        ];
        let cwd = php.path(fixer.config.parent().unwrap_or(root))?;
        let (command, container) = php.command(&cwd, &volumes, &args)?;
        formatter::run_php_cs_fixer(command, &Default::default()).map(drop).inspect_err(|_| {
            // A run that timed out left its container behind.
            if let Some(name) = &container {
                php.remove(name);
            }
        })
    })
}

/// Pint's cache, beside the copy: by default Pint leaves one in the system's temporary folder for
/// every path it formats.
const PINT_CACHE: &str = "pint.cache";

/// The edits Laravel Pint makes to the unsaved text, through [`copy_edits`].
fn pint_edits(
    tools: &Tools,
    php: Option<&Path>,
    pint: &formatter::Pint,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    copy_edits("Laravel Pint", path, unsaved, |dir, name| {
        let copy = dir.join(name);
        let command = tools.pint_command(php, pint, &copy, &dir.join(PINT_CACHE))?;
        formatter::run_pint(command, &copy.to_string_lossy(), &Default::default())
    })
}

/// Where a container finds the copy Laravel Pint fixes.
const PINT_COPY: &str = "/openidea-pint";

/// [`pint_edits`] with the PHP of `target`, the container or WSL run target PHP runs in: for a
/// container the folder of the copy is mounted for this run; for WSL it is read through its Linux
/// path. `vendor` and the configuration are in the project.
fn pint_container_edits(
    data_dir: &Path,
    root: &Path,
    target: &ide_core::remote_settings::RunTarget,
    pint: &formatter::Pint,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    copy_edits("Laravel Pint", path, unsaved, |dir, name| {
        let php = crate::ops::run::container::PhpSandbox::open(data_dir, root, target)?;
        let config = pint_container_config(pint, &|file| php.path(file))?;
        let (copy_dir, volumes) = php.temp_dir(dir, PINT_COPY)?;
        let copy = format!("{copy_dir}/{}", name.to_string_lossy());
        let args = [
            php.path(&pint.bin)?,
            format!("--config={config}"),
            "--no-interaction".into(),
            format!("--cache-file={copy_dir}/{PINT_CACHE}"),
            copy.clone(),
        ];
        let cwd = php.path(&pint.root)?;
        let (command, container) = php.command(&cwd, &volumes, &args)?;
        formatter::run_pint(command, &copy, &Default::default()).inspect_err(|_| {
            // A run that timed out left its container behind.
            if let Some(name) = &container {
                php.remove(name);
            }
        })
    })
}

/// Pint's configuration as a container gets it: relative to the folder Pint runs from when it is
/// a plain path inside it, else the container's path of the file (`path`) with `.` and `..`
/// resolved, as the container's path mapping keeps only plain names.
fn pint_container_config(pint: &formatter::Pint, path: &dyn Fn(&Path) -> IdeResult<String>) -> IdeResult<String> {
    let relative = pint.config_argument()?;
    if relative.components().all(|c| matches!(c, std::path::Component::Normal(_))) {
        return Ok(ide_remote::mapping::posix(relative));
    }
    let mut config = PathBuf::new();
    for part in pint.config.components() {
        match part {
            std::path::Component::ParentDir => {
                config.pop();
            }
            std::path::Component::CurDir => {}
            part => config.push(part),
        }
    }
    path(&config)
}

/// The edits that turn `unsaved` into `formatted`.
fn fixed_edits(unsaved: &str, formatted: &str) -> IdeResult<Vec<TextEdit>> {
    let text = ide_text::Document::new(unsaved);
    Ok(text
        .diff(formatted)
        .changes
        .into_iter()
        .map(|c| TextEdit {
            range: Range::new(text.offset_to_pos(c.from), text.offset_to_pos(c.to)),
            new_text: c.insert,
        })
        .collect())
}

/// Above this many edits (e.g. `vscode-json-language-server` emitting one edit per token on a
/// minified file), coalesce them through a line diff: applying tens of thousands of edits to one
/// long line is O(E * L) in CodeMirror and in incremental LSP sync.
const COALESCE_EDITS_THRESHOLD: usize = 256;

/// Some language servers (Vue's, for one) answer Reformat Code with one edit replacing the
/// whole file; applied as is, it moves the caret and the view to the top of the file. Others
/// (`vscode-json-language-server` on minified JSON) answer with tens of thousands of single-line
/// edits. Re-diffing both through `ide_text::Document` produces one edit per changed region.
fn minimal_edits(text: &str, edits: Vec<TextEdit>) -> Vec<TextEdit> {
    if edits.len() <= COALESCE_EDITS_THRESHOLD && !edits.iter().any(|e| e.range.end.line > e.range.start.line) {
        return edits;
    }
    let original = ide_text::Document::new(text);
    let mut formatted = original.clone();
    if formatted.apply_edits(&edits).is_err() {
        return edits;
    }
    original
        .diff(&formatted.text())
        .changes
        .into_iter()
        .map(|c| TextEdit {
            range: Range::new(original.offset_to_pos(c.from), original.offset_to_pos(c.to)),
            new_text: c.insert,
        })
        .collect()
}

/// The edits on the lines of `range`. Some servers (Intelephense, #6055) answer a range request
/// with edits across the whole file; Reformat Code with a selection changes only the selected
/// lines. An edit that reaches past them and keeps its line count is split into one per line.
fn within_lines(text: &str, edits: Vec<TextEdit>, range: Range) -> Vec<TextEdit> {
    let from = Pos::new(range.start.line, 0);
    // A selection ending at a line start leaves that line out.
    let to = if range.end.col == 0 && range.end.line > range.start.line {
        range.end
    } else {
        Pos::new(range.end.line + 1, 0)
    };
    let doc = ide_text::Document::new(text);
    edits
        .into_iter()
        .flat_map(|e| if e.range.start >= from && e.range.end <= to { vec![e] } else { per_line(&doc, e) })
        .filter(|e| e.range.start >= from && e.range.end <= to)
        .collect()
}

/// `edit` as one edit per line when it replaces as many lines as it inserts, else nothing.
fn per_line(doc: &ide_text::Document, edit: TextEdit) -> Vec<TextEdit> {
    let Range { start, end } = edit.range;
    let lines: Vec<&str> = edit.new_text.split('\n').collect();
    if lines.len() as u32 != end.line - start.line + 1 {
        return Vec::new();
    }
    let width = |line: u32| doc.line(line).map_or(0, |l| l.encode_utf16().count() as u32);
    lines
        .into_iter()
        .zip(start.line..=end.line)
        .map(|(new_text, line)| TextEdit {
            range: Range::new(
                Pos::new(line, if line == start.line { start.col } else { 0 }),
                Pos::new(line, if line == end.line { end.col } else { width(line) }),
            ),
            new_text: new_text.to_owned(),
        })
        .filter(|e| doc.slice(doc.pos_to_offset(e.range.start), doc.pos_to_offset(e.range.end)) != e.new_text)
        .collect()
}

pub async fn format(
    host: &Host,
    window: &str,
    doc: DocId,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    // A notebook cell is a document of the language servers only: `documents` holds what the
    // editor opened, so ⌥⌘L in a cell used to answer "document DocId#N is not open".
    let source = match project.documents.snapshot(doc) {
        Ok(snap) => FormatSource {
            path: snap.path,
            language: snap.language,
            text: snap.text,
            doc: Some(doc),
            version: snap.version,
            read_only: snap.read_only,
        },
        Err(e) => match project.lsp.cell_text(doc) {
            Some(cell) => FormatSource {
                path: cell_script_path(&cell.path).into(),
                language: cell.language,
                text: cell.text,
                doc: Some(doc),
                version: cell.version,
                read_only: false,
            },
            None => return Err(e),
        },
    };
    format_source(host, &project, source, range, options).await
}

/// The file name a formatter is given for a cell's text. It only picks the language and the
/// settings: the text arrives on stdin. The notebook's own `.ipynb` would make Ruff parse the
/// cell as notebook JSON instead of Python.
fn cell_script_path(notebook: &Path) -> PathBuf {
    notebook.with_extension("py")
}

/// Format a separate snapshot using the file's language, settings and formatter.
pub async fn format_text(
    host: &Host,
    window: &str,
    path: PathBuf,
    text: String,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("formatting requires a file path"));
    }
    if text.len() as u64 > ide_vfs::LARGE_FILE_THRESHOLD {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let source = FormatSource { path: path.into(), language, text, doc: None, version: 0, read_only: false };
    format_source(host, &project, source, None, options).await
}

/// Ruff safe fixes are independent of the formatter selection, language server and format-on-save setting.
fn ruff_fix_enabled(language: &LanguageId, on_save: bool, settings: &Settings) -> bool {
    language.as_str() == "python" && (!on_save || settings.languages.ruff.fix_on_save)
}

/// Apply `ruff check --fix-only` to the supplied (possibly unsaved) text without writing the file.
fn ruff_fix_edits(
    tools: &Tools,
    settings: &Settings,
    root: &Path,
    path: &Path,
    language: &LanguageId,
    text: &str,
    on_save: bool,
) -> IdeResult<Vec<TextEdit>> {
    if !ruff_fix_enabled(language, on_save, settings) {
        return Ok(Vec::new());
    }
    let config_file = ide_sdk::apply::ruff_configuration(root, &settings.languages.ruff.configuration_directory)?;
    let custom = ide_sdk::apply::setting_path(root, &settings.languages.ruff.path)
        .or_else(|| interpreter_tool(root, path.parent(), settings, "ruff"));
    let mut command = tools.formatter_command("ruff", path, custom.as_deref())?;
    let dir = config_file.as_deref().and_then(Path::parent).or_else(|| path.parent());
    if let Some(dir) = dir {
        command.current_dir(dir);
    }
    command.args(formatter::ruff_safe_fix_arguments(path, config_file.as_deref()));
    let fixed = formatter::run("ruff", command, text, &Default::default())?;
    if excluded_output(text, &fixed) {
        return Ok(Vec::new());
    }
    Ok(diff_edits(&ide_text::Document::new(text), &fixed))
}

async fn ruff_fix_source(
    host: &Host,
    project: &crate::Project,
    snap: &FormatSource,
    on_save: bool,
) -> IdeResult<Vec<TextEdit>> {
    let settings = project.settings.effective();
    if !ruff_fix_enabled(&snap.language, on_save, &settings) {
        return Ok(Vec::new());
    }
    project.require_file_trust(&snap.path)?;
    if snap.read_only {
        return Err(IdeError::invalid("The file is read-only"));
    }
    if let Some(doc) = snap.doc
        && let Some(edits) = ruff_fix_lsp(project, doc, &snap.path, snap.version, &snap.text).await
    {
        return Ok(edits);
    }
    let tools = Tools::new(&host.local_data_dir);
    let root = project.tool_root(&snap.path);
    let path = snap.path.0.clone();
    let language = snap.language.clone();
    let text = snap.text.clone();
    tokio::task::spawn_blocking(move || ruff_fix_edits(&tools, &settings, &root, &path, &language, &text, on_save))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .map_err(|e| e.with_tool("ruff"))
}

const RUFF_SERVER: &str = "ruff";
const RUFF_FIX_ALL: &str = "source.fixAll.ruff";

/// The whole document's range: from `(0, 0)` through the end of its last line.
fn full_range(text: &str) -> Range {
    let doc = ide_text::Document::new(text);
    Range::new(Pos::new(0, 0), doc.offset_to_pos(doc.len_utf16()))
}

/// Ruff's fix-all action (`source.fixAll`, `source.fixAll.ruff`, ...) from a server named `ruff`, if
/// the language server offered one.
fn ruff_fix_action(actions: Vec<CodeAction>, ruff_servers: &[ServerId]) -> Option<CodeAction> {
    actions.into_iter().find(|action| {
        action.kind.as_deref().is_some_and(|k| k == "source.fixAll" || k.starts_with("source.fixAll."))
            && ruff_servers.contains(&action.server)
    })
}

/// The edits of `action` for the current document `text` at `version`, if the whole edit can be
/// applied to it: no preconditions, only edits to this file at this version, and no out-of-bounds
/// ranges. Edits that leave the text as it is are dropped.
fn ruff_fix_edits_from_action(action: &CodeAction, path: &IpcPath, version: u32, text: &str) -> Option<Vec<TextEdit>> {
    let edit = action.edit.as_ref()?;
    if !edit.preconditions.is_empty() {
        return None;
    }
    let doc = ide_text::Document::new(text);
    let in_bounds = |pos: Pos| doc.line(pos.line).is_some_and(|line| pos.col <= line.encode_utf16().count() as u32);
    let mut edits = Vec::new();
    for file in &edit.files {
        let FileEdit::Edit { path: edit_path, edits: file_edits, version: file_version } = file else {
            return None;
        };
        if edit_path != path || file_version.is_some_and(|v| v != version as i32) {
            return None;
        }
        for edit in file_edits {
            if edit.range.start > edit.range.end || !in_bounds(edit.range.start) || !in_bounds(edit.range.end) {
                return None;
            }
            let from = doc.pos_to_offset(edit.range.start);
            let to = doc.pos_to_offset(edit.range.end);
            if doc.slice(from, to) == edit.new_text {
                continue;
            }
            edits.push(edit.clone());
        }
    }
    Some(edits)
}

/// Ruff safe fixes from an already-ready Ruff language server; `None` leaves them to the CLI.
async fn ruff_fix_lsp(
    project: &crate::Project,
    doc: DocId,
    path: &IpcPath,
    version: u32,
    text: &str,
) -> Option<Vec<TextEdit>> {
    let range = full_range(text);
    let actions = match project.lsp.code_actions_now(doc, range, vec![RUFF_FIX_ALL.to_owned()]).await {
        Ok(actions) => actions,
        Err(e) => {
            tracing::debug!("Ruff safe fixes via the language server: {e}");
            return None;
        }
    };
    let ruff_servers: Vec<ServerId> =
        project.lsp.servers().into_iter().filter(|s| s.name == RUFF_SERVER).map(|s| s.id).collect();
    let mut action = ruff_fix_action(actions, &ruff_servers)?;
    if action.disabled_reason.is_some() {
        return None;
    }
    if action.edit.is_none() {
        if action.data.is_none() && action.command.is_none() {
            return None;
        }
        action = match project.lsp.resolve_code_action(doc, action).await {
            Ok(action) => action,
            Err(e) => {
                tracing::debug!("Ruff safe fixes via the language server: {e}");
                return None;
            }
        };
        if action.disabled_reason.is_some() {
            return None;
        }
    }
    ruff_fix_edits_from_action(&action, path, version, text)
}

/// Apply Ruff's safe lint fixes to the current unsaved document.
pub async fn ruff_fix(host: &Host, window: &str, doc: DocId) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    let snap = project.documents.snapshot(doc)?;
    let source = FormatSource {
        path: snap.path,
        language: snap.language,
        text: snap.text,
        doc: Some(doc),
        version: snap.version,
        read_only: snap.read_only,
    };
    ruff_fix_source(host, &project, &source, true).await
}

/// Apply Ruff's safe lint fixes to a separate snapshot using the file's language and Ruff settings.
pub async fn ruff_fix_text(host: &Host, window: &str, path: PathBuf, text: String) -> IdeResult<Vec<TextEdit>> {
    let project = host.project(window)?;
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(IdeError::invalid("Ruff safe fixes require a file path"));
    }
    if text.len() as u64 > ide_vfs::LARGE_FILE_THRESHOLD {
        return Ok(Vec::new());
    }
    let language = project.documents.language_of(&path, text.lines().next()).language;
    let source = FormatSource { path: path.into(), language, text, doc: None, version: 0, read_only: false };
    ruff_fix_source(host, &project, &source, false).await
}

struct FormatSource {
    path: IpcPath,
    language: LanguageId,
    text: String,
    doc: Option<DocId>,
    version: u32,
    read_only: bool,
}

async fn format_source(
    host: &Host,
    project: &crate::Project,
    snap: FormatSource,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    let settings = project.settings.effective();
    let alignment = php_alignment(&settings, &snap.language);
    let original = alignment.any().then(|| (snap.language.clone(), snap.text.clone()));
    let Some(edits) = provider_edits(host, project, snap, settings, range, options).await? else {
        return Ok(Vec::new());
    };
    let Some((language, text)) = original else {
        return Ok(edits);
    };
    let syntax = host.syntax();
    tokio::task::spawn_blocking(move || align_formatted(&syntax, &language, &text, edits, range, alignment))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
}

/// PHP Code Style › Align key-value pairs / Align consecutive assignments (off by default, as in PhpStorm).
fn php_alignment(settings: &Settings, language: &LanguageId) -> PhpAlignment {
    let style = settings.editor.code_style.languages.get(language.as_str());
    PhpAlignment {
        key_value_pairs: style.and_then(|s| s.align_key_value_pairs).unwrap_or(false),
        assignments: style.and_then(|s| s.align_consecutive_assignments).unwrap_or(false),
    }
}

/// The formatter's `edits` to `text` followed by the alignment, as one set of edits to `text`.
/// With a `range`, only its lines (where the formatter left them) are aligned.
fn align_formatted(
    syntax: &Syntax,
    language: &LanguageId,
    text: &str,
    edits: Vec<TextEdit>,
    range: Option<Range>,
    alignment: PhpAlignment,
) -> IdeResult<Vec<TextEdit>> {
    let mut formatted = ide_text::Document::new(text);
    // Edits the editor has to sort out itself (overlapping ones) are passed on unaligned.
    let Ok((changes, _)) = formatted.apply_edits(&edits) else {
        return Ok(edits);
    };
    let lines = range.map(|range| {
        let original = ide_text::Document::new(text);
        let start = formatted.offset_to_pos(map_offset(&changes, original.pos_to_offset(range.start), false));
        let end = formatted.offset_to_pos(map_offset(&changes, original.pos_to_offset(range.end), true));
        let last = if end.col == 0 && end.line > start.line { end.line - 1 } else { end.line };
        (start.line as usize, last as usize)
    });
    let Some(aligned) = syntax.align_php(language, &formatted.text(), lines, alignment) else {
        return Ok(edits);
    };
    let original = ide_text::Document::new(text);
    Ok(original
        .diff(&aligned)
        .changes
        .into_iter()
        .map(|c| TextEdit {
            range: Range::new(original.offset_to_pos(c.from), original.offset_to_pos(c.to)),
            new_text: c.insert,
        })
        .collect())
}

/// Where UTF-16 `offset` of the text before `changes` ends up after them; inside a replaced
/// part, at its start or (`end`) its end.
fn map_offset(changes: &ChangeSet, offset: u32, end: bool) -> u32 {
    let mut shift: i64 = 0;
    for c in &changes.changes {
        let inserted = c.insert.encode_utf16().count() as i64;
        if c.to < offset || (c.to == offset && (c.from < c.to || end)) {
            shift += inserted - i64::from(c.to - c.from);
        } else if c.from < offset {
            return (i64::from(c.from) + shift + if end { inserted } else { 0 }) as u32;
        } else {
            break;
        }
    }
    (i64::from(offset) + shift) as u32
}

/// The edits of the formatter that handles the document; `None` when it doesn't run
/// (formatting on save is off for it).
async fn provider_edits(
    host: &Host,
    project: &crate::Project,
    snap: FormatSource,
    settings: Settings,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Option<Vec<TextEdit>>> {
    // A file edited without a project gets no formatter at all until it is trusted.
    if project.light {
        project.require_file_trust(&snap.path)?;
    }
    let root = project.tool_root(&snap.path);
    let doc = snap.doc;
    if options.lsp_only {
        if options.on_save && !settings.editor.format_on_save {
            return Ok(None);
        }
        if snap.read_only {
            return Err(IdeError::invalid("The file is read-only"));
        }
        let Some(doc) = doc else {
            return Ok(None);
        };
        let edits = project.lsp.format(doc, range, options).await?;
        let text = snap.text;
        return tokio::task::spawn_blocking(move || {
            let edits = minimal_edits(&text, edits);
            Some(match range {
                Some(range) => within_lines(&text, edits, range),
                None => edits,
            })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()));
    }
    let language = project.languages.get(&snap.language);
    if options.tool.is_none()
        && let Some(plugins) = crate::plugins::editor_plugin_host()
    {
        // Only the formatter chosen in Settings: an installed plugin doesn't take over formatting by itself.
        let candidates: Vec<String> = settings
            .languages
            .plugin_formatters
            .get(snap.language.as_str())
            .filter(|s| !s.is_empty())
            .cloned()
            .into_iter()
            .collect();
        if !candidates.is_empty() {
            if options.on_save && !settings.editor.format_on_save {
                return Ok(None);
            }
            if snap.read_only {
                return Err(IdeError::invalid("The file is read-only"));
            }
            for id in candidates {
                let d = ide_plugin::ProviderDocument {
                    path: snap.path.0.clone(),
                    language: snap.language.0.clone(),
                    version: u64::from(snap.version),
                    text: snap.text.clone(),
                };
                let plugin_id = id.clone();
                let project_root = project.root.clone();
                let text = snap.text.clone();
                let plugins = plugins.clone();
                let result = tokio::task::spawn_blocking(move || {
                    let edits = plugins.language_format(
                        &plugin_id,
                        Some(&project_root),
                        &d,
                        range,
                        ide_plugin::language_features::FormatOptions {
                            tab_size: options.tab_size,
                            insert_spaces: options.insert_spaces,
                        },
                    )?;
                    let edits = minimal_edits(&text, edits);
                    Ok::<_, IdeError>(match range {
                        Some(range) => within_lines(&text, edits, range),
                        None => edits,
                    })
                })
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?;
                match result {
                    Ok(edits) => return Ok(Some(edits)),
                    Err(e)
                        if matches!(
                            e.kind,
                            ide_core::error::ErrorKind::NotFound | ide_core::error::ErrorKind::Unavailable
                        ) =>
                    {
                        tracing::debug!(
                            plugin = %id,
                            reason = %e.message,
                            "plugin formatter declined; falling back to next or default formatter"
                        );
                    }
                    Err(e) => return Err(e),
                }
            }
        }
    }
    // A committed PHP-CS-Fixer or Laravel Pint configuration takes over Reformat Code for PHP
    // files, as Settings › PHP chooses.
    if options.tool.is_none()
        && let Some(php_tool) = php_formatter(&snap.path, &snap.language, &root, &settings.languages.php).transpose()
    {
        if options.on_save && !settings.editor.format_on_save {
            return Ok(None);
        }
        let php_tool = php_tool?;
        project.require_file_trust(&snap.path)?;
        if snap.read_only {
            return Err(IdeError::invalid("The file is read-only"));
        }
        let php = ide_sdk::apply::setting_path(&root, &settings.languages.php.interpreter);
        let tools = Tools::new(&host.local_data_dir);
        let container = crate::ops::run::container::php_target(&settings);
        let (data_dir, root) = (host.data_dir.clone(), root.clone());
        let title = php_tool.name();
        let edits = tokio::task::spawn_blocking(move || match (php_tool, container) {
            (PhpFormatter::CsFixer(fixer), Some(target)) => {
                php_cs_fixer_container_edits(&data_dir, &root, &target, &fixer, &snap.path, &snap.text)
            }
            (PhpFormatter::CsFixer(fixer), None) => {
                php_cs_fixer_edits(&tools, php.as_deref(), &fixer, &snap.path, &snap.text)
            }
            (PhpFormatter::Pint(pint), Some(target)) => {
                pint_container_edits(&data_dir, &root, &target, &pint, &snap.path, &snap.text)
            }
            (PhpFormatter::Pint(pint), None) => pint_edits(&tools, php.as_deref(), &pint, &snap.path, &snap.text),
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        if range.is_some() {
            project.sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Info,
                title: title.into(),
                body: Some(format!("{title} does not support selection formatting; formatted the whole file")),
            });
        }
        return Ok(Some(edits));
    }
    // CSharpier takes over Reformat Code for C# in projects that use it. It formats whole files
    // only, so ranges (a selection, generated code) stay with the language server, as in Rider.
    // It runs the project's tool, so Restricted Mode keeps the server too.
    if options.tool.is_none()
        && range.is_none()
        && project.require_file_trust(&snap.path).is_ok()
        && let Some(command) = csharpier_for(&Tools::new(&host.local_data_dir), &snap.path, &root)
    {
        if options.on_save && !settings.editor.format_on_save {
            return Ok(None);
        }
        if snap.read_only {
            return Err(IdeError::invalid("The file is read-only"));
        }
        let command = command?;
        let (edits, excluded) = tokio::task::spawn_blocking(move || {
            let formatted = formatter::run_csharpier(command, &snap.text, &Default::default())?;
            if excluded_output(&snap.text, &formatted) {
                return Ok((Vec::new(), true));
            }
            Ok::<_, IdeError>((diff_edits(&ide_text::Document::new(&snap.text), &formatted), false))
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        if excluded && !options.on_save {
            project.sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Info,
                title: "CSharpier".into(),
                body: Some("CSharpier left the file unchanged: its configuration excludes it".into()),
            });
        }
        return Ok(Some(edits));
    }
    // dprint formats what its configuration covers, before the language's own formatters.
    let dprint = &settings.languages.dprint;
    let forced_dprint = options.tool == Some(ExternalFormatter::Dprint);
    let auto_dprint = options.tool.is_none()
        && (dprint.prefer || dprint_project(&snap.path, &root))
        && project.require_file_trust(&snap.path).is_ok();
    let mut selected = None;
    if forced_dprint || auto_dprint {
        project.require_file_trust(&snap.path)?;
        let tools = Tools::new(&host.local_data_dir).with_downloads(settings.tool_downloads.clone());
        let custom = ide_sdk::apply::setting_path(&root, &dprint.path);
        let (path, root) = (snap.path.clone(), root.clone());
        let covers =
            tokio::task::spawn_blocking(move || dprint_covers(&tools, custom.as_deref(), &path, &root, forced_dprint))
                .await
                .map_err(|e| IdeError::internal(e.to_string()))?;
        match covers {
            Ok(true) => selected = Some(ExternalFormatter::Dprint),
            Ok(false) if forced_dprint => {
                return Err(
                    IdeError::invalid("The dprint configuration has no plugin for this file").with_tool("dprint")
                );
            }
            Ok(false) => {}
            Err(e) if forced_dprint => return Err(e.with_tool("dprint")),
            // Not installed, no configuration, plugins not downloadable: the usual formatter.
            Err(e) => tracing::warn!("dprint editor-info failed, using the usual formatter: {}", e.message),
        }
    }
    if selected.is_none() {
        selected = external_tool(options.tool, language.as_ref(), &snap.path, &settings.languages)?;
    }
    let mut takes_over = false;
    let mut replaced: Option<ExternalFormatter> = None;
    // Black is selected only when configured or preferred: the Ruff server's formatting doesn't replace it.
    if let Some(tool) = selected
        && options.tool.is_none()
        && tool != ExternalFormatter::Dprint
        && tool != ExternalFormatter::Black
        && !settings.languages.formatter(tool).prefer
    {
        takes_over = project_takes_over(tool, snap.language.as_str(), &snap.path, || {
            let custom = ide_sdk::apply::setting_path(&root, &settings.languages.formatter(tool).path);
            Tools::new(&host.local_data_dir)
                .with_downloads(settings.tool_downloads.clone())
                .formatter_command(tool.name(), &snap.path, custom.as_deref())
                .is_ok()
        });
        if !takes_over
            && match doc {
                Some(doc) => project.lsp.can_format(doc).await?,
                None => project.lsp.can_format_text(&snap.path, &snap.language).await,
            }
        {
            replaced = Some(tool);
            selected = None;
        }
    }
    let Some(selected) = selected else {
        if options.on_save && !lsp_runs_on_save(replaced, &settings.languages, settings.editor.format_on_save) {
            return Ok(None);
        }
        let edits = match doc {
            Some(doc) => project.lsp.format(doc, range, options).await?,
            None => project.lsp.format_text(&snap.path, &snap.language, &snap.text, options).await?,
        };
        let text = snap.text;
        return tokio::task::spawn_blocking(move || {
            let edits = minimal_edits(&text, edits);
            Some(match range {
                Some(range) => within_lines(&text, edits, range),
                None => edits,
            })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()));
    };
    let tool_settings = settings.languages.formatter(selected);
    if options.on_save && !runs_on_save(selected, tool_settings.run_on_save, takes_over, settings.editor.format_on_save)
    {
        return Ok(None);
    }
    project.require_file_trust(&snap.path)?;
    if snap.read_only {
        return Err(IdeError::invalid("The file is read-only"));
    }
    let config = language
        .and_then(|l| l.formatter)
        .or_else(|| {
            (selected == ExternalFormatter::Dprint).then(|| ide_language::FormatterConfig {
                tool: "dprint".into(),
                parser: String::new(),
                range: false,
            })
        })
        .expect("external_tool selects languages with a formatter");
    let tool = selected.name();
    let name = formatter::display_name(tool);
    let mut custom = ide_sdk::apply::setting_path(&root, &tool_settings.path);
    if custom.is_none() && matches!(selected, ExternalFormatter::Ruff | ExternalFormatter::Black) {
        let (root, near, settings) = (root.clone(), snap.path.parent().map(Path::to_path_buf), settings.clone());
        custom = tokio::task::spawn_blocking(move || interpreter_tool(&root, near.as_deref(), &settings, tool))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
    }
    let tools = Tools::new(&host.local_data_dir).with_downloads(settings.tool_downloads.clone());
    let unsupported_range = range.is_some() && !formatter::supports_range(tool, &config);
    let project_root = root.clone();
    let configuration_directory = settings.languages.ruff.configuration_directory.clone();
    let style_settings = settings.clone();
    let documents = project.documents.clone();
    let result: IdeResult<(Vec<TextEdit>, bool, bool)> = tokio::task::spawn_blocking(move || {
        let text = ide_text::Document::new(&snap.text);
        let range = range.map(|range| format_range(&text, range));
        let config_file = if tool == "ruff" {
            ide_sdk::apply::ruff_configuration(&project_root, &configuration_directory)?
        } else {
            None
        };
        let dir = snap.path.parent().ok_or_else(|| IdeError::invalid(format!("{name}: file has no directory")))?;
        let style = if matches!(selected, ExternalFormatter::Ruff | ExternalFormatter::Black) {
            let editorconfig = style_settings
                .editor
                .code_style
                .editorconfig
                .then(|| documents.editorconfig().resolve(&snap.path))
                .flatten();
            python_style_for(
                tool,
                &snap.path,
                config_file.is_some(),
                &style_settings,
                editorconfig.as_ref(),
                user_config_dir(tool, dir).as_deref(),
            )
        } else {
            formatter::PythonStyle::default()
        };
        let run = |range| {
            let mut command = tools.formatter_command(tool, &snap.path, custom.as_deref())?;
            command.current_dir(dir);
            let args = formatter::arguments(
                tool,
                &config,
                &snap.path,
                options.tab_size,
                options.insert_spaces,
                range,
                config_file.as_deref(),
            );
            command.args(formatter::with_python_style(tool, args, style));
            formatter::run(tool, command, &snap.text, &Default::default())
        };
        let mut old_black = false;
        let formatted = match run(range) {
            // Black before 23.11 has no `--line-ranges`: format the whole file instead.
            Err(e) if tool == "black" && range.is_some() && e.message.contains("--line-ranges") => {
                old_black = true;
                run(None)?
            }
            result => result?,
        };
        if excluded_output(&snap.text, &formatted) {
            return Ok((Vec::new(), false, true));
        }
        let edits = diff_edits(&text, &formatted);
        Ok((edits, old_black, false))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?;
    let (edits, old_black, excluded) = match result {
        Ok((edits, old_black, excluded)) => (Ok(edits), old_black, excluded),
        Err(e) => (Err(e), false, false),
    };
    // Notification titles are translated, and the catalog has "Black" as the colour.
    let title = if selected == ExternalFormatter::Black { "Black formatter" } else { name };
    if excluded && !options.on_save {
        project.sink.emit(IdeEvent::Notify {
            level: NotifyLevel::Info,
            title: title.into(),
            body: Some(format!("{name} left the file unchanged: its configuration excludes it")),
        });
    }
    let whole_selection = if old_black {
        Some("This Black cannot format a selection (Black 23.11 or later can); formatted the whole file".to_owned())
    } else {
        (edits.is_ok() && unsupported_range).then(|| {
            format!("{name} does not support selection formatting for this language; formatted the whole file")
        })
    };
    if let Some(body) = whole_selection {
        project.sink.emit(IdeEvent::Notify { level: NotifyLevel::Info, title: title.into(), body: Some(body) });
    }
    edits.map(Some).map_err(|e| e.with_tool(tool))
}

/// The edits that turn `text` into `formatted`, one per changed region.
pub(crate) fn diff_edits(text: &ide_text::Document, formatted: &str) -> Vec<TextEdit> {
    text.diff(formatted)
        .changes
        .into_iter()
        .map(|c| TextEdit {
            range: Range::new(text.offset_to_pos(c.from), text.offset_to_pos(c.to)),
            new_text: c.insert,
        })
        .collect()
}

/// Optimize Imports for a Python document no language server organizes (the Ruff server starts
/// only below a Ruff configuration): Ruff's CLI removes the unused imports and sorts the rest, with
/// the project's Ruff settings when there are any. `None` for other documents and untrusted projects.
pub async fn python_import_edits(
    host: &Host,
    window: &str,
    doc: DocId,
    cancel: CancellationToken,
) -> IdeResult<Option<(ide_core::IpcPath, Vec<TextEdit>)>> {
    let project = host.project(window)?;
    let snap = project.documents.snapshot(doc)?;
    if snap.language.as_str() != "python" || snap.read_only || project.require_file_trust(&snap.path).is_err() {
        return Ok(None);
    }
    let settings = project.settings.effective();
    let root = project.tool_root(&snap.path);
    let custom = ide_sdk::apply::setting_path(&root, &settings.languages.ruff.path);
    let configured = settings.languages.ruff.configuration_directory.clone();
    let tools = Tools::new(&host.local_data_dir);
    tokio::task::spawn_blocking(move || {
        let config_file = ide_sdk::apply::ruff_configuration(&root, &configured)?;
        let custom = custom.or_else(|| interpreter_tool(&root, snap.path.parent(), &settings, "ruff"));
        let mut command = tools.formatter_command("ruff", &snap.path, custom.as_deref())?;
        if let Some(dir) = snap.path.parent() {
            command.current_dir(dir);
        }
        command.args(formatter::ruff_organize_imports_arguments(&snap.path, config_file.as_deref()));
        let fixed = formatter::run("ruff", command, &snap.text, &cancel)?;
        Ok(Some((snap.path, diff_edits(&ide_text::Document::new(&snap.text), &fixed))))
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use ExternalFormatter::{Biome, Black, Dprint, Oxfmt, Prettier, Ruff};
    use ide_core::LanguageId;
    use ide_language::LanguageRegistry;

    fn tool(
        forced: Option<ExternalFormatter>,
        language: &str,
        file: &Path,
        settings: &LanguagesSettings,
    ) -> IdeResult<Option<ExternalFormatter>> {
        let language = LanguageRegistry::load(None).unwrap().get(&LanguageId::new(language));
        external_tool(forced, language.as_ref(), file, settings)
    }

    #[test]
    fn mdx_follows_the_markdown_entry_of_saved_language_lists() {
        // Saved before MDX had its own language: the whole list, with no `mdx` in it.
        let old: ide_core::settings::Settings = serde_json::from_str(
            r#"{"languages":{"prettier":{"languages":["markdown","css"]},"oxfmt":{"languages":["css"]}}}"#,
        )
        .unwrap();
        let file = Path::new("/project/docs/intro.mdx");
        assert_eq!(tool(None, "mdx", file, &old.languages).unwrap(), Some(Prettier));
        let mut no_markdown = old.languages.clone();
        no_markdown.prettier.languages.retain(|l| l != "markdown");
        assert_eq!(tool(None, "mdx", file, &no_markdown).unwrap(), None);
        let mut oxfmt = old.languages.clone();
        oxfmt.oxfmt.languages.push("markdown".into());
        oxfmt.oxfmt.prefer = true;
        assert_eq!(tool(None, "mdx", file, &oxfmt).unwrap(), Some(Oxfmt));
    }

    #[test]
    fn default_settings_use_ruff_for_python_and_prettier_for_the_web() {
        let settings = LanguagesSettings::default();
        let file = Path::new("/project/file");
        for lang in LanguageRegistry::load(None).unwrap().all() {
            let configured = match lang.formatter.as_ref().map(|f| f.tool.as_str()) {
                Some("prettier") => Some(Prettier),
                Some("ruff") => Some(Ruff),
                _ => None,
            };
            let selected = external_tool(None, Some(&lang), file, &settings).unwrap();
            assert_eq!(selected, configured, "{}", lang.id);
        }
        assert_eq!(external_tool(None, None, file, &settings).unwrap(), None);
    }

    #[test]
    fn csharpier_is_found_in_the_projects_tool_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let file = root.join("src/App/A.cs");
        let write = |path: &str, text: &str| {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let manifest = |name: &str, version: &str, is_root: bool| {
            format!(r#"{{"isRoot":{is_root},"tools":{{"{name}":{{"version":"{version}"}}}}}}"#)
        };
        // Outside the project it is not the project's.
        write("dotnet-tools.json", &manifest("csharpier", "1.0.0", true));
        assert_eq!(local_csharpier(&file, &root), None);
        // .NET 10 writes the manifest at the root; names are case-insensitive, a BOM is fine.
        write("repo/dotnet-tools.json", &format!("\u{feff}{}", manifest("CSharpier", "1.4.2", true)));
        assert_eq!(local_csharpier(&file, &root).as_deref(), Some("1.4.2"));
        // A nearer manifest without it passes the search on, unless it is the root one.
        write("repo/src/.config/dotnet-tools.json", &manifest("dotnet-ef", "10.0.0", false));
        assert_eq!(local_csharpier(&file, &root).as_deref(), Some("1.4.2"));
        write("repo/src/.config/dotnet-tools.json", &manifest("dotnet-ef", "10.0.0", true));
        assert_eq!(local_csharpier(&file, &root), None);
        write("repo/src/.config/dotnet-tools.json", "not json");
        assert_eq!(local_csharpier(&file, &root).as_deref(), Some("1.4.2"));
    }

    #[test]
    fn only_csharp_files_of_csharpier_projects_leave_the_language_server() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let tools = Tools::new(&root.join("data"));
        let uses = |file: &str| csharpier_for(&tools, &root.join(file), root).is_some();
        assert!(!uses("A.cs"));
        // A configuration alone takes over only with a CSharpier installed (none on CI), else the
        // language server keeps formatting.
        std::fs::write(root.join(".csharpierrc"), "").unwrap();
        assert_eq!(uses("A.cs"), tools.formatter_command("csharpier", &root.join("A.cs"), None).is_ok());
        std::fs::write(root.join("dotnet-tools.json"), r#"{"tools":{"csharpier":{"version":"1.4.2"}}}"#).unwrap();
        // `.csx`, project files and other languages keep their formatter.
        for other in ["A.csx", "App.csproj", "a.fs"] {
            assert!(!uses(other), "{other}");
        }
        // Without `dotnet` this is the "SDK is not installed" error, still CSharpier's.
        assert!(uses("A.cs") && uses("B.CS"));
    }

    #[test]
    fn ruff_is_the_python_external_formatter_and_is_opt_out() {
        let file = Path::new("/project/src/example.py");
        let mut settings = LanguagesSettings::default();
        assert_eq!(tool(None, "python", file, &settings).unwrap(), Some(Ruff));
        assert_eq!(tool(Some(Ruff), "python", file, &settings).unwrap(), Some(Ruff));
        settings.ruff.languages.clear();
        assert_eq!(tool(None, "python", file, &settings).unwrap(), None);
        assert_eq!(tool(Some(Ruff), "python", file, &settings).unwrap(), Some(Ruff));
        let prettier = tool(Some(Prettier), "python", file, &settings).unwrap_err();
        assert_eq!(prettier.message, "Prettier cannot format Python files");
        let oxfmt = tool(Some(Oxfmt), "python", file, &settings).unwrap_err();
        assert_eq!(oxfmt.message, "oxfmt cannot format Python files");
        let biome = tool(Some(Biome), "python", file, &settings).unwrap_err();
        assert_eq!(biome.message, "Biome cannot format Python files");
        assert_eq!(tool(Some(Black), "python", file, &settings).unwrap(), Some(Black));
        let black = tool(Some(Black), "typescript", Path::new("/project/app.ts"), &settings).unwrap_err();
        assert_eq!(black.message, "Black cannot format TypeScript files");
    }

    #[test]
    #[cfg(not(windows))]
    fn an_xdg_override_hides_fallback_python_formatter_configs() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path();
        let home = cwd.join("home");
        let fallback = home.join(".config");
        let xdg = cwd.join("config override");
        for (tool, name) in [("ruff", "ruff/ruff.toml"), ("black", "black")] {
            let config = fallback.join(name);
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(config, "").unwrap();
            let probe = |xdg| xdg_user_config_dir(tool, cwd, xdg, Some(&home));
            assert!(user_configured(tool, probe(None).as_deref()), "{tool} should find its default config");
            assert!(!user_configured(tool, probe(Some(&xdg)).as_deref()), "{tool} should skip its default config");

            let config = xdg.join(name);
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(config, "").unwrap();
            assert!(user_configured(tool, probe(Some(&xdg)).as_deref()), "{tool} should find its XDG config");
        }

        let relative = Some(Path::new("config override"));
        assert_eq!(xdg_user_config_dir("ruff", cwd, relative, Some(&home)), Some(fallback));
        assert_eq!(xdg_user_config_dir("black", cwd, relative, Some(&home)), Some(xdg));
        assert_eq!(xdg_user_config_dir("black", cwd, Some(Path::new("~/alt")), Some(&home)), Some(home.join("alt")));
    }

    #[test]
    fn code_style_reaches_ruff_and_black_only_without_their_configuration() {
        use ide_workspace::editorconfig::{EditorConfigProps, IndentStyle};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let user = dir.path().join("user config");
        std::fs::create_dir_all(root.join("app/src")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(user.join("ruff")).unwrap();
        let file = root.join("app/src/main.py");
        let mut settings = Settings::default();
        let style = |tool, settings: &Settings, editorconfig: Option<&EditorConfigProps>| {
            python_style_for(tool, &file, false, settings, editorconfig, Some(&user))
        };
        let none = formatter::PythonStyle::default();
        // Nothing set: the tools keep their defaults.
        assert_eq!(style("ruff", &settings, None), none);
        let page = ide_core::editor_settings::LanguageCodeStyle {
            hard_wrap_at: Some(100),
            tab_size: Some(2),
            ..Default::default()
        };
        settings.editor.code_style.languages.insert("python".into(), page);
        let set = formatter::PythonStyle { line_length: Some(100), indent_width: Some(2), use_tabs: None };
        assert_eq!(style("ruff", &settings, None), set);
        assert_eq!(style("black", &settings, None), set);
        assert_eq!(python_style_for("ruff", &file, true, &settings, None, Some(&user)), none);
        // The file's .editorconfig wins over the page, as in the editor.
        let editorconfig =
            EditorConfigProps { indent_size: Some(4), indent_style: Some(IndentStyle::Space), ..Default::default() };
        let indented = formatter::PythonStyle { line_length: Some(100), indent_width: Some(4), use_tabs: Some(false) };
        assert_eq!(style("ruff", &settings, Some(&editorconfig)), indented);

        // The user's configurations: Ruff's always counts, Black's only when the project root
        // (here the repository) has no pyproject.toml.
        let (black_config, ignored_black_config) =
            if cfg!(windows) { (".black", "black") } else { ("black", ".black") };
        std::fs::write(user.join(ignored_black_config), "[tool.black]\n").unwrap();
        assert_eq!(style("black", &settings, None), set);
        std::fs::write(user.join(black_config), "[tool.black]\n").unwrap();
        assert_eq!(style("black", &settings, None), none);
        std::fs::write(root.join("pyproject.toml"), "[project]\nname = \"repo\"\n").unwrap();
        assert_eq!(style("black", &settings, None), set);
        std::fs::write(user.join("ruff/ruff.toml"), "").unwrap();
        assert_eq!(style("ruff", &settings, None), none);
        std::fs::remove_file(user.join("ruff/ruff.toml")).unwrap();

        // The project's configurations.
        std::fs::write(root.join("app/pyproject.toml"), "[project]\nname = \"app\"\n").unwrap();
        assert_eq!(style("ruff", &settings, None), set);
        std::fs::write(root.join("pyproject.toml"), "[tool.black]\n").unwrap();
        assert_eq!(style("black", &settings, None), none);
        assert_eq!(style("ruff", &settings, None), set);
        std::fs::write(root.join(".ruff.toml"), "").unwrap();
        assert_eq!(style("ruff", &settings, None), none);
    }

    #[test]
    fn empty_output_for_a_file_with_code_is_an_exclusion_not_an_empty_file() {
        assert!(excluded_output("x = 1\n", ""));
        assert!(!excluded_output("\n\n", ""));
        assert!(!excluded_output("x = 1\n", "x = 1\n"));
    }

    #[test]
    fn ruff_comes_from_the_environment_of_the_files_own_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let bin = root.join(if cfg!(windows) { "svc/.venv/Scripts" } else { "svc/.venv/bin" });
        std::fs::create_dir_all(&bin).unwrap();
        let exe = |name: &str| if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
        std::fs::write(bin.join(exe("python")), "").unwrap();
        std::fs::write(root.join("svc/.venv/pyvenv.cfg"), "").unwrap();
        let settings = Settings::default();
        let near = root.join("svc/src");
        assert_eq!(interpreter_tool(root, Some(&near), &settings, "ruff"), None);
        std::fs::write(bin.join(exe("ruff")), "").unwrap();
        assert_eq!(interpreter_tool(root, Some(&near), &settings, "ruff"), Some(bin.join(exe("ruff"))));
    }

    #[test]
    fn black_comes_from_the_environment_of_the_files_own_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let bin = root.join(if cfg!(windows) { "svc/.venv/Scripts" } else { "svc/.venv/bin" });
        std::fs::create_dir_all(&bin).unwrap();
        let exe = |name: &str| if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
        std::fs::write(bin.join(exe("python")), "").unwrap();
        std::fs::write(root.join("svc/.venv/pyvenv.cfg"), "").unwrap();
        std::fs::write(root.join("svc/pyproject.toml"), "[tool.black]\n").unwrap();
        let settings = Settings::default();
        assert_eq!(interpreter_tool(root, Some(&root.join("svc/src")), &settings, "black"), None);
        std::fs::write(bin.join(exe("black")), "").unwrap();
        assert_eq!(
            interpreter_tool(root, Some(&root.join("svc/src")), &settings, "black"),
            Some(bin.join(exe("black")))
        );
    }

    #[test]
    fn black_config_or_preference_selects_black_for_python() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("svc/src")).unwrap();
        std::fs::create_dir_all(root.join("api")).unwrap();
        let (svc, api) = (root.join("svc/src/main.py"), root.join("api/main.py"));
        let mut settings = LanguagesSettings::default();
        std::fs::write(root.join("svc/pyproject.toml"), "[tool.ruff]\nline-length = 100\n").unwrap();
        assert_eq!(tool(None, "python", &svc, &settings).unwrap(), Some(Ruff));
        std::fs::write(root.join("svc/pyproject.toml"), "[tool.black]\nline-length = 100\n").unwrap();
        assert_eq!(tool(None, "python", &svc, &settings).unwrap(), Some(Black));
        assert_eq!(tool(None, "python", &api, &settings).unwrap(), Some(Ruff));
        settings.black.prefer = true;
        assert_eq!(tool(None, "python", &api, &settings).unwrap(), Some(Black));
        settings.black.languages.clear();
        assert_eq!(tool(None, "python", &svc, &settings).unwrap(), Some(Ruff));
    }

    #[test]
    fn an_explicit_formatter_choice_beats_the_other_tools_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        let file = root.join("src/main.py");
        let mut settings = LanguagesSettings::default();
        std::fs::write(root.join("pyproject.toml"), "[tool.black]\nline-length = 100\n").unwrap();
        assert_eq!(tool(None, "python", &file, &settings).unwrap(), Some(Black));
        // Ruff selected on its page: it formats even below [tool.black].
        settings.ruff.prefer = true;
        assert_eq!(tool(None, "python", &file, &settings).unwrap(), Some(Ruff));
        // Both pages explicit falls back to the automatic answer (Black here).
        settings.black.prefer = true;
        assert_eq!(tool(None, "python", &file, &settings).unwrap(), Some(Black));
        // Black selected without any [tool.black]: Black still formats.
        settings.ruff.prefer = false;
        std::fs::remove_file(root.join("pyproject.toml")).unwrap();
        assert_eq!(tool(None, "python", &file, &settings).unwrap(), Some(Black));
    }

    #[test]
    fn black_finds_its_configuration_like_black_does() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("pkg/src")).unwrap();
        let file = repo.join("pkg/src/m.py");
        assert_eq!(black_pyproject(&file), None);
        // A pyproject without [tool.black] is passed over, up to the repository root.
        std::fs::write(repo.join("pkg/pyproject.toml"), "[project]\nname = \"pkg\"\n").unwrap();
        std::fs::write(repo.join("pyproject.toml"), "[tool.black]\nline-length = 100\n").unwrap();
        assert_eq!(black_pyproject(&file), Some(repo.join("pyproject.toml")));
        assert!(black_configured(&file));
        // The repository root's pyproject is Black's even without [tool.black]; nothing above counts.
        std::fs::write(repo.join("pyproject.toml"), "[project]\nname = \"repo\"\n").unwrap();
        std::fs::write(dir.path().join("pyproject.toml"), "[tool.black]\n").unwrap();
        assert_eq!(black_pyproject(&file), Some(repo.join("pyproject.toml")));
        assert!(!black_configured(&file));
        std::fs::write(repo.join("pkg/pyproject.toml"), "[tool.black]\n").unwrap();
        assert_eq!(black_pyproject(&file), Some(repo.join("pkg/pyproject.toml")));
    }

    #[test]
    fn a_dprint_configuration_or_dependency_in_the_project_marks_a_dprint_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("home/project");
        let file = root.join("web/src/app.ts");
        assert!(!dprint_project(&file, &root));
        for marker in DPRINT_MARKERS {
            let path = root.join("web").join(marker);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "{}").unwrap();
            assert!(dprint_project(&file, &root), "{marker}");
            assert!(!dprint_project(&root.join("api/main.ts"), &root), "{marker}");
            // A file outside the project is not below the project's dprint.
            assert!(!dprint_project(&dir.path().join("elsewhere/web/src/app.ts"), &root), "{marker}");
            std::fs::remove_file(&path).unwrap();
        }
        // dprint installed above the project (a stray `~/node_modules/dprint`) doesn't count.
        let stray = dir.path().join("home/node_modules/dprint/package.json");
        std::fs::create_dir_all(stray.parent().unwrap()).unwrap();
        std::fs::write(&stray, "{}").unwrap();
        std::fs::write(dir.path().join("home/dprint.json"), "{}").unwrap();
        assert!(!dprint_project(&file, &root));
    }

    #[cfg(unix)]
    #[test]
    fn dprint_coverage_comes_from_editor_info_cached_per_configuration() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        let config = root.join("dprint.json");
        std::fs::write(&config, "{}").unwrap();
        // Shell builtins only: the command runs with the tools' empty PATH.
        let info = r#"{"plugins":[{"fileExtensions":["ts"],"fileNames":["Dockerfile"]}]}"#;
        let fake = root.join("fake-dprint");
        let script = format!(
            "#!/bin/sh\necho run >> \"$0.runs\"\n[ -f fail ] && {{ echo 'bad config' >&2; exit 1; }}\nprintf '%s' '{info}'\n"
        );
        std::fs::write(&fake, script).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tools = Tools::with_paths(root.join("tools"), Default::default(), ide_tools::platform::Platform::current());
        let runs = || std::fs::read_to_string(root.join("fake-dprint.runs")).unwrap_or_default().lines().count();
        let covers = |file: &str, retry| dprint_covers(&tools, Some(&fake), &root.join(file), root, retry);

        assert!(covers("src/app.ts", false).unwrap());
        assert!(covers("src/Dockerfile", false).unwrap());
        // Not covered: the usual formatter takes the file.
        assert!(!covers("src/main.py", false).unwrap());
        assert_eq!(runs(), 1);

        // A changed configuration is read again, and its error is dprint's.
        std::fs::write(root.join("src/fail"), "").unwrap();
        let later = std::fs::metadata(&config).unwrap().modified().unwrap() + std::time::Duration::from_secs(5);
        std::fs::File::options().write(true).open(&config).unwrap().set_modified(later).unwrap();
        let error = covers("src/app.ts", false).unwrap_err();
        assert!(error.message.contains("bad config"), "{}", error.message);
        assert_eq!(error.data, Some(ide_core::error::ErrorData::Tool { tool: "dprint".into(), missing: false }));
        assert_eq!(runs(), 2);
        // The failure is remembered (an offline download would time out again), unless retried.
        assert!(covers("src/app.ts", false).is_err());
        assert_eq!(runs(), 2);
        std::fs::remove_file(root.join("src/fail")).unwrap();
        assert!(covers("src/app.ts", true).unwrap());
        assert_eq!(runs(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn dprint_without_a_project_configuration_runs_once_per_project() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        let fake = root.join("fake-dprint");
        std::fs::write(&fake, "#!/bin/sh\necho run >> \"$0.runs\"\nprintf '%s' '{\"plugins\":[]}'\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tools = Tools::with_paths(root.join("tools"), Default::default(), ide_tools::platform::Platform::current());
        for file in ["a/x.ts", "a/b/y.ts", "z.ts"] {
            assert!(!dprint_covers(&tools, Some(&fake), &root.join(file), root, false).unwrap());
        }
        assert_eq!(std::fs::read_to_string(root.join("fake-dprint.runs")).unwrap().lines().count(), 1);
    }

    #[test]
    fn biome_config_or_dependency_selects_biome_for_its_languages() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("web/src")).unwrap();
        let (web, api, readme) = (root.join("web/src/app.ts"), root.join("api/main.ts"), root.join("web/README.md"));
        let mut settings = LanguagesSettings::default();
        for marker in BIOME_MARKERS {
            let path = root.join("web").join(marker);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "{}").unwrap();
            assert_eq!(tool(None, "typescript", &web, &settings).unwrap(), Some(Biome), "{marker}");
            assert_eq!(tool(None, "typescript", &api, &settings).unwrap(), Some(Prettier), "{marker}");
            // Biome doesn't format Markdown: Prettier keeps it.
            assert_eq!(tool(None, "markdown", &readme, &settings).unwrap(), Some(Prettier), "{marker}");
            std::fs::remove_file(&path).unwrap();
        }
        std::fs::write(root.join("web/biome.json"), "{}").unwrap();
        std::fs::write(root.join("web/.oxfmtrc.json"), "{}").unwrap();
        assert_eq!(tool(None, "css", &web, &settings).unwrap(), Some(Biome));
        settings.biome.languages.retain(|l| l != "css");
        assert_eq!(tool(None, "css", &web, &settings).unwrap(), Some(Oxfmt));
        // Biome only lints here: Prettier keeps formatting.
        std::fs::remove_file(root.join("web/.oxfmtrc.json")).unwrap();
        std::fs::write(root.join("web/biome.json"), r#"{ "formatter": { "enabled": false } }"#).unwrap();
        assert_eq!(tool(None, "typescript", &web, &settings).unwrap(), Some(Prettier));
        settings.biome.prefer = true;
        assert_eq!(tool(None, "typescript", &api, &settings).unwrap(), Some(Biome));
        let markdown = tool(Some(Biome), "markdown", &readme, &settings).unwrap_err();
        assert_eq!(markdown.message, "Biome cannot format Markdown files");
    }

    #[test]
    fn oxfmt_config_selects_oxfmt_for_its_enabled_languages() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("web/src")).unwrap();
        let (web, api) = (root.join("web/src/app.ts"), root.join("api/main.ts"));
        let mut settings = LanguagesSettings::default();
        assert_eq!(tool(None, "typescript", &web, &settings).unwrap(), Some(Prettier));
        for config in OXFMT_CONFIGS {
            std::fs::write(root.join("web").join(config), "{}").unwrap();
            assert_eq!(tool(None, "typescript", &web, &settings).unwrap(), Some(Oxfmt), "{config}");
            assert_eq!(tool(None, "typescript", &api, &settings).unwrap(), Some(Prettier), "{config}");
            std::fs::remove_file(root.join("web").join(config)).unwrap();
        }
        std::fs::write(root.join("web/.oxfmtrc.json"), "{}").unwrap();
        settings.oxfmt.languages.retain(|l| l != "markdown");
        assert_eq!(tool(None, "markdown", &web, &settings).unwrap(), Some(Prettier));
        assert_eq!(tool(None, "typescript", &web, &settings).unwrap(), Some(Oxfmt));
    }

    #[test]
    fn oxfmt_provider_selects_oxfmt_without_a_config_and_prettier_off_leaves_the_language_server() {
        let file = Path::new("/project/src/app.ts");
        let mut settings = LanguagesSettings::default();
        settings.oxfmt.prefer = true;
        assert_eq!(tool(None, "typescript", file, &settings).unwrap(), Some(Oxfmt));
        settings.oxfmt.prefer = false;
        settings.prettier.languages.clear();
        assert_eq!(tool(None, "typescript", file, &settings).unwrap(), None);
        settings.oxfmt.prefer = true;
        settings.oxfmt.languages.clear();
        assert_eq!(tool(None, "typescript", file, &settings).unwrap(), None);
    }

    #[test]
    fn a_project_configuration_of_the_formatter_wins_over_the_language_server() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("a/src")).unwrap();
        std::fs::create_dir_all(root.join("b/src")).unwrap();
        std::fs::create_dir_all(root.join("c/src")).unwrap();
        std::fs::write(root.join("a/.prettierrc.json"), "{}").unwrap();
        std::fs::write(root.join("b/package.json"), r#"{ "prettier": { "semi": false } }"#).unwrap();
        std::fs::write(root.join("c/package.json"), r#"{ "name": "c" }"#).unwrap();
        std::fs::write(root.join("c/biome.json"), "{}").unwrap();
        assert!(project_configured(Prettier, &root.join("a/src/app.ts")));
        assert!(project_configured(Prettier, &root.join("b/src/app.ts")));
        assert!(!project_configured(Prettier, &root.join("c/src/app.ts")));
        assert!(project_configured(Biome, &root.join("c/src/app.ts")));
        assert!(!project_configured(Oxfmt, &root.join("c/src/app.ts")));
        std::fs::write(root.join("c/.oxfmtrc.json"), "{}").unwrap();
        assert!(project_configured(Oxfmt, &root.join("c/src/app.ts")));
    }

    #[test]
    fn a_cell_is_formatted_as_python_rather_than_as_notebook_json() {
        // Ruff reads the extension of `--stdin-filename` to decide what the text is; `.ipynb`
        // made it expect notebook JSON and fail on the cell's source.
        assert_eq!(cell_script_path(Path::new("/p/notebooks/a.ipynb")), Path::new("/p/notebooks/a.py"));
        assert_eq!(cell_script_path(Path::new("/p/a.b.ipynb")), Path::new("/p/a.b.py"));
    }

    #[test]
    fn only_the_typescript_server_languages_give_way_to_an_installed_project_formatter() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".prettierrc"), "{}").unwrap();
        let file = |name: &str| dir.path().join(name);
        for language in ["typescript", "typescriptreact", "javascript", "javascriptreact"] {
            assert!(project_takes_over(Prettier, language, &file("a.ts"), || true), "{language}");
        }
        for language in ["json", "css", "html", "yaml", "markdown", "vue"] {
            assert!(!project_takes_over(Prettier, language, &file("a.json"), || true), "{language}");
        }
        // Configured but not installed yet (before `npm install`): the language server formats.
        assert!(!project_takes_over(Prettier, "typescript", &file("a.ts"), || false));
        // No configuration: the tool isn't even looked up.
        assert!(!project_takes_over(Biome, "typescript", &file("a.ts"), || panic!("resolved")));
    }

    #[test]
    fn format_on_save_keeps_running_when_the_project_formatter_takes_over() {
        // Format on save formatted with the language server before; the tool that replaces it does too.
        assert!(runs_on_save(Prettier, false, true, true));
        assert!(!runs_on_save(Prettier, false, true, false));
        assert!(runs_on_save(Black, false, false, true));
        assert!(runs_on_save(Dprint, false, false, true));
        // Selected by the settings, not taking over: only its own Run on save.
        assert!(!runs_on_save(Prettier, false, false, true));
        assert!(runs_on_save(Prettier, true, false, false));
    }

    #[test]
    fn lsp_format_on_save_follows_the_replaced_formatters_run_on_save() {
        let mut settings = LanguagesSettings::default();
        // Both settings off: saving applies no edits through the language server.
        assert!(!lsp_runs_on_save(Some(Ruff), &settings, false));
        // The Ruff formatter page's Format on save runs formatting through the Ruff server.
        settings.ruff.run_on_save = true;
        assert!(lsp_runs_on_save(Some(Ruff), &settings, false));
        // The editor's Format on save keeps running when Ruff's own toggle is off.
        settings.ruff.run_on_save = false;
        assert!(lsp_runs_on_save(Some(Ruff), &settings, true));
        // A language with no external formatter follows Format on save only.
        settings.ruff.run_on_save = true;
        assert!(!lsp_runs_on_save(None, &settings, false));
        assert!(lsp_runs_on_save(None, &settings, true));
    }

    #[test]
    fn ruff_safe_fixes_on_save_are_opt_in_and_independent_of_formatting() {
        let mut settings = Settings::default();
        let python = LanguageId::new("python");
        assert!(!ruff_fix_enabled(&python, true, &settings));
        assert!(ruff_fix_enabled(&python, false, &settings), "commit fixes do not require the save option");
        settings.editor.format_on_save = true;
        settings.languages.ruff.run_on_save = true;
        assert!(!ruff_fix_enabled(&python, true, &settings));
        settings.languages.ruff.fix_on_save = true;
        assert!(ruff_fix_enabled(&python, true, &settings));
        assert!(!ruff_fix_enabled(&LanguageId::new("typescript"), true, &settings));
    }

    #[cfg(unix)]
    #[test]
    fn ruff_safe_fixes_use_unsaved_text_and_leave_the_file_on_disk_alone() {
        use std::ffi::OsString;
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let file = root.join("main.py");
        std::fs::write(&file, "on disk\n").unwrap();
        let fake = root.join("ruff");
        std::fs::write(
            &fake,
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$0.args\"\nwhile IFS= read -r line || [ -n \"$line\" ]; do\n  if [ \"$line\" = 'import os' ]; then printf 'import sys\\n'; else printf '%s\\n' \"$line\"; fi\ndone\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let tools = Tools::with_paths(root.join("tools"), OsString::new(), ide_tools::platform::Platform::current());
        let mut settings = Settings::default();
        settings.languages.ruff.path = fake.to_string_lossy().into_owned();
        let python = LanguageId::new("python");
        let unsaved = "import os\nprint(os.name)\n";

        assert!(ruff_fix_edits(&tools, &settings, root, &file, &python, unsaved, true).unwrap().is_empty());
        assert!(!root.join("ruff.args").exists());
        settings.languages.ruff.fix_on_save = true;
        let edits = ruff_fix_edits(&tools, &settings, root, &file, &python, unsaved, true).unwrap();
        assert_eq!(after(unsaved, &edits), "import sys\nprint(os.name)\n");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "on disk\n");
        let args = std::fs::read_to_string(root.join("ruff.args")).unwrap();
        assert!(args.starts_with("check\n--fix-only\n--force-exclude\n--stdin-filename\n"), "{args}");
        assert!(args.ends_with(&format!("{}\n-\n", file.display())), "{args}");
    }

    #[test]
    fn forced_tool_runs_that_formatter_or_reports_why_not() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".oxfmtrc.json"), "{}").unwrap();
        let file = dir.path().join("app.ts");
        let mut settings = LanguagesSettings::default();
        settings.oxfmt.languages.clear();
        assert_eq!(tool(Some(Prettier), "typescript", &file, &settings).unwrap(), Some(Prettier));
        assert_eq!(tool(Some(Oxfmt), "typescript", &file, &settings).unwrap(), Some(Oxfmt));
        let rust = tool(Some(Oxfmt), "rust", &dir.path().join("main.rs"), &settings).unwrap_err();
        assert_eq!(rust.message, "oxfmt cannot format Rust files");
    }

    #[test]
    fn php_cs_fixer_needs_a_config_and_the_project_binary() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src/Http")).unwrap();
        let file = root.join("src/Http/Kernel.php");
        assert_eq!(formatter::php_cs_fixer(&file), None);
        std::fs::write(root.join(".php-cs-fixer.dist.php"), "<?php").unwrap();
        assert_eq!(formatter::php_cs_fixer(&file), None, "no vendor/bin/php-cs-fixer");
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::write(root.join("vendor/bin/php-cs-fixer"), "").unwrap();
        let found = formatter::php_cs_fixer(&file).unwrap();
        assert_eq!(found.config, root.join(".php-cs-fixer.dist.php"));
        assert_eq!(found.bin, root.join("vendor/bin/php-cs-fixer"));
        std::fs::write(root.join(".php-cs-fixer.php"), "<?php").unwrap();
        assert_eq!(formatter::php_cs_fixer(&file).unwrap().config, root.join(".php-cs-fixer.php"));
        std::fs::write(root.join("src/.php-cs-fixer.dist.php"), "<?php").unwrap();
        assert_eq!(formatter::php_cs_fixer(&file).unwrap().config, root.join("src/.php-cs-fixer.dist.php"));
    }

    /// With a real Docker daemon:
    /// `cargo test -p ide-host --lib formatter::tests::php_cs_fixer_fixes_the_copy_in -- --ignored`.
    #[test]
    #[ignore = "requires a Docker daemon and the php:8.3-cli image"]
    fn php_cs_fixer_fixes_the_copy_in_a_container_run_target() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join(".php-cs-fixer.dist.php"), "<?php").unwrap();
        // Stands in for PHP-CS-Fixer: it needs the configuration, runs beside it, and indents
        // the file it is given.
        let stand_in = r#"<?php
$file = end($argv);
if ($argv[1] !== 'fix' || !is_file($argv[3]) || getcwd() !== dirname($argv[3]) || getenv('XDEBUG_MODE') !== 'off') {
    fwrite(STDERR, 'unexpected run: ' . getcwd() . ' ' . implode(' ', $argv));
    exit(16);
}
file_put_contents($file, str_replace('  echo', '    echo', file_get_contents($file)));
"#;
        std::fs::write(root.join("vendor/bin/php-cs-fixer"), stand_in).unwrap();
        let file = root.join("src").join("Kernel.php");
        let fixer = formatter::php_cs_fixer(&file).unwrap();
        let target = ide_core::remote_settings::RunTarget {
            kind: ide_core::remote_settings::RunTargetKind::Docker,
            id: "php".into(),
            name: "PHP".into(),
            image: "php:8.3-cli".into(),
            ..Default::default()
        };
        let data = root.join("data");
        let edits = php_cs_fixer_container_edits(&data, &root, &target, &fixer, &file, "<?php\n  echo 1;\n").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].new_text, "  ");
        assert!(!file.exists(), "the file on disk is left alone");

        std::fs::write(
            root.join("vendor/bin/php-cs-fixer"),
            "<?php fwrite(STDERR, 'Configuration file is invalid'); exit(16);",
        )
        .unwrap();
        let err = php_cs_fixer_container_edits(&data, &root, &target, &fixer, &file, "<?php\n").unwrap_err();
        assert!(err.message.contains("Configuration file is invalid"), "{}", err.message);
    }

    #[cfg(unix)]
    #[test]
    fn php_cs_fixer_fixes_a_copy_of_the_unsaved_text() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let fixer = formatter::PhpCsFixer { config: root.join(".php-cs-fixer.dist.php"), bin: root.join("fixer") };
        std::fs::write(&fixer.config, "<?php").unwrap();
        let php = root.join("php");
        // Stands in for `php vendor/bin/php-cs-fixer fix … <file>`: rewrites the last argument.
        std::fs::write(
            &php,
            "#!/bin/sh\nfor last; do :; done\ncase \"$last\" in */Kernel.php) ;; *) exit 3 ;; esac\n\
             [ \"$2\" = fix ] || exit 4\nsed 's/  echo/    echo/' \"$last\" > \"$last.new\" && mv \"$last.new\" \"$last\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&php, std::fs::Permissions::from_mode(0o755)).unwrap();
        let file = root.join("src/Kernel.php");
        let tools = Tools::new(&root.join("tools"));
        let edits = php_cs_fixer_edits(&tools, Some(&php), &fixer, &file, "<?php\n  echo 1;\n").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].new_text, "  ");
        assert!(!file.exists(), "the file on disk is left alone");

        std::fs::write(&php, "#!/bin/sh\necho 'Configuration file is invalid' >&2\nexit 16\n").unwrap();
        let err = php_cs_fixer_edits(&tools, Some(&php), &fixer, &file, "<?php\n").unwrap_err();
        assert!(
            err.message.starts_with("PHP-CS-Fixer: ") && err.message.contains("Configuration file is invalid"),
            "{}",
            err.message
        );
    }

    /// A project with PHP-CS-Fixer and/or Laravel Pint set up (binary and configuration).
    fn php_project(root: &Path, cs_fixer: bool, pint: bool) {
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        if cs_fixer {
            std::fs::write(root.join("vendor/bin/php-cs-fixer"), "").unwrap();
            std::fs::write(root.join(".php-cs-fixer.dist.php"), "<?php").unwrap();
        }
        if pint {
            std::fs::write(root.join("vendor/bin/pint"), "").unwrap();
            std::fs::write(root.join("pint.json"), "{}").unwrap();
        }
    }

    #[test]
    fn the_php_formatter_follows_the_choice_and_what_the_project_sets_up() {
        use ide_core::settings::{PhpFormatterChoice as Choice, PhpSettings};
        #[derive(Debug, PartialEq)]
        enum Expected {
            CsFixer,
            Pint,
            Server,
            NotSetUp,
        }
        let dir = tempfile::tempdir().unwrap();
        let (both, cs_fixer, pint, neither) =
            (dir.path().join("both"), dir.path().join("cs-fixer"), dir.path().join("pint"), dir.path().join("neither"));
        php_project(&both, true, true);
        php_project(&cs_fixer, true, false);
        php_project(&pint, false, true);
        php_project(&neither, false, false);
        let php = ("src/Invoice.php", "php");
        let blade = ("resources/views/invoice.blade.php", "blade");
        let script = ("src/app.js", "javascript");
        for (root, choice, (file, language), expected) in [
            (&cs_fixer, Choice::Auto, php, Expected::CsFixer),
            (&pint, Choice::Auto, php, Expected::Pint),
            (&both, Choice::Auto, php, Expected::CsFixer),
            (&neither, Choice::Auto, php, Expected::Server),
            (&both, Choice::PhpCsFixer, php, Expected::CsFixer),
            (&pint, Choice::PhpCsFixer, php, Expected::NotSetUp),
            (&both, Choice::Pint, php, Expected::Pint),
            (&cs_fixer, Choice::Pint, php, Expected::NotSetUp),
            (&neither, Choice::Pint, php, Expected::NotSetUp),
            (&both, Choice::LanguageServer, php, Expected::Server),
            // PHP-CS-Fixer takes `.php` files, Blade templates too; Pint only PHP.
            (&both, Choice::Auto, blade, Expected::CsFixer),
            (&cs_fixer, Choice::PhpCsFixer, blade, Expected::CsFixer),
            (&pint, Choice::Auto, blade, Expected::Server),
            (&both, Choice::Pint, blade, Expected::Server),
            (&neither, Choice::PhpCsFixer, script, Expected::Server),
            (&neither, Choice::Pint, script, Expected::Server),
        ] {
            let settings = PhpSettings { formatter: choice, ..Default::default() };
            let found = php_formatter(&root.join(file), &LanguageId::new(language), root, &settings);
            let got = match found {
                Ok(Some(PhpFormatter::CsFixer(_))) => Expected::CsFixer,
                Ok(Some(PhpFormatter::Pint(_))) => Expected::Pint,
                Ok(None) => Expected::Server,
                Err(e) => {
                    assert_eq!(e.kind, ide_core::error::ErrorKind::InvalidInput);
                    assert!(e.message.contains(" is selected to reformat PHP files, but "), "{}", e.message);
                    Expected::NotSetUp
                }
            };
            assert_eq!(got, expected, "{choice:?} for {file} in {}", root.display());
        }

        let err = php_formatter(
            &pint.join("src/Invoice.php"),
            &LanguageId::new("php"),
            &pint,
            &PhpSettings { formatter: Choice::PhpCsFixer, ..Default::default() },
        )
        .err()
        .unwrap();
        assert_eq!(
            err.message,
            "PHP-CS-Fixer is selected to reformat PHP files, but the project has no vendor/bin/php-cs-fixer or no .php-cs-fixer(.dist).php"
        );
        // The configuration file of the settings, relative to the project, replaces pint.json.
        let file = pint.join("src/Invoice.php");
        let php = LanguageId::new("php");
        let settings = PhpSettings { pint_config: "build/pint.json".into(), ..Default::default() };
        // Auto takes Pint only with a configuration file that exists: a missing one is not set
        // up, and pint.json does not stand in for it.
        assert!(matches!(php_formatter(&file, &php, &pint, &settings), Ok(None)), "missing, pint.json beside");
        std::fs::remove_file(pint.join("pint.json")).unwrap();
        assert!(matches!(php_formatter(&file, &php, &pint, &settings), Ok(None)), "missing, no pint.json");
        // Chosen explicitly, Pint names the missing file when it runs.
        let explicit = PhpSettings { formatter: Choice::Pint, ..settings.clone() };
        let Ok(Some(PhpFormatter::Pint(found))) = php_formatter(&file, &php, &pint, &explicit) else {
            panic!("Pint chosen with a missing configuration file");
        };
        assert_eq!(
            found.config_argument().unwrap_err().message,
            format!("Laravel Pint: configuration file {} does not exist", pint.join("build/pint.json").display())
        );
        std::fs::create_dir_all(pint.join("build")).unwrap();
        std::fs::write(pint.join("build/pint.json"), "{}").unwrap();
        let Ok(Some(PhpFormatter::Pint(found))) = php_formatter(&file, &php, &pint, &settings) else {
            panic!("Pint with a configured file");
        };
        assert_eq!(found.config, pint.join("build/pint.json"));
        let settings = PhpSettings { formatter: Choice::Pint, ..settings };
        let err = php_formatter(&neither.join("src/Invoice.php"), &LanguageId::new("php"), &neither, &settings)
            .err()
            .unwrap();
        assert_eq!(
            err.message,
            "Laravel Pint is selected to reformat PHP files, but the project has no vendor/bin/pint or no build/pint.json"
        );
    }

    #[cfg(unix)]
    #[test]
    fn pint_formats_a_copy_of_the_unsaved_text() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        php_project(&root, false, true);
        let pint = formatter::pint(&root.join("src/Invoice.php"), None).unwrap();
        let php = root.join("php");
        // Stands in for `php vendor/bin/pint --config=pint.json --no-interaction --cache-file=… <file>`:
        // checks where it runs and what it is given (the copy by its real path, as Pint names it),
        // then rewrites the last argument.
        std::fs::write(
            &php,
            format!(
                "#!/bin/sh\nfor last; do :; done\ncase \"$last\" in */Invoice.php) ;; *) exit 3 ;; esac\n\
                 [ \"$2 $3\" = '--config=pint.json --no-interaction' ] || exit 4\n\
                 [ \"$4\" = \"--cache-file=$(dirname \"$last\")/pint.cache\" ] || exit 5\n\
                 [ \"$(pwd -P)\" = '{}' ] && [ \"$XDEBUG_MODE\" = off ] || exit 6\n\
                 [ \"$(cd \"$(dirname \"$last\")\" && pwd -P)\" = \"$(dirname \"$last\")\" ] || exit 7\n\
                 sed 's/  echo/    echo/' \"$last\" > \"$last.new\" && mv \"$last.new\" \"$last\"\n",
                root.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&php, std::fs::Permissions::from_mode(0o755)).unwrap();
        let file = root.join("src/Invoice.php");
        let tools = Tools::new(&root.join("tools"));
        let edits = pint_edits(&tools, Some(&php), &pint, &file, "<?php\n  echo 1;\n").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].new_text, "  ");
        assert!(!file.exists(), "the file on disk is left alone");

        // Pint names the copy by its real path (`/private/var/…` for `/var/…` on macOS).
        std::fs::write(
            &php,
            "#!/bin/sh\nfor last; do :; done\nreal=\"$(cd \"$(dirname \"$last\")\" && pwd -P)/$(basename \"$last\")\"\n\
             printf '\\n  !\\n\\n  FAIL   ... 1 file, 1 error\\n  ! %s Parse error: unexpected end of file on line 2.\\n' \"$real\"\nexit 1\n",
        )
        .unwrap();
        let err = pint_edits(&tools, Some(&php), &pint, &file, "<?php\n").unwrap_err();
        assert_eq!(err.message, "Laravel Pint: Parse error: unexpected end of file on line 2.");
    }

    #[test]
    fn a_container_gets_the_pint_configuration_as_it_names_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("shop");
        php_project(&root, false, true);
        std::fs::create_dir_all(root.join("build")).unwrap();
        std::fs::write(root.join("build/pint.json"), "{}").unwrap();
        let inside = |file: &Path| -> IdeResult<String> {
            let relative = file.strip_prefix(&root).map_err(|_| IdeError::invalid("not mounted"))?;
            Ok(format!("/app/{}", ide_remote::mapping::posix(relative)))
        };
        let pint = |config: PathBuf| formatter::Pint { bin: root.join("vendor/bin/pint"), root: root.clone(), config };
        assert_eq!(pint_container_config(&pint(root.join("pint.json")), &inside).unwrap(), "pint.json");
        assert_eq!(pint_container_config(&pint(root.join("build/pint.json")), &inside).unwrap(), "build/pint.json");
        // The container's path mapping keeps only plain names: `..` is resolved first.
        let up = root.join("build").join("..").join("pint.json");
        assert_eq!(pint_container_config(&pint(up), &inside).unwrap(), "/app/pint.json");
        let shared = dir.path().join("pint.json");
        std::fs::write(&shared, "{}").unwrap();
        assert_eq!(pint_container_config(&pint(shared), &inside).unwrap_err().message, "not mounted");
    }

    /// With a real Docker daemon:
    /// `cargo test -p ide-host --lib formatter::tests::pint_fixes_the_copy_in -- --ignored`.
    #[test]
    #[ignore = "requires a Docker daemon and the php:8.3-cli image"]
    fn pint_fixes_the_copy_in_a_container_run_target() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        php_project(&root, false, true);
        // Stands in for Pint: it reads the configuration beside `vendor`, keeps its cache beside
        // the copy, runs without Xdebug, and indents the file it is given.
        let stand_in = r#"<?php
$file = end($argv);
if ($argv[1] !== '--config=pint.json' || !is_file('pint.json') || !is_file('vendor/bin/pint')
    || $argv[3] !== '--cache-file=' . dirname($file) . '/pint.cache' || getenv('XDEBUG_MODE') !== 'off') {
    fwrite(STDERR, 'unexpected run: ' . getcwd() . ' ' . implode(' ', $argv));
    exit(16);
}
file_put_contents($file, str_replace('  echo', '    echo', file_get_contents($file)));
"#;
        std::fs::write(root.join("vendor/bin/pint"), stand_in).unwrap();
        let file = root.join("src").join("Invoice.php");
        let pint = formatter::pint(&file, None).unwrap();
        let target = ide_core::remote_settings::RunTarget {
            kind: ide_core::remote_settings::RunTargetKind::Docker,
            id: "php".into(),
            name: "PHP".into(),
            image: "php:8.3-cli".into(),
            ..Default::default()
        };
        let data = root.join("data");
        let edits = pint_container_edits(&data, &root, &target, &pint, &file, "<?php\n  echo 1;\n").unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].new_text, "  ");
        assert!(!file.exists(), "the file on disk is left alone");

        std::fs::write(
            root.join("vendor/bin/pint"),
            "<?php echo \"\\n  The configuration file [pint.json] is not valid JSON.  \\n\"; exit(1);",
        )
        .unwrap();
        let err = pint_container_edits(&data, &root, &target, &pint, &file, "<?php\n").unwrap_err();
        assert_eq!(err.message, "Laravel Pint: The configuration file [pint.json] is not valid JSON.");
    }

    fn after(text: &str, edits: &[TextEdit]) -> String {
        let mut doc = ide_text::Document::new(text);
        doc.apply_edits(edits).unwrap();
        doc.text()
    }

    fn whole_file(text: &str, formatted: &str) -> Vec<TextEdit> {
        let doc = ide_text::Document::new(text);
        doc.diff(formatted)
            .changes
            .into_iter()
            .map(|c| TextEdit {
                range: Range::new(doc.offset_to_pos(c.from), doc.offset_to_pos(c.to)),
                new_text: c.insert,
            })
            .collect()
    }

    const ALIGN: PhpAlignment = PhpAlignment { key_value_pairs: true, assignments: true };

    #[test]
    fn range_formatting_changes_only_the_selected_lines() {
        // Intelephense answers a range request for lines 2-3 with edits across the file (#6055).
        let text = "<?php\nf(\"a\");\n$x  = 1;\n$y  = 2;\nf(\"b\");\n";
        let formatted = "<?php\nf('a');\n$x = 1;\n$y = 2;\nf('b');\n";
        let whole = vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(5, 0)), new_text: formatted.into() }];
        let edits = minimal_edits(text, whole);
        let selected = Range::new(Pos::new(2, 0), Pos::new(3, 8));
        assert_eq!(
            after(text, &within_lines(text, edits.clone(), selected)),
            "<?php\nf(\"a\");\n$x = 1;\n$y = 2;\nf(\"b\");\n"
        );
        // Selected up to the start of line 4: line 4 stays as it is.
        let to_line_start = Range::new(Pos::new(2, 3), Pos::new(3, 0));
        assert_eq!(
            after(text, &within_lines(text, edits, to_line_start)),
            "<?php\nf(\"a\");\n$x = 1;\n$y  = 2;\nf(\"b\");\n"
        );
    }

    #[test]
    fn a_whole_file_edit_becomes_one_edit_per_changed_region() {
        let text = "a\n  b\nc\nd\n  e\n";
        let formatted = "a\nb\nc\nd\ne\n";
        let whole = vec![TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(5, 0)), new_text: formatted.into() }];
        let started = std::time::Instant::now();
        let edits = minimal_edits(text, whole);
        // Past the diff budget (a loaded machine) the regions may merge, still correctly.
        if started.elapsed() < ide_text::DIFF_BUDGET {
            assert_eq!(
                edits,
                [
                    TextEdit { range: Range::new(Pos::new(1, 0), Pos::new(1, 2)), new_text: String::new() },
                    TextEdit { range: Range::new(Pos::new(4, 0), Pos::new(4, 2)), new_text: String::new() },
                ]
            );
        }
        assert_eq!(after(text, &edits), formatted);
        // Merged or not, the edits stay between the first and the last changed line.
        assert!(edits[0].range.start >= Pos::new(1, 0) && edits[edits.len() - 1].range.end <= Pos::new(4, 2));
        // Single-line edits are already minimal and pass through.
        let small = vec![TextEdit { range: Range::new(Pos::new(1, 0), Pos::new(1, 2)), new_text: String::new() }];
        assert_eq!(minimal_edits(text, small.clone()), small);
    }

    #[test]
    fn many_single_line_edits_coalesce_into_minimal_regions() {
        // Simulates `vscode-json-language-server` expanding a minified single-line JSON with one
        // edit per token whitespace gap (#15722).
        let items: Vec<String> =
            (0..300).map(|i| format!(r#"{{"id":{i},"name":"item_{i}","tags":["a","b"]}}"#)).collect();
        let minified = format!(r#"{{"data":[{}]}}"#, items.join(","));
        let formatted = format!(
            "{{\n  \"data\": [\n{}\n  ]\n}}",
            (0..300)
                .map(|i| format!(
                    "    {{\n      \"id\": {i},\n      \"name\": \"item_{i}\",\n      \"tags\": [\n        \"a\",\n        \"b\"\n      ]\n    }}"
                ))
                .collect::<Vec<_>>()
                .join(",\n")
        );
        let raw_bytes = minified.as_bytes();
        let fmt_bytes = formatted.as_bytes();
        let (mut ri, mut fi) = (0usize, 0usize);
        let mut granular = Vec::new();
        while ri < raw_bytes.len() && fi < fmt_bytes.len() {
            if raw_bytes[ri] == fmt_bytes[fi] {
                ri += 1;
                fi += 1;
                continue;
            }
            let start = fi;
            while fi < fmt_bytes.len() && matches!(fmt_bytes[fi], b' ' | b'\n') {
                fi += 1;
            }
            let col = ri as u32;
            granular.push(TextEdit {
                range: Range::new(Pos::new(0, col), Pos::new(0, col)),
                new_text: formatted[start..fi].to_owned(),
            });
        }
        assert!(granular.len() > COALESCE_EDITS_THRESHOLD);
        let edits = minimal_edits(&minified, granular);
        assert_eq!(edits.len(), 1);
        assert_eq!(after(&minified, &edits), formatted);
    }

    #[test]
    fn php_alignment_is_off_unless_the_php_code_style_turns_it_on() {
        let php = LanguageId::new("php");
        let mut settings = Settings::default();
        assert_eq!(php_alignment(&settings, &php), PhpAlignment::default());
        let style =
            ide_core::editor_settings::LanguageCodeStyle { align_key_value_pairs: Some(true), ..Default::default() };
        settings.editor.code_style.languages.insert("php".into(), style);
        assert_eq!(php_alignment(&settings, &php), PhpAlignment { key_value_pairs: true, assignments: false });
        assert_eq!(php_alignment(&settings, &LanguageId::new("javascript")), PhpAlignment::default());
    }

    #[test]
    fn alignment_follows_the_formatter_edits_even_when_there_are_none() {
        let syntax = Syntax::new();
        let php = LanguageId::new("php");
        let text = "<?php\n$a = [\n    'a' => 1,\n    'bbb' => 2,\n];\n";
        let edits = align_formatted(&syntax, &php, text, Vec::new(), None, ALIGN).unwrap();
        assert_eq!(after(text, &edits), "<?php\n$a = [\n    'a'   => 1,\n    'bbb' => 2,\n];\n");

        // The language server re-indents the array: the alignment applies to its result.
        let text = "<?php\n$a = [\n'a' => 1,\n'bbb'   => 2,\n];\n";
        let formatted = "<?php\n$a = [\n    'a' => 1,\n    'bbb' => 2,\n];\n";
        let edits = align_formatted(&syntax, &php, text, whole_file(text, formatted), None, ALIGN).unwrap();
        assert_eq!(after(text, &edits), "<?php\n$a = [\n    'a'   => 1,\n    'bbb' => 2,\n];\n");

        let unchanged = whole_file(text, formatted);
        let off = align_formatted(&syntax, &php, text, unchanged.clone(), None, PhpAlignment::default()).unwrap();
        assert_eq!(off, unchanged);

        let overlapping = vec![
            TextEdit { range: Range::new(Pos::new(1, 0), Pos::new(1, 4)), new_text: "x".into() },
            TextEdit { range: Range::new(Pos::new(1, 2), Pos::new(1, 6)), new_text: "y".into() },
        ];
        let passed = align_formatted(&syntax, &php, text, overlapping.clone(), None, ALIGN).unwrap();
        assert_eq!(passed, overlapping);
    }

    #[test]
    fn a_selection_aligns_only_its_lines_whatever_the_formatter_changed() {
        let syntax = Syntax::new();
        let php = LanguageId::new("php");
        let text = "<?php\n$x = 1;\n$yyy = 2;\n$a = [\n    'a' => 1,\n    'bbb' => 2,\n];\n";
        // PHP-CS-Fixer formats the whole file (here: adds a line at the top) whatever the selection.
        let formatted = format!("<?php\n\ndeclare(strict_types=1);\n{}", &text["<?php\n".len()..]);
        let started = std::time::Instant::now();
        let edits = whole_file(text, &formatted);
        // Lines 3..=6 select the array, up to the start of the line after it.
        let range = Range::new(Pos::new(3, 0), Pos::new(7, 0));
        let aligned = align_formatted(&syntax, &php, text, edits, Some(range), ALIGN).unwrap();
        // Past the diff budget (a loaded machine) the regions may merge, still correctly.
        if started.elapsed() < ide_text::DIFF_BUDGET {
            assert_eq!(aligned.len(), 2, "one edit per changed region: {aligned:?}");
        }
        // Merged or not, the edits leave the unchanged first and last lines alone.
        assert!(aligned[0].range.start >= Pos::new(1, 0) && aligned[aligned.len() - 1].range.end <= Pos::new(6, 0));
        assert_eq!(
            after(text, &aligned),
            "<?php\n\ndeclare(strict_types=1);\n$x = 1;\n$yyy = 2;\n$a = [\n    'a'   => 1,\n    'bbb' => 2,\n];\n"
        );
        let range = Range::new(Pos::new(1, 0), Pos::new(2, 9));
        let aligned = align_formatted(&syntax, &php, text, Vec::new(), Some(range), ALIGN).unwrap();
        assert_eq!(after(text, &aligned), "<?php\n$x   = 1;\n$yyy = 2;\n$a = [\n    'a' => 1,\n    'bbb' => 2,\n];\n");
    }

    #[test]
    fn offsets_map_through_changes() {
        let changes = ChangeSet {
            changes: vec![
                ide_core::TextChange { from: 2, to: 2, insert: "ab".into() },
                ide_core::TextChange { from: 5, to: 8, insert: "x".into() },
            ],
        };
        assert_eq!(map_offset(&changes, 0, false), 0);
        assert_eq!(map_offset(&changes, 2, false), 2);
        assert_eq!(map_offset(&changes, 2, true), 4);
        assert_eq!(map_offset(&changes, 4, false), 6);
        assert_eq!(map_offset(&changes, 6, false), 7);
        assert_eq!(map_offset(&changes, 6, true), 8);
        assert_eq!(map_offset(&changes, 8, false), 8);
        assert_eq!(map_offset(&changes, 10, false), 10);
    }

    #[test]
    fn ruff_ranges_are_one_based_unicode_columns() {
        let text = ide_text::Document::new("😀x = 1\ny  =  2\n");
        let range = Range::new(Pos::new(0, 2), Pos::new(1, 2));
        assert_eq!(
            format_range(&text, range),
            formatter::FormatRange {
                start_offset: 2,
                end_offset: 10,
                start_line: 1,
                start_col: 2,
                end_line: 2,
                end_col: 3,
            }
        );
    }

    #[test]
    fn wsl_target_errors_cleanly_for_php_formatters_instead_of_falling_back() {
        let dir = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("vendor/bin")).unwrap();
        std::fs::write(root.join("vendor/bin/php-cs-fixer"), "").unwrap();
        std::fs::write(root.join(".php-cs-fixer.php"), "").unwrap();
        std::fs::write(root.join("vendor/bin/pint"), "").unwrap();
        std::fs::write(root.join("pint.json"), "{}").unwrap();
        let file = root.join("src/A.php");
        let data = root.join("data");

        let bad_wsl = ide_core::remote_settings::RunTarget {
            id: "wsl".into(),
            name: "Ubuntu".into(),
            kind: ide_core::remote_settings::RunTargetKind::Wsl,
            distro: String::new(),
            ..Default::default()
        };
        let fixer =
            formatter::PhpCsFixer { bin: root.join("vendor/bin/php-cs-fixer"), config: root.join(".php-cs-fixer.php") };
        let pint =
            formatter::Pint { root: root.clone(), bin: root.join("vendor/bin/pint"), config: root.join("pint.json") };

        let fixer_err = php_cs_fixer_container_edits(&data, &root, &bad_wsl, &fixer, &file, "<?php\n").unwrap_err();
        let pint_err = pint_container_edits(&data, &root, &bad_wsl, &pint, &file, "<?php\n").unwrap_err();
        let expected = if cfg!(windows) { "no WSL distribution" } else { "WSL needs Windows" };
        assert!(fixer_err.message.contains(expected), "{}", fixer_err.message);
        assert!(pint_err.message.contains(expected), "{}", pint_err.message);

        #[cfg(windows)]
        {
            let wsl = ide_core::remote_settings::RunTarget { distro: "Ubuntu-24.04".into(), ..bad_wsl };
            let unc_root = Path::new(r"\\server\share\proj");
            let err = php_cs_fixer_container_edits(&data, unc_root, &wsl, &fixer, &file, "<?php\n").unwrap_err();
            assert!(err.message.contains("set the project's Linux path"), "{}", err.message);
            let err = pint_container_edits(&data, unc_root, &wsl, &pint, &file, "<?php\n").unwrap_err();
            assert!(err.message.contains("set the project's Linux path"), "{}", err.message);
        }
    }

    fn ruff_fix_code_action(edit: Option<ide_core::WorkspaceEdit>) -> CodeAction {
        CodeAction {
            title: "Ruff: Fix all auto-fixable problems".into(),
            diagnostics: Vec::new(),
            original_diagnostics: None,
            kind: Some(RUFF_FIX_ALL.into()),
            is_preferred: false,
            disabled_reason: None,
            edit,
            command: None,
            data: None,
            server: ServerId(3),
        }
    }

    fn file_edit(path: &str, edits: Vec<TextEdit>, version: Option<i32>) -> FileEdit {
        FileEdit::Edit { path: PathBuf::from(path).into(), edits, version }
    }

    fn workspace_edit(files: Vec<FileEdit>) -> ide_core::WorkspaceEdit {
        ide_core::WorkspaceEdit { files, preconditions: Vec::new() }
    }

    #[test]
    fn ruff_fix_uses_the_fix_all_edit_of_the_ruff_server() {
        let path: IpcPath = Path::new("/project/main.py").into();
        let deletion = TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(1, 0)), new_text: String::new() };
        let action = ruff_fix_code_action(Some(workspace_edit(vec![file_edit(
            "/project/main.py",
            vec![deletion.clone()],
            Some(4),
        )])));
        assert_eq!(ruff_fix_edits_from_action(&action, &path, 4, "import os\n\nprint(1)\n"), Some(vec![deletion]));
    }

    #[test]
    fn ruff_fix_accepts_an_empty_fix_all_edit_without_editing() {
        let path: IpcPath = Path::new("/project/main.py").into();
        let action = ruff_fix_code_action(Some(workspace_edit(Vec::new())));
        assert_eq!(ruff_fix_edits_from_action(&action, &path, 1, "print(1)\n"), Some(Vec::new()));
        assert_eq!(ruff_fix_edits_from_action(&ruff_fix_code_action(None), &path, 1, "print(1)\n"), None);
    }

    #[test]
    fn ruff_fix_rejects_edits_it_cannot_apply_to_the_document() {
        let path: IpcPath = Path::new("/project/main.py").into();
        let text = "import os\n";
        let edit = TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(1, 0)), new_text: String::new() };
        let edits =
            |files| ruff_fix_edits_from_action(&ruff_fix_code_action(Some(workspace_edit(files))), &path, 7, text);
        // Another file, resource operations, a stale version, preconditions and bad ranges all fall back.
        assert_eq!(edits(vec![file_edit("/project/other.py", vec![edit.clone()], None)]), None);
        assert_eq!(edits(vec![file_edit("/project/main.py", vec![edit.clone()], Some(6))]), None);
        assert_eq!(edits(vec![file_edit("/project/main.py", vec![edit.clone()], Some(7))]), Some(vec![edit.clone()]));
        assert_eq!(edits(vec![FileEdit::Rename { from: path.clone(), to: Path::new("/project/x.py").into() }]), None);
        assert_eq!(edits(vec![FileEdit::Delete { path: path.clone(), recursive: false }]), None);
        assert_eq!(edits(vec![FileEdit::Create { path: Path::new("/project/new.py").into(), overwrite: false }]), None);
        let files = vec![file_edit("/project/main.py", vec![edit.clone()], None)];
        let mut action = ruff_fix_code_action(Some(workspace_edit(files)));
        action
            .edit
            .as_mut()
            .unwrap()
            .preconditions
            .push(ide_core::WorkspaceEditPrecondition { path: path.clone(), hash: "stale".into() });
        assert_eq!(ruff_fix_edits_from_action(&action, &path, 7, text), None);
        let out_of_bounds = TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(2, 0)), new_text: String::new() };
        assert_eq!(edits(vec![file_edit("/project/main.py", vec![out_of_bounds], None)]), None);
        let past_line_end = TextEdit { range: Range::new(Pos::new(0, 20), Pos::new(0, 20)), new_text: "x".into() };
        assert_eq!(edits(vec![file_edit("/project/main.py", vec![past_line_end], None)]), None);
    }

    #[test]
    fn ruff_fix_drops_no_op_edits_and_keeps_the_servers_order() {
        let path: IpcPath = Path::new("/project/main.py").into();
        let text = "import os\nx = 1\n";
        let noop = TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(0, 6)), new_text: "import".into() };
        let later = TextEdit { range: Range::new(Pos::new(1, 0), Pos::new(1, 5)), new_text: "x = 2".into() };
        let earlier = TextEdit { range: Range::new(Pos::new(0, 0), Pos::new(1, 0)), new_text: String::new() };
        let action = ruff_fix_code_action(Some(workspace_edit(vec![file_edit(
            "/project/main.py",
            vec![noop, later.clone(), earlier.clone()],
            None,
        )])));
        assert_eq!(ruff_fix_edits_from_action(&action, &path, 3, text), Some(vec![later, earlier]));
    }

    #[test]
    fn ruff_fix_selects_only_a_ruff_fix_all_action() {
        let ruff = [ServerId(3)];
        let action = |kind: Option<&str>, server: ServerId| CodeAction {
            kind: kind.map(str::to_owned),
            server,
            ..ruff_fix_code_action(None)
        };
        assert!(ruff_fix_action(vec![action(Some("quickfix"), ServerId(3))], &ruff).is_none());
        assert!(ruff_fix_action(vec![action(None, ServerId(3))], &ruff).is_none());
        assert!(ruff_fix_action(vec![action(Some(RUFF_FIX_ALL), ServerId(4))], &ruff).is_none());
        assert!(ruff_fix_action(vec![action(Some(RUFF_FIX_ALL), ServerId(3))], &ruff).is_some());
        assert!(ruff_fix_action(vec![action(Some("source.fixAll"), ServerId(3))], &ruff).is_some());
        assert!(ruff_fix_action(vec![action(Some("source.fixAll.eslint"), ServerId(3))], &ruff).is_some());
    }

    #[test]
    fn the_full_range_reaches_the_end_of_the_last_line() {
        assert_eq!(full_range(""), Range::new(Pos::new(0, 0), Pos::new(0, 0)));
        assert_eq!(full_range("a\nb\n"), Range::new(Pos::new(0, 0), Pos::new(2, 0)));
        assert_eq!(full_range("a\nb"), Range::new(Pos::new(0, 0), Pos::new(1, 1)));
        assert_eq!(full_range("😀\n"), Range::new(Pos::new(0, 0), Pos::new(1, 0)));
        assert_eq!(full_range("😀"), Range::new(Pos::new(0, 0), Pos::new(0, 2)));
    }
}
