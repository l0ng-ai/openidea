//! Unused declared dependencies in a Maven POM.
//!
//! Compares the package names of the jars in the local repository against the imports and
//! fully qualified names in the module's sources and resources. Anything that cannot be
//! attributed confidently (unresolved jar, empty jar, runtime/optional/system dependency,
//! reactor module, POM with no sources) is skipped rather than reported.

use super::*;
use std::time::SystemTime;

const MAX_FILES: usize = 1500;
const MAX_BYTES: usize = 24 * 1024 * 1024;
const MAX_REFS: usize = 60_000;
const MAX_JARS: usize = 80;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PomUnusedDependency {
    /// Opening `<dependency>` tag range, underlined by the diagnostic.
    pub open_tag: Range,
    /// Full `<dependency>...</dependency>` element range, deleted by the quick fix.
    pub element: Range,
    pub group_id: String,
    pub artifact_id: String,
}

#[derive(Clone, Debug)]
struct Declared {
    open_tag: Range,
    element: Range,
    group_id: String,
    artifact_id: String,
    version: String,
    classifier: Option<String>,
    kind: String,
}

/// Reports `<dependency>` declarations under `<project>/<dependencies>` that no source or
/// resource in `module_dir` references. `resolved` supplies versions Maven inferred from
/// properties or `<dependencyManagement>`; `reactor_keys` are `groupId:artifactId` of modules
/// in the same build.
pub fn unused_dependencies(
    text: &str,
    module_dir: &Path,
    local_repo: Option<&Path>,
    reactor_keys: &[String],
    resolved: &[MavenDependency],
) -> Vec<PomUnusedDependency> {
    let Ok(doc) = roxmltree::Document::parse(text) else { return Vec::new() };
    let root = doc.root_element();
    if root.tag_name().name() != "project" {
        return Vec::new();
    }
    let ns = root.tag_name().namespace();
    let Some(repo) = local_repo else { return Vec::new() };
    let properties = pom_properties(root, ns);
    let lines = LineIndex::new(text);
    let mut declared = Vec::new();
    for container in direct_child_elements(root, "dependencies", ns) {
        if container.tag_name().namespace() != ns {
            continue;
        }
        for dep in child_elements(container, "dependency", ns) {
            let Some(group_id) = child_value(dep, "groupId", ns) else { continue };
            let Some(artifact_id) = child_value(dep, "artifactId", ns) else { continue };
            let version = child_value(dep, "version", ns)
                .map(|v| interpolate_property(&v, &properties))
                .or_else(|| {
                    resolved
                        .iter()
                        .find(|d| d.group_id == group_id && d.artifact_id == artifact_id)
                        .and_then(|d| d.version.clone())
                })
                .unwrap_or_default();
            if version.is_empty() || version.contains("${") {
                continue;
            }
            let scope = child_value(dep, "scope", ns).unwrap_or_else(|| "compile".to_owned());
            let kind = child_value(dep, "type", ns).unwrap_or_else(|| "jar".to_owned());
            if matches!(scope.as_str(), "runtime" | "import" | "system")
                || kind != "jar" && kind != "test-jar"
                || child_value(dep, "optional", ns).is_some_and(|v| v == "true")
                || reactor_keys.iter().any(|k| k == &format!("{group_id}:{artifact_id}"))
            {
                continue;
            }
            declared.push(Declared {
                open_tag: open_tag_range(dep, text, &lines),
                element: node_range(dep, text, &lines),
                group_id,
                artifact_id,
                version,
                classifier: child_value(dep, "classifier", ns),
                kind,
            });
        }
    }
    if declared.is_empty() || declared.len() > MAX_JARS {
        return Vec::new();
    }

    let mut refs = Vec::new();
    if !collect_references(module_dir, &mut refs) {
        return Vec::new();
    }

    // Indices into `declared` for dependencies whose jar is present and has classes.
    let mut candidates: Vec<(usize, Vec<String>)> = Vec::new();
    for (i, dep) in declared.iter().enumerate() {
        let pkgs = jar_packages(&jar_path(repo, dep));
        if !pkgs.is_empty() {
            candidates.push((i, pkgs));
        }
    }
    if candidates.is_empty() {
        return Vec::new();
    }

    // Map package name -> indices in `candidates`, so a reference can be resolved by walking
    // its dot-separated prefixes. The longest matching package wins (split packages mark all
    // providers at that level as used).
    let mut by_package: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, (_, pkgs)) in candidates.iter().enumerate() {
        for pkg in pkgs {
            by_package.entry(pkg.as_str()).or_default().push(i);
        }
    }
    let mut used = vec![false; candidates.len()];
    for reference in &refs {
        let mut best: Option<(usize, &[usize])> = None;
        let from = 0;
        for (i, b) in reference.bytes().enumerate() {
            if b == b'.' && i > from {
                if let Some(deps) = by_package.get(&reference[from..i]) {
                    if best.is_none_or(|(len, _)| i > len) {
                        best = Some((i, deps));
                    }
                }
            }
        }
        if let Some(deps) = by_package.get(reference.as_str())
            && best.is_none_or(|(len, _)| reference.len() > len)
        {
            best = Some((reference.len(), deps));
        }
        if let Some((_, deps)) = best {
            for &i in deps {
                used[i] = true;
            }
        }
    }

    let mut out = Vec::new();
    for (i, (declared_idx, _)) in candidates.iter().enumerate() {
        if !used[i] {
            let dep = &declared[*declared_idx];
            out.push(PomUnusedDependency {
                open_tag: dep.open_tag,
                element: dep.element,
                group_id: dep.group_id.clone(),
                artifact_id: dep.artifact_id.clone(),
            });
        }
    }
    out
}

