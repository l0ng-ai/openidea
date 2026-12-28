//! Python requirements in requirements files, `pyproject.toml` and `Pipfile`. Whether one is
//! satisfied is up to the interpreter (`ide-sdk`): markers depend on it.
use super::{DependencyUpdate, ManifestDependency};
use pep508_rs::pep440_rs::{Operator, Version, VersionSpecifier, VersionSpecifiers};
use pep508_rs::{Requirement, VerbatimUrl, VersionOrUrl};
use std::path::Path;
use std::str::FromStr;
use toml_edit::{Document, Item, TableLike};

/// `requirements.txt`, `requirements-dev.txt`, `dev-requirements.txt`.
fn is_requirements_name(name: &str) -> bool {
    name.strip_suffix(".txt").is_some_and(|stem| {
        stem.match_indices("requirements").any(|(at, _)| at == 0 || stem[..at].ends_with(['-', '_', '.']))
    })
}

/// A `.txt` in a `requirements` folder (`requirements/base.txt`) that isn't a constraints file.
fn in_requirements_folder(path: &Path, name: &str) -> bool {
    path.parent().and_then(Path::file_name).is_some_and(|dir| dir == "requirements")
        && name.strip_suffix(".txt").is_some_and(|stem| !stem.is_empty() && !stem.contains("constraints"))
}

/// Whether every line can be pip's: a `requirements` folder may hold specifications in prose instead.
fn reads_as_requirements(text: &str) -> bool {
    logical_lines(text).iter().all(|(line, _)| {
        let line = strip_comment(line).trim_start();
        if let Some(option) = line.strip_prefix('-') {
            return option.strip_prefix('-').unwrap_or(option).starts_with(|c: char| c.is_ascii_alphabetic());
        }
        // `--hash` and other options of the requirement, not a dash in a sentence.
        let options = line.match_indices(" --").find(|(at, _)| line[at + 3..].starts_with(|c: char| c.is_alphabetic()));
        let requirement = options.map_or(line, |(at, _)| &line[..at]);
        if named(requirement).is_none() {
            // Nothing, or an environment variable, an archive, a path or a URL.
            return line.is_empty()
                || requirement.starts_with("${")
                || requirement.contains(['/', '\\'])
                || ARCHIVES.iter().any(|ext| requirement.to_ascii_lowercase().ends_with(ext));
        }
        let rest = requirement.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || "-_.".contains(c));
        let rest = rest.trim_start();
        rest.is_empty() || rest.starts_with(['[', '(', '@', ';', '<', '>', '=', '!', '~'])
    })
}

#[derive(Clone, Debug)]
pub struct PythonRequirement {
    /// `requirement` is the PEP 508 string and `from..to` its UTF-16 span.
    pub dependency: ManifestDependency,
    /// The requirements-file line that installs it (with its `--hash`es); `None` when pip
    /// alone wouldn't install it from where the project means (uv sources, own indexes).
    pub install: Option<String>,
    /// For a `Pipfile` entry, whose span covers only its version specifier, the specifier text
    /// (empty when the entry has none); `None` when the span covers the whole requirement.
    pub specifier: Option<String>,
}

#[derive(Debug, Default)]
pub struct PythonManifest {
    pub requirements: Vec<PythonRequirement>,
    /// Options every install from this file needs (`--index-url`, `-c <absolute path>`,
    /// `--require-hashes`), including those of files it includes with `-r`.
    pub options: Vec<String>,
}

/// The requirements of the manifest `path`, whose text is `text`; `read` loads files it includes.
pub fn manifest(path: &Path, text: &str, read: &dyn Fn(&Path) -> Option<String>) -> PythonManifest {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    let dir = path.parent().unwrap_or(Path::new(""));
    if name == "pyproject.toml" {
        pyproject(text)
    } else if name == "Pipfile" {
        pipfile(text)
    } else if is_requirements_name(name) || in_requirements_folder(path, name) && reads_as_requirements(text) {
        let mut manifest = PythonManifest::default();
        requirements_txt(text, dir, read, 0, &mut manifest);
        manifest
    } else {
        PythonManifest::default()
    }
}

/// The newest release a requirement should move to, and the requirement rewritten to use it.
///
/// Single-clause requirements (`==`, `~=`, `>=`, and `==x.*`) move to the newest release,
/// preferring final releases unless the requirement already names a pre-release or no final
/// release exists. `~=` keeps its release-segment count so the compatibility range stays the
/// same shape (`~=1.4` becomes `~=2.5`, not `~=2.5.1`). Compound specifiers keep their bounds:
/// the newest release the whole specifier allows is used, raising only its lower bound
/// (`>=`), e.g. `>=4.2,<5` becomes `>=4.2.10,<5`. Extras, markers and specifier spacing stay.
pub fn update(requirement: &str, versions: &[String]) -> Option<DependencyUpdate> {
    let parsed = Requirement::<VerbatimUrl>::from_str(requirement).ok()?;
    let Some(VersionOrUrl::VersionSpecifier(specifiers)) = &parsed.version_or_url else {
        return None;
    };
    if specifiers.is_empty() {
        return None;
    }
    let (spec_start, spec_end) = specifier_span(requirement)?;
    let specifier_text = &requirement[spec_start..spec_end];
    let clauses = parse_clauses(specifier_text)?;
    let releases: Vec<(Version, &str)> =
        versions.iter().filter_map(|raw| Version::from_str(raw).ok().map(|version| (version, raw.as_str()))).collect();
    if releases.is_empty() {
        return None;
    }
    let allow_prerelease = specifiers.iter().any(VersionSpecifier::any_prerelease);
    let has_final = releases.iter().any(|(version, _)| !version.any_prerelease());
    let allowed: Vec<&(Version, &str)> =
        releases.iter().filter(|release| allow_prerelease || !has_final || !release.0.any_prerelease()).collect();
    if allowed.is_empty() {
        return None;
    }
    let (target, new_specifier) = if clauses.len() == 1 {
        let clause = &clauses[0];
        let target = allowed.iter().copied().max_by(|a, b| a.0.cmp(&b.0))?;
        if target.0 <= clause.version {
            return None;
        }
        let token = match clause.operator {
            Operator::Equal | Operator::GreaterThanEqual => target.1.to_owned(),
            Operator::EqualStar => {
                format!("{}.*", compatible_precision(target, clause.version.release().len()))
            }
            Operator::TildeEqual => compatible_precision(target, clause.version.release().len()),
            _ => return None,
        };
        (target, rewrite_clause(specifier_text, clause, &token))
    } else {
        let target =
            allowed.iter().copied().filter(|release| specifiers.contains(&release.0)).max_by(|a, b| a.0.cmp(&b.0))?;
        let clause = clauses
            .iter()
            .filter(|clause| clause.operator == Operator::GreaterThanEqual)
            .max_by(|a, b| a.version.cmp(&b.version))?;
        if target.0 <= clause.version {
            return None;
        }
        (target, rewrite_clause(specifier_text, clause, target.1))
    };
    if new_specifier == specifier_text {
        return None;
    }
    if !VersionSpecifiers::from_str(&new_specifier).ok()?.contains(&target.0) {
        return None;
    }
    Some(DependencyUpdate {
        latest: target.1.to_owned(),
        replacement: format!("{}{}{}", &requirement[..spec_start], new_specifier, &requirement[spec_end..]),
    })
}

