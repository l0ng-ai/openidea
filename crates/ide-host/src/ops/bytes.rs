//! Raw file bytes for the image viewer and hex view (see `ide_vfs::bytes`).
use crate::Host;
use ide_command::command;

use crate::ops::agent::mobile_images::header_dimensions;
use crate::ops::blocking;
use ide_core::{IdeError, IdeResult, LanguageId};
use ide_vfs::{ByteRange, FileProbe};
use std::path::{Path, PathBuf};

/// Size and text/binary classification, from the file's head only.
#[command(trust = always)]
pub async fn fs_probe(path: PathBuf) -> IdeResult<FileProbe> {
    blocking(move || ide_vfs::probe(&path)).await
}

/// Up to `len` bytes from `offset` (capped per call), base64-encoded.
#[command(trust = always)]
pub async fn fs_read_range(path: PathBuf, offset: u64, len: u32) -> IdeResult<ByteRange> {
    blocking(move || ide_vfs::read_range(&path, offset, len)).await
}

/// The language an editor of `path` would use: the user's file types, the name, then the start of
/// the first line. Reads the file's head only.
#[command(trust = always)]
pub async fn fs_language(host: &Host, window: &str, path: PathBuf) -> IdeResult<LanguageId> {
    let languages = host.project(window)?.languages.clone();
    blocking(move || {
        let first_line = ide_vfs::first_line(&path)?;
        Ok(languages.detect(&path, first_line.as_deref()))
    })
    .await
}

/// An image file as a `data:` URL.
#[command(trust = always)]
pub async fn fs_read_image(host: &Host, path: PathBuf) -> IdeResult<String> {
    // A network path is read only from a share an open project is on: the path may come from
    // Markdown, and opening a share signs in to its server.
    let opened: Vec<PathBuf> = host.projects().iter().map(|project| project.root.clone()).collect();
    blocking(move || ide_vfs::read_data_url(&path, &opened)).await
}

/// How much of an image file [`fs_image_size`] reads: room for the metadata before a JPEG's size.
const IMAGE_HEAD: usize = 256 * 1024;

/// Width and height an image file is shown at, from the file's head only; null when the head
/// doesn't tell (SVG, formats not decoded here, damaged files).
#[command(trust = always)]
pub async fn fs_image_size(host: &Host, path: PathBuf) -> IdeResult<Option<(u32, u32)>> {
    let opened: Vec<PathBuf> = host.projects().iter().map(|project| project.root.clone()).collect();
    blocking(move || image_size(&path, &opened)).await
}

pub(crate) fn image_size(path: &Path, opened: &[PathBuf]) -> IdeResult<Option<(u32, u32)>> {
    let head = ide_vfs::read_image_head(path, opened, IMAGE_HEAD)?;
    Ok(header_dimensions(&head, true).filter(|&(width, height)| width > 0 && height > 0))
}

/// An SVG file as icon markup, size-checked and sanitised like a plugin's icons.
#[command(trust = always)]
pub async fn fs_read_svg_icon(host: &Host, path: PathBuf) -> IdeResult<String> {
    let opened: Vec<PathBuf> = host.projects().iter().map(|project| project.root.clone()).collect();
    blocking(move || {
        if !ide_vfs::content_path_allowed(&path, &opened) {
            return Err(IdeError::invalid(format!("{} is not on a local drive or an opened share", path.display())));
        }
        let svg = ide_vfs::load_text_bounded(&path, None, crate::plugins::MAX_PLUGIN_ICON)?;
        crate::plugins::sanitize_svg(&svg.text).map_err(IdeError::invalid)
    })
    .await
}

