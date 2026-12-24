//! Targets of a Ninja build CMake already generated, when the File API reply is absent.
//!
//! `cmake --preset` and CLion write `build.ninja` without this IDE's File API queries. The
//! generator's link comments name each executable and library, so those targets show up before
//! the IDE configures the directory itself.

use super::file_api::{CodeModel, Configuration, Target, TargetKind};
use std::fs;
use std::path::{Path, PathBuf};

/// The codemodel of `build` when it was configured for `root` and CMake's Ninja generator
/// wrote `build.ninja`. `None` for any other generator, a missing cache, or another project.
pub(super) fn codemodel(build: &Path, root: &Path) -> Option<CodeModel> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::SystemTime;
    /// Detection runs often and a large project's `build.ninja` runs to tens of megabytes: it is
    /// read again only once CMake rewrites it.
    type Key = (PathBuf, PathBuf);
    type Read = (SystemTime, u64, Option<CodeModel>);
    static CACHE: Mutex<Option<HashMap<Key, Read>>> = Mutex::new(None);
    let path = build.join("build.ninja");
    let meta = fs::metadata(&path).ok().filter(|m| m.is_file())?;
    if !configured_here(build, root) {
        return None;
    }
    let stamp = (meta.modified().ok()?, meta.len());
    let key = (path.clone(), root.to_path_buf());
    let mut cache = CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let cache = cache.get_or_insert_with(HashMap::new);
    if let Some((modified, len, model)) = cache.get(&key)
        && (*modified, *len) == stamp
    {
        return model.clone();
    }
    let model = fs::read_to_string(&path).ok().and_then(|text| parse(&text, root));
    cache.insert(key, (stamp.0, stamp.1, model.clone()));
    model
}

fn parse(text: &str, root: &Path) -> Option<CodeModel> {
    let lines = logical_lines(text);
    let mut targets: Vec<Target> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if let Some((kind, name)) = link_comment(&lines[i]) {
            let mut j = i + 1;
            while j < lines.len() && {
                let trimmed = lines[j].trim();
                trimmed.is_empty() || trimmed.starts_with('#')
            } {
                j += 1;
            }
            if let Some(edge) = lines.get(j).and_then(|line| parse_build(line))
                && !edge.output.is_empty()
                && !targets.iter().any(|target| target.name == name)
            {
                targets.push(Target {
                    id: name.clone(),
                    name,
                    kind,
                    artifacts: vec![edge.output],
                    sources: Vec::new(),
                    dependencies: Vec::new(),
                    compile_groups: Vec::new(),
                    generator_provided: false,
                    custom_target: false,
                    links_gtest: false,
                });
            }
        }
        i += 1;
    }
    if targets.is_empty() {
        return None;
    }
    let names: Vec<String> = targets.iter().map(|target| target.name.clone()).collect();
    for line in &lines {
        let Some(edge) = parse_build(line) else { continue };
        let Some(name) = compiler_target(&edge.rule, &names) else { continue };
        let Some(source) = edge.inputs.first() else { continue };
        let Some(target) = targets.iter_mut().find(|target| target.name == name) else { continue };
        let source = source_path(root, source);
        if !source.is_empty() && !target.sources.contains(&source) {
            target.sources.push(source);
        }
    }
    Some(CodeModel {
        source: Some(root.to_path_buf()),
        configurations: vec![Configuration { name: configuration(text), targets }],
    })
}

/// `CMAKE_HOME_DIRECTORY` is the source tree this build was configured for.
fn configured_here(build: &Path, root: &Path) -> bool {
    let Ok(cache) = fs::read_to_string(build.join("CMakeCache.txt")) else { return false };
    let Some(home) = cache.lines().find_map(|line| {
        line.strip_prefix("CMAKE_HOME_DIRECTORY:INTERNAL=")
            .or_else(|| line.strip_prefix("CMAKE_HOME_DIRECTORY:STATIC="))
    }) else {
        return false;
    };
    match (ide_core::canonicalize(Path::new(home.trim())), ide_core::canonicalize(root)) {
        (Ok(home), Ok(root)) => home == root,
        _ => false,
    }
}

fn configuration(text: &str) -> String {
    for line in text.lines() {
        if let Some(value) = line.trim().strip_prefix("CONFIGURATION = ") {
            return value.trim().to_owned();
        }
    }
    for line in text.lines() {
        if let Some(value) = line.trim().strip_prefix("# Configurations: ") {
            return value.split([',', ';']).next().unwrap_or("").trim().to_owned();
        }
    }
    String::new()
}

fn link_comment(line: &str) -> Option<(TargetKind, String)> {
    let rest = line.trim().strip_prefix("# Link build statements for ")?;
    let (kind, name) = rest.split_once(" target ")?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    Some((TargetKind::parse(kind)?, name.to_owned()))
}

/// `{lang}_COMPILER__{name}_{config}` or `{lang}_COMPILER__{name}_unscanned_{config}`.
fn compiler_target<'a>(rule: &str, names: &'a [String]) -> Option<&'a str> {
    let rest = rule.split("_COMPILER__").nth(1)?;
    names
        .iter()
        .filter(|name| rest.starts_with(name.as_str()) && rest[name.len()..].starts_with('_'))
        .max_by_key(|name| name.len())
        .map(String::as_str)
}

