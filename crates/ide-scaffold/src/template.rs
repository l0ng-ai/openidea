//! `{{field}}` / `{{field|filter|…}}` substitution and `when` conditions. The UI renders
//! field defaults with the same rules (`src/features/new-project/template.ts`).

use crate::model::{Values, When};

/// `template` with each `{{…}}` replaced; unknown fields render empty. `{{#if cond}}…{{/if}}`
/// keeps its body only when `cond` holds: `field` (set and not `false`), `field=value` or
/// `field!=value`. Blocks nest; one newline right after a block tag is dropped, so a tag on a
/// line of its own leaves no blank line.
pub fn render(template: &str, values: &Values) -> String {
    let mut out = String::with_capacity(template.len());
    render_into(template, values, &mut out);
    out
}

fn render_into(template: &str, values: &Values, out: &mut String) {
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else { break };
        out.push_str(&rest[..start]);
        let expr = rest[start + 2..start + 2 + len].trim();
        let after = &rest[start + 2 + len + 2..];
        if let Some(cond) = expr.strip_prefix("#if ") {
            let (body, tail) = block(skip_newline(after));
            if holds(cond.trim(), values) {
                render_into(body, values, out);
            }
            rest = tail;
        } else if expr == "/if" {
            // A stray closing tag.
            rest = skip_newline(after);
        } else {
            out.push_str(&expand(expr, values));
            rest = after;
        }
    }
    out.push_str(rest);
}

/// A template checked out with CRLF line endings (Git on Windows) ends a tag's line with `\r\n`.
fn skip_newline(s: &str) -> &str {
    s.strip_prefix("\r\n").or_else(|| s.strip_prefix('\n')).unwrap_or(s)
}

/// The body of an `{{#if}}` block starting at `s`, and the text after its `{{/if}}`.
fn block(s: &str) -> (&str, &str) {
    let mut depth = 0usize;
    let mut at = 0;
    while let Some(start) = s[at..].find("{{").map(|i| at + i) {
        let Some(len) = s[start + 2..].find("}}") else { break };
        let expr = s[start + 2..start + 2 + len].trim();
        let end = start + 2 + len + 2;
        if expr.starts_with("#if ") {
            depth += 1;
        } else if expr == "/if" {
            if depth == 0 {
                return (&s[..start], skip_newline(&s[end..]));
            }
            depth -= 1;
        }
        at = end;
    }
    (s, "")
}

fn holds(cond: &str, values: &Values) -> bool {
    let get = |f: &str| values.get(f.trim()).map(String::as_str).unwrap_or_default();
    if let Some((field, value)) = cond.split_once("!=") {
        get(field) != value.trim()
    } else if let Some((field, value)) = cond.split_once('=') {
        get(field) == value.trim()
    } else {
        let v = get(cond);
        !v.is_empty() && v != "false"
    }
}

/// The field ids `template` refers to.
#[cfg(test)]
pub fn references(template: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else { break };
        let expr = rest[start + 2..start + 2 + len].trim();
        if let Some(cond) = expr.strip_prefix("#if ") {
            out.push(cond.split(['!', '=']).next().unwrap_or_default().trim().to_owned());
        } else if expr != "/if" {
            out.push(expr.split('|').next().unwrap_or_default().trim().to_owned());
        }
        rest = &rest[start + 2 + len + 2..];
    }
    out
}

/// The filter names `template` uses.
#[cfg(test)]
pub fn filters(template: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        let Some(len) = rest[start + 2..].find("}}") else { break };
        let expr = rest[start + 2..start + 2 + len].trim();
        if !expr.starts_with("#if ") {
            out.extend(expr.split('|').skip(1).map(|f| f.trim().to_owned()));
        }
        rest = &rest[start + 2 + len + 2..];
    }
    out
}

#[cfg(test)]
pub const FILTERS: &[&str] = &[
    "path",
    "ident",
    "java-package",
    "kotlin-package",
    "kebab",
    "snake",
    "pascal",
    "lower",
    "json",
    "c99",
    "cname",
    "bundle",
];

