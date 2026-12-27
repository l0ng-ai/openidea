//! Element names the Maven model schema (`maven-4.0.0.xsd`) allows in each context, for
//! the structural POM inspection. Names are matched without their namespace: contexts
//! that differ between parents (`repository` under `<repositories>` vs
//! `<distributionManagement>`) list the union of both shapes, so the inspection never
//! flags a child the schema has somewhere. Free-form contexts (`properties`,
//! `configuration`) are not listed and never checked.

/// The children the model allows inside `element`; empty for text-only and unknown
/// elements, whose every child is then a problem.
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
            "profiles",
        ],
        "parent" => &["groupId", "artifactId", "version", "relativePath"],
        "organization" => &["name", "url"],
        "license" => &["name", "url", "distribution", "comments"],
        "developer" | "contributor" => {
            &["id", "name", "email", "url", "organization", "organizationUrl", "roles", "timezone", "properties"]
        }
        "mailingList" => &["name", "subscribe", "unsubscribe", "post", "archive", "otherArchives"],
        "prerequisites" => &["maven"],
        "scm" => &["connection", "developerConnection", "url", "tag"],
        "issueManagement" => &["system", "url"],
        "ciManagement" => &["system", "url", "notifiers"],
        "notifier" => {
            &["type", "configuration", "sendOnError", "sendOnFailure", "sendOnSuccess", "sendOnWarning", "address"]
        }
        "distributionManagement" => {
            &["repository", "snapshotRepository", "site", "downloadUrl", "relocation", "status"]
        }
        // The union of Repository (project repositories) and DeploymentRepository.
        "repository" => &["id", "name", "url", "layout", "releases", "snapshots", "uniqueVersion"],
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
            "directory",
            "finalName",
            "filters",
            "pluginManagement",
            "plugins",
        ],
        "extension" => &["groupId", "artifactId", "version"],
        "resources" | "testResources" => &["resource"],
        "resource" => &["targetPath", "filtering", "directory", "includes", "excludes"],
        "includes" | "excludes" => &["include", "exclude"],
        "filters" => &["filter"],
        "modules" => &["module"],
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
        "reportSet" => &["id", "configuration", "reports"],
        "reports" => &["report"],
        "profiles" => &["profile"],
        "profile" => &[
            "id",
            "activation",
            "build",
            "modules",
            "distributionManagement",
            "properties",
            "dependencyManagement",
            "dependencies",
            "repositories",
            "pluginRepositories",
            "reporting",
        ],
        "activation" => &["activeByDefault", "jdk", "os", "property", "file"],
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

    #[test]
    fn contexts_list_the_model_s_children() {
        assert!(allowed_children("project").contains(&"dependencyManagement"));
        assert!(allowed_children("dependency").contains(&"exclusions"));
        assert!(allowed_children("plugin").contains(&"reportSets"));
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
}