/// The newest release a bare version specifier (a `Pipfile` entry's span) should move to, and
/// the new specifier text only.
pub fn update_specifier(specifier: &str, versions: &[String]) -> Option<DependencyUpdate> {
    let update = update(&format!("x{specifier}"), versions)?;
    let replacement = update.replacement.strip_prefix('x')?.to_owned();
    Some(DependencyUpdate { latest: update.latest, replacement })
}

/// Whether the manifest itself names a package index other than PyPI: pip's options in a
/// requirements file, uv, Poetry and PDM sources in `pyproject.toml`, or `[[source]]` and
/// per-package `index` in a `Pipfile`.
pub fn names_index(text: &str) -> bool {
    const OPTIONS: [&str; 3] = ["-i", "--index-url", "--extra-index-url"];
    const SOURCES: [&str; 3] = ["[[tool.uv.index]]", "[[tool.poetry.source]]", "[[tool.pdm.source]]"];
    let named = text.lines().map(str::trim).any(|line| {
        let option = OPTIONS.iter().find_map(|option| line.strip_prefix(option)).is_some_and(|rest| {
            let url = rest.trim_start_matches(|c: char| c == '=' || c.is_whitespace());
            url.len() < rest.len() && !url.starts_with("https://pypi.org/simple")
        });
        option || SOURCES.contains(&line)
    });
    if named {
        return true;
    }
    let pipfile = text.lines().map(str::trim).any(|line| {
        line.starts_with("[[source]]") || line.starts_with("[packages") || line.starts_with("[dev-packages")
    });
    pipfile && pipfile_names_index(text)
}

/// A `Pipfile` with a `[[source]]` outside pypi.org, or a package entry whose `index` isn't a
/// PyPI source.
fn pipfile_names_index(text: &str) -> bool {
    let Ok(doc) = text.parse::<Document<String>>() else { return false };
    let mut pypi_names = Vec::new();
    if let Some(sources) = doc.get("source").and_then(Item::as_array_of_tables) {
        for source in sources.iter() {
            let url = source.get("url").and_then(Item::as_str).unwrap_or_default().trim_end_matches('/');
            let pypi = url.eq_ignore_ascii_case("https://pypi.org/simple")
                || url.eq_ignore_ascii_case("https://pypi.python.org/simple");
            if !pypi {
                return true;
            }
            if let Some(name) = source.get("name").and_then(Item::as_str) {
                pypi_names.push(name);
            }
        }
    }
    let is_pypi = |index: &str| {
        index.eq_ignore_ascii_case("pypi") || pypi_names.iter().any(|name| name.eq_ignore_ascii_case(index))
    };
    ["packages", "dev-packages"].iter().any(|section| {
        doc.get(section).and_then(Item::as_table_like).is_some_and(|packages| {
            packages.iter().any(|(_, item)| {
                item.as_table_like()
                    .and_then(|table| table.get("index"))
                    .and_then(Item::as_str)
                    .is_some_and(|index| !is_pypi(index))
            })
        })
    })
}

/// Whether `requirement` is a plain package requirement from the index (`requests>=2`),
/// rather than a direct URL reference (`pkg @ https://…`).
pub fn registry_requirement(requirement: &str) -> bool {
    if let Ok(parsed) = Requirement::<VerbatimUrl>::from_str(requirement) {
        return !matches!(parsed.version_or_url, Some(VersionOrUrl::Url(_)));
    }
    let head = requirement.split(';').next().unwrap_or(requirement);
    !head.contains('@')
}

struct Clause {
    index: usize,
    operator: Operator,
    version: Version,
    /// Byte range of the version token in the clause's comma-separated segment.
    version_start: usize,
    version_end: usize,
}