/// Whether `name` is a filter the templates may use: a [`FILTERS`] entry, or `part:<n>`.
#[cfg(test)]
pub fn known_filter(name: &str) -> bool {
    FILTERS.contains(&name)
        || name.strip_prefix("part:").is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

fn expand(expr: &str, values: &Values) -> String {
    let mut parts = expr.split('|').map(str::trim);
    let name = parts.next().unwrap_or_default();
    let mut value = values.get(name).cloned().unwrap_or_default();
    for filter in parts {
        value = apply(filter, &value);
    }
    value
}

fn words(s: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut prev_lower = false;
    for c in s.chars() {
        if !c.is_alphanumeric() {
            if !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
            prev_lower = false;
            continue;
        }
        // `myApp` → `my`, `App`.
        if c.is_uppercase() && prev_lower && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        prev_lower = c.is_lowercase() || c.is_ascii_digit();
        word.push(c);
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

const JAVA_KEYWORDS: &str = "\
    _ abstract assert boolean break byte case catch char class const continue default do double else enum extends \
    false final finally float for goto if implements import instanceof int interface long native new null package \
    private protected public return short static strictfp super switch synchronized this throw throws transient \
    true try void volatile while";

/// Kotlin's hard keywords: the others are fine in a package name.
const KOTLIN_KEYWORDS: &str = "\
    as break class continue do else false for fun if in interface is null object package return super this throw \
    true try typealias typeof val var when while";

/// With the GNU ones: CMake builds as `gnu++` by default, where `linux` and `unix` are macros.
const CPP_KEYWORDS: &str = "\
    alignas alignof and and_eq asm auto bitand bitor bool break case catch char char16_t char32_t char8_t class \
    co_await co_return co_yield compl concept const const_cast consteval constexpr constinit continue decltype \
    default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline \
    int linux long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public \
    register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch \
    template this thread_local throw true try typedef typeid typename typeof union unix unsigned using virtual \
    void volatile wchar_t while xor xor_eq";

fn is_one_of(word: &str, list: &str) -> bool {
    list.split(' ').any(|w| w == word)
}

/// `package` with an underscore after each segment that is one of `keywords` (JLS 6.1).
fn package_name(package: &str, keywords: &str) -> String {
    let segment = |s| if is_one_of(s, keywords) { format!("{s}_") } else { s.to_owned() };
    package.split('.').map(segment).collect::<Vec<_>>().join(".")
}

fn apply(filter: &str, value: &str) -> String {
    match filter {
        // `com.example.app` → `com/example/app`
        "path" => value.replace('.', "/"),
        // A Java package segment: `My-App` → `myapp`, `1app` → `_1app`.
        "ident" => {
            let s: String = value.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
            if s.starts_with(|c: char| c.is_ascii_digit()) { format!("_{s}") } else { s }
        }
        // `com.new.app` → `com.new_.app`
        "java-package" => package_name(value, JAVA_KEYWORDS),
        "kotlin-package" => package_name(value, KOTLIN_KEYWORDS),
        "kebab" => words(value).iter().map(|w| w.to_lowercase()).collect::<Vec<_>>().join("-"),
        "snake" => words(value).iter().map(|w| w.to_lowercase()).collect::<Vec<_>>().join("_"),
        "pascal" => words(value)
            .iter()
            .map(|w| {
                let mut c = w.chars();
                match c.next() {
                    Some(first) => first.to_uppercase().chain(c.flat_map(char::to_lowercase)).collect(),
                    None => String::new(),
                }
            })
            .collect(),
        "lower" => value.to_lowercase(),
        // Xcode's `c99extidentifier`, a Swift module or type name: `My App` → `My_App`.
        "c99" => {
            let s: String = value.chars().map(|c| if c.is_alphanumeric() || c == '_' { c } else { '_' }).collect();
            if s.starts_with(|c: char| c.is_ascii_digit()) { format!("_{s}") } else { s }
        }
        // A C or C++ name out of `snake`: `3d_engine` → `lib3d_engine`, `new` → `libnew`. No leading
        // underscore: C and C++ reserve those at file scope.
        "cname" => {
            if value.starts_with(|c: char| c.is_numeric()) || is_one_of(value, CPP_KEYWORDS) {
                format!("lib{value}")
            } else {
                value.to_owned()
            }
        }
        // Xcode's `rfc1034identifier`, a bundle identifier part: `My App` → `My-App`.
        "bundle" => {
            value.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '.' { c } else { '-' }).collect()
        }
        // The inside of a JSON string.
        "json" => {
            let quoted = serde_json::to_string(value).unwrap_or_default();
            quoted[1..quoted.len() - 1].to_owned()
        }
        // The Nth `:`-separated segment, 0-based: `g:a:v` with `part:1` → `a`. Empty past the end.
        _ => match filter.strip_prefix("part:").map(|n| n.parse::<usize>()) {
            Some(Ok(i)) => value.split(':').nth(i).unwrap_or_default().to_owned(),
            _ => value.to_owned(),
        },
    }
}

/// Whether every field `when` lists has one of its values.
pub fn matches(when: &When, values: &Values) -> bool {
    when.iter().all(|(field, allowed)| {
        let value = values.get(field).map(String::as_str).unwrap_or_default();
        allowed.values().iter().any(|v| v == value)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::OneOrMany;

    fn values(pairs: &[(&str, &str)]) -> Values {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn renders_fields_and_filters() {
        let v = values(&[("group", "com.example"), ("name", "My Cool-App")]);
        assert_eq!(render("{{group}}.{{name|ident}}", &v), "com.example.mycoolapp");
        assert_eq!(render("src/{{group|path}}/{{ name | pascal }}.java", &v), "src/com/example/MyCoolApp.java");
        assert_eq!(render("{{name|kebab}} {{name|snake}}", &v), "my-cool-app my_cool_app");
        assert_eq!(render("{{missing}}x", &v), "x");
        assert_eq!(render("a {{ unclosed", &v), "a {{ unclosed");
        assert_eq!(render("{{name|ident}}", &values(&[("name", "1app")])), "_1app");
        assert_eq!(render("{{name|kebab}}", &values(&[("name", "myApp2")])), "my-app2");
    }

    #[test]
    fn keywords_and_leading_digits_become_identifiers() {
        let v = values(&[("java", "com.new.in._"), ("kotlin", "in.co.switch.object"), ("fine", "com.news.record")]);
        assert_eq!(render("{{java|java-package}}", &v), "com.new_.in.__");
        assert_eq!(render("{{kotlin|kotlin-package}}", &v), "in_.co.switch.object_");
        assert_eq!(render("{{fine|java-package|kotlin-package}}", &v), "com.news.record");
        let cname = |name: &str| render("{{name|snake|cname}}", &values(&[("name", name)]));
        assert_eq!(
            ["3d-engine", "new", "Co Await", "linux"].map(cname),
            ["lib3d_engine", "libnew", "libco_await", "liblinux"]
        );
        assert_eq!(["engine-3d", "news", "New App"].map(cname), ["engine_3d", "news", "new_app"]);
    }

    #[test]
    fn part_filter_splits_colon_segments() {
        let v = values(&[("gav", "org.apache:maven-archetype-quickstart:1.5")]);
        assert_eq!(render("{{gav|part:0}}", &v), "org.apache");
        assert_eq!(render("{{gav|part:1}}", &v), "maven-archetype-quickstart");
        assert_eq!(render("{{gav|part:2}}", &v), "1.5");
        assert_eq!(render("{{gav|part:3}}", &v), "");
        // Not a segment index: an unknown filter leaves the value as it is.
        assert_eq!(render("{{gav|part:x}}", &v), "org.apache:maven-archetype-quickstart:1.5");
        assert_eq!(render("{{missing|part:0}}", &v), "");
        assert!(known_filter("part:0") && !known_filter("part:") && !known_filter("part:x"));
    }

    #[test]
    fn renders_conditional_blocks() {
        let v = values(&[("platform", "ios"), ("testing", "none"), ("on", "true"), ("off", "false")]);
        assert_eq!(render("a{{#if platform=ios}}b{{/if}}c", &v), "abc");
        assert_eq!(render("a{{#if platform!=ios}}b{{/if}}c", &v), "ac");
        assert_eq!(render("{{#if on}}1{{/if}}{{#if off}}2{{/if}}{{#if missing}}3{{/if}}", &v), "1");
        // Nested, and tags on lines of their own leave no blank lines.
        let t = "x\n{{#if testing!=none}}\nT\n{{#if platform=ios}}\nI\n{{/if}}\n{{/if}}\ny\n";
        assert_eq!(render(t, &v), "x\ny\n");
        let v = values(&[("platform", "ios"), ("testing", "xctest")]);
        assert_eq!(render(t, &v), "x\nT\nI\ny\n");
        assert_eq!(render("{{#if platform=ios}}{{platform}}", &v), "ios");
        // The same with CRLF line endings.
        let crlf = t.replace('\n', "\r\n");
        assert_eq!(render(&crlf, &v), "x\r\nT\r\nI\r\ny\r\n");
        assert_eq!(references("{{#if testing!=none}}{{name}}{{/if}}"), ["testing", "name"]);
    }

    #[test]
    fn xcode_identifier_filters() {
        let v = values(&[("name", "My App+2")]);
        assert_eq!(render("{{name|c99}} {{name|bundle}}", &v), "My_App_2 My-App-2");
        assert_eq!(render("{{name|c99}}", &values(&[("name", "1st")])), "_1st");
    }

    #[test]
    fn lists_references_and_filters() {
        assert_eq!(references("{{a}}-{{ b | path }}"), ["a", "b"]);
        assert_eq!(filters("{{a}}-{{ b | path | lower }}"), ["path", "lower"]);
    }

    #[test]
    fn when_needs_every_field_to_match() {
        let v = values(&[("build", "gradle"), ("lang", "kotlin")]);
        let mut when = When::new();
        assert!(matches(&when, &v));
        when.insert("build".into(), OneOrMany::Many(vec!["maven".into(), "gradle".into()]));
        assert!(matches(&when, &v));
        when.insert("lang".into(), OneOrMany::One("java".into()));
        assert!(!matches(&when, &v));
    }
}
