//! The built-in generators: `generators/<id>.toml`, embedded at build time.

use crate::model::{ChoiceOption, Def, Field, FieldDef, FieldKind, FieldKindDef, GeneratorInfo, OptionDef, When};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

macro_rules! generators {
    ($($id:literal),* $(,)?) => {
        &[$(($id, include_str!(concat!("../../../generators/", $id, ".toml")))),*]
    };
}

pub(crate) const SOURCES: &[(&str, &str)] = generators![
    "empty",
    // JVM
    "java",
    "kotlin",
    "spring-boot",
    "quarkus",
    "micronaut",
    "maven-archetype",
    "ktor",
    "android",
    "scala",
    // Python
    "python",
    "django",
    "fastapi",
    "flask",
    // JavaScript / TypeScript
    "node",
    "vite",
    "nextjs",
    "nuxt",
    "angular",
    "sveltekit",
    "astro",
    "nestjs",
    "express",
    "fastify",
    "hono",
    "elysia",
    "vue",
    "expo",
    "electron",
    // Systems
    "go",
    "rust",
    "cpp",
    "zig",
    "odin",
    // .NET
    "dotnet",
    // PHP
    "php",
    "laravel",
    "symfony",
    "codeigniter",
    "cakephp",
    // Ruby
    "ruby",
    "rails",
    // Mobile / other
    "dart",
    "flutter",
    "swift",
    "apple-app",
    "apple-framework",
    "elixir",
    "phoenix",
    "gleam",
    "haskell",
    "html",
    // IDE
    "openidea-plugin",
];

pub(crate) fn parse(id: &str, source: &str) -> Result<Def, String> {
    let def: Def = toml::from_str(source).map_err(|e| format!("generators/{id}.toml: {e}"))?;
    if def.id != id {
        return Err(format!("generators/{id}.toml: id is `{}`", def.id));
    }
    Ok(def)
}

pub(crate) fn defs() -> &'static [Arc<Def>] {
    static DEFS: OnceLock<Vec<Arc<Def>>> = OnceLock::new();
    DEFS.get_or_init(|| {
        SOURCES
            .iter()
            .filter_map(|(id, source)| {
                parse(id, source).inspect_err(|e| tracing::error!("skipping generator: {e}")).ok().map(Arc::new)
            })
            .collect()
    })
}

struct PluginEntry {
    seq: u64,
    plugin_id: String,
    def: Arc<Def>,
}

fn plugin_entries() -> &'static RwLock<Vec<PluginEntry>> {
    static ENTRIES: OnceLock<RwLock<Vec<PluginEntry>>> = OnceLock::new();
    ENTRIES.get_or_init(|| RwLock::new(Vec::new()))
}

/// Authorization policy enforced before running plugin-contributed project generators
/// or fetching their `[[remote-fields]]`. Without a policy installed by the plugin host,
/// plugin generators cannot execute programs or perform network requests.
pub trait PluginPolicy: Send + Sync {
    /// Verifies `process:<program>` for `plugin_id` and returns the pinned executable path.
    fn resolve_program(&self, plugin_id: &str, program: &str) -> Result<std::path::PathBuf, String>;
    /// Returns whether `plugin_id` holds a `net:<host>` grant covering `host`.
    fn allow_net(&self, plugin_id: &str, host: &str) -> bool;
}

fn policy_slot() -> &'static RwLock<Option<Arc<dyn PluginPolicy>>> {
    static POLICY: OnceLock<RwLock<Option<Arc<dyn PluginPolicy>>>> = OnceLock::new();
    POLICY.get_or_init(|| RwLock::new(None))
}

/// Installs the host's authorization policy for plugin project generators.
///
/// Stored in a process-global slot intended to be set once by the IDE host;
/// calling it again replaces the previous policy.
pub fn set_plugin_policy(policy: Arc<dyn PluginPolicy>) {
    if let Ok(mut guard) = policy_slot().write() {
        *guard = Some(policy);
    }
}

pub(crate) fn plugin_policy() -> Option<Arc<dyn PluginPolicy>> {
    policy_slot().read().ok()?.clone()
}

static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);