ide_command::domain!(bytes: fs_image_size, fs_language, fs_probe, fs_read_image, fs_read_range, fs_read_svg_icon);

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};
    use std::io::Cursor;

    fn encoded(width: u32, height: u32, format: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(width, height).write_to(&mut out, format).unwrap();
        out.into_inner()
    }

    /// `jpeg` with `before` bytes of other metadata and an EXIF orientation after its start marker.
    fn with_orientation(jpeg: &[u8], orientation: u8, before: usize) -> Vec<u8> {
        let segment = |marker: u8, body: &[u8]| {
            let mut out = vec![0xff, marker];
            out.extend(u16::try_from(body.len() + 2).unwrap().to_be_bytes());
            out.extend(body);
            out
        };
        let mut out = jpeg[..2].to_vec();
        for _ in 0..before.div_ceil(60_000) {
            out.extend(segment(0xed, &[0; 60_000]));
        }
        let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0".to_vec();
        exif.extend([orientation, 0, 0, 0, 0, 0, 0]);
        out.extend(segment(0xe1, &exif));
        out.extend(&jpeg[2..]);
        out
    }

    fn size_of(name: &str, bytes: &[u8]) -> Option<(u32, u32)> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        std::fs::write(&path, bytes).unwrap();
        image_size(&path, &[]).unwrap()
    }

    #[test]
    fn image_size_reads_every_decoded_format() {
        for (name, format) in [
            ("a.png", ImageFormat::Png),
            ("a.jpg", ImageFormat::Jpeg),
            ("a.gif", ImageFormat::Gif),
            ("a.webp", ImageFormat::WebP),
            // The content decides, as it does in the browser.
            ("png-named.jpg", ImageFormat::Png),
        ] {
            assert_eq!(size_of(name, &encoded(30, 20, format)), Some((30, 20)), "{name}");
        }
    }

    #[test]
    fn image_size_turns_rotated_jpegs_upright() {
        let jpeg = encoded(30, 20, ImageFormat::Jpeg);
        for orientation in 1..=8 {
            let expected = if orientation >= 5 { (20, 30) } else { (30, 20) };
            assert_eq!(size_of("a.jpg", &with_orientation(&jpeg, orientation, 0)), Some(expected), "{orientation}");
        }
    }

    #[test]
    fn image_size_reads_only_the_head() {
        let mut seed = 1u32;
        let noise = image::RgbImage::from_fn(900, 600, |_, _| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            image::Rgb([(seed >> 24) as u8, (seed >> 16) as u8, (seed >> 8) as u8])
        });
        for (name, format) in [
            ("large.png", ImageFormat::Png),
            ("large.jpg", ImageFormat::Jpeg),
            ("large.gif", ImageFormat::Gif),
            ("large.webp", ImageFormat::WebP),
        ] {
            let mut out = Cursor::new(Vec::new());
            noise.write_to(&mut out, format).unwrap();
            assert!(out.get_ref().len() > IMAGE_HEAD, "{name}");
            assert_eq!(size_of(name, out.get_ref()), Some((900, 600)), "{name}");
        }
        let jpeg = encoded(30, 20, ImageFormat::Jpeg);
        assert_eq!(size_of("metadata.jpg", &with_orientation(&jpeg, 6, 120_000)), Some((20, 30)));
        assert_eq!(size_of("late.jpg", &with_orientation(&jpeg, 6, IMAGE_HEAD)), None);
    }

    #[test]
    fn image_size_is_unknown_rather_than_an_error() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>"#;
        assert_eq!(size_of("a.svg", svg), None);
        assert_eq!(size_of("text.png", b"not an image"), None);
        assert_eq!(size_of("empty.png", b""), None);
        assert_eq!(size_of("cut.png", &encoded(30, 20, ImageFormat::Png)[..12]), None);
        let mut zero = encoded(30, 20, ImageFormat::Gif);
        zero[6..10].fill(0);
        assert_eq!(size_of("zero.gif", &zero), None);
    }

    #[test]
    fn image_size_refuses_what_read_image_refuses() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("a.txt");
        std::fs::write(&text, encoded(3, 2, ImageFormat::Png)).unwrap();
        let folder = dir.path().join("folder.png");
        std::fs::create_dir(&folder).unwrap();
        let large = dir.path().join("large.png");
        std::fs::File::create(&large).unwrap().set_len(ide_vfs::MAX_IMAGE_SIZE + 1).unwrap();
        for path in [text, folder, large, dir.path().join("missing.png")] {
            assert!(ide_vfs::read_data_url(&path, &[]).is_err(), "{}", path.display());
            assert!(image_size(&path, &[]).is_err(), "{}", path.display());
        }
    }
}
