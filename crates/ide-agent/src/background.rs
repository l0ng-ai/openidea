//! The output of an agent's background command, read from the file the agent reported for it.

use crate::AgentBackgroundOutput;
use ide_core::{IdeError, IdeResult};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// The most one read returns: what comes before is skipped.
const LIMIT: u64 = 128 * 1024;

/// What the file holds after byte `from`; its last part when `from` is `None`, more than [`LIMIT`]
/// behind, or past the end of a file that started over.
pub(crate) fn read(path: &Path, from: Option<u64>) -> IdeResult<AgentBackgroundOutput> {
    let unavailable = |_| IdeError::not_found("the output isn't available");
    // Checked before opening: opening a pipe would wait for its writer.
    if !path.symlink_metadata().map_err(unavailable)?.is_file() {
        return Err(IdeError::not_found("the output is not a regular file"));
    }
    let mut file = std::fs::File::open(path).map_err(unavailable)?;
    let len = file.metadata()?.len();
    let resumed = from.filter(|from| *from <= len && len - from <= LIMIT);
    let start = resumed.unwrap_or_else(|| len.saturating_sub(LIMIT));
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(LIMIT).read_to_end(&mut bytes)?;
    // A character still being written waits for the next read.
    if let Some(last) = bytes.utf8_chunks().last()
        && !last.invalid().is_empty()
        && std::str::from_utf8(last.invalid()).is_err_and(|e| e.error_len().is_none())
    {
        bytes.truncate(bytes.len() - last.invalid().len());
    }
    let end = start + bytes.len() as u64;
    // The last part starts at a whole line.
    let line =
        if resumed.is_none() && start > 0 { bytes.iter().position(|b| *b == b'\n').map_or(0, |at| at + 1) } else { 0 };
    Ok(AgentBackgroundOutput {
        text: String::from_utf8_lossy(&bytes[line..]).into_owned(),
        end: end as f64,
        reset: resumed.is_none(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_the_last_part_then_what_was_added() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("b1.output");
        assert!(read(&path, None).is_err(), "no file");
        assert!(read(tmp.path(), None).is_err(), "not a file");

        std::fs::write(&path, "one\n").unwrap();
        let first = read(&path, None).unwrap();
        assert_eq!((first.text.as_str(), first.end, first.reset), ("one\n", 4.0, true));
        let append = |bytes: &[u8]| {
            std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(bytes).unwrap();
        };
        append(b"tw\xc3");
        let added = read(&path, Some(4)).unwrap();
        assert_eq!((added.text.as_str(), added.end, added.reset), ("tw", 6.0, false), "half a character waits");
        append(b"\xb2\n");
        assert_eq!(read(&path, Some(6)).unwrap().text, "ò\n");

        // Too far behind, and a file that started over: the last part again, from a whole line.
        append("0123456789\n".repeat(20_000).as_bytes());
        let tail = read(&path, Some(6)).unwrap();
        assert!(tail.reset && tail.text.starts_with("0123456789\n") && tail.text.len() as u64 <= LIMIT);
        assert_eq!(tail.end, std::fs::metadata(&path).unwrap().len() as f64);
        std::fs::write(&path, "new\n").unwrap();
        let restarted = read(&path, Some(tail.end as u64)).unwrap();
        assert_eq!((restarted.text.as_str(), restarted.reset), ("new\n", true));
    }
}
