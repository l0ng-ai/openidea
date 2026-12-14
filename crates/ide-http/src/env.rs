//! Environments (`http-client.env.json`, `http-client.private.env.json`) and
//! `{{variable}}` substitution.
//!
//! ```json
//! { "$shared": { "version": "v1" }, "dev": { "host": "localhost:8080" } }
//! ```
//!
//! Lookup order for `{{name}}` with an environment selected: the private
//! environment, the public environment, private `$shared`, public `$shared`, then
//! file variables (`@name = …`), as in the JetBrains HTTP Client. Without one, file
//! variables come before `$shared`.
//! Dynamic variables: `$uuid` / `$random.uuid`, `$timestamp`, `$isoTimestamp`,
//! `$randomInt` / `$random.integer`.

use ide_core::{IdeError, IdeResult};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

pub const PUBLIC_FILE: &str = "http-client.env.json";
pub const PRIVATE_FILE: &str = "http-client.private.env.json";
const SHARED: &str = "$shared";

type EnvMap = BTreeMap<String, BTreeMap<String, String>>;

/// The environment files that apply to a request file.
#[derive(Debug, Default, Clone)]
pub struct Environments {
    public: EnvMap,
    private: EnvMap,
}

/// Folders searched for env files: the request file's folder and its
/// ancestors up to (and including) `root`; `root` itself when the file is outside it.
fn search_dirs(file: Option<&Path>, root: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(mut dir) = file.and_then(Path::parent) {
        loop {
            dirs.push(dir.to_path_buf());
            if root.is_none_or(|r| dir == r || !dir.starts_with(r)) {
                break;
            }
            match dir.parent() {
                Some(p) => dir = p,
                None => break,
            }
        }
    }
    if let Some(r) = root
        && !dirs.iter().any(|d| d == r)
    {
        dirs.push(r.to_path_buf());
    }
    dirs
}

fn parse_env(text: &str) -> IdeResult<EnvMap> {
    use serde_json::value::RawValue;

    let invalid = |e| IdeError::invalid(format!("invalid environment file: {e}"));
    // Editors on Windows (Notepad) save UTF-8 with a byte order mark, which serde_json rejects.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: Box<RawValue> = serde_json::from_str(text).map_err(invalid)?;
    let mut out = EnvMap::new();
    if !value.get().starts_with('{') {
        return Ok(out);
    }
    let envs: BTreeMap<String, Box<RawValue>> = serde_json::from_str(value.get()).map_err(invalid)?;
    for (env, vars) in envs {
        if !vars.get().starts_with('{') {
            continue;
        }
        let vars: BTreeMap<String, Box<RawValue>> = serde_json::from_str(vars.get()).map_err(invalid)?;
        let mut map = BTreeMap::new();
        for (k, v) in vars {
            let raw = v.get();
            let s = match raw.as_bytes().first() {
                Some(b'"') => serde_json::from_str::<String>(raw).map_err(invalid)?,
                // Keep numeric tokens: Value::Number would round decimals and large integers.
                _ if is_variable(raw) => raw.to_owned(),
                // Objects configure SSL / auth in IDEA; not variables.
                _ => continue,
            };
            map.insert(k, s);
        }
        out.insert(env, map);
    }
    Ok(out)
}

/// Whether `value`, JSON text, is a string, a number or a boolean.
fn is_variable(value: &str) -> bool {
    matches!(value.as_bytes().first(), Some(b'"' | b'-' | b'0'..=b'9' | b't' | b'f'))
}

/// The nearest `name` in `dirs`, decoded like the editor opens it (a BOM, UTF-16, or a
/// legacy encoding such as GBK from Notepad's ANSI), so a file that shows fine in the editor
/// is never skipped as unreadable.
fn read_first(dirs: &[PathBuf], name: &str) -> IdeResult<EnvMap> {
    for d in dirs {
        let p = d.join(name);
        if !p.is_file() {
            continue;
        }
        let text = ide_vfs::load_text(&p).map_err(|e| IdeError::invalid(format!("{}: {}", p.display(), e.message)))?;
        return parse_env(&text.text).map_err(|e| IdeError::invalid(format!("{}: {}", p.display(), e.message)));
    }
    Ok(EnvMap::new())
}

