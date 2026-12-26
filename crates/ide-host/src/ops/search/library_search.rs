//! Read-only, bounded text search of declared dependency sources and resources.
//! Project results stream first. No dependency cache walk, extraction, binary
//! decompilation or content cache is needed.
use ide_core::{CancellationToken, IdeResult};
use ide_search::{FileMatches, Literals, SearchQuery, SearchSummary, TextMatcher};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

const MAX_ENTRIES: usize = 200_000;
const MAX_BYTES: usize = 512 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_GRADLE_HASH_DIRS: usize = 128;

/// Already-local sources paired to one declared artifact. Maven/manual
/// libraries use the adjacent exact name; Gradle stores the same artifact's
/// sources in a different hash folder of precisely this version directory.
/// Never search another artifact, recurse into a dependency cache, or download.
fn companion_sources(jar: &Path, cancel: &CancellationToken) -> (Vec<PathBuf>, bool) {
    let Some(stem) = jar.file_stem().and_then(|s| s.to_str()) else { return (Vec::new(), false) };
    if !jar.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar"))
        || stem.ends_with("-sources")
        || stem.ends_with("-javadoc")
    {
        return (Vec::new(), false);
    }
    let Some(parent) = jar.parent() else { return (Vec::new(), false) };
    let name = format!("{stem}-sources.jar");
    let mut found = Vec::new();
    let mut inspect = |dir: &Path, boundary: &Path| {
        let candidate = dir.join(&name);
        if candidate.is_file()
            && let (Ok(path), Ok(root)) = (std::fs::canonicalize(&candidate), std::fs::canonicalize(boundary))
            && super::path_starts_with(&path, &root)
        {
            found.push(candidate);
        }
    };
    inspect(parent, parent);
    let mut limited = false;
    if let Some(version) = parent.parent()
        && let Some(artifact) = version.parent()
        && let Some(files) = artifact.parent().and_then(Path::parent)
        && files.file_name().is_some_and(|n| n == "files-2.1")
        && files.parent().and_then(Path::file_name).is_some_and(|n| n == "modules-2")
        && files.parent().and_then(Path::parent).and_then(Path::file_name).is_some_and(|n| n == "caches")
        && let Ok(entries) = std::fs::read_dir(version)
    {
        let mut hashes = Vec::new();
        for (i, entry) in entries.enumerate() {
            if cancel.is_cancelled() {
                break;
            }
            if i >= MAX_GRADLE_HASH_DIRS {
                limited = true;
                break;
            }
            if let Ok(entry) = entry
                && entry.file_type().is_ok_and(|t| t.is_dir())
            {
                hashes.push(entry.path());
            }
        }
        hashes.sort();
        for hash in hashes {
            if cancel.is_cancelled() {
                break;
            }
            inspect(&hash, version);
        }
    }
    found.sort();
    found.dedup();
    (found, limited)
}

/// Source archives explicitly attached by the user to a declared whole binary
/// JAR. Their archive paths stay inherently read-only and are not arbitrary IPC roots.
pub(super) fn include_attached_sources(
    roots: &mut Vec<PathBuf>,
    attachments: &std::collections::HashMap<PathBuf, PathBuf>,
) {
    let binaries: HashSet<_> = roots
        .iter()
        .filter_map(|root| {
            let (archive, dir) = ide_vfs::split_archive_path(root)?;
            dir.is_empty().then(|| std::fs::canonicalize(archive).ok()).flatten()
        })
        .collect();
    for (binary, sources) in attachments {
        if std::fs::canonicalize(binary).is_ok_and(|p| binaries.contains(&p))
            && ide_vfs::is_archive_file(sources)
            && sources.is_file()
        {
            roots.push(ide_vfs::archive_root(sources));
        }
    }
}

/// The same boundary applies to replacing an individual result and rerunning a
/// query after its displayed match limit. Even explicit archive paths from IPC
/// cannot be edited. Canonical paths also cover aliases of discovered folders.
pub(crate) struct ReadOnlyLibraries(Vec<(PathBuf, Option<PathBuf>)>);

