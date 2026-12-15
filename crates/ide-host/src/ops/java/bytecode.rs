//! Show Bytecode: the compiled class of a source type, disassembled by the module JDK's `javap`.
use super::resolve_launch;
use crate::Host;
use crate::ops::run::java_file::{java_jdk, jdk_bin};
use ide_command::command;
use ide_core::{CancellationToken, IdeError, IdeResult, IpcPath, LanguageId, RequestId};
use ide_lsp::types::VirtualDocument;
use ide_run::BuildPolicy;
use std::path::{Path, PathBuf};
use std::time::Duration;

const SCHEME: &str = "javap:";
const JAVAP_TIMEOUT: Duration = Duration::from_secs(30);

/// The `.class` file Show Bytecode found for a type.
#[derive(Clone, Debug, PartialEq, serde::Serialize, specta::Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum JavaClassFile {
    /// `stale`: the source was saved after the class was compiled.
    Found { path: IpcPath, stale: bool },
    /// The module's output has no such class yet.
    Missing,
}

/// The compiled class `binary_name` (`pkg.Outer$Inner`) of `source`, looked up in the output
/// directories of `module` (its test output too when `test`). Never builds.
#[allow(clippy::too_many_arguments)]
#[command(trust = trusted)]
pub async fn java_class_file(
    host: &Host,
    window: &str,
    module: PathBuf,
    test: bool,
    source: PathBuf,
    binary_name: String,
    request: RequestId,
) -> IdeResult<JavaClassFile> {
    host.require_trust(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = class_file(host, window, module, test, source, &binary_name, &cancel).await;
    host.end_request(request);
    result
}

async fn class_file(
    host: &Host,
    window: &str,
    module: PathBuf,
    test: bool,
    source: PathBuf,
    binary_name: &str,
    cancel: &CancellationToken,
) -> IdeResult<JavaClassFile> {
    let relative = class_file_name(binary_name)
        .ok_or_else(|| IdeError::invalid(format!("not a binary class name: {binary_name}")))?;
    let info = resolve_launch(host, window, module, test, false, BuildPolicy::NoBuild, false, cancel, None).await?;
    let dirs: Vec<PathBuf> = info.output_dirs.iter().chain(&info.class_paths).map(PathBuf::from).collect();
    host.blocking(move || Ok(find_class(&dirs, &relative, &source))).await
}

/// `pkg.Outer$Inner` → `pkg/Outer$Inner.class`; `None` for anything that isn't a binary name.
fn class_file_name(binary_name: &str) -> Option<PathBuf> {
    let parts: Vec<&str> = binary_name.split('.').collect();
    let identifier = |s: &&str| !s.is_empty() && s.chars().all(|c| c == '$' || c == '_' || c.is_alphanumeric());
    if !parts.iter().all(identifier) {
        return None;
    }
    let (class, packages) = parts.split_last()?;
    let mut path: PathBuf = packages.iter().collect();
    path.push(format!("{class}.class"));
    Some(path)
}

/// The first class directory holding `relative`, and whether `source` is newer than it.
fn find_class(dirs: &[PathBuf], relative: &Path, source: &Path) -> JavaClassFile {
    let Some(path) = dirs.iter().map(|dir| dir.join(relative)).find(|path| path.is_file()) else {
        return JavaClassFile::Missing;
    };
    let modified = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let stale = matches!((modified(source), modified(&path)), (Some(source), Some(class)) if source > class);
    JavaClassFile::Found { path: path.into(), stale }
}

/// What a `javap:<hex of its JSON>/<Class>.javap` document disassembles.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BytecodeTarget {
    module: PathBuf,
    class_file: PathBuf,
}

pub(crate) fn is_bytecode_uri(uri: &str) -> bool {
    uri.starts_with(SCHEME)
}

fn bytecode_target(uri: &str) -> IdeResult<BytecodeTarget> {
    let invalid = || IdeError::invalid("invalid bytecode URI");
    let encoded = uri.strip_prefix(SCHEME).and_then(|s| s.split('/').next()).ok_or_else(invalid)?;
    if encoded.len() > 32768 || encoded.len() % 2 != 0 || !encoded.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    let bytes = (0..encoded.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&encoded[i..i + 2], 16).map_err(|_| invalid()))
        .collect::<IdeResult<Vec<_>>>()?;
    serde_json::from_slice(&bytes).map_err(|e| IdeError::invalid(e.to_string()))
}

