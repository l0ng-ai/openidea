//! Repository browser, export, and checkout option operations in `ide_svn`.

use crate::common::*;
use ide_core::CancellationToken;
use ide_svn::{
    Depth, Settings, SvnContext, WorkingCopy, cat_url, export_url, list_url, remote_copy, remote_delete, remote_log,
    remote_mkdir, repository_root_url,
};
use ide_vcs::Backend;
use std::sync::Arc;

#[test]
fn remote_browser_list_log_cat_export_and_mutations() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");

    // Populate trunk with files and a binary file across revisions.
    let hello = write(&wc, "hello.txt", "v1\n");
    let dir_file = write(&wc, "sub/nested.txt", "nested\n");
    let bin = wc.root().join("bin.dat");
    std::fs::write(&bin, [0u8, 159, 146, 150]).unwrap();
    wc.files_added(&[hello.clone(), wc.root().join("sub"), dir_file, bin]).unwrap();
    let rev_v1 = commit(&wc, &[], "initial files");

    write(&wc, "hello.txt", "v2\n");
    let rev_v2 = commit(&wc, &[], "update hello to v2");

    // 1. list_url returns sorted dirs first then files with size and author.
    let trunk_url = format!("{}/trunk", repo.url);
    let entries = list_url(&trunk_url, None, ctx(), &cancel).unwrap();
    let names: Vec<_> = entries.iter().map(|e| (e.name.as_str(), e.kind.as_str())).collect();
    assert_eq!(names, vec![("sub", "dir"), ("bin.dat", "file"), ("hello.txt", "file")]);
    let hello_entry = entries.iter().find(|e| e.name == "hello.txt").unwrap();
    assert_eq!(hello_entry.size, Some(3));
    assert!(!hello_entry.author.is_empty());
    assert!(hello_entry.revision.is_some());

    // 2. remote_log returns history bounded by limit and optional revision.
    let log_all = remote_log(&trunk_url, None, 10, ctx(), &cancel).unwrap();
    assert!(log_all.len() >= 2);
    assert_eq!(log_all[0].summary, "update hello to v2");
    let log_at_v1 = remote_log(&trunk_url, Some(&rev_v1), 10, ctx(), &cancel).unwrap();
    assert_eq!(log_at_v1[0].summary, "initial files");

    // 3. cat_url reads text at HEAD and historical revisions, and rejects NUL binary data.
    let hello_url = format!("{trunk_url}/hello.txt");
    assert_eq!(cat_url(&hello_url, None, ctx(), &cancel).unwrap(), "v2\n");
    assert_eq!(cat_url(&hello_url, Some(&rev_v1), ctx(), &cancel).unwrap(), "v1\n");
    let bin_err = cat_url(&format!("{trunk_url}/bin.dat"), None, ctx(), &cancel).unwrap_err();
    assert!(bin_err.message.contains("Binary"), "unexpected binary error: {}", bin_err.message);

    // 4. export_url from URL and from WC produces clean unversioned directories (no .svn).
    let exported_url = repo.base.join("export-from-url");
    let lines = std::sync::Mutex::new(Vec::new());
    export_url(&trunk_url, &exported_url, Some(&rev_v1), Depth::Infinity, false, false, ctx(), &cancel, &|l| {
        lines.lock().unwrap().push(l);
    })
    .unwrap();
    assert!(!exported_url.join(".svn").exists());
    assert_eq!(std::fs::read_to_string(exported_url.join("hello.txt")).unwrap(), "v1\n");
    assert!(exported_url.join("sub/nested.txt").exists());
    assert!(!lines.lock().unwrap().is_empty());

    // Without overwrite, exporting onto an existing target errors instead of replacing it.
    std::fs::write(exported_url.join("hello.txt"), "local-keep\n").unwrap();
    assert!(
        export_url(
            &hello_url,
            &exported_url.join("hello.txt"),
            None,
            Depth::Infinity,
            false,
            false,
            ctx(),
            &cancel,
            &|_| {}
        )
        .is_err()
    );
    assert_eq!(std::fs::read_to_string(exported_url.join("hello.txt")).unwrap(), "local-keep\n");
    // With overwrite = true, existing file is replaced.
    export_url(
        &hello_url,
        &exported_url.join("hello.txt"),
        None,
        Depth::Infinity,
        false,
        true,
        ctx(),
        &cancel,
        &|_| {},
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(exported_url.join("hello.txt")).unwrap(), "v2\n");

    let exported_wc_shallow = repo.base.join("export-from-wc-files");
    export_url(
        wc.root().to_str().unwrap(),
        &exported_wc_shallow,
        None,
        Depth::Files,
        false,
        false,
        ctx(),
        &cancel,
        &|_| {},
    )
    .unwrap();
    assert!(exported_wc_shallow.join("hello.txt").exists());
    assert!(!exported_wc_shallow.join("sub").exists());

    // 5. remote_mkdir + remote_copy + remote_delete round-trip.
    let new_dir = format!("{}/tags", repo.url);
    assert!(remote_mkdir(&new_dir, "create tags", ctx(), &cancel).unwrap().is_some());
    let tag_url = format!("{}/tags/r{rev_v2}", repo.url);
    assert!(remote_copy(&trunk_url, &tag_url, Some(&rev_v2), "tag release", ctx(), &cancel).unwrap().is_some());
    let tag_entries = list_url(&format!("{}/tags", repo.url), None, ctx(), &cancel).unwrap();
    assert_eq!(tag_entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), vec![format!("r{rev_v2}")]);
    assert!(remote_delete(&tag_url, "remove tag", ctx(), &cancel).unwrap().is_some());
    let after_del = list_url(&format!("{}/tags", repo.url), None, ctx(), &cancel).unwrap();
    assert!(after_del.is_empty());

    let _ = rev_v2;
}

