use super::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// A PE32+ image with one section holding a debug directory of `entries` (type, minor, data).
fn fake_pe(entries: &[(u32, u16, Vec<u8>)]) -> Vec<u8> {
    let (header, optional_size, raw, va) = (0x80usize, 240usize, 0x200usize, 0x1000u32);
    let mut data = vec![0u8; entries.len() * 28];
    for (i, (kind, minor, payload)) in entries.iter().enumerate() {
        let ptr = raw + data.len();
        let e = i * 28;
        data[e + 10..e + 12].copy_from_slice(&minor.to_le_bytes());
        data[e + 12..e + 16].copy_from_slice(&kind.to_le_bytes());
        data[e + 16..e + 20].copy_from_slice(&(payload.len() as u32).to_le_bytes());
        data[e + 24..e + 28].copy_from_slice(&(ptr as u32).to_le_bytes());
        data.extend_from_slice(payload);
    }
    let mut pe = vec![0u8; raw];
    pe[..2].copy_from_slice(b"MZ");
    pe[0x3c..0x40].copy_from_slice(&(header as u32).to_le_bytes());
    pe[header..header + 4].copy_from_slice(b"PE\0\0");
    pe[header + 6..header + 8].copy_from_slice(&1u16.to_le_bytes());
    pe[header + 20..header + 22].copy_from_slice(&(optional_size as u16).to_le_bytes());
    let optional = header + 24;
    pe[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
    let debug_dir = optional + 112 + 6 * 8;
    pe[debug_dir..debug_dir + 4].copy_from_slice(&va.to_le_bytes());
    pe[debug_dir + 4..debug_dir + 8].copy_from_slice(&((entries.len() * 28) as u32).to_le_bytes());
    let section = optional + optional_size;
    let len = data.len() as u32;
    for (o, v) in [(8, len), (12, va), (16, len), (20, raw as u32)] {
        pe[section + o..section + o + 4].copy_from_slice(&v.to_le_bytes());
    }
    pe.extend(data);
    pe
}

const GUID: [u8; 16] = [0x28, 0x73, 0xd7, 0xeb, 0xf5, 0x2f, 0x23, 0x45, 0xbe, 0xac, 0xc8, 0x9c, 0xe2, 0x22, 0x79, 0x41];

fn codeview(path: &str) -> Vec<u8> {
    let mut v = b"RSDS".to_vec();
    v.extend(GUID);
    v.extend(1u32.to_le_bytes());
    v.extend(path.as_bytes());
    v.push(0);
    v
}

fn checksum() -> Vec<u8> {
    let mut v = b"SHA256\0".to_vec();
    v.extend([0xAB; 32]);
    v
}

fn portable_dll() -> Vec<u8> {
    fake_pe(&[(2, 0x504d, codeview("/_/src/obj/Release/Lib.pdb")), (19, 1, checksum())])
}

#[test]
fn reads_the_portable_pdb_identity_from_the_debug_directory() {
    let info = debug_info(&portable_dll()).unwrap();
    assert_eq!(info.pdb, "Lib.pdb");
    assert_eq!(info.key.as_deref(), Some("EBD773282FF54523BEACC89CE2227941FFFFFFFF"));
    assert_eq!(info.checksum, Some(format!("SHA256:{}", "AB".repeat(32))));
    assert_eq!(info.embedded, None);
}

#[test]
fn a_windows_pdb_has_no_portable_key_and_backslash_paths_keep_the_file_name() {
    let info = debug_info(&fake_pe(&[(2, 0, codeview(r"D:\a\1\s\obj\Lib.pdb"))])).unwrap();
    assert_eq!((info.pdb.as_str(), info.key), ("Lib.pdb", None));
    assert_eq!(debug_info(b"not a PE"), None);
}

#[test]
fn reads_the_source_link_of_an_embedded_pdb() {
    use std::io::Write;
    let pdb = br#"BSJB....junk"documents" here {"documents":{"/_/*":"https://raw.example.com/o/r/abc/*"}}\x00tail"#;
    let mut z = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(pdb).unwrap();
    let mut blob = b"MPDB".to_vec();
    blob.extend((pdb.len() as u32).to_le_bytes());
    blob.extend(z.finish().unwrap());
    let dir = tempfile::tempdir().unwrap();
    let dll = dir.path().join("Lib.dll");
    std::fs::write(&dll, fake_pe(&[(2, 0x504d, codeview("Lib.pdb")), (17, 0x100, blob)])).unwrap();
    let docs = source_link(&read_pdb(&dll).unwrap()).unwrap();
    assert_eq!(docs["/_/*"], "https://raw.example.com/o/r/abc/*");
}

#[test]
fn source_link_mapping() {
    let docs = json!({
        "/_/*": "https://raw.githubusercontent.com/o/r/sha/*",
        "/_/external/lib/*": "https://raw.githubusercontent.com/o/lib/sha2/*",
        "C:\\agent\\_work\\1\\s\\*": "https://dev.azure.com/o/p/_apis/git/repositories/r/items?api-version=1.0&versionType=commit&version=sha&path=/*",
        "/exact/File.cs": "https://example.com/File.cs",
    });
    let docs = docs.as_object().unwrap();
    let map = |d: &str| map_document(docs, d);
    assert_eq!(map("/_/Src/A.cs").unwrap(), "https://raw.githubusercontent.com/o/r/sha/Src/A.cs");
    // The longest prefix wins.
    assert_eq!(map("/_/external/lib/B.cs").unwrap(), "https://raw.githubusercontent.com/o/lib/sha2/B.cs");
    // Windows paths: case-insensitive, backslashes become slashes.
    assert_eq!(
        map("c:\\Agent\\_work\\1\\s\\src\\My Dir\\C#.cs").unwrap(),
        "https://dev.azure.com/o/p/_apis/git/repositories/r/items?api-version=1.0&versionType=commit&version=sha&path=/src/My%20Dir/C%23.cs"
    );
    assert_eq!(map("/exact/file.cs").unwrap(), "https://example.com/File.cs");
    assert_eq!(map("/elsewhere/D.cs"), None);
}

#[test]
fn source_cache_paths_stay_inside_the_cache() {
    let cache = Path::new("/c");
    assert_eq!(
        source_cache_path(cache, "https://raw.githubusercontent.com/o/r/sha/Src/A%20B.cs").unwrap(),
        Path::new("/c/sourcelink/raw.githubusercontent.com/o/r/sha/Src/A B.cs")
    );
    let escaped = source_cache_path(cache, "https://h/a/%2e%2e/%2E%2E/..%2f..%2fx.cs").unwrap();
    assert!(escaped.starts_with("/c/sourcelink/h"), "{escaped:?}");
    assert!(!escaped.components().any(|c| c == std::path::Component::ParentDir), "{escaped:?}");
    assert_eq!(source_cache_path(cache, "file:///etc/passwd"), None);
    assert_eq!(source_cache_path(cache, "https://host-only"), None);
}

#[test]
fn framework_dirs_follow_the_default_roll_forward() {
    let dir = tempfile::tempdir().unwrap();
    let program = dir.path().join("app.dll");
    std::fs::write(
        dir.path().join("app.runtimeconfig.json"),
        r#"{"runtimeOptions":{"framework":{"name":"Microsoft.AspNetCore.App","version":"8.0.0"}}}"#,
    )
    .unwrap();
    let runtimes = "Microsoft.AspNetCore.App 8.0.4 [/d/shared/Microsoft.AspNetCore.App]\n\
                    Microsoft.AspNetCore.App 8.0.11 [/d/shared/Microsoft.AspNetCore.App]\n\
                    Microsoft.NETCore.App 8.0.11 [/d/shared/Microsoft.NETCore.App]\n\
                    Microsoft.NETCore.App 9.0.0 [/d/shared/Microsoft.NETCore.App]\n\
                    Microsoft.NETCore.App 10.0.0-rc.1.25451.107 [/d/shared/Microsoft.NETCore.App]\n";
    assert_eq!(
        framework_dirs(&program, runtimes),
        [
            PathBuf::from("/d/shared/Microsoft.AspNetCore.App/8.0.11"),
            PathBuf::from("/d/shared/Microsoft.NETCore.App/8.0.11")
        ]
    );
    assert!(framework_dirs(&dir.path().join("other.dll"), runtimes).is_empty());
}

#[test]
fn report_says_what_was_skipped() {
    let report = PrefetchReport {
        loaded: 2,
        placed: vec![],
        missing: vec!["Lib.pdb".into()],
        offline: true,
        read_only: [PathBuf::from("/usr/share/dotnet/shared/Microsoft.NETCore.App/9.0.0")].into(),
        no_decompiler: true,
        ..Default::default()
    };
    let text = report_lines(&report).concat();
    assert!(text.contains("Loaded symbols for 2 assemblies"));
    assert!(text.contains("No symbols on the symbol servers for Lib.pdb: their code is stepped over"));
    assert!(text.contains("Install ILSpy (ilspycmd, Settings"));
    assert!(text.contains("offline"));
    assert!(text.contains("read-only .NET install"));
    assert!(report_lines(&PrefetchReport::default()).is_empty());

    let report = PrefetchReport {
        missing: vec!["Lib.pdb".into()],
        decompiled: vec!["Lib.dll".into()],
        not_decompiled: vec!["Odd.dll".into()],
        ..Default::default()
    };
    let text = report_lines(&report).concat();
    assert!(
        text.contains("No symbols on the symbol servers for Lib.pdb. Those not decompiled below are stepped over.\n"),
        "{text}"
    );
    assert!(text.contains("Decompiled Lib.dll with ILSpy"), "{text}");
    assert!(text.contains("ILSpy couldn't decompile Odd.dll"), "{text}");
    assert!(!text.contains("Install ILSpy"), "{text}");
}

// --- HTTP -------------------------------------------------------------------------------

/// Answers each request with `respond(path, headers)` → (status line, content type, body);
/// `None` keeps the connection open without answering.
async fn serve(
    respond: impl Fn(&str, &str) -> Option<(&'static str, &'static str, Vec<u8>)> + Send + Sync + 'static,
) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let respond = Arc::new(respond);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let respond = respond.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                let path = request.split(' ').nth(1).unwrap_or("/").to_owned();
                match respond(&path, &request) {
                    Some((status, kind, body)) => {
                        let head = format!(
                            "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = socket.write_all(head.as_bytes()).await;
                        let _ = socket.write_all(&body).await;
                    }
                    None => tokio::time::sleep(Duration::from_secs(60)).await,
                }
            });
        }
    });
    format!("http://{addr}")
}

