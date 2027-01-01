//! Contributes Project Structure (API 1.24) as a build-tool plugin does after a sync.
use openidea_plugin::{
    Error, Invocation, Plugin, ProjectStructure, StructureDependency, StructureLibrary, StructureModule,
    register_plugin,
};

#[derive(Default)]
struct Structure;

/// One entry per line: `source|test|resources|test-resources|excluded <folder>`,
/// `library <name>|<classes>|<sources>|<scope>` or `module <path>|<jdk>|<language level>|<kind>:<target>,…`.
fn parse(arg: &str) -> Result<ProjectStructure, Error> {
    let mut s = ProjectStructure::default();
    for line in arg.lines().filter(|l| !l.trim().is_empty()) {
        let (kind, rest) = line.split_once(' ').ok_or("expected `<kind> <value>`")?;
        let fields: Vec<&str> = rest.split('|').collect();
        let field = |i: usize| fields.get(i).copied().unwrap_or_default().to_owned();
        let list =
            |i: usize| fields.get(i).filter(|f| !f.is_empty()).map(|f| vec![(*f).to_owned()]).unwrap_or_default();
        let some = |i: usize| fields.get(i).filter(|f| !f.is_empty()).map(|f| (*f).to_owned());
        match kind {
            "source" => s.source_roots.push(field(0)),
            "test" => s.test_roots.push(field(0)),
            "resources" => s.resource_roots.push(field(0)),
            "test-resources" => s.test_resource_roots.push(field(0)),
            "excluded" => s.excluded.push(field(0)),
            "library" => s.libraries.push(StructureLibrary {
                name: field(0),
                classes: list(1),
                sources: list(2),
                javadocs: Vec::new(),
                scope: field(3),
            }),
            "module" => s.modules.push(StructureModule {
                path: field(0),
                jdk: some(1),
                language_level: some(2),
                dependencies: field(3)
                    .split(',')
                    .filter_map(|d| {
                        let (kind, target) = d.split_once(':')?;
                        Some(StructureDependency { kind: kind.into(), target: target.into(), ..Default::default() })
                    })
                    .collect(),
            }),
            other => return Err(Error::Invalid(format!("unknown entry kind {other:?}"))),
        }
    }
    Ok(s)
}

impl Plugin for Structure {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "set" {
            return Err(Error::NotFound(id.into()));
        }
        let project = inv.project().ok_or("no project")?;
        project.set_structure(&parse(arg.unwrap_or_default())?)?;
        Ok(None)
    }
}

register_plugin!(Structure);