/// A validated project generator contributed by a plugin (`[[contributes.projectGenerators]]`).
#[derive(Debug)]
pub struct ParsedGenerator {
    def: Def,
    programs: Vec<String>,
    remote_hosts: Vec<String>,
}

impl ParsedGenerator {
    pub fn id(&self) -> &str {
        &self.def.id
    }

    pub fn icon(&self) -> &str {
        &self.def.icon
    }

    /// Attaches a sanitized inline SVG icon read from the plugin package.
    pub fn set_icon_svg(&mut self, svg: String) {
        self.def.icon_svg = Some(svg);
    }

    /// Literal program names referenced by `requires`, `steps`, and `after`
    /// (used by the plugin host to derive `process:<program>` capabilities).
    pub fn programs(&self) -> &[String] {
        &self.programs
    }

    /// Validated HTTPS hosts referenced by `[[remote-fields]]` (used to derive `net:<host>` capabilities).
    pub fn remote_hosts(&self) -> &[String] {
        &self.remote_hosts
    }
}

pub(crate) fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\\') {
        return false;
    }
    // Reject Windows drive prefixes (e.g. `C:foo`, `D:/bar`) even on Unix.
    if rel.as_bytes().get(1) == Some(&b':') && rel.as_bytes()[0].is_ascii_alphabetic() {
        return false;
    }
    let mut has_component = false;
    for c in std::path::Path::new(rel).components() {
        match c {
            std::path::Component::Normal(_) => has_component = true,
            _ => return false,
        }
    }
    has_component
}

fn validate_remote_host(host: &str) -> Option<String> {
    let valid = !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    valid.then(|| host.to_ascii_lowercase())
}

fn validate_plugin_program(gen_id: &str, section: &str, raw: &str) -> Result<String, String> {
    let p = raw.trim();
    if p.is_empty() {
        return Err(format!("generator {gen_id:?}: empty program in `{section}`"));
    }
    if p.contains("{{") || p.contains("}}") {
        return Err(format!(
            "generator {gen_id:?}: templated program {p:?} in `{section}` is not allowed for plugin generators"
        ));
    }
    if p.contains(char::is_whitespace) {
        return Err(format!("generator {gen_id:?}: program {p:?} in `{section}` must be a single executable name"));
    }
    Ok(p.to_owned())
}

/// Parses and validates a plugin-contributed generator TOML (same schema as `generators/<id>.toml`).
pub fn parse_plugin_generator(source: &str) -> Result<ParsedGenerator, String> {
    let def: Def = toml::from_str(source).map_err(|e| format!("invalid project generator TOML: {e}"))?;
    if def.id.trim().is_empty()
        || def.id == "xcode"
        || !def.id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(format!(
            "invalid generator id {:?}: expected lowercase ASCII, digits, `-` or `_` (not `xcode`)",
            def.id
        ));
    }
    if SOURCES.iter().any(|(builtin_id, _)| *builtin_id == def.id) {
        return Err(format!("generator id {:?} conflicts with a built-in project generator", def.id));
    }
    if def.name.trim().is_empty() {
        return Err(format!("generator {:?} has an empty name", def.id));
    }
    if def.group.trim().is_empty() {
        return Err(format!("generator {:?} has an empty group", def.id));
    }
    if def.service.is_some() {
        return Err(format!(
            "generator {:?}: `[service]` is not supported for plugin generators; use `[[remote-fields]]` and `[[steps]]`",
            def.id
        ));
    }
    for f in &def.files {
        if !is_safe_rel_path(&f.path) {
            return Err(format!("generator {:?}: invalid file path {:?}", def.id, f.path));
        }
    }

    let mut programs = BTreeSet::new();
    for r in &def.requires {
        programs.insert(validate_plugin_program(&def.id, "requires", &r.program)?);
    }
    for (section, steps) in [("steps", &def.steps), ("after", &def.after)] {
        for s in steps {
            if s.package.is_some() {
                for runner in ["npx", "pnpm", "bunx"] {
                    programs.insert(runner.to_owned());
                }
            } else {
                programs.insert(validate_plugin_program(&def.id, section, &s.program)?);
            }
        }
    }

    let mut remote_hosts = BTreeSet::new();
    for rf in &def.remote_fields {
        if rf.id.trim().is_empty() || rf.value_key.trim().is_empty() {
            return Err(format!("generator {:?}: remote-field needs non-empty `id` and `value-key`", def.id));
        }
        let parsed = url::Url::parse(&rf.url)
            .map_err(|e| format!("generator {:?}: remote-field {:?} has invalid url: {e}", def.id, rf.id))?;
        if parsed.scheme() != "https" {
            return Err(format!("generator {:?}: remote-field {:?} url must use https://", def.id, rf.id));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(format!("generator {:?}: remote-field {:?} url must not contain user info", def.id, rf.id));
        }
        let Some(host) = parsed.host_str().and_then(validate_remote_host) else {
            return Err(format!("generator {:?}: remote-field {:?} url has an invalid host", def.id, rf.id));
        };
        remote_hosts.insert(host);
    }

    Ok(ParsedGenerator {
        def,
        programs: programs.into_iter().collect(),
        remote_hosts: remote_hosts.into_iter().collect(),
    })
}

