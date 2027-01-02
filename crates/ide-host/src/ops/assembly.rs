//! Browsing .NET assemblies (dotPeek's Assembly Explorer, #8836): the types of a `.dll` / `.exe`,
//! a type's members, and the type decompiled to C# or IL, all from `ilspycmd` (ILSpy's command
//! line, installed as a `dotnet tool`). Go to Definition into library symbols stays with Roslyn's
//! own decompiled files (A1); this is the way in from the assembly itself.
//!
//! Type lists are kept per assembly path and modification stamp; decompiled files are written to
//! a cache folder named after the same stamp, so a rebuilt assembly gets new files and an
//! unchanged one is decompiled once.

use crate::Host;
use crate::ops::blocking;
use ide_command::command;
use ide_core::cli_process::{CliTool, Decoding};
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, RequestId};
use parking_lot::Mutex;
use serde::Serialize;
use specta::Type;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, UNIX_EPOCH};

/// The tool's name in the registry.
pub const TOOL: &str = "ilspycmd";
/// A large framework assembly decompiles a big type in seconds; this only stops a hung run.
const TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TypeKind {
    Class,
    Interface,
    Struct,
    Delegate,
    Enum,
}

/// A type an assembly defines, or forwards to another assembly.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyType {
    /// Metadata name: namespace, `` `arity `` for generics, `+` before a nested type's name
    /// (`Ns.Box`1+Inner`).
    pub name: String,
    /// `None` for a forwarded type, whose kind only its own assembly knows.
    pub kind: Option<TypeKind>,
    /// The assembly a forwarded type lives in (`System.Private.CoreLib`).
    pub forwarded_to: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MemberKind {
    Field,
    Constructor,
    Method,
    Property,
    Event,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyMember {
    /// The metadata name; constructors are `.ctor` / `.cctor`.
    pub name: String,
    pub kind: MemberKind,
}

/// A decompiled file and the line (0-based) of the type or member asked for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DecompiledType {
    pub path: IpcPath,
    pub line: u32,
}

/// Whether `path` is a PE file with a CLI header, i.e. a .NET assembly (not a native DLL).
pub fn is_assembly(path: &Path) -> bool {
    let mut head = Vec::with_capacity(4096);
    std::fs::File::open(path).and_then(|f| f.take(4096).read_to_end(&mut head)).is_ok() && has_cli_header(&head)
}

