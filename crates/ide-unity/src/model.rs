//! Read-only model of a Unity project: editor version, installed packages, assembly
//! definitions and their references, and diagnostics about the assembly graph.
//!
//! Only `Assets` and `Packages` are walked. Generated folders such as `Library/PackageCache`
//! are deliberately skipped, as are symlinks.

use crate::meta_path;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_vfs::ExcludeMatcher;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};

pub const LOCKFILE: &str = "Packages/packages-lock.json";
pub const MANIFEST: &str = "Packages/manifest.json";
const FILE_LIMIT: u64 = 4 * 1024 * 1024;
const META_LIMIT: u64 = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityPackageSource {
    /// `Packages/packages-lock.json`, the resolved dependency graph Unity wrote.
    Lockfile,
    /// `Packages/manifest.json`, used when the lock file is absent or unreadable.
    Manifest,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityResolvedPackage {
    pub name: String,
    pub version: String,
    /// Lock-file source (`registry`, `git`, `embedded`, `builtin`, ...), when known.
    pub source: Option<String>,
    /// Lock-file dependency depth, when known.
    pub depth: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UnityReferenceKind {
    Guid,
    Name,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityAssemblyReference {
    /// The value as written in the `.asmdef` or `.asmref`: a name or `GUID:<32 hex>`.
    pub reference: String,
    pub kind: UnityReferenceKind,
    /// Whether a matching `.asmdef` or `.asmref` was found in the project.
    pub resolved: bool,
    /// Root-relative path of the resolved file, with `/` separators.
    pub path: Option<String>,
    /// Assembly name of the resolved target (through a `.asmref`, its referenced assembly).
    pub assembly: Option<String>,
    /// GUID from the resolved file's `.meta`, when it has one.
    pub guid: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityAssembly {
    pub name: String,
    pub root_namespace: Option<String>,
    pub path: String,
    pub guid: Option<String>,
    pub references: Vec<UnityAssemblyReference>,
    pub include_platforms: Vec<String>,
    pub exclude_platforms: Vec<String>,
    pub auto_referenced: bool,
}

/// A `.asmref` file, which places its folder's scripts in the assembly it references.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityAssemblyRef {
    pub path: String,
    pub guid: Option<String>,
    pub reference: UnityAssemblyReference,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UnityDiagnostic {
    MissingMeta { path: String },
    InvalidMeta { path: String, message: String },
    InvalidDefinition { path: String, message: String },
    UnresolvedReference { path: String, reference: String },
    DuplicateAssemblyName { name: String, paths: Vec<String> },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UnityProjectModel {
    pub editor_version: Option<String>,
    pub package_source: Option<UnityPackageSource>,
    pub packages: Vec<UnityResolvedPackage>,
    pub assemblies: Vec<UnityAssembly>,
    pub asmrefs: Vec<UnityAssemblyRef>,
    pub diagnostics: Vec<UnityDiagnostic>,
}

/// The parsed fields of a `.asmdef` file, before GUID and name references are resolved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedAsmdef {
    pub name: String,
    pub root_namespace: Option<String>,
    pub references: Vec<String>,
    pub include_platforms: Vec<String>,
    pub exclude_platforms: Vec<String>,
    pub auto_referenced: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AsmdefFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    root_namespace: Option<String>,
    #[serde(default)]
    references: Option<Vec<String>>,
    #[serde(default)]
    include_platforms: Option<Vec<String>>,
    #[serde(default)]
    exclude_platforms: Option<Vec<String>>,
    #[serde(default = "auto_referenced_default")]
    auto_referenced: bool,
}

fn auto_referenced_default() -> bool {
    true
}

#[derive(Deserialize, Default)]
struct AsmrefFile {
    #[serde(default)]
    reference: Option<String>,
}

fn json_text(text: &str) -> String {
    ide_core::jsonc::strip(text.trim_start_matches('\u{feff}'))
}

impl UnityProjectModel {
    /// The first assembly defined with `name`, matching Unity's case-insensitive lookup.
    pub fn assembly_by_name(&self, name: &str) -> Option<&UnityAssembly> {
        let name = name.trim();
        self.assemblies.iter().find(|assembly| assembly.name.eq_ignore_ascii_case(name))
    }

    /// Every assembly whose name matches `name` case-insensitively.
    pub fn assemblies_named(&self, name: &str) -> Vec<&UnityAssembly> {
        let name = name.trim();
        self.assemblies.iter().filter(|assembly| assembly.name.eq_ignore_ascii_case(name)).collect()
    }

    pub fn assembly_by_guid(&self, guid: &str) -> Option<&UnityAssembly> {
        let guid = guid.trim();
        self.assemblies.iter().find(|assembly| assembly.guid.as_deref().is_some_and(|g| g.eq_ignore_ascii_case(guid)))
    }

    pub fn asmref_by_guid(&self, guid: &str) -> Option<&UnityAssemblyRef> {
        let guid = guid.trim();
        self.asmrefs.iter().find(|asmref| asmref.guid.as_deref().is_some_and(|g| g.eq_ignore_ascii_case(guid)))
    }
}

/// Parses a `.asmdef` file. Comments and trailing commas, which Unity accepts, are tolerated.
pub fn parse_asmdef(text: &str) -> Result<ParsedAsmdef, String> {
    let file: AsmdefFile = serde_json::from_str(&json_text(text)).map_err(|e| e.to_string())?;
    let name = file.name.unwrap_or_default().trim().to_owned();
    if name.is_empty() {
        return Err("missing assembly name".into());
    }
    Ok(ParsedAsmdef {
        name,
        root_namespace: file.root_namespace.filter(|value| !value.trim().is_empty()),
        references: file.references.unwrap_or_default(),
        include_platforms: file.include_platforms.unwrap_or_default(),
        exclude_platforms: file.exclude_platforms.unwrap_or_default(),
        auto_referenced: file.auto_referenced,
    })
}

/// Parses a `.asmref` file's target reference.
pub fn parse_asmref(text: &str) -> Result<String, String> {
    let file: AsmrefFile = serde_json::from_str(&json_text(text)).map_err(|e| e.to_string())?;
    let reference = file.reference.unwrap_or_default().trim().to_owned();
    if reference.is_empty() {
        return Err("missing assembly reference".into());
    }
    Ok(reference)
}

/// The GUID from a Unity `.meta` file, normalized to lowercase hex.
pub fn parse_meta_guid(text: &str) -> Option<String> {
    text.trim_start_matches('\u{feff}').lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        if key.trim_end() != "guid" {
            return None;
        }
        let value = value.trim();
        is_guid(value).then(|| value.to_ascii_lowercase())
    })
}

fn is_guid(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Resolves installed packages from the lock file, falling back to the manifest.
pub fn parse_installed_packages(
    lockfile: Option<&str>,
    manifest: Option<&str>,
) -> (Option<UnityPackageSource>, Vec<UnityResolvedPackage>) {
    if let Some(packages) = lockfile.and_then(parse_lockfile) {
        return (Some(UnityPackageSource::Lockfile), packages);
    }
    if let Some(packages) = manifest.and_then(parse_manifest) {
        return (Some(UnityPackageSource::Manifest), packages);
    }
    (None, Vec::new())
}

fn parse_json_object(text: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    match serde_json::from_str::<serde_json::Value>(text.trim_start_matches('\u{feff}')).ok()? {
        serde_json::Value::Object(object) => Some(object),
        _ => None,
    }
}

fn parse_lockfile(text: &str) -> Option<Vec<UnityResolvedPackage>> {
    let json = parse_json_object(text)?;
    let dependencies = json.get("dependencies")?.as_object()?;
    let mut packages = Vec::with_capacity(dependencies.len());
    for (name, entry) in dependencies {
        if name.trim().is_empty() {
            return None;
        }
        let entry = entry.as_object()?;
        let version = entry.get("version")?.as_str()?.trim();
        if version.is_empty() {
            return None;
        }
        let source = entry
            .get("source")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let depth = entry.get("depth").and_then(serde_json::Value::as_u64).and_then(|depth| u32::try_from(depth).ok());
        packages.push(UnityResolvedPackage { name: name.clone(), version: version.to_owned(), source, depth });
    }
    packages.sort_by(|a, b| a.name.cmp(&b.name));
    Some(packages)
}

fn parse_manifest(text: &str) -> Option<Vec<UnityResolvedPackage>> {
    let json = parse_json_object(text)?;
    let dependencies = json.get("dependencies")?.as_object()?;
    let mut packages = dependencies
        .iter()
        .filter_map(|(name, value)| {
            let version = value.as_str()?.trim();
            if name.trim().is_empty() || version.is_empty() {
                return None;
            }
            Some(UnityResolvedPackage { name: name.clone(), version: version.to_owned(), source: None, depth: None })
        })
        .collect::<Vec<_>>();
    packages.sort_by(|a, b| a.name.cmp(&b.name));
    Some(packages)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AssemblyFileKind {
    Definition,
    Reference,
}

struct ScannedFile {
    abs: PathBuf,
    rel: String,
    kind: AssemblyFileKind,
}

struct PendingAssembly {
    path: String,
    guid: Option<String>,
    parsed: ParsedAsmdef,
}

struct PendingAsmref {
    path: String,
    guid: Option<String>,
    reference: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Assembly(usize),
    Asmref(usize),
}

fn read_limited(path: &Path, limit: u64) -> std::io::Result<String> {
    if !path.symlink_metadata()?.is_file() {
        return Err(std::io::Error::other("expected a regular file"));
    }
    let mut text = String::new();
    std::fs::File::open(path)?.take(limit + 1).read_to_string(&mut text)?;
    if text.len() as u64 > limit { Err(std::io::Error::other("file is too large")) } else { Ok(text) }
}

fn packages(root: &Path) -> (Option<UnityPackageSource>, Vec<UnityResolvedPackage>) {
    if root.join("Packages").is_symlink() {
        return (None, Vec::new());
    }
    let lockfile = read_limited(&root.join(LOCKFILE), FILE_LIMIT).ok();
    let manifest = read_limited(&root.join(MANIFEST), FILE_LIMIT).ok();
    parse_installed_packages(lockfile.as_deref(), manifest.as_deref())
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

const MAX_ENTRIES: usize = 1_000_000;
const MAX_FILES: usize = 4096;
const MAX_REFERENCES: usize = 32_768;

fn limit_error() -> IdeError {
    IdeError::invalid("Unity project model exceeds the scan limit. Exclude unused folders and refresh.")
}

fn check_cancel(cancel: &CancellationToken) -> IdeResult<()> {
    if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { Ok(()) }
}

fn scan_files(root: &Path, excludes: &[String], cancel: &CancellationToken) -> IdeResult<Vec<ScannedFile>> {
    let mut files = Vec::new();
    let matcher = ExcludeMatcher::new(excludes);
    let base = root.to_owned();
    let mut walker = ignore::WalkBuilder::new(root);
    walker.require_git(ide_core::ignored::inside_git_repo(root)).follow_links(false).filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy();
        if entry.depth() == 1 && !matches!(name.as_ref(), "Assets" | "Packages") {
            return false;
        }
        !name.starts_with('.')
            && !name.ends_with('~')
            && !name.eq_ignore_ascii_case("cvs")
            && !matcher.is_match(entry.path().strip_prefix(&base).unwrap_or(entry.path()))
    });
    for (i, entry) in walker.build().enumerate() {
        check_cancel(cancel)?;
        let Ok(entry) = entry else { continue };
        if i >= MAX_ENTRIES || entry.depth() > 96 {
            return Err(limit_error());
        }
        if !entry.file_type().is_some_and(|ty| ty.is_file()) {
            continue;
        }
        let Some(ext) = entry.path().extension() else { continue };
        let kind = if ext.eq_ignore_ascii_case("asmdef") {
            AssemblyFileKind::Definition
        } else if ext.eq_ignore_ascii_case("asmref") {
            AssemblyFileKind::Reference
        } else {
            continue;
        };
        if files.len() >= MAX_FILES {
            return Err(limit_error());
        }
        let abs = entry.into_path();
        files.push(ScannedFile { rel: relative(root, &abs), abs, kind });
    }
    files.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(files)
}

fn split_reference(raw: &str) -> (UnityReferenceKind, &str) {
    let trimmed = raw.trim();
    if trimmed.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("GUID:")) {
        (UnityReferenceKind::Guid, trimmed[5..].trim())
    } else {
        (UnityReferenceKind::Name, trimmed)
    }
}

fn lookup(
    raw: &str,
    by_guid: &HashMap<String, Target>,
    by_name: &HashMap<String, usize>,
) -> (UnityReferenceKind, Option<Target>) {
    let (kind, value) = split_reference(raw);
    let target = match kind {
        UnityReferenceKind::Guid => by_guid.get(&value.to_ascii_lowercase()).copied(),
        UnityReferenceKind::Name if value.is_empty() => None,
        UnityReferenceKind::Name => by_name.get(&value.to_ascii_lowercase()).copied().map(Target::Assembly),
    };
    (kind, target)
}

fn assembly_of(
    target: Target,
    by_guid: &HashMap<String, Target>,
    by_name: &HashMap<String, usize>,
    assemblies: &[PendingAssembly],
    asmrefs: &[PendingAsmref],
    depth: usize,
) -> Option<String> {
    match target {
        Target::Assembly(index) => Some(assemblies[index].parsed.name.clone()),
        Target::Asmref(_) if depth >= 8 => None,
        Target::Asmref(index) => {
            let (_, next) = lookup(&asmrefs[index].reference, by_guid, by_name);
            next.and_then(|next| assembly_of(next, by_guid, by_name, assemblies, asmrefs, depth + 1))
        }
    }
}

fn resolve_reference(
    raw: &str,
    by_guid: &HashMap<String, Target>,
    by_name: &HashMap<String, usize>,
    assemblies: &[PendingAssembly],
    asmrefs: &[PendingAsmref],
) -> (UnityAssemblyReference, bool) {
    let (kind, target) = lookup(raw, by_guid, by_name);
    match target {
        Some(target) => {
            let (path, guid) = match target {
                Target::Assembly(index) => (assemblies[index].path.clone(), assemblies[index].guid.clone()),
                Target::Asmref(index) => (asmrefs[index].path.clone(), asmrefs[index].guid.clone()),
            };
            let assembly = assembly_of(target, by_guid, by_name, assemblies, asmrefs, 0);
            let resolved = assembly.is_some();
            (
                UnityAssemblyReference { reference: raw.to_owned(), kind, resolved, path: Some(path), assembly, guid },
                resolved,
            )
        }
        None => (
            UnityAssemblyReference {
                reference: raw.to_owned(),
                kind,
                resolved: false,
                path: None,
                assembly: None,
                guid: None,
            },
            false,
        ),
    }
}

/// Reads the assembly graph on a blocking worker, applying the project's file exclusions.
pub fn load(root: &Path, excludes: &[String], cancel: &CancellationToken) -> IdeResult<UnityProjectModel> {
    check_cancel(cancel)?;
    if !crate::is_project(root) {
        return Err(IdeError::invalid("This is not a Unity project"));
    }
    let editor_version = if root.join("ProjectSettings").is_symlink() || root.join(crate::VERSION_FILE).is_symlink() {
        None
    } else {
        crate::read_editor_version(root)
    };
    let (package_source, packages) = packages(root);

    let mut diagnostics = Vec::new();
    let mut assemblies: Vec<PendingAssembly> = Vec::new();
    let mut asmrefs: Vec<PendingAsmref> = Vec::new();

    let mut bytes_left = 32 * 1024 * 1024;
    let mut references_left = MAX_REFERENCES;
    for file in scan_files(root, excludes, cancel)? {
        check_cancel(cancel)?;
        let meta = meta_path(&file.abs);
        let guid = match read_limited(&meta, META_LIMIT) {
            Ok(text) => match parse_meta_guid(&text) {
                Some(guid) => Some(guid),
                None => {
                    diagnostics.push(UnityDiagnostic::InvalidMeta {
                        path: file.rel.clone(),
                        message: "missing or invalid guid".into(),
                    });
                    None
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                diagnostics.push(UnityDiagnostic::MissingMeta { path: file.rel.clone() });
                None
            }
            Err(error) => {
                diagnostics.push(UnityDiagnostic::InvalidMeta { path: file.rel.clone(), message: error.to_string() });
                None
            }
        };
        let text = match read_limited(&file.abs, FILE_LIMIT) {
            Ok(text) => text,
            Err(error) => {
                diagnostics
                    .push(UnityDiagnostic::InvalidDefinition { path: file.rel.clone(), message: error.to_string() });
                continue;
            }
        };
        if text.len() > bytes_left {
            return Err(limit_error());
        }
        bytes_left -= text.len();
        match file.kind {
            AssemblyFileKind::Definition => match parse_asmdef(&text) {
                Ok(parsed) => {
                    if parsed.name.len() > 512 || parsed.references.len() > references_left {
                        return Err(limit_error());
                    }
                    references_left -= parsed.references.len();
                    assemblies.push(PendingAssembly { path: file.rel, guid, parsed });
                }
                Err(message) => diagnostics.push(UnityDiagnostic::InvalidDefinition { path: file.rel, message }),
            },
            AssemblyFileKind::Reference => match parse_asmref(&text) {
                Ok(reference) => asmrefs.push(PendingAsmref { path: file.rel, guid, reference }),
                Err(message) => diagnostics.push(UnityDiagnostic::InvalidDefinition { path: file.rel, message }),
            },
        }
    }

    let mut by_guid: HashMap<String, Target> = HashMap::new();
    let mut by_name: HashMap<String, usize> = HashMap::new();
    for (index, assembly) in assemblies.iter().enumerate() {
        if let Some(guid) = &assembly.guid {
            by_guid.entry(guid.clone()).or_insert(Target::Assembly(index));
        }
        by_name.entry(assembly.parsed.name.to_ascii_lowercase()).or_insert(index);
    }
    for (index, asmref) in asmrefs.iter().enumerate() {
        if let Some(guid) = &asmref.guid {
            by_guid.entry(guid.clone()).or_insert(Target::Asmref(index));
        }
    }

    let mut resolved_assemblies = Vec::with_capacity(assemblies.len());
    for assembly in &assemblies {
        check_cancel(cancel)?;
        let references = assembly
            .parsed
            .references
            .iter()
            .map(|raw| {
                let (reference, resolved) = resolve_reference(raw, &by_guid, &by_name, &assemblies, &asmrefs);
                if !resolved {
                    diagnostics.push(UnityDiagnostic::UnresolvedReference {
                        path: assembly.path.clone(),
                        reference: raw.clone(),
                    });
                }
                reference
            })
            .collect();
        resolved_assemblies.push(UnityAssembly {
            name: assembly.parsed.name.clone(),
            root_namespace: assembly.parsed.root_namespace.clone(),
            path: assembly.path.clone(),
            guid: assembly.guid.clone(),
            references,
            include_platforms: assembly.parsed.include_platforms.clone(),
            exclude_platforms: assembly.parsed.exclude_platforms.clone(),
            auto_referenced: assembly.parsed.auto_referenced,
        });
    }

    let mut resolved_asmrefs = Vec::with_capacity(asmrefs.len());
    for asmref in &asmrefs {
        check_cancel(cancel)?;
        let (reference, resolved) = resolve_reference(&asmref.reference, &by_guid, &by_name, &assemblies, &asmrefs);
        if !resolved {
            diagnostics.push(UnityDiagnostic::UnresolvedReference {
                path: asmref.path.clone(),
                reference: asmref.reference.clone(),
            });
        }
        resolved_asmrefs.push(UnityAssemblyRef { path: asmref.path.clone(), guid: asmref.guid.clone(), reference });
    }

    let mut by_name_paths: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
    for assembly in &assemblies {
        by_name_paths
            .entry(assembly.parsed.name.to_ascii_lowercase())
            .or_default()
            .push((assembly.parsed.name.clone(), assembly.path.clone()));
    }
    for group in by_name_paths.values().filter(|group| group.len() > 1) {
        diagnostics.push(UnityDiagnostic::DuplicateAssemblyName {
            name: group[0].0.clone(),
            paths: group.iter().map(|(_, path)| path.clone()).collect(),
        });
    }

    Ok(UnityProjectModel {
        editor_version,
        package_source,
        packages,
        assemblies: resolved_assemblies,
        asmrefs: resolved_asmrefs,
        diagnostics,
    })
}

#[cfg(test)]
mod tests;