struct Edge {
    output: String,
    rule: String,
    inputs: Vec<String>,
}

fn parse_build(line: &str) -> Option<Edge> {
    let rest = line.trim().strip_prefix("build ")?;
    let (output, after) = split_output(rest)?;
    let mut tokens = tokenize(after);
    let rule = tokens.first().cloned()?;
    tokens.remove(0);
    let inputs = tokens.into_iter().take_while(|token| token != "|").collect();
    Some(Edge { output, rule, inputs })
}

/// The first output of a `build` statement, and the text after its `:`.
fn split_output(rest: &str) -> Option<(String, &str)> {
    let chars: Vec<(usize, char)> = rest.char_indices().collect();
    let mut output = String::new();
    let mut in_token = false;
    let mut first_done = false;
    let mut i = 0;
    while i < chars.len() {
        let (index, ch) = chars[i];
        if ch == '$' && i + 1 < chars.len() {
            // `$` escapes the next character: `$:` is a colon, `$$` is `$`.
            let decoded = chars[i + 1].1;
            if !first_done {
                if decoded == ' ' && in_token {
                    first_done = true;
                } else if decoded != ' ' {
                    output.push(decoded);
                    in_token = true;
                }
            }
            i += 2;
            continue;
        }
        if ch == ':' && in_token {
            return Some((output, rest[index + ch.len_utf8()..].trim_start()));
        }
        if ch == ' ' {
            if in_token {
                first_done = true;
            }
            i += 1;
            continue;
        }
        if !first_done {
            output.push(ch);
            in_token = true;
        }
        i += 1;
    }
    None
}

fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch == '$' {
            // `$` escapes the next character: `$:` is a colon, `$$` is `$`.
            current.push(chars.next().unwrap_or('$'));
            continue;
        }
        if ch == ' ' || ch == '|' {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            if ch == '|' {
                tokens.push("|".to_owned());
                break;
            }
            continue;
        }
        current.push(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// `$` at the end of a physical line continues it. `$$` is a literal `$`.
fn logical_lines(text: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut current = String::new();
    for line in text.split_inclusive('\n') {
        let piece = line.trim_end_matches(['\n', '\r']);
        let continued = piece.ends_with('$') && !piece.ends_with("$$");
        if continued {
            current.push_str(&piece[..piece.len() - 1]);
        } else {
            current.push_str(piece);
            lines.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
}

fn source_path(root: &Path, raw: &str) -> String {
    let raw = slash(&PathBuf::from(raw));
    let root = slash(root);
    let raw = raw.trim_end_matches('/');
    let root = root.trim_end_matches('/');
    let prefix = format!("{root}/");
    if raw.len() > prefix.len() && raw[..prefix.len()].eq_ignore_ascii_case(&prefix) {
        raw[prefix.len()..].to_owned()
    } else {
        raw.to_owned()
    }
}

fn slash(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ninja(root: &Path, source: &str) -> String {
        let encoded = slash(&root.join(source)).replace(':', "$:");
        format!(
            r#"# CMAKE generated file: DO NOT EDIT!
# Configurations: Debug
CONFIGURATION = Debug

build src/main.c.obj: C_COMPILER__demo_Debug {encoded} || cmake_object_order_depends_target_demo

# Link build statements for STATIC_LIBRARY target math

build libmath.a: C_STATIC_LIBRARY_LINKER__math_Debug math.c.obj

# Link build statements for EXECUTABLE target demo

# Link the executable demo
build demo: C_EXECUTABLE_LINKER__demo_Debug $
  src/main.c.obj

build all: phony demo
"#
        )
    }

    #[test]
    fn a_configured_ninja_build_names_its_libraries_and_executables() {
        let root = tempfile::tempdir().unwrap();
        let build = root.path().join("out");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("CMakeCache.txt"), format!("CMAKE_HOME_DIRECTORY:INTERNAL={}\n", slash(root.path())))
            .unwrap();
        fs::write(build.join("build.ninja"), ninja(root.path(), "src/main.c")).unwrap();
        let model = codemodel(&build, root.path()).unwrap();
        assert_eq!(model.configurations[0].name, "Debug");
        let names: Vec<_> = model.configurations[0].targets.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["math", "demo"]);
        let demo = model.configurations[0].targets.iter().find(|t| t.name == "demo").unwrap();
        assert_eq!(demo.kind, TargetKind::Executable);
        assert_eq!(demo.artifacts, ["demo"]);
        assert_eq!(demo.sources, ["src/main.c"]);
        let math = model.configurations[0].targets.iter().find(|t| t.name == "math").unwrap();
        assert_eq!(math.kind, TargetKind::StaticLibrary);
        assert_eq!(math.artifacts, ["libmath.a"]);
        // Another project's cache is not this tree's targets.
        fs::write(build.join("CMakeCache.txt"), "CMAKE_HOME_DIRECTORY:INTERNAL=/somewhere/else\n").unwrap();
        assert!(codemodel(&build, root.path()).is_none());
    }
}