/// The operator and version parts of a PEP 440 specifier, with their text positions.
fn parse_clauses(specifier_text: &str) -> Option<Vec<Clause>> {
    const OPERATORS: [&str; 8] = ["===", "~=", "==", "!=", "<=", ">=", "<", ">"];
    let mut clauses = Vec::new();
    for (index, segment) in specifier_text.split(',').enumerate() {
        let trimmed = segment.trim();
        let operator = OPERATORS.iter().find(|operator| trimmed.starts_with(**operator))?;
        let specifier = VersionSpecifier::from_str(trimmed).ok()?;
        let after = &trimmed[operator.len()..];
        let version_lead = after.len() - after.trim_start().len();
        let version_text = after.trim_start();
        if version_text.is_empty() || version_text.chars().any(char::is_whitespace) {
            return None;
        }
        let lead = segment.len() - segment.trim_start().len();
        let version_start = lead + operator.len() + version_lead;
        clauses.push(Clause {
            index,
            operator: *specifier.operator(),
            version: specifier.version().clone(),
            version_start,
            version_end: version_start + version_text.len(),
        });
    }
    (!clauses.is_empty()).then_some(clauses)
}

/// The requirement's version specifier, without any parentheses or surrounding whitespace.
fn specifier_span(requirement: &str) -> Option<(usize, usize)> {
    let bytes = requirement.as_bytes();
    let skip_space = |mut at: usize| {
        while at < bytes.len() && bytes[at].is_ascii_whitespace() {
            at += 1;
        }
        at
    };
    let mut at = skip_space(0);
    let name_start = at;
    while at < bytes.len() && (bytes[at].is_ascii_alphanumeric() || matches!(bytes[at], b'-' | b'_' | b'.')) {
        at += 1;
    }
    if at == name_start {
        return None;
    }
    at = skip_space(at);
    if bytes.get(at) == Some(&b'[') {
        let close = bytes[at..].iter().position(|&b| b == b']')? + at;
        at = skip_space(close + 1);
    }
    if at >= bytes.len() || bytes[at] == b';' {
        return None;
    }
    if bytes[at] == b'@' {
        return None;
    }
    if bytes[at] == b'(' {
        at = skip_space(at + 1);
        let close = bytes[at..].iter().position(|&b| b == b')')? + at;
        let mut end = close;
        while end > at && bytes[end - 1].is_ascii_whitespace() {
            end -= 1;
        }
        return (end > at).then_some((at, end));
    }
    let close = bytes[at..].iter().position(|&b| b == b';').map_or(bytes.len(), |position| at + position);
    let mut end = close;
    while end > at && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    (end > at).then_some((at, end))
}

/// A final release trimmed or zero-padded to `precision` segments; pre, post and local
/// releases keep their full spelling so the rewrite doesn't drop them.
fn compatible_precision(target: &(Version, &str), precision: usize) -> String {
    let (version, raw) = target;
    if version.epoch() != 0 || version.any_prerelease() || version.post().is_some() || !version.local().is_empty() {
        return (*raw).to_owned();
    }
    (0..precision)
        .map(|index| version.release().get(index).copied().unwrap_or(0).to_string())
        .collect::<Vec<_>>()
        .join(".")
}

fn rewrite_clause(specifier_text: &str, clause: &Clause, token: &str) -> String {
    specifier_text
        .split(',')
        .enumerate()
        .map(|(index, segment)| {
            if index != clause.index {
                return segment.to_owned();
            }
            let mut replaced = segment.to_owned();
            replaced.replace_range(clause.version_start..clause.version_end, token);
            replaced
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// PEP 503: `Typing_Extensions` and `typing.extensions` are `typing-extensions`.
fn normalize(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !out.ends_with('-') {
                out.push('-');
            }
        } else {
            out.push(c.to_ascii_lowercase());
        }
    }
    out
}

const ARCHIVES: [&str; 11] =
    [".whl", ".zip", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tar.xz", ".txz", ".tar.lz", ".tlz"];

/// The distribution name a requirement starts with, if it names one (not a URL, path or archive).
fn named(requirement: &str) -> Option<String> {
    let end = requirement
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
        .unwrap_or(requirement.len());
    let name = requirement[..end].trim_end_matches(['.', '-', '_']);
    let rest = requirement[end..].trim_start();
    let direct = rest.starts_with('@');
    if name.is_empty()
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || rest.starts_with([':', '/', '\\'])
        || !direct && ARCHIVES.iter().any(|ext| requirement.to_ascii_lowercase().ends_with(ext))
        || requirement.contains("://") && !direct && !rest.starts_with('[')
    {
        return None;
    }
    Some(name.to_owned())
}

fn utf16(text: &str, byte: usize) -> u32 {
    text[..byte].encode_utf16().count() as u32
}

/// pip's logical lines: a line ending in `\` continues on the next, except a comment line.
/// Each comes with the byte offset in `text` of every byte it keeps.
fn logical_lines(text: &str) -> Vec<(String, Vec<usize>)> {
    let mut out = Vec::new();
    let mut joined = String::new();
    let mut origin = Vec::new();
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let comment = body.trim_start().starts_with('#');
        let continued = body.ends_with('\\') && !comment;
        let kept = if continued { &body[..body.len() - 1] } else { body };
        joined.push_str(kept);
        origin.extend(start..start + kept.len());
        start += line.len();
        if !continued {
            out.push((std::mem::take(&mut joined), std::mem::take(&mut origin)));
        }
    }
    if !joined.is_empty() {
        out.push((joined, origin));
    }
    out
}

/// The line without its comment: `#` at the start or after whitespace.
fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let cut = (0..bytes.len())
        .find(|&i| bytes[i] == b'#' && (i == 0 || bytes[i - 1].is_ascii_whitespace()))
        .unwrap_or(line.len());
    line[..cut].trim_end()
}

/// A line split the way pip splits option lines (POSIX `shlex.split`); `None` on an unclosed quote.
fn shlex_split(line: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut token = String::new();
    let mut open = false;
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                open = true;
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => token.push(c),
                    }
                }
            }
            '"' => {
                open = true;
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => {
                            let next = chars.next()?;
                            if !matches!(next, '\\' | '"' | '$' | '`') {
                                token.push('\\');
                            }
                            token.push(next);
                        }
                        c => token.push(c),
                    }
                }
            }
            '\\' => {
                open = true;
                token.extend(chars.next());
            }
            c if c.is_whitespace() => {
                if open {
                    out.push(std::mem::take(&mut token));
                    open = false;
                }
            }
            c => {
                open = true;
                token.push(c);
            }
        }
    }
    if open {
        out.push(token);
    }
    Some(out)
}

