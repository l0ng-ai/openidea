//! Listing a project's JDK keeps the names of its modules, not the directory of its `src.zip`.
//! Live bytes of the whole process are counted, so this is one test.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size(), Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// As many as JDK 21's `src.zip` has.
const SOURCES: usize = 16_000;

#[test]
fn listing_a_jdk_does_not_keep_the_directory_of_its_sources() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("jdk-21");
    std::fs::create_dir_all(home.join("bin")).unwrap();
    std::fs::create_dir_all(home.join("lib")).unwrap();
    std::fs::write(home.join("bin").join(format!("java{}", std::env::consts::EXE_SUFFIX)), "").unwrap();
    std::fs::write(home.join("release"), "JAVA_VERSION=\"21.0.2\"\n").unwrap();
    let mut zip = zip::ZipWriter::new(std::fs::File::create(home.join("lib/src.zip")).unwrap());
    for i in 0..SOURCES {
        let name = format!("jdk.module{}/com/example/package{}/SomeClassName{i}.java", i % 70, i % 900);
        zip.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"class").unwrap();
    }
    zip.finish().unwrap();
    let project = tmp.path().join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("pom.xml"), "<project><artifactId>demo</artifactId></project>").unwrap();
    let mut settings = ide_core::settings::Settings::default();
    settings.languages.java.jdk = home.display().to_string();

    let before = LIVE.load(Relaxed);
    let groups = ide_sdk::libraries::project_libraries(&project, &settings, &[]);
    let kept = LIVE.load(Relaxed).saturating_sub(before);

    let jdk = groups.iter().find(|g| g.kind == "jdk").expect("the JDK is listed");
    assert_eq!(jdk.roots.len(), 70);
    assert_eq!(jdk.roots[0].name, "jdk.module0");
    assert!(kept < 2 << 20, "listing the JDK keeps {kept} bytes");
}
