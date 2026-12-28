//! Random projects below a repository that ignores some of them: every way to look for a file agrees
//! with a model that asks Git.
//!
//! The model: the rules of the closest repository decide about a file. Above the independent
//! repositories in the project that is the outer one, with the project's own ignore files. If those
//! ignore an independent repository, it is shown all the same unless a rule of the project itself or
//! one for a name in any folder matches it. The generator knows which kind each rule is, so the
//! model asks Git again without the others.

use crate::common;
use ide_core::{CancellationToken, RequestId};
use ide_host::Host;
use ide_mcp::ToolRegistry;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const NAMES: [&str; 5] = ["lib", "mod", "dep", "kit", "app"];

struct Random(u64);

impl Random {
    /// SplitMix64.
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }

    fn percent(&mut self, n: usize) -> bool {
        self.below(100) < n
    }

    fn pick<'a, T>(&mut self, of: &'a [T]) -> &'a T {
        &of[self.below(of.len())]
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Folder,
    Repository,
    /// Its .git is a file that names a Git directory elsewhere. The `ignore` crate doesn't read the
    /// exclude file there, so it has none.
    Submodule,
    /// Another checkout of a repository outside the project.
    Worktree,
}

/// What a rule of an outer ignore file is about.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Rule {
    /// Everything a folder holds.
    All,
    /// A path.
    Path,
    /// A name in any folder.
    Name,
    Exception,
}

type Rules = Vec<(Rule, String)>;

struct Project {
    base: PathBuf,
    outer: PathBuf,
    root: PathBuf,
    /// Below the project, parents first. The project itself is not in it.
    folders: Vec<(String, Kind)>,
    /// The ignore files above the project, with the folders on the way to it.
    above: Vec<(PathBuf, Rules, &'static str)>,
}

fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// An empty Git directory.
fn git_dir(at: &Path) {
    for folder in ["objects", "refs", "info"] {
        std::fs::create_dir_all(at.join(folder)).unwrap();
    }
    write(&at.join("HEAD"), "ref: refs/heads/main\n");
}

/// Makes the .git file of folder a linked worktree of the repository whose Git directory is common.
fn link_worktree(common: &Path, folder: &Path) {
    let own = common.join("worktrees/wt");
    write(&own.join("HEAD"), "ref: refs/heads/wt\n");
    write(&own.join("commondir"), "../..\n");
    write(&own.join("gitdir"), &format!("{}\n", folder.join(".git").display()));
    write(&folder.join(".git"), &format!("gitdir: {}\n", own.display()));
}

fn rules_text(rules: &[(Rule, String)]) -> String {
    rules.iter().map(|(_, rule)| format!("{rule}\n")).collect()
}

impl Project {
    fn store(&self, folder: &str) -> PathBuf {
        self.base.join("store").join(folder.replace('/', "-"))
    }

    fn exclude_file(&self, (folder, kind): &(String, Kind)) -> PathBuf {
        match kind {
            Kind::Repository => self.root.join(folder).join(".git/info/exclude"),
            _ => self.store(folder).join("info/exclude"),
        }
    }

