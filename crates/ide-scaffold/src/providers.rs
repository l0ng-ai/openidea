//! Project generation services: their metadata becomes form fields, and the
//! project is the zip they build from the field values.

use crate::model::{
    ChoiceOption, Dependency, DependencyGroup, Field, FieldKind, OptionDef, Provider, RemoteFieldDef, Values,
};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_tools::Http;
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) const SPRING_DEFAULT: &str = "https://start.spring.io";
const QUARKUS: &str = "https://code.quarkus.io";
const MICRONAUT: &str = "https://launch.micronaut.io";

fn http() -> IdeResult<Http> {
    Http::new(&ide_core::process::host_var_os("PATH").unwrap_or_default())
}

/// `http` for a generator server the user entered: plain HTTP only when they named an
/// `http://` one (an Initializr on the intranet); otherwise HTTPS, redirects included.
pub(crate) fn for_server(http: Http, url: &str) -> Http {
    if url.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) { http.allow_insecure() } else { http }
}

fn get_json(url: &str, accept: &'static str, cancel: &CancellationToken) -> IdeResult<Value> {
    let text = for_server(http()?, url).accept(accept).get_text(url, cancel)?;
    serde_json::from_str(&text).map_err(|e| IdeError::new(ide_core::error::ErrorKind::Protocol, format!("{url}: {e}")))
}

