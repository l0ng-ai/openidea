//! The PHP language level: the one chosen in Settings › PHP, else the one the root
//! `composer.json` declares (`config.platform.php`, else the lowest version `require.php` allows);
//! the Intelephense storage that goes with it; the stub sets and include paths Intelephense indexes;
//! the PHPStan run that checks saved files; and whether an interpreter loads Xdebug.

use crate::apply::{merge, merge_init_options, setting_path};
use ide_core::settings::Settings;
use ide_core::{IdeError, IdeResult};
use ide_language::LanguageServerConfig;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// A PHP version and where it comes from.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PhpLanguageLevel {
    /// `X.Y.Z`.
    pub version: String,
    pub source: PhpLevelSource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum PhpLevelSource {
    /// `languages.php.languageLevel`.
    Settings,
    /// `config.platform.php` of `composer.json`.
    Platform,
    /// The lowest version `require.php` of `composer.json` allows.
    Require,
}

/// The configured `composer.json` from `languages.php.composerJson`, if set.
/// Accepts either a path to `composer.json` or a folder containing it.
fn configured_composer_json(root: &Path, s: &Settings) -> Option<PathBuf> {
    let path = setting_path(root, &s.languages.php.composer_json)?;
    Some(if path.is_dir() { path.join("composer.json") } else { path })
}

/// The `composer.json` for project-level checks (Auto PHP level, `ext-*` stubs):
/// the configured one, else `composer.json` in `root`.
pub fn composer_json_path(root: &Path, s: &Settings) -> PathBuf {
    configured_composer_json(root, s).unwrap_or_else(|| root.join("composer.json"))
}

/// The project's PHP version: the one chosen in the settings, else [`composer_level_with_settings`];
/// `None` when neither names one.
pub fn language_level(root: &Path, s: &Settings) -> Option<PhpLanguageLevel> {
    let explicit = s.languages.php.language_level.trim();
    if !explicit.is_empty() {
        return version(explicit).map(|v| PhpLanguageLevel::new(v, PhpLevelSource::Settings));
    }
    composer_level_with_settings(root, s)
}

/// The PHP version `composer.json` declares:
/// `config.platform.php`, else the lowest version `require.php` allows.
fn composer_level_from_file(path: &Path) -> Option<PhpLanguageLevel> {
    let text = std::fs::read_to_string(path).ok()?;
    let composer: Value = serde_json::from_str(&text).ok()?;
    if let Some(platform) = composer.pointer("/config/platform/php").and_then(Value::as_str).and_then(version) {
        return Some(PhpLanguageLevel::new(platform, PhpLevelSource::Platform));
    }
    lowest_allowed(composer.pointer("/require/php")?.as_str()?)
        .map(|v| PhpLanguageLevel::new(v, PhpLevelSource::Require))
}

/// The PHP version the root `composer.json` declares (the setting's Auto):
/// `config.platform.php`, else the lowest version `require.php` allows.
pub fn composer_level(root: &Path) -> Option<PhpLanguageLevel> {
    composer_level_from_file(&root.join("composer.json"))
}

/// The PHP version the configured `composer.json` (else root `composer.json`) declares.
pub fn composer_level_with_settings(root: &Path, s: &Settings) -> Option<PhpLanguageLevel> {
    composer_level_from_file(&composer_json_path(root, s))
}

/// Why `composer install` is due in a Composer project.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ComposerInstall {
    /// No `vendor/autoload.php`.
    Missing,
    /// A package of `composer.lock` is not installed, or at another version.
    Outdated,
}

fn read_json_file(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
}

fn check_composer_dir(dir: &Path, vendor: &Path) -> Option<(PathBuf, ComposerInstall)> {
    if !vendor.join("autoload.php").is_file() {
        return Some((dir.to_path_buf(), ComposerInstall::Missing));
    }
    let lock = read_json_file(&dir.join("composer.lock"))?;
    let installed = read_json_file(&vendor.join("composer/installed.json")).unwrap_or(Value::Null);
    // Composer 2 writes `{"packages": [...], "dev": bool}`, Composer 1 the list itself.
    let packages = installed.get("packages").unwrap_or(&installed).as_array().cloned().unwrap_or_default();
    let versions: std::collections::HashMap<&str, &str> =
        packages.iter().filter_map(|p| Some((p.get("name")?.as_str()?, p.get("version")?.as_str()?))).collect();
    let dev = installed.get("dev").and_then(Value::as_bool).unwrap_or(true);
    let sections: &[&str] = if dev { &["packages", "packages-dev"] } else { &["packages"] };
    let outdated = sections
        .iter()
        .filter_map(|section| lock.get(*section).and_then(Value::as_array))
        .flatten()
        .filter_map(|p| Some((p.get("name")?.as_str()?, p.get("version")?.as_str()?)))
        .any(|(name, version)| versions.get(name) != Some(&version));
    outdated.then(|| (dir.to_path_buf(), ComposerInstall::Outdated))
}

/// Whether the nearest enclosing Composer project needs `composer install`. A manifest inside
/// that project's vendor directory belongs to an installed package.
pub fn composer_install(file: &Path, root: &Path) -> Option<(PathBuf, ComposerInstall)> {
    let ancestors: Vec<_> = file.ancestors().take_while(|dir| dir.starts_with(root)).collect();
    let mut project = None;
    for dir in ancestors.into_iter().rev() {
        let Some(composer) = read_json_file(&dir.join("composer.json")) else { continue };
        let vendor = dir.join(composer.pointer("/config/vendor-dir").and_then(Value::as_str).unwrap_or("vendor"));
        let in_vendor = file.starts_with(&vendor);
        project = Some((dir, vendor));
        if in_vendor {
            break;
        }
    }
    let (dir, vendor) = project?;
    check_composer_dir(dir, &vendor)
}

