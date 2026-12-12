//! Direct, Boot-managed starter dependencies in a Maven build file.
use super::{indent_before, indent_unit, line_start, pos_at};
use crate::{maven, xml};
use ide_core::{IdeError, IdeResult, Range, TextEdit};
use std::collections::{BTreeMap, BTreeSet};

pub struct StarterPom<'a> {
    pub version: String,
    text: &'a str,
    project: xml::Element,
    direct: BTreeMap<String, (usize, usize)>,
    customized: BTreeSet<String>,
}

fn invalid() -> IdeError {
    IdeError::invalid("Cannot safely edit Spring Boot starters in this POM")
}

impl<'a> StarterPom<'a> {
    pub fn parse(text: &'a str) -> IdeResult<Self> {
        // The model reader recovers incomplete XML for code insight. Never edit a recovered tree.
        let doc = roxmltree::Document::parse(text).map_err(|_| invalid())?;
        let root = doc.root_element();
        if !root.has_tag_name("project")
            || root.descendants().filter(|n| n.is_element()).any(|n| {
                n.tag_name().namespace() != root.tag_name().namespace()
                    || !text[n.range().start + 1..].starts_with(n.tag_name().name())
            })
        {
            return Err(invalid());
        }
        let project = xml::parse(text).ok_or_else(invalid)?;
        let version = maven::spring_boot_version(&project).ok_or_else(invalid)?;
        for name in ["parent", "dependencyManagement", "properties", "dependencies"] {
            if project.children_named(name).count() > 1 {
                return Err(invalid());
            }
        }
        for source in
            project.children_named("parent").chain(project.list("dependencyManagement/dependencies", "dependency"))
        {
            if ["groupId", "artifactId", "version", "scope", "type"]
                .iter()
                .any(|name| source.children_named(name).count() > 1)
            {
                return Err(invalid());
            }
        }
        let mut direct = BTreeMap::new();
        let mut customized = BTreeSet::new();
        for dep in project.list("dependencies", "dependency") {
            let group = dep.text_of("groupId").ok_or_else(invalid)?;
            let artifact = dep.text_of("artifactId").ok_or_else(invalid)?;
            if group.contains("${")
                || artifact.contains("${")
                || dep.children_named("groupId").count() != 1
                || dep.children_named("artifactId").count() != 1
            {
                return Err(invalid());
            }
            if group != "org.springframework.boot" || !artifact.starts_with("spring-boot-starter-") {
                continue;
            }
            if direct.contains_key(&artifact) || customized.contains(&artifact) {
                return Err(invalid());
            }
            // A checkbox cannot represent a pinned version, a different scope or exclusions.
            if dep.children.iter().all(|child| match child.name.as_str() {
                "groupId" | "artifactId" => true,
                "type" => child.text.trim() == "jar",
                "scope" => child.text.trim() == "compile",
                _ => false,
            }) {
                direct.insert(artifact, (dep.start, dep.end));
            } else {
                customized.insert(artifact);
            }
        }
        Ok(Self { version, text, project, direct, customized })
    }

    pub fn editable(&self, artifact: &str) -> bool {
        !self.customized.contains(artifact)
    }

    pub fn selected(&self, available: &BTreeSet<String>) -> Vec<String> {
        self.direct.keys().filter(|id| available.contains(*id)).cloned().collect()
    }

    /// Only the intersection with the catalog is editable. Other dependencies remain byte-for-byte intact.
    pub fn edits(&self, available: &BTreeSet<String>, selected: &[String]) -> IdeResult<Vec<TextEdit>> {
        let ids = selected.iter().collect::<BTreeSet<_>>();
        if ids.len() != selected.len() || selected.iter().any(|id| !available.contains(id) || !self.editable(id)) {
            return Err(invalid());
        }
        let mut edits = vec![];
        for (id, &(mut start, mut end)) in &self.direct {
            if !available.contains(id) || ids.contains(id) {
                continue;
            }
            if indent_before(self.text, start).is_some()
                && let Some((tail, _)) = self.text[end..].split_once('\n')
                && tail.trim().is_empty()
            {
                start = line_start(self.text, start);
                end += tail.len() + 1;
            }
            edits.push(self.edit(start, end, String::new()));
        }
        let added: Vec<_> = ids.into_iter().filter(|id| !self.direct.contains_key(*id)).collect();
        if !added.is_empty() {
            edits.push(self.insert(&added)?);
        }
        Ok(edits)
    }

    fn edit(&self, start: usize, end: usize, new_text: String) -> TextEdit {
        TextEdit { range: Range::new(pos_at(self.text, start), pos_at(self.text, end)), new_text }
    }

