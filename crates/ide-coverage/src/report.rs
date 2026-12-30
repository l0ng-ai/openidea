//! The HTML report of a suite (Generate Coverage Report): `index.html` and a page per source file.
use crate::{CoverageSuite, FileCoverage, LineCoverage};
use ide_core::ipc_path::to_ipc;
use ide_core::{IdeError, IdeResult};
use std::collections::BTreeMap;
use std::fmt::Write;
use std::path::{Path, PathBuf};

/// Tells an earlier report, which may be replaced, from a page of the user's.
const MARKER: &str = r#"<meta name="generator" content="OpenIDEA coverage report">"#;
const PAGES: &str = "sources";
const STYLE: &str = "\
:root{color-scheme:light dark;--fg:#1f2329;--muted:#6b7280;--line:#e3e5e8;--bg:#fff;--link:#2f5fd0;--c:#dff3e2;--p:#fbf0c9;--u:#fbdedd}\
@media(prefers-color-scheme:dark){:root{--fg:#d5d8dd;--muted:#8b919b;--line:#393c42;--bg:#1e1f22;--link:#7da5f5;--c:#20392a;--p:#443b1c;--u:#482a2b}}\
body{margin:24px;font:14px/1.5 system-ui,sans-serif;color:var(--fg);background:var(--bg)}\
h1{font-size:20px;margin:0 0 4px;overflow-wrap:anywhere}p{margin:0 0 16px;color:var(--muted)}a{color:var(--link)}\
table{border-collapse:collapse}th,td{text-align:left;padding:3px 24px 3px 0;border-bottom:1px solid var(--line)}\
.n{text-align:right;white-space:nowrap}.dir th{padding-top:14px}.file td:first-child{padding-left:16px}\
.src{font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;min-width:100%}.src td{border:0;padding:0 12px 0 0;white-space:pre;tab-size:4}\
.src .n{color:var(--muted);user-select:none}.c{background:var(--c)}.p{background:var(--p)}.u{background:var(--u)}\
";

/// Covered and total lines and branches.
#[derive(Clone, Copy, Default)]
struct Counts {
    lines: (u64, u64),
    branches: (u64, u64),
}

impl Counts {
    fn of<'a>(files: impl IntoIterator<Item = &'a FileCoverage>) -> Self {
        let mut sum = Self::default();
        files.into_iter().for_each(|f| sum.add(f));
        sum
    }

    fn add(&mut self, f: &FileCoverage) {
        self.lines.0 += u64::from(f.lines_covered);
        self.lines.1 += u64::from(f.lines_total);
        self.branches.0 += u64::from(f.branches_covered);
        self.branches.1 += u64::from(f.branches_total);
    }

    fn cells(self, branches: bool) -> String {
        let mut out = format!("<td class=\"n\">{}</td>", percent(self.lines));
        if branches {
            let _ = write!(out, "<td class=\"n\">{}</td>", percent(self.branches));
        }
        out
    }

    fn summary(self, branches: bool) -> String {
        let mut out = format!("Lines: {}", percent(self.lines));
        if branches {
            let _ = write!(out, ", branches: {}", percent(self.branches));
        }
        out
    }
}

/// As in the Coverage tool window: `85% (17/20)`, rounded down.
fn percent((covered, total): (u64, u64)) -> String {
    if total == 0 {
        return "n/a".into();
    }
    let shown = match covered * 100 / total {
        0 if covered > 0 => "&lt;1".into(),
        p => p.to_string(),
    };
    format!("{shown}% ({covered}/{total})")
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

fn page(title: &str, body: &str) -> String {
    let title = escape(title);
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n{MARKER}\n\
         <meta name=\"viewport\" content=\"width=device-width\">\n<title>{title}</title>\n\
         <style>{STYLE}</style>\n</head>\n<body>\n{body}</body>\n</html>\n"
    )
}

