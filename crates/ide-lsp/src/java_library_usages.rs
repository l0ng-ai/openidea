//! Usages in dependencies for java-analyzer. The server searches the classes of the class
//! path itself (`java-analyzer/findUsages` with `scope: "all"`) and says so in its
//! capabilities; the IDE only asks, and merges the answer with the project's.
//!
//! That search covers the dependencies but not the JDK, though its answer says it is complete.
//! The server does find usages in the JDK's classes that are open, so for a symbol of the JDK
//! those whose source mentions it are opened for one more search, like the project files
//! beyond a server's scope (see [`crate::scope`]).

use crate::scope::MAX_CANDIDATES;
use crate::{DocSnap, LONG_TIMEOUT, LspManager, Target};
use futures::StreamExt;
use ide_core::{CancellationToken, IdeError, IdeResult, Location, Pos};
use lsp_types as lsp;
use serde::Deserialize;
use serde_json::json;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::scope::Widened;
use crate::types::ReferencesIncomplete;

const FIND_USAGES: &str = "java-analyzer/findUsages";
/// Declared in `capabilities.experimental` by servers whose `scope: "all"` covers the
/// dependencies, not only the library sources that are open.
const FIND_USAGES_IN_LIBRARIES: &str = "java-analyzer/findUsagesInLibraries";

/// Whether `t` can search the dependencies for usages.
pub(crate) fn supported(t: &Target) -> bool {
    t.caps().raw["experimental"][FIND_USAGES_IN_LIBRARIES] == true
}

/// The first java-analyzer whose `findUsages` knows `skipUnrelatedModules`. An older one ignores
/// it, and runs the request ahead of its background work, where the standard one waits.
const COUNTS_BY_MODULE: semver::Version = semver::Version::new(0, 3, 40);

/// Whether `t` can count usages without searching the modules that cannot use the symbol.
pub(crate) fn counts_by_module(t: &Target) -> bool {
    t.caps().raw["experimental"][FIND_USAGES] == true
        && t.run.version.as_ref().is_some_and(|v| v.cmp_precedence(&COUNTS_BY_MODULE).is_ge())
}

/// Classes asked from the server at a time: it extracts their sources the first time.
const RESOLVE_AT_ONCE: usize = 16;

/// A symbol declared in the JDK's sources.
#[derive(Clone, Debug, PartialEq, Eq)]
struct JdkSymbol {
    /// The JDK's `src.zip`.
    sources: PathBuf,
    /// Its top-level class, as `java/util/List`.
    class: String,
    name: String,
}

impl JdkSymbol {
    /// How a JDK source of `package` (`java/util`) relates to the symbol: `None` when it can't
    /// use it, `Some(false)` when it names the class too, so it comes before the others.
    fn rank(&self, package: &str, text: &str) -> Option<bool> {
        if !mentions(text, &self.name) {
            return None;
        }
        let (home, class) = self.class.rsplit_once('/').unwrap_or(("", &self.class));
        if self.name != class {
            return Some(!mentions(text, class));
        }
        // A type has to be imported, unless it is written out or every file sees it.
        let home_dots = home.replace('/', ".");
        (package == home
            || home == "java/lang"
            || text.contains(&format!("{home_dots}.{class}"))
            || text.contains(&format!("{home_dots}.*")))
        .then_some(false)
    }
}

/// Whether `text` has `word` as a whole identifier.
fn mentions(text: &str, word: &str) -> bool {
    let part = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    !word.is_empty()
        && text.match_indices(word).any(|(at, _)| {
            !text[..at].chars().next_back().is_some_and(part)
                && !text[at + word.len()..].chars().next().is_some_and(part)
        })
}

/// The classes of the JDK whose source may use `symbol`, as class file entries, and whether
/// there are more than [`MAX_CANDIDATES`].
fn jdk_candidates(symbol: &JdkSymbol, cancel: &CancellationToken) -> IdeResult<(Vec<String>, bool)> {
    let open = || -> IdeResult<_> {
        let file = std::fs::File::open(&symbol.sources).map_err(|e| IdeError::internal(e.to_string()))?;
        zip::ZipArchive::new(std::io::BufReader::new(file)).map_err(|e| IdeError::internal(e.to_string()))
    };
    let count = open()?.len();
    // A JDK has some 15000 sources, 200 MB of text: each thread reads every n-th of them.
    let threads = std::thread::available_parallelism().map_or(1, usize::from).min(8);
    let search = |first: usize| -> IdeResult<Vec<(bool, usize, String)>> {
        let mut zip = open()?;
        let mut found = Vec::new();
        let mut bytes = Vec::new();
        for i in (first..count).step_by(threads) {
            if cancel.is_cancelled() {
                break;
            }
            let Ok(mut source) = zip.by_index(i) else { continue };
            let Some(class) = source.name().ok().and_then(|name| crate::java_project::source_class_entry(&name)) else {
                continue;
            };
            bytes.clear();
            if source.read_to_end(&mut bytes).is_err() {
                continue;
            }
            let package = class.rsplit_once('/').map_or("", |(package, _)| package);
            if let Some(rank) = symbol.rank(package, &String::from_utf8_lossy(&bytes)) {
                found.push((rank, i, class));
            }
        }
        Ok(found)
    };
    let mut found = Vec::new();
    std::thread::scope(|s| {
        let searches: Vec<_> = (0..threads).map(|first| s.spawn(move || search(first))).collect();
        for search in searches {
            found.extend(search.join().map_err(|_| IdeError::internal("searching the JDK's sources failed"))??);
        }
        IdeResult::Ok(())
    })?;
    found.sort();
    let more = found.len() > MAX_CANDIDATES;
    Ok((found.into_iter().take(MAX_CANDIDATES).map(|(_, _, class)| class).collect(), more))
}

