//! Which folders a walk of a project enters.
//!
//! `/proj/*` or `/proj/lib/` in the repository a project is in says that this repository doesn't track
//! the repository `proj/lib`, not that a user who opens `proj` doesn't want to see it. So where a rule
//! above the project says a repository is, it doesn't hide it, and below it the rules are those of any
//! other repository. A rule for a name in any folder (`build/`, `**/vcpkg/`) hides a repository too, and
//! an ordinary folder is governed by the outer repository, as in Git.
//!
//! The same holds for a project that is a repository itself: its own `/lib/` doesn't hide the repository
//! `lib`. Only the repositories such a rule matches are shown, not those deeper in an ignored folder.

use ide_core::ignored::inside_git_repo;
use ide_core::project_roots::{is_linked_worktree, repository_git_dir};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{IncrementalIgnore, Match, WalkBuilder};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// What a walk does with a folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Folder {
    /// It lists its files; the index is that of the ignore files in force.
    Shown(usize),
    /// It only looks for repositories below it.
    Through,
    Closed,
}

/// The ignore rules of a walk from one folder. The answer for a folder doesn't depend on how it was
/// reached, so it also judges a path found in another way (an open file, one that changed).
#[derive(Clone)]
pub struct WalkRules {
    /// That of the start, then those of the repositories only the rules above the project match.
    matchers: Vec<(PathBuf, IncrementalIgnore)>,
    /// Those of the repositories as built, for the clones of this: each thread of a walk has one.
    built: Arc<Mutex<HashMap<PathBuf, IncrementalIgnore>>>,
    above: Option<RulesAbove>,
    /// The repositories the project, a repository itself, ignores by their path only.
    ignored_by_path: Arc<[PathBuf]>,
    folders: HashMap<PathBuf, Folder>,
}

impl WalkRules {
    /// For a walk from `start`, which is `project` or a folder in it. It leaves the content roots
    /// `walked_apart` to walks of their own when rules above the project matter.
    pub fn new(project: &Path, start: &Path, walked_apart: &[PathBuf]) -> Self {
        let mut rules = Self::with_parents(start, true);
        if start.starts_with(project) {
            rules.above = RulesAbove::read(project, walked_apart);
            rules.ignored_by_path =
                ignored_by_path(project).into_iter().filter(|dir| !walked_apart.contains(dir)).collect();
        }
        rules
    }

    /// For a walk that reads no ignore files above `start`.
    pub fn below(start: &Path) -> Self {
        Self::with_parents(start, false)
    }

    fn with_parents(start: &Path, parents: bool) -> Self {
        let mut walk = WalkBuilder::new(start);
        walk.hidden(false).parents(parents).require_git(inside_git_repo(start));
        Self {
            matchers: vec![(start.to_owned(), matcher(&walk))],
            built: Arc::default(),
            above: None,
            ignored_by_path: Arc::default(),
            folders: HashMap::new(),
        }
    }

    /// Whether rules may match a repository in the project that they don't hide. If not, a walk
    /// with the `ignore` crate's own filters finds the same.
    pub fn has_outer(&self) -> bool {
        self.above.is_some() || !self.ignored_by_path.is_empty()
    }

    /// Whether the walk lists the files of `dir`.
    pub fn shows(&mut self, dir: &Path) -> bool {
        matches!(self.folder(dir), Folder::Shown(_))
    }

    pub fn folder(&mut self, dir: &Path) -> Folder {
        if let Some(&known) = self.folders.get(dir) {
            return known;
        }
        let folder = self.judge(dir);
        self.folders.insert(dir.to_owned(), folder);
        folder
    }