    fn random(base: &Path, random: &mut Random) -> Self {
        let outer = base.join("outer");
        let between = random.percent(40);
        let root = outer.join(if between { "between/proj" } else { "proj" });
        let mut project =
            Self { base: base.to_owned(), outer: outer.clone(), root, folders: Vec::new(), above: Vec::new() };
        project.add_folders("", 0, random);
        git_dir(&outer.join(".git"));
        let folders: Vec<String> = project.folders.iter().map(|(folder, _)| folder.clone()).collect();
        for (folder, kind) in project.folders.clone() {
            let dir = project.root.join(&folder);
            let store = project.store(&folder);
            match kind {
                Kind::Folder => {}
                Kind::Repository => git_dir(&dir.join(".git")),
                Kind::Submodule => {
                    git_dir(&store);
                    write(&dir.join(".git"), &format!("gitdir: {}\n", store.display()));
                }
                Kind::Worktree => {
                    git_dir(&store);
                    link_worktree(&store, &dir);
                }
            }
            for file in ["a.py", "b.py"] {
                project.add_file(&format!("{folder}/{file}"));
            }
            if random.percent(if kind == Kind::Folder { 10 } else { 40 }) {
                write(&dir.join(".gitignore"), &rules_text(&inside(&folder, &folders, random)));
            }
            if matches!(kind, Kind::Repository | Kind::Worktree) && random.percent(30) {
                write(&project.exclude_file(&(folder.clone(), kind)), &rules_text(&inside(&folder, &folders, random)));
            }
        }
        project.add_file("a.py");
        if random.percent(50) {
            write(&project.root.join(".gitignore"), &rules_text(&inside("", &folders, random)));
        }
        // Each of the files above the project, and the way from it to the project.
        let to_project = if between { "between/proj" } else { "proj" };
        let mut above = vec![(outer.join(".gitignore"), to_project, 85)];
        above.push((outer.join(".git/info/exclude"), to_project, 25));
        if between {
            above.push((outer.join("between/.gitignore"), "proj", 40));
        }
        for (file, to_project, chance) in above {
            let count = if random.percent(chance) { 1 + random.below(4) } else { 0 };
            let rules = (0..count).map(|_| rule(&format!("{to_project}/"), &folders, random)).collect();
            project.above.push((file, rules, to_project));
        }
        project.write_above(|_| true, false);
        project
    }

    fn add_folders(&mut self, parent: &str, depth: usize, random: &mut Random) {
        for name in NAMES {
            if !random.percent([75, 45, 25, 0][depth]) {
                continue;
            }
            let folder = if parent.is_empty() { name.to_owned() } else { format!("{parent}/{name}") };
            let kind = match random.below(100) {
                0..50 => Kind::Folder,
                50..80 => Kind::Repository,
                80..90 => Kind::Submodule,
                _ => Kind::Worktree,
            };
            self.folders.push((folder.clone(), kind));
            self.add_folders(&folder, depth + 1, random);
        }
    }

    fn add_file(&self, file: &str) {
        write(&self.root.join(file), &format!("class {}:  # TODO\n    pass\n", class(file)));
    }

    /// Writes the ignore files above the project with the rules kept. For Git, which leaves out all
    /// that is in an ignored folder, the project itself is not ignored: the IDE starts there.
    fn write_above(&self, keep: impl Fn(Rule) -> bool, for_git: bool) {
        for (file, rules, to_project) in &self.above {
            let kept: Vec<_> = rules.iter().filter(|(kind, _)| keep(*kind)).cloned().collect();
            let mut text = rules_text(&kept);
            if for_git {
                let mut way = String::new();
                for name in to_project.split('/') {
                    way = format!("{way}/{name}");
                    text.push_str(&format!("!{way}/\n"));
                }
            }
            write(file, &text);
        }
    }

