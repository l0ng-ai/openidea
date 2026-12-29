use crate::platform::Platform;
use crate::{Tools, partial, sources};
use ide_core::{CancellationToken, IdeResult};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

const MIRROR: &str = "https://mirror.example/";

/// A tools folder and a `curl` that serves one release archive. While `cut` holds a source's
/// name, that source delivers half of the archive and drops the connection.
struct Fixture {
    dir: tempfile::TempDir,
    tools: Tools,
    archive: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("bin")).unwrap();
        fs::create_dir_all(dir.path().join("staging")).unwrap();
        let archive = dir.path().join("archive.tar.gz");
        let gz = flate2::write::GzEncoder::new(fs::File::create(&archive).unwrap(), flate2::Compression::none());
        let mut tar = tar::Builder::new(gz);
        for path in ["texlab", "jdk/release", "jdk/bin/java"] {
            let body = b"#!/bin/sh\necho 5.25.1\n";
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_data(&mut header, path, &body[..]).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
        let script = format!(
            r#"#!/bin/sh
cd '{dir}'
[ "$1" = --version ] && {{ echo 'curl 8.5.0 (test)'; exit 0; }}
prev=''; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done; url=$prev
case "$url" in
  https://api.*) cat listing.json; exit;;
  {MIRROR}*) source=mirror;;
  *) source=official;;
esac
have=$(cat "$out" 2>/dev/null | wc -c | tr -d ' ')
echo "$source $have" >> requests
if grep -q $source cut 2>/dev/null; then
  head -c $(($(wc -c < archive.tar.gz) / 2)) archive.tar.gz > "$out"; echo 'curl: (18) transfer closed' >&2; exit 18
fi
tail -c +$((have + 1)) archive.tar.gz >> "$out"; printf 200
"#,
            dir = dir.path().display()
        );
        let curl = dir.path().join("bin/curl");
        fs::write(&curl, script).unwrap();
        crate::archive::make_executable(&curl).unwrap();
        let tools = Tools::with_paths(dir.path().join("tools"), dir.path().join("bin").into(), Platform::current());
        Self { dir, tools, archive }
    }

    fn sha256(&self) -> String {
        sources::sha256_file(&self.archive).unwrap()
    }

    fn fetch(&self, sha256: Option<String>, cancel: &CancellationToken) -> IdeResult<PathBuf> {
        let dl = sources::Download {
            version: "1".into(),
            name: "archive.tar.gz".into(),
            url: "https://github.com/o/r/archive.tar.gz".into(),
            size: None,
            sha256,
            checksum_url: None,
        };
        let staging = self.path("staging");
        fs::remove_dir_all(&staging).unwrap();
        fs::create_dir_all(&staging).unwrap();
        self.tools.fetch_archive(&self.tools.http().unwrap(), &dl, &staging, cancel, &|_| {})
    }

    /// Runs `download` while the connection to `sources` drops, then again without that.
    fn cut_then_retry<T>(&self, sources: &str, download: impl Fn() -> IdeResult<T>) -> T {
        self.cut(sources);
        assert!(download().is_err());
        self.cut("");
        download().unwrap()
    }

    fn cut(&self, sources: &str) {
        fs::write(self.path("cut"), sources).unwrap();
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn half(&self) -> u64 {
        fs::metadata(&self.archive).unwrap().len() / 2
    }

    /// The source of each archive request and how many bytes it continued from.
    fn requests(&self) -> Vec<String> {
        fs::read_to_string(self.path("requests")).unwrap().lines().map(str::to_owned).collect()
    }

    fn kept(&self) -> Vec<PathBuf> {
        fs::read_dir(partial::dir(&self.path("tools"))).into_iter().flatten().flatten().map(|e| e.path()).collect()
    }
}