    fn judge(&mut self, dir: &Path) -> Folder {
        let start = &self.matchers[0].0;
        if dir == start {
            return Folder::Shown(0);
        }
        let Some(parent) = dir.parent().filter(|parent| parent.starts_with(start)) else { return Folder::Closed };
        if self.above.as_ref().is_some_and(|above| above.walked_apart.iter().any(|root| root == dir)) {
            return Folder::Closed;
        }
        match self.folder(parent) {
            Folder::Closed => return Folder::Closed,
            Folder::Shown(at) if !self.matches(at, dir, true) => return Folder::Shown(at),
            Folder::Shown(0) if self.ignored_by_path.iter().any(|repository| repository == dir) => {
                return self.repository(dir);
            }
            // The rules above the project end where a repository in it begins.
            Folder::Shown(at) if at > 0 || self.above.as_ref().is_some_and(|above| above.ends_at(parent)) => {
                return Folder::Closed;
            }
            Folder::Shown(_) | Folder::Through => {}
        }
        match self.above.as_mut().map(|above| above.enter(dir)) {
            Some(Entry::Repository) => self.repository(dir),
            Some(Entry::Folder) => Folder::Through,
            Some(Entry::Hidden) | None => Folder::Closed,
        }
    }

    /// Shows the repository `dir` with its own rules.
    fn repository(&mut self, dir: &Path) -> Folder {
        let mut built = self.built.lock().unwrap();
        let rules = built.entry(dir.to_owned()).or_insert_with(|| matcher(WalkBuilder::new(dir).hidden(false)));
        self.matchers.push((dir.to_owned(), rules.clone()));
        Folder::Shown(self.matchers.len() - 1)
    }

    /// Whether an ignore file matches `file` or a folder it is in.
    pub fn ignores(&mut self, file: &Path) -> bool {
        if !self.has_outer() {
            return self.matches(0, file, false);
        }
        match file.parent().map(|dir| self.folder(dir)) {
            Some(Folder::Shown(at)) => self.matches(at, file, false),
            _ => true,
        }
    }

    fn matches(&mut self, at: usize, path: &Path, is_dir: bool) -> bool {
        let (root, rules) = &mut self.matchers[at];
        path.strip_prefix(root).is_ok_and(|rel| rules.matched(rel, is_dir).is_ignore())
    }
}

fn matcher(walk: &WalkBuilder) -> IncrementalIgnore {
    walk.build_matchers().pop().expect("one root")
}

enum Entry {
    Repository,
    Folder,
    Hidden,
}

/// The ignore files above a project that is in a repository.
#[derive(Clone)]
struct RulesAbove {
    project: PathBuf,
    real_project: PathBuf,
    /// The project's own ignore files and the user's global one.
    own: IncrementalIgnore,
    /// `.ignore` files, closest first: they are for search tools, so they hide repositories too.
    ignores: Arc<[Gitignore]>,
    /// Git's, the ones that win first.
    git: Arc<[GitRules]>,
    walked_apart: Arc<[PathBuf]>,
}

struct GitRules {
    /// The rules that hide an ordinary folder with the repositories in it: all but those for
    /// everything a folder holds (`/proj/*`).
    folders: Gitignore,
    /// The rules that hide a repository: those for a name in any folder.
    repositories: Gitignore,
}

impl GitRules {
    fn new(dir: &Path, text: &str) -> Option<Self> {
        let (mut folders, mut repositories) = (GitignoreBuilder::new(dir), GitignoreBuilder::new(dir));
        for line in text.lines() {
            let rule = Rule::of(line);
            // An invalid rule is left out, as Git does.
            if rule.is_exception || !rule.holds_all {
                let _ = folders.add_line(None, line);
            }
            if rule.is_exception || rule.is_name {
                let _ = repositories.add_line(None, line);
            }
        }
        Some(Self { folders: folders.build().ok()?, repositories: repositories.build().ok()? })
    }
}

/// What a line of a Git ignore file is for.
struct Rule<'a> {
    text: &'a str,
    /// For everything a folder holds.
    holds_all: bool,
    /// For a name in any folder.
    is_name: bool,
    is_exception: bool,
}

impl<'a> Rule<'a> {
    fn of(line: &'a str) -> Self {
        let text = line.trim().trim_end_matches('/');
        let mut parts = text.rsplit('/');
        let holds_all = matches!(parts.next(), Some("*" | "**"));
        // What follows `**/` is looked for in any folder.
        let is_name = !holds_all && parts.next().is_none_or(|part| part == "**");
        Self { text, holds_all, is_name, is_exception: text.starts_with('!') }
    }
}