/// The public (or private) environment file that applies to `file`: the nearest existing one,
/// else a new one next to `file` holding a sample environment to fill in.
pub fn environment_file(file: &Path, root: Option<&Path>, private: bool) -> IdeResult<PathBuf> {
    let name = if private { PRIVATE_FILE } else { PUBLIC_FILE };
    if let Some(found) = search_dirs(Some(file), root).into_iter().map(|d| d.join(name)).find(|p| p.is_file()) {
        return Ok(found);
    }
    let dir = file.parent().ok_or_else(|| IdeError::invalid("the request file has no folder"))?;
    let path = dir.join(name);
    std::fs::write(&path, "{\n  \"dev\": {\n    \"name\": \"value\"\n  }\n}\n")
        .map_err(|e| IdeError::internal(format!("cannot create {}: {e}", path.display())))?;
    Ok(path)
}

/// Where `{{name}}` is defined in the environment files that apply to `file`: the key `name`
/// in each environment (and `$shared`) of the nearest private file, then of the nearest public
/// file — the lookup order. With `env`, only the key a request run in that environment reads.
/// Positions are 0-based lines and UTF-16 columns of the key, quotes included.
pub fn variable_definitions(
    file: &Path,
    root: Option<&Path>,
    name: &str,
    env: Option<&str>,
) -> Vec<ide_core::Location> {
    let dirs = search_dirs(Some(file), root);
    let mut keys = Vec::new();
    for file_name in [PRIVATE_FILE, PUBLIC_FILE] {
        let Some(path) = dirs.iter().map(|d| d.join(file_name)).find(|p| p.is_file()) else { continue };
        let Ok(text) = ide_vfs::load_text(&path) else { continue };
        let mut found = environment_keys(&text.text, name);
        if env.is_some() {
            // Of a key written twice, a run reads the last one.
            found.reverse();
        }
        for (key_env, range) in found {
            keys.push((key_env, ide_core::Location { path: path.clone().into(), range, uri: None }));
        }
    }
    if let Some(env) = env {
        let used = [env, SHARED].into_iter().find_map(|wanted| keys.iter().position(|(e, _)| e == wanted));
        keys = used.map(|i| keys.swap_remove(i)).into_iter().collect();
    }
    keys.into_iter().map(|(_, location)| location).collect()
}

/// The environment and range of keys equal to `name` one level inside the top-level object (an
/// environment's variables), found by scanning the JSON text without building a value. Keys whose
/// value is not a variable (an object, an array or null) are left out.
fn environment_keys(text: &str, name: &str) -> Vec<(String, ide_core::Range)> {
    use ide_core::{Pos, Range};
    let mut found = Vec::new();
    let mut env = String::new();
    let (mut line, mut col) = (0u32, 0u32);
    let mut depth = 0usize;
    let mut chars = text.char_indices();
    // Whether a string may be a key: set after `{` or `,`.
    let mut expect_key = false;
    while let Some((from, c)) = chars.next() {
        match c {
            '"' => {
                let start = Pos::new(line, col);
                col += 1;
                let mut closing = None;
                let mut escaped = false;
                for (at, c) in chars.by_ref() {
                    col += c.len_utf16() as u32;
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        closing = Some(at);
                        break;
                    }
                }
                let end = Pos::new(line, col);
                if expect_key
                    && (depth == 1 || depth == 2)
                    && let Some(to) = closing
                    && let Some(value) = text[to + 1..].trim_start().strip_prefix(':')
                    && let Ok(key) = serde_json::from_str::<String>(&text[from..=to])
                {
                    if depth == 1 {
                        env = key;
                    } else if key == name && is_variable(value.trim_start()) {
                        found.push((env.clone(), Range { start, end }));
                    }
                }
                expect_key = false;
                continue;
            }
            '{' | '[' => {
                depth += 1;
                expect_key = c == '{';
            }
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' => expect_key = true,
            ':' => expect_key = false,
            '\n' => {
                line += 1;
                col = 0;
                continue;
            }
            _ => {}
        }
        col += c.len_utf16() as u32;
    }
    found
}

impl Environments {
    pub fn load(file: Option<&Path>, root: Option<&Path>) -> IdeResult<Self> {
        let dirs = search_dirs(file, root);
        Ok(Self { public: read_first(&dirs, PUBLIC_FILE)?, private: read_first(&dirs, PRIVATE_FILE)? })
    }

