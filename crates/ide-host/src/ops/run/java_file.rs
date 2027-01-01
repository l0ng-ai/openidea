//! One Java source file run from the gutter (`kind == "java-file"`).
//!
//! JDK 11+ starts the file with the source launcher (`java Hi.java`, JEP 330). Older JDKs
//! have no source launcher, so the file is compiled with that JDK's `javac` and started
//! with `java -cp`. A nearby Eclipse project's `.classpath` supplies the source folders,
//! library jars and encoding, together with the workspace projects it references (legacy
//! code shares classes between projects); without one, the project's Project Structure
//! sources and libraries do, as they do for the editor. The compiled classes go to a cache
//! directory, never into the project.
//!
//! `javac` and the launcher are told the sources' encoding: JDK 17 and older otherwise read
//! them in the system's charset (GBK on a Chinese Windows). The launcher has no `-encoding`
//! option and `file.encoding` only reliably selects UTF-8, so a file in another encoding is
//! compiled with `javac` on every JDK.
use super::Emit;
use ide_core::settings::Settings;
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_run::{OutputChunk, RunConfig};
use ide_sdk::java::Jdk;
use ide_workspace::Documents;
use ide_workspace::roots::eclipse;
use std::hash::{Hash, Hasher};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

/// A large project can take a while to compile; the run is cancelled with the request.
const COMPILE_TIMEOUT: Duration = Duration::from_secs(120);

/// What the Eclipse project around the file declares in its `.classpath`.
#[derive(Debug)]
struct JavaFileModule {
    /// Directory of the Eclipse project (holds `.classpath`).
    dir: PathBuf,
    sources: Vec<PathBuf>,
    libraries: Vec<PathBuf>,
    /// Libraries on the class path of the compilation only (`Provided`, as Lombok often is).
    compile_only: Vec<PathBuf>,
    /// Eclipse's per-project source encoding (`GBK`, `UTF-8`, …), when it declares one.
    encoding: Option<String>,
}

impl JavaFileModule {
    /// The innermost Eclipse project above `file` (within `boundary`).
    fn of(file: &Path, boundary: &Path) -> Option<Self> {
        let mut ancestors = file.parent()?.ancestors().take_while(|dir| dir.starts_with(boundary));
        let (dir, cp) = ancestors.find_map(|dir| eclipse::classpath(dir).map(|cp| (dir, cp)))?;
        Self::at(dir, &cp, boundary)
    }

    /// The module `dir` itself declares, if it has a `.classpath`, and its Eclipse project
    /// references: legacy workspaces share the model between projects (`/htlib`, `/htmzbase`).
    fn at(dir: &Path, cp: &eclipse::EclipseClasspath, boundary: &Path) -> Option<Self> {
        let mut module = Self {
            dir: dir.to_path_buf(),
            sources: Vec::new(),
            libraries: Vec::new(),
            compile_only: Vec::new(),
            encoding: eclipse_encoding(dir),
        };
        let mut seen = Vec::new();
        collect_eclipse(dir, cp, boundary, false, &mut seen, &mut module);
        Some(module)
    }
}

/// Eclipse's build path: the project's source folders and jars, and those of every Eclipse
/// project it references (their output folder, jars and sources, transitively). The module's
/// own output folder is left out: the file is compiled into a fresh directory, not against
/// classes of an older build.
fn collect_eclipse(
    dir: &Path,
    cp: &eclipse::EclipseClasspath,
    boundary: &Path,
    referenced: bool,
    seen: &mut Vec<PathBuf>,
    module: &mut JavaFileModule,
) {
    if seen.iter().any(|seen| seen == dir) {
        return;
    }
    seen.push(dir.to_path_buf());
    let resolve = |path: &str| ide_core::project_roots::resolve(dir, Path::new(path));
    for (source, _) in &cp.sources {
        push_unique(&mut module.sources, resolve(source), Path::is_dir);
    }
    if referenced && let Some(output) = &cp.output {
        push_unique(&mut module.libraries, resolve(output), Path::exists);
    }
    for library in &cp.libraries {
        // `/OtherProject/lib.jar` names a jar of another project of the workspace.
        let path = match library.strip_prefix('/').and_then(|rest| rest.split_once('/')) {
            Some((project, rest)) => eclipse::referenced_project(dir, project, boundary).map(|dir| dir.join(rest)),
            None => Some(resolve(library)),
        };
        if let Some(path) = path {
            push_unique(&mut module.libraries, path, Path::exists);
        }
    }
    for project in &cp.projects {
        let Some(other) = eclipse::referenced_project(dir, project, boundary) else { continue };
        if let Some(cp) = eclipse::classpath(&other) {
            collect_eclipse(&other, &cp, boundary, true, seen, module);
        }
    }
}

fn push_unique(paths: &mut Vec<PathBuf>, path: PathBuf, usable: impl Fn(&Path) -> bool) {
    if usable(&path) && !paths.contains(&path) {
        paths.push(path);
    }
}

