//! The per-project config folder (`<root>/.openidea/`).

use std::path::{Path, PathBuf};

/// Folder name under the project root.
pub const DIR: &str = ".openidea";

/// Where `rel` (e.g. `settings.toml`) is read from and written to.
pub fn path(root: &Path, rel: impl AsRef<Path>) -> PathBuf {
    root.join(DIR).join(rel)
}

/// Adds `entries` (e.g. `/shelf/`) to `<dir>/.gitignore` unless already listed, so
/// per-user state in the project folder stays out of version control (IDEA writes
/// `.idea/.gitignore` the same way).
pub fn ensure_ignored(dir: &Path, entries: &[&str]) -> crate::IdeResult<()> {
    let file = dir.join(".gitignore");
    let current = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let missing: Vec<&str> = entries.iter().copied().filter(|e| !current.lines().any(|l| l.trim() == *e)).collect();
    if missing.is_empty() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    let mut text = current;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    if text.is_empty() {
        text.push_str("# Per-user IDE state\n");
    }
    for e in missing {
        text.push_str(e);
        text.push('\n');
    }
    std::fs::write(file, text)?;
    Ok(())
}