    /// The folders and files of the project that the repository at repository ignores.
    fn ignored_by(&self, repository: &Path) -> BTreeSet<String> {
        let folders = self.folders.iter().map(|(folder, _)| folder.clone());
        let paths: Vec<PathBuf> = folders
            .chain(self.files())
            .map(|path| self.root.join(path))
            .filter(|path| path != repository && path.starts_with(repository))
            .collect();
        let mut git = std::process::Command::new("git")
            .current_dir(repository)
            .args(["-c", "core.excludesFile=", "-c", "safe.directory=*", "check-ignore", "--stdin", "-z"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = git.stdin.take().unwrap();
        for path in &paths {
            input.write_all(path.to_str().unwrap().as_bytes()).unwrap();
            input.write_all(b"\0").unwrap();
        }
        drop(input);
        let out = git.wait_with_output().unwrap();
        assert!(out.status.code().is_some_and(|code| code < 2), "git check-ignore in {}", repository.display());
        let out = String::from_utf8(out.stdout).unwrap();
        out.split_terminator('\0').map(|path| relative(&self.root, Path::new(path))).collect()
    }

    fn files(&self) -> Vec<String> {
        let mut files = Vec::new();
        for folder in std::iter::once("").chain(self.folders.iter().map(|(folder, _)| folder.as_str())) {
            for name in ["a.py", "b.py", "new.py"] {
                let file = if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") };
                if self.root.join(&file).is_file() {
                    files.push(file);
                }
            }
        }
        files
    }

    /// The files in the folders that are shown, and whether an ignore file matches each.
    fn model(&self) -> BTreeMap<String, bool> {
        self.write_above(|_| true, true);
        let outer = self.ignored_by(&self.outer);
        self.write_above(|kind| matches!(kind, Rule::Name | Rule::Exception), true);
        let hidden_repositories = self.ignored_by(&self.outer);
        self.write_above(|kind| kind != Rule::All, true);
        let closed_folders = self.ignored_by(&self.outer);
        self.write_above(|_| true, false);

        /// The ignored files of the repository a folder is in, and whether its files are shown.
        type Seen = (std::rc::Rc<BTreeSet<String>>, bool, bool);
        let outer = std::rc::Rc::new(outer);
        let mut seen: BTreeMap<&str, Seen> = BTreeMap::from([("", (outer, true, true))]);
        for (folder, kind) in &self.folders {
            let parent = folder.rsplit_once('/').map_or("", |(parent, _)| parent);
            let Some((rules, in_outer, shown)) = seen.get(parent).cloned() else { continue };
            let is_ignored = !shown || rules.contains(folder);
            let shown = if !is_ignored {
                true
            } else if !in_outer {
                continue;
            } else {
                match kind {
                    Kind::Worktree => continue,
                    Kind::Folder if closed_folders.contains(folder) => continue,
                    Kind::Folder => false,
                    _ if hidden_repositories.contains(folder) => continue,
                    _ => true,
                }
            };
            let entry = match kind {
                Kind::Folder => (rules, in_outer, shown),
                _ => (std::rc::Rc::new(self.ignored_by(&self.root.join(folder))), false, shown),
            };
            seen.insert(folder, entry);
        }
        let mut found = BTreeMap::new();
        for file in self.files() {
            let folder = file.rsplit_once('/').map_or("", |(folder, _)| folder);
            if let Some((rules, _, true)) = seen.get(folder) {
                found.insert(file.clone(), rules.contains(&file));
            }
        }
        found
    }

    /// What a user may do to the ignore files and repositories while the IDE is closed.
    fn change(&mut self, random: &mut Random) -> String {
        let folders: Vec<String> = self.folders.iter().map(|(folder, _)| folder.clone()).collect();
        let repositories: Vec<usize> = (0..self.folders.len()).filter(|&i| self.folders[i].1 != Kind::Folder).collect();
        if repositories.is_empty() || random.percent(25) {
            let to_project = self.above[0].2;
            self.above[0].1.push(rule(&format!("{to_project}/"), &folders, random));
            self.write_above(|_| true, false);
            return format!("outer rule {:?}", self.above[0].1.last().unwrap());
        }
        let at = *random.pick(&repositories);
        let (folder, kind) = self.folders[at].clone();
        if kind == Kind::Submodule && random.percent(60) {
            link_worktree(&self.store(&folder), &self.root.join(&folder));
            self.folders[at].1 = Kind::Worktree;
            return format!("{folder} becomes a worktree");
        }
        if kind != Kind::Submodule && random.percent(50) {
            let rules = rules_text(&inside(&folder, &folders, random));
            write(&self.exclude_file(&self.folders[at]), &rules);
            return format!("exclude file of {folder}: {rules:?}");
        }
        let rules = rules_text(&inside(&folder, &folders, random));
        write(&self.root.join(&folder).join(".gitignore"), &rules);
        format!(".gitignore of {folder}: {rules:?}")
    }

    fn describe(&self) -> String {
        let mut out = String::new();
        for (file, rules, _) in &self.above {
            out.push_str(&format!("  {}: {rules:?}\n", relative(&self.outer, file)));
        }
        for folder in std::iter::once(&(String::new(), Kind::Folder)).chain(&self.folders) {
            out.push_str(&format!("  {:?} {}", folder.1, folder.0));
            let exclude = (folder.1 != Kind::Folder).then(|| self.exclude_file(folder));
            for file in std::iter::once(self.root.join(&folder.0).join(".gitignore")).chain(exclude) {
                if let Ok(rules) = std::fs::read_to_string(&file) {
                    out.push_str(&format!("  {}={rules:?}", file.file_name().unwrap().display()));
                }
            }
            out.push('\n');
        }
        out
    }
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

fn class(file: &str) -> String {
    format!("K_{}", file.trim_end_matches(".py").replace('/', "_"))
}

/// Rules for an ignore file in folder of the project.
fn inside(folder: &str, folders: &[String], random: &mut Random) -> Rules {
    let prefix = format!("{folder}/");
    let below: Vec<String> = folders
        .iter()
        .filter_map(|f| if folder.is_empty() { Some(f.as_str()) } else { f.strip_prefix(&prefix) })
        .map(Into::into)
        .collect();
    (0..1 + random.below(3)).map(|_| rule("", &below, random)).collect()
}

/// A rule of an ignore file that reaches the folders through prefix.
fn rule(prefix: &str, folders: &[String], random: &mut Random) -> (Rule, String) {
    let folder = if folders.is_empty() { "none" } else { random.pick(folders).as_str() };
    let name = *random.pick(&NAMES);
    let start = &folder[..folder.len() - 1];
    match random.below(20) {
        0..=3 => (Rule::All, format!("/{prefix}*")),
        4 => (Rule::All, format!("{prefix}**")),
        5 => (Rule::All, format!("/{prefix}{folder}/*")),
        6 => (Rule::All, "*".into()),
        7..=9 => (Rule::Path, format!("/{prefix}{folder}/")),
        10 => (Rule::Path, format!("/{prefix}{folder}")),
        11 => (Rule::Path, format!("/{prefix}{start}*/")),
        12 => (Rule::Path, format!("/{prefix}unrelated/")),
        13 => (Rule::Name, format!("{name}/")),
        14 => (Rule::Name, format!("**/{name}")),
        15 => (Rule::Name, "a.py".into()),
        16 => (Rule::Exception, format!("!/{prefix}{folder}/")),
        17 => (Rule::Exception, format!("!{name}/")),
        18 => (Rule::Exception, "!*.py".into()),
        _ => (Rule::Exception, "!*/".into()),
    }
}

async fn find_in_files(host: &Host, folder: Option<&Path>) -> Vec<String> {
    let hits = Arc::new(Mutex::new(Vec::new()));
    let out = hits.clone();
    let stream = ide_host::ops::Channel::new(move |event| {
        if let ide_host::ops::search::SearchEvent::File { file } = event {
            out.lock().unwrap().push(file.rel_path);
        }
    });
    let scope = match folder {
        Some(path) => serde_json::json!({ "kind": "directory", "path": path }),
        None => serde_json::json!({ "kind": "project" }),
    };
    let query = serde_json::from_value(serde_json::json!({
        "pattern": "TODO", "isRegex": false, "caseSensitive": true, "wholeWord": true,
        "include": [], "exclude": [], "scope": scope, "maxMatches": 10000
    }))
    .unwrap();
    ide_host::ops::search::search_start(host, "main", RequestId::next(), query, stream).await.unwrap();
    let mut found = hits.lock().unwrap().clone();
    found.sort();
    found
}

async fn search_file(host: &Arc<Host>, root: &Path, paths: &[String]) -> Vec<String> {
    let (host, root) = (host.clone(), root.to_owned());
    let args = serde_json::json!({ "q": "**/*.py", "limit": 1000, "paths": paths }).to_string();
    let call = move || ide_host::mcp::Registry::new(host).call(&root, "search_file", &args, CancellationToken::new());
    let found = tokio::task::spawn_blocking(call).await.unwrap().unwrap();
    let found: serde_json::Value = serde_json::from_str(&found).unwrap();
    let mut paths: Vec<String> = found["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| item["filePath"].as_str().unwrap().to_owned())
        .collect();
    paths.sort();
    paths
}

/// The files whose class the symbol index has, each as often as it is there.
fn indexed(host: &Host, files: &[String]) -> Vec<String> {
    let index = &host.project("main").unwrap().index;
    let mut found = Vec::new();
    for file in files {
        let name = class(file);
        let symbols = index.find_symbols(&name, ide_index::SymbolFilter::All, 50);
        found.extend(symbols.iter().filter(|symbol| symbol.name == name).map(|_| file.clone()));
    }
    found.sort();
    found
}

fn compare(what: &str, found: &[String], expected: &[String]) -> Result<(), String> {
    if found == expected {
        return Ok(());
    }
    let extra: Vec<_> = found.iter().filter(|file| !expected.contains(file)).collect();
    let missing: Vec<_> = expected.iter().filter(|file| !found.contains(file)).collect();
    Err(format!("{what}: {} found, {} expected, extra {extra:?}, missing {missing:?}", found.len(), expected.len()))
}

fn open(base: &Path, root: &Path) -> Arc<Host> {
    let syntax = std::sync::OnceLock::from(Arc::new(ide_language::Syntax::new()));
    let config = ide_host::HostConfig { syntax: Arc::new(syntax), ..common::host_config(base) };
    let host = Arc::new(Host::new(config));
    host.trust.decide(root, true, false).unwrap();
    let project = host.open_project("main", root).unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(60)));
    host
}

async fn check(seed: u64) -> Result<(), String> {
    let mut random = Random(seed);
    let temp = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(temp.path()).unwrap();
    let mut project = Project::random(&base, &mut random);
    let root = project.root.clone();
    let not_ignored = |model: &BTreeMap<String, bool>| -> Vec<String> {
        model.iter().filter(|(_, ignored)| !**ignored).map(|(file, _)| file.clone()).collect()
    };
    let mut steps = String::new();
    let mut result = Ok(());

    let model = project.model();
    let shown: Vec<String> = model.keys().cloned().collect();
    let kept = not_ignored(&model);
    let host = open(&base, &root);
    let mut problems = Vec::new();
    problems.push(compare("Find in Files", &find_in_files(&host, None).await, &shown));
    // Its own rules, unchanged here, take a folder that one ignore file brings back for all that is
    // in it, whatever a file further out or the exclude file says. So it lists some more, in the
    // project and in each repository shown as when that one is opened alone.
    let stack = ide_vfs::GitignoreStack::new(&root);
    let is_ignored = |file: &str| stack.is_ignored(&root.join(file), false);
    let shown_repositories = project
        .folders
        .iter()
        .filter(|(folder, kind)| *kind != Kind::Folder && model.contains_key(&format!("{folder}/b.py")));
    let opened: Vec<_> = std::iter::once(root.clone())
        .chain(shown_repositories.map(|(folder, _)| root.join(folder)))
        .map(|repository| (ide_vfs::GitignoreStack::new(&repository), repository))
        .collect();
    let already_listed = |file: &str| {
        let path = root.join(file);
        opened.iter().any(|(stack, repository)| {
            path.starts_with(repository)
                && !stack.is_ignored(&path, false)
                && !path.ancestors().skip(1).take_while(|dir| dir != repository).any(|dir| stack.is_ignored(dir, true))
        })
    };
    let listed: Vec<String> = project
        .files()
        .into_iter()
        .filter(|file| already_listed(file) || model.get(file).is_some_and(|ignored| !ignored || !is_ignored(file)))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    problems.push(compare("search_file", &search_file(&host, &root, &[]).await, &listed));
    problems.push(compare("symbols", &indexed(&host, &project.files()), &kept));
    // What the walk of an unchanged IDE finds.
    let before = Mutex::new(Vec::new());
    ide_vfs::walk_files(&root, &[], |path| before.lock().unwrap().push(relative(&root, path)));
    let lost: Vec<String> =
        before.into_inner().unwrap().into_iter().filter(|f| f.ends_with(".py") && !kept.contains(f)).collect();
    problems.push(compare("files shown before", &lost, &[]));
    if let Some((folder, kind)) = project.folders.get(random.below(project.folders.len().max(1))) {
        let below = |files: &[String]| -> Vec<String> {
            files.iter().filter(|file| file.starts_with(&format!("{folder}/"))).cloned().collect()
        };
        if model.contains_key(&format!("{folder}/b.py")) {
            let found = search_file(&host, &root, &[format!("{folder}/")]).await;
            problems.push(compare(&format!("search_file in {folder}"), &found, &below(&listed)));
        }
        let found = find_in_files(&host, Some(&root.join(folder))).await;
        let unique: BTreeSet<&String> = found.iter().collect();
        if unique.len() != found.len() {
            problems.push(Err(format!("Find in Files in {folder} lists files twice: {found:?}")));
        }
        // An ordinary folder that is ignored on the way is searched whole when the user names it.
        let is_shown_repository = *kind != Kind::Folder && model.contains_key(&format!("{folder}/b.py"));
        if !is_shown_repository && ide_index::walk_skips(&root, &root.join(folder)) {
            let missing: Vec<String> = below(&shown).into_iter().filter(|file| !unique.contains(file)).collect();
            problems.push(compare(&format!("missing in {folder}"), &missing, &[]));
        } else {
            problems.push(compare(&format!("Find in Files in {folder}"), &found, &below(&shown)));
        }
    }
    result = result.and(problems.into_iter().collect::<Result<(), String>>());

    // New files, as the file watcher reports them.
    if result.is_ok() {
        for folder in project.folders.iter().map(|(folder, _)| format!("{folder}/")).chain([String::new()]) {
            project.add_file(&format!("{folder}new.py"));
        }
        steps.push_str("  new files\n");
        let kept = not_ignored(&project.model());
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let found = indexed(&host, &project.files());
            result = compare("symbols of new files", &found, &kept);
            if result.is_ok() || Instant::now() > deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    host.close_project("main");
    drop(host);

    // The index is taken from the snapshot of the last time.
    for _ in 0..2 {
        if result.is_err() {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
        steps.push_str(&format!("  closed, {}\n", project.change(&mut random)));
        let kept = not_ignored(&project.model());
        std::thread::sleep(Duration::from_millis(20));
        let host = open(&base, &root);
        result = compare("symbols after reopening", &indexed(&host, &project.files()), &kept);
        host.close_project("main");
    }
    result.map_err(|error| format!("seed {seed}: {error}\n{steps}{}", project.describe()))
}

async fn check_all(seeds: std::ops::Range<u64>, at_once: usize) {
    let next = Arc::new(std::sync::atomic::AtomicU64::new(seeds.start));
    let failures = Arc::new(Mutex::new(Vec::new()));
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..at_once {
        let (next, failures) = (next.clone(), failures.clone());
        let end = seeds.end;
        workers.spawn_blocking(move || {
            let runtime = tokio::runtime::Handle::current();
            loop {
                let seed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if seed >= end {
                    break;
                }
                if let Err(error) = runtime.block_on(check(seed)) {
                    failures.lock().unwrap().push((seed, error));
                }
            }
        });
    }
    while let Some(done) = workers.join_next().await {
        done.unwrap();
    }
    let mut failures = std::mem::take(&mut *failures.lock().unwrap());
    failures.sort();
    let shown: Vec<_> = failures.iter().take(12).map(|(_, error)| error.as_str()).collect();
    assert!(
        failures.is_empty(),
        "{} of {} seeds failed\n{}",
        failures.len(),
        seeds.end - seeds.start,
        shown.join("\n")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_way_to_find_a_file_agrees_with_git() {
    check_all(0..12, 4).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "thousands of random projects, several minutes"]
async fn every_way_to_find_a_file_agrees_with_git_in_many_projects() {
    check_all(1000..11000, 16).await;
}