fn has_cli_header(b: &[u8]) -> bool {
    let u16_at = |at: usize| b.get(at..at + 2).map(|s| u16::from_le_bytes([s[0], s[1]]));
    let u32_at = |at: usize| b.get(at..at + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    if b.get(..2) != Some(b"MZ") {
        return false;
    }
    let Some(pe) = u32_at(0x3c).map(|v| v as usize) else { return false };
    if b.get(pe..pe + 4) != Some(b"PE\0\0") {
        return false;
    }
    let optional = pe + 24;
    // The data directories follow the standard and Windows fields, longer in PE32+.
    let dirs = match u16_at(optional) {
        Some(0x10b) => optional + 96,
        Some(0x20b) => optional + 112,
        _ => return false,
    };
    let count = u32_at(optional + if dirs - optional == 96 { 92 } else { 108 }).unwrap_or(0);
    // Entry 14 is the CLI (COM descriptor) header.
    count > 14 && u32_at(dirs + 14 * 8).is_some_and(|rva| rva != 0)
}

/// Path, modification time and length: what a cached answer for an assembly is valid for.
type Stamp = (PathBuf, u128, u64);

fn stamp(path: &Path) -> IdeResult<Stamp> {
    let meta = std::fs::metadata(path).map_err(|e| IdeError::not_found(format!("{}: {e}", path.display())))?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
    Ok((path.to_path_buf(), modified, meta.len()))
}

static TYPES: LazyLock<Mutex<HashMap<Stamp, Arc<Vec<AssemblyType>>>>> = LazyLock::new(Mutex::default);

fn not_assembly(path: &Path) -> IdeError {
    let name = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
    IdeError::invalid(format!("{name} is not a .NET assembly"))
}

fn run(program: &Path, args: &[&str], assembly: &Path, cancel: &CancellationToken) -> IdeResult<String> {
    let mut cmd = Command::new(program);
    cmd.args(args).arg(assembly).env("DOTNET_NOLOGO", "1");
    let out = CliTool::new("ILSpy", Decoding::Utf8Lossy).run(cmd, TIMEOUT, Some(cancel))?;
    if out.success {
        return Ok(out.stdout);
    }
    // ILSpy prints a stack trace; its first line names the problem.
    let text = if out.stderr.trim().is_empty() { &out.stdout } else { &out.stderr };
    let first = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("ILSpy failed");
    Err(IdeError::internal(format!("ILSpy: {first}")))
}

/// The types `assembly` defines and forwards, sorted by name.
pub fn list_types(program: &Path, assembly: &Path, cancel: &CancellationToken) -> IdeResult<Arc<Vec<AssemblyType>>> {
    let key = stamp(assembly)?;
    if let Some(types) = TYPES.lock().get(&key) {
        return Ok(types.clone());
    }
    if !is_assembly(assembly) {
        return Err(not_assembly(assembly));
    }
    let mut types = parse_type_list(&run(program, &["-l", "cisde"], assembly, cancel)?);
    let exported = run(program, &["--dump-table", "ExportedType"], assembly, cancel)?;
    let forwards = parse_forwards(&exported);
    if !forwards.is_empty() {
        let refs = parse_assembly_refs(&run(program, &["--dump-table", "AssemblyRef"], assembly, cancel)?);
        types.extend(forwards.into_iter().map(|(name, token)| AssemblyType {
            name,
            kind: None,
            forwarded_to: Some(refs.get(&token).cloned().unwrap_or_default()),
        }));
    }
    types.sort_by(|a, b| a.name.cmp(&b.name));
    let types = Arc::new(types);
    TYPES.lock().insert(key, types.clone());
    Ok(types)
}

/// `ilspycmd -l cisde`: `<Kind> <metadata name>` per line, without the `<Module>` pseudo type.
fn parse_type_list(out: &str) -> Vec<AssemblyType> {
    out.lines()
        .filter_map(|line| {
            let (kind, name) = line.trim().split_once(' ')?;
            let kind = match kind {
                "Class" => TypeKind::Class,
                "Interface" => TypeKind::Interface,
                "Struct" => TypeKind::Struct,
                "Delegate" => TypeKind::Delegate,
                "Enum" => TypeKind::Enum,
                _ => return None,
            };
            (name != "<Module>").then(|| AssemblyType { name: name.to_owned(), kind: Some(kind), forwarded_to: None })
        })
        .collect()
}

/// Rows of an `ilspycmd --dump-table` table, split on whitespace, without the two header lines.
fn table_rows(out: &str) -> impl Iterator<Item = Vec<&str>> {
    out.lines().skip(2).map(|l| l.split_whitespace().collect::<Vec<_>>()).filter(|c| c.len() > 2)
}

/// Top-level forwarded types of the ExportedType table (`RID Token Attributes Name Namespace
/// Implementation IsForwarder`; the namespace column is empty for the global namespace) and the
/// AssemblyRef token each forwards to. Nested forwarded types go with their parent.
fn parse_forwards(out: &str) -> Vec<(String, String)> {
    table_rows(out)
        .filter_map(|c| {
            let (implementation, forwarder) = (c[c.len() - 2], c[c.len() - 1]);
            if forwarder != "true" || !implementation.starts_with("0x23") {
                return None;
            }
            let name = match c.len() {
                7 => format!("{}.{}", c[4], c[3]),
                6 => c[3].to_owned(),
                _ => return None,
            };
            Some((name, implementation.to_owned()))
        })
        .collect()
}

/// AssemblyRef token → name (`RID Token Version Flags PublicKeyOrToken Name [Culture] HashValue`).
fn parse_assembly_refs(out: &str) -> HashMap<String, String> {
    table_rows(out).filter(|c| c.len() >= 7).map(|c| (c[1].to_owned(), c[5].to_owned())).collect()
}

/// The top-level type that holds `name` (`Ns.Outer`1+Inner` → `Ns.Outer`1`); ILSpy decompiles
/// nested types as part of it.
fn top_level(name: &str) -> &str {
    name.split('+').next().unwrap_or(name)
}

/// The cache folder of one assembly stamp under `root`.
fn cache_dir(root: &Path, key: &Stamp) -> PathBuf {
    let mut hasher = blake3::Hasher::new();
    hasher.update(key.0.to_string_lossy().as_bytes());
    hasher.update(&key.1.to_le_bytes());
    hasher.update(&key.2.to_le_bytes());
    let stem = key.0.file_stem().map_or_else(String::new, |s| s.to_string_lossy().into_owned());
    root.join(format!("{stem}-{}", &hasher.finalize().to_hex()[..16]))
}

/// `type_name`'s top-level type decompiled to C# (`il`: IL) in a file under `cache_root`, written
/// once per assembly stamp.
fn decompiled_file(
    program: &Path,
    assembly: &Path,
    type_name: &str,
    il: bool,
    cache_root: &Path,
    cancel: &CancellationToken,
) -> IdeResult<PathBuf> {
    let key = stamp(assembly)?;
    if !is_assembly(assembly) {
        return Err(not_assembly(assembly));
    }
    let top = top_level(type_name);
    // A folder per type holding `<Name>.cs` (or `.il`), like Roslyn's decompiled sources (A1), so
    // the tab reads `Box.cs`. `/` and `\` can't appear in a metadata name; anything else a file
    // system rejects is rare.
    let dir = cache_dir(cache_root, &key).join(top.replace(['<', '>', ':', '"', '|', '?', '*'], "_"));
    let file = dir.join(format!("{}.{}", simple_name(top), if il { "il" } else { "cs" }));
    if file.is_file() {
        return Ok(file);
    }
    let mut args = vec!["-t", top];
    if il {
        args.insert(0, "--ilcode");
    }
    let text = run(program, &args, assembly, cancel)?;
    std::fs::create_dir_all(&dir)?;
    // A second request for the same type may be writing too: each renames its own whole file.
    let tmp = tempfile::NamedTempFile::new_in(&dir)?;
    std::fs::write(tmp.path(), text)?;
    ide_core::replace::persist(tmp, &file).map_err(|e| IdeError::internal(format!("{}: {e}", file.display())))?;
    Ok(file)
}

/// The members `type_name` declares, from its IL, in declaration order. Property and event
/// accessors are left out (the property or event stands for them), as are compiler-generated
/// fields.
pub fn list_members(
    program: &Path,
    assembly: &Path,
    type_name: &str,
    cache_root: &Path,
    cancel: &CancellationToken,
) -> IdeResult<Vec<AssemblyMember>> {
    let file = decompiled_file(program, assembly, type_name, true, cache_root, cancel)?;
    let il = std::fs::read_to_string(&file)?;
    let body = type_body(&il, type_name).ok_or_else(|| IdeError::not_found(format!("{type_name} is not in the IL")))?;
    Ok(parse_members(&il, body))
}

/// The line of `type_name`'s `.class` header in IL and its nesting depth (tabs before members).
fn type_body(il: &str, type_name: &str) -> Option<(usize, usize)> {
    let lines: Vec<&str> = il.lines().collect();
    let mut from = 0;
    let mut found = None;
    for (depth, segment) in type_name.split('+').enumerate() {
        // The top-level header names the full metadata name, a nested one only its own name.
        let wanted = if depth == 0 { segment } else { segment.split('`').next().unwrap_or(segment) };
        let at = (from..lines.len()).find(|&i| {
            let line = lines[i];
            indent(line) == depth && line.trim_start().starts_with(".class ") && declares(line, wanted)
        })?;
        found = Some((at, depth + 1));
        from = at + 1;
    }
    found
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start_matches('\t').len()
}

/// Whether the `.class` header names `name` (followed by its generic parameters or nothing).
fn declares(line: &str, name: &str) -> bool {
    line.match_indices(name).any(|(at, _)| {
        line[..at].ends_with(' ')
            && matches!(line[at + name.len()..].chars().next(), None | Some('<') | Some(' ') | Some('\r'))
    })
}

fn parse_members(il: &str, (header, depth): (usize, usize)) -> Vec<AssemblyMember> {
    let mut members = Vec::new();
    for line in il.lines().skip(header + 1) {
        // The class ends at the first line back at (or above) its own depth that closes it.
        if indent(line) < depth && !line.trim().is_empty() && line.trim_start().starts_with('}') {
            break;
        }
        if indent(line) != depth {
            continue;
        }
        let text = line.trim();
        let unquote = |s: &str| s.trim_matches('\'').to_owned();
        if let Some(rest) = text.strip_prefix(".field ") {
            let decl = rest.split(" = ").next().unwrap_or(rest);
            let name = unquote(decl.split_whitespace().last().unwrap_or(""));
            if !name.starts_with('<') && name != "value__" && !name.is_empty() {
                members.push(AssemblyMember { name, kind: MemberKind::Field });
            }
        } else if let Some(rest) = text.strip_prefix(".property ") {
            let before = rest.split('(').next().unwrap_or(rest);
            let name = unquote(before.split_whitespace().last().unwrap_or(""));
            members.push(AssemblyMember { name, kind: MemberKind::Property });
        } else if let Some(rest) = text.strip_prefix(".event ") {
            members.push(AssemblyMember {
                name: unquote(rest.split_whitespace().last().unwrap_or("")),
                kind: MemberKind::Event,
            });
        } else if let Some(rest) = text.strip_prefix("} // end of method ") {
            let name = rest.rsplit("::").next().unwrap_or(rest).to_owned();
            let kind = if name == ".ctor" || name == ".cctor" { MemberKind::Constructor } else { MemberKind::Method };
            members.push(AssemblyMember { name, kind });
        }
    }
    // Accessors: `get_X` / `set_X` of a property X, `add_X` / `remove_X` / `raise_X` of an event,
    // and the field a field-like event X keeps its handlers in, also named X.
    let accessor = |m: &AssemblyMember| {
        m.kind == MemberKind::Field && members.iter().any(|e| e.kind == MemberKind::Event && e.name == m.name)
            || m.kind == MemberKind::Method
                && members.iter().any(|p| match p.kind {
                    MemberKind::Property => {
                        ["get_", "set_"].iter().any(|pre| m.name.strip_prefix(pre) == Some(&p.name))
                    }
                    MemberKind::Event => {
                        ["add_", "remove_", "raise_"].iter().any(|pre| m.name.strip_prefix(pre) == Some(&p.name))
                    }
                    _ => false,
                })
    };
    let keep: Vec<bool> = members.iter().map(|m| !accessor(m)).collect();
    members.into_iter().zip(keep).filter_map(|(m, k)| k.then_some(m)).collect()
}

/// `type_name` (and `member` of it) decompiled to C# (`il`: IL) in a cache file, and the line
/// that declares it.
pub fn decompile(
    program: &Path,
    assembly: &Path,
    type_name: &str,
    member: Option<&str>,
    il: bool,
    cache_root: &Path,
    cancel: &CancellationToken,
) -> IdeResult<DecompiledType> {
    let file = decompiled_file(program, assembly, type_name, il, cache_root, cancel)?;
    let text = std::fs::read_to_string(&file)?;
    let line = if il { il_line(&text, type_name, member) } else { csharp_line(&text, type_name, member) };
    Ok(DecompiledType { path: IpcPath(file), line: line.unwrap_or(0) as u32 })
}

/// A type's C# name: no namespace, no arity (`Ns.Box`1` → `Box`).
fn simple_name(segment: &str) -> &str {
    let name = segment.rsplit('.').next().unwrap_or(segment);
    name.split('`').next().unwrap_or(name)
}

/// The first line at or after `from` where `name` stands as a declared name: a whole word,
/// followed by what follows a declared name (parameters, type parameters, a body, a value or the
/// end of the line). With `depth`, only lines indented by that many tabs (ILSpy indents a type's
/// members one tab inside it), up to the end of the enclosing type.
fn declaration_line(lines: &[&str], from: usize, name: &str, prefix: &str, depth: Option<usize>) -> Option<usize> {
    for (i, raw) in lines.iter().enumerate().skip(from) {
        let line = raw.trim_start();
        if let Some(depth) = depth {
            if depth > 0 && indent(raw) < depth && line.starts_with('}') {
                return None;
            }
            if indent(raw) != depth {
                continue;
            }
        }
        if line.starts_with("//") || line.starts_with('[') || !line.contains(prefix) {
            continue;
        }
        let declared = line.match_indices(name).any(|(at, _)| {
            let before = line[..at].chars().next_back();
            let after = line[at + name.len()..].trim_start().chars().next();
            !before.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '.')
                && matches!(after, None | Some('(' | '<' | '{' | ';' | '=' | ',' | ':' | '\r'))
        });
        if declared {
            return Some(i);
        }
    }
    None
}

