//! C/C++ launches made for lldb-dap (CMake, Swift packages) fall back to CodeLLDB, then to
//! GDB 14 or newer, when the host has no lldb-dap: Linux hosts rarely put one on `PATH`, and
//! CodeLLDB is the debugger OpenIDEA can install itself.

use crate::LaunchConfig;
use crate::adapter::{GDB_MIN_MAJOR, probe_gdb_version};
use ide_core::{IdeError, IdeResult};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// Launch argument naming the debugger to run (a toolchain's gdb or lldb-dap), which replaces
/// the search: lldb-dap if its name says so, else GDB.
pub const ADAPTER_COMMAND: &str = "__adapterCommand";

/// Prefix of the error when none of them is there; the UI offers to install CodeLLDB on it.
pub const NO_NATIVE_DEBUGGER: &str = "No C/C++ debugger found";

/// `config` for the first of lldb-dap, CodeLLDB and GDB 14+ that `lookup` finds (it resolves a
/// debugger command: a configured tool path, else the search path). Other launches pass through.
pub async fn choose(
    mut config: LaunchConfig,
    lookup: impl Fn(&str) -> Option<PathBuf> + Send + 'static,
) -> IdeResult<LaunchConfig> {
    if config.adapter != "lldb-dap" || config.request != "launch" {
        return Ok(config);
    }
    let chosen = config
        .extra_json
        .as_deref()
        .and_then(|e| serde_json::from_str::<Value>(e).ok())
        .and_then(|e| e[ADAPTER_COMMAND].as_str().map(PathBuf::from));
    let found = tokio::task::spawn_blocking(move || {
        if let Some(chosen) = chosen {
            let name = chosen.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
            return if name.contains("lldb-dap") { Found::LldbDap } else { Found::Gdb(chosen) };
        }
        if lookup("lldb-dap").is_some() {
            return Found::LldbDap;
        }
        if lookup("codelldb").is_some() {
            return Found::CodeLldb;
        }
        lookup("gdb").map_or(Found::Nothing, Found::Gdb)
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))?;
    let cwd = config.cwd.clone().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    match found {
        Found::LldbDap => {}
        Found::CodeLldb => convert(&mut config, "codelldb")?,
        Found::Gdb(gdb) => match probe_gdb_version(&gdb, &cwd, &[]).await {
            Some((major, minor)) if major < GDB_MIN_MAJOR => return Err(missing(Some((&gdb, major, minor)))),
            // Unknown versions are left to GDB itself, as a GDB launch does.
            _ => convert(&mut config, "gdb")?,
        },
        Found::Nothing => return Err(missing(None)),
    }
    Ok(config)
}

enum Found {
    LldbDap,
    CodeLldb,
    Gdb(PathBuf),
    Nothing,
}

fn missing(gdb: Option<(&Path, u32, u32)>) -> IdeError {
    let found = match gdb {
        Some((path, major, minor)) => format!(
            "lldb-dap and CodeLLDB are not installed, and GDB {major}.{minor} at {} cannot debug through DAP \
             (it needs GDB {GDB_MIN_MAJOR} or newer)",
            path.display(),
        ),
        None => "lldb-dap, CodeLLDB and GDB are not installed".to_owned(),
    };
    IdeError::unavailable(format!(
        "{NO_NATIVE_DEBUGGER}: {found}. Install CodeLLDB, or install lldb-dap or GDB {GDB_MIN_MAJOR} or newer on this host"
    ))
}

