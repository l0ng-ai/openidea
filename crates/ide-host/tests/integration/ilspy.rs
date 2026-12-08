//! Browsing .NET assemblies (#8836) against the real `ilspycmd` and `dotnet`: a class library
//! built here and the installed runtime's framework assemblies. `ilspycmd` is the one in
//! `ILSPYCMD`, else on `PATH` or in `~/.dotnet/tools`; without it (or the SDK) the tests skip,
//! except under CI, which installs it.

use crate::common;

use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, RequestId};
use ide_host::ops::assembly::{self, AssemblyMember, MemberKind, TypeKind};
use ide_host::{Host, HostConfig, ops};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

const LIBRARY: &str = r#"using System;
namespace Fixture.Core
{
    public class Box<T>
    {
        public T Value { get; set; }
        public event EventHandler Changed;
        public void Set(T value) { Value = value; Changed?.Invoke(this, EventArgs.Empty); }
        public class Inner { public int X; public Inner(int x) { X = x; } }
    }
    public interface IShape { double Area(); }
    public struct Point { public int X; public int Y; }
    public enum Color { Red, Green }
    public delegate void Notify(string message);
}
public class Global { }
"#;

fn ci() -> bool {
    std::env::var_os("CI").is_some_and(|v| !v.is_empty() && v != "false")
}

fn ilspycmd() -> Option<PathBuf> {
    let candidates =
        std::env::var_os("ILSPYCMD").map(PathBuf::from).into_iter().chain(std::env::var_os("HOME").map(|h| {
            Path::new(&h).join(".dotnet/tools").join(if cfg!(windows) { "ilspycmd.exe" } else { "ilspycmd" })
        }));
    let found = candidates.into_iter().find(|p| p.is_file()).or_else(|| {
        Command::new("ilspycmd")
            .arg("--version")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|_| "ilspycmd".into())
    });
    assert!(found.is_some() || !ci(), "CI must install ilspycmd (ILSPYCMD={:?})", std::env::var_os("ILSPYCMD"));
    found
}

/// The fixture library, built once.
fn library() -> &'static Path {
    static BUILT: OnceLock<(tempfile::TempDir, PathBuf)> = OnceLock::new();
    &BUILT
        .get_or_init(|| {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(
                dir.path().join("Fixture.csproj"),
                r#"<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>disable</Nullable></PropertyGroup></Project>"#,
            )
            .unwrap();
            std::fs::write(dir.path().join("Library.cs"), LIBRARY).unwrap();
            let out = Command::new("dotnet")
                .args(["build", "-c", "Release", "-o", "out", "-nologo"])
                .current_dir(dir.path())
                .env("DOTNET_NOLOGO", "1")
                .output()
                .expect("dotnet");
            assert!(out.status.success(), "dotnet build: {}", String::from_utf8_lossy(&out.stdout));
            let dll = dir.path().join("out/Fixture.dll");
            (dir, dll)
        })
        .1
}

/// The newest installed `Microsoft.NETCore.App` folder.
fn runtime_dir() -> PathBuf {
    let out = Command::new("dotnet").arg("--list-runtimes").output().expect("dotnet");
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().rfind(|l| l.starts_with("Microsoft.NETCore.App ")).expect("a .NET runtime");
    let mut parts = line.split_whitespace().skip(1);
    let version = parts.next().unwrap();
    let base = line[line.find('[').unwrap() + 1..line.rfind(']').unwrap()].to_owned();
    Path::new(&base).join(version)
}

fn setup() -> Option<(PathBuf, tempfile::TempDir)> {
    let tool = ilspycmd()?;
    Some((tool, tempfile::tempdir().unwrap()))
}

fn names(types: &[assembly::AssemblyType]) -> Vec<&str> {
    types.iter().map(|t| t.name.as_str()).collect()
}