/// `shlex.quote`: `value` as one token of an option line.
fn shlex_quote(value: &str) -> String {
    if !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || "@%+=:,./_-".contains(c)) {
        return value.to_owned();
    }
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

/// The value of option `short`/`long`: `-c x`, `-cx`, `--constraint x`, `--constraint=x`, quotes removed.
fn option_value(line: &str, short: &str, long: &str) -> Option<String> {
    let mut tokens = shlex_split(line)?.into_iter();
    let first = tokens.next()?;
    if first == short || first == long {
        return tokens.next();
    }
    first
        .strip_prefix(&format!("{long}="))
        .or_else(|| first.strip_prefix(short).filter(|v| !v.is_empty()))
        .map(str::to_owned)
}

fn is_local(value: &str) -> bool {
    !value.contains("://")
}

/// An option line made independent of the folder pip runs in: local paths of `-c`, `-f` and
/// the index options absolute against the file's folder,
/// quoted for pip and with forward slashes (pip's splitting eats Windows backslashes).
fn absolute_option(line: &str, dir: &Path) -> String {
    const PATHS: [(&str, &str); 4] = [
        ("-c", "--constraint"),
        ("-f", "--find-links"),
        ("-i", "--index-url"),
        // No short form.
        ("--extra-index-url", "--extra-index-url"),
    ];
    for (short, long) in PATHS {
        if let Some(value) = option_value(line, short, long).filter(|v| is_local(v) && Path::new(v).is_relative()) {
            let path = dir.join(value).to_string_lossy().into_owned();
            let path = if cfg!(windows) { path.replace('\\', "/") } else { path };
            return format!("{long} {}", shlex_quote(&path));
        }
    }
    line.to_owned()
}

/// A direct reference to a relative `file:` URL resolves against pip's working folder, which
/// isn't the project's when the IDE installs.
fn relative_file_url(requirement: &str) -> bool {
    requirement.split_once('@').is_some_and(|(_, url)| {
        let url = url.trim_start();
        url.starts_with("file:") && !url.starts_with("file:/")
    })
}

fn requirements_txt(
    text: &str,
    dir: &Path,
    read: &dyn Fn(&Path) -> Option<String>,
    depth: usize,
    out: &mut PythonManifest,
) {
    for (line, origin) in logical_lines(text) {
        let content = strip_comment(&line);
        let lead = content.len() - content.trim_start().len();
        let content = content.trim_start();
        if content.is_empty() {
            continue;
        }
        if content.starts_with('-') {
            if let Some(value) = option_value(content, "-r", "--requirement") {
                // An included file's options apply to the whole install; its requirements belong to it.
                let file = dir.join(&value);
                if depth < 8
                    && is_local(&value)
                    && let Some(included) = read(&file)
                {
                    let mut nested = PythonManifest::default();
                    requirements_txt(&included, file.parent().unwrap_or(dir), read, depth + 1, &mut nested);
                    out.options.extend(nested.options);
                }
            } else if option_value(content, "-e", "--editable").is_none() {
                out.options.push(absolute_option(content, dir));
            }
            continue;
        }
        if depth > 0 {
            continue;
        }
        // Per-requirement options (`--hash`) start at the first whitespace-separated `-` token.
        let requirement_len = content
            .char_indices()
            .find(|&(i, c)| c == '-' && i > 0 && content.as_bytes()[i - 1].is_ascii_whitespace())
            .map_or(content.len(), |(i, _)| i);
        let requirement = content[..requirement_len].trim_end();
        let Some(package) = named(requirement) else { continue };
        let end = lead + requirement.len();
        out.requirements.push(PythonRequirement {
            dependency: ManifestDependency {
                package,
                requirement: requirement.to_owned(),
                from: utf16(text, origin[lead]),
                to: utf16(text, origin[end - 1] + 1),
            },
            install: (!relative_file_url(requirement)).then(|| content.to_owned()),
            specifier: None,
        });
    }
}

/// Only `[project].dependencies`: extras and dependency groups are optional by design.
fn pyproject(text: &str) -> PythonManifest {
    let Ok(doc) = text.parse::<Document<String>>() else { return PythonManifest::default() };
    let Some(project) = doc.get("project").and_then(Item::as_table_like) else { return PythonManifest::default() };
    let own = project.get("name").and_then(Item::as_str).map(normalize);
    let tool = |path: &[&str]| -> Option<&Item> {
        path.iter().try_fold(doc.get("tool")?, |item, key| item.as_table_like()?.get(key))
    };
    // Packages the project gets from its own indexes, which a plain pip install wouldn't use.
    let own_index = [
        &["uv", "index"][..],
        &["uv", "index-url"],
        &["uv", "extra-index-url"],
        &["uv", "find-links"],
        &["uv", "no-index"],
        &["poetry", "source"],
        &["pdm", "source"],
    ]
    .iter()
    .any(|path| tool(path).is_some());
    let sources = tool(&["uv", "sources"]).and_then(Item::as_table_like);
    let source = |name: &str| -> Option<&Item> {
        let sources: &dyn TableLike = sources?;
        sources.iter().find(|(key, _)| normalize(key) == name).map(|(_, item)| item)
    };
    let mut out = PythonManifest::default();
    let Some(array) = project.get("dependencies").and_then(Item::as_array) else { return out };
    for value in array.iter() {
        let (Some(requirement), Some(span)) = (value.as_str(), value.span()) else { continue };
        let Some(raw) = text.get(span.clone()) else { continue };
        let requirement = requirement.trim();
        let Some(package) = named(requirement) else { continue };
        let name = normalize(&package);
        let source = source(&name);
        let member = source.and_then(|s| s.get("workspace")).and_then(Item::as_bool) == Some(true);
        if own.as_deref() == Some(name.as_str()) || member {
            continue;
        }
        let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
        out.requirements.push(PythonRequirement {
            dependency: ManifestDependency {
                package,
                requirement: requirement.to_owned(),
                from: utf16(text, span.start + delimiter),
                to: utf16(text, span.end - delimiter),
            },
            install: (!own_index && source.is_none() && !relative_file_url(requirement))
                .then(|| requirement.to_owned()),
            specifier: None,
        });
    }
    out
}

