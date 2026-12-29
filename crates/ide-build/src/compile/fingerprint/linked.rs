//! Input validation and cache compatibility for published Maven reactors.
use super::*;

/// Keep the native launch fingerprint (parameters and individual input stamps) rather
/// than only its hash. A sync's display metadata and overridden host variables must
/// not invalidate identical Maven work. Persist hashes of parameter values, never
/// environment values or command-line secrets.
pub(in crate::compile) fn linked_inputs(
    root: &Path,
    projects: &[&maven::MavenProject],
    plan: &BuildPlan,
    repo: Option<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<Option<LaunchFingerprint>> {
    let Some(collected) = collect(root, projects, plan, repo.clone())? else { return Ok(None) };
    let Collected { mut inputs, steps, .. } = collected;
    inputs.extend(projects.iter().flat_map(|p| p.system_paths.iter().cloned()));
    // Keep host session metadata only if the Maven configuration names it.
    // The rest of the environment remains conservative: custom plugins and
    // external tools can consume arbitrary variables.
    let declared = if cfg!(windows) {
        declared_session_environment(root, projects, plan, repo.clone(), cancel)?
    } else {
        Some(BTreeSet::new())
    };
    // Only conventional source trees qualify. Configuration, custom paths
    // and tools retain the full checks, including paths outside the window.
    let producer_dirs: Vec<_> = projects.iter().map(|p| subdir(root, &p.dir)).collect();
    let sources: HashSet<_> = producer_dirs.iter().map(|dir| dir.join("src")).collect();
    let mut files = scan_with(root, inputs, cancel, |path| sources.contains(path) && linked_cache::supported(path))?;
    // Unlike the consumer-only launch scope, the source trees of linked
    // producers can lie outside root. Give their inputs the same content
    // checks as files inside an ordinary project.
    for (path, stamp) in &mut files {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let absolute = root.join(path);
        if let Some((_, _, hash)) = stamp
            && hash.is_none()
            && producer_dirs.iter().any(|dir| absolute.starts_with(dir))
        {
            *hash = Some(content_hash(&absolute)?);
        }
    }

    let mut model: Vec<_> = projects.iter().map(|p| (**p).clone()).collect();
    // The effective POM and the dependency graph are build inputs. Names and the
    // goal catalogue can be refreshed independently by the Maven tool window.
    for p in &mut model {
        p.display_name.clear();
        for plugin in &mut p.plugins {
            plugin.goals.clear();
        }
    }
    model.sort_by(|a, b| a.pom.cmp(&b.pom));
    let mut parts = BTreeMap::from([
        ("workspace".to_owned(), linked_hash(&root)?),
        ("Maven model".to_owned(), linked_hash(&model)?),
        ("Maven command".to_owned(), linked_hash(&steps)?),
    ]);
    if cfg!(windows) && declared.is_some() {
        parts.insert("Windows session environment filter".into(), "v1".into());
    }
    for (i, step) in plan.steps.iter().enumerate() {
        // These are the same host overlays the subprocess receives. Explicit
        // step values win (case-insensitively on Windows), so a shadowed value
        // in the IDE's own environment cannot change the cache.
        for (name, value) in linked_environment(step, declared.as_ref()) {
            let key = format!("environment step {}: {}", i + 1, name.to_string_lossy());
            parts.insert(key, blake3::hash(value.as_encoded_bytes()).to_hex().to_string());
        }
        if let Some(declared) = &declared {
            for name in declared {
                parts.entry(format!("environment step {}: {}", i + 1, name)).or_insert_with(|| "missing".into());
            }
        }
    }
    let parameters = serde_json::to_string(&parts).map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(Some(LaunchFingerprint::new(parameters, files)))
}

/// Operating-system/desktop-session state, not project build configuration.
/// Windows supplies pseudo-environment entries for drive working directories;
/// Explorer/session hosts also inject per-session values. These are allowed to
/// vary on a restart, unless explicitly configured or referenced by Maven.
/// Do not blanket-ignore arbitrary variables or project-specific names.
fn windows_session_environment(name: &str) -> bool {
    name.starts_with('=')
        || matches!(
            name,
            "SESSIONNAME" | "PSMODULEPATH" | "FPS_BROWSER_APP_PROFILE_STRING" | "FPS_BROWSER_USER_PROFILE_STRING"
        )
        || name.strip_prefix("EFC_").is_some_and(|suffix| {
            let Some((pid, id)) = suffix.split_once('_') else { return false };
            !pid.is_empty()
                && !id.is_empty()
                && pid.bytes().all(|b| b.is_ascii_digit())
                && id.bytes().all(|b| b.is_ascii_digit())
        })
}

/// Inspect the same model/POM chain and Maven configuration files used by the
/// build; keep session variables referenced by environment property names,
/// including Maven profile activation and resource filtering configuration.
/// An unreadable or oversized configuration conservatively disables filtering.
fn declared_session_environment(
    root: &Path,
    projects: &[&maven::MavenProject],
    plan: &BuildPlan,
    repo: Option<PathBuf>,
    cancel: &CancellationToken,
) -> IdeResult<Option<BTreeSet<String>>> {
    let repo = plan.steps.first().and_then(named_repository).or(repo);
    let Some(mut files) = maven::model_inputs(root, projects, repo) else { return Ok(None) };
    for step in &plan.steps {
        files.extend(named_settings(step));
        for dir in step.cwd.ancestors() {
            files.extend(launcher_inputs(dir));
            if dir == root {
                break;
            }
        }
        // References may also be passed as an argument or a property value.
    }
    if let Some(home) = dirs::home_dir() {
        files.extend([home.join(".m2/settings.xml"), home.join(".m2/toolchains.xml")]);
    }
    files.sort();
    files.dedup();
    let mut declared = BTreeSet::new();
    let mut collect = |text: &str| {
        let upper = text.to_ascii_uppercase();
        // Tokenize all identifiers, not just ${env.X}: profile properties
        // and scripts/config can spell references in other ways.
        for name in upper.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
            if windows_session_environment(name) {
                declared.insert(name.to_owned());
            }
        }
    };
    for step in &plan.steps {
        for arg in &step.args {
            collect(arg);
        }
        for value in step.env.values() {
            collect(value);
        }
    }
    for file in files {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        match fs::metadata(&file) {
            Ok(meta) if meta.is_file() && meta.len() <= 4 * 1024 * 1024 => {
                match fs::read_to_string(&file) {
                    Ok(text) => collect(&text),
                    // Maven configuration is normally textual. Do not ignore
                    // unknown binary or encoded configuration.
                    Err(_) => return Ok(None),
                }
            }
            Ok(meta) if meta.is_dir() => {
                // A model activation may specify a directory. Only its
                // existence is relevant; it does not declare env properties.
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Ok(None),
        }
    }
    Ok(Some(declared))
}

fn linked_environment(step: &BuildStep, declared: Option<&BTreeSet<String>>) -> BTreeMap<OsString, OsString> {
    let normalize = |name: OsString| {
        if cfg!(windows) { name.to_ascii_uppercase() } else { name }
    };
    let mut environment: BTreeMap<_, _> = ide_core::process::host_vars_in(&step.cwd)
        .map(|(name, value)| (normalize(name), value))
        .filter(|(name, _)| {
            if !cfg!(windows) {
                return true;
            }
            let name = name.to_string_lossy();
            !windows_session_environment(&name) || declared.is_none_or(|names| names.contains(name.as_ref()))
        })
        .collect();
    // An explicit variable is a user build input even when its spelling is
    // also used by the Windows session host.
    for (name, value) in &step.env {
        environment.insert(normalize(OsString::from(name)), OsString::from(value));
    }
    environment
}

pub(in crate::compile) fn linked_hash<T: Serialize + ?Sized>(value: &T) -> IdeResult<String> {
    let mut hash = blake3::Hasher::new();
    serde_json::to_writer(&mut hash, value).map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(hash.finalize().to_hex().to_string())
}

impl LaunchFingerprint {
    pub(crate) fn linked_digest(&self) -> IdeResult<String> {
        linked_hash(self)
    }

    /// A v2 record from before session filtering can be reused only when
    /// every file and every retained parameter exactly matches. This avoids
    /// another expensive package merely to migrate the environment keys.
    pub(in crate::compile) fn same_linked_inputs(&self, current: &Self) -> bool {
        if self == current {
            return true;
        }
        if !cfg!(windows) || self.version != current.version || self.files != current.files {
            return false;
        }
        let (Ok(mut old), Ok(mut new)) = (
            serde_json::from_str::<BTreeMap<String, String>>(&self.parameters),
            serde_json::from_str::<BTreeMap<String, String>>(&current.parameters),
        ) else {
            return false;
        };
        // Only migrate a record if the new scan positively identified the
        // session filter, never when the configuration could not be inspected.
        let marker = "Windows session environment filter";
        if new.get(marker).map(String::as_str) != Some("v1") {
            return false;
        }
        if !old.contains_key(marker) {
            new.remove(marker);
        }
        old.retain(|key, _| {
            if new.contains_key(key) {
                return true;
            }
            !key.strip_prefix("environment step ")
                .and_then(|part| part.split_once(": "))
                .is_some_and(|(_, name)| windows_session_environment(name))
        });
        old == new
    }

    /// Names of changed components, not their values. Limit the log rather than
    /// dumping a large source tree or a user's environment.
    pub(in crate::compile) fn linked_differences(&self, current: &Self) -> Vec<String> {
        let mut changes = Vec::new();
        if self.version != current.version {
            changes.push("fingerprint format".into());
        }
        if self.parameters != current.parameters {
            let before = serde_json::from_str::<BTreeMap<String, String>>(&self.parameters);
            let after = serde_json::from_str::<BTreeMap<String, String>>(&current.parameters);
            match (before, after) {
                (Ok(before), Ok(after)) => {
                    let keys: BTreeSet<_> = before.keys().chain(after.keys()).collect();
                    for key in keys {
                        if before.get(key) != after.get(key) {
                            changes.push(key.clone());
                            if changes.len() >= 20 {
                                return changes;
                            }
                        }
                    }
                }
                _ => changes.push("parameters".into()),
            }
        }
        let paths: BTreeSet<_> = self.files.keys().chain(current.files.keys()).collect();
        for path in paths {
            if self.files.get(path) != current.files.get(path) {
                changes.push(format!("file: {}", path.display()));
                if changes.len() >= 20 {
                    break;
                }
            }
        }
        changes
    }
}