/// The project's own Project Structure sources and libraries, for a project that has no
/// Eclipse `.classpath`: the editor and the IDE's build resolve a file's classes against
/// these, so a gutter run of one file compiles against them too (#8911).
fn structure_module(root: &Path, settings: &Settings) -> Option<JavaFileModule> {
    use ide_core::settings::DependencyScope;
    let ps = &settings.project_structure;
    let (mut libraries, mut compile_only) = (Vec::new(), Vec::new());
    for lib in &ps.libraries {
        let paths = match lib.scope {
            DependencyScope::Compile | DependencyScope::Runtime => &mut libraries,
            DependencyScope::Provided => &mut compile_only,
            DependencyScope::Test => continue,
        };
        for entry in lib.classes.iter().flat_map(|entry| ide_sdk::libraries::library_class_paths(root, entry)) {
            push_unique(paths, entry, Path::exists);
        }
    }
    if libraries.is_empty() && compile_only.is_empty() {
        return None;
    }
    let sources = ps.source_roots.iter().map(|dir| root.join(dir)).filter(|dir| dir.is_dir()).collect();
    Some(JavaFileModule { dir: root.to_path_buf(), sources, libraries, compile_only, encoding: None })
}

/// The JDK the file runs on: the module's, the project's, else one that can compile the
/// project's language level (JDK 6 is a full JDK and works here).
pub(crate) fn java_jdk(root: &Path, module: Option<&Path>, settings: &Settings) -> Option<Jdk> {
    let module = module.unwrap_or(root);
    ide_sdk::apply::module_jdk(root, module, settings).or_else(|| {
        let level = ide_sdk::apply::effective_java_language_level(root, module, settings)
            .and_then(ide_build::compile::language_release);
        let installed = ide_sdk::java::installed_jdks();
        ide_sdk::java::pick_jdk(&installed, level).cloned()
    })
}

pub(crate) fn jdk_bin(home: &Path, name: &str) -> PathBuf {
    let name = if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() };
    home.join("bin").join(name)
}

/// Whether a launcher argument names a Java source file; no lowercased copy is allocated.
fn is_java_source(arg: &str) -> bool {
    arg.as_bytes().get(arg.len().saturating_sub(5)..).is_some_and(|tail| tail.eq_ignore_ascii_case(b".java"))
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Eclipse's source encoding for the project at `dir`
/// (`.settings/org.eclipse.core.resources.prefs`, `encoding/<project>=…`).
fn eclipse_encoding(dir: &Path) -> Option<String> {
    let prefs = std::fs::read_to_string(dir.join(".settings/org.eclipse.core.resources.prefs")).ok()?;
    let key = std::fs::read_to_string(dir.join(".project"))
        .ok()
        .and_then(|project| project_name(&project))
        .map(|name| format!("encoding/{name}"));
    prefs.lines().find_map(|line| {
        let (line_key, value) = line.split_once('=')?;
        let line_key = line_key.trim();
        let wanted = key.as_deref().map_or_else(|| line_key.starts_with("encoding/"), |key| line_key == key);
        wanted.then(|| value.trim().to_owned()).filter(|value| !value.is_empty())
    })
}

/// The `<name>` of an Eclipse `.project` file.
fn project_name(project: &str) -> Option<String> {
    let start = project.find("<name>")? + "<name>".len();
    let end = project[start..].find("</name>")? + start;
    Some(project[start..end].trim().to_owned())
}

fn join_paths(paths: &[PathBuf]) -> String {
    std::env::join_paths(paths).map(|paths| paths.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The class javac writes for the file: its package declaration and the file stem.
fn class_name(file: &Path, package: Option<&str>) -> String {
    let stem = file.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    match package {
        Some(package) => format!("{package}.{stem}"),
        None => stem,
    }
}

/// The source root the package declaration implies (`…/src/main/java` for
/// `…/src/main/java/com/example/Hi.java` in `com.example`), else the file's folder.
fn package_root(file: &Path, package: Option<&str>) -> Option<PathBuf> {
    let mut dir = file.parent()?;
    for part in package.unwrap_or_default().split('.').filter(|part| !part.is_empty()).rev() {
        if dir.file_name().is_none_or(|name| name != part) {
            return file.parent().map(Path::to_path_buf);
        }
        dir = dir.parent()?;
    }
    Some(dir.to_path_buf())
}

/// The package declaration sits at the top; no need to read a large source file whole.
const PACKAGE_SCAN_BYTES: u64 = 64 * 1024;

/// The `package a.b.c;` declaration, read as ASCII so a legacy (GBK) file still works.
fn package_name(file: &Path) -> Option<String> {
    let mut head = Vec::new();
    std::fs::File::open(file).ok()?.take(PACKAGE_SCAN_BYTES).read_to_end(&mut head).ok()?;
    String::from_utf8_lossy(&head).lines().find_map(|line| {
        let rest = line.trim().strip_prefix("package ")?;
        Some(rest.split(';').next()?.trim().to_owned()).filter(|name| !name.is_empty())
    })
}

/// A stable directory per source file, so a rebuild reuses classes of unchanged files.
fn compile_dir(file: &Path) -> std::io::Result<PathBuf> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    file.hash(&mut hasher);
    let stem: String = file
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    Ok(ide_core::private_temp::dir("run")?.join(format!("java-{stem}-{:x}", hasher.finish())))
}

/// Whether javac finds annotation processors, such as Lombok's, in `libraries`.
fn has_processors(libraries: &[PathBuf]) -> bool {
    const SERVICE: &str = "META-INF/services/javax.annotation.processing.Processor";
    let in_jar = |jar: &PathBuf| {
        let archive = zip::ZipArchive::new(BufReader::new(std::fs::File::open(jar).ok()?)).ok()?;
        archive.index_for_name(SERVICE)
    };
    libraries.iter().any(|path| if path.is_dir() { path.join(SERVICE).is_file() } else { in_jar(path).is_some() })
}

/// The Java sources in `folders`, except for `file` and module declarations: with one of those
/// javac no longer looks on the class path.
fn other_sources(folders: &[PathBuf], file: &Path) -> Vec<PathBuf> {
    let mut sources: Vec<PathBuf> = folders
        .iter()
        .flat_map(|folder| ignore::WalkBuilder::new(folder).standard_filters(false).build().flatten())
        .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
        .map(ignore::DirEntry::into_path)
        .filter(|path| path.extension().is_some_and(|e| e == "java") && path != file)
        .filter(|path| path.file_name().is_some_and(|name| name != "module-info.java"))
        .collect();
    sources.sort();
    sources.dedup();
    sources
}

/// Runs `javac` in `out` with `args`. Windows hands javac its command line in the ANSI code page,
/// which loses characters it cannot hold (Chinese on an English system). So the arguments go through
/// a UTF-8 argument file, named relative to the working directory, which has no such limit.
async fn run_javac(javac: &Path, out: &Path, args: &[String]) -> IdeResult<std::process::Output> {
    std::fs::write(out.join(ARG_FILE), arg_file(args))
        .map_err(|e| IdeError::internal(format!("Cannot write the javac argument file ({e})")))?;
    let (program, cwd) = (javac.to_path_buf(), out.to_path_buf());
    tokio::time::timeout(
        COMPILE_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let mut command = Command::new(&program);
            command.args(["-J-Dfile.encoding=UTF-8", &format!("@{ARG_FILE}")]).current_dir(&cwd).stdin(Stdio::null());
            // A release build is a GUI process: without CREATE_NO_WINDOW, Windows opens a
            // console window for javac (a dev build shares its launcher's console instead).
            ide_core::process::prepare(&mut command).output()
        }),
    )
    .await
    .map_err(|_| IdeError::unavailable("Compiling the Java file timed out"))?
    .map_err(|e| IdeError::internal(e.to_string()))?
    .map_err(|e| IdeError::unavailable(format!("Cannot run {} ({e})", javac.display())))
}