impl ReadOnlyLibraries {
    pub(crate) fn new(roots: &[PathBuf]) -> Self {
        Self(
            roots
                .iter()
                .filter(|r| !ide_vfs::is_archive_path(r))
                .map(|r| (r.clone(), std::fs::canonicalize(r).ok()))
                .collect(),
        )
    }

    pub(crate) fn contains(&self, path: &Path) -> bool {
        if ide_vfs::is_archive_path(path) || ide_vfs::is_archive_file(path) {
            return true;
        }
        if self.0.is_empty() {
            return false;
        }
        let real = std::fs::canonicalize(path).ok();
        self.0.iter().any(|(root, canonical)| {
            super::path_starts_with(path, root)
                || real.as_ref().zip(canonical.as_ref()).is_some_and(|(p, r)| super::path_starts_with(p, r))
        })
    }
}

pub(crate) fn read_only(roots: &[PathBuf], path: &Path) -> bool {
    ReadOnlyLibraries::new(roots).contains(path)
}

pub(super) fn search(
    roots: &[PathBuf],
    query: &SearchQuery,
    literals: Option<Literals<'_>>,
    decode: &(dyn Fn(&Path, &[u8]) -> Option<String> + Sync),
    cancel: &CancellationToken,
    seen: HashSet<PathBuf>,
    emit: &(dyn Fn(FileMatches) + Sync),
) -> IdeResult<SearchSummary> {
    let started = Instant::now();
    if query.pattern.is_empty() {
        return Ok(SearchSummary::default());
    }
    let matcher = TextMatcher::new(query)?;
    let max = if query.max_matches == 0 { 10_000 } else { query.max_matches };
    let per_file = if query.skip_large_files {
        ide_search::MAX_CODE_INSIGHT_FILE_BYTES as usize
    } else {
        ide_search::MAX_SEARCH_BUFFER_BYTES
    };
    let seen = seen.iter().filter_map(|p| std::fs::canonicalize(p).ok()).chain(seen.iter().cloned()).collect();
    let mut scan = Scan {
        matcher: &matcher,
        literals,
        decode,
        cancel,
        seen,
        emit,
        max,
        per_file,
        entries: 0,
        bytes: 0,
        summary: SearchSummary::default(),
    };
    // Distinct archives with identical entry names have distinct identities.
    // Overlapping archive subroots share each central-directory walk.
    let mut archives: BTreeMap<PathBuf, (PathBuf, Vec<String>)> = BTreeMap::new();
    let mut folders: BTreeMap<PathBuf, PathBuf> = BTreeMap::new();
    for root in roots {
        if !scan.running() {
            break;
        }
        let archive = ide_vfs::split_archive_path(root)
            .or_else(|| ide_vfs::is_archive_file(root).then(|| (root.clone(), String::new())));
        if let Some((archive, dir)) = archive {
            if let Ok(real) = std::fs::canonicalize(&archive) {
                archives.entry(real).or_insert_with(|| (archive, Vec::new())).1.push(dir);
            }
        } else if let Ok(real) = std::fs::canonicalize(root)
            && real.is_dir()
        {
            folders.entry(real).or_insert_with(|| root.clone());
        }
    }
    let declared_whole_jars: Vec<_> =
        archives.values().filter(|(_, dirs)| dirs.iter().any(String::is_empty)).map(|(a, _)| a.clone()).collect();
    for archive in declared_whole_jars {
        if !scan.running() {
            break;
        }
        let (sources, limited) = companion_sources(&archive, cancel);
        scan.summary.library_limit_hit |= limited;
        for source in sources {
            if let Ok(real) = std::fs::canonicalize(&source) {
                archives.entry(real).or_insert_with(|| (source, Vec::new())).1.push(String::new());
            }
        }
    }
    for (_, (archive, dirs)) in archives {
        if !scan.running() {
            break;
        }
        // Zip-based packages (including JAR and source ZIP) use the read-only
        // archive VFS. A tar would require a separately bounded sequential decoder.
        if !archive
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| ide_vfs::ARCHIVE_EXTENSIONS.iter().any(|ext| ext.eq_ignore_ascii_case(e)))
        {
            continue;
        }
        if std::fs::metadata(&archive).is_ok_and(|m| m.len() > MAX_ARCHIVE_BYTES) {
            scan.summary.library_limit_hit = true;
            continue;
        }
        let folder = archive.file_name().unwrap_or_default().to_string_lossy();
        let accepts = |name: &str| {
            dirs.iter().any(|dir| dir.is_empty() || name.strip_prefix(dir.as_str()).is_some_and(|r| r.starts_with('/')))
                && matcher.accepts(Path::new(name), name)
        };
        let result = ide_vfs::visit_zip_entries(
            &archive,
            MAX_ENTRIES.saturating_sub(scan.entries),
            cancel,
            accepts,
            |name, size, reader| {
                if !scan.running() {
                    return false;
                }
                let path = ide_vfs::archive_entry_path(&archive, name);
                if scan.accepts(&path, name, path.clone()) {
                    scan.read(&path, format!("{folder}!/{name}"), size, reader);
                }
                scan.running()
            },
        );
        match result {
            Ok(Some(count)) => scan.entries = scan.entries.saturating_add(count),
            Ok(None) => {
                scan.summary.library_limit_hit = true;
                scan.entries = MAX_ENTRIES;
            }
            Err(err) => {
                if !cancel.is_cancelled() {
                    scan.summary.library_limit_hit = true;
                    tracing::debug!("library search {}: {err}", archive.display());
                }
            }
        }
    }
    for (real, folder) in folders {
        if !scan.running() {
            break;
        }
        let label = folder.file_name().unwrap_or_default().to_string_lossy();
        // A root is declared by dependency discovery; never follow additional
        // symlinks inside it or walk a Maven/Gradle cache ancestor.
        let walk = ignore::WalkBuilder::new(&folder)
            .standard_filters(false)
            .follow_links(false)
            .filter_entry(|e| !matches!(e.file_name().to_str(), Some(".git" | "__pycache__")))
            .build();
        for entry in walk {
            if !scan.running() {
                break;
            }
            scan.entries += 1;
            let Ok(entry) = entry else { continue };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                continue;
            }
            let path = entry.path();
            let Ok(rel) = path.strip_prefix(&folder) else { continue };
            let relative = rel.to_string_lossy().replace('\\', "/");
            if !matcher.accepts(path, &relative) {
                continue;
            }
            let Ok(actual) = std::fs::canonicalize(path) else { continue };
            if !super::path_starts_with(&actual, &real) || !scan.accepts(path, &relative, actual.clone()) {
                continue;
            }
            if let Ok(mut reader) = std::fs::File::open(&actual)
                && let Ok(meta) = reader.metadata()
                && meta.is_file()
            {
                scan.read(path, format!("{label}/{relative}"), meta.len(), &mut reader);
            }
        }
    }
    scan.summary.cancelled = cancel.is_cancelled();
    scan.summary.limit_hit = scan.summary.matches >= max;
    scan.summary.library_limit_hit |= scan.entries >= MAX_ENTRIES || scan.bytes >= MAX_BYTES;
    scan.summary.elapsed_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
    Ok(scan.summary)
}

