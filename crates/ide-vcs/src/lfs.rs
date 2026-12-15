//! Git LFS: tracked files still checked out as pointer files, and pulling their content.

use crate::{Repo, cli};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::ffi::OsStr;
use std::io::Read;
use std::path::Path;

const POINTER: &str = "version https://git-lfs.github.com/spec/v1";
/// LFS pointer files are a few hundred bytes at most.
const MAX_POINTER: u64 = 1024;

#[derive(Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LfsStatus {
    /// `git lfs` runs.
    pub installed: bool,
    /// LFS-tracked files (repository-relative) whose checkout is still a pointer file.
    pub pointers: Vec<String>,
}

impl Repo {
    /// The repository's root `.gitattributes` assigns the LFS filter to some paths.
    pub fn uses_lfs(&self) -> bool {
        std::fs::read_to_string(self.root().join(".gitattributes")).is_ok_and(|text| {
            text.lines().any(|line| !line.trim_start().starts_with('#') && line.contains("filter=lfs"))
        })
    }

    pub fn lfs_status(&self, cancel: &CancellationToken) -> IdeResult<LfsStatus> {
        let _scope = self.execution_scope();
        if !crate::execution_allowed() {
            return Err(IdeError::unavailable("Git LFS requires a trusted project"));
        }
        let args = ["-c", "core.quotepath=false", "ls-files", "-z", "--", ":(attr:filter=lfs)"];
        let listed = cli::run_cancellable(self.root(), &args, cancel)?;
        let pointers: Vec<String> = listed
            .stdout
            .split(|&byte| byte == 0)
            .filter_map(|path| std::str::from_utf8(path).ok())
            .filter(|path| !path.is_empty() && is_pointer(&self.root().join(path)))
            .map(str::to_owned)
            .collect();
        let installed =
            !pointers.is_empty() && cli::run_cancellable_raw(self.root(), &["lfs", "version"], cancel)?.code == Some(0);
        Ok(LfsStatus { installed, pointers })
    }

    /// Resolve the pointer itself, independent of the current checkout's attributes.
    pub(crate) fn resolve_lfs(&self, blob: Vec<u8>, shown: &Path, max: usize) -> IdeResult<Vec<u8>> {
        let Some(size) = pointer_size(&blob) else { return Ok(blob) };
        if !crate::execution_allowed() {
            return Err(IdeError::unavailable("Git LFS content is not loaded in an untrusted repository"));
        }
        if size > max as u64 {
            return Err(IdeError::invalid(format!("{} is too large to preview", shown.display())));
        }
        // An explicit preview may fetch a missing object, but must not prompt for credentials.
        let env = [("GIT_LFS_SKIP_SMUDGE", OsStr::new("0"))];
        let out = cli::run_bounded_with_input(self.root(), &["lfs", "smudge"], &blob, max, &env)?;
        if out.code != Some(0) || pointer_size(&out.stdout).is_some() {
            return Err(IdeError::unavailable("Git LFS content is not available"));
        }
        Ok(out.stdout)
    }

    /// Downloads the LFS objects of the checked-out commit and replaces the pointer files,
    /// first setting up the repository's LFS filters and hooks when no Git config has them.
    pub fn pull_lfs(&self, cancel: &CancellationToken, on_output: &dyn Fn(String)) -> IdeResult<()> {
        let _scope = self.execution_scope();
        if !crate::execution_allowed() {
            return Err(IdeError::unavailable("Git LFS requires a trusted project"));
        }
        // git-lfs prints progress only to a terminal.
        let env = [("GIT_LFS_FORCE_PROGRESS", OsStr::new("1"))];
        if self.config_get("filter.lfs.process")?.is_none() {
            // It sets the filters before the hooks, so an existing hook (husky…) only costs the hooks.
            if let Err(error) =
                cli::run_streaming_env(self.root(), &["lfs", "install", "--local"], &env, cancel, on_output)
            {
                if self.config_get("filter.lfs.process")?.is_none() {
                    return Err(error);
                }
                on_output(error.message);
            }
        }
        cli::run_streaming_env(self.root(), &["lfs", "pull"], &env, cancel, on_output)
    }
}

/// The LFS pointer format: the version line, then `oid sha256:…` and `size …`.
fn is_pointer(path: &Path) -> bool {
    let mut bytes = Vec::new();
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_POINTER)
        && std::fs::File::open(path).and_then(|mut file| file.read_to_end(&mut bytes)).is_ok()
        && pointer_size(&bytes).is_some()
}

/// The content size an LFS pointer declares, `None` when `bytes` is not a pointer.
fn pointer_size(bytes: &[u8]) -> Option<u64> {
    if bytes.len() as u64 > MAX_POINTER {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines();
    if !matches!(lines.next()?, POINTER | "version https://hawser.github.com/spec/v1") {
        return None;
    }
    // Keys after the version line are sorted, so extensions (`ext-N-name …`) precede the oid.
    let mut lines = lines.skip_while(|line| line.starts_with("ext-"));
    let oid = lines.next()?.strip_prefix("oid sha256:")?;
    if oid.len() != 64 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    lines.find_map(|line| line.strip_prefix("size ")?.parse().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";

    fn pointer(body: &str) -> Vec<u8> {
        format!("{POINTER}\n{body}").into_bytes()
    }

    #[test]
    fn reads_the_declared_size() {
        assert_eq!(pointer_size(&pointer(&format!("{OID}\nsize 12345\n"))), Some(12345));
    }

    #[test]
    fn accepts_legacy_and_crlf_pointers() {
        assert_eq!(
            pointer_size(format!("version https://hawser.github.com/spec/v1\r\n{OID}\r\nsize 8\r\n").as_bytes()),
            Some(8)
        );
        assert_eq!(pointer_size(&pointer("oid sha256:bad\nsize 8\n")), None);
    }

    #[test]
    fn skips_extension_lines_before_the_oid() {
        let ext = format!("ext-0-foo sha256:{}\n{OID}\nsize 7\n", "a".repeat(64));
        assert_eq!(pointer_size(&pointer(&ext)), Some(7));
    }

    #[test]
    fn rejects_what_is_not_a_pointer() {
        assert_eq!(pointer_size(&pointer("size 12\n")), None, "no oid");
        assert_eq!(pointer_size(&pointer(&format!("{OID}\n"))), None, "no size");
        assert_eq!(pointer_size(&pointer(&format!("{OID}\nsize abc\n"))), None, "size not numeric");
        assert_eq!(pointer_size(&pointer(&format!("{OID}\nsize -1\n"))), None, "size negative");
        assert_eq!(pointer_size(format!("version https://example.com/v1\n{OID}\nsize 1\n").as_bytes()), None);
        assert_eq!(pointer_size(&[0xff, 0xfe, 0x00]), None);
        let padded = pointer(&format!("{OID}\nsize 1\n{}", "x".repeat(MAX_POINTER as usize)));
        assert_eq!(pointer_size(&padded), None, "oversized");
    }
}