    fn insert(&self, added: &[&String]) -> IdeResult<TextEdit> {
        let text = self.text;
        let deps = self.project.child("dependencies");
        let parent = deps.unwrap_or(&self.project);
        let unit = indent_unit(text, &self.project);
        let nl = if text.contains("\r\n") { "\r\n" } else { "\n" };
        let base = indent_before(text, parent.start);
        let empty = parent.inner_end == parent.end;
        let at = if empty { parent.start } else { parent.inner_end };
        let multiline = base.is_some() && indent_before(text, at).is_some();
        let mut lines = Vec::new();
        let wrap = deps.is_none() || empty;
        if empty && text[parent.start..parent.end].trim_end_matches("/>").trim_end() != "<dependencies" {
            return Err(invalid());
        }
        let depth = usize::from(deps.is_none());
        if wrap {
            lines.push((depth, "<dependencies>".to_owned()));
        }
        for artifact in added {
            lines.push((depth + 1, "<dependency>".into()));
            lines.push((depth + 2, "<groupId>org.springframework.boot</groupId>".into()));
            lines.push((depth + 2, format!("<artifactId>{}</artifactId>", super::escape(artifact))));
            lines.push((depth + 1, "</dependency>".into()));
        }
        if wrap {
            lines.push((depth, "</dependencies>".into()));
        }
        let mut out = String::new();
        for (level, line) in lines {
            if multiline {
                out.push_str(base.unwrap_or_default());
                out.push_str(&unit.repeat(level));
            }
            out.push_str(&line);
            if multiline {
                out.push_str(nl);
            }
        }
        let start = if multiline { line_start(text, at) } else { at };
        let end = if empty {
            if multiline {
                out.truncate(out.len() - nl.len());
            }
            parent.end
        } else {
            start
        };
        Ok(self.edit(start, end, out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const PARENT: &str = "<parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>4.0.1</version></parent>";
    const BOM: &str = r#"<properties><boot.version>4.1.2</boot.version></properties><dependencyManagement><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-dependencies</artifactId><version>${boot.version}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>"#;
    const WEB: &str = "spring-boot-starter-webmvc";

    #[test]
    fn maven_model_and_picker_agree_on_the_parent_or_imported_bom() {
        let dir = tempfile::tempdir().unwrap();
        for (source, expected) in [(PARENT, "4.0.1"), (BOM, "4.1.2")] {
            let text = format!("<project>{source}<artifactId>demo</artifactId></project>");
            std::fs::write(dir.path().join("pom.xml"), &text).unwrap();
            let model = maven::load(dir.path());
            assert_eq!(model.projects[0].spring_boot_version.as_deref(), Some(expected));
            assert_eq!(StarterPom::parse(&text).unwrap().version, expected);
        }
    }

    #[test]
    fn refuses_ambiguous_or_unresolved_poms_and_unknown_selections() {
        for text in [
            "<project/>".to_owned(),
            format!("<project>{PARENT}{BOM}</project>"),
            format!("<project>{}</project>", PARENT.replace("</parent>", "<version>4.1.1</version></parent>")),
            format!("<project>{}</project>", BOM.replace("</dependency>", "<version>4.1.1</version></dependency>")),
            format!("<project>{PARENT}<dependencies/><dependencies/></project>"),
            format!("<project>{PARENT}<dependencies></project>"),
            format!("<project>{}</project>", BOM.replace("4.1.2", "${env.BOOT_VERSION}")),
            format!("<project>{}</project>", BOM.replace("import", "test")),
            format!("<project>{}</project>", PARENT.replace("org.springframework.boot", "other")),
        ] {
            assert!(StarterPom::parse(&text).is_err(), "{text}");
        }
        let text = format!("<project>{PARENT}</project>");
        let pom = StarterPom::parse(&text).unwrap();
        assert!(pom.edits(&BTreeSet::new(), &[WEB.into()]).is_err());
        assert!(pom.edits(&BTreeSet::from([WEB.into()]), &[WEB.into(), WEB.into()]).is_err());
    }

    #[test]
    fn inserts_into_missing_empty_and_compact_dependencies_with_utf16_positions() {
        for deps in ["", "<dependencies/>", "<dependencies></dependencies>"] {
            let text = format!("<project>{BOM}<!-- 🎵 -->{deps}</project>");
            let pom = StarterPom::parse(&text).unwrap();
            let available = BTreeSet::from([WEB.into()]);
            assert!(pom.selected(&available).is_empty());
            let edits = pom.edits(&available, &[WEB.into()]).unwrap();
            assert_eq!(edits.len(), 1);
            let edit = &edits[0];
            let mut utf16: Vec<_> = text.encode_utf16().collect();
            utf16.splice(edit.range.start.col as usize..edit.range.end.col as usize, edit.new_text.encode_utf16());
            let after = String::from_utf16(&utf16).unwrap();
            assert_eq!(
                after,
                format!(
                    "<project>{BOM}<!-- 🎵 --><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>{WEB}</artifactId></dependency></dependencies></project>"
                )
            );
            let pom = StarterPom::parse(&after).unwrap();
            assert_eq!(pom.selected(&available), [WEB]);
            assert!(pom.edits(&available, &[WEB.into()]).unwrap().is_empty());
        }
    }
}