/// Whether a rule in the ignore file `text` of `dir` may match a repository in `project` that it
/// doesn't hide. Most projects have none, so this is asked before any rule is compiled.
fn reaches(project: &Path, dir: &Path, text: &str) -> bool {
    text.lines()
        .map(Rule::of)
        .any(|rule| !rule.is_exception && !rule.is_name && may_match_below(project, dir, rule.text))
}

/// Whether `rule` of an ignore file in `dir` can match a folder below `project`, judging by its part
/// before any wildcard.
fn may_match_below(project: &Path, dir: &Path, rule: &str) -> bool {
    let rule = rule.trim_start_matches('/');
    match rule.find(['*', '?', '[', '\\']) {
        None => dir.join(rule).strip_prefix(project).is_ok_and(|rel| !rel.as_os_str().is_empty()),
        Some(at) => {
            let fixed = dir.join(rule[..at].rsplit_once('/').map_or("", |(folder, _)| folder));
            fixed.starts_with(project) || project.starts_with(&fixed)
        }
    }
}

fn read_rules(dir: &Path, file: &Path) -> Option<Gitignore> {
    let mut rules = GitignoreBuilder::new(dir);
    rules.add(file);
    rules.build().ok().filter(|rules| !rules.is_empty())
}

impl RulesAbove {
    /// `None` when `project` is a repository or in none, or no rule above it can match a repository
    /// that it doesn't hide.
    fn read(project: &Path, walked_apart: &[PathBuf]) -> Option<Self> {
        let real_project = ide_core::canonicalize(project).unwrap_or_else(|_| project.to_owned());
        if is_repository(&real_project) {
            return None;
        }
        let above = || real_project.ancestors().skip(1);
        let outer = above().find(|dir| is_repository(dir))?;
        let in_folders = above().take_while(|dir| dir.starts_with(outer)).map(|dir| (dir, dir.join(".gitignore")));
        let shared = repository_git_dir(outer).map(|git_dir| (outer, git_dir.join("info/exclude")));
        let files: Vec<(&Path, String)> = in_folders
            .chain(shared)
            .filter_map(|(dir, file)| {
                let text = String::from_utf8_lossy(&std::fs::read(file).ok()?).into_owned();
                Some((dir, text.trim_start_matches('\u{feff}').to_owned()))
            })
            .collect();
        if !files.iter().any(|(dir, text)| reaches(&real_project, dir, text)) {
            return None;
        }
        let mut own = WalkBuilder::new(project);
        own.hidden(false).parents(false).require_git(false);
        Some(Self {
            project: project.to_owned(),
            own: matcher(&own),
            ignores: above().filter_map(|dir| read_rules(dir, &dir.join(".ignore"))).collect(),
            git: files.iter().filter_map(|(dir, text)| GitRules::new(dir, text)).collect(),
            walked_apart: walked_apart.into(),
            real_project,
        })
    }

    /// Whether `dir` is in a repository of its own in the project.
    fn ends_at(&self, dir: &Path) -> bool {
        dir.ancestors().take_while(|dir| *dir != self.project).any(is_repository)
    }

    /// What to do with `dir`, which an ignore file matches or which is in such a folder.
    fn enter(&mut self, dir: &Path) -> Entry {
        let Ok(rel) = dir.strip_prefix(&self.project) else { return Entry::Hidden };
        let own = self.own.matched(rel, true);
        if own.is_ignore() {
            return Entry::Hidden;
        }
        let is_repository = is_repository(dir);
        if is_repository && is_linked_worktree(dir) {
            return Entry::Hidden;
        }
        let real = self.real_project.join(rel);
        let decides = |rules: &Gitignore| match rules.matched(&real, true) {
            Match::Ignore(_) => Some(true),
            Match::Whitelist(_) => Some(false),
            Match::None => None,
        };
        let git = |rules: &GitRules| decides(if is_repository { &rules.repositories } else { &rules.folders });
        let hidden = self
            .ignores
            .iter()
            .find_map(decides)
            .or_else(|| own.is_whitelist().then_some(false))
            .or_else(|| self.git.iter().find_map(git));
        match (hidden, is_repository) {
            (Some(true), _) => Entry::Hidden,
            (_, true) => Entry::Repository,
            (_, false) => Entry::Folder,
        }
    }
}