#[test]
fn checkout_with_options_respects_revision_depth_and_ignore_externals() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();

    // Create a shared folder for svn:externals.
    let shared_import = repo.base.join("shared-import");
    std::fs::create_dir_all(&shared_import).unwrap();
    std::fs::write(shared_import.join("ext.txt"), "ext\n").unwrap();
    repo.svn(
        &repo.base,
        &["import", "-q", "-m", "shared", shared_import.to_str().unwrap(), &format!("{}/branches/shared", repo.url)],
    );

    let wc = repo.checkout("wc");
    let f = write(&wc, "a.txt", "first\n");
    let sub = write(&wc, "dir/b.txt", "nested\n");
    wc.files_added(&[f, wc.root().join("dir"), sub]).unwrap();
    wc.set_property(wc.root(), "svn:externals", Some("^/branches/shared ext-dir\n")).unwrap();
    let rev1 = commit(&wc, &[], "r1 with external");

    write(&wc, "a.txt", "second\n");
    commit(&wc, &[], "r2 update");

    // Checkout at rev1 with ignore_externals = true.
    let co_rev1 = repo.base.join("co-rev1");
    WorkingCopy::checkout_with_options(
        &format!("{}/trunk", repo.url),
        Some(&rev1),
        &co_rev1,
        Depth::Infinity,
        true,
        false,
        ctx(),
        &cancel,
        &|_| {},
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(co_rev1.join("a.txt")).unwrap(), "first\n");
    assert!(!co_rev1.join("ext-dir").exists());

    // Checkout with Depth::Files excludes subdirectory `dir`.
    let co_files = repo.base.join("co-files");
    WorkingCopy::checkout_with_options(
        &format!("{}/trunk", repo.url),
        None,
        &co_files,
        Depth::Files,
        true,
        false,
        ctx(),
        &cancel,
        &|_| {},
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(co_files.join("a.txt")).unwrap(), "second\n");
    assert!(!co_files.join("dir").exists());
}