fn direct_child_elements<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    name: &'a str,
    ns: Option<&'a str>,
) -> impl Iterator<Item = roxmltree::Node<'a, 'input>> + 'a {
    node.children().filter(move |n| n.is_element() && n.tag_name().name() == name && n.tag_name().namespace() == ns)
}

fn pom_properties(root: roxmltree::Node<'_, '_>, ns: Option<&str>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for props in descendants_named(root, "properties", ns) {
        for child in props.children().filter(|n| n.is_element() && n.tag_name().namespace() == ns) {
            out.insert(child.tag_name().name().to_owned(), node_text_trimmed(child));
        }
    }
    out
}

fn interpolate_property(value: &str, properties: &HashMap<String, String>) -> String {
    let Some(start) = value.find("${") else { return value.to_owned() };
    let Some(relative_end) = value[start + 2..].find('}') else { return value.to_owned() };
    let key = value[start + 2..start + 2 + relative_end].trim();
    let Some(replacement) = properties.get(key).filter(|v| !v.is_empty()) else {
        return value.to_owned();
    };
    format!("{}{}{}", &value[..start], replacement, &value[start + 2 + relative_end + 1..])
}

fn jar_path(repo: &Path, dep: &Declared) -> PathBuf {
    let classifier =
        dep.classifier.as_deref().filter(|c| !c.is_empty()).or_else(|| (dep.kind == "test-jar").then_some("tests"));
    let file = match classifier {
        Some(c) => format!("{}-{}-{c}.jar", dep.artifact_id, dep.version),
        None => format!("{}-{}.jar", dep.artifact_id, dep.version),
    };
    repo.join(dep.group_id.replace('.', "/")).join(&dep.artifact_id).join(&dep.version).join(file)
}

fn jar_packages(jar: &Path) -> Vec<String> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (SystemTime, u64, Vec<String>)>>> = OnceLock::new();
    let Ok(meta) = std::fs::metadata(jar) else { return Vec::new() };
    let Ok(modified) = meta.modified() else { return Vec::new() };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock()
        && let Some((cached_at, cached_len, pkgs)) = guard.get(jar)
        && *cached_at == modified
        && *cached_len == meta.len()
    {
        return pkgs.clone();
    }
    let pkgs = read_jar_packages(jar);
    if let Ok(mut guard) = cache.lock() {
        guard.insert(jar.to_path_buf(), (modified, meta.len(), pkgs.clone()));
    }
    pkgs
}