#[test]
fn lists_types_with_generic_and_nested_ones() {
    let Some((tool, _cache)) = setup() else { return };
    let types = assembly::list_types(&tool, library(), &CancellationToken::new()).unwrap();
    assert_eq!(
        names(&types),
        [
            "Fixture.Core.Box`1",
            "Fixture.Core.Box`1+Inner",
            "Fixture.Core.Color",
            "Fixture.Core.IShape",
            "Fixture.Core.Notify",
            "Fixture.Core.Point",
            "Global"
        ]
    );
    let kind = |n: &str| types.iter().find(|t| t.name == n).unwrap().kind;
    assert_eq!(kind("Fixture.Core.IShape"), Some(TypeKind::Interface));
    assert_eq!(kind("Fixture.Core.Point"), Some(TypeKind::Struct));
    assert_eq!(kind("Fixture.Core.Color"), Some(TypeKind::Enum));
    assert_eq!(kind("Fixture.Core.Notify"), Some(TypeKind::Delegate));
    assert!(types.iter().all(|t| t.forwarded_to.is_none()));
}

#[test]
fn members_of_a_type_with_a_property_an_event_and_a_nested_type() {
    let Some((tool, cache)) = setup() else { return };
    let cancel = CancellationToken::new();
    let members = assembly::list_members(&tool, library(), "Fixture.Core.Box`1", cache.path(), &cancel).unwrap();
    let member = |name: &str, kind| AssemblyMember { name: name.to_owned(), kind };
    assert_eq!(
        members,
        [
            member("Set", MemberKind::Method),
            member(".ctor", MemberKind::Constructor),
            member("Changed", MemberKind::Event),
            member("Value", MemberKind::Property),
        ],
        "accessors and backing fields stay out"
    );
    let nested = assembly::list_members(&tool, library(), "Fixture.Core.Box`1+Inner", cache.path(), &cancel).unwrap();
    assert_eq!(nested, [member("X", MemberKind::Field), member(".ctor", MemberKind::Constructor)]);
    let color = assembly::list_members(&tool, library(), "Fixture.Core.Color", cache.path(), &cancel).unwrap();
    assert_eq!(color, [member("Red", MemberKind::Field), member("Green", MemberKind::Field)]);
}

fn line_of(path: &Path, line: u32) -> String {
    std::fs::read_to_string(path).unwrap().lines().nth(line as usize).unwrap().trim().to_owned()
}

#[test]
fn decompiles_types_and_members_to_csharp_once() {
    let Some((tool, cache)) = setup() else { return };
    let cancel = CancellationToken::new();
    let decompile = |ty: &str, member: Option<&str>| {
        assembly::decompile(&tool, library(), ty, member, false, cache.path(), &cancel).unwrap()
    };
    let generic = decompile("Fixture.Core.Box`1", None);
    let path = generic.path.clone().into_path_buf();
    assert!(path.starts_with(cache.path()) && path.file_name().unwrap() == "Box.cs", "{}", path.display());
    assert_eq!(line_of(&path, generic.line), "public class Box<T>");
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("public event EventHandler Changed;"), "{text}");

    // A nested type and a member open in their top-level type's file, at their declaration.
    let inner = decompile("Fixture.Core.Box`1+Inner", None);
    assert_eq!(inner.path, generic.path);
    assert_eq!(line_of(&path, inner.line), "public class Inner");
    assert_eq!(line_of(&path, decompile("Fixture.Core.Box`1+Inner", Some(".ctor")).line), "public Inner(int x)");
    assert_eq!(line_of(&path, decompile("Fixture.Core.Box`1", Some("Value")).line), "public T Value { get; set; }");
    assert!(line_of(&path, decompile("Fixture.Core.Box`1", Some("Set")).line).starts_with("public void Set(T value)"));

    // Cached: a second request reads the file instead of running ILSpy again.
    std::fs::write(&path, "// cached\n").unwrap();
    assert_eq!(decompile("Fixture.Core.Box`1", None).path, generic.path);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "// cached\n");

    let global = decompile("Global", None);
    assert_eq!(line_of(&global.path.into_path_buf(), global.line), "public class Global");
}

