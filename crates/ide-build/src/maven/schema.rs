//! Element names the Maven model schema (`maven-4.0.0.xsd` and the Maven 4 additions in
//! `maven-4.1.0.xsd`) allows in each context, for the structural POM inspection. Names are
//! matched without their namespace: contexts that differ between parents (`repository` under
//! `<repositories>` vs `<distributionManagement>`) list the union of both shapes, so the
//! inspection never flags a child the schema has somewhere. Free-form contexts (`properties`,
//! `configuration`) are not listed and never checked.
//!
//! The unit test at the bottom walks the real XSDs and checks that every container's children
//! are present here, so the table cannot silently go stale.

/// The children the model allows inside `element`; empty for text-only and unknown
/// elements, whose subtrees are skipped by the inspection.
pub(crate) fn allowed_children(element: &str) -> &'static [&'static str] {
    match element {
        "project" => &[
            "modelVersion",
            "parent",
            "groupId",
            "artifactId",
            "version",
            "packaging",
            "name",
            "url",
            "description",
            "inceptionYear",
            "organization",
            "licenses",
            "developers",
            "contributors",
            "mailingLists",
            "prerequisites",
            "modules",
            "subprojects",
            "scm",
            "issueManagement",
            "ciManagement",
            "distributionManagement",
            "properties",
            "dependencyManagement",
            "dependencies",
            "repositories",
            "pluginRepositories",
            "build",
            "reporting",
            "reports",
            "profiles",
        ],
        "parent" => &["groupId", "artifactId", "version", "relativePath"],
        "organization" => &["name", "url"],
        "license" => &["name", "url", "distribution", "comments"],
        "licenses" => &["license"],
        "developer" | "contributor" => {
            &["id", "name", "email", "url", "organization", "organizationUrl", "roles", "timezone", "properties"]
        }
        "developers" => &["developer"],
        "contributors" => &["contributor"],
        "roles" => &["role"],
        "mailingList" => &["name", "subscribe", "unsubscribe", "post", "archive", "otherArchives"],
        "mailingLists" => &["mailingList"],
        "otherArchives" => &["otherArchive"],
        "prerequisites" => &["maven"],
        "scm" => &["connection", "developerConnection", "url", "tag"],
        "issueManagement" => &["system", "url"],
        "ciManagement" => &["system", "url", "notifiers"],
        "notifiers" => &["notifier"],
        "notifier" => {
            &["type", "configuration", "sendOnError", "sendOnFailure", "sendOnSuccess", "sendOnWarning", "address"]
        }
        "distributionManagement" => {
            &["repository", "snapshotRepository", "site", "downloadUrl", "relocation", "status"]
        }
        // The union of Repository, DeploymentRepository and SnapshotRepository.
        "repository" | "snapshotRepository" | "pluginRepository" => {
            &["id", "name", "url", "layout", "releases", "snapshots", "uniqueVersion"]
        }
        "repositories" => &["repository"],
        "pluginRepositories" => &["pluginRepository"],
        "site" => &["id", "layout", "name", "url"],
        "relocation" => &["groupId", "artifactId", "version", "message"],
        "releases" | "snapshots" => &["enabled", "updatePolicy", "checksumPolicy"],
        "dependencyManagement" => &["dependencies"],
        "dependencies" => &["dependency"],
        "dependency" => {
            &["groupId", "artifactId", "version", "type", "classifier", "scope", "systemPath", "exclusions", "optional"]
        }
        "exclusions" => &["exclusion"],
        "exclusion" => &["groupId", "artifactId"],
        "build" => &[
            "sourceDirectory",
            "scriptSourceDirectory",
            "testSourceDirectory",
            "outputDirectory",
            "testOutputDirectory",
            "extensions",
            "defaultGoal",
            "resources",
            "testResources",
            "sources",
            "directory",
            "finalName",
            "filters",
            "pluginManagement",
            "plugins",
        ],
        "extension" => &["groupId", "artifactId", "version", "configuration"],
        "extensions" => &["extension"],
        "resources" => &["resource"],
        "testResources" => &["testResource"],
        "resource" | "testResource" => &["targetPath", "filtering", "directory", "includes", "excludes"],
        "sources" => &["source"],
        "source" => &[
            "directory",
            "enabled",
            "excludes",
            "includes",
            "lang",
            "module",
            "scope",
            "stringFiltering",
            "targetPath",
            "targetVersion",
        ],
        "includes" | "excludes" => &["include", "exclude"],
        "filters" => &["filter"],
        "modules" => &["module"],
        "subprojects" => &["subproject"],
        "pluginManagement" => &["plugins"],
        "plugins" => &["plugin"],
        // The union of Plugin and ReportPlugin (reporting's plugin has no executions).
        "plugin" => &[
            "groupId",
            "artifactId",
            "version",
            "extensions",
            "executions",
            "dependencies",
            "goals",
            "inherited",
            "configuration",
            "reports",
            "reportSets",
        ],
        "executions" => &["execution"],
        "execution" => &["id", "phase", "goals", "priority", "inherited", "configuration"],
        "goals" => &["goal"],
        "reporting" => &["excludeDefaults", "outputDirectory", "plugins"],
        "reportSets" => &["reportSet"],
        "reportSet" => &["id", "configuration", "reports", "inherited"],
        "reports" => &["report"],
        "profiles" => &["profile"],
        "profile" => &[
            "id",
            "activation",
            "build",
            "modules",
            "subprojects",
            "distributionManagement",
            "properties",
            "dependencyManagement",
            "dependencies",
            "repositories",
            "pluginRepositories",
            "reporting",
            "reports",
        ],
        "activation" => &["activeByDefault", "jdk", "os", "property", "file", "condition", "packaging"],
        "os" => &["name", "family", "arch", "version"],
        "property" => &["name", "value"],
        "file" => &["missing", "exists"],
        _ => &[],
    }
}

