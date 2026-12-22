//! `project-structure.set` (API 1.24): Project Structure a plugin contributes, checked and
//! turned into the settings type the IDE already reads. `set-script-libraries` (API 1.26):
//! the same for libraries of JavaScript and TypeScript code.

use ide_core::settings::{
    DependencyScope, ModuleDependency, ModuleStructureSettings, ProjectLibrary, ProjectStructureSettings,
};
use ide_plugin::{HostError, StructureContribution};
use std::path::{Component, Path};

/// `libraries` for the language servers, or what is wrong with them.
pub(super) fn checked_script_libraries(
    libraries: ide_plugin::ScriptLibraries,
) -> Result<ide_lsp::ScriptLibraries, HostError> {
    let mut script_bytes = 0;
    for file in &libraries.files {
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        if name.ends_with(".js") {
            script_bytes += std::fs::metadata(file).map_or(0, |m| m.len());
        } else if !name.ends_with(".d.ts") {
            return Err(HostError::Invalid(format!("{}: not a .d.ts or .js file", file.display())));
        }
    }
    if script_bytes > ide_lsp::LIBRARY_SCRIPT_BYTES_LIMIT {
        let limit = ide_lsp::LIBRARY_SCRIPT_BYTES_LIMIT >> 20;
        return Err(HostError::Invalid(format!("the .js files are larger than {limit} MiB together")));
    }
    let lib = libraries
        .lib
        .iter()
        .map(|name| {
            ide_lsp::script_lib_file(name).ok_or_else(|| HostError::Invalid(format!("unknown lib name {name:?}")))
        })
        .collect::<Result<_, _>>()?;
    Ok(ide_lsp::ScriptLibraries { files: libraries.files, lib, shared_globals: libraries.shared_globals })
}

/// The most folders, libraries and modules one contribution holds.
const MAX_ENTRIES: usize = 100_000;

/// `structure` as Project Structure settings, or what is wrong with it. `jdks` lists the JDK
/// paths a module may name (`build.sdks(kind: "jdk")`); asked only when a module names one.
pub(super) fn checked(
    structure: StructureContribution,
    jdks: impl FnOnce() -> Result<Vec<String>, HostError>,
) -> Result<ProjectStructureSettings, HostError> {
    let invalid = |m: String| Err(HostError::Invalid(m));
    let entries = [
        &structure.source_roots,
        &structure.test_roots,
        &structure.resource_roots,
        &structure.test_resource_roots,
        &structure.excluded,
    ]
    .iter()
    .map(|l| l.len())
    .sum::<usize>()
        + structure.libraries.len()
        + structure.modules.len();
    if entries > MAX_ENTRIES {
        return invalid(format!("at most {MAX_ENTRIES} folders, libraries and modules"));
    }
    let folders = |list: Vec<String>, what: &str| -> Result<Vec<String>, HostError> {
        list.into_iter()
            .map(|folder| match project_relative(&folder) {
                Some(path) if !(path.is_empty() && what == "excluded") => Ok(path),
                _ => Err(HostError::Invalid(format!("{what}: {folder:?} is not a folder inside the project"))),
            })
            .collect()
    };
    let mut libraries: Vec<ProjectLibrary> = Vec::with_capacity(structure.libraries.len());
    for library in structure.libraries {
        if library.name.trim().is_empty() {
            return invalid("a library needs a name".into());
        }
        if libraries.iter().any(|l| l.name == library.name) {
            return invalid(format!("two libraries are named {:?}", library.name));
        }
        let Some(scope) = scope(&library.scope) else {
            return invalid(format!("library {:?}: unknown scope {:?}", library.name, library.scope));
        };
        libraries.push(ProjectLibrary {
            name: library.name,
            classes: library.classes,
            sources: library.sources,
            javadocs: library.javadocs,
            scope,
        });
    }
    let mut modules = std::collections::BTreeMap::new();
    let mut jdks = Some(jdks);
    let mut known: Vec<String> = Vec::new();
    for module in structure.modules {
        let Some(path) = project_relative(&module.path) else {
            return invalid(format!("module {:?} is not a folder inside the project", module.path));
        };
        let jdk = module.jdk.unwrap_or_default();
        if !jdk.is_empty() {
            if let Some(list) = jdks.take() {
                known = list()?;
            }
            if !known.contains(&jdk) {
                return invalid(format!("module {:?}: {jdk:?} is not a JDK the IDE lists", module.path));
            }
        }
        let mut dependencies = Vec::with_capacity(module.dependencies.len());
        for dependency in module.dependencies {
            let what = |m: &str| format!("module {:?}: dependency {:?}: {m}", module.path, dependency.target);
            let Some(scope) = scope(&dependency.scope) else {
                return invalid(what("unknown scope"));
            };
            let target = match dependency.kind.as_str() {
                "library" if libraries.iter().any(|l| l.name == dependency.target) => dependency.target.clone(),
                "library" => return invalid(what("no library of the contribution has this name")),
                "module" => match project_relative(&dependency.target) {
                    Some(p) if p.is_empty() => ".".to_owned(),
                    Some(p) => p,
                    None => return invalid(what("not a folder inside the project")),
                },
                other => return invalid(what(&format!("unknown kind {other:?}"))),
            };
            dependencies.push(ModuleDependency { kind: dependency.kind, target, scope, exported: dependency.exported });
        }
        let key = if path.is_empty() { ".".to_owned() } else { path };
        let settings = ModuleStructureSettings {
            jdk,
            language_level: module.language_level.unwrap_or_default(),
            dependencies,
            ..Default::default()
        };
        if modules.insert(key, settings).is_some() {
            return invalid(format!("module {:?} is listed twice", module.path));
        }
    }
    Ok(ProjectStructureSettings {
        source_roots: folders(structure.source_roots, "source roots")?,
        test_roots: folders(structure.test_roots, "test roots")?,
        resource_roots: folders(structure.resource_roots, "resource roots")?,
        test_resource_roots: folders(structure.test_resource_roots, "test resource roots")?,
        excluded: folders(structure.excluded, "excluded")?,
        libraries,
        modules,
        ..Default::default()
    })
}