fn read_jar_packages(jar: &Path) -> Vec<String> {
    let Ok(file) = std::fs::File::open(jar) else { return Vec::new() };
    let Ok(archive) = zip::ZipArchive::new(file) else { return Vec::new() };
    let mut pkgs = HashSet::new();
    for name in archive.file_names().flatten() {
        if !name.ends_with(".class") || name.starts_with("META-INF/") {
            continue;
        }
        let Some((pkg, _)) = name.strip_suffix(".class").unwrap().rsplit_once('/') else { continue };
        if pkg.is_empty() {
            continue;
        }
        pkgs.insert(pkg.replace('/', "."));
    }
    let mut out: Vec<String> = pkgs.into_iter().collect();
    out.sort();
    out
}

fn collect_references(root: &Path, out: &mut Vec<String>) -> bool {
    let src = root.join("src");
    let Ok(entries) = std::fs::read_dir(&src) else { return false };
    let mut stack: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
    let mut files = 0;
    let mut bytes = 0;
    while let Some(path) = stack.pop() {
        if files >= MAX_FILES || bytes >= MAX_BYTES || out.len() >= MAX_REFS {
            break;
        }
        let Ok(meta) = std::fs::metadata(&path) else { continue };
        if meta.is_dir() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name == "target" || name == "build" || name == ".git" {
                continue;
            }
            if let Ok(children) = std::fs::read_dir(&path) {
                stack.extend(children.filter_map(Result::ok).map(|e| e.path()));
            }
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else { continue };
        if !matches!(ext, "java" | "kt" | "scala" | "groovy" | "xml" | "properties" | "yml" | "yaml" | "json" | "fxml")
        {
            continue;
        }
        if meta.len() as usize > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        files += 1;
        bytes += text.len();
        scan_text(&text, out);
    }
    files > 0
}

