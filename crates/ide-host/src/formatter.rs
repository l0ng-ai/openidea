//! Select the document's formatting provider before executing it on this host.

mod python_snippets;

use crate::Host;
use ide_core::event::NotifyLevel;
use ide_core::settings::{BIOME_LANGUAGES, ExternalFormatter, LanguagesSettings, Settings};
use ide_core::{
    CancellationToken, ChangeSet, DocId, IdeError, IdeEvent, IdeResult, IpcPath, LanguageId, Pos, Range, TextEdit,
};
use ide_language::{LanguageConfig, PhpAlignment, Syntax};
use ide_lsp::types::FormatOptions;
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

/// The edits PHP-CS-Fixer makes to the unsaved text: it fixes a temporary copy with the file's
/// name (from stdin it doesn't fix anything), so the file on disk stays as it is.
fn php_cs_fixer_edits(
    tools: &Tools,
    php: Option<&Path>,
    fixer: &formatter::PhpCsFixer,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    let name = path.file_name().ok_or_else(|| IdeError::invalid("PHP-CS-Fixer: file has no name"))?;
    let dir = tempfile::tempdir()?;
    let copy = dir.path().join(name);
    std::fs::write(&copy, unsaved)?;
    formatter::run_php_cs_fixer(tools.php_cs_fixer_command(php, fixer, &copy)?, &Default::default())?;
    fixed_edits(unsaved, &std::fs::read_to_string(&copy)?)
}

/// Where a container finds the copy PHP-CS-Fixer fixes.
const PHP_CS_FIXER_COPY: &str = "/openidea-php-cs-fixer";