fn source_page(name: &str, file: &FileCoverage, branches: bool, text: &str) -> String {
    let mut body = format!(
        "<p><a href=\"../index.html\">All files</a></p>\n<h1>{}</h1>\n<p>{}</p>\n<table class=\"src\">\n",
        escape(name),
        Counts::of([file]).summary(branches)
    );
    // Go profiles count a line's blocks instead.
    let unit = if branches { "Branches" } else { "Blocks" };
    let by_line: BTreeMap<u32, &LineCoverage> = file.lines.iter().map(|l| (l.line, l)).collect();
    for (line, code) in (0u32..).zip(text.lines()) {
        let (class, hits, outcomes) = match by_line.get(&line) {
            None => ("", String::new(), String::new()),
            Some(l) => (
                if l.hits == 0 {
                    " class=\"u\""
                } else if l.partial() {
                    " class=\"p\""
                } else {
                    " class=\"c\""
                },
                l.hits.to_string(),
                if l.branches_total > 0 {
                    format!("{}/{}", l.branches_covered, l.branches_total)
                } else {
                    String::new()
                },
            ),
        };
        let n = line + 1;
        let _ = writeln!(
            body,
            "<tr id=\"L{n}\"{class}><td class=\"n\">{n}</td><td class=\"n\" title=\"Hits\">{hits}</td>\
             <td class=\"n\" title=\"{unit}\">{outcomes}</td><td>{}</td></tr>",
            escape(code)
        );
    }
    body.push_str("</table>\n");
    page(name, &body)
}

/// Writes the report of `suite`, shown as `name`, into `dir` (created) and returns its `index.html`.
/// `text` reads a source file; one it can't read is listed without a page. An earlier report in
/// `dir` is replaced; anything else in the report's place is an error.
pub fn write_report(
    suite: &CoverageSuite,
    name: &str,
    root: &Path,
    dir: &Path,
    text: impl Fn(&Path) -> Option<String>,
) -> IdeResult<PathBuf> {
    let index = dir.join("index.html");
    let pages = dir.join(PAGES);
    if index.exists() {
        if !std::fs::read(&index).map_err(at(&index))?.windows(MARKER.len()).any(|w| w == MARKER.as_bytes()) {
            return Err(not_a_report(&index));
        }
    } else if pages.exists() {
        return Err(not_a_report(&pages));
    }

    std::fs::create_dir_all(&pages).map_err(at(&pages))?;
    // Marks the directory first, so that a report that failed halfway can be generated again.
    std::fs::write(&index, page("Coverage", "")).map_err(at(&index))?;
    remove_pages(&pages).map_err(at(&pages))?;

    // Directory → (file name, file), in the order of the index.
    let mut dirs: BTreeMap<String, BTreeMap<String, &FileCoverage>> = BTreeMap::new();
    // Every directory with what lies below it, as in the Coverage tool window.
    let mut sums: BTreeMap<String, Counts> = BTreeMap::new();
    for file in &suite.files {
        let shown = to_ipc(file.path.strip_prefix(root).unwrap_or(&file.path));
        let (parent, base) = shown.rsplit_once('/').unwrap_or(("", &shown));
        let ends = parent.match_indices('/').map(|(i, _)| i).chain([parent.len()]);
        for dir in ends.map(|end| &parent[..end]) {
            sums.entry(dir.to_owned()).or_default().add(file);
        }
        dirs.entry(parent.to_owned()).or_default().insert(base.to_owned(), file);
    }

    let branches = suite.has_branches;
    let total = Counts::of(&suite.files);
    let mut body = format!(
        "<h1>Coverage: {}</h1>\n<p>{}</p>\n<table>\n<tr><th>Element</th><th class=\"n\">Line, %</th>{}</tr>\n",
        escape(name),
        escape(&suite.runner),
        if branches { "<th class=\"n\">Branch, %</th>" } else { "" },
    );
    let _ = writeln!(body, "<tr><th>All files</th>{}</tr>", total.cells(branches));
    let mut written = 0;
    for (parent, files) in &dirs {
        if !parent.is_empty() {
            let _ =
                writeln!(body, "<tr class=\"dir\"><th>{}</th>{}</tr>", escape(parent), sums[parent].cells(branches));
        }
        for (base, &file) in files {
            let mut label = escape(base);
            if let Some(text) = text(&file.path) {
                let shown = if parent.is_empty() { base.clone() } else { format!("{parent}/{base}") };
                written += 1;
                let target = pages.join(format!("{written}.html"));
                std::fs::write(&target, source_page(&shown, file, branches, &text)).map_err(at(&target))?;
                label = format!("<a href=\"{PAGES}/{written}.html\">{label}</a>");
            }
            let _ = writeln!(body, "<tr class=\"file\"><td>{label}</td>{}</tr>", Counts::of([file]).cells(branches));
        }
    }
    body.push_str("</table>\n");

    std::fs::write(&index, page(&format!("Coverage: {name}"), &body)).map_err(at(&index))?;
    Ok(index)
}