/// Like [`composer_install`], using `languages.php.composerJson` when configured.
pub fn composer_install_with_settings(file: &Path, root: &Path, s: &Settings) -> Option<(PathBuf, ComposerInstall)> {
    if let Some(manifest) = configured_composer_json(root, s) {
        let composer = read_json_file(&manifest)?;
        let dir = manifest.parent()?;
        let vendor = dir.join(composer.pointer("/config/vendor-dir").and_then(Value::as_str).unwrap_or("vendor"));
        return check_composer_dir(dir, &vendor);
    }
    composer_install(file, root)
}

/// Gives each PHP version its own Intelephense workspace storage (below `data_dir`).
/// Intelephense keeps the built-in functions of the version a workspace was first indexed
/// with in that storage, and reuses them after the version changes. Without a version, or
/// with a `storagePath` of the user's, the server keeps its own storage.
pub fn configure_intelephense_storage(cfg: &mut LanguageServerConfig, data_dir: &Path) {
    if cfg.name != "intelephense" {
        return;
    }
    let mut options =
        cfg.initialization_options.as_ref().and_then(|v| serde_json::to_value(v).ok()).unwrap_or(Value::Null);
    if options.get("storagePath").is_some() {
        return;
    }
    // The version Intelephense reads: `workspace/configuration` is answered from the
    // settings merged over the initialization options (`ide_lsp::handler::all_settings`).
    if let Some(settings) = &cfg.settings {
        merge(&mut options, settings.clone());
    }
    let section = options.pointer("/settings/intelephense").unwrap_or(&options);
    let version = section.pointer("/environment/phpVersion").and_then(Value::as_str);
    let Some(version) = version.filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.')) else {
        return;
    };
    let storage = data_dir.join("lsp").join("intelephense").join(version);
    merge_init_options(cfg, json!({ "storagePath": storage.to_string_lossy() }));
}

/// The stub sets Intelephense loads when `stubs` is not set (Intelephense 1.18.5). Setting
/// `stubs` replaces them, so additions are sent together with these.
#[rustfmt::skip]
const DEFAULT_STUBS: &[&str] = &[
    "apache", "bcmath", "bz2", "calendar", "com_dotnet", "Core", "ctype", "curl", "date", "dba", "dom", "enchant",
    "exif", "fileinfo", "filter", "fpm", "ftp", "gd", "hash", "iconv", "imap", "intl", "json", "ldap", "libxml",
    "mbstring", "mcrypt", "mssql", "mysqli", "oci8", "odbc", "openssl", "pcntl", "pcre", "PDO", "pgsql", "Phar",
    "posix", "pspell", "random", "readline", "Reflection", "regex", "session", "shmop", "SimpleXML", "snmp", "soap",
    "sockets", "sodium", "SPL", "sqlite3", "standard", "superglobals", "sybase", "sysvmsg", "sysvsem", "sysvshm",
    "tidy", "tokenizer", "uri", "xml", "xmlreader", "xmlrpc", "xmlwriter", "Zend OPcache", "zip", "zlib",
];

/// Stub sets outside the defaults whose names are not lower case; the rest are the lower-case
/// extension name.
const MIXED_CASE_STUBS: &[&str] =
    &["Ev", "FFI", "LuaSandbox", "Parle", "SQLite", "SaxonC", "SplType", "ZendCache", "ZendDebugger", "ZendUtils"];