struct Scan<'a> {
    matcher: &'a TextMatcher,
    literals: Option<Literals<'a>>,
    decode: &'a (dyn Fn(&Path, &[u8]) -> Option<String> + Sync),
    cancel: &'a CancellationToken,
    seen: HashSet<PathBuf>,
    emit: &'a (dyn Fn(FileMatches) + Sync),
    max: u32,
    per_file: usize,
    entries: usize,
    bytes: usize,
    summary: SearchSummary,
}

impl Scan<'_> {
    fn running(&self) -> bool {
        !self.cancel.is_cancelled()
            && self.summary.matches < self.max
            && self.entries < MAX_ENTRIES
            && self.bytes < MAX_BYTES
    }

    fn accepts(&mut self, path: &Path, relative: &str, identity: PathBuf) -> bool {
        self.matcher.accepts(path, relative) && self.seen.insert(identity)
    }

    fn read(&mut self, path: &Path, relative: String, size: u64, reader: &mut dyn Read) {
        let available = self.per_file.min(MAX_BYTES.saturating_sub(self.bytes));
        if size > available as u64 {
            self.summary.library_limit_hit = true;
            return;
        }
        // Header sizes are untrusted. Enforce the real uncompressed byte limit
        // and poll cancellation between buffer reads, including decompression.
        let mut bytes = Vec::with_capacity(size as usize);
        let mut buffer = [0; 32 * 1024];
        while !self.cancel.is_cancelled() {
            let max = buffer.len().min(available.saturating_sub(bytes.len()).saturating_add(1));
            match reader.read(&mut buffer[..max]) {
                Ok(0) => break,
                Ok(n) => {
                    self.bytes = self.bytes.saturating_add(n);
                    if bytes.len().saturating_add(n) > available {
                        self.summary.library_limit_hit = true;
                        return;
                    }
                    bytes.extend_from_slice(&buffer[..n]);
                }
                Err(_) => {
                    self.summary.library_limit_hit = true;
                    return;
                }
            }
        }
        if self.cancel.is_cancelled() || self.bytes > MAX_BYTES {
            return;
        }
        let Some(text) = (self.decode)(path, &bytes) else { return };
        if text.len() > self.per_file {
            self.summary.library_limit_hit = true;
            return;
        }
        let remaining = self.max.saturating_sub(self.summary.matches);
        if let Some(file) = self.matcher.find(path, relative, &text, self.literals, remaining, self.cancel) {
            if self.cancel.is_cancelled() {
                return;
            }
            let count: u32 = file.matches.iter().map(|l| l.ranges.len() as u32).sum();
            self.summary.matches = self.summary.matches.saturating_add(count);
            self.summary.files += 1;
            (self.emit)(file);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::Mutex;

    fn query() -> SearchQuery {
        SearchQuery {
            pattern: "needle".into(),
            is_regex: false,
            case_sensitive: false,
            whole_word: true,
            include: Vec::new(),
            exclude: Vec::new(),
            scope: ide_search::SearchScope::ProjectAndLibraries,
            max_matches: 100,
            context: Default::default(),
            include_excluded: false,
            skip_large_files: false,
        }
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        for (name, content) in entries {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(content).unwrap();
        }
        zip.finish().unwrap();
    }

    fn collect(
        roots: &[PathBuf],
        query: &SearchQuery,
        cancel: &CancellationToken,
    ) -> (SearchSummary, Vec<FileMatches>) {
        let files = Mutex::new(Vec::new());
        let summary =
            search(roots, query, None, &|_, bytes| ide_vfs::decode_text(bytes, None), cancel, HashSet::new(), &|f| {
                files.lock().unwrap().push(f)
            })
            .unwrap();
        (summary, files.into_inner().unwrap())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn library_search_coordinates_match_the_read_only_editor_decoding() {
        use crate::{Host, HostConfig, ops::Channel};
        use ide_core::RequestId;
        use std::sync::Arc;

        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let jar = base.join("resources.jar");
        let gbk = ide_vfs::encode("标题 needle", "gbk", false).unwrap();
        let encoded = ide_vfs::archive_entry_path(&jar, "mapped.txt");
        write_zip(
            &jar,
            &[
                ("messages.properties", br"hello=\u4f60\u597d\uD83D\uDE00 needle"),
                ("legacy.txt", &gbk),
                ("mapped.txt", "é needle".as_bytes()),
            ],
        );
        let host = Host::new(HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let mut defaults = (*project.documents.file_defaults()).clone();
        defaults.native_to_ascii = true;
        defaults.global_fallback = "gbk".into();
        // An explicit per-file mapping overrides valid UTF-8, just as reload
        // with encoding does; a fallback does not.
        defaults.mappings.push((encoded, "windows-1252".into()));
        project.documents.set_file_defaults(defaults);
        host.mcp_reports.set_libraries("main", &project, vec![ide_vfs::archive_root(&jar)]);
        let found = Arc::new(Mutex::new(Vec::new()));
        let out = found.clone();
        super::super::search_start(
            &host,
            "main",
            RequestId::next(),
            query(),
            Channel::new(move |event| {
                if let super::super::SearchEvent::File { file } = event {
                    out.lock().unwrap().push(file);
                }
            }),
        )
        .await
        .unwrap();
        let files = std::mem::take(&mut *found.lock().unwrap());
        assert_eq!(files.len(), 3);
        for file in files {
            let opened = project.documents.open(&file.path.0).unwrap();
            assert!(opened.read_only);
            let m = &file.matches[0];
            let line = opened.text.lines().nth(m.line as usize).unwrap();
            assert_eq!(m.text, line);
            let at = line.find("needle").unwrap();
            let col = line[..at].encode_utf16().count() as u32;
            assert_eq!(m.ranges, vec![(col, col + 6)]);
            if file.rel_path.ends_with("messages.properties") {
                assert_eq!(opened.text, "hello=你好😀 needle");
                assert_eq!(col, 11);
            } else if file.rel_path.ends_with("legacy.txt") {
                assert_eq!(opened.text, "标题 needle");
                assert_eq!(col, 3);
            } else {
                assert_eq!(opened.text, "Ã© needle");
                assert_eq!(col, 3);
            }
            project.documents.close(opened.id);
        }
        host.close_project("main");
        host.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn search_stream_and_replace_all_share_the_project_library_boundary() {
        use crate::{Host, HostConfig, ops::Channel};
        use ide_core::RequestId;
        use ide_search::{ReplaceEvent, ReplaceTarget, SearchScope};
        use std::sync::Arc;

        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        let second = base.join("second");
        let library = base.join("dependency");
        for dir in [&root, &second, &library] {
            std::fs::create_dir(dir).unwrap();
        }
        let source = root.join("src.txt");
        std::fs::write(&source, "needle needle").unwrap();
        let archive = library.join("dependency.jar");
        let entry = ide_vfs::archive_entry_path(&archive, "res/app.xml");
        write_zip(&archive, &[("res/app.xml", b"<value>needle</value>")]);
        let before = std::fs::read(&archive).unwrap();
        let folder_path = library.join("src.txt");
        std::fs::write(&folder_path, "needle").unwrap();

        let host = Host::new(HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        // The same SDK discovery backing External Libraries recognizes actual
        // Project Structure declarations; no frontend-provided root is needed.
        project
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "projectStructure.libraries",
                serde_json::json!([{
                    "name": "dependency",
                    "classes": [archive],
                    "sources": [library],
                }]),
            )
            .unwrap();
        let discovered =
            crate::ops::sdk::search_library_roots(&host, "main", &project, &Default::default()).await.unwrap();
        assert!(discovered.contains(&ide_vfs::archive_root(&archive)));
        assert!(discovered.contains(&library));
        // Restrict this deterministic text-count assertion to the fixture
        // declarations, not a machine's optional JDK installation.
        host.mcp_reports.set_libraries("main", &project, vec![ide_vfs::archive_root(&archive), library.clone()]);
        for (scope, expected) in [(SearchScope::Project, 2), (SearchScope::ProjectAndLibraries, 4)] {
            let q = SearchQuery { scope, ..query() };
            let events = Arc::new(Mutex::new(Vec::new()));
            let out = events.clone();
            super::super::search_start(
                &host,
                "main",
                RequestId::next(),
                q,
                Channel::new(move |event| out.lock().unwrap().push(event)),
            )
            .await
            .unwrap();
            let events = events.lock().unwrap();
            let hits: Vec<_> = events
                .iter()
                .filter_map(|e| match e {
                    super::super::SearchEvent::File { file } => Some(file),
                    _ => None,
                })
                .collect();
            let summary = events
                .iter()
                .find_map(|e| match e {
                    super::super::SearchEvent::Done { summary } => Some(summary),
                    _ => None,
                })
                .unwrap();
            assert_eq!(summary.matches, expected);
            assert_eq!(hits.iter().filter(|f| f.library).count(), if expected == 4 { 2 } else { 0 });
            assert_eq!(hits[0].path.0, source);
        }
        let opened = project.documents.open(&entry).unwrap();
        assert!(opened.read_only);
        project.documents.close(opened.id);

        // Explicit malicious targets cannot edit dependencies, whether or not
        // they were in the displayed result list.
        let targets = [&entry, &folder_path]
            .into_iter()
            .map(|p| ReplaceTarget { path: p.as_path().into(), only: None, skip: None, found: None })
            .collect();
        super::super::replace_in_files(
            &host,
            "main",
            RequestId::next(),
            query(),
            "changed".into(),
            false,
            targets,
            false,
            Channel::new(|_| {}),
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&archive).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&folder_path).unwrap(), "needle");
        assert!(
            super::super::replace_preview(&host, "main", query(), "changed".into(), false, entry.clone(), None, None,)
                .await
                .is_err()
        );

        // Replace All after a capped expanded search must replace both project
        // matches and leave library bytes untouched, including unlisted matches.
        let q = SearchQuery { max_matches: 1, ..query() };
        let summary = Arc::new(Mutex::new(None));
        let out = summary.clone();
        super::super::replace_in_files(
            &host,
            "main",
            RequestId::next(),
            q,
            "changed".into(),
            false,
            Vec::new(),
            true,
            Channel::new(move |event| {
                if let ReplaceEvent::Done { summary } = event {
                    *out.lock().unwrap() = Some(summary);
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(summary.lock().unwrap().as_ref().unwrap().replacements, 2);
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "changed changed");
        assert_eq!(std::fs::read(&archive).unwrap(), before);
        assert_eq!(std::fs::read_to_string(&folder_path).unwrap(), "needle");

        // A cancelled request emits no library rows or stale project results.
        let request = RequestId::next();
        host.cancel_request(request);
        let events = Arc::new(Mutex::new(Vec::new()));
        let out = events.clone();
        super::super::search_start(&host, "main", request, query(), Channel::new(move |e| out.lock().unwrap().push(e)))
            .await
            .unwrap();
        assert!(
            events
                .lock()
                .unwrap()
                .iter()
                .all(|e| matches!(e, super::super::SearchEvent::Done { summary } if summary.cancelled))
        );

        // Simulate discovery that completed just as the window switched. The
        // old roots can never be used for the replacement project/incarnation.
        host.trust.decide(&second, true, false).unwrap();
        let other = host.open_project("main", &second).unwrap();
        assert!(host.mcp_reports.library_snapshot("main", &other).is_none());
        host.mcp_reports.set_libraries("main", &project, vec![ide_vfs::archive_root(&archive)]);
        assert!(host.mcp_reports.library_snapshot("main", &other).is_none());
        host.close_project("main");
        host.shutdown().await;
    }

    #[test]
    fn searches_paired_maven_and_gradle_sources_without_scanning_other_artifacts() {
        let tmp = tempfile::tempdir().unwrap();
        let maven = tmp.path().join("m2/group/artifact/1");
        let gradle = tmp.path().join("gradle/caches/modules-2/files-2.1/group/artifact/1");
        for dir in [&maven, &gradle.join("hash-a"), &gradle.join("hash-b"), &gradle.join("hash-c")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let a = maven.join("artifact-1.jar");
        let b = gradle.join("hash-a/artifact-1.jar");
        let a_sources = maven.join("artifact-1-sources.jar");
        let b_sources = gradle.join("hash-b/artifact-1-sources.jar");
        write_zip(&a, &[("config/app.xml", b"needle")]);
        write_zip(&b, &[("config/app.xml", b"needle")]);
        write_zip(&a_sources, &[("pkg/A.java", b"// needle")]);
        write_zip(&b_sources, &[("pkg/B.java", b"// needle")]);
        write_zip(&gradle.join("hash-c/unrelated-1-sources.jar"), &[("pkg/Hidden.java", b"needle")]);
        let roots = [ide_vfs::archive_root(&a), ide_vfs::archive_root(&b)];
        let (summary, files) = collect(&roots, &query(), &Default::default());
        assert_eq!(summary.matches, 4);
        let paths: HashSet<_> = files.into_iter().map(|f| f.path.0).collect();
        assert_eq!(
            paths,
            HashSet::from([
                ide_vfs::archive_entry_path(&a, "config/app.xml"),
                ide_vfs::archive_entry_path(&b, "config/app.xml"),
                ide_vfs::archive_entry_path(&a_sources, "pkg/A.java"),
                ide_vfs::archive_entry_path(&b_sources, "pkg/B.java"),
            ])
        );
        // An explicit subroot does not expand to an unrelated whole source JAR.
        assert_eq!(collect(&[ide_vfs::archive_entry_path(&a, "config")], &query(), &Default::default()).0.matches, 1);
    }

    #[test]
    fn searches_declared_sources_and_resources_and_keeps_archive_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a.jar");
        let b = tmp.path().join("b.jar");
        let hidden = tmp.path().join("unrelated.jar");
        write_zip(
            &a,
            &[
                ("pkg/Sample.java", b"// header\n// needle"),
                ("config/app.xml", b"<value>needle</value>"),
                ("pkg/Sample.class", b"needle"),
                ("pkg/binary.txt", b"\0needle\0"),
                ("outside/secret.txt", b"needle"),
            ],
        );
        write_zip(&b, &[("config/app.xml", b"<other>needle</other>")]);
        write_zip(&hidden, &[("not-declared.txt", b"needle")]);
        let folder = tmp.path().join("declared");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("app.properties"), "key=needle").unwrap();
        let roots = vec![
            ide_vfs::archive_entry_path(&a, "pkg"),
            ide_vfs::archive_entry_path(&a, "config"),
            ide_vfs::archive_entry_path(&a, "pkg"),
            ide_vfs::archive_root(&b),
            folder.clone(),
        ];
        let (summary, files) = collect(&roots, &query(), &Default::default());
        assert_eq!(summary.matches, 4);
        assert!(files.iter().all(|f| f.library));
        let paths: HashSet<_> = files.iter().map(|f| f.path.0.clone()).collect();
        assert_eq!(
            paths,
            HashSet::from([
                ide_vfs::archive_entry_path(&a, "pkg/Sample.java"),
                ide_vfs::archive_entry_path(&a, "config/app.xml"),
                ide_vfs::archive_entry_path(&b, "config/app.xml"),
                folder.join("app.properties"),
            ])
        );
        assert_eq!(files.iter().find(|f| f.rel_path.ends_with("Sample.java")).unwrap().matches[0].line, 1);
        let mut q = query();
        q.include = vec!["*.xml".into()];
        let (_, files) = collect(&roots, &q, &Default::default());
        assert_eq!(files.len(), 2);
        // The shared file-mask parser keeps commas within brace alternatives for
        // archive names too, and applies negated masks after matching.
        q.include = vec!["*.{java,xml}, !*Sample.java".into()];
        let (_, files) = collect(&roots, &q, &Default::default());
        assert_eq!(files.len(), 2);
        assert!(files.iter().all(|f| f.rel_path.ends_with("app.xml")));
        q.include = vec!["*.xml".into()];
        // Replacing an archive at the same path must not reuse stale content.
        write_zip(&b, &[("config/app.xml", b"different")]);
        assert_eq!(collect(&roots, &q, &Default::default()).1.len(), 1);
        q.max_matches = 1;
        let (summary, files) = collect(&roots, &q, &Default::default());
        assert_eq!(summary.matches, 1);
        assert!(summary.limit_hit);
        assert_eq!(files.len(), 1);
        let cancel = CancellationToken::new();
        cancel.cancel();
        let (summary, files) = collect(&roots, &query(), &cancel);
        assert!(summary.cancelled && files.is_empty());
        assert!(read_only(&roots, &ide_vfs::archive_entry_path(&a, "pkg/Sample.java")));
        assert!(read_only(&roots, &folder.join("app.properties")));
        assert!(!read_only(&roots, &tmp.path().join("project.txt")));
    }
}