const CS_TYPE_KEYWORDS: [&str; 5] = ["class ", "struct ", "interface ", "enum ", "delegate "];

fn csharp_line(text: &str, type_name: &str, member: Option<&str>) -> Option<usize> {
    let lines: Vec<&str> = text.lines().collect();
    let mut at = 0;
    // The top-level type wherever its namespace puts it, then each nested one a tab further in.
    let mut depth = None;
    for segment in type_name.split('+') {
        let name = simple_name(segment);
        at = CS_TYPE_KEYWORDS.iter().filter_map(|k| declaration_line(&lines, at, name, k, depth)).min()?;
        depth = Some(indent(lines[at]) + 1);
    }
    let Some(member) = member else { return Some(at) };
    let name = match member {
        ".ctor" | ".cctor" => simple_name(type_name.rsplit('+').next().unwrap_or(type_name)),
        // An explicit interface implementation is named `Ns.IFoo.Bar` in metadata.
        m => m.rsplit('.').next().unwrap_or(m),
    };
    declaration_line(&lines, at + 1, name, "", depth).or(Some(at))
}

fn il_line(text: &str, type_name: &str, member: Option<&str>) -> Option<usize> {
    let (header, depth) = type_body(text, type_name)?;
    let Some(member) = member else { return Some(header) };
    let lines: Vec<&str> = text.lines().collect();
    let quoted = format!("'{member}'");
    let named = |line: &str| line.contains(&quoted) || declaration_line(&[line], 0, member, "", None).is_some();
    // A `.method` header names the method on its next line.
    let at = (header + 1..lines.len()).find(|&i| {
        let line = lines[i].trim_start();
        indent(lines[i]) == depth
            && ([".field ", ".property ", ".event "].iter().any(|k| line.starts_with(k)) && named(line)
                || line.starts_with(".method ") && (named(line) || lines.get(i + 1).is_some_and(|next| named(next))))
    });
    at.or(Some(header))
}