/// [`php_cs_fixer_edits`] with the PHP of `target`, the container run target PHP runs in: the
/// folder of the copy is mounted for this run, the configuration and `vendor` are in the project.
fn php_cs_fixer_container_edits(
    data_dir: &Path,
    root: &Path,
    target: &ide_core::remote_settings::RunTarget,
    fixer: &formatter::PhpCsFixer,
    path: &Path,
    unsaved: &str,
) -> IdeResult<Vec<TextEdit>> {
    let name = path.file_name().ok_or_else(|| IdeError::invalid("PHP-CS-Fixer: file has no name"))?;
    let dir = tempfile::tempdir()?;
    let copy = dir.path().join(name);
    std::fs::write(&copy, unsaved)?;
    let php = crate::ops::run::container::PhpContainer::open(data_dir, root, target)?;
    let args = [
        php.path(&fixer.bin)?,
        "fix".into(),
        "--config".into(),
        php.path(&fixer.config)?,
        "--using-cache=no".into(),
        "--no-interaction".into(),
        "--show-progress=none".into(),
        format!("{PHP_CS_FIXER_COPY}/{}", name.to_string_lossy()),
    ];
    let cwd = php.path(fixer.config.parent().unwrap_or(root))?;
    let volumes = [(dir.path().to_path_buf(), PHP_CS_FIXER_COPY.to_owned())];
    let (command, container) = php.command(&cwd, &volumes, &args)?;
    if let Err(error) = formatter::run_php_cs_fixer(command, &Default::default()) {
        // A run that timed out left its container behind.
        php.remove(&container);
        return Err(error);
    }
    fixed_edits(unsaved, &std::fs::read_to_string(&copy)?)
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

/// Some language servers (Vue's, for one) answer Reformat Code with one edit replacing the
/// whole file; applied as is, it moves the caret and the view to the top of the file. The same
/// result as one edit per changed region keeps them where they were.
fn minimal_edits(text: &str, edits: Vec<TextEdit>) -> Vec<TextEdit> {
    if !edits.iter().any(|e| e.range.end.line > e.range.start.line) {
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
    format_source(host, window, &project, source, range, options).await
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
    format_source(host, window, &project, source, None, options).await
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
    window: &str,
    project: &crate::Project,
    snap: &FormatSource,
    on_save: bool,
) -> IdeResult<Vec<TextEdit>> {
    let settings = project.settings.effective();
    if !ruff_fix_enabled(&snap.language, on_save, &settings) {
        return Ok(Vec::new());
    }
    host.require_trust(window)?;
    if snap.read_only {
        return Err(IdeError::invalid("The file is read-only"));
    }
    let tools = Tools::new(&host.local_data_dir);
    let root = project.root.clone();
    let path = snap.path.0.clone();
    let language = snap.language.clone();
    let text = snap.text.clone();
    tokio::task::spawn_blocking(move || ruff_fix_edits(&tools, &settings, &root, &path, &language, &text, on_save))
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .map_err(|e| e.with_tool("ruff"))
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
    ruff_fix_source(host, window, &project, &source, true).await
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
    ruff_fix_source(host, window, &project, &source, false).await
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
    window: &str,
    project: &crate::Project,
    snap: FormatSource,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Vec<TextEdit>> {
    let settings = project.settings.effective();
    let fenced = (snap.language.as_str() == "markdown" && options.tool.is_none() && project.require_trust().is_ok())
        .then(|| {
            let id = settings.languages.plugin_formatters.get("markdown")?;
            let style = crate::plugins::editor_plugin_host()?.markdown_fence_settings(id, &settings)?;
            Some((snap.path.0.clone(), snap.text.clone(), options.clone(), settings.clone(), style))
        })
        .flatten();
    let alignment = php_alignment(&settings, &snap.language);
    let original = alignment.any().then(|| (snap.language.clone(), snap.text.clone()));
    let Some(mut edits) = provider_edits(host, window, project, snap, settings, range, options).await? else {
        return Ok(Vec::new());
    };
    if let Some((path, text, mut options, settings, style)) = fenced {
        let disabled = markdown_disabled_ranges(&text, style.respect_tags);
        edits.retain(|edit| !markdown_disabled_at(&disabled, edit.range.start, edit.range.end));
        // The outer provider already checked whether format on save is enabled.
        options.on_save = false;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        return Ok(tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            Box::pin(format_markdown_fences(
                host, window, project, &path, &text, &edits, range, options, &settings, &style, deadline,
            )),
        )
        .await
        .ok()
        .flatten()
        .unwrap_or(edits));
    }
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

struct MarkdownFence<'a> {
    tag: String,
    body: std::ops::Range<usize>,
    prefix: &'a str,
    marker: &'a str,
}

/// A control marker applies from the start of its line. Protection covers
/// both the Markdown provider and any formatter invoked for a code fence.
fn markdown_disabled_ranges(text: &str, respect_tags: bool) -> Vec<Range> {
    if !respect_tags {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    let mut disabled = None;
    let mut eof = Pos::new(0, 0);
    for (number, line) in text.split_terminator('\n').enumerate() {
        let pos = Pos::new(number as u32, 0);
        eof = Pos::new(pos.line + 1, 0);
        let marker = line.match_indices('@').find_map(|(at, _)| {
            let rest = &line.as_bytes()[at..];
            [b"@formatter:off".as_slice(), b"@formatter:on"].into_iter().enumerate().find_map(|(kind, name)| {
                rest.get(..name.len()).is_some_and(|s| s.eq_ignore_ascii_case(name)).then_some(kind == 1)
            })
        });
        match marker {
            Some(false) => {
                disabled.get_or_insert(pos);
            }
            Some(true) => ranges.extend(disabled.take().map(|start| Range::new(start, pos))),
            None => {}
        }
    }
    ranges.extend(disabled.map(|start| Range::new(start, eof)));
    ranges
}

fn markdown_disabled_at(ranges: &[Range], start: Pos, end: Pos) -> bool {
    let at = ranges.partition_point(|range| range.end <= start);
    ranges.get(at).is_some_and(|range| range.start < end || range.start == start)
}

fn markdown_fences<'a>(syntax: &Syntax, text: &'a str) -> Vec<MarkdownFence<'a>> {
    syntax
        .with_parsed(&LanguageId::new("markdown"), text, &|| false, |parsed| {
            let mut pending = vec![parsed.tree.root_node()];
            let mut fences = Vec::new();
            while let Some(node) = pending.pop() {
                let mut cursor = node.walk();
                if node.kind() != "fenced_code_block" {
                    let children: Vec<_> = node.named_children(&mut cursor).collect();
                    pending.extend(children.into_iter().rev());
                    continue;
                }
                let mut marks =
                    node.named_children(&mut cursor).filter(|child| child.kind() == "fenced_code_block_delimiter");
                let (Some(open), Some(close)) = (marks.next(), marks.next()) else { continue };
                let Some(newline) = text[open.end_byte()..close.start_byte()].find('\n') else { continue };
                let start = open.end_byte() + newline + 1;
                let end = text[..close.start_byte()].rfind('\n').map_or(0, |i| i + 1);
                let prefix = &text[end..close.start_byte()];
                if start >= end || !prefix.bytes().all(|b| matches!(b, b' ' | b'\t' | b'>')) {
                    continue;
                }
                let Some(info) = node.named_children(&mut node.walk()).find(|child| child.kind() == "info_string")
                else {
                    continue;
                };
                let Some(tag) = text[info.byte_range()].split_ascii_whitespace().next() else { continue };
                if tag.len() <= 32 && tag.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
                    fences.push(MarkdownFence {
                        tag: tag.to_ascii_lowercase(),
                        body: start..end,
                        prefix,
                        marker: &text[open.byte_range()],
                    });
                }
            }
            fences
        })
        .unwrap_or_default()
}