#[derive(Deserialize)]
struct Usages {
    usages: Vec<Usage>,
    /// `false`: the server left some library classes out.
    complete: bool,
}

#[derive(Deserialize)]
struct ClassDocument {
    uri: String,
}

#[derive(Deserialize)]
struct Usage {
    location: lsp::Location,
}

impl LspManager {
    /// Usages in the project's sources for a number that is only shown: calls from a module that
    /// doesn't see the class of the method are missing.
    pub(crate) async fn java_usages_to_count(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        include_declaration: bool,
        cancel: &CancellationToken,
    ) -> IdeResult<Vec<Location>> {
        let mut params = snap.pos_params(t, pos);
        params["scope"] = "sources".into();
        params["includeDeclaration"] = include_declaration.into();
        params["skipUnrelatedModules"] = true.into();
        let answer: Option<Usages> = self.call(t, FIND_USAGES, params, Some(cancel), LONG_TIMEOUT).await?;
        let conv = self.conv(t.enc());
        Ok(answer.map_or_else(Vec::new, |a| a.usages.iter().filter_map(|u| conv.location(&u.location)).collect()))
    }

    /// Adds to `found` the usages in the dependencies and, for a symbol of the JDK, in the JDK;
    /// `shown` gets those of the dependencies first. A failure keeps `found`, marked incomplete.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn with_library_usages(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        include_declaration: bool,
        cancel: &CancellationToken,
        mut found: Widened<Vec<Location>>,
        shown: impl Fn(&Vec<Location>),
    ) -> IdeResult<Widened<Vec<Location>>> {
        let mut params = snap.pos_params(t, pos);
        params["scope"] = "all".into();
        params["includeDeclaration"] = include_declaration.into();
        let answer: IdeResult<Option<Usages>> = self.call(t, FIND_USAGES, params, Some(cancel), LONG_TIMEOUT).await;
        match answer {
            Ok(Some(answer)) => {
                let conv = self.conv(t.enc());
                found
                    .second
                    .get_or_insert_default()
                    .extend(answer.usages.iter().filter_map(|u| conv.location(&u.location)));
                if !answer.complete {
                    found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::TooManyFiles));
                }
            }
            Ok(None) => {}
            Err(_) if cancel.is_cancelled() => return Err(IdeError::cancelled()),
            Err(e) => {
                tracing::warn!("{}: usages in libraries: {}", t.server.name, e.message);
                found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::FilesSkipped));
            }
        }
        match self
            .jdk_usages(snap, t, pos, include_declaration, cancel, || {
                let all: Vec<_> = found.first.iter().chain(found.second.iter().flatten()).cloned().collect();
                shown(&all);
            })
            .await
        {
            Ok((usages, incomplete)) => {
                found.second.get_or_insert_default().extend(usages);
                found.incomplete = found.incomplete.or(incomplete);
            }
            Err(_) if cancel.is_cancelled() => return Err(IdeError::cancelled()),
            Err(e) => {
                tracing::warn!("{}: usages in the JDK: {}", t.server.name, e.message);
                found.incomplete = found.incomplete.or(Some(ReferencesIncomplete::FilesSkipped));
            }
        }
        Ok(found)
    }

    /// Usages of the symbol at `pos` in the JDK's classes, when the JDK declares it; `started`
    /// runs before they are searched.
    async fn jdk_usages(
        &self,
        snap: &DocSnap,
        t: &Target,
        pos: Pos,
        include_declaration: bool,
        cancel: &CancellationToken,
        started: impl FnOnce(),
    ) -> IdeResult<(Vec<Location>, Option<ReferencesIncomplete>)> {
        let none = || Ok((Vec::new(), None));
        let targets = std::slice::from_ref(t);
        let declared = self.goto_in(snap, targets, "textDocument/definition", pos, Some(cancel), None).await?;
        let Some(declaration) = declared.into_iter().find(|l| l.uri.is_none()) else { return none() };
        if declaration.path.starts_with(&self.project_root) {
            return none();
        }
        let Some(origin) = self.java_source_origin(&declaration.path).await? else { return none() };
        let archive = PathBuf::from(&origin.archive);
        if !archive.ends_with("src.zip") {
            // A JDK without its sources (`lib/modules`): what mentions the symbol is unknown.
            let image = ["modules", "ct.sym", "jrt-fs.jar", "rt.jar"].iter().any(|name| archive.ends_with(name));
            return Ok((Vec::new(), image.then_some(ReferencesIncomplete::FilesSkipped)));
        }
        let (Some(class), Some(name)) =
            (crate::java_project::source_class_entry(&origin.entry), crate::scope::search_word(snap, pos))
        else {
            return none();
        };
        started();
        let symbol = JdkSymbol { sources: archive, class: class.trim_end_matches(".class").to_owned(), name };
        let sources = symbol.sources.clone();
        let stop = cancel.clone();
        let (classes, more) = tokio::task::spawn_blocking(move || jdk_candidates(&symbol, &stop))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))??;
        let resolved: Vec<Option<PathBuf>> = futures::stream::iter(classes)
            .map(|class| self.materialized_class(t, &sources, class, cancel))
            .buffered(RESOLVE_AT_ONCE)
            .collect()
            .await;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let unresolved = resolved.iter().any(Option::is_none);
        let opened = self.open_transient(t, resolved.into_iter().flatten().collect(), cancel).await;
        let incomplete = if more {
            Some(ReferencesIncomplete::TooManyFiles)
        } else {
            (unresolved || opened.skipped).then_some(ReferencesIncomplete::FilesSkipped)
        };
        let mut params = snap.pos_params(t, pos);
        params["context"] = json!({ "includeDeclaration": include_declaration });
        let usages: Option<Vec<lsp::Location>> =
            self.call(t, "textDocument/references", params, Some(cancel), LONG_TIMEOUT).await?;
        let conv = self.conv(t.enc());
        Ok((usages.unwrap_or_default().iter().filter_map(|l| conv.location(l)).collect(), incomplete))
    }

    /// The file `t` keeps the source of a JDK class in. `None` when the server can't give one: a
    /// class its JDK doesn't have (another version's, another system's), or an error. java-analyzer
    /// finds the class by its name in its own JDK, so `archive` may be the `src.zip` it was found in.
    async fn materialized_class(
        &self,
        t: &Target,
        archive: &Path,
        class: String,
        cancel: &CancellationToken,
    ) -> Option<PathBuf> {
        let params = json!({ "archive": crate::uri::path_to_uri_string(archive), "entry": class });
        let answer: IdeResult<Option<ClassDocument>> =
            self.call(t, "java-analyzer/classFile", params, Some(cancel), LONG_TIMEOUT).await;
        crate::uri::uri_to_path(&answer.ok()??.uri)
    }
}