/// `ilspycmd`: the IDE-installed one or one on `PATH`.
fn program(host: &Host) -> IdeResult<PathBuf> {
    find_ilspycmd(&host.local_data_dir).ok_or_else(|| IdeError::missing_tool(TOOL))
}

pub(crate) fn find_ilspycmd(local_data_dir: &Path) -> Option<PathBuf> {
    ide_tools::Tools::new(local_data_dir).info(TOOL, &[]).ok().and_then(|t| t.path).map(IpcPath::into_path_buf)
}

fn cache_root(host: &Host) -> PathBuf {
    host.local_data_dir.join("cache").join("decompiled")
}

/// Whether `path` is a .NET assembly (a native DLL or EXE opens in the hex view instead).
#[command(trust = always)]
pub async fn assembly_probe(path: PathBuf) -> IdeResult<bool> {
    blocking(move || Ok(is_assembly(&path))).await
}

/// The types of the assembly at `path`. Cancel with `cancel_request(request)`.
#[command(trust = always)]
pub async fn assembly_types(host: &Host, request: RequestId, path: PathBuf) -> IdeResult<Vec<AssemblyType>> {
    let program = program(host)?;
    let cancel = host.begin_request(request);
    let result = blocking(move || list_types(&program, &path, &cancel).map(|t| t.as_ref().clone())).await;
    host.end_request(request);
    result
}