/// The repositories in `project` that its own Git ignore files match only by path. Empty when it is
/// not a repository itself.
fn ignored_by_path(project: &Path) -> Vec<PathBuf> {
    if !is_repository(project) {
        return Vec::new();
    }
    let exclude = repository_git_dir(project).map(|git_dir| git_dir.join("info/exclude"));
    let mut found: Vec<PathBuf> = Vec::new();
    let mut texts = Vec::new();
    for file in std::iter::once(project.join(".gitignore")).chain(exclude) {
        let Ok(text) = std::fs::read(file) else { continue };
        let text = String::from_utf8_lossy(&text).trim_start_matches('\u{feff}').to_owned();
        for rule in text.lines().map(Rule::of) {
            if !rule.is_exception && !rule.is_name && !rule.text.is_empty() && !rule.text.starts_with('#') {
                found.extend(matched_repositories(project, rule.text));
            }
        }
        texts.push(text);
    }
    if found.is_empty() {
        return found;
    }
    found.sort();
    found.dedup();
    let git: Vec<GitRules> = texts.iter().filter_map(|text| GitRules::new(project, text)).collect();
    // `.ignore` files are for search tools and the user's global rules for any repository: both hide these.
    let mut others = WalkBuilder::new(project);
    others.hidden(false).parents(false).git_ignore(false).git_exclude(false);
    let mut others = matcher(&others);
    let mut all = matcher(WalkBuilder::new(project).hidden(false).parents(false));
    found.retain(|dir| {
        let Ok(rel) = dir.strip_prefix(project) else { return false };
        let by_name = git.iter().find_map(|rules| match rules.repositories.matched(dir, true) {
            Match::Ignore(_) => Some(true),
            Match::Whitelist(_) => Some(false),
            Match::None => None,
        });
        by_name != Some(true)
            && !is_linked_worktree(dir)
            && !others.matched(rel, true).is_ignore()
            // In a folder that is ignored itself, it stays hidden.
            && !rel.ancestors().skip(1).any(|dir| !dir.as_os_str().is_empty() && all.matched(dir, true).is_ignore())
    });
    found
}

/// The repositories that `rule` of an ignore file in `project` names, or matches with a wildcard in its
/// last part. A wildcard before that would take a search through the folders.
fn matched_repositories(project: &Path, rule: &str) -> Vec<PathBuf> {
    let rule = rule.trim_start_matches('/');
    let (folder, name) = rule.rsplit_once('/').unwrap_or(("", rule));
    let is_wildcard = |part: &str| part.contains(['*', '?', '[', '\\']);
    if is_wildcard(folder) {
        return Vec::new();
    }
    let folder = project.join(folder);
    if !is_wildcard(name) {
        return Some(folder.join(name)).filter(|dir| is_repository(dir)).into_iter().collect();
    }
    let mut pattern = GitignoreBuilder::new(&folder);
    if pattern.add_line(None, &format!("/{name}")).is_err() {
        return Vec::new();
    }
    let Ok(pattern) = pattern.build() else { return Vec::new() };
    let entries = std::fs::read_dir(&folder).into_iter().flatten().flatten();
    entries
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .map(|entry| entry.path())
        .filter(|dir| pattern.matched(dir, true).is_ignore() && is_repository(dir))
        .collect()
}