/// The `[packages]` and `[dev-packages]` of a `Pipfile`. A span is the version specifier string
/// (an inline table's `version`), which the IDE completes and updates; pipenv installs the entries.
fn pipfile(text: &str) -> PythonManifest {
    let Ok(doc) = text.parse::<Document<String>>() else { return PythonManifest::default() };
    let mut out = PythonManifest::default();
    for section in ["packages", "dev-packages"] {
        let Some(packages) = doc.get(section).and_then(Item::as_table_like) else { continue };
        for (name, item) in packages.iter() {
            let mut specifier = None;
            let mut extras: Vec<&str> = Vec::new();
            let mut markers = None;
            let mut span = None;
            if let Some(value) = item.as_str() {
                specifier = Some(value);
                span = string_span(text, item);
            } else if let Some(table) = item.as_table_like() {
                if let Some(version) = table.get("version")
                    && let Some(value) = version.as_str()
                {
                    specifier = Some(value);
                    span = string_span(text, version);
                }
                extras = table
                    .get("extras")
                    .and_then(Item::as_array)
                    .map(|array| array.iter().filter_map(|extra| extra.as_str()).collect::<Vec<&str>>())
                    .unwrap_or_default();
                markers = table.get("markers").and_then(Item::as_str).filter(|markers| !markers.is_empty());
                if span.is_none() {
                    span = item.span().map(|range| (utf16(text, range.start), utf16(text, range.end)));
                }
            }
            let Some((from, to)) = span else { continue };
            let specifier = specifier.unwrap_or_default();
            let mut requirement = name.to_owned();
            if !extras.is_empty() {
                requirement.push('[');
                requirement.push_str(&extras.join(","));
                requirement.push(']');
            }
            if !specifier.is_empty() && specifier != "*" {
                requirement.push_str(specifier);
            }
            if let Some(markers) = markers {
                requirement.push_str("; ");
                requirement.push_str(markers);
            }
            out.requirements.push(PythonRequirement {
                dependency: ManifestDependency { package: name.to_owned(), requirement, from, to },
                install: None,
                specifier: Some(specifier.to_owned()),
            });
        }
    }
    out
}