/// The members `type_name` of the assembly at `path` declares.
#[command(trust = always)]
pub async fn assembly_members(
    host: &Host,
    request: RequestId,
    path: PathBuf,
    type_name: String,
) -> IdeResult<Vec<AssemblyMember>> {
    let (program, root) = (program(host)?, cache_root(host));
    let cancel = host.begin_request(request);
    let result = blocking(move || list_members(&program, &path, &type_name, &root, &cancel)).await;
    host.end_request(request);
    result
}

/// `type_name` (at `member`, when given) decompiled to a read-only C# file, or IL with `il`.
#[command(trust = always)]
pub async fn assembly_decompile(
    host: &Host,
    request: RequestId,
    path: PathBuf,
    type_name: String,
    member: Option<String>,
    il: bool,
) -> IdeResult<DecompiledType> {
    let (program, root) = (program(host)?, cache_root(host));
    let cancel = host.begin_request(request);
    let result = blocking(move || decompile(&program, &path, &type_name, member.as_deref(), il, &root, &cancel)).await;
    host.end_request(request);
    result
}

ide_command::domain!(assembly: assembly_probe, assembly_types, assembly_members, assembly_decompile);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_type_list_drops_the_module_type() {
        let types = parse_type_list("Class <Module>\nClass Ns.Box`1\nStruct Ns.P\nClass Ns.Box`1+Inner\n");
        let names: Vec<_> = types.iter().map(|t| (t.name.as_str(), t.kind)).collect();
        assert_eq!(
            names,
            [
                ("Ns.Box`1", Some(TypeKind::Class)),
                ("Ns.P", Some(TypeKind::Struct)),
                ("Ns.Box`1+Inner", Some(TypeKind::Class))
            ]
        );
    }

    #[test]
    fn forwarded_types_name_their_assembly() {
        let exported = "RID Token Attributes Name Namespace Implementation IsForwarder\n---\n\
            1 0x27000001 2097152 SafeFileHandle Microsoft.Win32.SafeHandles 0x23000001 true\n\
            2 0x27000002 2097152 Global 0x23000002 true\n\
            3 0x27000003 NotPublic Enumerator 0x27000001 false\n";
        assert_eq!(
            parse_forwards(exported),
            [
                ("Microsoft.Win32.SafeHandles.SafeFileHandle".to_owned(), "0x23000001".to_owned()),
                ("Global".to_owned(), "0x23000002".to_owned())
            ]
        );
        let refs = "RID Token Version Flags PublicKeyOrToken Name Culture HashValue\n---\n\
            1 0x23000001 10.0.0.0 0 0x000000A3 System.Private.CoreLib nil\n";
        assert_eq!(parse_assembly_refs(refs)["0x23000001"], "System.Private.CoreLib");
    }

    #[test]
    fn a_native_or_truncated_file_is_not_an_assembly() {
        assert!(!has_cli_header(b""));
        assert!(!has_cli_header(b"MZ"));
        assert!(!has_cli_header(b"\x7fELF\x02\x01\x01"));
        let mut pe = vec![0u8; 512];
        pe[..2].copy_from_slice(b"MZ");
        pe[0x3c] = 0x80;
        pe[0x80..0x84].copy_from_slice(b"PE\0\0");
        let optional = 0x80 + 24;
        pe[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        pe[optional + 108..optional + 112].copy_from_slice(&16u32.to_le_bytes());
        assert!(!has_cli_header(&pe), "no CLI header");
        let cli = optional + 112 + 14 * 8;
        pe[cli..cli + 4].copy_from_slice(&0x2008u32.to_le_bytes());
        assert!(has_cli_header(&pe));
    }

    const IL: &str = ".class public auto ansi beforefieldinit Ns.Box`1<T>\n\
\textends [System.Runtime]System.Object\n{\n\
\t.class nested public auto ansi beforefieldinit Inner<T>\n\t\textends [System.Runtime]System.Object\n\t{\n\
\t\t.field public int32 X\n\
\t\t.method public hidebysig specialname rtspecialname\n\t\t\tinstance void .ctor () cil managed\n\t\t{\n\t\t} // end of method Inner::.ctor\n\
\t} // end of class Inner\n\
\t.field private !T '<Value>k__BackingField'\n\
\t.field public static literal int32 Max = int32(3)\n\
\t.method public hidebysig specialname\n\t\tinstance !T get_Value () cil managed\n\t{\n\t} // end of method Box`1::get_Value\n\
\t.method public hidebysig\n\t\tinstance void Set (\n\t\t\t!T v\n\t\t) cil managed\n\t{\n\t} // end of method Box`1::Set\n\
\t.event [System.Runtime]System.EventHandler Changed\n\
\t.property instance !T Value()\n\
} // end of class Ns.Box`1\n";

    #[test]
    fn members_come_from_the_type_s_own_depth_of_il() {
        let body = type_body(IL, "Ns.Box`1").unwrap();
        let names: Vec<_> = parse_members(IL, body).into_iter().map(|m| (m.name, m.kind)).collect();
        assert_eq!(
            names,
            [
                ("Max".to_owned(), MemberKind::Field),
                ("Set".to_owned(), MemberKind::Method),
                ("Changed".to_owned(), MemberKind::Event),
                ("Value".to_owned(), MemberKind::Property)
            ]
        );
        let inner = type_body(IL, "Ns.Box`1+Inner").unwrap();
        let names: Vec<_> = parse_members(IL, inner).into_iter().map(|m| m.name).collect();
        assert_eq!(names, ["X", ".ctor"]);
        assert_eq!(il_line(IL, "Ns.Box`1+Inner", None), Some(3));
        assert_eq!(il_line(IL, "Ns.Box`1", Some("Set")), Some(18));
    }

    #[test]
    fn csharp_lines_of_nested_types_and_members() {
        let cs = "namespace Ns;\n\npublic class Box<T>\n{\n\tpublic class Inner\n\t{\n\t\tpublic int X;\n\t\tpublic Inner() { }\n\t}\n\n\tpublic T Value { get; set; }\n\n\tpublic void Set(T v)\n\t{\n\t\tValue = v;\n\t}\n}\n";
        assert_eq!(csharp_line(cs, "Ns.Box`1", None), Some(2));
        assert_eq!(csharp_line(cs, "Ns.Box`1+Inner", None), Some(4));
        assert_eq!(csharp_line(cs, "Ns.Box`1+Inner", Some(".ctor")), Some(7));
        assert_eq!(csharp_line(cs, "Ns.Box`1", Some("Value")), Some(10));
        assert_eq!(csharp_line(cs, "Ns.Box`1", Some("Set")), Some(12));
    }
}