/// Whether `element` holds free-form content the model does not describe: nothing inside
/// it is a structural problem.
pub(crate) fn is_free_form(element: &str) -> bool {
    matches!(element, "properties" | "configuration")
}

/// The closest known name to `name` — a sibling within edit distance 2, case aside —
/// for a "did you mean" hint. First match wins on ties, so the lists stay authoritative.
pub(crate) fn suggest<'a>(name: &str, allowed: &[&'a str]) -> Option<&'a str> {
    let lower = name.to_ascii_lowercase();
    allowed
        .iter()
        .copied()
        .filter(|cand| edit_distance(&lower, &cand.to_ascii_lowercase()) <= 2)
        .min_by_key(|cand| edit_distance(&lower, &cand.to_ascii_lowercase()))
}

/// Classic Levenshtein distance, two rows at a time.
fn edit_distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            cur[j + 1] = (prev[j] + cost).min(prev[j + 1] + 1).min(cur[j] + 1);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn contexts_list_the_model_s_children() {
        assert!(allowed_children("project").contains(&"dependencyManagement"));
        assert!(allowed_children("dependency").contains(&"exclusions"));
        assert!(allowed_children("plugin").contains(&"reportSets"));
        assert!(allowed_children("licenses").contains(&"license"));
        assert!(allowed_children("pluginRepositories").contains(&"pluginRepository"));
        assert!(allowed_children("reportSet").contains(&"inherited"));
        assert!(allowed_children("subprojects").contains(&"subproject"));
        // Text-only and unknown elements take no children at all.
        assert!(allowed_children("description").is_empty());
        assert!(allowed_children("nonsense").is_empty());
    }

    #[test]
    fn free_form_contexts_are_not_checked() {
        assert!(is_free_form("properties"));
        assert!(is_free_form("configuration"));
        assert!(!is_free_form("dependencies"));
    }

    #[test]
    fn suggestions_are_close_and_case_insensitive() {
        let allowed = allowed_children("dependencies");
        assert_eq!(suggest("dependancy", allowed), Some("dependency"));
        assert_eq!(suggest("DEPENDENCY", allowed), Some("dependency"));
        assert_eq!(suggest("version", allowed), None);
    }

    /// Collects `<xs:element name="…">` children directly under a complex type (including
    /// nested `sequence`/`choice`/`all` and `group ref`), by name.
    fn xsd_direct_children<'a, 'input: 'a>(
        node: roxmltree::Node<'a, 'input>,
        groups: &HashMap<&str, roxmltree::Node<'a, 'input>>,
    ) -> Vec<&'a str> {
        let mut out = Vec::new();
        for child in node.children().filter(|n| n.is_element()) {
            match child.tag_name().name() {
                "element" => {
                    if let Some(name) = child.attribute("name").or_else(|| child.attribute("ref")) {
                        out.push(name.rsplit(':').next().unwrap_or(name));
                    }
                }
                "sequence" | "choice" | "all" => out.extend(xsd_direct_children(child, groups)),
                "group" => {
                    if let Some(ref_name) = child.attribute("ref") {
                        let key = ref_name.rsplit(':').next().unwrap_or(ref_name);
                        if let Some(group) = groups.get(key) {
                            out.extend(xsd_direct_children(*group, groups));
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Walks the published XSDs and checks that every container's children are in the table.
    #[test]
    fn allowed_children_covers_the_real_xsd() {
        for xsd in
            [include_str!("../../tests/fixtures/maven-4.0.0.xsd"), include_str!("../../tests/fixtures/maven-4.1.0.xsd")]
        {
            let doc = roxmltree::Document::parse(xsd).unwrap();
            let root = doc.root_element();
            let mut types = HashMap::new();
            let mut groups = HashMap::new();
            for node in root.children().filter(|n| n.is_element()) {
                match node.tag_name().name() {
                    "complexType" => {
                        if let Some(name) = node.attribute("name") {
                            types.insert(name, node);
                        }
                    }
                    "group" => {
                        if let Some(name) = node.attribute("name") {
                            groups.insert(name, node);
                        }
                    }
                    _ => {}
                }
            }
            for node in root.descendants().filter(|n| n.is_element() && n.tag_name().name() == "element") {
                let Some(name) = node.attribute("name") else { continue };
                let mut children = Vec::new();
                if let Some(inline) = node.children().find(|n| n.is_element() && n.tag_name().name() == "complexType") {
                    children.extend(xsd_direct_children(inline, &groups));
                }
                if let Some(type_name) = node.attribute("type") {
                    let key = type_name.rsplit(':').next().unwrap_or(type_name);
                    if let Some(complex) = types.get(key) {
                        children.extend(xsd_direct_children(*complex, &groups));
                    }
                }
                if children.is_empty() || is_free_form(name) {
                    continue;
                }
                let allowed = allowed_children(name);
                assert!(!allowed.is_empty(), "{name} has XSD children but no vocabulary entry");
                for child in children {
                    assert!(allowed.contains(&child), "allowed_children({name}) is missing {child} from the XSD");
                }
            }
        }
    }
}