    pub fn from_json(public: &str, private: &str) -> IdeResult<Self> {
        let p = |s: &str| if s.trim().is_empty() { Ok(EnvMap::new()) } else { parse_env(s) };
        Ok(Self { public: p(public)?, private: p(private)? })
    }

    /// Environment names (excluding `$shared`), sorted.
    pub fn names(&self) -> Vec<String> {
        let set: BTreeSet<&String> = self.public.keys().chain(self.private.keys()).filter(|k| *k != SHARED).collect();
        set.into_iter().cloned().collect()
    }

    /// Variables of `env` merged in lookup order (first wins).
    pub fn variables(&self, env: Option<&str>) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let mut layer = |m: Option<&BTreeMap<String, String>>| {
            for (k, v) in m.into_iter().flatten() {
                out.entry(k.clone()).or_insert_with(|| v.clone());
            }
        };
        if let Some(env) = env {
            layer(self.private.get(env));
            layer(self.public.get(env));
        }
        layer(self.private.get(SHARED));
        layer(self.public.get(SHARED));
        out
    }
}

fn dynamic(name: &str) -> Option<String> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    match name {
        "$uuid" | "$random.uuid" => Some(uuid::Uuid::new_v4().to_string()),
        "$timestamp" => Some(now.as_secs().to_string()),
        "$isoTimestamp" => Some(iso8601(now.as_secs())),
        "$randomInt" | "$random.integer" | "$random.integer()" => {
            Some((uuid::Uuid::new_v4().as_u128() % 1000).to_string())
        }
        _ => None,
    }
}

/// `secs` since the epoch as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
fn iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Resolves `{{name}}` references. File variables may reference other
/// variables; unresolved names are collected in `missing` and left as written.
pub struct Resolver<'a> {
    pub file_vars: &'a [(String, String)],
    pub env: HashMap<String, String>,
    /// Session variables from `client.global.set`.
    pub globals: &'a HashMap<String, String>,
    /// An environment is selected: its values override file variables.
    pub env_first: bool,
}

