//! The .NET generator's templates: the project templates `dotnet new` has installed (the SDK's
//! own, workload and NuGet ones) and each one's options, read from the CLI's text output.
//!
//! The form keeps its fixed fields (`generators/dotnet.toml`) as the fallback. These fields replace
//! `template` and `lang` and add one field per template option, `opt:<template>:<flag>`, shown while
//! that template is chosen. The create step passes them as `--flag value` ([`template_args`]).

use crate::model::{ChoiceOption, Field, FieldKind, Values};
use ide_core::{CancellationToken, IdeResult};
use ide_tools::run_streamed;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Help requests running at once; each one starts a `dotnet` process.
const PARALLEL: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Template {
    pub name: String,
    /// The first short name, which `dotnet new` takes as the template.
    pub short: String,
    pub languages: Vec<String>,
    pub default_language: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum OptionKind {
    Choice(Vec<String>),
    Bool,
    Text,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TemplateOption {
    /// The long flag without `--`.
    pub flag: String,
    pub description: String,
    pub kind: OptionKind,
    pub default: String,
}

/// The character ranges of the dash runs of a table's `----  ----` rule.
fn column_ranges(rule: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, c) in rule.chars().chain(std::iter::once(' ')).enumerate() {
        match (c == '-', start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                out.push((s, i));
                start = None;
            }
            _ => {}
        }
    }
    out
}

fn cell(line: &str, (from, to): (usize, usize)) -> String {
    line.chars().skip(from).take(to - from).collect::<String>().trim().to_owned()
}

/// The templates of `dotnet new list`: a table whose columns the dash rule under the header delimits.
pub(crate) fn parse_list(text: &str) -> Vec<Template> {
    let lines: Vec<&str> = text.lines().collect();
    let Some(rule) = lines.iter().position(|l| l.starts_with('-') && l.trim().chars().all(|c| c == '-' || c == ' '))
    else {
        return Vec::new();
    };
    let ranges = column_ranges(lines[rule]);
    let header = rule.checked_sub(1).map(|i| lines[i]).unwrap_or_default();
    let column = |title: &str| ranges.iter().copied().find(|r| cell(header, *r).eq_ignore_ascii_case(title));
    let (Some(name), Some(short)) = (column("Template Name"), column("Short Name")) else { return Vec::new() };
    let language = column("Language");
    lines[rule + 1..]
        .iter()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|line| {
            let short = cell(line, short).split(',').next().unwrap_or_default().trim().to_owned();
            if short.is_empty() {
                return None;
            }
            let mut languages = Vec::new();
            let mut default_language = String::new();
            for l in language.map(|r| cell(line, r)).unwrap_or_default().split(',') {
                let l = l.trim();
                let bare = l.trim_start_matches('[').trim_end_matches(']');
                if bare.is_empty() {
                    continue;
                }
                if l.starts_with('[') {
                    default_language = bare.to_owned();
                }
                languages.push(bare.to_owned());
            }
            if default_language.is_empty() {
                default_language = languages.first().cloned().unwrap_or_default();
            }
            Some(Template { name: cell(line, name), short, languages, default_language })
        })
        .collect()
}