fn fence_input(body: &str, prefix: &str) -> Option<(String, Vec<u32>)> {
    let mut code = String::new();
    let mut prefix_cols = Vec::new();
    for line in body.split_inclusive('\n') {
        let used = if line.starts_with(prefix) {
            prefix
        } else {
            let blank = line.trim_end_matches(['\r', '\n']);
            if blank.trim_end_matches([' ', '\t']) != prefix.trim_end_matches([' ', '\t']) {
                return None;
            }
            blank
        };
        prefix_cols.push(used.len() as u32);
        code.push_str(&line[used.len()..]);
    }
    (!code.trim().is_empty()).then_some((code, prefix_cols))
}

fn formatter_right_margin(
    settings: &Settings,
    editorconfig: &ide_workspace::editorconfig::EditorConfig,
    path: &Path,
    language: &str,
) -> u32 {
    let style = &settings.editor.code_style;
    style
        .editorconfig
        .then(|| editorconfig.resolve(path))
        .flatten()
        .and_then(|props| props.max_line_length)
        .filter(|&width| width > 0)
        .or_else(|| style.languages.get(language).and_then(|style| style.hard_wrap_at).filter(|&width| width > 0))
        .unwrap_or(style.hard_wrap_at.max(1))
}

/// Route Markdown snippets through the ordinary formatter on an unsaved
/// snapshot. Never write files or modify the opening and closing delimiters.
#[allow(clippy::too_many_arguments)]
async fn format_markdown_fences(
    host: &Host,
    window: &str,
    project: &crate::Project,
    path: &Path,
    source: &str,
    markdown_edits: &[TextEdit],
    selection: Option<Range>,
    options: FormatOptions,
    settings: &Settings,
    style: &crate::plugins::language_features::MarkdownFenceSettings,
    deadline: std::time::Instant,
) -> Option<Vec<TextEdit>> {
    if selection.is_some_and(|range| range.start == range.end) {
        return None;
    }
    let original = ide_text::Document::new(source);
    let mut intermediate = original.clone();
    let (changes, _) = intermediate.apply_edits(markdown_edits).ok()?;
    let map_offset = |pos: Pos| {
        let offset = original.pos_to_offset(pos);
        let mut delta = 0i64;
        for change in &changes.changes {
            if change.to <= offset {
                delta += change.insert.encode_utf16().count() as i64 - i64::from(change.to - change.from);
            } else if change.from < offset {
                return None;
            } else {
                break;
            }
        }
        u32::try_from(i64::from(offset) + delta).ok()
    };
    let selected = match selection {
        Some(range) => Some(
            intermediate.offset_to_pos(map_offset(range.start)?)..intermediate.offset_to_pos(map_offset(range.end)?),
        ),
        None => None,
    };
    let text = intermediate.text();
    let disabled = markdown_disabled_ranges(&text, style.respect_tags);
    let syntax = host.syntax();
    let fences = markdown_fences(&syntax, &text);
    if fences.is_empty() {
        return None;
    }
    // Guest edits may reindent or move a fence, but must not supply a new language or input
    // to another plugin, language server, or external tool. Only delegate original snippets.
    let mut original_inputs = (!markdown_edits.is_empty()).then(|| {
        let disabled = markdown_disabled_ranges(source, style.respect_tags);
        let mut inputs = std::collections::HashMap::<String, std::collections::HashMap<String, usize>>::new();
        for fence in markdown_fences(&syntax, source) {
            if !markdown_disabled_at(
                &disabled,
                original.byte_to_pos(fence.body.start),
                original.byte_to_pos(fence.body.end),
            ) && let Some((code, _)) = fence_input(&source[fence.body], fence.prefix)
            {
                *inputs.entry(fence.tag).or_default().entry(code).or_default() += 1;
            }
        }
        inputs
    });
    let equals_spacing = python_snippets::EqualsSpacing {
        keyword_argument: style.space_in_keyword_argument,
        named_parameter: style.space_in_named_parameter,
    };
    let mut replacements = Vec::new();
    for MarkdownFence { tag, body, prefix, marker } in fences {
        if !project.is_trusted() || std::time::Instant::now() >= deadline {
            return None;
        }
        let start = intermediate.byte_to_pos(body.start);
        let end = intermediate.byte_to_pos(body.end);
        if selected.as_ref().is_some_and(|s| s.start >= end || s.end <= start)
            || markdown_disabled_at(&disabled, start, end)
        {
            continue;
        }
        let resolved = project
            .languages
            .get(&LanguageId::new(&tag))
            .or_else(|| project.languages.get(&project.languages.detect(&path.with_extension(&tag), None)));
        let Some(lang) = resolved.filter(|lang| !matches!(lang.id.as_str(), "text" | "plaintext" | "markdown" | "mdx"))
        else {
            continue;
        };
        let Some(extension) = lang.extensions.first().filter(|ext| ext.bytes().all(|b| b.is_ascii_alphanumeric()))
        else {
            continue;
        };
        let Some((code, prefix_cols)) = fence_input(&text[body.clone()], prefix) else { continue };
        if let Some(inputs) = &mut original_inputs {
            let Some(count) = inputs.get_mut(&tag).and_then(|bodies| bodies.get_mut(&code)).filter(|n| **n > 0) else {
                continue;
            };
            *count -= 1;
        }
        let mut snippet = ide_text::Document::new(&code);
        let virtual_path = path.with_extension(format!("md-fence-{}.{extension}", start.line));
        let prefix_at = |line: u32| prefix_cols.get(line as usize).copied().unwrap_or_default();
        let snippet_range = selected.as_ref().map(|s| {
            let project_pos = |pos: Pos| {
                let line = pos.line - start.line;
                Pos::new(line, pos.col.saturating_sub(prefix_at(line)))
            };
            Range::new(project_pos(s.start.max(start)), project_pos(s.end.min(end)))
        });
        let lift = |edit: TextEdit| {
            let lift = |pos: Pos| Pos::new(start.line + pos.line, prefix_at(pos.line) + pos.col);
            let range = Range::new(lift(edit.range.start), lift(edit.range.end));
            if selected.as_ref().is_some_and(|s| range.start < s.start || s.end < range.end) {
                return None;
            }
            // Existing prefixes remain untouched. Reapply the container only
            // to newly introduced lines, not to the existing closing fence.
            let added_prefix = if edit.new_text.bytes().all(|b| b == b'\n') { prefix.trim_end() } else { prefix };
            let line_prefix = format!("\n{added_prefix}");
            let mut new_text = edit.new_text.replace('\n', &line_prefix);
            if range.end == end && edit.new_text.ends_with('\n') {
                new_text.truncate(new_text.len() - added_prefix.len());
            }
            Some(TextEdit { range, new_text })
        };
        if lang.id.as_str() == "python"
            && !settings.languages.plugin_formatters.get("python").is_some_and(|id| !id.is_empty())
        {
            let margin = formatter_right_margin(settings, project.documents.editorconfig(), &virtual_path, "python");
            let indent = settings
                .editor
                .code_style
                .languages
                .get("python")
                .and_then(|style| style.indent)
                .unwrap_or(4)
                .clamp(1, 16) as usize;
            let (syntax, language, snippet, code) = (syntax.clone(), lang.id.clone(), snippet.clone(), code.clone());
            let formatted = tokio::task::spawn_blocking(move || {
                python_snippets::edits(
                    &syntax,
                    &language,
                    &snippet,
                    &code,
                    margin,
                    indent,
                    equals_spacing,
                    snippet_range,
                    Some(deadline),
                )
            })
            .await
            .ok()?;
            if std::time::Instant::now() >= deadline {
                return None;
            }
            if let Some(edits) = formatted {
                if let Some(edits) = edits.into_iter().map(lift).collect::<Option<Vec<_>>>() {
                    replacements.extend(edits);
                }
                continue;
            }
        }
        let snippet_end = snippet.byte_to_pos(code.len());
        let virtual_source = FormatSource {
            path: virtual_path.into(),
            language: lang.id,
            text: code,
            doc: None,
            version: 0,
            read_only: false,
        };
        let Ok(Some(mut edits)) =
            provider_edits(host, window, project, virtual_source, settings.clone(), None, options.clone()).await
        else {
            continue;
        };
        if let Some(range) = snippet_range {
            edits.retain(|e| range.start <= e.range.start && e.range.end <= range.end);
        }
        if edits.is_empty() || snippet.apply_edits(&edits).is_err() {
            continue;
        }
        let formatted = snippet.text();
        // A formatter must not emit a line that can terminate the outer fence.
        if formatted.lines().any(|line| line.trim_start().starts_with(marker)) {
            continue;
        }
        if selected.is_some() {
            if !formatted.ends_with('\n') {
                let Some(last) =
                    edits.iter_mut().filter(|edit| edit.range.end == snippet_end).max_by_key(|edit| edit.range.start)
                else {
                    continue;
                };
                last.new_text.push('\n');
            }
            if let Some(edits) = edits.into_iter().map(lift).collect::<Option<Vec<_>>>() {
                replacements.extend(edits);
            }
            continue;
        }
        let body_text: String = formatted.lines().map(|line| format!("{prefix}{line}\n")).collect();
        if body_text != text[body] {
            replacements.push(TextEdit { range: Range::new(start, end), new_text: body_text });
        }
    }
    if replacements.is_empty() {
        return None;
    }
    if let Some(selection) = selection {
        // A whole-document diff can re-anchor an insertion to visually
        // identical text outside the selection (for example a quote prefix).
        // Lift disjoint edits through earlier Markdown edits instead.
        let mut edits = markdown_edits.to_vec();
        for edit in &replacements {
            let from = i64::from(intermediate.pos_to_offset(edit.range.start));
            let to = i64::from(intermediate.pos_to_offset(edit.range.end));
            let mut delta = 0;
            for change in &changes.changes {
                let start = i64::from(change.from) + delta;
                let end = start + change.insert.encode_utf16().count() as i64;
                if end < from || (end == from && from < to) {
                    delta += end - start - i64::from(change.to - change.from);
                } else if to < start || (to == start && from < to) {
                    break;
                } else {
                    return None;
                }
            }
            let start = original.offset_to_pos(u32::try_from(from - delta).ok()?);
            let end = original.offset_to_pos(u32::try_from(to - delta).ok()?);
            if selection.start <= start && end <= selection.end {
                edits.push(TextEdit { range: Range::new(start, end), new_text: edit.new_text.clone() });
            }
        }
        intermediate.apply_edits(&replacements).ok()?;
        let mut composed = original.clone();
        composed.apply_edits(&edits).ok()?;
        return (composed.text() == intermediate.text()).then_some(edits);
    }
    intermediate.apply_edits(&replacements).ok()?;
    Some(diff_edits(&original, &intermediate.text()))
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
    window: &str,
    project: &crate::Project,
    snap: FormatSource,
    settings: Settings,
    range: Option<Range>,
    options: FormatOptions,
) -> IdeResult<Option<Vec<TextEdit>>> {
    let doc = snap.doc;
    let language = project.languages.get(&snap.language);
    if options.tool.is_none()
        && let Some(id) = settings.languages.plugin_formatters.get(snap.language.as_str()).filter(|s| !s.is_empty())
    {
        if options.on_save && !settings.editor.format_on_save {
            return Ok(None);
        }
        if snap.read_only {
            return Err(IdeError::invalid("The file is read-only"));
        }
        let plugins = crate::plugins::editor_plugin_host()
            .ok_or_else(|| IdeError::not_found("The selected plugin formatter is unavailable"))?;
        let d = ide_plugin::ProviderDocument {
            path: snap.path.0,
            language: snap.language.0,
            version: u64::from(snap.version),
            text: snap.text,
        };
        let id = id.clone();
        let project_root = project.root.clone();
        let documents = project.documents.clone();
        return tokio::task::spawn_blocking(move || {
            let right_margin = formatter_right_margin(&settings, documents.editorconfig(), &d.path, &d.language);
            plugins.language_format(
                &id,
                Some(project_root),
                &d,
                range,
                ide_plugin::language_features::FormatOptions {
                    tab_size: options.tab_size,
                    insert_spaces: options.insert_spaces,
                    right_margin: Some(right_margin),
                },
            )
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
        .map(Some);
    }
    // A committed PHP-CS-Fixer configuration takes over Reformat Code for `.php` files.
    if options.tool.is_none()
        && snap.path.extension().is_some_and(|e| e == "php")
        && let Some(fixer) = formatter::php_cs_fixer(&snap.path)
    {
        if options.on_save && !settings.editor.format_on_save {
            return Ok(None);
        }
        host.require_trust(window)?;
        if snap.read_only {
            return Err(IdeError::invalid("The file is read-only"));
        }
        let php = ide_sdk::apply::setting_path(&project.root, &settings.languages.php.interpreter);
        let tools = Tools::new(&host.local_data_dir);
        let container = crate::ops::run::container::php_target(&settings);
        let (data_dir, root) = (host.data_dir.clone(), project.root.clone());
        let edits = tokio::task::spawn_blocking(move || match container {
            Some(target) => php_cs_fixer_container_edits(&data_dir, &root, &target, &fixer, &snap.path, &snap.text),
            None => php_cs_fixer_edits(&tools, php.as_deref(), &fixer, &snap.path, &snap.text),
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        if range.is_some() {
            project.sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Info,
                title: "PHP-CS-Fixer".into(),
                body: Some("PHP-CS-Fixer does not support selection formatting; formatted the whole file".into()),
            });
        }
        return Ok(Some(edits));
    }
    // CSharpier takes over Reformat Code for C# in projects that use it. It formats whole files
    // only, so ranges (a selection, generated code) stay with the language server, as in Rider.
    // It runs the project's tool, so Restricted Mode keeps the server too.
    if options.tool.is_none()
        && range.is_none()
        && project.require_trust().is_ok()
        && let Some(command) = csharpier_for(&Tools::new(&host.local_data_dir), &snap.path, &project.root)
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
        && (dprint.prefer || dprint_project(&snap.path, &project.root))
        && project.require_trust().is_ok();
    let mut selected = None;
    if forced_dprint || auto_dprint {
        host.require_trust(window)?;
        let tools = Tools::new(&host.local_data_dir);
        let custom = ide_sdk::apply::setting_path(&project.root, &dprint.path);
        let (path, root) = (snap.path.clone(), project.root.clone());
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
    // Black is selected only when configured or preferred: the Ruff server's formatting doesn't replace it.
    if let Some(tool) = selected
        && options.tool.is_none()
        && tool != ExternalFormatter::Dprint
        && tool != ExternalFormatter::Black
        && !settings.languages.formatter(tool).prefer
    {
        takes_over = project_takes_over(tool, snap.language.as_str(), &snap.path, || {
            let custom = ide_sdk::apply::setting_path(&project.root, &settings.languages.formatter(tool).path);
            Tools::new(&host.local_data_dir).formatter_command(tool.name(), &snap.path, custom.as_deref()).is_ok()
        });
        if !takes_over
            && match doc {
                Some(doc) => project.lsp.can_format(doc).await?,
                None => project.lsp.can_format_text(&snap.path, &snap.language).await,
            }
        {
            selected = None;
        }
    }
    let Some(selected) = selected else {
        if options.on_save && !settings.editor.format_on_save {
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
    host.require_trust(window)?;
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
    let mut custom = ide_sdk::apply::setting_path(&project.root, &tool_settings.path);
    if custom.is_none() && matches!(selected, ExternalFormatter::Ruff | ExternalFormatter::Black) {
        let (root, near, settings) =
            (project.root.clone(), snap.path.parent().map(Path::to_path_buf), settings.clone());
        custom = tokio::task::spawn_blocking(move || interpreter_tool(&root, near.as_deref(), &settings, tool))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?;
    }
    let tools = Tools::new(&host.local_data_dir);
    let unsupported_range = range.is_some() && !formatter::supports_range(tool, &config);
    let project_root = project.root.clone();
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
    if snap.language.as_str() != "python" || snap.read_only || project.require_trust().is_err() {
        return Ok(None);
    }
    let settings = project.settings.effective();
    let custom = ide_sdk::apply::setting_path(&project.root, &settings.languages.ruff.path);
    let configured = settings.languages.ruff.configuration_directory.clone();
    let root = project.root.clone();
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
        let root = dunce::canonicalize(dir.path()).unwrap();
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
}