fn is_repository(dir: &Path) -> bool {
    dir.join(".git").exists() || dir.join(".jj").exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// The files a walk of `proj` finds with `rules` in `file` of the repository it is in.
    fn walked_with(file: &str, rules: &str, files: &[(&str, &str)]) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".git/HEAD", "ref: refs/heads/main\n");
        write(dir.path(), file, rules);
        let root = dir.path().join("proj");
        for (rel, text) in files {
            write(&root, rel, text);
        }
        walk(&root, &root, &[])
    }

    /// The files a walk from `start` finds, each once, by path in `project`.
    fn walk(project: &Path, start: &Path, walked_apart: &[PathBuf]) -> Vec<String> {
        let mut rules = WalkRules::new(project, start, walked_apart);
        let mut found = Vec::new();
        let mut folders = vec![start.to_owned()];
        while let Some(folder) = folders.pop() {
            let shown = match rules.folder(&folder) {
                Folder::Closed => continue,
                folder => folder != Folder::Through,
            };
            for path in std::fs::read_dir(&folder).unwrap().map(|entry| entry.unwrap().path()) {
                if path.is_dir() {
                    if !path.ends_with(".git") {
                        folders.push(path);
                    }
                    continue;
                }
                let rel = path.strip_prefix(project).unwrap().to_string_lossy().replace('\\', "/");
                if !rel.contains("ignore") && !rel.ends_with(".git") && shown && !rules.ignores(&path) {
                    found.push(rel);
                }
            }
        }
        found.sort();
        found
    }

    fn walked(rules: &str, files: &[(&str, &str)]) -> Vec<String> {
        walked_with(".gitignore", rules, files)
    }

    #[test]
    fn repositories_are_shown_and_ordinary_folders_are_not() {
        let files = [
            ("a.txt", ""),
            ("plain/b.txt", ""),
            ("mod/.git/HEAD", ""),
            ("mod/.gitignore", "gen/\n"),
            ("mod/c.txt", ""),
            ("mod/gen/d.txt", ""),
            ("mod/build/e.txt", ""),
            ("mod/inner/.git/HEAD", ""),
            ("mod/inner/f.txt", ""),
            ("group/x.txt", ""),
            ("group/sub/.git", "gitdir: ../../.git/modules/sub\n"),
            ("group/sub/g.txt", ""),
            ("build/.git/HEAD", ""),
            ("build/h.txt", ""),
        ];
        // The rules of the outer repository end at the one of `mod`, `build/` included.
        let repositories = ["group/sub/g.txt", "mod/build/e.txt", "mod/c.txt", "mod/inner/f.txt"];
        for rules in ["/proj/*", "/proj/**", "/proj/*/", "/*/*", "*\n!.gitignore"] {
            let found = walked(&format!("{rules}\nbuild/\n"), &files);
            // `/proj/*/` leaves the files directly in `proj` alone.
            let found: Vec<_> = found.iter().filter(|f| *f != "a.txt").collect();
            assert_eq!(found, repositories, "{rules}");
        }
        assert_eq!(walked_with(".git/info/exclude", "/proj/*\nbuild/\n", &files), repositories);
    }

    #[test]
    fn a_repository_is_hidden_by_its_name_but_not_by_its_path() {
        let files = [("a/x", ""), ("lib/.git/HEAD", ""), ("lib/y", ""), ("deps/z/.git/HEAD", ""), ("deps/z/w", "")];
        let all = ["a/x", "deps/z/w", "lib/y"];
        assert_eq!(walked("/proj/lib/\n", &files), all);
        assert_eq!(walked("proj/lib\n", &files), all);
        assert_eq!(walked("proj/li*/\n", &files), all);
        assert_eq!(walked("/proj/lib/\n/proj/a/\n", &files), ["deps/z/w", "lib/y"]);
        for name in ["lib/", "lib", "**/lib/", "lib/\n/proj/lib/", "lib/\n/proj/li*"] {
            assert_eq!(walked(name, &files), ["a/x", "deps/z/w"], "{name}");
        }
        for name in ["proj/**/lib/", "/**/lib", "/proj/*\nproj/**/lib/\n!/proj/a/"] {
            assert_eq!(walked(name, &files), ["a/x", "deps/z/w"], "{name}");
        }
        // An ordinary folder that a rule matches is closed, unless the rule is for all its folder holds.
        for deps in ["/proj/deps/", "deps/"] {
            assert_eq!(walked(deps, &files), ["a/x", "lib/y"], "{deps}");
        }
        assert_eq!(walked("/proj/deps/*", &files), all);
    }

    #[test]
    fn another_checkout_of_a_repository_stays_hidden() {
        let files = [
            ("lib/.git/worktrees/wt/commondir", "../..\n"),
            ("lib/y", ""),
            ("wt/.git", "gitdir: ../lib/.git/worktrees/wt\n"),
            ("wt/y", ""),
        ];
        assert_eq!(walked("/proj/*\n", &files), ["lib/y"]);
        assert_eq!(walked("/proj/wt/\n/proj/lib/\n", &files), ["lib/y"]);
        assert_eq!(walked("", &files), ["lib/y", "wt/y"]);
    }

    #[test]
    fn the_ignore_files_in_the_project_have_the_last_word() {
        let files = |rules| [(".gitignore", rules), ("lib/.git/HEAD", ""), ("lib/y", ""), ("plain/z", "")];
        assert_eq!(walked("/proj/*\n", &files("/lib/\n")), Vec::<String>::new());
        assert_eq!(walked("/proj/*\n", &files("!/plain/\n")), ["lib/y", "plain/z"]);
        let reopened = [(".gitignore", "!/deps/\n"), ("deps/lib/.git/HEAD", ""), ("deps/lib/y", "")];
        assert_eq!(walked("/proj/deps/\n/proj/deps/lib/\n", &reopened), ["deps/lib/y"]);
    }

    #[test]
    fn an_ignore_file_for_search_tools_hides_repositories() {
        let files = [("lib/.git/HEAD", ""), ("lib/y", "")];
        assert_eq!(walked_with(".ignore", "/proj/*\n", &files), Vec::<String>::new());
    }

    #[test]
    fn a_wildcard_is_not_taken_for_any_folder() {
        let files = [("generated/lib/.git/HEAD", ""), ("generated/lib/y", "")];
        for path in ["/proj/gen*/lib/", "/proj/gen**/lib/"] {
            assert_eq!(walked(path, &files), ["generated/lib/y"], "{path}");
        }
        assert_eq!(walked("/proj/gen**/**/lib/", &files), Vec::<String>::new());
    }

    /// `proj` in a repository with `rules`, with the repositories `repositories` that hold a file each.
    fn project(rules: &str, repositories: &[&str]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".git/HEAD", "");
        write(dir.path(), ".gitignore", rules);
        let root = dir.path().join("proj");
        for repository in repositories {
            write(&root, &format!("{repository}/.git/HEAD"), "");
            write(&root, &format!("{repository}/a"), "");
        }
        (dir, root)
    }

    #[test]
    fn a_walk_from_a_folder_finds_what_a_walk_of_the_project_does() {
        let (_dir, root) = project("/proj/*\n", &["group/src/lib", "mod", "mod/inner"]);
        assert_eq!(walk(&root, &root, &[]), ["group/src/lib/a", "mod/a", "mod/inner/a"]);
        for start in ["group", "group/src", "group/src/lib"] {
            assert_eq!(walk(&root, &root.join(start), &[]), ["group/src/lib/a"], "{start}");
        }
        assert_eq!(walk(&root, &root, &[root.join("group"), root.join("mod/inner")]), ["mod/a"]);
    }

    #[test]
    fn the_projects_rules_apply_in_a_content_root_of_its_own() {
        let (_dir, root) = project("/proj/*\n", &["vendor/app/lib"]);
        write(&root, ".gitignore", "/vendor/**\n");
        assert!(walk(&root, &root.join("vendor/app"), &[]).is_empty());
        // A project that is a repository has nothing above it.
        let (_dir, root) = project("/proj/*\n", &["group/src/lib"]);
        write(&root, ".git/HEAD", "");
        write(&root, ".gitignore", "/group/\n/group/src/lib/\n");
        for start in ["", "group", "group/src"] {
            assert!(walk(&root, &root.join(start), &[]).is_empty(), "{start}");
        }
    }

    #[test]
    fn the_rules_above_the_project_end_at_a_repository_that_is_shown_anyway() {
        let (_dir, root) = project("/proj/unrelated/\n", &["mod", "mod/lib"]);
        write(&root, ".gitignore", "!/mod/lib/\n");
        write(&root, "mod/.git/info/exclude", "lib/\n");
        for start in ["", "mod"] {
            assert_eq!(walk(&root, &root.join(start), &[]), ["mod/a"], "{start}");
        }
    }

    #[test]
    fn an_ignored_folder_of_a_repository_stays_closed() {
        let (_dir, root) = project("/proj/*\n", &["group/lib", "group/lib/out/dep"]);
        write(&root, "group/lib/.gitignore", "out/\n");
        for start in ["", "group", "group/lib"] {
            assert_eq!(walk(&root, &root.join(start), &[]), ["group/lib/a"], "{start}");
        }
    }

    #[test]
    fn an_ignore_file_above_wins_over_gits() {
        let (dir, root) = project("/proj/*\n", &["lib", "mod"]);
        write(dir.path(), ".ignore", "/proj/lib/\n");
        assert_eq!(walk(&root, &root, &[]), ["mod/a"]);
    }

    /// The files a walk finds in a repository with the ignore rules `rules`.
    fn walked_in_repository(file: &str, rules: &str, files: &[(&str, &str)]) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".git/HEAD", "ref: refs/heads/main\n");
        for (rel, text) in files.iter().copied().chain([(file, rules)]) {
            write(dir.path(), rel, text);
        }
        walk(dir.path(), dir.path(), &[])
    }

    #[test]
    fn a_repository_shows_those_it_ignores_by_path() {
        let files = [
            ("a", ""),
            ("api/.git/HEAD", ""),
            ("api/.gitignore", "gen/\n"),
            ("api/b", ""),
            ("api/gen/c", ""),
            ("apps/plain/d", ""),
            ("apps/web/.git/HEAD", ""),
            ("apps/web/e", ""),
        ];
        for (rules, shown) in [
            ("/api/\n", &["a", "api/b", "apps/plain/d", "apps/web/e"][..]),
            ("/ap**/\n", &["a", "api/b"]),
            ("/api/\n/apps/*\n", &["a", "api/b", "apps/web/e"]),
            ("/api/\n/apps/\n", &["a", "api/b"]),
            ("api/\n", &["a", "apps/plain/d", "apps/web/e"]),
            ("/api/\n**/api/\n", &["a", "apps/plain/d", "apps/web/e"]),
            ("#/api/\napi\n", &["a", "apps/plain/d", "apps/web/e"]),
        ] {
            assert_eq!(walked_in_repository(".gitignore", rules, &files), shown, "{rules}");
        }
        let excluded = walked_in_repository(".git/info/exclude", "/api/\n/apps/\n", &files);
        assert_eq!(excluded, ["a", "api/b"]);
        let mut hidden = files.to_vec();
        hidden.push((".ignore", "/api/\n"));
        assert_eq!(walked_in_repository(".gitignore", "/api/\n/apps/\n", &hidden), ["a"]);
    }

    #[test]
    fn a_repository_without_ignored_repositories_keeps_the_plain_walk() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".git/HEAD", "");
        write(dir.path(), "target/debug/x", "");
        write(dir.path(), ".gitignore", "/target\n/dist/*\n/node_modules/\n");
        assert!(!WalkRules::new(dir.path(), dir.path(), &[]).has_outer());
    }

    #[test]
    fn without_an_outer_repository_nothing_changes() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".gitignore", "/proj/*\n");
        write(dir.path(), "proj/lib/.git/HEAD", "");
        assert!(RulesAbove::read(&dir.path().join("proj"), &[]).is_none());
    }

    #[test]
    fn a_broken_git_file_has_no_exclude_file() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), ".git", "");
        write(dir.path(), "info/exclude", "/proj/*\n");
        write(dir.path(), "proj/lib/.git/HEAD", "");
        assert!(RulesAbove::read(&dir.path().join("proj"), &[]).is_none());
    }

    #[test]
    fn without_a_rule_for_a_path_nothing_is_looked_for() {
        let (dir, root) = project("", &["lib"]);
        for rules in ["", "build/", "lib/", "/proj/", "proj/**/lib/", "/dist/x*", "# /proj/*"] {
            write(dir.path(), ".gitignore", rules);
            assert!(!WalkRules::new(&root, &root, &[]).has_outer(), "{rules}");
        }
    }
}