/// The UTF-16 span of a TOML string item's contents, between its quotes.
fn string_span(text: &str, item: &Item) -> Option<(u32, u32)> {
    let span = item.span()?;
    let raw = text.get(span.clone())?;
    let delimiter = if raw.starts_with("\"\"\"") || raw.starts_with("'''") { 3 } else { 1 };
    if raw.len() < delimiter * 2 {
        return None;
    }
    Some((utf16(text, span.start + delimiter), utf16(text, span.end - delimiter)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_files(_: &Path) -> Option<String> {
        None
    }

    type Row = (String, String, String, Option<String>);

    /// (package, requirement, span text, install line).
    fn rows(m: &PythonManifest, text: &str) -> Vec<Row> {
        let units: Vec<u16> = text.encode_utf16().collect();
        m.requirements
            .iter()
            .map(|r| {
                let d = &r.dependency;
                let span = String::from_utf16(&units[d.from as usize..d.to as usize]).unwrap();
                (d.package.clone(), d.requirement.clone(), span, r.install.clone())
            })
            .collect()
    }

    fn row(p: &str, r: &str, span: &str, install: Option<&str>) -> Row {
        (p.into(), r.into(), span.into(), install.map(Into::into))
    }

    #[test]
    fn requirements_txt_keeps_named_requirements_only() {
        let text = "# 中文 😀 comment\n\
            Django>=4.2,<5 # web\n\
            typing_extensions\n\
            requests[socks]==2.31.0 ; python_version >= \"3.8\"\n\
            -e ./local\n\
            ./pkg\n\
            /abs/path\n\
            https://example.com/x.tar.gz\n\
            foo-1.0-py3-none-any.whl\n\
            bar-2.0.tar.bz2\n\
            baz-1.0.TAR.XZ\n\
            pkg @ https://example.com/pkg.zip\n\
            black --config-settings=x=y\n";
        let m = manifest(Path::new("/p/requirements.txt"), text, &no_files);
        let marker = "requests[socks]==2.31.0 ; python_version >= \"3.8\"";
        let url = "pkg @ https://example.com/pkg.zip";
        assert_eq!(
            rows(&m, text),
            [
                row("Django", "Django>=4.2,<5", "Django>=4.2,<5", Some("Django>=4.2,<5")),
                row("typing_extensions", "typing_extensions", "typing_extensions", Some("typing_extensions")),
                row("requests", marker, marker, Some(marker)),
                row("pkg", url, url, Some(url)),
                row("black", "black", "black", Some("black --config-settings=x=y")),
            ]
        );
    }

    #[test]
    fn continuation_lines_join_like_pip_but_comments_do_not() {
        let text = "numpy==1.26.4 \\\n    --hash=sha256:abc \\\n    --hash=sha256:def\n\
            foo==1.0 \\\n    ; python_version < '3.8'\n\
            # note \\\n\
            django\n";
        let m = manifest(Path::new("/p/requirements.txt"), text, &no_files);
        assert_eq!(
            rows(&m, text),
            [
                row(
                    "numpy",
                    "numpy==1.26.4",
                    "numpy==1.26.4",
                    Some("numpy==1.26.4     --hash=sha256:abc     --hash=sha256:def")
                ),
                row(
                    "foo",
                    "foo==1.0     ; python_version < '3.8'",
                    "foo==1.0 \\\n    ; python_version < '3.8'",
                    Some("foo==1.0     ; python_version < '3.8'")
                ),
                row("django", "django", "django", Some("django")),
            ]
        );
    }

    #[test]
    fn install_options_include_indexes_constraints_and_included_files() {
        let text = "--index-url https://private.example/simple\n\
            --extra-index-url=https://mirror.example/simple # second\n\
            -c constraints.txt\n\
            --find-links=wheels\n\
            -f https://example.com/links\n\
            -i ./simple\n\
            --extra-index-url=mirror/simple\n\
            --require-hashes\n\
            -r base/common.txt\n\
            -e .\n\
            internal-pkg==1.0\n";
        let read = |path: &Path| {
            (path == Path::new("/p/base/common.txt"))
                .then(|| "--trusted-host private.example\n-c pins.txt\ncommon-only==1\n".to_owned())
        };
        let m = manifest(Path::new("/p/requirements.txt"), text, &read);
        assert_eq!(
            m.options,
            [
                "--index-url https://private.example/simple",
                "--extra-index-url=https://mirror.example/simple",
                "--constraint /p/constraints.txt",
                "--find-links /p/wheels",
                "-f https://example.com/links",
                "--index-url /p/./simple",
                "--extra-index-url /p/mirror/simple",
                "--require-hashes",
                "--trusted-host private.example",
                "--constraint /p/base/pins.txt",
            ]
        );
        assert_eq!(rows(&m, text).len(), 1, "requirements of an included file stay its own");
    }

    #[test]
    fn rewritten_paths_are_quoted_the_way_pip_splits_option_lines() {
        let text = "-c \"my pins.txt\"\n--find-links='wheels dir'\n-r 'base reqs.txt'\n";
        let read =
            |path: &Path| (path == Path::new("/My Project/base reqs.txt")).then(|| "-c \"it's.txt\"\n".to_owned());
        let m = manifest(Path::new("/My Project/requirements.txt"), text, &read);
        assert_eq!(
            m.options,
            [
                "--constraint '/My Project/my pins.txt'",
                "--find-links '/My Project/wheels dir'",
                "--constraint '/My Project/it'\"'\"'s.txt'",
            ]
        );
        for option in &m.options {
            let path = shlex_split(option).unwrap().pop().unwrap();
            assert!(path.starts_with("/My Project/"), "{option} splits back into one path: {path}");
        }
        assert_eq!(shlex_split("-c 'unclosed"), None);
        assert_eq!(shlex_split(r#"a\ b "c\"d" 'e\f'"#).unwrap(), ["a b", "c\"d", "e\\f"]);
    }

    #[test]
    fn relative_file_urls_are_marked_but_not_installed() {
        let text = "pkg @ file:./vendor/pkg.whl\nabs @ file:///opt/abs.whl\n";
        let m = manifest(Path::new("/p/requirements.txt"), text, &no_files);
        let installs: Vec<_> = m.requirements.iter().map(|r| r.install.as_deref()).collect();
        assert_eq!(installs, [None, Some("abs @ file:///opt/abs.whl")]);
    }

    #[test]
    fn requirements_files_by_name() {
        for path in [
            "/p/requirements.txt",
            "/p/requirements-dev.txt",
            "/p/dev-requirements.txt",
            "/p/test_requirements.txt",
            "/p/requirements/base.txt",
            "/p/requirements/dev-requirements.txt",
        ] {
            assert_eq!(manifest(Path::new(path), "django\n", &no_files).requirements.len(), 1, "{path}");
        }
        for path in [
            "/p/constraints.txt",
            "/p/myrequirements.txt",
            "/p/dev-requirements.in",
            "/p/requirements/constraints.txt",
            "/p/requirements/base.in",
            "/p/requirements/old/base.txt",
            "/p/dev-requirements/base.txt",
        ] {
            assert!(manifest(Path::new(path), "django\n", &no_files).requirements.is_empty(), "{path}");
        }
        assert!(manifest(Path::new("/p/notes.txt"), "django\n", &no_files).requirements.is_empty());
    }

    #[test]
    fn prose_in_a_requirements_folder_is_no_manifest() {
        let count = |text: &str| manifest(Path::new("/p/requirements/login.txt"), text, &no_files).requirements.len();
        for prose in [
            "Overview\n\nThe user signs in with an email.\n",
            "Security\n--------\n",
            "Overview\n- sign in\n",
            "Overview:\nSecurity\n",
            "Overview\n* sign in\n",
            "Login - user signs in\nLogout -- user signs out\n",
            "Overview\n\u{6982}\u{8ff0}\n",
        ] {
            assert_eq!(count(prose), 0, "{prose}");
        }
        let text = "# Base\n-r common.txt\n--no-binary :all:\n-e .\n./libs/own\nown-1.0.tar.gz\n${OWN_PACKAGE}\n\
            git+https://example.com/a.git#egg=a\n\
            django >= 5 ; python_version > '3.9'  # web\nuvicorn[standard]\nflask (>=3)\n\
            pip @ https://example.com/pip.whl\nattrs==25.1.0 \\\n    --hash=sha256:0\n";
        assert_eq!(count(text), 5);
        // A file called requirements needs no such proof.
        let named = manifest(Path::new("/p/requirements.txt"), "django\nnot a requirement\n", &no_files);
        assert_eq!(named.requirements.len(), 2);
    }

    #[test]
    fn pyproject_checks_project_dependencies_without_self_or_workspace_members() {
        let text = r#"[build-system]
requires = ["setuptools"]

[project]
name = "Demo_App"
dependencies = [
  "flask>=3",   # 注释
  'PyYAML',
  "demo-app[docs]",
  "member-lib",
  "local-lib",
]

[project.optional-dependencies]
test = ["pytest>=8"]

[dependency-groups]
dev = ["ruff"]

[tool.uv.sources]
Member_Lib = { workspace = true }
local-lib = { path = "../local" }
"#;
        let m = manifest(Path::new("/p/pyproject.toml"), text, &no_files);
        assert_eq!(
            rows(&m, text),
            [
                row("flask", "flask>=3", "flask>=3", Some("flask>=3")),
                row("PyYAML", "PyYAML", "PyYAML", Some("PyYAML")),
                row("local-lib", "local-lib", "local-lib", None),
            ]
        );
        assert!(m.options.is_empty());
        assert!(manifest(Path::new("/p/pyproject.toml"), "[project\n", &no_files).requirements.is_empty());
    }

    #[test]
    fn pyproject_with_its_own_index_is_not_installed_by_pip() {
        let text = "[project]\nname = \"x\"\ndependencies = [\"internal-pkg==1.0\"]\n\n\
            [[tool.uv.index]]\nname = \"private\"\nurl = \"https://private.example/simple\"\n";
        let m = manifest(Path::new("/p/pyproject.toml"), text, &no_files);
        assert_eq!(m.requirements.len(), 1);
        assert_eq!(m.requirements[0].install, None);
    }

    #[test]
    fn pipfile_checks_packages_and_dev_packages_with_specifier_spans() {
        let text = r#"# 中文 😀 comment
[[source]]
url = "https://pypi.org/simple"
verify_ssl = true
name = "pypi"

[packages]
requests = ">=2.31"
django = "*"
flask = {version = ">=2.0", extras = ["dotenv"], markers = "python_version >= '3.8'"}
typing_extensions = {extras = ["typing"]}
black = '>=24.0'

[dev-packages]
pytest = {version = "~=8.0", extras = ["toml"], index = "private"}

[requires]
python_version = "3.11"
"#;
        let m = manifest(Path::new("/p/Pipfile"), text, &no_files);
        assert_eq!(
            rows(&m, text),
            [
                row("requests", "requests>=2.31", ">=2.31", None),
                row("django", "django", "*", None),
                row("flask", "flask[dotenv]>=2.0; python_version >= '3.8'", ">=2.0", None),
                row("typing_extensions", "typing_extensions[typing]", "{extras = [\"typing\"]}", None),
                row("black", "black>=24.0", ">=24.0", None),
                row("pytest", "pytest[toml]~=8.0", "~=8.0", None),
            ]
        );
        assert_eq!(
            m.requirements.iter().map(|r| r.specifier.as_deref()).collect::<Vec<_>>(),
            [Some(">=2.31"), Some("*"), Some(">=2.0"), Some(""), Some(">=24.0"), Some("~=8.0")]
        );
        assert!(m.options.is_empty());
        assert!(manifest(Path::new("/p/Pipfile"), "[packages\n", &no_files).requirements.is_empty());
    }

    #[test]
    fn pipfile_sources_and_package_indexes_name_a_non_pypi_index() {
        for text in [
            "[[source]]\nurl = \"https://pypi.org/simple\"\nname = \"pypi\"\n\n\
                [packages]\nrequests = \">=2.31\"\nflask = {version = \">=2.0\", index = \"pypi\"}\n",
            "[[source]]\nurl = \"https://pypi.python.org/simple/\"\nname = \"work\"\n\n\
                [packages]\nrequests = {version = \"*\", index = \"work\"}\n",
            "[[source]]\nurl = \"https://pypi.org/simple/\"\nname = \"PyPI\"\n\n\
                [dev-packages]\nblack = {version = \"*\", index = \"pypi\"}\n",
        ] {
            assert!(!names_index(text), "{text}");
        }
        for text in [
            "[[source]]\nurl = \"https://private.example/simple\"\nname = \"private\"\n\n\
                [packages]\ninternal = {version = \"*\", index = \"private\"}\n",
            "[[source]]\nurl = \"https://pypi.org/simple\"\nname = \"pypi\"\n\n\
                [packages]\ninternal = {version = \"*\", index = \"private\"}\n",
            "[[source]]\nurl = \"https://pypi.org/simple\"\nname = \"pypi\"\n\n\
                [dev-packages]\ninternal = {index = \"corp\"}\n",
            "[packages]\ninternal = {version = \"*\", index = \"private\"}\n",
        ] {
            assert!(names_index(text), "{text}");
        }
    }

    #[test]
    fn updates_a_bare_specifier_without_a_package_name() {
        let latest = releases(&["2.32.3", "2.31.0"]);
        let floor = update_specifier(">=2.31", &latest).unwrap();
        assert_eq!((floor.latest.as_str(), floor.replacement.as_str()), ("2.32.3", ">=2.32.3"));
        let bounded = update_specifier(">=4.2,<5", &releases(&["5.1.0", "4.2.10", "4.2.0"])).unwrap();
        assert_eq!((bounded.latest.as_str(), bounded.replacement.as_str()), ("4.2.10", ">=4.2.10,<5"));
        let compatible = update_specifier("~=1.4", &releases(&["2.5.1", "1.4.9"])).unwrap();
        assert_eq!((compatible.latest.as_str(), compatible.replacement.as_str()), ("2.5.1", "~=2.5"));
        assert!(update_specifier("*", &latest).is_none());
        assert!(update_specifier("", &latest).is_none());
        assert!(update_specifier(">=2.32.3", &latest).is_none());
    }

    #[test]
    fn names_normalize_per_pep_503() {
        assert_eq!(normalize("Typing__Extensions"), "typing-extensions");
        assert_eq!(normalize("zope.interface"), "zope-interface");
    }

    #[test]
    fn finds_an_index_named_by_the_manifest() {
        for text in [
            "requests\n--index-url https://pypi.acme.dev/simple\n",
            "--extra-index-url=https://pypi.acme.dev/simple\n",
            "-i https://pypi.acme.dev/simple\n",
            "[project]\n[[tool.uv.index]]\nurl = \"https://pypi.acme.dev\"\n",
            "[[tool.poetry.source]]\n",
        ] {
            assert!(names_index(text), "{text}");
        }
        for text in ["requests>=2\n", "--index-url https://pypi.org/simple\n", "-r base.txt\n", "-invalid\n"] {
            assert!(!names_index(text), "{text}");
        }
    }

    fn releases(list: &[&str]) -> Vec<String> {
        list.iter().map(|version| (*version).to_owned()).collect()
    }

    #[test]
    fn updates_requirements_to_the_newest_release_preserving_shape() {
        let latest = releases(&["2.32.3", "2.31.0"]);
        let exact = update("requests==2.31.0", &latest).unwrap();
        assert_eq!((exact.latest.as_str(), exact.replacement.as_str()), ("2.32.3", "requests==2.32.3"));
        let floor = update("requests >= 2.0", &releases(&["3.0.0", "2.32.3"])).unwrap();
        assert_eq!((floor.latest.as_str(), floor.replacement.as_str()), ("3.0.0", "requests >= 3.0.0"));
        let compatible = update("requests~=1.4", &releases(&["2.5.1", "1.4.9"])).unwrap();
        assert_eq!((compatible.latest.as_str(), compatible.replacement.as_str()), ("2.5.1", "requests~=2.5"));
        let patch = update("requests~=1.4.2", &releases(&["1.4.9", "1.4.2"])).unwrap();
        assert_eq!((patch.latest.as_str(), patch.replacement.as_str()), ("1.4.9", "requests~=1.4.9"));
        assert!(update("requests==3.0", &latest).is_none());
        assert!(update("requests>=2.32.3", &latest).is_none());
        assert!(update("requests", &latest).is_none());
    }

    #[test]
    fn keeps_extras_markers_and_parentheses() {
        let latest = releases(&["3.0.0", "2.32.3"]);
        let extras = update("requests[socks]>=2.31 ; python_version >= \"3.10\"", &latest).unwrap();
        assert_eq!(extras.latest, "3.0.0");
        assert_eq!(extras.replacement, "requests[socks]>=3.0.0 ; python_version >= \"3.10\"");
        let parenthesized = update("flask (>=2)", &releases(&["3.0.0"])).unwrap();
        assert_eq!(parenthesized.replacement, "flask (>=3.0.0)");
        let marker =
            update("typing_extensions[extra]>=4.0 ; python_version < \"3.11\"", &releases(&["4.2.0"])).unwrap();
        assert_eq!(marker.replacement, "typing_extensions[extra]>=4.2.0 ; python_version < \"3.11\"");
    }

    #[test]
    fn offers_prereleases_only_when_asked_or_nothing_else_exists() {
        let stable = releases(&["2.32.3", "3.0.0b1"]);
        let final_release = update("requests>=2.0", &stable).unwrap();
        assert_eq!(final_release.latest, "2.32.3");
        assert_eq!(final_release.replacement, "requests>=2.32.3");
        let pinned = update("requests>=3.0.0a1", &stable).unwrap();
        assert_eq!(pinned.latest, "3.0.0b1");
        assert_eq!(pinned.replacement, "requests>=3.0.0b1");
        let only_pre = update("requests>=2.0", &releases(&["3.0.0b1"])).unwrap();
        assert_eq!(only_pre.latest, "3.0.0b1");
        let final_from_rc = update("requests==3.0.0a1", &releases(&["3.0.0b1", "3.0.0"])).unwrap();
        assert_eq!(final_from_rc.latest, "3.0.0");
        assert_eq!(final_from_rc.replacement, "requests==3.0.0");
    }

    #[test]
    fn updates_compound_specifiers_within_their_bounds() {
        let latest = releases(&["5.1.0", "4.2.10", "4.2.0"]);
        let bounded = update("Django>=4.2,<5", &latest).unwrap();
        assert_eq!(bounded.latest, "4.2.10");
        assert_eq!(bounded.replacement, "Django>=4.2.10,<5");
        assert!(update("Django>=4.2,<5", &releases(&["5.1.0", "4.1.0"])).is_none());
        let excluded = update("Django>=4.2,!=4.2.5,<5", &releases(&["5.1.0", "4.2.10", "4.2.5"])).unwrap();
        assert_eq!(excluded.replacement, "Django>=4.2.10,!=4.2.5,<5");
        assert!(update("Django<5", &latest).is_none());
        assert!(update("Django!=5.0", &latest).is_none());
        let star = update("requests==2.*", &releases(&["3.0.0", "2.32.3"])).unwrap();
        assert_eq!((star.latest.as_str(), star.replacement.as_str()), ("3.0.0", "requests==3.*"));
        assert!(update("requests==2.*", &releases(&["2.32.3"])).is_none());
    }

    #[test]
    fn skips_direct_urls_paths_and_archives() {
        let latest = releases(&["1.0"]);
        for requirement in [
            "pkg @ https://example.com/pkg.zip",
            "pkg @ file:./vendor/pkg.whl",
            "./pkg",
            "../pkg",
            "foo-1.0-py3-none-any.whl",
        ] {
            assert!(update(requirement, &latest).is_none(), "{requirement}");
        }
        assert!(!registry_requirement("pkg @ https://example.com/pkg.zip"));
        assert!(registry_requirement("requests>=2"));
        assert!(registry_requirement("requests"));
    }
}