/// Registers a validated plugin generator in the global New Project catalog.
/// Returns a handle passed to [`unregister_plugin_generator`] on plugin unload.
pub fn register_plugin_generator(plugin_id: &str, generator: ParsedGenerator) -> u64 {
    let seq = NEXT_SEQ.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut guard) = plugin_entries().write() {
        if let Some(existing) = guard.iter().find(|e| e.def.id == generator.def.id) {
            tracing::warn!(
                generator_id = %generator.def.id,
                plugin = %plugin_id,
                existing_plugin = %existing.plugin_id,
                "duplicate plugin project generator id; first registration takes precedence"
            );
        }
        guard.push(PluginEntry { seq, plugin_id: plugin_id.to_owned(), def: Arc::new(generator.def) });
    }
    seq
}

/// Removes a previously registered plugin generator from the catalog.
pub fn unregister_plugin_generator(seq: u64) {
    if let Ok(mut guard) = plugin_entries().write() {
        guard.retain(|e| e.seq != seq);
    }
}

pub(crate) fn def_entry(id: &str) -> Option<(Option<String>, Arc<Def>)> {
    if let Some(d) = defs().iter().find(|d| d.id == id) {
        return Some((None, Arc::clone(d)));
    }
    plugin_entries()
        .read()
        .ok()?
        .iter()
        .find(|e| e.def.id == id)
        .map(|e| (Some(e.plugin_id.clone()), Arc::clone(&e.def)))
}

#[cfg(test)]
pub(crate) fn def(id: &str) -> Option<Arc<Def>> {
    def_entry(id).map(|(_, d)| d)
}

pub(crate) fn when_map(when: &When) -> BTreeMap<String, Vec<String>> {
    when.iter().map(|(k, v)| (k.clone(), v.values())).collect()
}

pub(crate) fn field(def: &FieldDef) -> Field {
    let kind = match &def.kind {
        FieldKindDef::Text { pattern, placeholder, readonly } => {
            FieldKind::Text { pattern: pattern.clone(), placeholder: placeholder.clone(), readonly: *readonly }
        }
        FieldKindDef::Choice { options, segmented } => FieldKind::Choice {
            options: options
                .iter()
                .map(|o| match o {
                    OptionDef::Value(v) => ChoiceOption { value: v.clone(), label: v.clone() },
                    OptionDef::Labeled { value, label } => ChoiceOption { value: value.clone(), label: label.clone() },
                })
                .collect(),
            segmented: *segmented,
        },
        FieldKindDef::Checkbox => FieldKind::Checkbox,
        FieldKindDef::Sdk { sdk, version, min } => {
            FieldKind::Sdk { sdk: sdk.clone(), version: *version, min: min.clone() }
        }
    };
    Field {
        id: def.id.clone(),
        label: def.label.clone(),
        kind,
        default: def.default.clone(),
        visible: when_map(&def.visible),
        hint: def.hint.clone(),
        remember: def.remember,
    }
}

