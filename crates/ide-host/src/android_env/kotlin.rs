//! Supply fwcd's classpath hook per server, without writing into a user's
//! Gradle project, Gradle home or Kotlin Language Server configuration.
use ide_core::settings::Settings;
use ide_core::tool_path::{find_command, search_path_in};
use ide_language::LanguageServerConfig;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

pub(crate) fn configure(
    cfg: &mut LanguageServerConfig,
    owner_root: &Path,
    root: &Path,
    build: &Path,
    cache: &Path,
    settings: &Settings,
) {
    if cfg.name != "kotlin-language-server" {
        return;
    }
    let Some(src) = cfg.env.get(ide_lsp::ANDROID_SOURCE_SET).map(PathBuf::from) else { return };
    let Some(module) = src.parent().and_then(Path::parent) else { return };
    if !module.starts_with(build) || cfg.env.contains_key("XDG_CONFIG_HOME") || custom_classpath(build, module) {
        return;
    }
    let config = cache.join("kotlin-android");
    if let Err(e) = install(&config.join("kotlin-language-server")) {
        tracing::warn!("installing Kotlin Android classpath hook: {e}");
        return;
    }
    let command = ide_sdk::apply::gradle_command(root, build, settings);
    let release = ide_sdk::java::project_java_version(module);
    let mut env = ide_sdk::apply::gradle_build_env(root, build, &command.to_string_lossy(), settings, release);
    for target in [ide_core::gradle_daemon::GRADLE_OPTS_ENV, ide_core::gradle_daemon::JAVA_OPTS_ENV] {
        if let Some((_, existing)) = cfg.env.iter().find(|(k, _)| k.eq_ignore_ascii_case(target)) {
            env.insert(target.into(), existing.clone());
        }
    }
    ide_core::gradle_daemon::prepare_gradle_env(Some(owner_root), build, &command.to_string_lossy(), &mut env);
    for (key, value) in env {
        // The language server itself may need a newer JVM than Gradle.
        let key = if key == "JAVA_HOME" { "OPENIDEA_GRADLE_JAVA_HOME" } else { &key };
        cfg.env.entry(key.into()).or_insert(value);
    }
    let var = |key: &str| cfg.env.get(key).map(Into::into).or_else(|| ide_core::process::host_var_os_in(build, key));
    let java = cfg.env.get("OPENIDEA_GRADLE_JAVA_HOME").and_then(|home| {
        ide_core::version_managers::shim_java_version(&command.to_string_lossy(), home.as_ref(), build, &var)
    });
    if let Some(java) = java {
        cfg.env.insert("OPENIDEA_GRADLE_MISE_JAVA".into(), java);
    }
    let search = cfg.env.get("PATH").map(std::ffi::OsString::from).unwrap_or_else(|| search_path_in(build));
    if let Some(bin) = find_command(&cfg.command, &search, build)
        && let Some(jar) = bundled_stdlib(&bin)
    {
        cfg.env.insert("OPENIDEA_KLS_STDLIB".into(), jar.to_string_lossy().into_owned());
    }
    // fwcd scans every source below a workspace folder, even when its
    // classpath is variant-specific. Use the same active roots as Project.
    let roots = ide_build::gradle_source_roots(
        root,
        cache,
        &settings.languages.java.gradle,
        &settings.languages.android.build_variants,
    );
    if let Some(paths) = source_folders(roots, build, module, &src) {
        cfg.env.insert("OPENIDEA_ANDROID_ROOTS".into(), paths);
    }
    cfg.env.insert("OPENIDEA_GRADLE_ROOT".into(), build.to_string_lossy().into_owned());
    cfg.env.insert("OPENIDEA_GRADLE".into(), command.to_string_lossy().into_owned());
    cfg.env.insert("XDG_CONFIG_HOME".into(), config.to_string_lossy().into_owned());
    cfg.env.insert(
        "OPENIDEA_ANDROID_VARIANTS".into(),
        serde_json::json!(settings.languages.android.build_variants).to_string(),
    );
}

fn source_folders(
    roots: Vec<(PathBuf, ide_build::gradle::ReportedRoot, PathBuf)>,
    build: &Path,
    module: &Path,
    scope: &Path,
) -> Option<String> {
    use ide_build::gradle::ReportedRoot;
    let mut folders = Vec::new();
    let mut found = false;
    for (path, kind, owner) in roots {
        let include = match kind {
            ReportedRoot::Source => owner.starts_with(build),
            ReportedRoot::Test if owner == module && !scope.ends_with("main") => {
                let set = path.strip_prefix(module.join("src")).ok().and_then(|p| p.iter().next());
                set.is_some_and(|name| {
                    let name = name.to_string_lossy();
                    !name.starts_with("testFixtures")
                        && name.starts_with("androidTest") == scope.ends_with("androidTest")
                })
            }
            _ => false,
        };
        if include && path.is_dir() {
            found |= owner == module;
            folders.push(path);
        }
    }
    // Before the first successful sync, keep the build root as the workspace.
    if !found {
        return None;
    }
    std::env::join_paths(folders).ok()?.into_string().ok()
}

fn custom_classpath(build: &Path, module: &Path) -> bool {
    let scripts = [
        "kls-classpath",
        "kls-classpath.sh",
        "kls-classpath.bash",
        "kotlinLspClasspath",
        "kotlinLspClasspath.sh",
        "kotlinLspClasspath.bash",
    ];
    if [build, module].iter().any(|dir| scripts.iter().any(|script| dir.join(script).is_file())) {
        return true;
    }
    let config = ide_core::process::host_var_os_in(build, "XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|dir| dir.join(".config")));
    config.is_some_and(|dir| {
        ["kotlin-language-server", "KotlinLanguageServer"].iter().any(|name| {
            ["classpath", "classpath.sh", "classpath.bash"].iter().any(|script| dir.join(name).join(script).is_file())
        })
    })
}

fn bundled_stdlib(bin: &Path) -> Option<PathBuf> {
    let bin = ide_core::canonicalize(bin).ok()?;
    let home = bin.parent()?.parent()?;
    // The release distribution and Homebrew's libexec wrapper.
    [home.join("lib"), home.join("libexec/lib")].into_iter().find_map(|dir| {
        let entries = std::fs::read_dir(dir).ok()?;
        entries.flatten().find_map(|entry| {
            let name = entry.file_name();
            let version = name.to_str()?.strip_prefix("kotlin-stdlib-")?.strip_suffix(".jar")?;
            version.starts_with(|c: char| c.is_ascii_digit()).then(|| entry.path())
        })
    })
}

fn install(dir: &Path) -> ide_core::IdeResult<()> {
    std::fs::create_dir_all(dir)?;
    for (file, bytes) in [
        ("classpath.gradle", include_bytes!("classpath.gradle").as_slice()),
        ("classpath.sh", include_bytes!("classpath.sh").as_slice()),
    ] {
        let path = dir.join(file);
        if std::fs::read(&path).ok().as_deref() != Some(bytes) {
            ide_vfs::write_atomic_private(&path, bytes)?;
        }
        if file == "classpath.sh" && std::fs::metadata(&path)?.permissions().mode() & 0o100 == 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}
