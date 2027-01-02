use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub path: ide_core::IpcPath,
    pub name: String,
    pub opened_at_ms: f64,
    /// Git branch shown on the welcome screen. Persisted as of last open; [`RecentProjects::list_live`]
    /// refreshes it from `.git/HEAD` when the list is shown.
    pub branch: Option<String>,
    /// The name of the repository this folder is a linked worktree of (set by [`with_live_branches`]).
    #[serde(default)]
    pub worktree_of: Option<String>,
    /// The local folder no longer exists (set by [`with_live_branches`] when the list is shown): the
    /// welcome screen shows the entry as unavailable.
    #[serde(default)]
    pub missing: bool,
}

pub const MAX_RECENT_PROJECTS: usize = 30;

/// A named group of recent projects on the welcome screen (New Project Group…, Move to Group).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentProjectGroup {
    pub name: String,
    /// Its projects, in the order they were added.
    pub paths: Vec<ide_core::IpcPath>,
    #[serde(default = "expanded")]
    pub expanded: bool,
}

fn expanded() -> bool {
    true
}

/// Persisted at `<app-config>/recent.json`, newest first; groups at `<app-config>/recent-groups.json`.
pub struct RecentProjects {
    file: PathBuf,
    items: Mutex<Vec<RecentProject>>,
    groups_file: PathBuf,
    groups: Mutex<Vec<RecentProjectGroup>>,
    /// How many ungrouped projects the list keeps; 1 at least, [`MAX_RECENT_PROJECTS`] by default
    /// (Settings › General › Project › recent projects limit).
    max: AtomicUsize,
}

fn read_json<T: serde::de::DeserializeOwned>(file: &Path) -> Option<T> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| tracing::warn!("{} is invalid, ignoring: {e}", file.display()))
            .ok(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            tracing::warn!("cannot read {}: {e}", file.display());
            None
        }
    }
}

fn write_json<T: Serialize + ?Sized>(file: &Path, value: &T) -> IdeResult<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_vec_pretty(value).map_err(|e| IdeError::internal(e.to_string()))?;
    ide_vfs::write_atomic(file, &json)?;
    Ok(())
}

/// Each path in one group at most (the first keeps it), group names trimmed and unique.
fn normalize(groups: Vec<RecentProjectGroup>) -> Vec<RecentProjectGroup> {
    let mut paths = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    groups
        .into_iter()
        .filter_map(|mut g| {
            g.name = g.name.trim().to_owned();
            if g.name.is_empty() || !names.insert(g.name.clone()) {
                return None;
            }
            g.paths.retain(|p| paths.insert(p.clone()));
            Some(g)
        })
        .collect()
}