impl Resolver<'_> {
    fn lookup(&self, name: &str, depth: u32, missing: &mut BTreeSet<String>) -> Option<String> {
        let file = || self.file_vars.iter().rev().find(|(k, _)| k == name).map(|(_, v)| v.clone());
        let env = || self.env.get(name).cloned();
        let global = || self.globals.get(name).cloned();
        // JetBrains order: environment → global → file (`$shared` lives in `env`).
        let found =
            if self.env_first { env().or_else(global).or_else(file) } else { global().or_else(file).or_else(env) };
        match found {
            Some(v) => Some(if depth < 8 { self.substitute_inner(&v, depth + 1, missing) } else { v }),
            None => dynamic(name),
        }
    }

    fn substitute_inner(&self, text: &str, depth: u32, missing: &mut BTreeSet<String>) -> String {
        let mut out = String::with_capacity(text.len());
        let mut rest = text;
        while let Some(start) = rest.find("{{") {
            out.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            let Some(end) = after.find("}}") else {
                out.push_str(&rest[start..]);
                return out;
            };
            let name = after[..end].trim();
            match self.lookup(name, depth, missing) {
                Some(v) => out.push_str(&v),
                None => {
                    missing.insert(name.to_owned());
                    out.push_str(&rest[start..start + 2 + end + 2]);
                }
            }
            rest = &after[end + 2..];
        }
        out.push_str(rest);
        out
    }

    pub fn substitute(&self, text: &str, missing: &mut BTreeSet<String>) -> String {
        self.substitute_inner(text, 0, missing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_exact_numeric_environment_tokens() {
        for token in [
            "0",
            "-0",
            "0.0",
            "-0.000",
            "1",
            "-1",
            "9007199254740991",
            "9007199254740992",
            "9007199254740993",
            "9223372036854775807",
            "-9223372036854775808",
            "18446744073709551615",
            "18446744073709551616",
            "123456789012345678901234567890",
            "-123456789012345678901234567890",
            "1.0000000000000000002",
            "-1.0000000000000000002",
            "0.12345678901234567890123456789",
            "-0.0000000000000000000000000001",
            "1e-400",
            "-1e-400",
            "1e400",
            "-1e400",
            "1.2300e+20",
            "1.2300E+020",
        ] {
            let json = format!(r#"{{"dev":{{"value":{token}}}}}"#);
            let envs = Environments::from_json(&json, "").unwrap();
            let vars = envs.variables(Some("dev"));
            assert_eq!(vars["value"], token);
            let empty = HashMap::new();
            let resolver = Resolver { file_vars: &[], env: vars, globals: &empty, env_first: true };
            let mut missing = BTreeSet::new();
            assert_eq!(resolver.substitute("{\"value\":{{value}}}", &mut missing), format!(r#"{{"value":{token}}}"#));
            assert!(missing.is_empty());
        }
    }

    #[test]
    fn rejects_malformed_numeric_environment_tokens() {
        for token in ["01", "+1", "1.", ".1", "NaN", "Infinity", "--1", "1e", "1e+", "1e--2", "0xFF"] {
            let json = format!(r#"{{"dev":{{"value":{token}}}}}"#);
            assert!(Environments::from_json(&json, "").is_err(), "accepted {token}");
        }
        assert!(Environments::from_json(r#"{"dev":{"ssl":{"invalid":01}}}"#, "").is_err());
    }

    #[test]
    fn reads_numeric_tokens_with_whitespace_and_escaped_names() {
        let envs = Environments::from_json(
            "\u{feff} \n { \"de\\u0076\": \n {\"va\\u006cue\": \t 1.2300E+020, \"value\": 1.0000000000000000002 }} \n",
            "",
        )
        .unwrap();
        assert_eq!(envs.names(), vec!["dev"]);
        assert_eq!(envs.variables(Some("dev"))["value"], "1.0000000000000000002");
    }

    #[test]
    fn exact_environment_parsing_keeps_types_and_precedence() {
        let envs = Environments::from_json(
            r#"{"$shared":{"shared":1.0000000000000000002},"dev":{"v":1,"v":9007199254740993,"enabled":true,"disabled":false,"s":"a\n\"b","null":null,"ssl":{},"arr":[]},"other":42}"#,
            r#"{"dev":{"v":9223372036854775807}}"#,
        ).unwrap();
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["v"], "9223372036854775807");
        assert_eq!(vars["shared"], "1.0000000000000000002");
        assert_eq!(vars["enabled"], "true");
        assert_eq!(vars["disabled"], "false");
        assert_eq!(vars["s"], "a\n\"b");
        assert!(!vars.contains_key("null"));
        assert!(!vars.contains_key("ssl"));
        assert!(!vars.contains_key("arr"));
        assert_eq!(Environments::from_json("[]", "").unwrap().names(), Vec::<String>::new());
        assert!(Environments::from_json(r#"{"dev":{"v":01}}"#, "").is_err());
    }

    #[test]
    fn finds_variable_keys_in_every_environment_private_first() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("api")).unwrap();
        std::fs::write(
            root.join(PUBLIC_FILE),
            "{\n  \"$shared\": { \"host\": \"shared\" },\n  \"dev\": {\n    \"name\": \"host\",\n    \"host\": \"localhost\",\n    \"ssl\": { \"host\": \"nested\" }\n  },\n  \"prod\": { \"hostname\": \"x\", \"host\": \"example.com\" }\n}\n",
        )
        .unwrap();
        std::fs::write(root.join("api").join(PRIVATE_FILE), "{ \"dev\": { \"😀\": 1, \"host\": \"secret\" } }")
            .unwrap();
        let file = root.join("api").join("requests.http");
        let found = variable_definitions(&file, Some(root), "host", None);
        let at: Vec<_> = found
            .iter()
            .map(|l| {
                (
                    l.path.0.file_name().unwrap().to_string_lossy().into_owned(),
                    l.range.start.line,
                    l.range.start.col,
                    l.range.end.col,
                )
            })
            .collect();
        assert_eq!(
            at,
            vec![
                (PRIVATE_FILE.to_owned(), 0, 20, 26),
                (PUBLIC_FILE.to_owned(), 1, 15, 21),
                (PUBLIC_FILE.to_owned(), 4, 4, 10),
                (PUBLIC_FILE.to_owned(), 7, 29, 35),
            ],
            "values and nested objects are not definitions"
        );
        assert!(variable_definitions(&file, Some(root), "missing", None).is_empty());
    }

    #[test]
    fn finds_the_variable_key_the_selected_environment_reads() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let private = r#"{
            "$shared": { "host": 1, "key": 1 },
            "stage": { "token": 1 },
            "dev": { "token": 1, "ssl": { "x": 1 }, "empty": null }
        }"#;
        let public = r#"{
            "$shared": { "key": 1, "name": 1 },
            "dev": { "host": 1, "token": 1, "ssl": "x", "empty": true },
            "stage": { "token": 1 },
            "prod": { "host": 1, "only": 1 },
            "\u6d4b\u8bd5": {
                "na\u006de": 1
            },
            "twice": {
                "host": 1,
                "host": 2
            }
        }"#;
        std::fs::write(root.join(PRIVATE_FILE), private).unwrap();
        std::fs::write(root.join(PUBLIC_FILE), public).unwrap();
        let file = root.join("requests.http");
        let at = |name: &str, env: &str| {
            let found = variable_definitions(&file, Some(root), name, Some(env));
            found
                .iter()
                .map(|l| (l.path.0.file_name().unwrap().to_string_lossy().into_owned(), l.range.start.line))
                .collect::<Vec<_>>()
        };
        assert_eq!(at("host", "prod"), [(PUBLIC_FILE.to_owned(), 4)]);
        assert_eq!(at("host", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "the environment comes before private $shared");
        assert_eq!(at("host", "stage"), [(PRIVATE_FILE.to_owned(), 1)]);
        assert_eq!(at("token", "dev"), [(PRIVATE_FILE.to_owned(), 3)], "private comes before public");
        assert_eq!(at("key", "prod"), [(PRIVATE_FILE.to_owned(), 1)]);
        assert_eq!(at("only", "dev"), []);
        assert_eq!(at("ssl", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "an object is not a variable");
        assert_eq!(at("empty", "dev"), [(PUBLIC_FILE.to_owned(), 2)], "null is not a variable");
        assert_eq!(at("name", "测试"), [(PUBLIC_FILE.to_owned(), 6)], "keys may be escaped");
        assert_eq!(at("host", "twice"), [(PUBLIC_FILE.to_owned(), 10)], "the last duplicate wins");

        // Half-typed files.
        std::fs::write(root.join(PUBLIC_FILE), r#"{ "prod": { "host": 1 }, "dev": { "测"#).unwrap();
        assert_eq!(at("host", "prod"), [(PUBLIC_FILE.to_owned(), 0)]);
    }

    #[test]
    fn merges_private_public_and_shared() {
        let envs = Environments::from_json(
            r#"{"$shared":{"v":"1","host":"shared"},"dev":{"host":"localhost","port":8080,"ssl":{"x":1}},"prod":{}}"#,
            r#"{"dev":{"token":"secret"},"$shared":{"v":"2"}}"#,
        )
        .unwrap();
        assert_eq!(envs.names(), vec!["dev", "prod"]);
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["host"], "localhost");
        assert_eq!(vars["port"], "8080");
        assert_eq!(vars["token"], "secret");
        assert_eq!(vars["v"], "2");
        assert!(!vars.contains_key("ssl"));
        assert_eq!(envs.variables(None)["host"], "shared");
    }

    #[test]
    fn substitutes_file_env_and_dynamic_variables() {
        let file_vars =
            vec![("host".to_owned(), "localhost".to_owned()), ("base".to_owned(), "https://{{host}}".to_owned())];
        let env = HashMap::from([("host".to_owned(), "example.com".to_owned())]);
        let empty = HashMap::new();
        let r = Resolver { file_vars: &file_vars, env: env.clone(), globals: &empty, env_first: true };
        let mut missing = BTreeSet::new();
        // The environment's `host` overrides the file's, also inside a file variable.
        assert_eq!(r.substitute("{{ base }}/a?x={{nope}}", &mut missing), "https://example.com/a?x={{nope}}");
        let file_first = Resolver { file_vars: &file_vars, env, globals: &empty, env_first: false };
        assert_eq!(file_first.substitute("{{base}}", &mut BTreeSet::new()), "https://localhost");
        assert_eq!(missing.into_iter().collect::<Vec<_>>(), vec!["nope"]);
        let mut missing = BTreeSet::new();
        let id = r.substitute("{{$uuid}}", &mut missing);
        assert_eq!(id.len(), 36);
        assert!(missing.is_empty());
        assert_eq!(r.substitute("{{unterminated", &mut missing), "{{unterminated");
    }

    #[test]
    fn globals_resolve_between_env_and_file() {
        let file_vars = vec![("token".to_owned(), "file".to_owned())];
        let env = HashMap::from([("token".to_owned(), "env".to_owned())]);
        let globals = HashMap::from([("token".to_owned(), "global".to_owned())]);
        let with_env = Resolver { file_vars: &file_vars, env: env.clone(), globals: &globals, env_first: true };
        assert_eq!(with_env.substitute("{{token}}", &mut BTreeSet::new()), "env");
        let no_env = Resolver { file_vars: &file_vars, env: HashMap::new(), globals: &globals, env_first: false };
        assert_eq!(no_env.substitute("{{token}}", &mut BTreeSet::new()), "global");
    }

    #[test]
    fn self_reference_terminates() {
        let file_vars = vec![("a".to_owned(), "{{a}}".to_owned())];
        let empty = HashMap::new();
        let r = Resolver { file_vars: &file_vars, env: HashMap::new(), globals: &empty, env_first: true };
        let mut missing = BTreeSet::new();
        assert_eq!(r.substitute("{{a}}", &mut missing), "{{a}}");
    }

    #[test]
    fn iso_timestamps() {
        assert_eq!(iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    }

    #[test]
    fn finds_env_files_in_ancestors_up_to_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("api/v1")).unwrap();
        std::fs::write(root.join(PUBLIC_FILE), r#"{"dev":{"host":"root"}}"#).unwrap();
        std::fs::write(root.join("api").join(PRIVATE_FILE), r#"{"dev":{"token":"t"}}"#).unwrap();
        let envs = Environments::load(Some(&root.join("api/v1/a.http")), Some(root)).unwrap();
        let vars = envs.variables(Some("dev"));
        assert_eq!(vars["host"], "root");
        assert_eq!(vars["token"], "t");
        // A scratch file outside the project still sees the project's environments.
        let other = tempfile::tempdir().unwrap();
        let envs = Environments::load(Some(&other.path().join("s.http")), Some(root)).unwrap();
        assert_eq!(envs.names(), vec!["dev"]);
    }

    #[test]
    fn reads_env_files_in_the_encodings_windows_editors_save() {
        let utf16: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain("{\"dev\":{\"name\":\"测试环境\"}}".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        // Notepad's "ANSI" on a Chinese system: GBK.
        let gbk: Vec<u8> =
            [&b"{\"dev\":{\"name\":\""[..], &[0xB2, 0xE2, 0xCA, 0xD4, 0xBB, 0xB7, 0xBE, 0xB3], b"\"}}"].concat();
        for bytes in ["\u{feff}{\"dev\":{\"name\":\"测试环境\"}}".as_bytes().to_vec(), utf16, gbk] {
            let tmp = tempfile::tempdir().unwrap();
            std::fs::write(tmp.path().join(PUBLIC_FILE), &bytes).unwrap();
            let envs = Environments::load(Some(&tmp.path().join("a.http")), Some(tmp.path())).unwrap();
            assert_eq!(envs.names(), vec!["dev"]);
            assert_eq!(envs.variables(Some("dev"))["name"], "测试环境");
        }
    }

    #[test]
    fn an_environment_file_is_found_up_the_tree_or_created_next_to_the_request() {
        let tmp = tempfile::tempdir().unwrap();
        let api = tmp.path().join("api");
        std::fs::create_dir_all(&api).unwrap();
        let request = api.join("a.http");
        std::fs::write(tmp.path().join(PUBLIC_FILE), "{}").unwrap();
        assert_eq!(environment_file(&request, Some(tmp.path()), false).unwrap(), tmp.path().join(PUBLIC_FILE));
        let private = environment_file(&request, Some(tmp.path()), true).unwrap();
        assert_eq!(private, api.join(PRIVATE_FILE));
        let envs = Environments::load(Some(&request), Some(tmp.path())).unwrap();
        assert_eq!(envs.names(), vec!["dev"], "the new file is a valid environment file");
    }
}