#[test]
fn historical_deleted_paths_and_large_preview_limit() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let wc = repo.checkout("wc");

    // Create `gone/secret.txt` and `huge.txt` (> 4 MiB) in r1, then delete `gone` in r2.
    let secret = write(&wc, "gone/secret.txt", "historical line\n");
    let huge = wc.root().join("huge.txt");
    std::fs::write(&huge, vec![b'x'; 4 * 1024 * 1024 + 128]).unwrap();
    wc.files_added(&[wc.root().join("gone"), secret, huge]).unwrap();
    let rev1 = commit(&wc, &[], "add gone and huge");

    let gone_dir_url = format!("{}/trunk/gone", repo.url);
    let gone_file_url = format!("{gone_dir_url}/secret.txt");
    let huge_url = format!("{}/trunk/huge.txt", repo.url);
    remote_delete(&gone_dir_url, "remove gone", ctx(), &cancel).unwrap();

    // Deleted at HEAD, but list_url / cat_url / remote_log / export_url work at rev1 via peg revision.
    let hist_entries = list_url(&gone_dir_url, Some(&rev1), ctx(), &cancel).unwrap();
    assert_eq!(hist_entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), vec!["secret.txt"]);
    assert_eq!(cat_url(&gone_file_url, Some(&rev1), ctx(), &cancel).unwrap(), "historical line\n");
    let hist_log = remote_log(&gone_file_url, Some(&rev1), 5, ctx(), &cancel).unwrap();
    assert!(!hist_log.is_empty());

    let hist_export = repo.base.join("hist-export");
    export_url(&gone_dir_url, &hist_export, Some(&rev1), Depth::Infinity, false, false, ctx(), &cancel, &|_| {})
        .unwrap();
    assert_eq!(std::fs::read_to_string(hist_export.join("secret.txt")).unwrap(), "historical line\n");

    // Large file > 4 MiB is rejected by size check.
    let err = cat_url(&huge_url, None, ctx(), &cancel).unwrap_err();
    assert!(err.message.contains("4 MiB"), "unexpected error: {}", err.message);
}

#[test]
fn remote_changes_take_names_with_an_at_sign() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    let trunk = format!("{}/trunk", repo.url);
    let names = |url: &str| -> Vec<String> {
        list_url(url, None, ctx(), &cancel).unwrap().into_iter().map(|e| e.name).collect()
    };

    // As the Repository Browser builds the URL of a typed name, and as a user types one.
    remote_mkdir(&format!("{trunk}/release%402"), "folder", ctx(), &cancel).unwrap();
    remote_mkdir(&format!("{trunk}/release"), "folder", ctx(), &cancel).unwrap();
    assert_eq!(names(&trunk), ["release", "release@2"]);
    let root = repository_root_url(&format!("{trunk}/release%402"), ctx(), &cancel).unwrap();
    assert_eq!(root, repo.url);

    let tags = format!("{}/tags", repo.url);
    remote_copy(&format!("{trunk}/release%402"), &format!("{tags}/app@1.0"), None, "tag", ctx(), &cancel).unwrap();
    assert_eq!(names(&tags), ["app@1.0"]);

    remote_delete(&format!("{trunk}/release%402"), "remove", ctx(), &cancel).unwrap();
    assert_eq!(names(&trunk), ["release"]);
}

#[test]
fn remote_changes_keep_their_message_whatever_svn_reads_files_in() {
    let Some(repo) = repo() else { return };
    let cancel = CancellationToken::new();
    // Stands for the code page svn reads a message file in on Windows.
    let config = repo.base.join("latin1-config");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("config"), "[miscellany]\nlog-encoding = ISO-8859-1\n").unwrap();
    let latin1 = || Arc::new(SvnContext::new(Settings { config_dir: Some(config.clone()), ..ctx().settings() }));
    let last = || remote_log(&repo.url, None, 1, ctx(), &cancel).unwrap().remove(0).message;

    let folder = format!("{}/trunk/docs", repo.url);
    let copy = format!("{}/trunk/docs-copy", repo.url);
    remote_mkdir(&folder, "创建文件夹 docs", latin1(), &cancel).unwrap();
    assert_eq!(last(), "创建文件夹 docs");
    remote_copy(&folder, &copy, None, "复制 é", latin1(), &cancel).unwrap();
    assert_eq!(last(), "复制 é");
    remote_delete(&copy, "删除 docs-copy", latin1(), &cancel).unwrap();
    assert_eq!(last(), "删除 docs-copy");
}
