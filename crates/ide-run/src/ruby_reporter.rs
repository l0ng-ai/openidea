//! Minitest and RSpec reporters the IDE loads into test runs (see `ruby_reporter/`): they print a record
//! per test on stdout, which the IDE strips from the console and turns into the test tree. Tests then
//! report their real source file and line, and the output no longer needs `-v` to be parsed.
use crate::{OutputChunk, RunConfig};
use std::io;
use std::path::Path;

/// The Ruby file `RUBYOPT` loads first (`<dir>/openidea_test_hook.rb`).
pub const FEATURE: &str = "openidea_test_hook";

const FILES: [(&str, &str); 3] = [
    ("openidea_test_hook.rb", include_str!("ruby_reporter/openidea_test_hook.rb")),
    ("openidea/minitest_reporter.rb", include_str!("ruby_reporter/minitest_reporter.rb")),
    ("openidea/rspec_reporter.rb", include_str!("ruby_reporter/rspec_reporter.rb")),
];

/// Whether a run takes the reporter: test runs through `ruby`, `rake` or `rspec`, with their output in the
/// console (a terminal would show the records).
pub fn applies(config: &RunConfig) -> bool {
    config.is_test && matches!(config.kind.as_str(), "ruby" | "rake" | "rspec") && !config.extras.emulate_terminal
}

/// Writes the reporter files under `dir` (unchanged files stay).
pub fn install(dir: &Path) -> io::Result<()> {
    for (name, text) in FILES {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).is_ok_and(|current| current == text) {
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, text)?;
    }
    Ok(())
}

/// Starts a record; it ends with its line.
const MARK: &str = "@@OPENIDEA@@";

/// Takes the records out of the output for whoever reads it as text: a console output file, an agent, a plugin.
#[derive(Default)]
pub struct RecordFilter {
    /// The end of what was fed: a record without its line break yet, or what may begin one.
    held: String,
}

impl RecordFilter {
    /// What is left of `chunk`. A message of the IDE (the exit code) comes after all of the output.
    pub fn chunks(&mut self, chunk: &OutputChunk) -> Vec<OutputChunk> {
        let stdout = |text: String| (!text.is_empty()).then_some(OutputChunk::Stdout { text });
        match chunk {
            OutputChunk::Stdout { text } => stdout(self.feed(text)).into_iter().collect(),
            OutputChunk::Stderr { .. } => vec![chunk.clone()],
            OutputChunk::System { .. } => {
                let held = std::mem::take(&mut self.held);
                let rest = stdout(if held.starts_with(MARK) { String::new() } else { held });
                rest.into_iter().chain([chunk.clone()]).collect()
            }
        }
    }

    fn feed(&mut self, text: &str) -> String {
        self.held.push_str(text);
        let held = std::mem::take(&mut self.held);
        let mut rest = held.as_str();
        let mut out = String::new();
        while let Some(at) = rest.find(MARK) {
            out.push_str(&rest[..at]);
            match rest[at..].find('\n') {
                Some(end) => rest = &rest[at + end + 1..],
                None => {
                    self.held = rest[at..].to_owned();
                    return out;
                }
            }
        }
        let begun = (1..MARK.len()).rev().find(|n| rest.ends_with(&MARK[..*n])).unwrap_or(0);
        let (shown, begun) = rest.split_at(rest.len() - begun);
        out.push_str(shown);
        self.held = begun.to_owned();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_leave_the_kept_text_however_it_is_cut() {
        let stream = "hé\npartial@@OPENIDEA@@{\"t\":\"printed\"}\n@@OPENIDEA@@{\"m\":\"é\"}\r\n.@@OPENIDEA@@{}\nF\n@ a@@OPEN b\n";
        let expected = "hé\npartial.F\n@ a@@OPEN b\n";
        assert_eq!(RecordFilter::default().feed(stream), expected);
        for size in 1..9 {
            let chars: Vec<char> = stream.chars().collect();
            let mut filter = RecordFilter::default();
            let out: String = chars.chunks(size).map(|c| filter.feed(&c.iter().collect::<String>())).collect();
            assert_eq!(out, expected, "{size}");
        }
        let mut filter = RecordFilter::default();
        assert!(filter.chunks(&OutputChunk::Stdout { text: "@".into() }).is_empty());
        let end = filter.chunks(&OutputChunk::System { text: "exit".into() });
        assert!(matches!(&end[..], [OutputChunk::Stdout { text }, OutputChunk::System { .. }] if text == "@"));
    }

    #[test]
    fn installs_the_files_once_and_only_for_ruby_test_runs() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("ruby reporter");
        install(&dir).unwrap();
        install(&dir).unwrap();
        for (name, text) in FILES {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), text);
        }
        assert!(FILES[0].1.contains("OPENIDEA_TEST_REPORT") && FILES[1..].iter().all(|f| f.1.contains("@@OPENIDEA@@")));
    }
}