fn javac_args(out: &Path, libraries: &[PathBuf], source_path: &[PathBuf], encoding: &str, file: &Path) -> Vec<String> {
    let mut args: Vec<String> = vec!["-g".into(), "-d".into(), out.to_string_lossy().into_owned()];
    if !libraries.is_empty() {
        args.extend(["-cp".into(), join_paths(libraries)]);
    }
    if !source_path.is_empty() {
        args.extend(["-sourcepath".into(), join_paths(source_path)]);
    }
    args.extend(["-encoding".into(), encoding.to_owned()]);
    args.push(file.to_string_lossy().into_owned());
    args
}

/// The Java name of the encoding `file` is read in: the Eclipse module's, else the one the
/// editor uses for it (the open document's, or from File Encodings, the POM,
/// `.editorconfig` and the file's bytes), else UTF-8.
fn source_encoding(module: Option<&JavaFileModule>, documents: &Documents, file: &Path) -> String {
    if let Some(encoding) = module.and_then(|module| module.encoding.clone()) {
        return encoding;
    }
    crate::ops::java::source_encoding(documents, file)
}

/// Whether the source launcher reads `file` correctly: it is UTF-8, or plain ASCII, which
/// reads the same in every encoding the launcher might pick.
fn launcher_can_read(file: &Path, encoding: &str) -> bool {
    encoding.eq_ignore_ascii_case("UTF-8") || std::fs::read(file).is_ok_and(|bytes| bytes.is_ascii())
}