fn http() -> reqwest::Client {
    ide_http::client::build(&Default::default()).unwrap()
}

/// A port nothing listens on.
async fn closed_port() -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    drop(l);
    format!("http://{addr}")
}

#[tokio::test]
async fn fetch_source_caches_and_explains_failures() {
    let base = serve(|path, _| match path {
        "/o/r/sha/A.cs" => Some(("200 OK", "text/plain; charset=utf-8", b"class A {}".to_vec())),
        "/o/private/sha/A.cs" => Some(("401 Unauthorized", "text/plain", vec![])),
        "/o/signin/sha/A.cs" => Some(("200 OK", "text/html", b"<html>Sign in</html>".to_vec())),
        _ => Some(("404 Not Found", "text/plain", vec![])),
    })
    .await;
    let cache = tempfile::tempdir().unwrap();
    let client = http();
    let url = format!("{base}/o/r/sha/A.cs");
    let path = fetch_source_into(&client, cache.path(), &url).await.unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "class A {}");
    assert!(path.starts_with(cache.path().join("sourcelink")));
    // Cached: no request needed.
    assert_eq!(fetch_source_into(&http(), cache.path(), &url).await.unwrap(), path);

    let err = |u: &str| {
        let (client, cache, url) = (client.clone(), cache.path().to_owned(), format!("{base}{u}"));
        async move { fetch_source_into(&client, &cache, &url).await.unwrap_err().to_string() }
    };
    assert!(err("/o/private/sha/A.cs").await.contains("needs authentication"));
    assert!(err("/o/signin/sha/A.cs").await.contains("sign-in"));
    assert!(err("/o/gone/sha/A.cs").await.contains("404"));
    let offline = fetch_source_into(&client, cache.path(), &format!("{}/o/r/sha/B.cs", closed_port().await)).await;
    assert!(offline.unwrap_err().to_string().contains("offline"));
    // No partial or failed file is left behind.
    assert!(!cache.path().join("sourcelink").join(base.trim_start_matches("http://")).join("o/private").exists());
}

