//! A plugin's screenshots (`[[screenshots]]`): checked in its package, bundled into one
//! file next to the marketplace index, and read back from either by the Plugins page.

use super::PluginHost;
use super::docs::{lookup_translation, read_locale_catalogs};
use super::market::{reachable_from, read_url, resolve, try_sources};
use base64::Engine as _;
use ide_core::{IdeError, IdeResult};
use ide_extension::package::{IndexScreenshot, ScreenshotBundle};
use ide_extension::{MAX_SCREENSHOTS, Package};
use ide_tools::mirror;
use ide_tools::sources::sha256_hex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::{Cursor, Read as _, Write as _};
use std::path::Path;

/// The largest screenshot file.
const MAX_SCREENSHOT: usize = 1 << 20;
/// The longest side of a screenshot, in pixels: what it takes in memory once decoded.
const MAX_SIDE: u32 = 4096;
/// A bundle: the screenshots, stored, and the archive's own records.
const MAX_BUNDLE: usize = MAX_SCREENSHOTS * MAX_SCREENSHOT + (64 << 10);

/// A screenshot to show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginScreenshot {
    pub mime: String,
    /// The file, base64.
    pub data: String,
    pub alt: String,
    /// Localized `alt` keyed by BCP 47 language tag.
    pub alt_locales: BTreeMap<String, String>,
}

/// The type of the picture in `bytes`, as its content says, and its file extension.
fn kind(bytes: &[u8]) -> Result<(&'static str, &'static str), String> {
    if bytes.len() > MAX_SCREENSHOT {
        return Err(format!("larger than {} MiB", MAX_SCREENSHOT >> 20));
    }
    let reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().map_err(|e| e.to_string())?;
    let kind = match reader.format() {
        Some(image::ImageFormat::Png) => ("image/png", "png"),
        Some(image::ImageFormat::Jpeg) => ("image/jpeg", "jpg"),
        Some(image::ImageFormat::WebP) => ("image/webp", "webp"),
        _ => return Err("not a PNG, JPEG or WebP image".into()),
    };
    let (width, height) = reader.into_dimensions().map_err(|e| e.to_string())?;
    if width.max(height) > MAX_SIDE {
        return Err(format!("{width}×{height} is larger than {MAX_SIDE} pixels a side"));
    }
    Ok(kind)
}

fn shown(bytes: &[u8], alt: String, alt_locales: BTreeMap<String, String>) -> Result<PluginScreenshot, String> {
    let (mime, _) = kind(bytes)?;
    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(PluginScreenshot { mime: mime.into(), data, alt, alt_locales })
}

fn read(pkg: &Package, path: &Path) -> Result<Vec<u8>, String> {
    let failed = |e: std::io::Error| format!("{}: {e}", path.display());
    let file = std::fs::File::open(pkg.dir.join(path)).map_err(failed)?;
    let mut bytes = Vec::new();
    file.take(MAX_SCREENSHOT as u64 + 1).read_to_end(&mut bytes).map_err(failed)?;
    Ok(bytes)
}

fn alt_locales(catalogs: &BTreeMap<String, BTreeMap<String, String>>, alt: &str) -> BTreeMap<String, String> {
    catalogs
        .iter()
        .filter_map(|(tag, catalog)| Some((tag.clone(), lookup_translation(catalog, alt)?.to_owned())))
        .collect()
}

/// The screenshots of the package, checked.
pub fn plugin_screenshots(pkg: &Package) -> Result<Vec<PluginScreenshot>, String> {
    if pkg.manifest.screenshots.is_empty() {
        return Ok(Vec::new());
    }
    let catalogs = read_locale_catalogs(pkg);
    pkg.manifest
        .screenshots
        .iter()
        .map(|s| {
            shown(&read(pkg, &s.path)?, s.alt.clone(), alt_locales(&catalogs, &s.alt))
                .map_err(|e| format!("{}: {e}", s.path.display()))
        })
        .collect()
}

/// Writes the package's screenshots to `dir` as one file named after its content, and
/// returns its index entry with `download` relative to `dir`. The same screenshots make
/// the same file, so publishing again uploads nothing new.
pub fn write_bundle(pkg: &Package, dir: &Path) -> Result<Option<ScreenshotBundle>, String> {
    if pkg.manifest.screenshots.is_empty() {
        return Ok(None);
    }
    let catalogs = read_locale_catalogs(pkg);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .last_modified_time(zip::DateTime::default());
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let mut images = Vec::new();
    for (i, shot) in pkg.manifest.screenshots.iter().enumerate() {
        let bytes = read(pkg, &shot.path)?;
        let (_, extension) = kind(&bytes).map_err(|e| format!("{}: {e}", shot.path.display()))?;
        let file = format!("{}.{extension}", i + 1);
        zip.start_file(file.as_str(), options).map_err(|e| e.to_string())?;
        zip.write_all(&bytes).map_err(|e| e.to_string())?;
        images.push(IndexScreenshot { file, alt: shot.alt.clone(), alt_locales: alt_locales(&catalogs, &shot.alt) });
    }
    let bytes = zip.finish().map_err(|e| e.to_string())?.into_inner();
    let sha256 = sha256_hex(&bytes);
    let download = format!("{}-{}-{}.zip", pkg.manifest.id, pkg.manifest.version, &sha256[..12]);
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(dir.join(&download), bytes).map_err(|e| format!("{download}: {e}"))?;
    Ok(Some(ScreenshotBundle { download, sha256, images }))
}