/// `Zend OPcache`, `zend-opcache` and `zend_opcache` name the same stubs.
fn stub_key(name: &str) -> String {
    name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

/// The `stubs` Intelephense loads: its defaults plus a stub set for each `ext-*` that the root
/// `composer.json` requires (`require`, `require-dev`) and those in Settings › PHP. `None` when
/// that adds nothing to the defaults, so the server keeps its own.
pub fn intelephense_stubs(root: &Path, s: &Settings) -> Option<Vec<String>> {
    let composer: Option<Value> = read_json_file(&composer_json_path(root, s));
    let extensions = ["require", "require-dev"]
        .into_iter()
        .filter_map(|section| composer.as_ref()?.get(section)?.as_object())
        .flat_map(|deps| deps.keys())
        .filter_map(|dep| dep.strip_prefix("ext-"))
        .map(|ext| {
            let key = stub_key(ext);
            MIXED_CASE_STUBS
                .iter()
                .find(|stub| stub_key(stub) == key)
                .map_or(ext.to_ascii_lowercase(), |s| s.to_string())
        });
    let configured = s.languages.php.stubs.iter().map(|stub| stub.trim().to_owned());
    let mut stubs: Vec<String> = DEFAULT_STUBS.iter().map(|s| s.to_string()).collect();
    let mut known: std::collections::HashSet<String> = stubs.iter().map(|s| stub_key(s)).collect();
    for stub in extensions.chain(configured) {
        if !stub.is_empty() && known.insert(stub_key(&stub)) {
            stubs.push(stub);
        }
    }
    (stubs.len() > DEFAULT_STUBS.len()).then_some(stubs)
}

/// The folders in Settings › PHP › Include paths, resolved against the project.
pub fn include_paths(root: &Path, s: &Settings) -> Vec<String> {
    s.languages
        .php
        .include_paths
        .iter()
        .filter_map(|p| setting_path(root, p))
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

/// What Settings › PHP says, as Phoxite's own settings: the PHP version when one is chosen
/// (Phoxite reads `composer.json` itself for Auto, and the stubs of its `ext-*`), the include
/// paths, the additional stubs and the interpreter that runs the project's analysers. The
/// `settings` of Settings › Language Servers › Phoxite go on top, written as Phoxite's own
/// object or wrapped in `phoxite`. Nothing is set when all of that is empty.
///
/// Phoxite takes its settings from `initializationOptions.settings` at startup and replaces
/// them all with each `workspace/didChangeConfiguration`, where it reads the `phoxite`
/// section: both carry the same object, so the notification that follows startup changes
/// nothing.
pub fn configure_phoxite(cfg: &mut LanguageServerConfig, root: &Path, s: &Settings) {
    let php = &s.languages.php;
    let mut own = json!({});
    let level = php.language_level.trim();
    if version(level).is_some() {
        own["phpVersion"] = json!(level);
    }
    let include = include_paths(root, s);
    if !include.is_empty() {
        own["includePaths"] = json!(include);
    }
    let stubs: Vec<&str> = php.stubs.iter().map(|stub| stub.trim()).filter(|stub| !stub.is_empty()).collect();
    if !stubs.is_empty() {
        own["stubs"] = json!(stubs);
    }
    if let Some(interpreter) = setting_path(root, &php.interpreter) {
        own["analyzers"] = json!({ "phpPath": interpreter.to_string_lossy() });
    }
    if let Some(user) = s.language_servers.get(&cfg.name).and_then(|ls| ls.settings.as_ref()) {
        merge(&mut own, user.get("phoxite").unwrap_or(user).clone());
    }
    if own.as_object().is_none_or(|own| own.is_empty()) {
        return;
    }
    merge_init_options(cfg, json!({ "settings": own.clone() }));
    let mut settings = cfg.settings.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
    merge(&mut settings, json!({ "phoxite": own }));
    cfg.settings = Some(settings);
}

/// What PHPantom reads from the editor. It only starts in a trusted project, so it is told
/// that, and runs the project's PHPStan, PHP_CodeSniffer and formatters without asking again.
/// The excluded folders and the extensions added to PHP in Settings › File Types become its
/// `indexing` filters, which it adds to those of the project's `.phpantom.toml`. It reads the
/// PHP version from `composer.json` or `.phpantom.toml` itself.
///
/// The filters are sent at startup and, under `phpantom`, with every
/// `workspace/didChangeConfiguration`, so a change applies without a restart.
pub fn configure_phpantom(cfg: &mut LanguageServerConfig, s: &Settings) {
    let extensions: Vec<String> = s
        .files
        .file_types
        .get("php")
        .into_iter()
        .flat_map(|php| &php.patterns)
        .filter_map(|pattern| pattern.trim().strip_prefix("*."))
        .filter(|ext| !ext.is_empty() && !ext.contains(['.', '*', '?', '/', '\\']))
        .map(str::to_owned)
        .collect();
    let indexing = json!({ "exclude": s.exclude_globs(), "extensions": extensions });
    merge_init_options(cfg, json!({ "workspaceTrusted": true, "indexing": indexing.clone() }));
    let mut settings = cfg.settings.take().filter(Value::is_object).unwrap_or_else(|| json!({}));
    merge(&mut settings, json!({ "phpantom": { "indexing": indexing } }));
    cfg.settings = Some(settings);
}

/// `vendor/bin/phpstan analyse` of `files` with a JSON report and the configuration file of
/// Settings › PHP, run from `root` with Xdebug off: in debug mode it would try to reach a
/// debugger on every run. The selected PHP runs the script itself (and is first on `PATH`, as for
/// PHPUnit), so a `php8.1` is not replaced by the `php` its `#!/usr/bin/env php` finds, and
/// Windows needs no `phpstan.bat`, whose `cmd` limits the command line. `None` when the project
/// has no PHPStan.
pub fn phpstan_command(root: &Path, s: &Settings, files: &[PathBuf]) -> Option<Command> {
    let bin = root.join(PHPSTAN);
    if !bin.is_file() {
        return None;
    }
    let php = setting_path(root, &s.languages.php.interpreter)
        .or_else(|| crate::exec::which("php"))
        .unwrap_or_else(|| PathBuf::from("php"));
    let mut cmd = Command::new(php);
    cmd.current_dir(root).arg(bin).args(PHPSTAN_ARGS);
    if let Some(config) = setting_path(root, &s.languages.php.phpstan_config) {
        cmd.arg("--configuration").arg(config);
    }
    cmd.args(files);
    cmd.env("XDEBUG_MODE", "off");
    if let Some(dir) = crate::apply::php_dir(root, s) {
        cmd.env("PATH", crate::exec::path_with(&[&dir]));
    }
    Some(cmd)
}

const PHPSTAN: &str = "vendor/bin/phpstan";
const PHPSTAN_ARGS: [&str; 3] = ["analyse", "--error-format=json", "--no-progress"];

/// Whether the project has PHPStan (`vendor/bin/phpstan`).
pub fn has_phpstan(root: &Path) -> bool {
    root.join(PHPSTAN).is_file()
}

/// What PHP gets for the check of [`phpstan_command`] when it runs in a container, where
/// `path` names a file here; an error for a file the container does not mount.
pub fn phpstan_container_args(
    root: &Path,
    s: &Settings,
    files: &[PathBuf],
    path: &dyn Fn(&Path) -> IdeResult<String>,
) -> IdeResult<Vec<String>> {
    let mut args = vec![path(&root.join(PHPSTAN))?];
    args.extend(PHPSTAN_ARGS.map(String::from));
    if let Some(config) = setting_path(root, &s.languages.php.phpstan_config) {
        args.extend(["--configuration".to_owned(), path(&config)?]);
    }
    for file in files {
        args.push(path(file)?);
    }
    Ok(args)
}

/// A PHP interpreter's version and the Xdebug it loads.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PhpXdebug {
    pub php: ide_core::IpcPath,
    /// `PHP_VERSION`.
    pub php_version: String,
    /// The Xdebug version; `None`: not loaded, so PHP ignores the `xdebug.*` options a debug session sets.
    pub xdebug: Option<String>,
}

const XDEBUG_TIMEOUT: Duration = Duration::from_secs(4);

/// PHP code for `php -r` that prints the PHP version, then the loaded Xdebug's on its own line.
pub const XDEBUG_PROBE: &str = r#"echo PHP_VERSION, "\n", phpversion("xdebug") ?: "";"#;

/// `php` printing its version and the loaded Xdebug's (nothing without one), with Xdebug off: a
/// php.ini with `xdebug.start_with_request=yes` would connect to a listening debugger. Xdebug stays
/// loaded in mode `off`, so it still reports its version. Run in `cwd`, where a version manager's
/// `php` shim (asdf, mise, phpenv) picks the PHP it starts.
fn xdebug_command(php: &Path, cwd: Option<&Path>) -> Command {
    let mut cmd = Command::new(php);
    cmd.args(["-r", XDEBUG_PROBE]).env("XDEBUG_MODE", "off");
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    cmd
}

/// The version of `php` and of the Xdebug it loads, run in `cwd`. An error when `php` doesn't run,
/// times out or prints something else.
pub fn xdebug(php: &Path, cwd: Option<&Path>) -> IdeResult<PhpXdebug> {
    let out = crate::exec::query_command(xdebug_command(php, cwd), XDEBUG_TIMEOUT)
        .ok_or_else(|| IdeError::unavailable(format!("cannot run {}", php.display())))?;
    let (php_version, xdebug) = parse_xdebug(&out)
        .ok_or_else(|| IdeError::invalid(format!("{} printed no PHP version: {out}", php.display())))?;
    Ok(PhpXdebug { php: php.to_path_buf().into(), php_version, xdebug })
}

/// The PHP version, then the Xdebug version when one is loaded: the last lines of the output, after
/// the startup warnings PHP prints first with `display_startup_errors` (as a broken Xdebug build does).
pub fn parse_xdebug(out: &str) -> Option<(String, Option<String>)> {
    let lines: Vec<&str> = out.lines().map(str::trim).collect();
    match lines[..] {
        [.., php, xdebug] if is_version(php) && is_version(xdebug) => Some((php.into(), Some(xdebug.into()))),
        [.., php] if is_version(php) => Some((php.into(), None)),
        _ => None,
    }
}

/// `8.3.14`, `8.1.2-1ubuntu2.14`, `3.5.0alpha3`.
fn is_version(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_digit())
        && s.contains('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || ".-+~_".contains(c))
}

type Version = (u32, u32, u32);

impl PhpLanguageLevel {
    fn new((major, minor, patch): Version, source: PhpLevelSource) -> Self {
        Self { version: format!("{major}.{minor}.{patch}"), source }
    }
}

/// `7`, `7.4`, `v7.4.3`, `8.1.*`, `7.4.0-dev`: missing parts are 0.
fn version(s: &str) -> Option<Version> {
    let s = s.trim().trim_start_matches(['v', 'V']);
    let mut parts = s.split('.').map(|p| {
        let digits: &str = &p[..p.find(|c: char| !c.is_ascii_digit()).unwrap_or(p.len())];
        digits.parse::<u32>().ok()
    });
    let major = parts.next()??;
    let minor = parts.next().flatten().unwrap_or(0);
    let patch = parts.next().flatten().unwrap_or(0);
    Some((major, minor, patch))
}

/// The lowest version a Composer constraint allows: the lowest lower bound of its
/// `||` alternatives. `None` when an alternative has no lower bound (`*`, `<8.0`).
fn lowest_allowed(constraint: &str) -> Option<Version> {
    let bounds: Option<Vec<Version>> =
        constraint.split('|').filter(|alt| !alt.trim().is_empty()).map(lower_bound).collect();
    bounds?.into_iter().min()
}

/// The lower bound of constraints that must all hold (`>=7.2 <8.4`, `^7.4, !=7.4.1`,
/// `7.2 - 8.0`): the highest of their lower bounds.
fn lower_bound(alternative: &str) -> Option<Version> {
    // A hyphen range: its first version.
    let alternative = alternative.split(" - ").next().unwrap_or(alternative);
    let mut tokens: Vec<String> = Vec::new();
    for token in alternative.split([' ', ',']).filter(|t| !t.is_empty()) {
        // `>= 7.2`: the operator and its version.
        match tokens.last_mut() {
            Some(op) if op.chars().all(|c| "<>=!~^".contains(c)) => op.push_str(token),
            _ => tokens.push(token.to_owned()),
        }
    }
    tokens
        .iter()
        .filter_map(|t| {
            let t = t.split('@').next().unwrap_or(t);
            if t.starts_with('<') || t.starts_with("!=") {
                return None;
            }
            version(t.trim_start_matches(['>', '=', '^', '~']))
        })
        .max()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composer_install_is_due_without_vendor_or_when_the_lock_differs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("app");
        std::fs::create_dir_all(app.join("src")).unwrap();
        let file = app.join("src/Kernel.php");
        assert_eq!(composer_install(&file, root), None, "not a Composer project");
        std::fs::write(app.join("composer.json"), r#"{"config": {"vendor-dir": "lib"}}"#).unwrap();
        assert_eq!(composer_install(&file, root), Some((app.clone(), ComposerInstall::Missing)));
        std::fs::create_dir_all(app.join("lib/composer")).unwrap();
        std::fs::write(app.join("lib/autoload.php"), "<?php").unwrap();
        assert_eq!(composer_install(&file, root), None, "installed, no lock to compare with");
        let lock = r#"{"packages": [{"name": "a/a", "version": "v1.2.0"}], "packages-dev": [{"name": "t/t", "version": "10.0.0"}]}"#;
        std::fs::write(app.join("composer.lock"), lock).unwrap();
        let installed = |packages: &str, dev: bool| {
            let json = format!(r#"{{"packages": [{packages}], "dev": {dev}}}"#);
            std::fs::write(app.join("lib/composer/installed.json"), json).unwrap();
            composer_install(&file, root)
        };
        let a = r#"{"name": "a/a", "version": "v1.2.0"}"#;
        let t = r#"{"name": "t/t", "version": "10.0.0"}"#;
        assert_eq!(installed(&format!("{a},{t}"), true), None);
        assert_eq!(installed(a, false), None, "`--no-dev` leaves out the dev packages");
        assert_eq!(installed(a, true), Some((app.clone(), ComposerInstall::Outdated)), "a dev package is missing");
        let old = r#"{"name": "a/a", "version": "v1.1.0"}"#;
        assert_eq!(installed(&format!("{old},{t}"), true), Some((app.clone(), ComposerInstall::Outdated)));
        // Composer 1 lists the packages at the top level.
        std::fs::write(app.join("lib/composer/installed.json"), format!("[{a},{t}]")).unwrap();
        assert_eq!(composer_install(&file, root), None);
        assert_eq!(composer_install(&root.join("other.php"), root), None, "outside the Composer project");
    }

    #[test]
    fn composer_install_checks_the_owning_project_for_vendor_files() {
        for (vendor, manifest) in [("vendor", "{}"), ("deps", r#"{"config":{"vendor-dir":"deps"}}"#)] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let vendor = root.join(vendor);
            let package = vendor.join("symfony/console");
            let nested = root.join("apps/console");
            for dir in [&package, &nested, &vendor.join("composer")] {
                std::fs::create_dir_all(dir).unwrap();
            }
            std::fs::write(root.join("composer.json"), manifest).unwrap();
            std::fs::write(package.join("composer.json"), "{}").unwrap();
            std::fs::write(nested.join("composer.json"), "{}").unwrap();
            let file = package.join("Application.php");
            assert_eq!(composer_install(&file, root), Some((root.to_path_buf(), ComposerInstall::Missing)));

            std::fs::write(vendor.join("autoload.php"), "<?php").unwrap();
            let packages = r#"{"packages":[{"name":"symfony/console","version":"v7.4.0"}]}"#;
            std::fs::write(root.join("composer.lock"), packages).unwrap();
            std::fs::write(vendor.join("composer/installed.json"), packages).unwrap();
            assert_eq!(composer_install(&file, root), None);
            assert_eq!(composer_install(&nested.join("Command.php"), root), Some((nested, ComposerInstall::Missing)));
        }
    }

    #[test]
    fn configured_composer_json_drives_install_level_and_stubs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let local = root.join("www/local");
        let module = local.join("modules/patio.product");
        let module_file = module.join("src/Action.php");
        for dir in [local.join("vendor/composer"), module.join("src")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(local.join("composer.json"), r#"{"require": {"php": "^8.3", "ext-redis": "*"}}"#).unwrap();
        std::fs::write(module.join("composer.json"), "{}").unwrap();
        std::fs::write(&module_file, "<?php\n").unwrap();

        // Without the setting, the nested module's own composer.json misses local/vendor.
        let mut s = Settings::default();
        assert_eq!(
            composer_install_with_settings(&module_file, root, &s),
            Some((module.clone(), ComposerInstall::Missing))
        );
        assert_eq!(language_level(root, &s), None);
        assert_eq!(composer_level_with_settings(root, &s), None);
        assert_eq!(intelephense_stubs(root, &s), None);

        for setting in ["www/local/composer.json", "www/local"] {
            s.languages.php.composer_json = setting.into();
            assert_eq!(
                composer_install_with_settings(&module_file, root, &s),
                Some((local.clone(), ComposerInstall::Missing)),
                "{setting}"
            );
            assert_eq!(
                language_level(root, &s),
                Some(PhpLanguageLevel::new((8, 3, 0), PhpLevelSource::Require)),
                "{setting}"
            );
            assert_eq!(
                composer_level_with_settings(root, &s),
                Some(PhpLanguageLevel::new((8, 3, 0), PhpLevelSource::Require)),
                "{setting}"
            );
            assert_eq!(added(intelephense_stubs(root, &s)), ["redis"], "{setting}");
        }

        // Once vendor matches composer.lock under www/local, nested module files pass cleanly.
        let packages = r#"{"packages":[{"name":"monolog/monolog","version":"3.0.0"}]}"#;
        std::fs::write(local.join("composer.lock"), packages).unwrap();
        std::fs::write(local.join("vendor/autoload.php"), "<?php").unwrap();
        std::fs::write(local.join("vendor/composer/installed.json"), packages).unwrap();
        assert_eq!(composer_install_with_settings(&module_file, root, &s), None);

        // An outdated lock reports the configured project root, not the nested module.
        std::fs::write(
            local.join("composer.lock"),
            r#"{"packages":[{"name":"monolog/monolog","version":"3.1.0"}]}"#,
        )
        .unwrap();
        assert_eq!(
            composer_install_with_settings(&module_file, root, &s),
            Some((local.clone(), ComposerInstall::Outdated))
        );

        // A missing configured path suppresses the check instead of failing.
        s.languages.php.composer_json = "does/not/exist/composer.json".into();
        assert_eq!(composer_install_with_settings(&module_file, root, &s), None);
    }

    fn level(composer: Option<&str>, explicit: &str) -> Option<String> {
        levels(composer, explicit).0.map(|l| l.version)
    }

    /// The effective level and the composer one.
    fn levels(composer: Option<&str>, explicit: &str) -> (Option<PhpLanguageLevel>, Option<PhpLanguageLevel>) {
        let tmp = tempfile::tempdir().unwrap();
        if let Some(composer) = composer {
            std::fs::write(tmp.path().join("composer.json"), composer).unwrap();
        }
        let mut s = Settings::default();
        s.languages.php.language_level = explicit.into();
        (language_level(tmp.path(), &s), composer_level(tmp.path()))
    }

    fn required(constraint: &str) -> Option<String> {
        level(Some(&serde_json::json!({ "require": { "php": constraint } }).to_string()), "")
    }

    #[test]
    fn lowest_version_require_php_allows() {
        assert_eq!(required("^7.4 || ^8.0").as_deref(), Some("7.4.0"));
        assert_eq!(required("^8.0 || ^7.4").as_deref(), Some("7.4.0"));
        assert_eq!(required(">=7.2 <8.4").as_deref(), Some("7.2.0"));
        assert_eq!(required(">= 7.2, < 8.4").as_deref(), Some("7.2.0"));
        assert_eq!(required("8.1.*").as_deref(), Some("8.1.0"));
        assert_eq!(required("~7.4.3").as_deref(), Some("7.4.3"));
        assert_eq!(required("7.2 - 8.0").as_deref(), Some("7.2.0"));
        assert_eq!(required("^7.3|^8.0").as_deref(), Some("7.3.0"));
        assert_eq!(required(">=8.1@dev").as_deref(), Some("8.1.0"));
        assert_eq!(required("8").as_deref(), Some("8.0.0"));
    }

    #[test]
    fn no_lower_bound_gives_nothing() {
        for constraint in ["*", "<8.0", "", "^7.4 || *", "dev-main"] {
            assert_eq!(required(constraint), None, "{constraint}");
        }
    }

    #[test]
    fn platform_overrides_require() {
        let composer = r#"{"require": {"php": "^8.2"}, "config": {"platform": {"php": "7.2.34"}}}"#;
        assert_eq!(level(Some(composer), "").as_deref(), Some("7.2.34"));
    }

    #[test]
    fn no_requirement_gives_nothing() {
        assert_eq!(level(None, ""), None);
        assert_eq!(level(Some(r#"{"require": {"ext-json": "*"}}"#), ""), None);
        assert_eq!(level(Some("not json"), ""), None);
    }

    #[test]
    fn each_php_version_gets_its_own_intelephense_storage() {
        let data = Path::new("/data");
        let server = |name: &str, options: Value| {
            let mut cfg: LanguageServerConfig =
                toml::from_str(&format!("name = \"{name}\"\ncommand = \"{name}\"")).unwrap();
            if !options.is_null() {
                merge_init_options(&mut cfg, options);
            }
            cfg
        };
        let options = |cfg: &LanguageServerConfig| serde_json::to_value(&cfg.initialization_options).unwrap();

        let mut cfg = server("intelephense", json!({"environment": {"phpVersion": "7.4.0"}, "clearCache": false}));
        configure_intelephense_storage(&mut cfg, data);
        let storage = data.join("lsp").join("intelephense").join("7.4.0");
        assert_eq!(
            options(&cfg),
            json!({"environment": {"phpVersion": "7.4.0"}, "clearCache": false, "storagePath": storage.to_string_lossy()})
        );

        // The version Intelephense reads wins: Settings > Language Servers `settings` over the options.
        let storage_of = |init: Value, settings: Value| {
            let mut cfg = server("intelephense", init);
            cfg.settings = Some(settings);
            configure_intelephense_storage(&mut cfg, data);
            options(&cfg)["storagePath"].clone()
        };
        let path = |v: &str| json!(data.join("lsp").join("intelephense").join(v).to_string_lossy());
        let init = json!({"environment": {"phpVersion": "7.4.0"}});
        assert_eq!(storage_of(init.clone(), json!({"environment": {"phpVersion": "8.3.0"}})), path("8.3.0"));
        assert_eq!(storage_of(init, json!({"other": 1})), path("7.4.0"));
        let nested = json!({"settings": {"intelephense": {"environment": {"phpVersion": "8.0.0"}}}});
        assert_eq!(storage_of(Value::Null, nested), path("8.0.0"));

        // No version, the user's own storage, not a version, another server: unchanged.
        for unchanged in [
            server("intelephense", Value::Null),
            server("intelephense", json!({"environment": {"includePaths": []}})),
            server("intelephense", json!({"environment": {"phpVersion": "8.1.0"}, "storagePath": "/mine"})),
            server("intelephense", json!({"environment": {"phpVersion": "../8.1"}})),
            server("phpactor", json!({"environment": {"phpVersion": "8.1.0"}})),
        ] {
            let mut cfg = unchanged.clone();
            configure_intelephense_storage(&mut cfg, data);
            assert_eq!(cfg, unchanged);
        }
    }

    fn stubs(composer: Option<Value>, configured: &[&str]) -> Option<Vec<String>> {
        let tmp = tempfile::tempdir().unwrap();
        if let Some(composer) = composer {
            std::fs::write(tmp.path().join("composer.json"), composer.to_string()).unwrap();
        }
        let mut s = Settings::default();
        s.languages.php.stubs = configured.iter().map(|s| s.to_string()).collect();
        intelephense_stubs(tmp.path(), &s)
    }

    fn added(stubs: Option<Vec<String>>) -> Vec<String> {
        let stubs = stubs.expect("stubs");
        assert_eq!(stubs[..DEFAULT_STUBS.len()], DEFAULT_STUBS.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        stubs[DEFAULT_STUBS.len()..].to_vec()
    }

    #[test]
    fn required_extensions_and_configured_stubs_follow_the_defaults() {
        let composer = json!({
            "require": {"php": "^8.1", "ext-redis": "*", "ext-json": "*", "monolog/monolog": "^3"},
            "require-dev": {"ext-Imagick": "*", "ext-ffi": "*", "ext-redis": "*"}
        });
        assert_eq!(
            added(stubs(Some(composer), &[" wordpress ", "Redis", ""])),
            ["redis", "imagick", "FFI", "wordpress"]
        );
        assert_eq!(added(stubs(None, &["wordpress"])), ["wordpress"]);
    }

    #[test]
    fn nothing_beyond_the_defaults_sends_nothing() {
        assert_eq!(stubs(None, &[]), None);
        assert_eq!(stubs(Some(json!({"require": {"php": "^8.1"}})), &[]), None);
        // Default stub sets under their extension names: `ext-pdo`, `ext-zend-opcache`, `ext-simplexml`.
        let defaults =
            json!({"require": {"ext-pdo": "*", "ext-zend-opcache": "*", "ext-simplexml": "*", "ext-json": "*"}});
        assert_eq!(stubs(Some(defaults), &["SPL", "core"]), None);
        assert_eq!(stubs(Some(json!("not an object")), &[]), None);
    }

    #[test]
    fn include_paths_resolve_against_the_project() {
        let root = Path::new("/work/module");
        let mut s = Settings::default();
        s.languages.php.include_paths = vec!["../platform".into(), "/opt/prestashop".into(), " ".into()];
        assert_eq!(
            include_paths(root, &s),
            [root.join("../platform").to_string_lossy().into_owned(), "/opt/prestashop".to_string()]
        );
    }

    fn phpstan(root: &Path, s: &Settings) -> Option<Command> {
        let cmd = phpstan_command(root, s, &[root.join("src").join("A.php"), root.join("src").join("B.php")])?;
        assert_eq!(cmd.get_current_dir(), Some(root));
        Some(cmd)
    }

    fn text(s: &std::ffi::OsStr) -> String {
        s.to_string_lossy().into_owned()
    }

    fn env(cmd: &Command) -> Vec<(String, Option<String>)> {
        cmd.get_envs().map(|(k, v)| (text(k), v.map(text))).collect()
    }

    #[test]
    fn phpstan_checks_the_files_on_the_selected_php_without_xdebug() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        assert!(phpstan(root, &s).is_none(), "no vendor/bin/phpstan, no run");

        let bin = root.join("vendor/bin/phpstan");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, "").unwrap();
        let cmd = phpstan(root, &s).unwrap();
        // The PHP on PATH unless one is selected.
        assert_eq!(Path::new(cmd.get_program()).file_stem(), Some("php".as_ref()));
        let file = |name: &str| root.join("src").join(name).to_string_lossy().into_owned();
        assert_eq!(
            cmd.get_args().map(text).collect::<Vec<_>>(),
            [
                &*bin.to_string_lossy(),
                "analyse",
                "--error-format=json",
                "--no-progress",
                &file("A.php"),
                &file("B.php")
            ]
        );
        assert_eq!(env(&cmd), [("XDEBUG_MODE".to_string(), Some("off".to_string()))]);

        // A selected PHP runs PHPStan whatever its name, and is first on PATH for what PHPStan starts.
        let php = root.join("php85/bin").join(crate::exe("php8.5"));
        s.languages.php.interpreter = php.to_string_lossy().into_owned();
        let cmd = phpstan(root, &s).unwrap();
        assert_eq!(cmd.get_program(), php.as_os_str());
        let env = env(&cmd);
        let path = env.iter().find(|(k, _)| k == "PATH").and_then(|(_, v)| v.clone()).expect("PATH");
        assert_eq!(std::env::split_paths(&path).next(), Some(root.join("php85/bin")));
        assert!(env.contains(&("XDEBUG_MODE".to_string(), Some("off".to_string()))));
    }

    #[test]
    fn phpstan_in_a_container_names_every_file_as_the_container_does() {
        let root = Path::new(if cfg!(windows) { "C:/proj" } else { "/proj" });
        let mut s = Settings::default();
        s.languages.php.phpstan_config = "build/phpstan.neon".into();
        let inside = |p: &Path| match p.strip_prefix(root) {
            Ok(rel) => Ok(format!("/app/{}", rel.to_string_lossy().replace('\\', "/"))),
            Err(_) => Err(IdeError::invalid("not mounted")),
        };
        let args = phpstan_container_args(root, &s, &[root.join("src").join("A.php")], &inside).unwrap();
        assert_eq!(
            args,
            [
                "/app/vendor/bin/phpstan",
                "analyse",
                "--error-format=json",
                "--no-progress",
                "--configuration",
                "/app/build/phpstan.neon",
                "/app/src/A.php"
            ]
        );
        s.languages.php.phpstan_config = if cfg!(windows) { "D:/etc/phpstan.neon" } else { "/etc/phpstan.neon" }.into();
        assert!(phpstan_container_args(root, &s, &[], &inside).is_err(), "a configuration the container can't read");
    }

    #[test]
    fn phpstan_uses_the_configuration_file_of_the_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let bin = root.join("vendor/bin/phpstan");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, "").unwrap();
        let args = |config: &str| {
            let mut s = Settings::default();
            s.languages.php.phpstan_config = config.into();
            phpstan(root, &s).unwrap().get_args().map(text).collect::<Vec<_>>()
        };
        let resolved = root.join("build/phpstan.ci.neon").to_string_lossy().into_owned();
        assert_eq!(args(" build/phpstan.ci.neon ")[4..6], ["--configuration".to_string(), resolved]);
        let absolute = if cfg!(windows) { "C:/etc/phpstan.neon" } else { "/etc/phpstan.neon" };
        assert_eq!(args(absolute)[4..6], ["--configuration", absolute]);
        // Empty: PHPStan finds phpstan.neon, phpstan.neon.dist or phpstan.dist.neon itself.
        assert!(!args(" ").iter().any(|a| a.starts_with("--configuration")));
    }

    #[test]
    fn the_xdebug_probe_runs_with_xdebug_off() {
        let php = Path::new("/opt/homebrew/opt/php@8.1/bin/php");
        let project = Path::new("/work/app");
        let cmd = xdebug_command(php, Some(project));
        assert_eq!(cmd.get_program(), php.as_os_str());
        assert_eq!(cmd.get_current_dir(), Some(project), "where a php shim picks the version");
        assert_eq!(
            cmd.get_args().map(text).collect::<Vec<_>>(),
            ["-r", r#"echo PHP_VERSION, "\n", phpversion("xdebug") ?: "";"#]
        );
        assert_eq!(env(&cmd), [("XDEBUG_MODE".to_string(), Some("off".to_string()))]);
        assert_eq!(xdebug_command(php, None).get_current_dir(), None);
    }

    #[test]
    fn the_xdebug_probe_reads_both_versions() {
        let found = |php: &str, xdebug: Option<&str>| Some((php.to_string(), xdebug.map(str::to_string)));
        assert_eq!(parse_xdebug("8.3.14\n3.4.7"), found("8.3.14", Some("3.4.7")));
        assert_eq!(parse_xdebug("8.1.33"), found("8.1.33", None));
        assert_eq!(parse_xdebug("8.1.2-1ubuntu2.14\r\n3.5.0alpha3"), found("8.1.2-1ubuntu2.14", Some("3.5.0alpha3")));
        assert_eq!(parse_xdebug("5.6.40\n2.5.5"), found("5.6.40", Some("2.5.5")));
        // display_startup_errors prints startup warnings before the script's output.
        let warning = "\nWarning: PHP Startup: Unable to load dynamic library 'xdebug.so' in Unknown on line 0";
        assert_eq!(parse_xdebug(&format!("{warning}\n8.1.33")), found("8.1.33", None));
        assert_eq!(parse_xdebug(&format!("{warning}\n8.3.14\n3.4.7")), found("8.3.14", Some("3.4.7")));
    }

    #[test]
    fn the_xdebug_probe_fails_on_other_output() {
        for out in ["", "  ", "Could not open input file: -r", "8.3.14\nnot a version", "PHP", "8"] {
            assert_eq!(parse_xdebug(out), None, "{out:?}");
        }
        let missing = Path::new("/nonexistent/bin/php");
        assert!(xdebug(missing, None).is_err(), "no PHP is an error, not a PHP without Xdebug");
    }

    #[test]
    fn each_level_names_its_source() {
        let found = |version: &str, source| Some(PhpLanguageLevel { version: version.into(), source });
        let require = r#"{"require": {"php": "^7.4"}}"#;
        let platform = r#"{"require": {"php": "^7.4"}, "config": {"platform": {"php": "8.2.1"}}}"#;

        let require_level = found("7.4.0", PhpLevelSource::Require);
        assert_eq!(levels(Some(require), ""), (require_level.clone(), require_level.clone()));
        let platform_level = found("8.2.1", PhpLevelSource::Platform);
        assert_eq!(levels(Some(platform), ""), (platform_level.clone(), platform_level));
        // An explicit level: the composer one is still what Auto would pick.
        assert_eq!(levels(Some(require), "8.1"), (found("8.1.0", PhpLevelSource::Settings), require_level));
        assert_eq!(levels(None, "8.1"), (found("8.1.0", PhpLevelSource::Settings), None));
        assert_eq!(levels(None, ""), (None, None));
        assert_eq!(levels(Some(r#"{"require": {"php": "*"}}"#), ""), (None, None));
    }

    #[test]
    fn explicit_level_wins() {
        let composer = r#"{"require": {"php": "^7.4"}, "config": {"platform": {"php": "7.4.33"}}}"#;
        assert_eq!(level(Some(composer), "8.1").as_deref(), Some("8.1.0"));
        assert_eq!(level(None, " 5.6 ").as_deref(), Some("5.6.0"));
    }
}