#[tokio::test]
async fn a_cancelled_source_download_leaves_no_file() {
    let base = serve(|_, _| None).await;
    let cache = tempfile::tempdir().unwrap();
    let url = format!("{base}/o/r/sha/Slow.cs");
    let (client, dir, u) = (http(), cache.path().to_owned(), url.clone());
    let task = tokio::spawn(async move { fetch_source_into(&client, &dir, &u).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(!source_cache_path(cache.path(), &url).unwrap().exists());
}

fn pdb_bytes() -> Vec<u8> {
    b"BSJB portable pdb".to_vec()
}

#[tokio::test]
async fn symbols_come_from_the_servers_with_the_checksum_and_are_cached() {
    let base = serve(|path, request| {
        let key = "/lib.pdb/EBD773282FF54523BEACC89CE2227941FFFFFFFF/lib.pdb";
        // Like symbols.nuget.org: 403 without the checksum header.
        if path == key && request.to_ascii_lowercase().contains(&format!("symbolchecksum: sha256:{}", "ab".repeat(32)))
        {
            Some(("200 OK", "application/octet-stream", pdb_bytes()))
        } else if path == key {
            Some(("403 Forbidden", "text/plain", vec![]))
        } else {
            Some(("404 Not Found", "text/plain", vec![]))
        }
    })
    .await;
    let cache = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    let program = app.path().join("app.dll");
    std::fs::write(&program, fake_pe(&[(2, 0x504d, codeview("app.pdb"))])).unwrap();
    std::fs::write(app.path().join("app.pdb"), b"own").unwrap();
    std::fs::write(app.path().join("Lib.dll"), portable_dll()).unwrap();
    let mut other = portable_dll();
    let at = memchr::memmem::find(&other, b"Lib.pdb").unwrap();
    other[at..at + 7].copy_from_slice(b"Nop.pdb");
    std::fs::write(app.path().join("Nop.dll"), other).unwrap();

    // app.dll already has its PDB: only the two packages are asked for.
    let found = targets(&program, &[], cache.path());
    assert_eq!(found.len(), 2, "{found:?}");
    let report = place_symbols(&http(), cache.path(), &[&format!("{base}/none"), &base], found).await;
    assert_eq!((report.loaded, report.missing.clone(), report.offline), (1, vec!["Nop.pdb".to_owned()], false));
    assert_eq!(report.unplaced, vec![app.path().join("Nop.dll")]);
    assert_eq!(std::fs::read(app.path().join("Lib.pdb")).unwrap(), pdb_bytes());

    // Second launch, offline: Lib comes from the cache, Nop's miss is remembered.
    std::fs::remove_file(app.path().join("Lib.pdb")).unwrap();
    let report =
        place_symbols(&http(), cache.path(), &[&closed_port().await], targets(&program, &[], cache.path())).await;
    assert_eq!((report.loaded, report.offline), (1, false), "{report:?}");
    assert!(app.path().join("Lib.pdb").is_file());
}

#[tokio::test]
async fn offline_stops_asking_and_says_so() {
    let cache = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    std::fs::write(app.path().join("Lib.dll"), portable_dll()).unwrap();
    let found = targets(&app.path().join("app.dll"), &[], cache.path());
    let report = place_symbols(&http(), cache.path(), &[&closed_port().await], found).await;
    assert_eq!((report.loaded, report.missing.len(), report.offline), (0, 0, true));
    assert_eq!(report.unplaced, vec![app.path().join("Lib.dll")], "offline: left to ILSpy");
    assert!(!app.path().join("Lib.pdb").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn a_read_only_framework_folder_is_reported() {
    use std::os::unix::fs::PermissionsExt;
    let base = serve(|_, _| Some(("200 OK", "application/octet-stream", pdb_bytes()))).await;
    let cache = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let framework = root.path().join("shared/Microsoft.NETCore.App/9.0.0");
    std::fs::create_dir_all(&framework).unwrap();
    let corelib = fake_pe(&[(2, 0x504d, codeview("System.Private.CoreLib.pdb"))]);
    std::fs::write(framework.join("System.Private.CoreLib.dll"), corelib).unwrap();
    std::fs::set_permissions(&framework, std::fs::Permissions::from_mode(0o555)).unwrap();
    let app = tempfile::tempdir().unwrap();
    let found = targets(&app.path().join("app.dll"), std::slice::from_ref(&framework), cache.path());
    assert_eq!(found.len(), 1);
    let report = place_symbols(&http(), cache.path(), &[&base], found).await;
    std::fs::set_permissions(&framework, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(report.read_only.into_iter().collect::<Vec<_>>(), [framework]);
}

#[test]
fn framework_modules_seen_without_symbols_are_remembered_once() {
    let cache = tempfile::tempdir().unwrap();
    remember_framework_module(cache.path(), "System.Linq.dll");
    remember_framework_module(cache.path(), "System.Linq.dll");
    assert_eq!(std::fs::read_to_string(seen_file(cache.path())).unwrap(), "System.Linq.dll\n");
    assert!(in_framework(Path::new("/d/shared/Microsoft.NETCore.App/9.0.0/System.Linq.dll")));
    assert!(!in_framework(Path::new("/app/bin/Debug/net9.0/Newtonsoft.Json.dll")));
}

#[tokio::test]
async fn just_my_code_takes_back_only_the_symbols_it_placed() {
    let base = serve(|_, _| Some(("200 OK", "application/octet-stream", pdb_bytes()))).await;
    let cache = tempfile::tempdir().unwrap();
    let app = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    for dir in [app.path(), other.path()] {
        std::fs::write(dir.join("Lib.dll"), portable_dll()).unwrap();
        let found = targets(&dir.join("app.dll"), &[], cache.path());
        let report = place_symbols(&http(), cache.path(), &[&base], found).await;
        record_placed(cache.path(), &report.placed);
    }
    // A PDB the build put there is the user's.
    std::fs::write(app.path().join("app.pdb"), b"own").unwrap();
    assert_eq!(withdraw(cache.path(), &[app.path().to_owned()]), 1);
    assert!(!app.path().join("Lib.pdb").exists());
    assert!(app.path().join("app.pdb").exists());
    // Another app's placed PDB stays, and is still listed for its own launch.
    assert!(other.path().join("Lib.pdb").exists());
    assert_eq!(withdraw(cache.path(), &[other.path().to_owned()]), 1);
    // Off again: the PDB comes back from the cache without a server.
    let found = targets(&app.path().join("app.dll"), &[], cache.path());
    let report = place_symbols(&http(), cache.path(), &[&closed_port().await], found).await;
    assert_eq!((report.loaded, report.offline), (1, false));
}

// --- decompiled -------------------------------------------------------------------------

#[test]
fn decompiled_document_names_stay_inside_their_folder() {
    let root = Path::new("/c/dotnet-decompiled/lib.pdb/KEY");
    assert_eq!(relative_inside(root, "Ext/Calc.cs"), Some(root.join("Ext").join("Calc.cs")));
    assert_eq!(relative_inside(root, "Ext\\Calc.cs"), Some(root.join("Ext").join("Calc.cs")));
    for bad in ["/etc/passwd", "../x.cs", "Ext/../../x.cs", "C:/x.cs", ""] {
        assert_eq!(relative_inside(root, bad), None, "{bad}");
    }
}

#[test]
fn a_breakpoint_in_a_decompiled_file_goes_by_its_document_name() {
    set_cache_root(std::env::temp_dir().join("openidea-dotnet-symbols-tests"));
    let cache = cache_root().unwrap();
    let file = cache.join("dotnet-decompiled/lib.pdb/0A1BFFFFFFFF/Ext/Calc.cs");
    assert_eq!(breakpoint_document(&file), Some(PathBuf::from("Ext/Calc.cs")));
    assert_eq!(breakpoint_document(&cache.join("dotnet-decompiled/lib.pdb/0A1BFFFFFFFF")), None);
    assert_eq!(breakpoint_document(Path::new("/proj/Ext/Calc.cs")), None);
}

/// A stand-in for `ilspycmd -genpdb -o <dir> <dll>`: writes `<dir>/Lib.pdb` and counts its runs.
#[cfg(unix)]
fn fake_ilspy(dir: &Path, ok: bool) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let script = dir.join("ilspycmd");
    let body = if ok {
        format!("#!/bin/sh\necho run >> '{}/runs'\nprintf 'BSJB-generated' > \"$3/Lib.pdb\"\n", dir.display())
    } else {
        "#!/bin/sh\necho 'bad image' >&2\nexit 1\n".to_owned()
    };
    std::fs::write(&script, body).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    script
}

#[cfg(unix)]
#[tokio::test]
async fn ilspy_pdbs_are_generated_once_and_placed() {
    let (cache, app, tools) =
        (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let dll = app.path().join("Lib.dll");
    std::fs::write(&dll, portable_dll()).unwrap();
    let ilspy = fake_ilspy(tools.path(), true);
    for _ in 0..2 {
        let mut report = PrefetchReport::default();
        place_decompiled(&ilspy, cache.path(), vec![dll.clone()], DECOMPILE_TIMEOUT, &mut report).await;
        assert_eq!(
            (report.decompiled.clone(), report.placed.clone()),
            (vec!["Lib.dll".to_owned()], vec![app.path().join("Lib.pdb")])
        );
        assert_eq!(std::fs::read(app.path().join("Lib.pdb")).unwrap(), b"BSJB-generated");
        std::fs::remove_file(app.path().join("Lib.pdb")).unwrap();
    }
    let runs = std::fs::read_to_string(tools.path().join("runs")).unwrap();
    assert_eq!(runs.lines().count(), 1, "the second launch uses the cached PDB");

    let failing = fake_ilspy(tools.path(), false);
    let other = tempfile::tempdir().unwrap();
    let mut report = PrefetchReport::default();
    place_decompiled(&failing, other.path(), vec![dll.clone()], DECOMPILE_TIMEOUT, &mut report).await;
    assert_eq!((report.decompiled.len(), report.not_decompiled.clone()), (0, vec!["Lib.dll".to_owned()]));
    assert!(!app.path().join("Lib.pdb").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn an_ilspy_that_hangs_is_given_up_on() {
    use std::os::unix::fs::PermissionsExt;
    let (cache, app, tools) =
        (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let dll = app.path().join("Lib.dll");
    std::fs::write(&dll, portable_dll()).unwrap();
    let hang = tools.path().join("ilspycmd");
    std::fs::write(&hang, "#!/bin/sh\nexec sleep 30\n").unwrap();
    std::fs::set_permissions(&hang, std::fs::Permissions::from_mode(0o755)).unwrap();
    let start = std::time::Instant::now();
    let mut report = PrefetchReport::default();
    place_decompiled(&hang, cache.path(), vec![dll], Duration::from_millis(300), &mut report).await;
    assert!(start.elapsed() < Duration::from_secs(10), "{:?}", start.elapsed());
    assert_eq!((report.decompiled.len(), report.not_decompiled.clone()), (0, vec!["Lib.dll".to_owned()]));
    assert!(report.placed.is_empty() && !app.path().join("Lib.pdb").exists());
}