#[test]
fn shows_il() {
    let Some((tool, cache)) = setup() else { return };
    let cancel = CancellationToken::new();
    let il =
        assembly::decompile(&tool, library(), "Fixture.Core.Box`1", Some("Set"), true, cache.path(), &cancel).unwrap();
    let path = il.path.into_path_buf();
    assert_eq!(path.file_name().unwrap(), "Box.il");
    assert!(line_of(&path, il.line).starts_with(".method public hidebysig"), "{}", line_of(&path, il.line));
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains(".class public auto ansi beforefieldinit Fixture.Core.Box`1<T>"), "{text}");
    assert!(text.contains("callvirt instance void [System.Runtime]System.EventHandler::Invoke"), "{text}");
}

#[test]
fn a_framework_facade_lists_the_types_it_forwards() {
    let Some((tool, cache)) = setup() else { return };
    let runtime = runtime_dir();
    let cancel = CancellationToken::new();
    let types = assembly::list_types(&tool, &runtime.join("System.Runtime.dll"), &cancel).unwrap();
    let string = types.iter().find(|t| t.name == "System.String").expect("System.String is forwarded");
    assert_eq!((string.kind, string.forwarded_to.as_deref()), (None, Some("System.Private.CoreLib")));

    // The assembly it forwards to defines it, and decompiles it.
    let corelib = runtime.join("System.Private.CoreLib.dll");
    let types = assembly::list_types(&tool, &corelib, &cancel).unwrap();
    assert!(types.iter().any(|t| t.name == "System.Collections.Generic.List`1" && t.kind == Some(TypeKind::Class)));
    let list = assembly::decompile(
        &tool,
        &corelib,
        "System.Collections.Generic.List`1",
        Some("Add"),
        false,
        cache.path(),
        &cancel,
    )
    .unwrap();
    assert!(line_of(&list.path.into_path_buf(), list.line).contains("void Add(T item)"));
}

#[test]
fn a_native_library_is_not_an_assembly() {
    let Some((tool, cache)) = setup() else { return };
    let native = std::fs::read_dir(runtime_dir())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name().unwrap().to_string_lossy().starts_with("libSystem.Native")
                || p.file_name().unwrap() == "System.IO.Compression.Native.dll"
        })
        .expect("a native runtime library");
    // Named like an assembly, as a native DLL would be.
    let dll = cache.path().join("Native.dll");
    std::fs::copy(&native, &dll).unwrap();
    assert!(!assembly::is_assembly(&dll));
    let cancel = CancellationToken::new();
    let err = assembly::list_types(&tool, &dll, &cancel).unwrap_err();
    assert_eq!((err.kind, err.message.as_str()), (ErrorKind::InvalidInput, "Native.dll is not a .NET assembly"));
    let err = assembly::decompile(&tool, &dll, "X", None, false, cache.path(), &cancel).unwrap_err();
    assert_eq!(err.message, "Native.dll is not a .NET assembly");
    assert!(assembly::is_assembly(library()));
}

#[test]
fn cancelling_stops_ilspy() {
    let Some((tool, cache)) = setup() else { return };
    let corelib = runtime_dir().join("System.Private.CoreLib.dll");
    let cancel = CancellationToken::new();
    let later = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(100));
        later.cancel();
    });
    let started = std::time::Instant::now();
    let err = assembly::decompile(&tool, &corelib, "System.String", None, false, cache.path(), &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert!(
        std::fs::read_dir(cache.path()).map_or(true, |mut d| d
            .all(|e| { std::fs::read_dir(e.unwrap().path()).map_or(true, |mut f| f.next().is_none()) })),
        "no partial file is left"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_ilspycmd_the_command_asks_for_the_tool() {
    // Only meaningful where nothing on PATH answers to `ilspycmd`.
    if Command::new("ilspycmd").arg("--version").output().is_ok_and(|o| o.status.success()) {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let host = Host::new(HostConfig { ..common::host_config(tmp.path()) });
    let err = ops::assembly::assembly_types(&host, RequestId(1), library_or_any()).await.unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound);
    assert_eq!(err.data, Some(ide_core::error::ErrorData::Tool { tool: "ilspycmd".into(), missing: true }));
}

/// The fixture when the SDK is there; the tool lookup fails before the file is read anyway.
fn library_or_any() -> PathBuf {
    if Command::new("dotnet").arg("--version").output().is_ok_and(|o| o.status.success()) {
        library().to_path_buf()
    } else {
        PathBuf::from("Missing.dll")
    }
}