fn scan_text(text: &str, out: &mut Vec<String>) {
    for line in text.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("import ") {
            let mut name = rest.trim().strip_prefix("static ").unwrap_or(rest.trim()).trim();
            name = name.split(" as ").next().unwrap_or(name).trim();
            name = name.trim_end_matches(';').trim();
            if let Some(stripped) = name.strip_suffix(".*") {
                name = stripped.trim();
            }
            if !name.is_empty() && name.len() <= 200 && out.len() < MAX_REFS {
                out.push(name.to_owned());
            }
        }
        // Our own package declaration is not a library reference.
        if trimmed.starts_with("package ") || trimmed.starts_with("package\t") {
            continue;
        }
        scan_dotted(line, out);
    }
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn scan_dotted(line: &str, out: &mut Vec<String>) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if is_ident_start(bytes[i]) {
            let start = i;
            let mut dots = 0;
            while i < bytes.len() {
                if bytes[i] == b'.' {
                    if i + 1 < bytes.len() && is_ident_start(bytes[i + 1]) {
                        dots += 1;
                        i += 1;
                    } else {
                        break;
                    }
                } else if is_ident(bytes[i]) {
                    i += 1;
                } else {
                    break;
                }
            }
            if dots >= 2 && i - start <= 200 && out.len() < MAX_REFS {
                out.push(line[start..i].to_owned());
            }
        } else {
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn jar_at(repo: &Path, group: &str, artifact: &str, version: &str, classes: &[&str]) {
        let dir = repo.join(group.replace('.', "/")).join(artifact).join(version);
        std::fs::create_dir_all(&dir).unwrap();
        let file = std::fs::File::create(dir.join(format!("{artifact}-{version}.jar"))).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for class in classes {
            zip.start_file(*class, options).unwrap();
            zip.write_all(b"class").unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn reports_only_dependencies_with_no_references_in_sources_or_resources() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let module = tmp.path().join("app");
        std::fs::create_dir_all(module.join("src/main/java/com/acme")).unwrap();
        std::fs::create_dir_all(module.join("src/main/resources")).unwrap();
        jar_at(&repo, "org.apache.commons", "commons-lang3", "3.14.0", &["org/apache/commons/lang3/StringUtils.class"]);
        jar_at(&repo, "com.google.code.gson", "gson", "2.10", &["com/google/gson/Gson.class"]);
        jar_at(&repo, "org.slf4j", "slf4j-api", "2.0", &["org/slf4j/Logger.class"]);
        std::fs::write(
            module.join("src/main/java/com/acme/App.java"),
            "package com.acme;\nimport org.apache.commons.lang3.StringUtils;\nclass App { org.slf4j.Logger log; }\n",
        )
        .unwrap();
        std::fs::write(module.join("src/main/resources/beans.xml"), "<bean class=\"com.google.gson.Gson\"/>").unwrap();

        let pom = concat!(
            "<project xmlns=\"http://maven.apache.org/POM/4.0.0\">\n<dependencies>\n",
            "<dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>3.14.0</version></dependency>\n",
            "<dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>2.0</version></dependency>\n",
            "<dependency><groupId>com.google.code.gson</groupId><artifactId>gson</artifactId><version>2.10</version></dependency>\n",
            "</dependencies>\n</project>",
        );
        let found = unused_dependencies(pom, &module, Some(&repo), &[], &[]);
        assert!(found.is_empty(), "all three dependencies are referenced: {found:?}");

        std::fs::remove_file(module.join("src/main/resources/beans.xml")).unwrap();
        let found = unused_dependencies(pom, &module, Some(&repo), &[], &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].group_id, "com.google.code.gson");
        assert_eq!(found[0].artifact_id, "gson");
        let start_line = pom.lines().nth(found[0].open_tag.start.line as usize).unwrap();
        assert!(start_line.trim_start().starts_with("<dependency>"));
    }

    #[test]
    fn skips_runtime_optional_pom_reactor_and_unresolved_dependencies() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let module = tmp.path().join("app");
        std::fs::create_dir_all(module.join("src/main/java")).unwrap();
        std::fs::write(module.join("src/main/java/Main.java"), "class Main {}").unwrap();
        jar_at(&repo, "org.a", "used", "1.0", &["org/a/Thing.class"]);
        jar_at(&repo, "org.a", "runtime", "1.0", &["org/a/Runtime.class"]);
        jar_at(&repo, "org.a", "optional", "1.0", &["org/a/Optional.class"]);
        jar_at(&repo, "org.a", "internal", "1.0", &["org/a/Internal.class"]);
        jar_at(&repo, "org.a", "managed", "1.0", &["org/a/Managed.class"]);

        let pom = "<project xmlns=\"http://maven.apache.org/POM/4.0.0\">\
            <properties><lib.version>1.0</lib.version></properties>\
            <dependencies>\
            <dependency><groupId>org.a</groupId><artifactId>used</artifactId><version>${lib.version}</version></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>runtime</artifactId><version>1.0</version><scope>runtime</scope></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>optional</artifactId><version>1.0</version><optional>true</optional></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>internal</artifactId><version>1.0</version></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>bom</artifactId><version>1.0</version><type>pom</type></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>missing</artifactId><version>1.0</version></dependency>\
            <dependency><groupId>org.a</groupId><artifactId>managed</artifactId></dependency>\
            </dependencies></project>";
        let resolved = vec![MavenDependency {
            group_id: "org.a".into(),
            artifact_id: "managed".into(),
            version: Some("1.0".into()),
            ..MavenDependency::default()
        }];
        let found = unused_dependencies(pom, &module, Some(&repo), &["org.a:internal".to_owned()], &resolved);
        let names: Vec<_> = found.iter().map(|d| d.artifact_id.as_str()).collect();
        assert_eq!(names, vec!["used", "managed"]);
    }

    #[test]
    fn longest_package_prefix_wins_and_projects_without_sources_are_skipped() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let module = tmp.path().join("app");
        std::fs::create_dir_all(module.join("src/main/java")).unwrap();
        jar_at(&repo, "org.apache", "broad", "1", &["org/apache/Broad.class"]);
        jar_at(&repo, "org.apache.commons", "narrow", "1", &["org/apache/commons/Narrow.class"]);
        std::fs::write(module.join("src/main/java/Main.java"), "import org.apache.commons.Narrow;").unwrap();
        let pom = "<project xmlns=\"http://maven.apache.org/POM/4.0.0\"><dependencies>\
            <dependency><groupId>org.apache</groupId><artifactId>broad</artifactId><version>1</version></dependency>\
            <dependency><groupId>org.apache.commons</groupId><artifactId>narrow</artifactId><version>1</version></dependency>\
            </dependencies></project>";
        let found = unused_dependencies(pom, &module, Some(&repo), &[], &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].artifact_id, "broad");

        std::fs::remove_file(module.join("src/main/java/Main.java")).unwrap();
        assert!(unused_dependencies(pom, &module, Some(&repo), &[], &[]).is_empty());
    }
}
