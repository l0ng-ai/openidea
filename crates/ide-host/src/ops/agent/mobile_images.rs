use base64::{Engine as _, engine::general_purpose::STANDARD};
use ide_core::{IdeError, IdeResult};
use image::metadata::Orientation;
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::Cursor;

/// Reserve the correct layout without decoding full images on the history path.
pub(super) fn dimensions(data: &str) -> Option<(u32, u32)> {
    let header = STANDARD.decode(&data.as_bytes()[..data.len().min(16 * 1024)]).ok()?;
    header_dimensions(&header, false)
}

/// Pixel size from the start of an image file. `upright` gives a JPEG the size it has once its
/// EXIF rotation is applied, as a browser shows it.
pub(in crate::ops) fn header_dimensions(header: &[u8], upright: bool) -> Option<(u32, u32)> {
    let reader = ImageReader::new(Cursor::new(header)).with_guessed_format().ok()?;
    let rotates = upright && reader.format() == Some(ImageFormat::Jpeg);
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    let sideways = rotates
        && matches!(
            decoder.orientation(),
            Ok(Orientation::Rotate90
                | Orientation::Rotate270
                | Orientation::Rotate90FlipH
                | Orientation::Rotate270FlipH)
        );
    Some(if sideways { (height, width) } else { (width, height) })
}

pub(super) fn resolve(data: Option<String>, hash: &str, thumbnail: bool) -> IdeResult<String> {
    // A rollback can replace the entry between the snapshot and the image request.
    let data = data
        .filter(|s| blake3::hash(s.as_bytes()).to_hex().as_str() == hash)
        .ok_or_else(|| IdeError::not_found("Conversation image no longer available"))?;
    if !thumbnail {
        return Ok(data);
    }
    preview(&data).ok_or_else(|| IdeError::invalid("Cannot preview this image"))
}

fn preview(data: &str) -> Option<String> {
    if data.len() > 48 * 1024 * 1024 {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    let mut buf = Cursor::new(Vec::new());
    let small = if image.width() > 480 || image.height() > 320 { image.thumbnail(480, 320) } else { image };
    small.write_to(&mut buf, ImageFormat::Png).ok()?;
    Some(STANDARD.encode(buf.into_inner()))
}