/// The `Template options:` of `dotnet new <template> --help`. Options of a type the form has no
/// field for (anything but choice, bool, text, number) are left out.
pub(crate) fn parse_help(text: &str) -> Vec<TemplateOption> {
    struct Pending {
        flag: String,
        description: String,
        kind: Option<String>,
        choices: Vec<String>,
        default: Option<String>,
    }
    fn finish(p: Pending, out: &mut Vec<TemplateOption>) {
        let kind = match p.kind.as_deref() {
            Some("bool") => OptionKind::Bool,
            Some("choice") if !p.choices.is_empty() => OptionKind::Choice(p.choices.clone()),
            Some("text" | "string" | "integer" | "int" | "float" | "hex") => OptionKind::Text,
            _ => return,
        };
        let default = match (&kind, p.default) {
            (OptionKind::Bool, d) => {
                if d.is_some_and(|d| d.eq_ignore_ascii_case("true")) { "true" } else { "false" }.into()
            }
            (OptionKind::Choice(c), Some(d)) if c.contains(&d) => d,
            (OptionKind::Choice(c), _) => c[0].clone(),
            (OptionKind::Text, d) => d.unwrap_or_default(),
        };
        out.push(TemplateOption { flag: p.flag, description: p.description, kind, default });
    }

    let mut out = Vec::new();
    let mut pending: Option<Pending> = None;
    let mut in_section = false;
    for line in text.lines() {
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();
        if indent == 0 && !trimmed.is_empty() {
            if in_section && let Some(p) = pending.take() {
                finish(p, &mut out);
            }
            in_section = trimmed == "Template options:";
            continue;
        }
        if !in_section || trimmed.is_empty() {
            continue;
        }
        if indent == 2 && trimmed.starts_with('-') {
            if let Some(p) = pending.take() {
                finish(p, &mut out);
            }
            let (signature, description) = trimmed.split_once("  ").unwrap_or((trimmed, ""));
            // `-au, --auth <A|B>`: the long flag is the token after the comma.
            let flag = signature
                .split(", ")
                .filter_map(|s| s.split_whitespace().next())
                .find_map(|s| s.strip_prefix("--"))
                .map(str::to_owned);
            pending = flag.map(|flag| Pending {
                flag,
                description: description.trim().to_owned(),
                kind: None,
                choices: Vec::new(),
                default: None,
            });
            continue;
        }
        let Some(p) = pending.as_mut() else { continue };
        if let Some(kind) = trimmed.strip_prefix("Type:") {
            p.kind = Some(kind.trim().to_ascii_lowercase());
        } else if let Some(default) = trimmed.strip_prefix("Default:") {
            p.default = Some(default.trim().to_owned());
        } else if p.kind.as_deref() == Some("choice") {
            if let Some(value) = trimmed.split_whitespace().next() {
                p.choices.push(value.to_owned());
            }
        } else if p.kind.is_none() {
            p.description.push(' ');
            p.description.push_str(trimmed);
        }
    }
    if let Some(p) = pending {
        finish(p, &mut out);
    }
    out
}

fn field(id: String, label: String, kind: FieldKind, default: String, hint: String, template: &str) -> Field {
    let visible = if template.is_empty() { Vec::new() } else { vec![template.to_owned()] };
    Field {
        id,
        label,
        kind,
        default,
        visible: BTreeMap::from([("template".to_owned(), visible)]),
        hint,
        remember: false,
    }
}