/// Rewrites an lldb-dap launch for `to` (`codelldb` or `gdb`). lldb-dap takes the environment as
/// `KEY=VALUE` strings and the source map as pairs; the others take the run configuration's
/// environment map (`config.env`), CodeLLDB its source map as an object, GDB none.
fn convert(config: &mut LaunchConfig, to: &str) -> IdeResult<()> {
    let mut extra = match config.extra_json.as_deref().filter(|e| !e.trim().is_empty()).map(serde_json::from_str) {
        None => Map::new(),
        Some(Ok(Value::Object(extra))) => extra,
        Some(Ok(other)) => return Err(IdeError::invalid(format!("launch arguments are not an object: {other}"))),
        Some(Err(e)) => return Err(IdeError::invalid(format!("invalid launch JSON: {e}"))),
    };
    extra.remove("env");
    let source_map = extra.remove("sourceMap");
    if to == "codelldb" {
        if let Some(Value::Array(pairs)) = source_map {
            let map: Map<String, Value> = pairs
                .iter()
                .filter_map(|pair| match pair.as_array().map(Vec::as_slice) {
                    Some([Value::String(from), to]) => Some((from.clone(), to.clone())),
                    _ => None,
                })
                .collect();
            if !map.is_empty() {
                extra.insert("sourceMap".into(), Value::Object(map));
            }
        }
        // CodeLLDB evaluates as Rust unless told otherwise (ide-dap's default for it).
        let language = if extra.contains_key("swiftpm") { "swift" } else { "cpp" };
        extra.entry("sourceLanguages").or_insert_with(|| json!([language]));
    }
    config.adapter = to.to_owned();
    config.extra_json = (!extra.is_empty()).then(|| Value::Object(extra).to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn cmake_launch() -> LaunchConfig {
        LaunchConfig {
            name: "hello".into(),
            adapter: "lldb-dap".into(),
            request: "launch".into(),
            program: Some("/home/dev/hello/build/hello".into()),
            args: vec![],
            cwd: Some(std::path::PathBuf::from("/").into()),
            env: BTreeMap::from([("A".into(), "1".into())]),
            extra_json: Some(json!({"env": ["A=1"], "sourceMap": [["/src", "/real/src"]]}).to_string()),
            elevated: false,
        }
    }

    fn extra(config: &LaunchConfig) -> Value {
        config.extra_json.as_deref().map_or(Value::Null, |e| serde_json::from_str(e).unwrap())
    }

    fn only(names: &'static [&'static str]) -> impl Fn(&str) -> Option<PathBuf> + Send + 'static {
        move |c| names.contains(&c).then(|| PathBuf::from(format!("/usr/bin/{c}")))
    }

    #[tokio::test]
    async fn keeps_lldb_dap_when_it_is_there() {
        let config = choose(cmake_launch(), only(&["lldb-dap", "codelldb", "gdb"])).await.unwrap();
        assert_eq!(config.adapter, "lldb-dap");
        assert_eq!(config.extra_json, cmake_launch().extra_json);
    }

    #[tokio::test]
    async fn falls_back_to_codelldb_with_its_launch_shape() {
        let config = choose(cmake_launch(), only(&["codelldb", "gdb"])).await.unwrap();
        assert_eq!(config.adapter, "codelldb");
        assert_eq!(config.env, cmake_launch().env, "the environment comes from the run configuration's map");
        assert_eq!(
            extra(&config),
            json!({"sourceMap": {"/src": "/real/src"}, "sourceLanguages": ["cpp"]}),
            "no KEY=VALUE env strings; the source map as an object; C++ evaluation"
        );
    }

    #[tokio::test]
    async fn a_swift_package_evaluates_swift_under_codelldb() {
        let mut launch = cmake_launch();
        launch.extra_json = Some(json!({"env": [], "swiftpm": {"product": "app", "buildArgs": []}}).to_string());
        let config = choose(launch, only(&["codelldb"])).await.unwrap();
        assert_eq!(extra(&config)["sourceLanguages"], json!(["swift"]));
        assert_eq!(extra(&config)["swiftpm"]["product"], "app");
    }

    #[tokio::test]
    async fn a_toolchain_debugger_replaces_the_search() {
        let mut launch = cmake_launch();
        launch.extra_json = Some(json!({"env": ["A=1"], ADAPTER_COMMAND: "/opt/mingw/bin/gdb.exe"}).to_string());
        // lldb-dap is there, but the toolchain names its GDB (an unknown version is left to GDB).
        let config = choose(launch, only(&["lldb-dap"])).await.unwrap();
        assert_eq!(config.adapter, "gdb");
        assert_eq!(extra(&config)[ADAPTER_COMMAND], "/opt/mingw/bin/gdb.exe", "kept for the adapter launch");
        let mut launch = cmake_launch();
        launch.extra_json = Some(json!({ADAPTER_COMMAND: "/opt/llvm/bin/lldb-dap"}).to_string());
        assert_eq!(choose(launch, only(&[])).await.unwrap().adapter, "lldb-dap");
    }

    #[tokio::test]
    async fn without_any_debugger_says_what_to_install() {
        let e = choose(cmake_launch(), only(&[])).await.unwrap_err();
        assert_eq!(e.kind, ide_core::error::ErrorKind::Unavailable);
        assert!(e.message.starts_with(NO_NATIVE_DEBUGGER), "{}", e.message);
        assert!(e.message.contains("Install CodeLLDB"), "{}", e.message);
    }

    #[tokio::test]
    async fn other_launches_pass_through() {
        let mut attach = cmake_launch();
        attach.request = "attach".into();
        assert_eq!(choose(attach, only(&[])).await.unwrap().adapter, "lldb-dap");
        let mut rust = cmake_launch();
        rust.adapter = "codelldb".into();
        assert_eq!(choose(rust, only(&[])).await.unwrap().adapter, "codelldb");
    }

    #[cfg(unix)]
    fn fake_gdb(dir: &Path, version: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let gdb = dir.join("gdb");
        std::fs::write(&gdb, format!("#!/bin/sh\necho '{version}'\n")).unwrap();
        std::fs::set_permissions(&gdb, std::fs::Permissions::from_mode(0o755)).unwrap();
        gdb
    }

    /// Ubuntu 22.04's GDB 12 has no DAP interpreter: the error names its version (#7001).
    #[cfg(unix)]
    #[tokio::test]
    async fn an_old_gdb_is_named_in_the_error() {
        let dir = tempfile::tempdir().unwrap();
        let gdb = fake_gdb(dir.path(), "GNU gdb (Ubuntu 12.1-0ubuntu1~22.04.2) 12.1");
        let path = gdb.clone();
        let e = choose(cmake_launch(), move |c| (c == "gdb").then(|| path.clone())).await.unwrap_err();
        assert!(e.message.starts_with(NO_NATIVE_DEBUGGER), "{}", e.message);
        assert!(e.message.contains("GDB 12.1"), "{}", e.message);
        assert!(e.message.contains(gdb.to_str().unwrap()), "{}", e.message);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn falls_back_to_a_gdb_with_dap() {
        let dir = tempfile::tempdir().unwrap();
        let gdb = fake_gdb(dir.path(), "GNU gdb (GDB) 14.2");
        let config = choose(cmake_launch(), move |c| (c == "gdb").then(|| gdb.clone())).await.unwrap();
        assert_eq!(config.adapter, "gdb");
        assert_eq!(extra(&config), Value::Null, "GDB takes the environment map and has no source map");
    }
}
