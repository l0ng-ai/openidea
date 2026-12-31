//! Known binary file extensions skipped before opening files on disk.
//!
//! Only extensions whose formats are strictly binary containers (raster images, audio, video,
//! fonts, compiled artifacts, compressed archives, office/database/tensor containers) belong here.
//! Formats that may be plain text (e.g. `.svg`, `.obj`, `.fbx`, `.bin`, `.dat`, `.mo`, `.hdr`,
//! `.lib`, `.pdb`, `.asset`, `.prefab`, `.meta`, and `.doc` / `.xls` written as text, HTML or CSV)
//! are deliberately excluded and continue to rely on content-based NUL detection in `grep-searcher`.

use std::path::Path;

/// Maximum byte length of any entry in [`KNOWN_BINARY_EXTENSIONS`].
const MAX_BINARY_EXT_LEN: usize = 16;

/// Strictly sorted lowercase extensions of known binary file formats (supplementing
/// [`ide_vfs::is_archive_file`]).
const KNOWN_BINARY_EXTENSIONS: &[&str] = &[
    // Video
    "3gp",
    // Compressed / package formats not in `ide_vfs::ARCHIVE_EXTENSIONS`
    "7z",
    // Compiled libraries & bytecode
    "a",
    // Audio
    "aac",
    "aif",
    "aiff",
    // Video
    "avi",
    // Images
    "avif",
    // Compiled bytecode
    "beam",
    // Images
    "bmp",
    // Compressed
    "bz2",
    // Compiled bytecode
    "class",
    // Images
    "cur",
    "dds",
    // Packages
    "deb",
    // Compiled bytecode
    "dex",
    "dll",
    // Disk images
    "dmg",
    // Documents
    "docx",
    // Compiled libraries
    "dylib",
    // Fonts
    "eot",
    // Documents
    "epub",
    // Compiled binaries
    "exe",
    // Images
    "exr",
    // Audio
    "flac",
    // Video
    "flv",
    // Images
    "gif",
    // 3D binary container
    "glb",
    // Compressed
    "gz",
    // Scientific / ML binary tensors
    "h5",
    "hdf5",
    // Images
    "heic",
    "heif",
    "icns",
    "ico",
    // Disk images
    "iso",
    // Images
    "jp2",
    "jpeg",
    "jpg",
    "jxl",
    "ktx",
    "ktx2",
    // Compressed
    "lz4",
    "lzma",
    // Audio / video
    "m4a",
    "m4v",
    "mid",
    "midi",
    "mkv",
    // Video / audio
    "mov",
    "mp3",
    "mp4",
    "mpeg",
    "mpg",
    // Packages
    "msi",
    // ML binary arrays
    "npy",
    "npz",
    // Documents
    "odp",
    "ods",
    "odt",
    // Audio / video
    "oga",
    "ogg",
    "ogv",
    // ML models
    "onnx",
    // Audio
    "opus",
    // Fonts
    "otf",
    // Data / documents
    "parquet",
    "pdf",
    // Images
    "png",
    // Documents
    "pptx",
    // Images
    "psd",
    // Compiled Python / Rust / WebAssembly
    "pyc",
    "pyd",
    "pyo",
    // Compressed
    "rar",
    // Compiled Rust metadata / libraries
    "rlib",
    "rmeta",
    // Packages
    "rpm",
    // ML weights
    "safetensors",
    // Compiled shared objects
    "so",
    // Databases
    "sqlite",
    "sqlite3",
    // Images
    "tga",
    "tif",
    "tiff",
    // Fonts
    "ttf",
    // Unity package (gzipped tar)
    "unitypackage",
    // Compiled WebAssembly
    "wasm",
    // Audio / video / images
    "wav",
    "webm",
    "webp",
    "wma",
    "wmv",
    // Fonts
    "woff",
    "woff2",
    // Documents
    "xlsx",
    // Compressed
    "xz",
    "zst",
];

/// Whether `path` has an extension known to be a binary format, allowing search to skip it
/// without opening the file on disk.
pub fn is_known_binary_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if ext.len() > MAX_BINARY_EXT_LEN || !ext.is_ascii() {
        return false;
    }
    let mut buf = [0u8; MAX_BINARY_EXT_LEN];
    for (dst, &src) in buf.iter_mut().zip(ext.as_bytes()) {
        *dst = src.to_ascii_lowercase();
    }
    let lower = std::str::from_utf8(&buf[..ext.len()]).unwrap_or_default();
    KNOWN_BINARY_EXTENSIONS.binary_search(&lower).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_is_strictly_sorted_lowercase_and_within_max_len() {
        for ext in KNOWN_BINARY_EXTENSIONS {
            assert!(ext.is_ascii() && ext.bytes().all(|b| !b.is_ascii_uppercase()), "not lowercase ASCII: {ext}");
            assert!(ext.len() <= MAX_BINARY_EXT_LEN, "exceeds MAX_BINARY_EXT_LEN: {ext}");
        }
        for pair in KNOWN_BINARY_EXTENSIONS.windows(2) {
            assert!(pair[0] < pair[1], "not strictly sorted: {} >= {}", pair[0], pair[1]);
        }
    }

    #[test]
    fn matches_known_binaries_case_insensitively_and_keeps_text_formats() {
        for path in [
            "a.png",
            "TEX/Hero.TIF",
            "audio/hit.WAV",
            "fonts/inter.woff2",
            "bin/app.DLL",
            "model.glb",
            "weights.safetensors",
            "pack.unitypackage",
        ] {
            assert!(is_known_binary_file(Path::new(path)), "expected binary: {path}");
        }
        for path in [
            "src/Main.cs",
            "Assets/icon.svg",
            "mesh.obj",
            "mesh.fbx",
            "data.bin",
            "data.dat",
            "actor.mo",
            "scene.hdr",
            "circuit.lib",
            "protein.pdb",
            "scene.prefab",
            "config.asset",
            "script.cs.meta",
            "Makefile",
            "notes.txt",
            "manual.doc",
            "export.xls",
        ] {
            assert!(!is_known_binary_file(Path::new(path)), "expected searchable: {path}");
        }
    }
}
