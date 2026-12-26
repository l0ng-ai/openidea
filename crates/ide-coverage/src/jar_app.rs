//! The project's classes in an executable JAR (`java -jar app.jar`), unpacked for the report:
//! a plain or shaded JAR, one with its libraries beside it, a Spring Boot JAR or an executable WAR.

use crate::jacoco;
use percent_encoding::percent_decode_str;
use std::collections::HashSet;
use std::fs::File;
use std::io::{Cursor, Read, Seek};
use std::path::{Path, PathBuf};
use zip::ZipArchive;

const MAX_DEPTH: usize = 32;

/// Where a JAR keeps the application's classes; its own root comes last.
const CLASS_FOLDERS: [&str; 3] = ["BOOT-INF/classes/", "WEB-INF/classes/", ""];
/// Where it keeps the JARs of its libraries, other modules of the project among them.
const LIBRARY_FOLDERS: [&str; 3] = ["BOOT-INF/lib/", "WEB-INF/lib/", "WEB-INF/lib-provided/"];

/// The JAR `java` arguments start, relative to the working directory `dir`.
pub(crate) fn path(args: &[String], dir: &Path) -> Option<PathBuf> {
    let at = ide_run::java_cmdline::vm_options_end(args);
    (args.get(at)? == "-jar").then(|| args.get(at + 1).map(|jar| dir.join(jar)))?
}

/// Writes the classes of `jar`, and of the JARs it brings along, that are in a package of the
/// source roots `sources` to the class folder `to`. Of two with one name the first is kept, as
/// the JVM loads that one.
pub(crate) fn unpack(jar: &Path, sources: &[PathBuf], to: &Path) -> std::io::Result<()> {
    let mut packages = HashSet::new();
    for root in sources {
        source_packages(root, &mut Vec::new(), &mut packages);
    }
    let mut archive = open(File::open(jar)?)?;
    unpack_classes(&mut archive, &packages, to)?;
    let libraries: Vec<usize> = (0..archive.len())
        .filter(|&i| {
            name_at(&archive, i)
                .is_some_and(|name| name.ends_with(".jar") && LIBRARY_FOLDERS.iter().any(|f| name.starts_with(f)))
        })
        .collect();
    for i in libraries {
        let mut bytes = Vec::new();
        archive.by_index(i).map_err(std::io::Error::other)?.read_to_end(&mut bytes)?;
        if let Ok(mut library) = open(Cursor::new(bytes)) {
            unpack_classes(&mut library, &packages, to)?;
        }
    }
    let beside = jar.parent().unwrap_or(Path::new(""));
    for entry in manifest_class_path(&mut archive).iter().map(|url| beside.join(url)) {
        // The JVM ignores entries that are missing or no JAR.
        if let Some(mut library) = File::open(entry).ok().filter(is_file).and_then(|file| open(file).ok()) {
            unpack_classes(&mut library, &packages, to)?;
        }
    }
    Ok(())
}

fn open<R: Read + Seek>(reader: R) -> std::io::Result<ZipArchive<R>> {
    ZipArchive::new(reader).map_err(std::io::Error::other)
}

fn name_at<R: Read + Seek>(archive: &ZipArchive<R>, i: usize) -> Option<String> {
    Some(archive.name_for_index(i)?.ok()?.into_owned())
}

fn is_file(file: &File) -> bool {
    file.metadata().is_ok_and(|m| m.is_file())
}

fn unpack_classes<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    packages: &HashSet<String>,
    to: &Path,
) -> std::io::Result<()> {
    for folder in CLASS_FOLDERS {
        for i in 0..archive.len() {
            let Some(name) = name_at(archive, i) else { continue };
            let Some(name) = name.strip_prefix(folder) else { continue };
            let (package, class) = name.rsplit_once('/').unwrap_or(("", name));
            // The packages come from folders of the project, so no entry leaves `to`.
            if !class.ends_with(".class") || class.contains(['\\', ':']) || !packages.contains(package) {
                continue;
            }
            let dir = to.join(package);
            std::fs::create_dir_all(&dir)?;
            match File::create_new(dir.join(class)) {
                Ok(mut out) => {
                    std::io::copy(&mut archive.by_index(i).map_err(std::io::Error::other)?, &mut out)?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

/// The packages (`com/acme/app`, empty: the default one) with sources below the folder `dir`. A Kotlin
/// file may be outside the folder of its package.
fn source_packages(dir: &Path, package: &mut Vec<String>, out: &mut HashSet<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            if package.len() < MAX_DEPTH {
                package.push(name);
                source_packages(&entry.path(), package, out);
                package.pop();
            }
        } else if name.ends_with(".kt") {
            let declared = jacoco::read_kotlin_package(&entry.path());
            let is_folder = |part: &str| !part.is_empty() && !part.contains(['/', '\\', ':']);
            if declared.is_empty() || declared.split('.').all(is_folder) {
                out.insert(declared.replace('.', "/"));
            }
        } else if [".java", ".groovy", ".scala"].iter().any(|ext| name.ends_with(ext)) {
            out.insert(package.join("/"));
        }
    }
}

/// The manifest's `Class-Path`, as paths relative to the JAR (absolute for a `file:` URL).
fn manifest_class_path<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Vec<PathBuf> {
    let mut text = Vec::new();
    let read = archive.by_name("META-INF/MANIFEST.MF").map(|mut entry| entry.read_to_end(&mut text));
    if !matches!(read, Ok(Ok(_))) {
        return Vec::new();
    }
    // A long line continues on the next one after a space, also within a character.
    let mut unfolded: Vec<u8> = Vec::with_capacity(text.len());
    for line in text.split(|b| *b == b'\n').map(|line| line.strip_suffix(b"\r").unwrap_or(line)) {
        match line.strip_prefix(b" ") {
            Some(rest) => unfolded.extend(rest),
            None => {
                unfolded.push(b'\n');
                unfolded.extend(line);
            }
        }
    }
    let unfolded = String::from_utf8_lossy(&unfolded);
    let urls = unfolded.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("Class-Path").then_some(value)
    });
    urls.unwrap_or_default().split_whitespace().map(url_path).collect()
}

fn url_path(url: &str) -> PathBuf {
    let path = url.strip_prefix("file:").unwrap_or(url);
    let path = percent_decode_str(path).decode_utf8_lossy().into_owned();
    // `/C:/libs/a.jar`
    let drive = cfg!(windows) && path.starts_with('/') && path.as_bytes().get(2) == Some(&b':');
    PathBuf::from(if drive { &path[1..] } else { &path })
}