/// A library's or dependency's scope; empty is `compile`.
fn scope(scope: &str) -> Option<DependencyScope> {
    Some(match scope {
        "" | "compile" => DependencyScope::Compile,
        "test" => DependencyScope::Test,
        "runtime" => DependencyScope::Runtime,
        "provided" => DependencyScope::Provided,
        _ => return None,
    })
}

/// `folder` normalized (`/`-separated, `""` for the root), unless it is absolute or leaves
/// the project.
fn project_relative(folder: &str) -> Option<String> {
    let path = ide_workspace::roots::normalize(folder);
    let inside = Path::new(&path).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
    (inside && !folder.trim().starts_with(['/', '\\']) && !path.contains(':')).then_some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_plugin::{StructureDependency, StructureLibrary, StructureModule};

    #[test]
    fn folders_stay_inside_the_project_and_libraries_and_jdks_are_checked() {
        let jdks = || Ok(vec!["/jdks/21".to_owned()]);
        let ok = StructureContribution {
            source_roots: vec!["java/app/".into(), "./lib".into()],
            excluded: vec!["out".into()],
            libraries: vec![StructureLibrary { name: "junit".into(), scope: "test".into(), ..Default::default() }],
            modules: vec![StructureModule {
                path: ".".into(),
                jdk: Some("/jdks/21".into()),
                language_level: Some("21".into()),
                dependencies: vec![
                    StructureDependency {
                        kind: "library".into(),
                        target: "junit".into(),
                        scope: "test".into(),
                        exported: false,
                    },
                    StructureDependency { kind: "module".into(), target: "./lib/".into(), ..Default::default() },
                ],
            }],
            ..Default::default()
        };
        let s = checked(ok.clone(), jdks).unwrap();
        assert_eq!(s.source_roots, ["java/app", "lib"]);
        assert_eq!(s.libraries[0].scope, DependencyScope::Test);
        assert_eq!((s.modules["."].jdk.as_str(), s.modules["."].language_level.as_str()), ("/jdks/21", "21"));
        let deps = &s.modules["."].dependencies;
        assert_eq!(
            (deps[0].kind.as_str(), deps[0].target.as_str(), deps[0].scope),
            ("library", "junit", DependencyScope::Test)
        );
        assert_eq!(
            (deps[1].kind.as_str(), deps[1].target.as_str(), deps[1].scope),
            ("module", "lib", DependencyScope::Compile)
        );
        let bad = |change: fn(&mut StructureContribution)| {
            let mut s = ok.clone();
            change(&mut s);
            matches!(checked(s, jdks), Err(HostError::Invalid(_)))
        };
        assert!(bad(|s| s.source_roots.push("../elsewhere".into())));
        assert!(bad(|s| s.test_roots.push("/abs".into())));
        assert!(bad(|s| s.excluded.push(".".into())));
        assert!(bad(|s| s.libraries.push(s.libraries[0].clone())));
        assert!(bad(|s| s.libraries[0].scope = "shaded".into()));
        assert!(bad(|s| s.modules[0].jdk = Some("/usr/lib/jvm/other".into())));
        assert!(bad(|s| s.modules[0].dependencies[0].target = "hamcrest".into()));
        assert!(bad(|s| s.modules[0].dependencies[0].kind = "sdk".into()));
        assert!(bad(|s| s.modules[0].dependencies[1].target = "../other".into()));
        assert!(bad(|s| s.modules[0].dependencies[1].scope = "shaded".into()));
        // No JDK named: the list isn't asked for.
        let mut no_jdk = ok;
        no_jdk.modules[0].jdk = None;
        assert!(checked(no_jdk, || Err(HostError::Failed("not asked".into()))).is_ok());
    }
}