/// Replaces `config` with `java -cp <project> <class>` after compiling the file with the
/// JDK's own `javac`; leaves it alone when the JDK supports the source launcher and the
/// file needs no project class path.
pub(super) async fn prepare(
    documents: Arc<Documents>,
    project_root: &Path,
    root: &Path,
    settings: &ide_core::settings::Settings,
    config: &mut RunConfig,
    on_output: &Emit<OutputChunk>,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    if config.kind != "java-file" {
        return Ok(());
    }
    // Debugging prefixes the launcher's arguments with the JDWP agent and the configuration's
    // VM options (`java -agentlib:jdwp=… Hi.java`); they stay in front of the rewritten
    // command, and anything after the file is a program argument. The other launcher form,
    // `javac … && java -cp …`, has no source file among its arguments and is left alone.
    let at = ide_run::java_cmdline::vm_options_end(&config.args);
    if !config.args.get(at).is_some_and(|arg| is_java_source(arg)) {
        return Ok(());
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    // The process starts in the project root plus `cwd` (see `start_inner`); the argument
    // is relative to that, not to a workspace member's settings root.
    let cwd = project_root.join(config.cwd.as_deref().unwrap_or(Path::new("")));
    let file = {
        let path = PathBuf::from(&config.args[at]);
        if path.is_absolute() { path } else { ide_core::project_roots::resolve(&cwd, &path) }
    };
    if !file.is_file() {
        // The launcher reports the missing file with its own message.
        return Ok(());
    }
    // Reading `.classpath` files and the first scan for installed JDKs touch the disk.
    let (module, jdk, encoding, launchable) = {
        let (file, project_root, root, settings) =
            (file.clone(), project_root.to_path_buf(), root.to_path_buf(), settings.clone());
        tokio::task::spawn_blocking(move || {
            let mut module = JavaFileModule::of(&file, &project_root);
            // A project made in the IDE has no `.classpath`: its Project Structure tells the
            // file what it compiles against, as it does for the editor and the build.
            if module.is_none() && file.starts_with(&root) {
                module = structure_module(&root, &settings);
            }
            let jdk = java_jdk(&root, module.as_ref().map(|m| m.dir.as_path()), &settings);
            let encoding = source_encoding(module.as_ref(), &documents, &file);
            let launchable = launcher_can_read(&file, &encoding);
            (module, jdk, encoding, launchable)
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    };
    let Some(jdk) = jdk else {
        // No JDK resolved: keep the bare `java` of the configuration.
        return Ok(());
    };
    let java = ide_sdk::java::java_executable(&jdk.home);
    let has_module_classpath = module.as_ref().is_some_and(|m| !m.sources.is_empty() || !m.libraries.is_empty());
    if jdk.major >= 11 && !has_module_classpath && launchable {
        // A standalone file: the source launcher is enough, on the project's own JDK.
        // Below JDK 18 the launcher reads the file in the system's charset unless told
        // otherwise; the user's own `-Dfile.encoding` wins.
        let chosen = config.args[..at].iter().any(|option| option.starts_with("-Dfile.encoding="));
        if jdk.major < 18 && !chosen && encoding.eq_ignore_ascii_case("UTF-8") {
            config.args.insert(at, "-Dfile.encoding=UTF-8".into());
        }
        config.command = java.to_string_lossy().into_owned();
        return Ok(());
    }
    let javac = jdk_bin(&jdk.home, "javac");
    if !javac.is_file() {
        return Err(IdeError::unavailable(format!(
            "Running '{}' on JDK {} needs javac, and {} does not exist. Set a full JDK as the project SDK.",
            file_name(&file),
            jdk.major,
            javac.display()
        )));
    }
    let sources = module.as_ref().map(|m| m.sources.as_slice()).unwrap_or_default();
    let libraries = module.as_ref().map(|m| m.libraries.as_slice()).unwrap_or_default();
    let compile_libraries: Vec<PathBuf> =
        module.as_ref().map(|m| m.libraries.iter().chain(&m.compile_only).cloned().collect()).unwrap_or_default();
    let out = compile_dir(&file).map_err(|e| IdeError::internal(format!("Cannot create the output folder ({e})")))?;
    std::fs::create_dir_all(&out).map_err(|e| IdeError::internal(format!("Cannot create {} ({e})", out.display())))?;
    // Sources outside the file's own file are compiled on demand (`-implicit`), so a
    // reference to another class of the project ends up in the same output directory.
    let package = package_name(&file);
    let source_path = if sources.is_empty() {
        package_root(&file, package.as_deref()).into_iter().collect()
    } else {
        sources.to_vec()
    };
    let mut args = javac_args(&out, &compile_libraries, &source_path, &encoding, &file);
    let class = class_name(&file, package.as_deref());

    // javac runs annotation processors for the files it is given, not for those it compiles on
    // demand: with Lombok on the class path, a class that `file` uses would lack its getters.
    let (processors, all_sources) = {
        let file = file.clone();
        tokio::task::spawn_blocking(move || {
            let processors = has_processors(&compile_libraries);
            (processors, if processors { other_sources(&source_path, &file) } else { Vec::new() })
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))?
    };
    // JDK 23 runs them only when asked; 21 and 22 print a note about that before any error.
    if processors && jdk.major >= 21 {
        args.insert(0, "-proc:full".into());
    }
    let given = args.iter().cloned().chain(all_sources.iter().map(|path| path.to_string_lossy().into_owned()));
    let mut output = run_javac(&javac, &out, &given.collect::<Vec<_>>()).await?;
    if !output.status.success() && !all_sources.is_empty() && !cancel.is_cancelled() {
        // A file that `file` doesn't need can have the error.
        let alone = run_javac(&javac, &out, &args).await?;
        if alone.status.success() {
            output = alone;
        }
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let stdout = ide_core::output_encoding::decode_tool_output(&output.stdout);
    let stderr = ide_core::output_encoding::decode_tool_output(&output.stderr);
    // The first diagnostic is the failure message; take it before `stderr` is emitted.
    let failure = (!output.status.success())
        .then(|| stderr.lines().find(|line| !line.trim().is_empty()).unwrap_or("javac failed").trim().to_owned());
    if !stdout.trim().is_empty() {
        on_output(OutputChunk::System { text: with_newline(stdout) });
    }
    if !stderr.trim().is_empty() {
        on_output(OutputChunk::Stderr { text: with_newline(stderr) });
    }
    if let Some(detail) = failure {
        return Err(IdeError::invalid(format!(
            "Compiling '{}' with JDK {} failed: {detail}",
            file_name(&file),
            jdk.major
        )));
    }
    let class_file = out.join(format!("{}.class", class.replace('.', "/")));
    if !class_file.is_file() {
        return Err(IdeError::invalid(format!(
            "javac did not write {}; check the package and the public class name of the file",
            class_file.display()
        )));
    }
    let mut class_paths = vec![out];
    class_paths.extend(libraries.iter().cloned());
    let mut rewritten = config.args[..at].to_vec();
    rewritten.extend(["-cp".into(), join_paths(&class_paths), class]);
    rewritten.extend(config.args[at + 1..].iter().cloned());
    config.command = java.to_string_lossy().into_owned();
    config.args = rewritten;
    Ok(())
}

const ARG_FILE: &str = "javac.args";

/// One quoted argument per line; both javac tokenizers (JDK 8 and 9+) unescape `\` and `\"`.
fn arg_file(args: &[String]) -> String {
    args.iter().map(|arg| format!("\"{}\"\n", arg.replace('\\', "\\\\").replace('"', "\\\""))).collect()
}

fn with_newline(mut text: String) -> String {
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::Settings;
    use ide_workspace::FileDefaults;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn file_config(_file: &Path, args: Vec<String>) -> RunConfig {
        RunConfig {
            id: "java-file:test".into(),
            name: "Hi".into(),
            kind: "java-file".into(),
            command: "java".into(),
            args,
            cwd: None,
            env: Default::default(),
            detected: true,
            is_test: false,
            debug_adapter: Some("java-debug".into()),
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    fn documents(settings: &Settings, root: &Path) -> Arc<Documents> {
        let documents =
            Documents::new(Arc::new(ide_core::NullSink), Box::new(|_, _| ide_core::LanguageId::plain_text()));
        documents.set_file_defaults(FileDefaults::from_settings(settings, Some(root)));
        Arc::new(documents)
    }

    fn no_output() -> Emit<OutputChunk> {
        Arc::new(|_chunk: OutputChunk| {})
    }

    #[test]
    fn javac_is_told_utf8_when_the_module_declares_no_encoding() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("中文 目录/Main.java");
        write(&file, "class Main { String s = \"中文\"; }\n");
        let encoding = source_encoding(None, &documents(&Settings::default(), dir.path()), &file);
        let args = javac_args(Path::new("out"), &[], &[], &encoding, &file);
        assert!(args.windows(2).any(|w| w == ["-encoding", "UTF-8"]), "{args:?}");
        assert_eq!(args.last().map(String::as_str), file.to_str());
    }

    #[test]
    fn the_source_encoding_is_the_one_the_editor_reads_the_file_in() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // "中文" in GBK and in UTF-8.
        let gbk = root.join("m/src/Gbk.java");
        std::fs::create_dir_all(gbk.parent().unwrap()).unwrap();
        std::fs::write(&gbk, b"// \xd6\xd0\xce\xc4\n").unwrap();
        let utf8 = root.join("m/src/Utf8.java");
        write(&utf8, "// 中文\n");
        let mut settings = Settings::default();
        settings.editor.encodings.project = "gbk".into();
        let project = documents(&settings, root);
        assert_eq!(source_encoding(None, &project, &gbk), "GBK");
        // A project encoding is only for files that are not UTF-8.
        assert_eq!(source_encoding(None, &project, &utf8), "UTF-8");
        // Maven's `project.build.sourceEncoding` reaches the file through the document layer.
        let maven = documents(&Settings::default(), root);
        maven.set_pom_encodings(vec![(root.join("m/src"), "iso-8859-15".into())]);
        assert_eq!(source_encoding(None, &maven, &gbk), "ISO-8859-15");
        // "Reopen with Encoding" on the open file wins over detection.
        let defaults = documents(&Settings::default(), root);
        let id = defaults.open(&utf8).unwrap().id;
        defaults.set_encoding(id, "windows-1252", true).unwrap();
        assert_eq!(source_encoding(None, &defaults, &utf8), "windows-1252");
        // Eclipse's own declaration is kept.
        let module = JavaFileModule {
            dir: root.to_path_buf(),
            sources: Vec::new(),
            libraries: Vec::new(),
            compile_only: Vec::new(),
            encoding: Some("GB2312".into()),
        };
        assert_eq!(source_encoding(Some(&module), &project, &utf8), "GB2312");
    }

    #[test]
    fn the_source_launcher_only_reads_utf8_and_ascii_files() {
        let dir = tempfile::tempdir().unwrap();
        let ascii = dir.path().join("Ascii.java");
        write(&ascii, "class Ascii {}\n");
        let chinese = dir.path().join("Chinese.java");
        write(&chinese, "// 中文\n");
        assert!(launcher_can_read(&chinese, "UTF-8"));
        assert!(launcher_can_read(&ascii, "GBK"));
        assert!(!launcher_can_read(&chinese, "GBK"));
    }

    /// Standalone files on a real JDK 11+: UTF-8 goes to the source launcher, GBK is compiled
    /// first, and both print the literal as written. Skipped when no JDK is configured.
    #[tokio::test]
    async fn standalone_files_run_with_their_own_encoding() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        settings.editor.encodings.project = "gbk".into();
        let dir = tempfile::tempdir().unwrap();
        let Some(jdk) = java_jdk(dir.path(), None, &settings).filter(|jdk| jdk.major >= 11) else { return };
        // "中文" in both encodings; the program prints code points, so the console's
        // encoding plays no part. No ANSI code page holds both scripts of the GBK folder,
        // so on Windows javac only reads that path from its argument file.
        let utf8_option = (jdk.major < 18).then_some("-Dfile.encoding=UTF-8");
        for (folder, literal, option) in
            [("utf8", "中文".as_bytes(), utf8_option), ("中文 한글 gbk", b"\xd6\xd0\xce\xc4".as_slice(), Some("-cp"))]
        {
            let file = dir.path().join(folder).join("Hi.java");
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            let mut source = b"public class Hi { public static void main(String[] a) { for (char c : \"".to_vec();
            source.extend(literal);
            source.extend(b"\".toCharArray()) System.out.print((int) c + \" \"); } }");
            std::fs::write(&file, source).unwrap();
            let mut config = file_config(&file, vec![file.to_string_lossy().into_owned()]);
            let documents = documents(&settings, dir.path());
            prepare(documents, dir.path(), dir.path(), &settings, &mut config, &no_output(), &CancellationToken::new())
                .await
                .unwrap();
            if let Some(option) = option {
                assert_eq!(config.args[0], option);
            }
            let run = Command::new(&config.command).args(&config.args).output().unwrap();
            assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
            assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "20013 25991", "{folder}");
        }
    }

    #[test]
    fn class_names_follow_the_source_root_and_the_package_declaration() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let file = src.join("com/example/Hi.java");
        write(&file, "package com.example;\nclass Hi {}\n");
        let package = package_name(&file);
        assert_eq!(class_name(&file, package.as_deref()), "com.example.Hi");
        assert_eq!(package_root(&file, package.as_deref()), Some(src));
        // A Maven layout: the root is where the package path starts, not the `src` folder.
        let maven = dir.path().join("app/src/main/java/a/b/Hi.java");
        write(&maven, "package a.b;\npublic class Hi {}\n");
        let package = package_name(&maven);
        assert_eq!(class_name(&maven, package.as_deref()), "a.b.Hi");
        assert_eq!(package_root(&maven, package.as_deref()), Some(dir.path().join("app/src/main/java")));
        // A folder that does not match the package: javac still finds the file itself.
        let loose = dir.path().join("other/Hi.java");
        write(&loose, "package a.b;\npublic class Hi {}\n");
        let package = package_name(&loose);
        assert_eq!(class_name(&loose, package.as_deref()), "a.b.Hi");
        assert_eq!(package_root(&loose, package.as_deref()), Some(dir.path().join("other")));
        assert_eq!(package_root(&loose, None), Some(dir.path().join("other")));
    }

    #[test]
    fn eclipse_modules_supply_sources_libraries_and_the_source_encoding() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        write(
            &project.join(".classpath"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<classpath>
  <classpathentry kind="src" path="src"/>
  <classpathentry kind="lib" path="lib/dep.jar"/>
  <classpathentry kind="output" path="bin"/>
</classpath>"#,
        );
        write(&project.join(".project"), "<projectDescription><name>demo</name></projectDescription>");
        write(
            &project.join(".settings/org.eclipse.core.resources.prefs"),
            "eclipse.preferences.version=1\nencoding/demo=GBK\n",
        );
        std::fs::create_dir_all(project.join("src")).unwrap();
        write(&project.join("lib/dep.jar"), "");
        let file = project.join("src/p/Hi.java");
        write(&file, "package p;\nclass Hi {}\n");
        let module = JavaFileModule::of(&file, dir.path()).unwrap();
        assert_eq!(module.dir, project);
        assert_eq!(module.sources, [project.join("src")]);
        assert_eq!(module.libraries, [project.join("lib/dep.jar")]);
        assert_eq!(module.encoding.as_deref(), Some("GBK"));
    }

    #[test]
    fn eclipse_project_references_supply_their_sources_output_and_jars() {
        // svcLocalInpInfo → /htlib: the referenced project's bin, its jars and its sources.
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path();
        let app = workspace.join("app");
        let lib = workspace.join("htlib");
        write(&app.join(".project"), "<projectDescription><name>app</name></projectDescription>");
        write(
            &app.join(".classpath"),
            r#"<classpath>
  <classpathentry kind="src" path="src"/>
  <classpathentry kind="src" path="/htlib"/>
  <classpathentry kind="lib" path="lib/own.jar"/>
  <classpathentry kind="lib" path="/htlib/htxs-system.jar"/>
  <classpathentry kind="output" path="bin"/>
</classpath>"#,
        );
        std::fs::create_dir_all(app.join("src")).unwrap();
        std::fs::create_dir_all(app.join("bin")).unwrap();
        write(&app.join("lib/own.jar"), "");
        write(&lib.join(".project"), "<projectDescription><name>htlib</name></projectDescription>");
        write(
            &lib.join(".classpath"),
            r#"<classpath>
  <classpathentry kind="src" path="src"/>
  <classpathentry kind="lib" path="htxs-system.jar"/>
  <classpathentry kind="lib" path="lib/jdom.jar"/>
  <classpathentry kind="output" path="bin"/>
</classpath>"#,
        );
        std::fs::create_dir_all(lib.join("src")).unwrap();
        std::fs::create_dir_all(lib.join("bin")).unwrap();
        write(&lib.join("htxs-system.jar"), "");
        write(&lib.join("lib/jdom.jar"), "");
        let file = app.join("src/p/Hi.java");
        write(&file, "package p;\nclass Hi {}\n");
        let module = JavaFileModule::of(&file, workspace).unwrap();
        assert_eq!(module.dir, app);
        assert_eq!(module.sources, [app.join("src"), lib.join("src")]);
        // The app's own `bin` is not trusted; the referenced project's is Eclipse's model.
        assert_eq!(
            module.libraries,
            [app.join("lib/own.jar"), lib.join("htxs-system.jar"), lib.join("bin"), lib.join("lib/jdom.jar")]
        );
    }

    #[test]
    fn a_jdk_6_project_sdk_is_used_for_the_file() {
        // A JDK 6 install has no `release` file: `jdk_at` reads `rt.jar`'s manifest.
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("jdk6");
        write(&home.join("bin").join(if cfg!(windows) { "java.exe" } else { "java" }), "");
        std::fs::create_dir_all(home.join("jre/lib")).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(home.join("jre/lib/rt.jar")).unwrap());
        zip.start_file("META-INF/MANIFEST.MF", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"Manifest-Version: 1.0\r\nSpecification-Version: 1.6\r\n\r\n").unwrap();
        zip.finish().unwrap();
        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        let jdk = java_jdk(dir.path(), None, &settings).expect("the configured JDK 6");
        assert_eq!(jdk.major, 6);
    }

    /// A file of an Eclipse module with a JDK that has no source launcher is compiled with
    /// `javac` and started from a class path. Skipped when no JDK is configured.
    #[tokio::test]
    async fn a_project_file_is_compiled_and_started_from_a_class_path() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
        if !jdk_bin(&home, "javac").is_file() || !jdk_bin(&home, "java").is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        write(&project.join(".classpath"), "<classpath><classpathentry kind=\"src\" path=\"src\"/></classpath>");
        write(&project.join(".project"), "<projectDescription><name>demo</name></projectDescription>");
        let file = project.join("src/p/Hi.java");
        write(
            &file,
            "package p; public class Hi { public static void main(String[] args) { System.out.println(\"hi\"); } }",
        );
        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        let mut config = file_config(&file, vec![file.to_string_lossy().into_owned()]);
        let output = Arc::new(std::sync::Mutex::new(String::new()));
        let sink: Emit<OutputChunk> = {
            let output = output.clone();
            Arc::new(move |chunk: OutputChunk| {
                if let OutputChunk::Stderr { text } = chunk {
                    output.lock().unwrap().push_str(&text);
                }
            })
        };
        prepare(
            documents(&settings, &project),
            &project,
            &project,
            &settings,
            &mut config,
            &sink,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(config.args.first().map(String::as_str), Some("-cp"));
        assert_eq!(config.args.last().map(String::as_str), Some("p.Hi"));
        let run = Command::new(&config.command).args(&config.args).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "hi");
    }

    /// A project made in the IDE has no Eclipse `.classpath`: the library added in Project
    /// Structure › Libraries is what the file compiles and runs against (#8911). Skipped
    /// when no JDK is configured.
    #[tokio::test]
    async fn project_structure_libraries_reach_a_file_run() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
        if !jdk_bin(&home, "javac").is_file() || !jdk_bin(&home, "java").is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        let file = project.join("src/p/Hi.java");
        write(
            &file,
            "package p; public class Hi { public static void main(String[] a) { System.out.println(q.Helper.text()); } }",
        );
        // A class of the library, compiled into a folder the Project Structure names.
        let helper = dir.path().join("helper/src/q/Helper.java");
        write(
            &helper,
            "package q; public class Helper { public static String text() { return \"from the library\"; } }",
        );
        let classes = project.join("lib/classes");
        std::fs::create_dir_all(&classes).unwrap();
        let compiled = Command::new(jdk_bin(&home, "javac")).arg("-d").arg(&classes).arg(&helper).output().unwrap();
        assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));

        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        settings.project_structure.source_roots = vec!["src".into()];
        settings.project_structure.libraries = vec![ide_core::settings::ProjectLibrary {
            name: "helper".into(),
            classes: vec!["lib/classes".into()],
            ..Default::default()
        }];
        let mut config = file_config(&file, vec![file.to_string_lossy().into_owned()]);
        prepare(
            documents(&settings, &project),
            &project,
            &project,
            &settings,
            &mut config,
            &no_output(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        // Compiled first, with the library on the class path, not started as `java Hi.java`.
        assert_eq!(config.args.first().map(String::as_str), Some("-cp"));
        let class_path = config.args[1].as_str();
        assert!(class_path.contains("lib"), "library on the class path: {class_path}");
        let run = Command::new(&config.command).args(&config.args).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        assert_eq!(String::from_utf8_lossy(&run.stdout).trim(), "from the library");
    }

    /// A class the file uses gets what an annotation processor generates for it, as with Lombok
    /// (#13939), and an unrelated file that doesn't compile stays out of the way. Skipped when no
    /// JDK is configured.
    #[tokio::test]
    async fn annotation_processors_run_for_the_classes_a_file_uses() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
        if !jdk_bin(&home, "javac").is_file() || !jdk_bin(&home, "java").is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        let processor = dir.path().join("processor/q/Names.java");
        write(
            &processor,
            r#"package q;
import java.io.Writer;
import java.util.Set;
import javax.annotation.processing.*;
import javax.lang.model.SourceVersion;
import javax.lang.model.element.*;
@SupportedAnnotationTypes("q.Named")
public class Names extends AbstractProcessor {
  @Override public SourceVersion getSupportedSourceVersion() { return SourceVersion.latestSupported(); }
  @Override public boolean process(Set<? extends TypeElement> annotations, RoundEnvironment env) {
    for (Element e : env.getElementsAnnotatedWith(Named.class)) {
      String name = e.getSimpleName() + "Name";
      try (Writer w = processingEnv.getFiler().createSourceFile("p." + name, e).openWriter()) {
        w.write("package p; class " + name + " { static String text() { return \"" + e.getSimpleName() + "\"; } }");
      } catch (java.io.IOException ex) { throw new RuntimeException(ex); }
    }
    return false;
  }
}
"#,
        );
        let annotation = dir.path().join("processor/q/Named.java");
        write(&annotation, "package q; public @interface Named {}");
        let classes = project.join("lib/classes");
        std::fs::create_dir_all(&classes).unwrap();
        let compiled = Command::new(jdk_bin(&home, "javac"))
            .args(["-proc:none", "-d"])
            .args([&classes, &processor, &annotation])
            .output()
            .unwrap();
        assert!(compiled.status.success(), "{}", String::from_utf8_lossy(&compiled.stderr));
        write(&classes.join("META-INF/services/javax.annotation.processing.Processor"), "q.Names\n");

        let file = project.join("src/p/Hi.java");
        write(
            &file,
            "package p; public class Hi { public static void main(String[] a) { System.out.println(new User().name()); } }",
        );
        write(
            &project.join("src/p/User.java"),
            "package p; @q.Named class User { String name() { return UserName.text(); } }",
        );
        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        settings.project_structure.source_roots = vec!["src".into()];
        settings.project_structure.libraries = vec![ide_core::settings::ProjectLibrary {
            name: "names".into(),
            classes: vec!["lib/classes".into()],
            scope: ide_core::settings::DependencyScope::Provided,
            ..Default::default()
        }];
        let run = async || {
            let mut config = file_config(&file, vec![file.to_string_lossy().into_owned()]);
            let documents = documents(&settings, &project);
            let cancel = CancellationToken::new();
            prepare(documents, &project, &project, &settings, &mut config, &no_output(), &cancel).await?;
            assert!(!config.args[1].contains("lib"), "a provided library on the class path: {}", config.args[1]);
            let run = Command::new(&config.command).args(&config.args).output().unwrap();
            assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
            Ok::<_, IdeError>(String::from_utf8_lossy(&run.stdout).trim().to_owned())
        };
        assert_eq!(run().await.unwrap(), "User");

        write(&project.join("src/p/Broken.java"), "package p; class Broken { int x = missing; }");
        assert!(run().await.unwrap_err().message.contains("Broken.java"));
        write(&project.join("src/p/User.java"), "package p; class User { String name() { return \"plain\"; } }");
        assert_eq!(run().await.unwrap(), "plain");
    }

    /// Debugging a file puts the JDWP agent (and the configuration's VM options) before the
    /// file; the compile-and-run rewrite keeps them in front of `-cp` and the program
    /// arguments after the class. Skipped when no JDK is configured.
    #[tokio::test]
    async fn a_debug_launch_keeps_the_jdwp_agent_and_the_program_arguments() {
        let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) else { return };
        if !jdk_bin(&home, "javac").is_file() || !jdk_bin(&home, "java").is_file() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        write(&project.join(".classpath"), "<classpath><classpathentry kind=\"src\" path=\"src\"/></classpath>");
        write(&project.join(".project"), "<projectDescription><name>demo</name></projectDescription>");
        let file = project.join("src/p/Hi.java");
        write(
            &file,
            "package p; public class Hi { public static void main(String[] args) { System.out.println(args[0]); } }",
        );
        let mut settings = Settings::default();
        settings.languages.java.jdk = home.to_string_lossy().into_owned();
        let agent = "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:0";
        let args =
            vec![agent.to_owned(), "-Xmx1g".to_owned(), file.to_string_lossy().into_owned(), "argument".to_owned()];
        let mut config = file_config(&file, args);
        prepare(
            documents(&settings, &project),
            &project,
            &project,
            &settings,
            &mut config,
            &no_output(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(config.args[..2], [agent, "-Xmx1g"]);
        assert_eq!(config.args[2], "-cp");
        assert_eq!(config.args[4], "p.Hi");
        assert_eq!(config.args.last().map(String::as_str), Some("argument"));
        let run = Command::new(&config.command).args(&config.args).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
        // Some JDKs print the JDWP listener line on stdout; the program's output follows it.
        let stdout = String::from_utf8_lossy(&run.stdout);
        assert!(stdout.trim_end().ends_with("argument"), "{stdout}");
    }

    /// The other launcher form compiles first itself (`javac … && java -cp …`) and names no
    /// source file among its arguments: it is left alone.
    #[tokio::test]
    async fn a_compiled_launcher_line_is_left_alone() {
        let settings = Settings::default();
        let mut config = file_config(Path::new("Hi.java"), Vec::new());
        config.command = "javac -d out Hi.java && java -cp out Hi".into();
        prepare(
            documents(&settings, Path::new(".")),
            Path::new("."),
            Path::new("."),
            &settings,
            &mut config,
            &no_output(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(config.command, "javac -d out Hi.java && java -cp out Hi");
        assert!(config.args.is_empty());
        // A VM option's value that happens to end in `.java` is not the source file either.
        let mut option = file_config(Path::new("Hi.java"), vec!["-Dscript=run.java".into()]);
        prepare(
            documents(&settings, Path::new(".")),
            Path::new("."),
            Path::new("."),
            &settings,
            &mut option,
            &no_output(),
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(option.args, ["-Dscript=run.java"]);
    }
}