pub(crate) fn info(def: &Def) -> GeneratorInfo {
    GeneratorInfo {
        id: def.id.clone(),
        name: def.name.clone(),
        group: def.group.clone(),
        icon: def.icon.clone(),
        icon_svg: def.icon_svg.clone(),
        order: def.order,
        description: def.description.clone(),
        platforms: def.platforms.clone(),
        section: def.section.clone(),
        name_pattern: def.name_pattern.clone(),
        git: def.git,
        fields: def.fields.iter().map(field).collect(),
        directory: def.directory.clone(),
        dynamic: def.service.is_some() || !def.remote_fields.is_empty(),
    }
}

/// Every generator (built-in + active plugins), in list order: by group as first listed, then `order`.
pub fn catalog() -> Vec<GeneratorInfo> {
    let builtins = defs();
    let mut seen: BTreeSet<String> = builtins.iter().map(|d| d.id.clone()).collect();
    let mut all: Vec<Arc<Def>> = builtins.to_vec();

    if let Ok(plugins) = plugin_entries().read() {
        for entry in plugins.iter() {
            if seen.insert(entry.def.id.clone()) {
                all.push(Arc::clone(&entry.def));
            }
        }
    }

    let group_rank = |g: &str| builtins.iter().position(|d| d.group == g).unwrap_or(usize::MAX);
    let mut out: Vec<GeneratorInfo> = all.iter().map(|d| info(d)).collect();
    out.sort_by(|a, b| {
        group_rank(&a.group)
            .cmp(&group_rank(&b.group))
            .then_with(|| a.group.cmp(&b.group))
            .then(a.order.cmp(&b.order))
            .then_with(|| a.name.cmp(&b.name))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ArgDef, StepDef};
    use crate::template::{filters, known_filter, references};
    use std::collections::BTreeSet;
    use std::path::Path;

    const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");

    fn all() -> Vec<Def> {
        let (defs, errors): (Vec<_>, Vec<_>) =
            SOURCES.iter().map(|(id, source)| parse(id, source)).partition(Result::is_ok);
        let errors: Vec<String> = errors.into_iter().map(Result::unwrap_err).collect();
        assert!(errors.is_empty(), "{}", errors.join("\n\n"));
        defs.into_iter().map(Result::unwrap).collect()
    }

    fn step_templates(step: &StepDef) -> Vec<&str> {
        let mut out = vec![step.program.as_str()];
        out.extend(step.package.as_deref());
        out.extend(step.creates.as_deref());
        for arg in &step.args {
            match arg {
                ArgDef::Plain(a) => out.push(a),
                ArgDef::When { args, .. } => out.extend(args.iter().map(String::as_str)),
                ArgDef::Options { .. } => {}
            }
        }
        out.extend(step.env.values().map(String::as_str));
        out
    }

    fn templates(def: &Def) -> Vec<&str> {
        let mut out: Vec<&str> = def.fields.iter().map(|f| f.default.as_str()).collect();
        out.extend(def.requires.iter().map(|r| r.program.as_str()));
        for f in &def.files {
            out.push(&f.path);
            out.push(&f.content);
        }
        for step in def.steps.iter().chain(&def.after) {
            out.extend(step_templates(step));
        }
        fn table<'a>(t: &'a toml::Table, out: &mut Vec<&'a str>) {
            for v in t.values() {
                match v {
                    toml::Value::String(s) => out.push(s),
                    toml::Value::Table(t) => table(t, out),
                    _ => {}
                }
            }
        }
        if let Some(t) = &def.settings {
            table(t, &mut out);
        }
        out
    }

    fn whens(def: &Def) -> Vec<&When> {
        let mut out: Vec<&When> = def.fields.iter().map(|f| &f.visible).collect();
        out.extend(def.requires.iter().map(|r| &r.when));
        out.extend(def.files.iter().map(|f| &f.when));
        for step in def.steps.iter().chain(&def.after) {
            out.push(&step.when);
            for arg in &step.args {
                if let ArgDef::When { when, .. } = arg {
                    out.push(when);
                }
            }
        }
        out
    }

    #[test]
    fn every_definition_file_is_listed_and_parses() {
        let on_disk: BTreeSet<String> = std::fs::read_dir(Path::new(ROOT).join("generators"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().trim_end_matches(".toml").to_owned())
            .collect();
        let listed: BTreeSet<String> = SOURCES.iter().map(|(id, _)| id.to_string()).collect();
        assert_eq!(on_disk, listed);
        assert_eq!(all().len(), SOURCES.len());
    }

    #[test]
    fn templates_refer_to_known_fields_and_filters() {
        for def in all() {
            let mut known: BTreeSet<&str> = def.fields.iter().map(|f| f.id.as_str()).collect();
            known.insert("name");
            if !def.platforms.is_empty() {
                known.insert("platform");
            }
            let mut ids = BTreeSet::new();
            for f in &def.fields {
                assert!(ids.insert(&f.id), "{}: field `{}` twice", def.id, f.id);
                assert_ne!(f.id, "name", "{}: `name` is the dialog's own field", def.id);
            }
            for t in templates(&def) {
                for r in references(t) {
                    // A service's fields come from its metadata.
                    assert!(
                        known.contains(r.as_str()) || def.service.is_some(),
                        "{}: unknown field `{r}` in {t:?}",
                        def.id
                    );
                }
                for f in filters(t) {
                    assert!(known_filter(&f), "{}: unknown filter `{f}`", def.id);
                }
            }
            for when in whens(&def) {
                for field in when.keys() {
                    assert!(known.contains(field.as_str()), "{}: condition on unknown field `{field}`", def.id);
                }
            }
            for step in def.steps.iter().chain(&def.after) {
                assert!(
                    step.program.is_empty() != step.package.is_none(),
                    "{}: `{}` needs a program or a package",
                    def.id,
                    step.label
                );
                if step.package.is_some() {
                    assert!(known.contains("pm"), "{}: a package step needs the `pm` field", def.id);
                }
            }
        }
    }

    #[test]
    fn choice_defaults_are_options() {
        for def in all() {
            for f in &def.fields {
                if let FieldKindDef::Choice { options, .. } = &f.kind
                    && !f.default.contains("{{")
                {
                    let values: Vec<String> = options
                        .iter()
                        .map(|o| match o {
                            OptionDef::Value(v) => v.clone(),
                            OptionDef::Labeled { value, .. } => value.clone(),
                        })
                        .collect();
                    assert!(values.contains(&f.default), "{}: `{}` defaults to {:?}", def.id, f.id, f.default);
                }
            }
        }
    }

    #[test]
    fn icons_exist() {
        let icons = std::fs::read_to_string(Path::new(ROOT).join("src/ui/icons.tsx")).unwrap();
        for def in all() {
            assert!(
                icons.contains(&format!("\"{}\":", def.icon)) || icons.contains(&format!("\n  {}:", def.icon)),
                "{}: no icon `{}`",
                def.id,
                def.icon
            );
        }
    }

    /// Text the UI shows, which it translates through the source-text catalogs.
    fn texts(def: &Def) -> Vec<String> {
        let mut out = Vec::new();
        if !def.description.is_empty() {
            out.push(def.description.clone());
        }
        if !def.platforms.is_empty() {
            // The Xcode Project chooser's tiles and sections.
            out.push(def.name.clone());
            out.push(def.section.clone());
        }
        for f in &def.fields {
            out.push(f.label.clone());
            if !f.hint.is_empty() {
                out.push(f.hint.clone());
            }
            // Option labels are mostly product names, so they are not checked.
            if let FieldKindDef::Text { placeholder, .. } = &f.kind
                && !placeholder.is_empty()
            {
                out.push(placeholder.clone());
            }
        }
        out.extend(def.requires.iter().filter(|r| !r.hint.is_empty()).map(|r| r.hint.clone()));
        out.extend(def.steps.iter().chain(&def.after).map(|s| s.label.clone()));
        out
    }

    #[test]
    fn shown_text_is_in_the_text_catalogs() {
        // The Chinese catalog is complete; others show English text they lack.
        for locale in ["zh"] {
            let path = Path::new(ROOT).join(format!("src/platform/locales/text/{locale}.json"));
            let catalog: serde_json::Map<String, serde_json::Value> =
                serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            let mut missing = BTreeSet::new();
            for def in all() {
                for text in texts(&def) {
                    if !catalog.contains_key(&text) {
                        missing.insert(text);
                    }
                }
            }
            for text in crate::engine::SHOWN {
                if !catalog.contains_key(*text) {
                    missing.insert(text.to_string());
                }
            }
            assert!(missing.is_empty(), "{locale}.json lacks {missing:#?}");
        }
    }

    #[test]
    fn plugin_generator_registers_and_unregisters() {
        let toml = r#"
id = "test-plugin-gen"
name = "Test Plugin Generator"
group = "Java"
icon = "project-java"
order = 99

[[requires]]
program = "blade"

[[steps]]
label = "Init"
program = "blade"
cwd = "parent"
args = ["init", "{{name}}"]
"#;
        let parsed = parse_plugin_generator(toml).expect("valid generator");
        assert_eq!(parsed.id(), "test-plugin-gen");
        assert_eq!(parsed.programs(), &["blade".to_owned()]);

        let seq = register_plugin_generator("community.test", parsed);
        assert!(catalog().iter().any(|g| g.id == "test-plugin-gen"));
        assert!(def("test-plugin-gen").is_some());

        unregister_plugin_generator(seq);
        assert!(!catalog().iter().any(|g| g.id == "test-plugin-gen"));
        assert!(def("test-plugin-gen").is_none());
    }

    #[test]
    fn plugin_generator_rejects_templated_programs_and_invalid_remote_urls() {
        let base = "id = \"bad-gen\"\nname = \"Bad\"\ngroup = \"Java\"\nicon = \"folder\"\n";

        let in_requires = format!("{base}\n[[requires]]\nprogram = \"{{{{pm}}}}\"\n");
        assert!(parse_plugin_generator(&in_requires).is_err());

        let in_steps = format!("{base}\n[[steps]]\nlabel = \"Run\"\nprogram = \"{{{{tool}}}}\"\n");
        assert!(parse_plugin_generator(&in_steps).is_err());

        let in_after = format!("{base}\n[[after]]\nlabel = \"After\"\nprogram = \"{{{{tool}}}}\"\n");
        assert!(parse_plugin_generator(&in_after).is_err());

        let with_userinfo = format!(
            "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://user@example.com/a.json\"\nvalue-key = \"id\"\n"
        );
        assert!(parse_plugin_generator(&with_userinfo).is_err());

        let with_password = format!(
            "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://user:pass@example.com/a.json\"\nvalue-key = \"id\"\n"
        );
        assert!(parse_plugin_generator(&with_password).is_err());

        let with_trailing_dot = format!(
            "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://example.com./a.json\"\nvalue-key = \"id\"\n"
        );
        assert!(parse_plugin_generator(&with_trailing_dot).is_err());

        let with_ipv6 = format!(
            "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://[::1]/a.json\"\nvalue-key = \"id\"\n"
        );
        assert!(parse_plugin_generator(&with_ipv6).is_err());

        for bad_host in ["-example.com", "example-.com", "sub.-bad.example.com"] {
            let with_bad_host = format!(
                "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://{bad_host}/a.json\"\nvalue-key = \"id\"\n"
            );
            assert!(parse_plugin_generator(&with_bad_host).is_err(), "expected {bad_host:?} to be rejected");
        }

        let builtin_conflict = "id = \"java\"\nname = \"Shadow\"\ngroup = \"Java\"\nicon = \"folder\"\n";
        assert!(parse_plugin_generator(builtin_conflict).is_err());

        let with_service = format!("{base}\n[service]\nprovider = \"dotnet-new\"\n");
        assert!(parse_plugin_generator(&with_service).is_err());

        for bad_path in ["../escape.txt", "/etc/passwd", "\\Users\\Alice\\x.txt", "D:x.txt", ""] {
            let with_bad_file = format!("{base}\n[[files]]\npath = {bad_path:?}\ncontent = \"x\"\n");
            assert!(parse_plugin_generator(&with_bad_file).is_err(), "expected {bad_path:?} to be rejected");
        }

        let valid_remote = format!(
            "{base}\n[[remote-fields]]\nid = \"p\"\nlabel = \"P:\"\nurl = \"https://releases-cdn.liferay.com/releases.json\"\nvalue-key = \"releaseKey\"\n"
        );
        let parsed = parse_plugin_generator(&valid_remote).expect("valid remote url");
        assert_eq!(parsed.remote_hosts(), &["releases-cdn.liferay.com".to_owned()]);
    }
}