/// The screenshots in the bundle `bytes`, which must be the one the index lists.
fn read_bundle(bytes: &[u8], listed: &ScreenshotBundle) -> Result<Vec<PluginScreenshot>, String> {
    if !sha256_hex(bytes).eq_ignore_ascii_case(&listed.sha256) {
        return Err("the screenshots do not match the marketplace's entry".into());
    }
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    listed
        .images
        .iter()
        .take(MAX_SCREENSHOTS)
        .map(|image| {
            let entry = zip.by_name(&image.file).map_err(|e| format!("{}: {e}", image.file))?;
            let mut bytes = Vec::new();
            entry.take(MAX_SCREENSHOT as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            shown(&bytes, image.alt.clone(), image.alt_locales.clone()).map_err(|e| format!("{}: {e}", image.file))
        })
        .collect()
}

impl PluginHost {
    /// The screenshots of a loaded plugin, from its own package.
    pub fn installed_screenshots(&self, id: &str) -> IdeResult<Vec<PluginScreenshot>> {
        let plugin = self.get(id)?;
        let pkg = Package::new(plugin.manifest().clone(), plugin.dir().to_path_buf());
        plugin_screenshots(&pkg).map_err(IdeError::invalid)
    }

    /// The screenshots of a marketplace plugin, downloaded and checked against the index.
    pub fn market_screenshots(&self, id: &str) -> IdeResult<Vec<PluginScreenshot>> {
        let url = self.market_url().ok_or_else(|| IdeError::unavailable("no plugin marketplace is configured"))?;
        let listed = self.market.read().as_ref().and_then(|cache| {
            let entry = cache.index.offered().into_iter().map(|(e, _)| e).find(|e| e.id == id)?;
            entry.screenshots.clone()
        });
        let Some(listed) = listed else { return Ok(Vec::new()) };
        let download = resolve(&url, &listed.download);
        if !reachable_from(&url, &download) {
            return Err(IdeError::invalid("the marketplace's screenshots are not on the network"));
        }
        let candidates = mirror::candidates(&download, &self.downloads.read());
        try_sources(&candidates, |_, candidate| {
            let read = read_url(&candidate.url, MAX_BUNDLE)
                .map_err(IdeError::unavailable)
                .and_then(|bytes| read_bundle(&bytes, &listed).map_err(IdeError::invalid));
            if let Some(mirror) = &candidate.mirror {
                mirror::report(mirror, read.is_ok());
            }
            read
        })
        .map(|(shots, _)| shots)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_extension::Manifest;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        image::GrayImage::new(width, height).write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    fn package(dir: &Path, shot: &[u8]) -> Package {
        std::fs::create_dir_all(dir.join("locales")).unwrap();
        std::fs::write(dir.join("locales/zh-CN.json"), r#"{"The tool window": "工具窗口"}"#).unwrap();
        std::fs::write(dir.join("a.png"), shot).unwrap();
        let manifest = "id = \"acme.shots\"\nname = \"Shots\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.26\"\n\
                        [[screenshots]]\npath = \"a.png\"\nalt = \"The tool window\"\n";
        Package::new(Manifest::parse(manifest).unwrap(), dir.to_path_buf())
    }

    #[test]
    fn a_bundle_gives_back_the_packages_screenshots() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg = package(tmp.path(), &png(8, 4));
        let out = tmp.path().join("out");
        let bundle = write_bundle(&pkg, &out).unwrap().unwrap();
        let bytes = std::fs::read(out.join(&bundle.download)).unwrap();
        let shots = read_bundle(&bytes, &bundle).unwrap();
        assert_eq!(shots, plugin_screenshots(&pkg).unwrap());
        assert_eq!((shots[0].mime.as_str(), shots[0].alt.as_str()), ("image/png", "The tool window"));
        assert_eq!(shots[0].alt_locales["zh-CN"], "工具窗口");
        assert_eq!(write_bundle(&pkg, &out).unwrap().unwrap(), bundle, "the same screenshots make the same file");
    }

    #[test]
    fn a_bundle_the_index_does_not_list_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg = package(tmp.path(), &png(8, 4));
        let bundle = write_bundle(&pkg, tmp.path()).unwrap().unwrap();
        let mut bytes = std::fs::read(tmp.path().join(&bundle.download)).unwrap();
        bytes[40] ^= 1;
        assert!(read_bundle(&bytes, &bundle).unwrap_err().contains("do not match"));
    }

    #[test]
    fn a_file_that_is_no_reasonable_picture_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        for (shot, expected) in [
            (b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec(), "not a PNG, JPEG or WebP image"),
            (png(MAX_SIDE + 1, 1), "pixels a side"),
            (vec![0; MAX_SCREENSHOT + 1], "larger than 1 MiB"),
        ] {
            let error = plugin_screenshots(&package(tmp.path(), &shot)).unwrap_err();
            assert!(error.contains(expected) && error.starts_with("a.png: "), "{error}");
        }
    }
}
