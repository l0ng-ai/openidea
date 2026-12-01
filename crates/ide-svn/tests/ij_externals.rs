//! Where an external lands, following IntelliJ's svn4idea `ExternalsDefinitionParserTest`.
//! IntelliJ parses each `svn:externals` line for the folder it names; OpenIDEA does not
//! parse the definitions: svn lays the externals out, and each one is found as a working
//! copy of its own where it is on disk. So each syntax of that test (an operative or peg
//! revision, leading blanks, a quoted folder, spaces and escaped quotes) is set here, the
//! working copy updated, and the external looked for at the folder IntelliJ expects.
//! Skipped without `svn` locally.

mod common;

use common::*;
use ide_core::CancellationToken;
use ide_svn::WorkingCopy;
use ide_vcs::Backend;

/// Sets `definition` as the trunk's `svn:externals`, after making `source` (a folder at the
/// repository root, `%`-escaped in `definition`) with one file; checks the external is a
/// working copy of its own at `folder`, and no change of the trunk. `pinned`: the definition
/// names the source's first revision, which the external must have.
fn external_lands_at(source: &str, definition: impl Fn(u64) -> String, folder: &str, pinned: bool) {
    let Some(repo) = repo() else { return };
    let import = repo.base.join("import");
    std::fs::create_dir_all(&import).unwrap();
    std::fs::write(import.join("l.txt"), "lib\n").unwrap();
    let out =
        repo.svn(&repo.base, &["import", "-m", "lib", import.to_str().unwrap(), &format!("{}/{source}", repo.url)]);
    let rev: u64 = out
        .rsplit("Committed revision ")
        .next()
        .unwrap()
        .chars()
        .filter(char::is_ascii_digit)
        .collect::<String>()
        .parse()
        .unwrap();
    // A later revision of the source: the definitions that name `rev` must get that one.
    let later = repo.base.join("later");
    repo.svn(&repo.base, &["checkout", "-q", &format!("{}/{source}", repo.url), later.to_str().unwrap()]);
    std::fs::write(later.join("l.txt"), "later\n").unwrap();
    repo.svn(&later, &["commit", "-q", "-m", "later"]);

    let wc = repo.checkout("wc");
    let cancel = CancellationToken::new();
    wc.set_property(wc.root(), "svn:externals", Some(&format!("{}\n", definition(rev)))).unwrap();
    commit(&wc, &[wc.root().to_path_buf()], "externals");
    wc.update(&[], None, &cancel).unwrap();

    let at = wc.root().join(folder);
    let want = if pinned { "lib\n" } else { "later\n" };
    assert_eq!(std::fs::read_to_string(at.join("l.txt")).unwrap(), want, "{folder}");
    let external = WorkingCopy::discover(&at, ctx()).unwrap().expect("the external is a working copy");
    assert_eq!(external.root(), at);
    assert_eq!(external.repository().path, format!("/{}", source_path(source)));
    assert!(wc.status().unwrap().is_empty(), "the external is no change of the trunk: {:?}", rows(&wc));
    // A change inside the external is the external's, not the trunk's.
    std::fs::write(at.join("l.txt"), "edited\n").unwrap();
    assert_eq!(rows(&external), ["l.txt:Modified"]);
    assert!(wc.status().unwrap().is_empty(), "{:?}", rows(&wc));
}

/// The repository path of `source`, `%`-escapes decoded.
fn source_path(source: &str) -> String {
    source.replace("%20", " ").replace("%22", "\"")
}

#[test]
fn an_operative_revision_before_the_url() {
    external_lands_at("skinproj", |r| format!("-r{r} ^/skinproj third-party/skins"), "third-party/skins", true);
}

#[test]
fn a_peg_revision_on_the_url() {
    external_lands_at("skinproj", |r| format!("^/skinproj@{r} third-party/skins"), "third-party/skins", true);
}

#[test]
fn leading_blanks_and_no_revision() {
    external_lands_at("sounds", |_| "      ^/sounds third-party/sounds".into(), "third-party/sounds", false);
}

#[test]
fn a_quoted_folder() {
    external_lands_at("skinproj", |r| format!("-r{r} ^/skinproj \"third-party/skins\""), "third-party/skins", true);
}

#[test]
fn a_quoted_folder_with_a_space() {
    external_lands_at("My%20Project", |_| "^/My%20Project \"My Project\"".into(), "My Project", false);
}

/// Not on Windows: a folder cannot be named with `"` there (svn's update says so itself).
#[cfg(not(windows))]
#[test]
fn a_folder_with_escaped_spaces_and_quotes() {
    external_lands_at(
        "%22Quotes%20Too%22",
        |_| r#"^/%22Quotes%20Too%22 \"Quotes\ Too\""#.into(),
        "\"Quotes Too\"",
        false,
    );
}