/// `use-program-main` → `Use program main`.
fn prettify(flag: &str) -> String {
    let words = flag.replace(['-', '_'], " ");
    let mut chars = words.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// The form fields for `templates` and their `options`: the template choice, a language choice for
/// templates that have several, and each template's options.
pub(crate) fn build_fields(
    templates: &[Template],
    options: &BTreeMap<(String, String), Vec<TemplateOption>>,
) -> Vec<Field> {
    let label = |t: &Template| {
        if templates.iter().filter(|o| o.name == t.name).count() > 1 {
            format!("{} ({})", t.name, t.short)
        } else {
            t.name.clone()
        }
    };
    let default = templates.iter().find(|t| t.short == "console").or(templates.first()).map(|t| t.short.clone());
    let mut out = vec![Field {
        id: "template".into(),
        label: "Template:".into(),
        kind: FieldKind::Choice {
            options: templates.iter().map(|t| ChoiceOption { value: t.short.clone(), label: label(t) }).collect(),
            segmented: false,
        },
        default: default.unwrap_or_default(),
        visible: BTreeMap::new(),
        hint: String::new(),
        remember: false,
    }];
    // The fixed `lang` field is replaced by per-template ones (`opt:<template>:language`).
    out.push(field(
        "lang".into(),
        "Language:".into(),
        FieldKind::Choice { options: Vec::new(), segmented: true },
        String::new(),
        String::new(),
        "",
    ));
    for t in templates {
        if t.languages.len() > 1 {
            out.push(field(
                format!("opt:{}:language", t.short),
                "Language:".into(),
                FieldKind::Choice {
                    options: t.languages.iter().map(|l| ChoiceOption { value: l.clone(), label: l.clone() }).collect(),
                    segmented: true,
                },
                t.default_language.clone(),
                String::new(),
                &t.short,
            ));
        }
        // Options differ by language (`--aot` has no F# console template): one field per flag,
        // shown for the languages that have it.
        let mut own: Vec<(TemplateOption, Vec<&str>)> = Vec::new();
        let mut languages: Vec<&str> = t.languages.iter().map(String::as_str).collect();
        languages.sort_by_key(|l| *l != t.default_language);
        for language in if languages.is_empty() { vec![""] } else { languages } {
            let key = (t.short.clone(), language.to_owned());
            for o in options.get(&key).into_iter().flatten() {
                match own.iter_mut().find(|(known, _)| known.flag == o.flag) {
                    Some((known, shown)) => {
                        shown.push(language);
                        // Choices one language lacks are not offered for all.
                        if let (OptionKind::Choice(a), OptionKind::Choice(b)) = (&mut known.kind, &o.kind) {
                            let common: Vec<String> = a.iter().filter(|v| b.contains(v)).cloned().collect();
                            if !common.is_empty() {
                                *a = common;
                            }
                            if !a.contains(&known.default) {
                                known.default = a[0].clone();
                            }
                        }
                    }
                    None => own.push((o.clone(), vec![language])),
                }
            }
        }
        // Choices, then switches, then free text; each in the template's own order.
        own.sort_by_key(|(o, _)| match o.kind {
            OptionKind::Choice(_) => 0,
            OptionKind::Bool => 1,
            OptionKind::Text => 2,
        });
        for (o, shown) in &own {
            let (kind, label) = match &o.kind {
                OptionKind::Choice(values) => (
                    FieldKind::Choice {
                        options: values.iter().map(|v| ChoiceOption { value: v.clone(), label: v.clone() }).collect(),
                        segmented: values.len() <= 3 && values.iter().all(|v| v.len() <= 12),
                    },
                    format!("{}:", prettify(&o.flag)),
                ),
                OptionKind::Bool => (FieldKind::Checkbox, prettify(&o.flag)),
                OptionKind::Text => (
                    FieldKind::Text { pattern: None, placeholder: String::new(), readonly: false },
                    format!("{}:", prettify(&o.flag)),
                ),
            };
            let mut f = field(
                format!("opt:{}:{}", t.short, o.flag),
                label,
                kind,
                o.default.clone(),
                o.description.clone(),
                &t.short,
            );
            if t.languages.len() > 1 && shown.len() < t.languages.len() {
                f.visible.insert(format!("opt:{}:language", t.short), shown.iter().map(|l| l.to_string()).collect());
            }
            out.push(f);
        }
    }
    out
}

/// `--flag=value` for the options of the template chosen in field `template_field`. The `=` form
/// keeps a value that starts with `-` from being read as another option.
pub(crate) fn template_args(values: &Values, template_field: &str) -> Vec<String> {
    let Some(template) = values.get(template_field) else { return Vec::new() };
    let prefix = format!("opt:{template}:");
    values
        .iter()
        .filter_map(|(k, v)| Some((k.strip_prefix(&prefix)?, v.trim())))
        .filter(|(_, v)| !v.is_empty())
        .map(|(flag, v)| format!("--{flag}={v}"))
        .collect()
}

/// Appends `extra` (`--flag=value`) to `args`, dropping an earlier `--flag value` / `--flag=value`
/// of the same flag, so a template's own option replaces a fixed argument.
pub(crate) fn merge_args(args: &mut Vec<String>, extra: Vec<String>) {
    for flag in extra.iter().filter_map(|a| a.split_once('=').map(|(f, _)| f)) {
        let mut i = 0;
        while i < args.len() {
            if args[i] == flag {
                args.drain(i..(i + 2).min(args.len()));
            } else if args[i].split_once('=').is_some_and(|(f, _)| f == flag) {
                args.remove(i);
            } else {
                i += 1;
            }
        }
    }
    args.extend(extra);
}

/// An empty folder to run `dotnet` in, holding the `global.json` that pins the chosen SDK, so the
/// listed templates and defaults are those of the SDK that creates the project.
struct Sandbox(std::path::PathBuf);

impl Sandbox {
    fn new(sdk: &str) -> std::io::Result<Self> {
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("openidea-dotnet-new-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        let sandbox = Sandbox(dir);
        if !sdk.is_empty() {
            let pin = serde_json::json!({ "sdk": { "version": sdk, "rollForward": "latestFeature" } });
            std::fs::write(sandbox.0.join("global.json"), pin.to_string())?;
        }
        Ok(sandbox)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs `dotnet new <args>` and returns its output; `None` when it fails or is cancelled (the
/// process is killed then).
type Runner<'a> = dyn Fn(&[&str]) -> Option<String> + Sync + 'a;

fn runner<'a>(
    program: &'a Path,
    dir: &'a Path,
    cancel: &'a CancellationToken,
) -> impl Fn(&[&str]) -> Option<String> + 'a {
    move |args| {
        let mut cmd = Command::new(program);
        cmd.arg("new")
            .args(args)
            .current_dir(dir)
            .env("PATH", ide_core::process::host_var_os("PATH").unwrap_or_default())
            .env("DOTNET_CLI_UI_LANGUAGE", "en")
            .env("DOTNET_NOLOGO", "1")
            .env("DOTNET_CLI_TELEMETRY_OPTOUT", "1");
        run_streamed(cmd, cancel, &|_| {}).ok()
    }
}

/// The help of a template in one language (`""`: its only one).
fn help(run: &Runner, short: &str, language: &str) -> Option<String> {
    let mut args = vec![short, "--help"];
    if !language.is_empty() {
        args.extend(["--language", language]);
    }
    run(&args)
}

/// A template's name as its help states it (`ASP.NET Core Web API (C#)` → `ASP.NET Core Web API`).
pub(crate) fn parse_help_name(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let name = line.strip_suffix(')').and_then(|l| l.rsplit_once(" (")).map_or(line, |(name, _)| name);
    Some(name.to_owned())
}

/// The form fields for the templates `run` lists, or none when it lists none.
fn load(run: &Runner, cancel: &CancellationToken) -> IdeResult<Vec<Field>> {
    let Some(list) = run(&["list", "--type", "project"]) else { return Ok(Vec::new()) };
    let mut templates = parse_list(&list);
    if templates.is_empty() {
        return Ok(Vec::new());
    }
    // A template's options depend on the language, so each language is read.
    let jobs: Vec<(String, String)> = templates
        .iter()
        .flat_map(|t| match t.languages.len() {
            0 | 1 => vec![(t.short.clone(), String::new())],
            _ => t.languages.iter().map(|l| (t.short.clone(), l.clone())).collect(),
        })
        .collect();
    let next = AtomicUsize::new(0);
    let helps = Mutex::new(BTreeMap::new());
    std::thread::scope(|scope| {
        for _ in 0..PARALLEL.min(jobs.len()) {
            scope.spawn(|| {
                while !cancel.is_cancelled() {
                    let Some((short, language)) = jobs.get(next.fetch_add(1, Ordering::Relaxed)) else { break };
                    let text = help(run, short, language);
                    helps.lock().unwrap_or_else(|e| e.into_inner()).insert((short.clone(), language.clone()), text);
                }
            });
        }
    });
    if cancel.is_cancelled() {
        return Err(ide_core::IdeError::cancelled());
    }
    let helps = helps.into_inner().unwrap_or_else(|e| e.into_inner());
    // The list shortens long names (`ASP.NET Core Web App (Model-Vi...`); the help has them whole.
    for t in templates.iter_mut().filter(|t| t.name.ends_with("...")) {
        let language = if t.languages.len() > 1 { t.default_language.as_str() } else { "" };
        if let Some(name) =
            helps.get(&(t.short.clone(), language.to_owned())).and_then(Option::as_deref).and_then(parse_help_name)
        {
            t.name = name;
        }
    }
    let options = helps.into_iter().filter_map(|(k, text)| Some((k, parse_help(&text?)))).collect();
    Ok(build_fields(&templates, &options))
}

/// How long a listing is reused: it only changes when templates are installed or removed.
const CACHE_FOR: Duration = Duration::from_secs(120);

type Listings = HashMap<String, (Instant, Vec<Field>)>;

fn listings() -> &'static Mutex<Listings> {
    static LISTINGS: OnceLock<Mutex<Listings>> = OnceLock::new();
    LISTINGS.get_or_init(Mutex::default)
}

/// The installed templates with their options. Empty (the form keeps its fixed fields) when `dotnet`
/// is missing or lists no templates.
pub(crate) fn fields(values: &Values, cancel: &CancellationToken) -> IdeResult<Vec<Field>> {
    let path = ide_core::process::host_var_os("PATH").unwrap_or_default();
    let Some(program) = ide_core::process::find_executable("dotnet", &path) else { return Ok(Vec::new()) };
    let sdk = values.get("sdk").map(|s| s.trim()).unwrap_or_default();
    let key = format!("{}\0{sdk}", program.display());
    let cached = listings()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .filter(|(at, _)| at.elapsed() < CACHE_FOR)
        .map(|(_, f)| f.clone());
    if let Some(fields) = cached {
        return Ok(fields);
    }
    let Ok(sandbox) = Sandbox::new(sdk) else { return Ok(Vec::new()) };
    let fields = load(&runner(&program, &sandbox.0, cancel), cancel)?;
    if !fields.is_empty() {
        listings().lock().unwrap_or_else(|e| e.into_inner()).insert(key, (Instant::now(), fields.clone()));
    }
    Ok(fields)
}

/// Removes the options of the chosen template that still have the default the form showed, so the
/// created project gets what the SDK that creates it defaults to (the form's SDK may be another one
/// than a parent folder's `global.json` selects). Unchanged when the defaults cannot be read.
pub(crate) fn without_defaults(values: &mut Values, cancel: &CancellationToken) {
    let Some(template) = values.get("template").cloned() else { return };
    if !values.keys().any(|k| k.starts_with(&format!("opt:{template}:"))) {
        return;
    }
    let path = ide_core::process::host_var_os("PATH").unwrap_or_default();
    let Some(program) = ide_core::process::find_executable("dotnet", &path) else { return };
    let sdk = values.get("sdk").map(|s| s.trim().to_owned()).unwrap_or_default();
    let Ok(sandbox) = Sandbox::new(&sdk) else { return };
    let run = runner(&program, &sandbox.0, cancel);
    let language = values.get(&format!("opt:{template}:language")).cloned().unwrap_or_default();
    let Some(text) = help(&run, &template, &language).or_else(|| help(&run, &template, "")) else { return };
    for o in parse_help(&text) {
        let key = format!("opt:{template}:{}", o.flag);
        if values.get(&key) == Some(&o.default) {
            values.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Values;

    const LIST: &str = include_str!("../tests/fixtures/dotnet-new-list.txt");
    const WEBAPI: &str = include_str!("../tests/fixtures/dotnet-new-webapi-help.txt");
    const CONSOLE: &str = include_str!("../tests/fixtures/dotnet-new-console-help.txt");
    const BLAZOR: &str = include_str!("../tests/fixtures/dotnet-new-blazor-help.txt");

    fn option<'a>(options: &'a [TemplateOption], flag: &str) -> &'a TemplateOption {
        options.iter().find(|o| o.flag == flag).unwrap_or_else(|| panic!("no --{flag}"))
    }

    #[test]
    fn the_list_table_becomes_templates() {
        let templates = parse_list(LIST);
        assert!(templates.len() > 20);
        let razor = templates.iter().find(|t| t.name == "ASP.NET Core Web App (Razor Pages)").unwrap();
        // The first short name is the one `dotnet new` is called with.
        assert_eq!(razor.short, "webapp");
        assert_eq!(razor.languages, ["C#"]);
        let console = templates.iter().find(|t| t.short == "console").unwrap();
        assert_eq!(console.name, "Console App");
        assert_eq!(console.languages, ["C#", "F#", "VB"]);
        assert_eq!(console.default_language, "C#");
        assert!(templates.iter().any(|t| t.short == "worker"));
        assert!(templates.iter().any(|t| t.short == "grpc"));
    }

    #[test]
    fn a_template_without_languages_or_with_a_default_other_than_the_first() {
        let list = "\
Template Name  Short Name  Language    Tags\n\
-------------  ----------  ----------  ----\n\
Some Template  some,st     C#,[F#]     Web \n\
Other          other                   Cfg \n";
        let templates = parse_list(list);
        assert_eq!(templates[0].short, "some");
        assert_eq!(templates[0].default_language, "F#");
        assert_eq!(templates[1].languages, Vec::<String>::new());
        assert_eq!(templates[1].default_language, "");
    }

    #[test]
    fn unrecognised_list_output_has_no_templates() {
        assert!(parse_list("").is_empty());
        assert!(parse_list("No templates found matching: --type='project'.").is_empty());
        assert!(parse_list("Template Name\n-------------\nA\n").is_empty());
    }

    #[test]
    fn help_options_get_their_types_and_defaults() {
        let options = parse_help(WEBAPI);
        let auth = option(&options, "auth");
        assert_eq!(
            auth.kind,
            OptionKind::Choice(["None", "IndividualB2C", "SingleOrg", "Windows"].map(String::from).to_vec())
        );
        assert_eq!(auth.default, "None");
        assert_eq!(auth.description, "The type of authentication to use");
        let framework = option(&options, "framework");
        assert!(matches!(&framework.kind, OptionKind::Choice(v) if v.iter().any(|f| f.starts_with("net1"))));
        assert!(framework.default.starts_with("net1"));
        assert_eq!(option(&options, "no-https").kind, OptionKind::Bool);
        assert_eq!(option(&options, "no-https").default, "false");
        let b2c = option(&options, "aad-b2c-instance");
        assert_eq!(b2c.kind, OptionKind::Text);
        assert_eq!(b2c.default, "https://qualified.domain.name.b2clogin.com/");
        // Neither the general `Options:` nor the language note are template options.
        assert!(options.iter().all(|o| !["name", "output", "language", "dry-run"].contains(&o.flag.as_str())));
    }

    #[test]
    fn text_without_a_default_and_switches_of_a_console_app() {
        let options = parse_help(CONSOLE);
        assert_eq!(option(&options, "langVersion").default, "");
        assert_eq!(option(&options, "langVersion").kind, OptionKind::Text);
        assert_eq!(option(&options, "aot").kind, OptionKind::Bool);
        assert_eq!(option(&options, "use-program-main").default, "false");
    }

    #[test]
    fn choices_keep_their_values_not_descriptions() {
        let options = parse_help(BLAZOR);
        let interactivity = option(&options, "interactivity");
        let OptionKind::Choice(values) = &interactivity.kind else { panic!("{interactivity:?}") };
        assert!(values.iter().all(|v| !v.contains(' ')), "{values:?}");
        assert!(values.contains(&interactivity.default));
    }

    #[test]
    fn unknown_option_types_are_skipped_and_a_missing_section_is_empty() {
        let help = "Template options:\n  --x <x>  an odd one\n         Type: lexical\n         Default: a\n  --y  a switch\n      Type: bool\n      Default: true\n";
        let options = parse_help(help);
        assert_eq!(options.len(), 1);
        assert_eq!((options[0].flag.as_str(), options[0].default.as_str()), ("y", "true"));
        assert!(parse_help("").is_empty());
        assert!(parse_help("Usage:\n  dotnet new x\n").is_empty());
    }

    #[test]
    fn fields_show_options_only_for_their_template() {
        let templates = parse_list(LIST);
        let mut options = BTreeMap::new();
        let key = |short: &str, language: &str| (short.to_owned(), language.to_owned());
        options.insert(key("webapi", "C#"), parse_help(WEBAPI));
        options.insert(key("console", "C#"), parse_help(CONSOLE));
        // The F# console app has no `--aot`.
        let fsharp: Vec<TemplateOption> = parse_help(CONSOLE).into_iter().filter(|o| o.flag != "aot").collect();
        options.insert(key("console", "VB"), fsharp.clone());
        options.insert(key("console", "F#"), fsharp);
        let fields = build_fields(&templates, &options);

        let template = &fields[0];
        assert_eq!((template.id.as_str(), template.default.as_str()), ("template", "console"));
        let FieldKind::Choice { options: choices, .. } = &template.kind else { panic!() };
        assert!(choices.iter().any(|c| c.value == "worker" && c.label == "Worker Service"));
        // The fixed language field is hidden for every template.
        let lang = &fields[1];
        assert_eq!(lang.id, "lang");
        assert!(lang.visible["template"].is_empty());

        let aot = fields.iter().find(|f| f.id == "opt:console:aot").unwrap();
        assert!(matches!(aot.kind, FieldKind::Checkbox));
        assert_eq!(aot.visible["template"], ["console"]);
        assert_eq!(aot.visible["opt:console:language"], ["C#"]);
        // An option every language has needs no language condition.
        let framework = fields.iter().find(|f| f.id == "opt:console:framework").unwrap();
        assert!(!framework.visible.contains_key("opt:console:language"));
        assert_eq!(aot.label, "Aot");
        assert!(aot.hint.contains("native AOT"));
        let language = fields.iter().find(|f| f.id == "opt:webapi:language").unwrap();
        assert_eq!(language.default, "C#");
        // A C#-only template has no language choice.
        assert!(fields.iter().all(|f| f.id != "opt:grpc:language"));
        // Choices come before switches, and those before text.
        let order: Vec<&str> =
            fields.iter().filter(|f| f.id.starts_with("opt:webapi:")).map(|f| f.id.as_str()).collect();
        let first_bool = order.iter().position(|id| *id == "opt:webapi:no-https").unwrap();
        assert!(order.iter().position(|id| *id == "opt:webapi:auth").unwrap() < first_bool);
        assert!(first_bool < order.iter().position(|id| *id == "opt:webapi:aad-b2c-instance").unwrap());
    }

    #[test]
    fn templates_sharing_a_name_show_their_short_names() {
        let t = |short: &str| Template {
            name: "Same".into(),
            short: short.into(),
            languages: vec![],
            default_language: String::new(),
        };
        let fields = build_fields(&[t("a"), t("b")], &BTreeMap::new());
        let FieldKind::Choice { options, .. } = &fields[0].kind else { panic!() };
        assert_eq!(options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(), ["Same (a)", "Same (b)"]);
        assert_eq!(fields[0].default, "a");
    }

    #[test]
    fn arguments_come_from_the_chosen_templates_options_only() {
        let values: Values = [
            ("template", "webapi"),
            ("opt:webapi:auth", "None"),
            ("opt:webapi:no-https", "true"),
            ("opt:webapi:aad-instance", "  "),
            ("opt:console:aot", "true"),
            ("lang", "C#"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        assert_eq!(template_args(&values, "template"), ["--auth=None", "--no-https=true"]);
        assert!(template_args(&Values::new(), "template").is_empty());
    }

    fn strings(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_templates_option_replaces_a_fixed_argument_of_the_same_flag() {
        let mut args = strings(&["new", "console", "--language", "C#", "--name", "A"]);
        merge_args(&mut args, strings(&["--language=F#", "--framework=net10.0"]));
        assert_eq!(args, ["new", "console", "--name", "A", "--language=F#", "--framework=net10.0"]);
        let mut args = strings(&["--language=C#", "--language"]);
        merge_args(&mut args, strings(&["--language=VB"]));
        assert_eq!(args, ["--language=VB"]);
        let mut args = strings(&["--output", "."]);
        merge_args(&mut args, Vec::new());
        assert_eq!(args, ["--output", "."]);
    }

    #[test]
    fn values_starting_with_a_dash_stay_values() {
        let values: Values = [("template", "console"), ("opt:console:langVersion", "-x")]
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        assert_eq!(template_args(&values, "template"), ["--langVersion=-x"]);
    }

    #[test]
    fn the_name_is_read_from_the_first_help_line() {
        assert_eq!(parse_help_name(WEBAPI).as_deref(), Some("ASP.NET Core Web API"));
        assert_eq!(parse_help_name("\n  Plain name\nAuthor: x").as_deref(), Some("Plain name"));
        assert_eq!(parse_help_name(""), None);
    }

    /// A `dotnet new` that answers from the captured output, and from `extra` by arguments.
    fn fake<'a>(list: &'a str, extra: &'a [(&'a str, &'a str)]) -> impl Fn(&[&str]) -> Option<String> + Sync + 'a {
        move |args| {
            if args.first() == Some(&"list") {
                return Some(list.to_owned());
            }
            let key = args.join(" ");
            if let Some((_, text)) = extra.iter().find(|(k, _)| *k == key) {
                return Some(text.to_string());
            }
            match args.first().copied() {
                Some("webapi") => Some(WEBAPI.to_owned()),
                Some("console") => Some(CONSOLE.to_owned()),
                Some("blazor") => Some(BLAZOR.to_owned()),
                _ => None,
            }
        }
    }

    #[test]
    fn output_that_lists_no_template_leaves_the_fixed_fields() {
        let cancel = CancellationToken::new();
        // `dotnet new list` exits 0 with text that is not a table, or with a table without rows.
        for text in ["", "No templates found matching: --type='project'.", "Template Name  Short Name\n---  ---\n"] {
            assert!(load(&fake(text, &[]), &cancel).unwrap().is_empty(), "{text:?}");
        }
        // `dotnet new list` failing.
        assert!(load(&|_: &[&str]| None, &cancel).unwrap().is_empty());
    }

    #[test]
    fn a_shortened_list_name_is_taken_from_the_help() {
        let list = "\
Template Name                      Short Name  Language  Tags\n\
---------------------------------  ----------  --------  ----\n\
ASP.NET Core Web API (nat...       webapi      [C#]      Web \n";
        let fields = load(&fake(list, &[]), &CancellationToken::new()).unwrap();
        let FieldKind::Choice { options, .. } = &fields[0].kind else { panic!() };
        assert_eq!(options[0].label, "ASP.NET Core Web API");
    }

    #[test]
    fn a_cancelled_listing_is_an_error() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(load(&fake(LIST, &[]), &cancel).is_err());
    }

    #[test]
    fn a_choice_shared_by_languages_offers_only_the_values_all_of_them_have() {
        let help = |choices: &[&str]| {
            let values: String = choices.iter().map(|c| format!("                {c}  d\n")).collect();
            format!(
                "Template options:\n  --kind <k>  Kind\n              Type: choice\n{values}              Default: {}\n",
                choices[0]
            )
        };
        let (csharp, fsharp) = (help(&["a", "b", "c"]), help(&["b", "c"]));
        let list = "\
Template Name  Short Name  Language    Tags\n\
-------------  ----------  ----------  ----\n\
Thing          thing       [C#],F#     Web \n";
        let extra = [("thing --help --language C#", csharp.as_str()), ("thing --help --language F#", fsharp.as_str())];
        let fields = load(&fake(list, &extra), &CancellationToken::new()).unwrap();
        let kind = fields.iter().find(|f| f.id == "opt:thing:kind").unwrap();
        let FieldKind::Choice { options, .. } = &kind.kind else { panic!() };
        assert_eq!(options.iter().map(|o| o.value.as_str()).collect::<Vec<_>>(), ["b", "c"]);
        // C#'s default `a` is not offered, so the form starts on the first value left.
        assert_eq!(kind.default, "b");
    }
}
