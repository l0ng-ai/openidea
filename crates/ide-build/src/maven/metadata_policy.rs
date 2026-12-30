//! Conservative routing checks before sending Maven coordinates to public Central APIs.
//! This is deliberately not an effective-POM builder or a Maven settings interpreter.
use roxmltree::Node;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children().find(|node| node.has_tag_name(name))
}

fn value<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    child(node, name)?.text().map(str::trim)
}

/// Hosts that serve only public artifacts: Central, its public mirrors and the well-known public
/// repositories. A project that uses nothing else has nothing private to leak.
const PUBLIC_HOSTS: &[&str] = &[
    "repo.maven.apache.org",
    "repo1.maven.org",
    "maven.aliyun.com",
    "mirrors.cloud.tencent.com",
    "mirrors.huaweicloud.com",
    "repo.huaweicloud.com",
    "central.sonatype.com",
    "oss.sonatype.org",
    "s01.oss.sonatype.org",
    "repository.apache.org",
    "maven.google.com",
    "dl.google.com",
    "plugins.gradle.org",
    "repo.spring.io",
    "jitpack.io",
];

fn public_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")) else { return false };
    PUBLIC_HOSTS.contains(&rest.split('/').next().unwrap_or_default())
}

fn public_routes(root: Node<'_, '_>) -> bool {
    root.descendants()
        .filter(|node| {
            // Deployment repositories and arbitrary plugin configuration are
            // not dependency sources.
            node.parent().is_some_and(|parent| {
                (node.has_tag_name("repository") && parent.has_tag_name("repositories"))
                    || (node.has_tag_name("pluginRepository") && parent.has_tag_name("pluginRepositories"))
                    || (node.has_tag_name("mirror") && parent.has_tag_name("mirrors"))
            })
        })
        .all(|node| {
            // Maven's stock blocked-HTTP mirror does not affect Central's HTTPS endpoint.
            if node.has_tag_name("mirror")
                && value(node, "mirrorOf") == Some("external:http:*")
                && value(node, "blocked") == Some("true")
            {
                return true;
            }
            value(node, "blocked") != Some("true") && value(node, "url").is_some_and(public_url)
        })
}

pub fn public_settings(text: &str) -> bool {
    roxmltree::Document::parse(text).ok().is_some_and(|doc| {
        let root = doc.root_element();
        root.has_tag_name("settings") && public_routes(root)
    })
}