#[test]
fn installing_again_continues_an_interrupted_release_download() {
    let f = Fixture::new();
    let assets: Vec<String> = ["aarch64-macos", "x86_64-macos", "x86_64-linux", "aarch64-linux"]
        .iter()
        .map(|platform| {
            format!(
                r#"{{"name":"texlab-{platform}.tar.gz","browser_download_url":"https://github.com/o/r/texlab.tar.gz","digest":"sha256:{}"}}"#,
                f.sha256()
            )
        })
        .collect();
    fs::write(f.path("listing.json"), format!(r#"{{"tag_name":"v5.25.1","assets":[{}]}}"#, assets.join(","))).unwrap();
    f.cut_then_retry("official", || f.tools.install("texlab", &[], &CancellationToken::new(), &|_| {}));
    assert_eq!(f.requests(), ["official 0".to_owned(), format!("official {}", f.half())]);
    assert!(f.kept().is_empty() && !f.path("tools/.staging-texlab").exists());
}

#[test]
fn downloading_again_continues_an_interrupted_jdk_download() {
    let f = Fixture::new();
    fs::write(
        f.path("listing.json"),
        format!(
            r#"[{{"binary":{{"image_type":"jdk","package":{{"name":"jdk.tar.gz","link":"https://github.com/o/jdk.tar.gz","checksum":"{}"}}}},
                "version":{{"major":25}}}}]"#,
            f.sha256()
        ),
    )
    .unwrap();
    f.cut_then_retry("official", || {
        f.tools.download_jdk(crate::jdk::TEMURIN, 25, None, &CancellationToken::new(), &|_| {})
    });
    assert_eq!(f.requests(), ["official 0".to_owned(), format!("official {}", f.half())]);
    assert!(f.kept().is_empty());
}

#[test]
fn damaged_bytes_are_downloaded_again_in_the_same_attempt() {
    let f = Fixture::new();
    f.cut("official");
    f.fetch(Some(f.sha256()), &CancellationToken::new()).unwrap_err();
    f.cut("");
    let [kept] = &f.kept()[..] else { panic!("one partial file expected") };
    fs::write(kept, vec![0; f.half() as usize]).unwrap();
    f.fetch(Some(f.sha256()), &CancellationToken::new()).unwrap();
    assert_eq!(f.requests()[1..], [format!("official {}", f.half()), "official 0".to_owned()]);
    assert!(f.kept().is_empty());
}

#[test]
fn each_source_continues_its_own_bytes() {
    let mut f = Fixture::new();
    f.tools.downloads.github_mirror = MIRROR.into();
    f.cut("official mirror");
    f.fetch(Some(f.sha256()), &CancellationToken::new()).unwrap_err();
    assert_eq!(f.kept().len(), 2);
    f.cut("mirror");
    f.fetch(Some(f.sha256()), &CancellationToken::new()).unwrap();
    assert_eq!(f.requests()[2..], [format!("mirror {}", f.half()), format!("official {}", f.half())]);
    assert!(f.kept().is_empty(), "the mirror's part is not left behind");
}

#[test]
fn bytes_without_a_published_checksum_are_not_continued() {
    let f = Fixture::new();
    f.cut_then_retry("official", || f.fetch(None, &CancellationToken::new()));
    assert_eq!(f.requests(), ["official 0", "official 0"]);
}

#[test]
fn cancelling_removes_the_bytes() {
    let f = Fixture::new();
    f.cut("official");
    f.fetch(Some(f.sha256()), &CancellationToken::new()).unwrap_err();
    assert_eq!(f.kept().len(), 1);
    let cancel = CancellationToken::new();
    cancel.cancel();
    f.fetch(Some(f.sha256()), &cancel).unwrap_err();
    assert!(f.kept().is_empty());
}

#[test]
fn start_up_removes_parts_nobody_continued_for_a_week() {
    let root = tempfile::tempdir().unwrap();
    let dir = partial::dir(root.path());
    fs::create_dir_all(&dir).unwrap();
    for (name, days) in [("old", 8), ("recent", 6)] {
        let file = fs::File::create(dir.join(name)).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60)).unwrap();
    }
    crate::recover_interrupted_installs(root.path());
    assert!(!dir.join("old").exists() && dir.join("recent").exists());
}