/// Keeps the newest [`MAX_RECENT_PROJECTS`] projects outside groups; grouped ones stay.
fn cap(items: &mut Vec<RecentProject>, groups: &[RecentProjectGroup], max: usize) {
    let mut ungrouped = 0;
    items.retain(|p| {
        if groups.iter().any(|g| g.paths.contains(&p.path)) {
            return true;
        }
        ungrouped += 1;
        ungrouped <= max
    });
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// The git directory for `project`: `.git/` or the path in a worktree's `.git` file (`gitdir: …`).
fn git_dir(project: &Path) -> Option<PathBuf> {
    let dot = project.join(".git");
    let meta = std::fs::symlink_metadata(&dot).ok()?;
    if meta.file_type().is_dir() {
        return Some(dot);
    }
    if !meta.file_type().is_file() {
        return None;
    }
    let text = std::fs::read_to_string(&dot).ok()?;
    let raw = text.lines().find_map(|line| line.strip_prefix("gitdir:"))?.trim();
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    Some(if path.is_absolute() { path } else { project.join(path) })
}

/// The name of the repository `project` is a linked worktree of: its Git directory is
/// `<repository>/.git/worktrees/<id>`, or `<repository>.git/worktrees/<id>` of a bare one.
fn worktree_repository(project: &Path) -> Option<String> {
    let dir = git_dir(project)?;
    let dir = ide_core::canonicalize(&dir).unwrap_or(dir);
    let worktrees = dir.parent().filter(|parent| parent.ends_with("worktrees"))?;
    let common = worktrees.parent()?;
    let repository = if common.ends_with(".git") { common.parent()? } else { common };
    let name = repository.file_name()?.to_string_lossy();
    Some(name.strip_suffix(".git").filter(|name| !name.is_empty()).unwrap_or(&name).to_owned())
}

/// Branch name, or a short commit when detached. `Err` when HEAD cannot be read (keep the stored value).
fn read_head_branch(project: &Path) -> Result<Option<String>, ()> {
    let head = std::fs::read_to_string(git_dir(project).ok_or(())?.join("HEAD")).map_err(|_| ())?;
    let head = head.trim();
    if head.is_empty() {
        return Ok(None);
    }
    if let Some(reference) = head.strip_prefix("ref:") {
        let reference = reference.trim();
        if let Some(branch) = reference.strip_prefix("refs/heads/") {
            return Ok(if branch.is_empty() { None } else { Some(branch.to_owned()) });
        }
        // Other symbolic refs (rare for HEAD) are not a branch name.
        return Ok(None);
    }
    // Detached HEAD: object id — show a short commit, never the previous branch.
    let short = head.get(..7).unwrap_or(head);
    Ok(if short.is_empty() { None } else { Some(short.to_owned()) })
}

/// Overlay each entry's `branch` from `.git/HEAD` when readable; otherwise keep the stored value.
/// A linked worktree also names its repository.
pub fn with_live_branches(mut items: Vec<RecentProject>) -> Vec<RecentProject> {
    for item in &mut items {
        if let Ok(branch) = read_head_branch(item.path.as_ref()) {
            item.branch = branch;
            item.worktree_of = worktree_repository(item.path.as_ref());
        } else if is_missing(item.path.as_ref()) {
            // A deleted repository has no branch to show.
            item.missing = true;
            item.branch = None;
        }
    }
    items
}

/// A local project folder that is gone. Remote locations (`ssh://`, `wsl://`, `devcontainer://`)
/// and WSL shares, which a stopped distribution only hides, never count as missing.
fn is_missing(path: &Path) -> bool {
    let text = path.to_string_lossy();
    // Stored paths may use `/` (`//wsl.localhost/Ubuntu/...`); host names ignore case.
    let unc = text.replace('/', r"\").to_ascii_lowercase();
    let wsl = unc.starts_with(r"\\wsl$") || unc.starts_with(r"\\wsl.localhost");
    path.is_absolute() && !text.contains("://") && !wsl && !path.exists()
}

fn folder_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

/// What importing a JetBrains IDE's recent projects did (or, as a preview, would do).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct JetBrainsRecentImport {
    /// Projects added to the recent projects.
    pub imported: u32,
    /// Projects left out because their folder no longer exists.
    pub missing: u32,
    /// Project groups added.
    pub groups: u32,
}

/// A recent project as a JetBrains IDE keeps it in `options/recentProjects.xml`.
#[derive(Debug, Default, PartialEq)]
struct JetBrainsRecent {
    path: String,
    name: Option<String>,
    opened_at_ms: f64,
    /// Opened but not listed (LightEdit, a file opened alone): the IDE does not show it.
    hidden: bool,
}

#[derive(Debug, Default, PartialEq)]
struct JetBrainsGroup {
    name: String,
    paths: Vec<String>,
    expanded: bool,
}

/// The `RecentProjectsManager` state: `additionalInfo` entries (path → `RecentProjectMetaInfo`) and
/// `groups` (`ProjectGroup` with `name`, `expanded` and its `projects`).
fn parse_jetbrains_recent(xml: &str) -> (Vec<JetBrainsRecent>, Vec<JetBrainsGroup>) {
    use quick_xml::{Reader, XmlVersion, events::Event};
    let mut reader = Reader::from_str(xml);
    let (mut projects, mut groups) = (Vec::new(), Vec::new());
    let mut project: Option<JetBrainsRecent> = None;
    let mut group: Option<JetBrainsGroup> = None;
    loop {
        let (tag, empty) = match reader.read_event() {
            Ok(Event::Start(tag)) => (tag, false),
            Ok(Event::Empty(tag)) => (tag, true),
            Ok(Event::End(tag)) => {
                match tag.local_name().as_ref() {
                    "entry" => projects.extend(project.take()),
                    "ProjectGroup" => groups.extend(group.take()),
                    _ => {}
                }
                continue;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => continue,
        };
        let attr = |key: &str| {
            tag.attributes()
                .flatten()
                .find(|a| a.key.as_ref() == key)
                .and_then(|a| a.normalized_value(XmlVersion::Implicit1_0).ok().map(|v| v.into_owned()))
        };
        match tag.local_name().as_ref() {
            "entry" if !empty && group.is_none() => {
                project = attr("key").map(|path| JetBrainsRecent { path, ..Default::default() });
            }
            "RecentProjectMetaInfo" => {
                if let Some(p) = &mut project {
                    p.hidden = attr("hidden").as_deref() == Some("true");
                }
            }
            "ProjectGroup" if !empty => group = Some(JetBrainsGroup::default()),
            "option" => {
                let (name, value) = (attr("name"), attr("value"));
                if let Some(g) = &mut group {
                    match (name.as_deref(), value) {
                        (Some("name"), Some(v)) => g.name = v,
                        (Some("expanded"), Some(v)) => g.expanded = v == "true",
                        // `<option name="projects"><list><option value="…"/>`.
                        (None, Some(v)) => g.paths.push(v),
                        _ => {}
                    }
                } else if let Some(p) = &mut project {
                    match (name.as_deref(), value) {
                        (Some("customProjectName"), Some(v)) => p.name = Some(v),
                        // Older IDEs.
                        (Some("displayName"), Some(v)) if p.name.is_none() => p.name = Some(v),
                        (Some("projectOpenTimestamp" | "activationTimestamp"), Some(v)) => {
                            p.opened_at_ms = p.opened_at_ms.max(v.parse().unwrap_or(0.0));
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    (projects, groups)
}

/// A path of `recentProjects.xml`: `$USER_HOME$` is `home`, `$APPLICATION_CONFIG_DIR$` the IDE's settings
/// folder `config`; Windows paths are stored with `/`. `None` for other path variables or a relative path.
fn expand_jetbrains_path(raw: &str, home: Option<&Path>, config: &Path) -> Option<PathBuf> {
    let (base, rest) = if let Some(rest) = raw.strip_prefix("$USER_HOME$") {
        (Some(home?), rest)
    } else if let Some(rest) = raw.strip_prefix("$APPLICATION_CONFIG_DIR$") {
        (Some(config), rest)
    } else {
        (None, raw)
    };
    if rest.contains('$') {
        return None;
    }
    let rest = if cfg!(windows) { rest.replace('/', "\\") } else { rest.to_owned() };
    // `home` and `config` are absolute already; only a path without a variable is checked.
    match base {
        Some(base) => Some(base.join(rest.trim_start_matches(['/', '\\']))),
        None => Some(PathBuf::from(rest)).filter(|p| p.is_absolute()),
    }
}

impl RecentProjects {
    pub fn load(config_dir: &Path) -> Self {
        let file = config_dir.join("recent.json");
        let groups_file = config_dir.join("recent-groups.json");
        let mut items: Vec<RecentProject> = read_json(&file).unwrap_or_default();
        let mut groups = normalize(read_json(&groups_file).unwrap_or_default());
        items.sort_by(|a, b| b.opened_at_ms.total_cmp(&a.opened_at_ms));
        let mut seen = std::collections::HashSet::new();
        items.retain(|p| seen.insert(p.path.clone()));
        cap(&mut items, &groups, MAX_RECENT_PROJECTS);
        // A group lists only projects that are still recent.
        for g in &mut groups {
            g.paths.retain(|p| items.iter().any(|i| i.path == *p));
        }
        Self {
            file,
            items: Mutex::new(items),
            groups_file,
            groups: Mutex::new(groups),
            max: AtomicUsize::new(MAX_RECENT_PROJECTS),
        }
    }

    pub fn list(&self) -> Vec<RecentProject> {
        self.items.lock().clone()
    }

    /// Like [`list`], but each `branch` is refreshed from that project's `.git/HEAD` when readable.
    pub fn list_live(&self) -> Vec<RecentProject> {
        with_live_branches(self.list())
    }

    /// The current cap on ungrouped projects.
    pub fn max(&self) -> usize {
        self.max.load(Ordering::Relaxed)
    }

    /// Caps the list at `max` ungrouped projects (1 at least); trims and persists when the new cap
    /// is lower than what is stored. Grouped projects stay regardless of the cap.
    pub fn set_max(&self, max: usize) -> IdeResult<()> {
        self.max.store(max.max(1), Ordering::Relaxed);
        let mut items = self.items.lock();
        let before = items.len();
        cap(&mut items, &self.groups.lock(), self.max());
        if items.len() != before {
            self.persist(&items)?;
        }
        Ok(())
    }

    pub fn groups(&self) -> Vec<RecentProjectGroup> {
        self.groups.lock().clone()
    }

    /// Replaces the groups (paths that are not recent projects are dropped).
    pub fn set_groups(&self, groups: Vec<RecentProjectGroup>) -> IdeResult<Vec<RecentProjectGroup>> {
        let items = self.items.lock();
        let mut groups = normalize(groups);
        for g in &mut groups {
            g.paths.retain(|p| items.iter().any(|i| i.path == *p));
        }
        write_json(&self.groups_file, &groups)?;
        *self.groups.lock() = groups.clone();
        Ok(groups)
    }

    /// Moves (or adds) `path` to the top of the list.
    pub fn touch(&self, path: &Path, branch: Option<String>) -> IdeResult<()> {
        let mut items = self.items.lock();
        items.retain(|p| p.path != path);
        let name = folder_name(path);
        items.insert(
            0,
            RecentProject {
                path: path.into(),
                name,
                opened_at_ms: now_ms(),
                branch,
                worktree_of: None,
                missing: false,
            },
        );
        cap(&mut items, &self.groups.lock(), self.max());
        self.persist(&items)
    }

    /// Shows `path` as `name` (File › Rename Project…); `None` restores its folder name.
    pub fn rename(&self, path: &Path, name: Option<&str>) -> IdeResult<()> {
        let mut items = self.items.lock();
        let Some(item) = items.iter_mut().find(|p| p.path == path) else { return Ok(()) };
        let name = name.map(str::to_owned).unwrap_or_else(|| folder_name(path));
        if item.name == name {
            return Ok(());
        }
        item.name = name;
        self.persist(&items)
    }

    pub fn remove(&self, path: &Path) -> IdeResult<()> {
        let mut items = self.items.lock();
        let before = items.len();
        items.retain(|p| p.path != path);
        if items.len() == before {
            return Ok(());
        }
        self.persist(&items)?;
        let mut groups = self.groups.lock();
        if groups.iter().any(|g| g.paths.iter().any(|p| p == path)) {
            for g in groups.iter_mut() {
                g.paths.retain(|p| p != path);
            }
            write_json(&self.groups_file, &*groups)?;
        }
        Ok(())
    }

    /// Adds the recent projects and project groups of a JetBrains IDE (`xml`: its
    /// `options/recentProjects.xml`; `config`: its settings folder). Projects already recent keep their
    /// entry, folders that are gone are left out, and the groups made here are kept: an imported group
    /// whose name is taken gets a number, and one whose projects are all grouped already is not added.
    /// `dry_run` only counts.
    pub fn import_jetbrains(
        &self,
        xml: &str,
        home: Option<&Path>,
        config: &Path,
        dry_run: bool,
    ) -> IdeResult<JetBrainsRecentImport> {
        let (projects, jetbrains_groups) = parse_jetbrains_recent(xml);
        let mut summary = JetBrainsRecentImport::default();
        let mut items = self.items.lock();
        let mut groups = self.groups.lock();
        let mut new_items = items.clone();
        let mut added = Vec::new();
        for p in projects.into_iter().filter(|p| !p.hidden) {
            let Some(path) = expand_jetbrains_path(&p.path, home, config).filter(|path| !is_missing(path)) else {
                summary.missing += 1;
                continue;
            };
            if new_items.iter().any(|i| i.path == path) {
                continue;
            }
            let name = p.name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| folder_name(&path));
            new_items.push(RecentProject {
                path: path.as_path().into(),
                name,
                opened_at_ms: p.opened_at_ms,
                branch: None,
                worktree_of: None,
                missing: false,
            });
            added.push(path);
        }
        new_items.sort_by(|a, b| b.opened_at_ms.total_cmp(&a.opened_at_ms));

        let mut new_groups = groups.clone();
        for g in jetbrains_groups {
            let base = g.name.trim().to_owned();
            if base.is_empty() {
                continue;
            }
            let mut name = base.clone();
            for n in 2.. {
                if !new_groups.iter().any(|existing| existing.name == name) {
                    break;
                }
                name = format!("{base} {n}");
            }
            let paths = g
                .paths
                .iter()
                .filter_map(|raw| expand_jetbrains_path(raw, home, config))
                .filter(|path| new_items.iter().any(|i| i.path == *path))
                .map(|path| path.as_path().into())
                .collect();
            new_groups.push(RecentProjectGroup { name, paths, expanded: g.expanded });
        }
        // Existing groups are normalized already, so they keep their place and their projects.
        let mut new_groups = normalize(new_groups);
        let existing = groups.len();
        let mut index = 0;
        new_groups.retain(|g| {
            index += 1;
            index <= existing || !g.paths.is_empty()
        });
        cap(&mut new_items, &new_groups, self.max());
        summary.imported = added.iter().filter(|p| new_items.iter().any(|i| i.path == **p)).count() as u32;
        summary.groups = (new_groups.len() - existing) as u32;
        if dry_run {
            return Ok(summary);
        }
        if summary.imported > 0 {
            self.persist(&new_items)?;
            *items = new_items;
        }
        if summary.groups > 0 {
            write_json(&self.groups_file, &new_groups)?;
            *groups = new_groups;
        }
        Ok(summary)
    }

    pub fn paths(&self) -> Vec<PathBuf> {
        self.list().into_iter().map(|p| p.path.into_path_buf()).collect()
    }

    fn persist(&self, items: &[RecentProject]) -> IdeResult<()> {
        write_json(&self.file, items)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_shares_stored_with_forward_slashes_are_never_missing() {
        for path in
            [r"\\wsl.localhost\Ubuntu\home\me\gone", "//wsl.localhost/Ubuntu/home/me/gone", "//WSL$/Ubuntu/gone"]
        {
            assert!(!is_missing(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn configured_max_trims_ungrouped_but_keeps_grouped() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("config");
        let recent = RecentProjects::load(&cfg);
        for i in 0..10 {
            recent.touch(&PathBuf::from(format!("/p/proj{i}")), None).unwrap();
        }
        recent
            .set_groups(vec![RecentProjectGroup {
                name: "work".into(),
                paths: vec!["/p/proj9".into()],
                expanded: true,
            }])
            .unwrap();
        recent.set_max(3).unwrap();
        let list = recent.list();
        assert_eq!(list.len(), 4, "3 ungrouped + the grouped proj9");
        assert!(list.iter().any(|p| p.path == PathBuf::from("/p/proj9")));
        let reloaded = RecentProjects::load(&cfg);
        // The trimmed list persists; `load` restores the default cap, callers apply the setting.
        assert_eq!(reloaded.list().len(), 4);
        assert_eq!(reloaded.max(), MAX_RECENT_PROJECTS);
    }

    #[test]
    fn newest_first_capped_and_persisted() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("config");
        let recent = RecentProjects::load(&cfg);
        assert!(recent.list().is_empty());
        for i in 0..35 {
            recent.touch(&PathBuf::from(format!("/p/proj{i}")), None).unwrap();
        }
        recent.touch(Path::new("/p/proj3"), Some("main".into())).unwrap();
        let list = recent.list();
        assert_eq!(list.len(), MAX_RECENT_PROJECTS);
        assert_eq!(list[0].path, PathBuf::from("/p/proj3"));
        assert_eq!(list[0].name, "proj3");
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].path, PathBuf::from("/p/proj34"));

        recent.remove(Path::new("/p/proj34")).unwrap();
        let reloaded = RecentProjects::load(&cfg);
        assert_eq!(reloaded.paths(), recent.paths());
        assert_eq!(reloaded.list().len(), MAX_RECENT_PROJECTS - 1);
        assert!(!reloaded.paths().contains(&PathBuf::from("/p/proj34")));

        std::fs::write(cfg.join("recent.json"), "not json").unwrap();
        assert!(RecentProjects::load(&cfg).list().is_empty());
    }

    #[test]
    fn groups_keep_their_projects_and_survive_a_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let recent = RecentProjects::load(tmp.path());
        for i in 0..3 {
            recent.touch(&PathBuf::from(format!("/p/proj{i}")), None).unwrap();
        }
        let group = |name: &str, paths: &[&str]| RecentProjectGroup {
            name: name.into(),
            paths: paths.iter().map(|p| PathBuf::from(p).into()).collect(),
            expanded: true,
        };
        let saved = recent
            .set_groups(vec![
                group(" Work ", &["/p/proj0", "/p/gone"]),
                group("Work", &["/p/proj1"]),
                group("Oss", &["/p/proj0", "/p/proj2"]),
                group("  ", &[]),
            ])
            .unwrap();
        // Trimmed, unique names; each project in one group; only recent projects.
        assert_eq!(saved, vec![group("Work", &["/p/proj0"]), group("Oss", &["/p/proj2"])]);
        assert_eq!(RecentProjects::load(tmp.path()).groups(), saved);

        // A grouped project outlives the cap; removing it from recent projects ungroups it.
        for i in 3..40 {
            recent.touch(&PathBuf::from(format!("/p/proj{i}")), None).unwrap();
        }
        let paths = recent.paths();
        assert_eq!(paths.len(), MAX_RECENT_PROJECTS + 2);
        assert!(paths.contains(&PathBuf::from("/p/proj0")) && paths.contains(&PathBuf::from("/p/proj2")));
        recent.remove(Path::new("/p/proj2")).unwrap();
        assert_eq!(RecentProjects::load(tmp.path()).groups(), vec![group("Work", &["/p/proj0"]), group("Oss", &[])]);
    }

    #[test]
    fn rename_shows_a_custom_name_until_reset() {
        let tmp = tempfile::tempdir().unwrap();
        let recent = RecentProjects::load(tmp.path());
        recent.touch(Path::new("/p/app"), None).unwrap();
        recent.rename(Path::new("/p/app"), Some("Shop Backend")).unwrap();
        recent.rename(Path::new("/p/unknown"), Some("x")).unwrap();
        assert_eq!(RecentProjects::load(tmp.path()).list()[0].name, "Shop Backend");
        recent.rename(Path::new("/p/app"), None).unwrap();
        assert_eq!(recent.list()[0].name, "app");
        assert_eq!(recent.list().len(), 1);
    }

    const JETBRAINS_RECENT: &str = r#"<application>
  <component name="RecentProjectsManager">
    <option name="additionalInfo">
      <map>
        <entry key="$USER_HOME$/code/alpha">
          <value>
            <RecentProjectMetaInfo frameTitle="alpha – main.rs" projectWorkspaceId="w1">
              <option name="activationTimestamp" value="1700000005000" />
              <option name="colorInfo"><RecentProjectColorInfo associatedIndex="1" /></option>
              <option name="customProjectName" value="Alpha Service" />
              <option name="projectOpenTimestamp" value="1700000001000" />
            </RecentProjectMetaInfo>
          </value>
        </entry>
        <entry key="$USER_HOME$/code/beta">
          <value>
            <RecentProjectMetaInfo>
              <option name="displayName" value="beta-old-name" />
              <option name="projectOpenTimestamp" value="1700000003000" />
            </RecentProjectMetaInfo>
          </value>
        </entry>
        <entry key="$USER_HOME$/code/gone">
          <value><RecentProjectMetaInfo /></value>
        </entry>
        <entry key="$APPLICATION_CONFIG_DIR$/light-edit">
          <value><RecentProjectMetaInfo hidden="true" /></value>
        </entry>
        <entry key="$PROJECT_DIR$/x">
          <value><RecentProjectMetaInfo /></value>
        </entry>
      </map>
    </option>
    <option name="groups">
      <list>
        <ProjectGroup>
          <option name="expanded" value="true" />
          <option name="name" value="Work" />
          <option name="projects">
            <list>
              <option value="$USER_HOME$/code/alpha" />
              <option value="$USER_HOME$/code/gone" />
            </list>
          </option>
        </ProjectGroup>
        <ProjectGroup>
          <option name="name" value="Empty" />
        </ProjectGroup>
      </list>
    </option>
    <option name="lastOpenedProject" value="$USER_HOME$/code/alpha" />
  </component>
</application>"#;

    #[test]
    fn parses_jetbrains_recent_projects_and_groups() {
        let (projects, groups) = parse_jetbrains_recent(JETBRAINS_RECENT);
        assert_eq!(projects.len(), 5);
        assert_eq!(
            projects[0],
            JetBrainsRecent {
                path: "$USER_HOME$/code/alpha".into(),
                name: Some("Alpha Service".into()),
                opened_at_ms: 1700000005000.0,
                hidden: false,
            }
        );
        assert_eq!(projects[1].name.as_deref(), Some("beta-old-name"));
        assert!(projects[3].hidden);
        assert_eq!(
            groups,
            vec![
                JetBrainsGroup {
                    name: "Work".into(),
                    paths: vec!["$USER_HOME$/code/alpha".into(), "$USER_HOME$/code/gone".into()],
                    expanded: true,
                },
                JetBrainsGroup { name: "Empty".into(), paths: vec![], expanded: false },
            ]
        );
    }

    #[test]
    fn expands_jetbrains_path_variables() {
        let (home, config) = (Path::new("/home/me"), Path::new("/cfg/IDE"));
        assert_eq!(expand_jetbrains_path("$USER_HOME$/a/b", Some(home), config), Some(home.join("a").join("b")));
        assert_eq!(expand_jetbrains_path("$APPLICATION_CONFIG_DIR$/x", Some(home), config), Some(config.join("x")));
        assert_eq!(expand_jetbrains_path("$USER_HOME$", Some(home), config), Some(home.to_path_buf()));
        assert_eq!(expand_jetbrains_path("$USER_HOME$/a", None, config), None);
        assert_eq!(expand_jetbrains_path("$PROJECT_DIR$/a", Some(home), config), None);
        assert_eq!(expand_jetbrains_path("relative/a", Some(home), config), None);
        #[cfg(windows)]
        assert_eq!(expand_jetbrains_path("C:/Users/me/a", Some(home), config), Some(PathBuf::from(r"C:\Users\me\a")));
    }

    #[test]
    fn jetbrains_import_merges_without_touching_existing_groups() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        for p in ["code/alpha", "code/beta", "mine"] {
            std::fs::create_dir_all(home.join(p)).unwrap();
        }
        let (alpha, beta, mine) = (home.join("code/alpha"), home.join("code/beta"), home.join("mine"));
        let cfg = tmp.path().join("config");
        let recent = RecentProjects::load(&cfg);
        recent.touch(&mine, None).unwrap();
        recent.touch(&beta, None).unwrap();
        let own = RecentProjectGroup { name: "Work".into(), paths: vec![mine.as_path().into()], expanded: true };
        recent.set_groups(vec![own.clone()]).unwrap();
        let ide = tmp.path().join("IDE");

        let preview = recent.import_jetbrains(JETBRAINS_RECENT, Some(&home), &ide, true).unwrap();
        let expected = JetBrainsRecentImport { imported: 1, missing: 2, groups: 1 };
        assert_eq!(preview, expected);
        assert_eq!(recent.list().len(), 2, "a preview changes nothing");

        assert_eq!(recent.import_jetbrains(JETBRAINS_RECENT, Some(&home), &ide, false).unwrap(), expected);
        let reloaded = RecentProjects::load(&cfg);
        let list = reloaded.list();
        let item = |p: &Path| list.iter().find(|i| i.path.as_ref() == p).unwrap();
        assert_eq!(item(&alpha).name, "Alpha Service");
        assert_eq!(item(&alpha).opened_at_ms, 1700000005000.0);
        // Already recent: keeps its own entry.
        assert_eq!(item(&beta).name, "beta");
        assert_eq!(list.len(), 3);
        // The group made here stays; the imported one gets a free name and only the imported projects.
        let imported =
            RecentProjectGroup { name: "Work 2".into(), paths: vec![alpha.as_path().into()], expanded: true };
        assert_eq!(reloaded.groups(), vec![own.clone(), imported.clone()]);

        // Importing again adds nothing.
        let again = recent.import_jetbrains(JETBRAINS_RECENT, Some(&home), &ide, false).unwrap();
        assert_eq!(again, JetBrainsRecentImport { imported: 0, missing: 2, groups: 0 });
        assert_eq!(RecentProjects::load(&cfg).groups(), vec![own, imported]);
    }

    fn write_head(git_dir: &Path, contents: &str) {
        std::fs::create_dir_all(git_dir).unwrap();
        std::fs::write(git_dir.join("HEAD"), contents).unwrap();
    }

    #[test]
    fn list_live_reads_branch_from_head_and_keeps_stored_when_unreadable() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        write_head(&repo.join(".git"), "ref: refs/heads/feature/list-live\n");
        let plain = tmp.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();

        let recent = RecentProjects::load(tmp.path().join("config").as_path());
        recent.touch(&repo, Some("stale".into())).unwrap();
        recent.touch(&plain, Some("kept".into())).unwrap();

        let live = recent.list_live();
        let by_path = |p: &Path| live.iter().find(|i| i.path.as_ref() == p).unwrap();
        assert_eq!(by_path(&repo).branch.as_deref(), Some("feature/list-live"));
        assert_eq!(by_path(&plain).branch.as_deref(), Some("kept"));
        assert_eq!(recent.list().iter().find(|i| i.path.as_ref() == repo).unwrap().branch.as_deref(), Some("stale"));
    }

    #[test]
    fn list_live_marks_deleted_folders_missing_without_their_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let gone = tmp.path().join("removed-worktree");
        write_head(&gone.join(".git"), "ref: refs/heads/feature-x\n");
        let plain = tmp.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        let recent = RecentProjects::load(tmp.path().join("config").as_path());
        recent.touch(&gone, Some("feature-x".into())).unwrap();
        recent.touch(&plain, Some("kept".into())).unwrap();
        recent.touch(Path::new("ssh://server/home/me/app"), None).unwrap();
        std::fs::remove_dir_all(&gone).unwrap();

        let live = recent.list_live();
        let by_path = |p: &Path| live.iter().find(|i| i.path.as_ref() == p).unwrap();
        assert!(by_path(&gone).missing);
        assert_eq!(by_path(&gone).branch, None);
        assert!(!by_path(&plain).missing);
        assert_eq!(by_path(&plain).branch.as_deref(), Some("kept"));
        assert!(!by_path(Path::new("ssh://server/home/me/app")).missing, "remote locations are not checked");
        // Only the shown list: the saved one keeps the last branch.
        let stored = recent.list();
        let stored = stored.iter().find(|i| i.path.as_ref() == gone).unwrap();
        assert!(!stored.missing);
        assert_eq!(stored.branch.as_deref(), Some("feature-x"));
    }

    #[test]
    fn list_live_names_the_repository_of_a_linked_worktree_only() {
        let tmp = tempfile::tempdir().unwrap();
        let head = "ref: refs/heads/fix\n";
        let linked = |name: &str, git_dir: &str| {
            let project = tmp.path().join(name);
            write_head(&tmp.path().join(git_dir), head);
            std::fs::create_dir_all(&project).unwrap();
            std::fs::write(project.join(".git"), format!("gitdir: {}\n", tmp.path().join(git_dir).display())).unwrap();
            project
        };
        let repository = tmp.path().join("shop");
        write_head(&repository.join(".git"), head);
        let recent = RecentProjects::load(tmp.path().join("config").as_path());
        for (project, expected) in [
            (linked("tmp-a1b2", "shop/.git/worktrees/tmp-a1b2"), Some("shop")),
            (linked("bare-fix", "api.git/worktrees/bare-fix"), Some("api")),
            (linked("submodule", "shop/.git/modules/submodule"), None),
            (repository, None),
        ] {
            recent.touch(&project, None).unwrap();
            let live = recent.list_live();
            let entry = live.iter().find(|i| i.path.as_ref() == project).unwrap();
            assert_eq!(entry.worktree_of.as_deref(), expected, "{}", project.display());
            assert_eq!(entry.branch.as_deref(), Some("fix"));
        }
        assert!(recent.list().iter().all(|i| i.worktree_of.is_none()), "only the shown list has it");
    }

    #[test]
    fn list_live_follows_worktree_gitdir_and_shows_short_detached_head() {
        let tmp = tempfile::tempdir().unwrap();
        let main = tmp.path().join("main");
        let wt = tmp.path().join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        let wt_git = main.join(".git/worktrees/wt");
        write_head(&wt_git, "abcdefghijklmnopqrstuvwxyz0123456789abcd\n");
        std::fs::write(wt.join(".git"), "gitdir: ../main/.git/worktrees/wt\n").unwrap();

        assert_eq!(read_head_branch(&wt).unwrap().as_deref(), Some("abcdefg"));
        assert_eq!(worktree_repository(&wt).as_deref(), Some("main"));

        let recent = RecentProjects::load(tmp.path().join("config").as_path());
        recent.touch(&wt, Some("old-branch".into())).unwrap();
        assert_eq!(recent.list_live()[0].branch.as_deref(), Some("abcdefg"));
    }
}