/// `javap -c -p -v` of the class file a `javap:` URI names, run from its module's JDK.
pub(crate) async fn bytecode_virtual_document(host: &Host, window: &str, uri: &str) -> IdeResult<VirtualDocument> {
    host.require_trust(window)?;
    let target = bytecode_target(uri)?;
    if target.class_file.extension() != Some("class".as_ref()) {
        return Err(IdeError::invalid("not a class file"));
    }
    let project = host.project(window)?;
    let class_file = target.class_file.clone();
    let javap = host
        .blocking(move || {
            if !class_file.is_file() {
                return Err(IdeError::not_found(format!("{} no longer exists", class_file.display())));
            }
            let module = ide_core::project_roots::resolve(&project.root, &target.module);
            let settings = project.settings.effective();
            let jdk = java_jdk(&project.root, Some(&module), &settings)
                .ok_or_else(|| IdeError::unavailable("No JDK is configured for this module"))?;
            let javap = jdk_bin(&jdk.home, "javap");
            if !javap.is_file() {
                return Err(IdeError::unavailable(format!("{} has no javap", jdk.home.display())));
            }
            Ok(javap)
        })
        .await?;
    let mut command = std::process::Command::new(&javap);
    command.args(["-c", "-p", "-v"]).arg(&target.class_file);
    let mut command = tokio::process::Command::from(ide_core::process::prepare_tool_async(command, None).await?);
    command.kill_on_drop(true);
    let output = tokio::time::timeout(JAVAP_TIMEOUT, command.output())
        .await
        .map_err(|_| IdeError::unavailable("javap took too long"))?
        .map_err(|e| IdeError::unavailable(format!("cannot start javap: {e}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(IdeError::unavailable(format!("javap failed: {}", stderr.trim())));
    }
    let title = target.class_file.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    Ok(VirtualDocument {
        uri: uri.into(),
        text: String::from_utf8_lossy(&output.stdout).into_owned(),
        language_id: LanguageId::plain_text(),
        title: format!("{title}.javap"),
        description: Some(target.class_file.display().to_string()),
        decompiled: false,
        encoding: "utf-8".into(),
        has_bom: false,
        can_reload_encoding: false,
    })
}

ide_command::domain!(java_bytecode: java_class_file);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_names_map_to_class_files_in_package_folders() {
        assert_eq!(class_file_name("com.acme.Orders$Line"), Some(PathBuf::from("com/acme/Orders$Line.class")));
        assert_eq!(class_file_name("Main"), Some(PathBuf::from("Main.class")));
        assert_eq!(class_file_name("com..Orders"), None);
        assert_eq!(class_file_name("../Orders"), None);
        assert_eq!(class_file_name("com/acme.Orders"), None);
    }

    #[test]
    fn finds_the_class_in_the_first_directory_and_tells_a_stale_one() {
        let dir = tempfile::tempdir().unwrap();
        let (main, test) = (dir.path().join("classes"), dir.path().join("test-classes"));
        let class = main.join("com/acme/Orders$Line.class");
        std::fs::create_dir_all(class.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&test).unwrap();
        let source = dir.path().join("Orders.java");
        std::fs::write(&source, "class Orders {}").unwrap();
        std::fs::write(&class, [0xCA, 0xFE, 0xBA, 0xBE]).unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(60);
        std::fs::File::options().write(true).open(&source).unwrap().set_modified(old).unwrap();
        let relative = Path::new("com/acme/Orders$Line.class");

        let dirs = [test.clone(), main.clone()];
        assert_eq!(
            find_class(&dirs, relative, &source),
            JavaClassFile::Found { path: class.clone().into(), stale: false }
        );

        std::fs::File::options().write(true).open(&class).unwrap().set_modified(old - Duration::from_secs(60)).unwrap();
        assert_eq!(find_class(&dirs, relative, &source), JavaClassFile::Found { path: class.into(), stale: true });
        assert_eq!(find_class(&[test], relative, &source), JavaClassFile::Missing);
    }

    #[test]
    fn bytecode_uris_carry_the_module_and_class_file() {
        let json = r#"{"module":"app","classFile":"/p/app/target/classes/A.class","binaryName":"A"}"#;
        let hex: String = json.bytes().map(|b| format!("{b:02x}")).collect();
        let target = bytecode_target(&format!("javap:{hex}/A.javap")).unwrap();
        assert_eq!(target.module, PathBuf::from("app"));
        assert_eq!(target.class_file, PathBuf::from("/p/app/target/classes/A.class"));
        assert!(bytecode_target("javap:zz/A.javap").is_err());
    }
}