/// Resolve local parents, then cached repository parents, without fetching anything.
/// Unknown, unreadable, cyclic or malformed parents do not authorize direct Central requests.
pub fn public_pom(
    path: &Path,
    text: &str,
    root: &Path,
    local_repo: Option<&Path>,
    read: &impl Fn(&Path) -> Option<String>,
) -> bool {
    fn coordinates<'a>(node: Node<'a, '_>) -> Option<(&'a str, &'a str, &'a str)> {
        let parent = child(node, "parent");
        let group = value(node, "groupId").or_else(|| value(parent?, "groupId"))?;
        let artifact = value(node, "artifactId")?;
        let version = value(node, "version").or_else(|| value(parent?, "version"))?;
        Some((group, artifact, version))
    }
    fn literal(s: &str) -> bool {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)) && s != "." && s != ".."
    }
    fn check(
        path: &Path,
        text: &str,
        root: &Path,
        repo: Option<&Path>,
        read: &impl Fn(&Path) -> Option<String>,
        visited: &mut HashSet<PathBuf>,
    ) -> bool {
        if visited.len() >= 32 || !visited.insert(path.to_owned()) {
            return false;
        }
        let Ok(doc) = roxmltree::Document::parse(text) else { return false };
        let project = doc.root_element();
        if !project.has_tag_name("project") || !public_routes(project) {
            return false;
        }
        let Some(parent) = child(project, "parent") else { return true };
        let Some((group, artifact, version)) = coordinates(parent) else { return false };
        if !group.split('.').all(literal) || !literal(artifact) || !literal(version) {
            return false;
        }
        let mut candidates = Vec::new();
        let relative = child(parent, "relativePath").map(|n| n.text().unwrap_or("").trim()).unwrap_or("../pom.xml");
        if relative.contains("$") {
            return false;
        }
        if !relative.is_empty() {
            if let Some(dir) = path.parent() {
                let relative = dir.join(relative);
                let relative = if relative.is_dir() { relative.join("pom.xml") } else { relative };
                match ide_core::canonicalize(&relative) {
                    Ok(real) if real.starts_with(root) => candidates.push(real),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    // Do not read an external parent or guess its routing from
                    // a cached copy; permission/other errors are unknown too.
                    _ => return false,
                }
            }
        }
        if let Some(repo) = repo {
            let parent = repo
                .join(group.replace('.', "/"))
                .join(artifact)
                .join(version)
                .join(format!("{artifact}-{version}.pom"));
            match ide_core::canonicalize(&parent) {
                Ok(real) if real.starts_with(repo) => candidates.push(real),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                _ => return false,
            }
        }
        for candidate in candidates {
            // Canonicalization already established that this candidate exists.
            // An unreadable local parent is unknown, not permission to use a
            // public cached copy which Maven may not actually select.
            let Some(text) = read(&candidate) else { return false };
            let Ok(doc) = roxmltree::Document::parse(&text) else { return false };
            if coordinates(doc.root_element()) == Some((group, artifact, version)) {
                return check(&candidate, &text, root, repo, read, visited);
            }
        }
        false
    }
    check(path, text, root, local_repo, read, &mut HashSet::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_routes_from_project_and_cached_parents() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let member = root.join("member");
        std::fs::create_dir_all(&member).unwrap();
        let path = member.join("pom.xml");
        let text = "<project><parent><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version></parent></project>";
        let public_parent =
            "<project><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version></project>";
        let private_parent = "<project><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version><profiles><profile><repositories><repository><url>https://example.invalid/</url></repository></repositories></profile></profiles></project>";
        let read = |path: &Path| std::fs::read_to_string(path).ok();
        let parent = root.join("pom.xml");
        std::fs::write(&parent, public_parent).unwrap();
        assert!(public_pom(&path, text, &root, None, &read));
        std::fs::write(&parent, private_parent).unwrap();
        assert!(!public_pom(&path, text, &root, None, &read));
        std::fs::remove_file(&parent).unwrap();
        let repo = root.join("repo");
        let cached = repo.join("org/synthetic/parent/1/parent-1.pom");
        std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
        std::fs::write(&cached, public_parent).unwrap();
        assert!(public_pom(&path, text, &root, Some(&repo), &read));
        std::fs::write(&parent, public_parent).unwrap();
        let denied = |path: &Path| if path == parent { None } else { read(path) };
        assert!(!public_pom(&path, text, &root, Some(&repo), &denied));
        // An existing relative parent outside the permitted root must not be
        // silently substituted with the public cached POM.
        assert!(!public_pom(&path, text, &member, Some(&repo), &read));
        std::fs::remove_file(&parent).unwrap();
        std::fs::write(&cached, private_parent).unwrap();
        assert!(!public_pom(&path, text, &root, Some(&repo), &read));
    }

    #[test]
    fn settings_and_pom_routes_fail_closed() {
        assert!(public_settings("<settings xmlns='http://maven.apache.org/SETTINGS/1.0.0'/>"));
        assert!(public_settings(
            "<settings><mirrors><mirror><url>http://0.0.0.0/</url><blocked>true</blocked><mirrorOf>external:http:*</mirrorOf></mirror></mirrors></settings>"
        ));
        assert!(!public_settings(
            "<settings><mirrors><mirror><url>https://example.invalid/</url><mirrorOf>*</mirrorOf></mirror></mirrors></settings>"
        ));
        assert!(!public_settings(
            "<settings><profiles><profile><repositories><repository><url>${repo}</url></repository></repositories></profile></profiles></settings>"
        ));
        assert!(!public_settings("<settings>"));
        let mirror = |url: &str| {
            format!(
                "<settings><mirrors><mirror><id>m</id><mirrorOf>central</mirrorOf><url>{url}</url></mirror></mirrors></settings>"
            )
        };
        assert!(public_settings(&mirror("https://maven.aliyun.com/repository/public")));
        assert!(public_settings(&mirror("http://maven.aliyun.com/nexus/content/groups/public/")));
        assert!(!public_settings(&mirror("https://maven.aliyun.com.invalid/repository/public")));
        assert!(!public_settings(&mirror("https://user@example.invalid/maven.aliyun.com")));
        let check = |text| public_pom(Path::new("/project/pom.xml"), text, Path::new("/project"), None, &|_| None);
        assert!(check("<project/>"));
        assert!(check(
            "<project><distributionManagement><repository><url>https://example.invalid/</url></repository></distributionManagement></project>"
        ));
        assert!(check(
            "<project><repositories><repository><url>https://repo.maven.apache.org/maven2/</url></repository></repositories></project>"
        ));
        assert!(!check(
            "<project><repositories><repository><url>https://example.invalid/</url></repository></repositories></project>"
        ));
        assert!(!check(
            "<project><parent><groupId>org.synthetic</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent></project>"
        ));
    }
}