fn at(path: &Path) -> impl Fn(std::io::Error) -> IdeError + '_ {
    move |e| {
        let mut error = IdeError::from(e);
        error.message = format!("{}: {}", path.display(), error.message);
        error
    }
}

fn not_a_report(path: &Path) -> IdeError {
    IdeError::invalid(format!("{} is not part of a coverage report. Choose another directory.", path.display()))
}

/// Removes the pages of an earlier report, which may have had more files.
fn remove_pages(pages: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(pages)? {
        let path = entry?.path();
        let numbered = path.file_stem().is_some_and(|s| s.to_string_lossy().bytes().all(|b| b.is_ascii_digit()));
        if numbered && path.extension().is_some_and(|e| e == "html") {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(line: u32, hits: u32, branches_covered: u32, branches_total: u32) -> LineCoverage {
        LineCoverage { line, hits, branches_total, branches_covered }
    }

    fn file(path: &str, lines: Vec<LineCoverage>) -> FileCoverage {
        FileCoverage {
            path: PathBuf::from(path).into(),
            lines_total: lines.len() as u32,
            lines_covered: lines.iter().filter(|l| l.hits > 0).count() as u32,
            branches_total: lines.iter().map(|l| l.branches_total).sum(),
            branches_covered: lines.iter().map(|l| l.branches_covered).sum(),
            lines,
        }
    }

    fn suite(files: Vec<FileCoverage>) -> CoverageSuite {
        CoverageSuite { runner: "lcov".into(), has_branches: true, files }
    }

    fn write(suite: &CoverageSuite, dir: &Path) -> IdeResult<PathBuf> {
        write_report(suite, "unit <all>", Path::new("/p"), dir, |path| {
            (!path.ends_with("gone.ts")).then(|| "if (a < b) {\n\n  run();\n}\n".into())
        })
    }

    fn read(dir: &Path, name: &str) -> String {
        std::fs::read_to_string(dir.join(name)).unwrap()
    }

    #[test]
    fn index_lists_directories_and_links_the_sources() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("new/report");
        let suite = suite(vec![
            file("/p/src/b&c.ts", vec![line(0, 2, 1, 2), line(2, 0, 0, 0)]),
            file("/p/src/gone.ts", vec![line(0, 1, 0, 0)]),
            file("/p/main.ts", vec![]),
            file("/p/src/ui/x.ts", vec![line(0, 0, 0, 0)]),
            file("/other/lib.ts", vec![line(0, 1, 0, 0)]),
        ]);
        assert_eq!(write(&suite, &dir).unwrap(), dir.join("index.html"));
        let index = read(&dir, "index.html");
        assert!(index.contains("<title>Coverage: unit &lt;all&gt;</title>"), "{index}");
        assert!(index.contains("<th>All files</th><td class=\"n\">60% (3/5)</td><td class=\"n\">50% (1/2)</td>"));
        assert!(index.contains("<a href=\"sources/1.html\">main.ts</a></td><td class=\"n\">n/a</td>"));
        assert!(index.contains("<th>/other</th>"));
        assert!(index.contains("<th>src</th><td class=\"n\">50% (2/4)</td>"));
        assert!(index.contains("<th>src/ui</th><td class=\"n\">0% (0/1)</td>"));
        assert!(index.contains("<a href=\"sources/3.html\">b&amp;c.ts</a></td><td class=\"n\">50% (1/2)</td>"));
        // Its source can't be read: listed, without a page.
        assert!(index.contains("<td>gone.ts</td><td class=\"n\">100% (1/1)</td>"));
        assert!(read(&dir, "sources/3.html").contains("<h1>src/b&amp;c.ts</h1>"));
        assert!(read(&dir, "sources/4.html").contains("<h1>src/ui/x.ts</h1>"));
        assert!(!dir.join("sources/5.html").exists());
    }

    #[test]
    fn source_page_marks_lines() {
        let covered = file("/p/a.ts", vec![line(0, 2, 1, 2), line(2, 0, 0, 0), line(3, 7, 0, 0), line(90, 1, 0, 0)]);
        let html = source_page("a.ts", &covered, true, "if (a < b) {\n\n  run();\n}\n");
        let row = |n: u32| html.lines().find(|l| l.starts_with(&format!("<tr id=\"L{n}\""))).unwrap_or_default();
        assert!(row(1).contains("class=\"p\"") && row(1).contains(">2</td>") && row(1).contains(">1/2</td>"));
        assert!(row(1).ends_with("<td>if (a &lt; b) {</td></tr>"));
        assert!(row(2).starts_with("<tr id=\"L2\"><td"));
        assert!(row(3).contains("class=\"u\"") && row(3).contains(">0</td>"));
        assert!(row(4).contains("class=\"c\"") && row(4).contains(">7</td>"));
        // Coverage past the end of a file that got shorter is left out.
        assert_eq!(html.matches("<tr id=").count(), 4);
    }

    #[test]
    fn leaves_out_branches_a_suite_does_not_have() {
        let temp = tempfile::tempdir().unwrap();
        let mut go = suite(vec![file("/p/a.go", vec![line(0, 1, 1, 2)])]);
        go.has_branches = false;
        write(&go, temp.path()).unwrap();
        assert!(!read(temp.path(), "index.html").contains("Branch"));
        let source = read(temp.path(), "sources/1.html");
        assert!(source.contains("<p>Lines: 100% (1/1)</p>") && source.contains("title=\"Blocks\">1/2</td>"));
    }

    #[test]
    fn replaces_an_earlier_report_only() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("report");
        write(&suite(vec![file("/p/a.ts", vec![]), file("/p/b.ts", vec![])]), &dir).unwrap();
        std::fs::write(dir.join("sources/notes.html"), "mine").unwrap();
        write(&suite(vec![file("/p/b.ts", vec![])]), &dir).unwrap();
        assert!(read(&dir, "sources/1.html").contains("<h1>b.ts</h1>"));
        assert!(!dir.join("sources/2.html").exists());
        assert_eq!(read(&dir, "sources/notes.html"), "mine");

        let site = temp.path().join("site");
        std::fs::create_dir(&site).unwrap();
        std::fs::write(site.join("index.html"), "<h1>Home</h1>").unwrap();
        let error = write(&suite(vec![]), &site).unwrap_err();
        assert!(error.message.contains("index.html is not part of a coverage report"), "{}", error.message);
        assert_eq!(read(&site, "index.html"), "<h1>Home</h1>");
        assert!(!site.join("sources").exists());

        let code = temp.path().join("code");
        std::fs::create_dir_all(code.join("sources")).unwrap();
        assert!(write(&suite(vec![]), &code).is_err());
        assert!(!code.join("index.html").exists());

        let error = write(&suite(vec![]), &site.join("index.html/report")).unwrap_err();
        assert!(error.message.contains("report"), "{}", error.message);
    }

    #[test]
    fn percentages_round_down() {
        assert_eq!(percent((0, 0)), "n/a");
        assert_eq!(percent((0, 3)), "0% (0/3)");
        assert_eq!(percent((1, 300)), "&lt;1% (1/300)");
        assert_eq!(percent((29, 100)), "29% (29/100)");
        assert_eq!(percent((999, 1000)), "99% (999/1000)");
    }
}