#[cfg(test)]
mod tests {
    use super::{JdkSymbol, Usages, jdk_candidates};
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn finds_the_jdk_sources_that_can_use_a_symbol() {
        let dir = tempfile::tempdir().unwrap();
        let sources = dir.path().join("src.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&sources).unwrap());
        for (entry, text) in [
            ("java.base/java/util/List.java", "package java.util; interface List { void add(); }"),
            ("java.base/java/util/Same.java", "package java.util; class Same { List l; }"),
            ("java.base/java/io/Star.java", "import java.util.*; class Star { List l; }"),
            ("java.base/java/io/Calls.java", "class Calls { void f() { it.add(); } }"),
            ("java.desktop/java/awt/Menu.java", "import java.awt.List; class Menu { List l; }"),
            ("java.sql/java/sql/Uses.java", "import java.util.List; class Uses { List l; { l.add(); } }"),
            ("java.sql/java/sql/Longer.java", "import java.util.*; class Longer { ArrayList l; { addAll(); } }"),
            ("java.sql/module-info.java", "// java.util.List add"),
        ] {
            zip.start_file(entry, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let candidates = |name: &str| {
            let symbol = JdkSymbol { sources: sources.clone(), class: "java/util/List".into(), name: name.into() };
            jdk_candidates(&symbol, &Default::default()).unwrap()
        };
        let classes = ["java/util/List", "java/util/Same", "java/io/Star", "java/sql/Uses"];
        assert_eq!(candidates("List"), (classes.map(|c| format!("{c}.class")).into(), false));
        // A method: those that name its class too come first.
        let classes = ["java/util/List", "java/sql/Uses", "java/io/Calls"];
        assert_eq!(candidates("add"), (classes.map(|c| format!("{c}.class")).into(), false));
    }

    #[test]
    fn the_servers_answer_is_read() {
        let range = json!({ "start": { "line": 1, "character": 2 }, "end": { "line": 1, "character": 5 } });
        let answer: Usages = serde_json::from_value(json!({
            "usages": [{
                "location": { "uri": "file:///lib/MenuScreens.java", "range": range },
                "access": "read",
                "kind": "type",
                "declaration": false
            }],
            "complete": false
        }))
        .unwrap();
        assert_eq!(answer.usages.len(), 1);
        assert!(!answer.complete);
        assert_eq!(answer.usages[0].location.range.start.line, 1);
    }
}