/// The Spring Initializr server: the `server` field, `https://` added when it has no scheme.
pub(crate) fn spring_server(values: &Values) -> String {
    let server = values.get("server").map(|s| s.trim().trim_end_matches('/')).unwrap_or_default();
    if server.is_empty() {
        SPRING_DEFAULT.to_owned()
    } else if server.contains("://") {
        server.to_owned()
    } else {
        format!("https://{server}")
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn choice(id: &str, label: &str, options: Vec<ChoiceOption>, default: String, segmented: bool) -> Field {
    Field {
        id: id.into(),
        label: label.into(),
        kind: FieldKind::Choice { options, segmented },
        default,
        visible: BTreeMap::new(),
        hint: String::new(),
        remember: false,
    }
}

fn dependencies(id: &str, label: &str, groups: Vec<DependencyGroup>) -> Field {
    Field {
        id: id.into(),
        label: label.into(),
        kind: FieldKind::Dependencies { groups },
        default: String::new(),
        visible: BTreeMap::new(),
        hint: String::new(),
        remember: false,
    }
}

/// An initializr single-select (`{ default, values: [{ id, name }] }`) as a choice.
fn spring_select(meta: &Value, key: &str, id: &str, label: &str, segmented: bool) -> Option<Field> {
    let select = meta.get(key)?;
    let options: Vec<ChoiceOption> = select
        .get("values")?
        .as_array()?
        .iter()
        .filter(|v| key != "type" || v.pointer("/tags/format").and_then(Value::as_str) == Some("project"))
        .map(|v| ChoiceOption { value: str_of(v, "id").into(), label: str_of(v, "name").into() })
        .collect();
    let default = str_of(select, "default");
    let default = if options.iter().any(|o| o.value == default) {
        default.to_owned()
    } else {
        options.first().map(|o| o.value.clone()).unwrap_or_default()
    };
    Some(choice(id, label, options, default, segmented))
}

// 2.3 adds the configuration format. Older Initializr servers can still serve 2.2.
const SPRING_ACCEPT: &str = "application/vnd.initializr.v2.3+json, application/vnd.initializr.v2.2+json;q=0.9";

fn spring_fields(meta: &Value) -> Vec<Field> {
    let mut out: Vec<Field> = [
        ("language", "language", "Language:", true),
        ("type", "type", "Type:", true),
        ("bootVersion", "bootVersion", "Spring Boot:", false),
        ("javaVersion", "javaVersion", "Java:", false),
        ("packaging", "packaging", "Packaging:", true),
        ("configurationFileFormat", "configurationFileFormat", "Configuration:", true),
    ]
    .into_iter()
    .filter_map(|(key, id, label, segmented)| spring_select(meta, key, id, label, segmented))
    .collect();
    out.push(dependencies("dependencies", "Dependencies:", spring_groups(meta)));
    out
}

fn spring_groups(meta: &Value) -> Vec<DependencyGroup> {
    meta.pointer("/dependencies/values")
        .and_then(Value::as_array)
        .map(|groups| {
            groups
                .iter()
                .map(|g| DependencyGroup {
                    name: str_of(g, "name").into(),
                    items: g
                        .get("values")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .map(|d| Dependency {
                            id: str_of(d, "id").into(),
                            name: str_of(d, "name").into(),
                            description: str_of(d, "description").into(),
                        })
                        .collect(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn quarkus_fields(streams: &Value, extensions: &Value) -> Vec<Field> {
    let streams = streams.as_array().cloned().unwrap_or_default();
    let recommended = streams.iter().find(|s| s.get("recommended") == Some(&Value::Bool(true))).or(streams.first());
    let options = streams
        .iter()
        .map(|s| {
            let key = str_of(s, "key");
            let version = key.rsplit(':').next().unwrap_or(key);
            let label = if s.get("recommended") == Some(&Value::Bool(true)) {
                format!("{version} (recommended)")
            } else {
                version.to_owned()
            };
            ChoiceOption { value: key.into(), label }
        })
        .collect();
    let mut out = vec![choice(
        "stream",
        "Quarkus:",
        options,
        recommended.map(|s| str_of(s, "key").to_owned()).unwrap_or_default(),
        false,
    )];
    if let Some(java) = recommended.and_then(|s| s.get("javaCompatibility")) {
        let versions = java.get("versions").and_then(Value::as_array).cloned().unwrap_or_default();
        let options: Vec<ChoiceOption> =
            versions.iter().rev().map(|v| ChoiceOption { value: v.to_string(), label: v.to_string() }).collect();
        let default = java.get("recommended").map(Value::to_string).unwrap_or_default();
        out.push(choice("javaVersion", "Java:", options, default, false));
    }
    let mut groups: Vec<DependencyGroup> = Vec::new();
    let mut items: Vec<&Value> = extensions.as_array().map(|a| a.iter().collect()).unwrap_or_default();
    items.sort_by_key(|e| e.get("order").and_then(Value::as_i64).unwrap_or(i64::MAX));
    for e in items {
        let category = match e.get("category") {
            Some(Value::Object(c)) => c.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
            Some(Value::String(c)) => c.clone(),
            _ => String::new(),
        };
        let dep = Dependency {
            id: str_of(e, "id").into(),
            name: str_of(e, "name").into(),
            description: str_of(e, "description").into(),
        };
        match groups.iter_mut().find(|g| g.name == category) {
            Some(g) => g.items.push(dep),
            None => groups.push(DependencyGroup { name: category, items: vec![dep] }),
        }
    }
    out.push(dependencies("dependencies", "Extensions:", groups));
    out
}

fn micronaut_select(
    options: &Value,
    key: &str,
    id: &str,
    label: &str,
    skip: &[&str],
    segmented: bool,
) -> Option<Field> {
    let select = options.get(key)?;
    let opts: Vec<ChoiceOption> = select
        .get("options")?
        .as_array()?
        .iter()
        .filter(|o| !skip.contains(&str_of(o, "value")))
        .map(|o| ChoiceOption { value: str_of(o, "value").into(), label: str_of(o, "label").into() })
        .collect();
    let default = select.pointer("/defaultOption/value").and_then(Value::as_str).unwrap_or_default();
    let default = if opts.iter().any(|o| o.value == default) {
        default.to_owned()
    } else {
        opts.first().map(|o| o.value.clone()).unwrap_or_default()
    };
    Some(choice(id, label, opts, default, segmented))
}

fn micronaut_fields(options: &Value, features: &Value) -> Vec<Field> {
    let mut out: Vec<Field> = [
        ("type", "type", "Application type:", &[][..], false),
        ("lang", "lang", "Language:", &["PYTHON"][..], true),
        ("build", "build", "Build system:", &["PYRONAUT"][..], true),
        ("test", "test", "Test framework:", &["PYTEST"][..], true),
        ("jdkVersion", "javaVersion", "Java:", &[][..], false),
    ]
    .into_iter()
    .filter_map(|(key, id, label, skip, segmented)| micronaut_select(options, key, id, label, skip, segmented))
    .collect();
    let mut groups: Vec<DependencyGroup> = Vec::new();
    for f in features.get("features").and_then(Value::as_array).into_iter().flatten() {
        if f.get("preview") == Some(&Value::Bool(true)) {
            continue;
        }
        let category = str_of(f, "category").to_owned();
        let dep = Dependency {
            id: str_of(f, "name").into(),
            name: str_of(f, "title").into(),
            description: str_of(f, "description").into(),
        };
        match groups.iter_mut().find(|g| g.name == category) {
            Some(g) => g.items.push(dep),
            None => groups.push(DependencyGroup { name: category, items: vec![dep] }),
        }
    }
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    out.push(dependencies("dependencies", "Features:", groups));
    out
}

/// The fields `provider`'s metadata adds to the form.
pub(crate) fn fields(provider: Provider, values: &Values, cancel: &CancellationToken) -> IdeResult<Vec<Field>> {
    match provider {
        Provider::SpringInitializr => {
            let meta = get_json(&spring_server(values), SPRING_ACCEPT, cancel)?;
            Ok(spring_fields(&meta))
        }
        Provider::Quarkus => {
            let streams = get_json(&format!("{QUARKUS}/api/streams"), "application/json", cancel)?;
            let extensions =
                get_json(&format!("{QUARKUS}/api/extensions?platformOnly=true"), "application/json", cancel)?;
            Ok(quarkus_fields(&streams, &extensions))
        }
        Provider::DotnetNew => crate::dotnet_new::fields(values, cancel),
        Provider::MavenArchetype => crate::maven_archetype::fields(values, cancel),
        Provider::Micronaut => {
            let options = get_json(&format!("{MICRONAUT}/select-options"), "application/json", cancel)?;
            let features =
                get_json(&format!("{MICRONAUT}/application-types/default/features"), "application/json", cancel)?;
            Ok(micronaut_fields(&options, &features))
        }
    }
}

pub(crate) use crate::dotnet_new::{merge_args, template_args, without_defaults as without_default_options};

/// `s` percent-encoded for a URL query or path segment.
pub(crate) fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn query(pairs: &[(&str, &str)]) -> String {
    pairs.iter().filter(|(_, v)| !v.is_empty()).map(|(k, v)| format!("{k}={}", encode(v))).collect::<Vec<_>>().join("&")
}

fn selected(values: &Values) -> Vec<&str> {
    values
        .get("dependencies")
        .map(|d| d.split(',').map(str::trim).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

/// Where `provider` builds the project zip for `values`.
pub(crate) fn download_url(provider: Provider, values: &Values) -> String {
    let v = |k: &str| values.get(k).map(String::as_str).unwrap_or_default();
    match provider {
        // Created by the generator's `dotnet new` step; nothing to download.
        Provider::DotnetNew => String::new(),
        // Created by the generator's `mvn archetype:generate` step; nothing to download.
        Provider::MavenArchetype => String::new(),
        Provider::SpringInitializr => {
            let deps = selected(values).join(",");
            format!(
                "{}/starter.zip?{}",
                spring_server(values),
                query(&[
                    ("type", v("type")),
                    ("language", v("language")),
                    ("bootVersion", v("bootVersion")),
                    ("groupId", v("group")),
                    ("artifactId", v("artifact")),
                    ("name", v("name")),
                    ("packageName", v("package")),
                    ("packaging", v("packaging")),
                    ("javaVersion", v("javaVersion")),
                    ("configurationFileFormat", v("configurationFileFormat")),
                    ("dependencies", &deps),
                ])
            )
        }
        Provider::Quarkus => {
            let mut q = query(&[
                ("g", v("group")),
                ("a", v("artifact")),
                ("v", v("version")),
                ("b", v("build")),
                ("j", v("javaVersion")),
                ("S", v("stream")),
                ("cn", "openidea"),
            ]);
            for e in selected(values) {
                q.push_str(&format!("&e={}", encode(e)));
            }
            format!("{QUARKUS}/api/download?{q}")
        }
        Provider::Micronaut => {
            let app_type = v("type").to_lowercase();
            let mut q = query(&[
                ("lang", v("lang")),
                ("build", v("build")),
                ("test", v("test")),
                ("javaVersion", v("javaVersion")),
            ]);
            for f in selected(values) {
                q.push_str(&format!("&features={}", encode(f)));
            }
            let app = format!("{}.{}", v("group"), v("artifact"));
            format!(
                "{MICRONAUT}/create/{}/{}?{q}",
                encode(if app_type.is_empty() { "default" } else { &app_type }),
                encode(&app)
            )
        }
    }
}

/// Resolve the wizard's dependency ids to the artifacts managed by this exact Boot version.
/// No project-supplied server URL or build file contents go to Initializr.
pub fn spring_starters(version: &str, cancel: &CancellationToken) -> IdeResult<Vec<DependencyGroup>> {
    if version.is_empty()
        || version.len() > 64
        || !version.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
    {
        return Err(IdeError::invalid("Invalid Spring Boot version"));
    }
    let url = format!("{SPRING_DEFAULT}/dependencies?bootVersion={version}");
    let resolved = get_json(&url, SPRING_ACCEPT, cancel)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let meta = get_json(SPRING_DEFAULT, SPRING_ACCEPT, cancel)?;
    starter_groups(&meta, &resolved, version)
}

fn starter_groups(meta: &Value, resolved: &Value, version: &str) -> IdeResult<Vec<DependencyGroup>> {
    if resolved["bootVersion"].as_str() != Some(version) {
        return Err(IdeError::invalid("Initializr returned a different Spring Boot version"));
    }
    let mut groups = spring_groups(meta);
    let mut seen = std::collections::HashSet::new();
    for group in &mut groups {
        group.items.retain_mut(|item| {
            let dep = &resolved["dependencies"][&item.id];
            let artifact = str_of(dep, "artifactId");
            // A direct, managed starter needs no additional BOM, repository or build plugin.
            if item.name.is_empty()
                || dep["groupId"] != "org.springframework.boot"
                || dep["scope"] != "compile"
                || !dep["bom"].is_null()
                || !dep["version"].is_null()
                || !dep["repository"].is_null()
                || !artifact
                    .strip_prefix("spring-boot-starter-")
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
                || !seen.insert(artifact)
            {
                return false;
            }
            item.id = artifact.to_owned();
            true
        });
    }
    groups.retain(|g| !g.items.is_empty());
    if groups.is_empty() {
        return Err(IdeError::invalid("No compatible Spring Boot starters were returned"));
    }
    Ok(groups)
}

const MAX_REMOTE_FIELD_BYTES: u64 = 4 << 20;

fn is_truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

/// Parses a JSON array into `ChoiceOption`s for a `[[remote-fields]]` declaration,
/// placing promoted items first when `promoted_key` is set.
pub(crate) fn parse_remote_choices(meta: &Value, def: &RemoteFieldDef) -> Vec<ChoiceOption> {
    let Some(arr) = meta.as_array() else {
        return Vec::new();
    };
    let mut promoted = Vec::new();
    let mut others = Vec::new();
    let mut seen = std::collections::BTreeSet::new();

    for item in arr {
        let value = str_of(item, &def.value_key).trim();
        if value.is_empty() || !seen.insert(value.to_owned()) {
            continue;
        }
        let raw_label =
            def.label_key.as_deref().map(|k| str_of(item, k).trim()).filter(|s| !s.is_empty()).unwrap_or(value);
        let is_promoted = def.promoted_key.as_deref().is_some_and(|k| is_truthy(item.get(k)));
        let label = if raw_label == value { value.to_owned() } else { format!("{raw_label} ({value})") };
        let opt = ChoiceOption { value: value.to_owned(), label };
        if is_promoted {
            promoted.push(opt);
        } else {
            others.push(opt);
        }
    }

    promoted.extend(others);
    promoted
}

fn fallback_choices(defs: &[OptionDef]) -> Vec<ChoiceOption> {
    defs.iter()
        .map(|o| match o {
            OptionDef::Value(v) => ChoiceOption { value: v.clone(), label: v.clone() },
            OptionDef::Labeled { value, label } => ChoiceOption { value: value.clone(), label: label.clone() },
        })
        .collect()
}

fn net_allowed(owner: Option<&str>, url: &str) -> bool {
    let Some(plugin_id) = owner else {
        return true;
    };
    let Some(policy) = crate::catalog::plugin_policy() else {
        return false;
    };
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    parsed.host_str().is_some_and(|host| policy.allow_net(plugin_id, host))
}

/// Fetches dynamic choice fields declared via `[[remote-fields]]`, enforcing `net:<host>`
/// grants for plugin generators, capping response size, propagating cancellation, and
/// falling back to static `fallback` options when denied or offline.
pub(crate) fn remote_fields(
    defs: &[RemoteFieldDef],
    owner: Option<&str>,
    cancel: &CancellationToken,
) -> IdeResult<Vec<Field>> {
    let mut out = Vec::with_capacity(defs.len());
    for def in defs {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let options = if !net_allowed(owner, &def.url) {
            fallback_choices(&def.fallback)
        } else {
            let fetched = http()
                .and_then(|h| {
                    h.https_only().no_redirects().accept("application/json").get_text_limited(
                        &def.url,
                        Some(MAX_REMOTE_FIELD_BYTES),
                        cancel,
                    )
                })
                .and_then(|text| {
                    serde_json::from_str::<Value>(&text)
                        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::Protocol, format!("{}: {e}", def.url)))
                });
            match fetched {
                Ok(meta) => {
                    let parsed = parse_remote_choices(&meta, def);
                    if parsed.is_empty() { fallback_choices(&def.fallback) } else { parsed }
                }
                Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || cancel.is_cancelled() => {
                    return Err(IdeError::cancelled());
                }
                Err(_) => fallback_choices(&def.fallback),
            }
        };
        let default = options.first().map(|o| o.value.clone()).unwrap_or_default();
        out.push(Field {
            id: def.id.clone(),
            label: def.label.clone(),
            kind: FieldKind::Choice { options, segmented: false },
            default,
            visible: BTreeMap::new(),
            hint: def.hint.clone(),
            remember: def.remember,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn values(pairs: &[(&str, &str)]) -> Values {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn spring_server_defaults_and_adds_a_scheme() {
        assert_eq!(spring_server(&values(&[])), SPRING_DEFAULT);
        assert_eq!(spring_server(&values(&[("server", "start.aliyun.com/")])), "https://start.aliyun.com");
        assert_eq!(spring_server(&values(&[("server", "http://intranet:8080")])), "http://intranet:8080");
    }

    #[test]
    fn spring_metadata_becomes_fields() {
        let meta = json!({
            "type": { "default": "gradle-project", "values": [
                { "id": "gradle-project", "name": "Gradle - Groovy", "tags": { "format": "project" } },
                { "id": "gradle-build", "name": "Gradle Config", "tags": { "format": "build" } },
                { "id": "maven-project", "name": "Maven", "tags": { "format": "project" } }
            ]},
            "language": { "default": "java", "values": [{ "id": "java", "name": "Java" }, { "id": "kotlin", "name": "Kotlin" }] },
            "bootVersion": { "default": "9.9.9", "values": [{ "id": "4.1.2", "name": "4.1.2" }] },
            "dependencies": { "values": [{ "name": "Web", "values": [{ "id": "web", "name": "Spring Web", "description": "Build web apps" }] }] }
        });
        let fields = spring_fields(&meta);
        let ids: Vec<&str> = fields.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(ids, ["language", "type", "bootVersion", "dependencies"]);
        let FieldKind::Choice { options, .. } = &fields[1].kind else { panic!() };
        assert_eq!(options.iter().map(|o| o.value.as_str()).collect::<Vec<_>>(), ["gradle-project", "maven-project"]);
        // A default the values don't list falls back to the first value.
        assert_eq!(fields[2].default, "4.1.2");
        let FieldKind::Dependencies { groups } = &fields[3].kind else { panic!() };
        assert_eq!(groups[0].items[0].id, "web");
    }

    #[test]
    fn download_urls_encode_the_values() {
        let v = values(&[
            ("type", "maven-project"),
            ("language", "java"),
            ("group", "com.example"),
            ("artifact", "demo"),
            ("name", "My Demo"),
            ("package", "com.example.demo"),
            ("dependencies", "web, data-jpa"),
        ]);
        assert_eq!(
            download_url(Provider::SpringInitializr, &v),
            "https://start.spring.io/starter.zip?type=maven-project&language=java&groupId=com.example&artifactId=demo&name=My%20Demo&packageName=com.example.demo&dependencies=web%2Cdata-jpa"
        );
        let v = values(&[
            ("group", "org.acme"),
            ("artifact", "app"),
            ("build", "MAVEN"),
            ("dependencies", "io.quarkus:quarkus-rest"),
        ]);
        assert_eq!(
            download_url(Provider::Quarkus, &v),
            "https://code.quarkus.io/api/download?g=org.acme&a=app&b=MAVEN&cn=openidea&e=io.quarkus%3Aquarkus-rest"
        );
        let v = values(&[
            ("type", "DEFAULT"),
            ("group", "com.example"),
            ("artifact", "demo"),
            ("lang", "JAVA"),
            ("dependencies", "data-jdbc"),
        ]);
        assert_eq!(
            download_url(Provider::Micronaut, &v),
            "https://launch.micronaut.io/create/default/com.example.demo?lang=JAVA&features=data-jdbc"
        );
    }

    #[test]
    fn quarkus_and_micronaut_metadata_become_fields() {
        let streams = json!([
            { "key": "io.quarkus.platform:3.40", "recommended": true, "javaCompatibility": { "versions": [17, 21, 25], "recommended": 25 } },
            { "key": "io.quarkus.platform:3.33", "recommended": false }
        ]);
        let extensions = json!([
            { "id": "io.quarkus:quarkus-rest", "name": "REST", "description": "d", "category": { "name": "Web" }, "order": 0 }
        ]);
        let fields = quarkus_fields(&streams, &extensions);
        assert_eq!(fields[0].default, "io.quarkus.platform:3.40");
        assert_eq!(fields[1].default, "25");
        let FieldKind::Dependencies { groups } = &fields[2].kind else { panic!() };
        assert_eq!(groups[0].name, "Web");

        let options = json!({
            "lang": { "options": [{ "value": "JAVA", "label": "Java" }, { "value": "PYTHON", "label": "Python" }], "defaultOption": { "value": "JAVA" } }
        });
        let features = json!({ "features": [
            { "name": "data-jdbc", "title": "Micronaut Data JDBC", "description": "d", "category": "Database" },
            { "name": "x", "title": "X", "category": "Database", "preview": true }
        ]});
        let fields = micronaut_fields(&options, &features);
        let FieldKind::Choice { options, .. } = &fields[0].kind else { panic!() };
        assert_eq!(options.len(), 1);
        let FieldKind::Dependencies { groups } = &fields[1].kind else { panic!() };
        assert_eq!(groups[0].items.len(), 1);
    }

    #[test]
    fn starters_use_version_specific_managed_coordinates_only() {
        let meta = serde_json::json!({"dependencies":{"values":[{"name":"Web","values":[
            {"id":"web","name":"Spring Web"},{"id":"alias","name":"Alias"},
            {"id":"bad","name":"Malformed"},{"id":"extra","name":"Extra"},{"id":"removed","name":"Removed"}
        ]}]}});
        let web = serde_json::json!({"groupId":"org.springframework.boot","artifactId":"spring-boot-starter-webmvc","scope":"compile"});
        let deps = serde_json::json!({"bootVersion":"4.0.0","dependencies":{
            "web":web,"alias":web,
            "bad":{"groupId":"org.springframework.boot","artifactId":"spring-boot-starter-x</artifactId>","scope":"compile"},
            "extra":{"groupId":"org.springframework.boot","artifactId":"spring-boot-starter-extra","scope":"compile","bom":"extra"}
        }});
        let groups = starter_groups(&meta, &deps, "4.0.0").unwrap();
        assert_eq!(groups[0].items.len(), 1);
        assert_eq!(groups[0].items[0].id, "spring-boot-starter-webmvc");
        assert_eq!(groups[0].items[0].name, "Spring Web");
        assert!(starter_groups(&meta, &deps, "3.5.0").is_err());
        assert!(starter_groups(&meta, &serde_json::json!({"bootVersion":"4.0.0"}), "4.0.0").is_err());
    }

    #[test]
    fn remote_choices_sort_promoted_first_and_deduplicate() {
        let def = RemoteFieldDef {
            id: "product".into(),
            label: "Product:".into(),
            url: "https://example.com/releases.json".into(),
            value_key: "releaseKey".into(),
            label_key: Some("productVersion".into()),
            promoted_key: Some("promoted".into()),
            hint: String::new(),
            remember: false,
            fallback: Vec::new(),
        };
        let payload = json!([
            { "releaseKey": "v1", "productVersion": "Version 1", "promoted": "false" },
            { "releaseKey": "v2", "productVersion": "Version 2", "promoted": "true" },
            { "releaseKey": "v2", "productVersion": "Version 2 dup", "promoted": true },
            { "releaseKey": "v3", "productVersion": "Version 3", "promoted": true }
        ]);
        let choices = parse_remote_choices(&payload, &def);
        let values: Vec<&str> = choices.iter().map(|c| c.value.as_str()).collect();
        assert_eq!(values, ["v2", "v3", "v1"]);

        // Cancelled token propagates cancellation instead of returning fallback success.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let err = remote_fields(&[def], None, &cancel).unwrap_err();
        assert_eq!(err.kind, ide_core::error::ErrorKind::Cancelled);
    }
}
