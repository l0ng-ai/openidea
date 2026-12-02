//! `CMakeCache.txt` as Settings › CMake shows it (CLion's "Cache variables"): the user-visible
//! entries with their type, value, help text and whether CMake marks them advanced.

use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntry {
    pub name: String,
    /// `BOOL`, `STRING`, `PATH`, `FILEPATH`…
    pub kind: String,
    pub value: String,
    pub help: String,
    pub advanced: bool,
}

/// The entries of a `CMakeCache.txt`, in file order. `INTERNAL` and `STATIC` entries are CMake's
/// own bookkeeping and are left out, as CLion does.
pub fn parse(text: &str) -> Vec<CacheEntry> {
    let mut help = Vec::new();
    let mut entries = Vec::new();
    let mut advanced = HashSet::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(comment) = line.strip_prefix("//") {
            help.push(comment.trim().to_owned());
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            help.clear();
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        // A quoted name may hold a colon: "NAME:WITH:COLONS":TYPE=value.
        let (name, kind) = match key.strip_prefix('"').and_then(|k| k.split_once("\":")) {
            Some((name, kind)) => (name, kind),
            None => match key.rsplit_once(':') {
                Some(pair) => pair,
                None => continue,
            },
        };
        if let Some(of) = name.strip_suffix("-ADVANCED") {
            if value == "1" {
                advanced.insert(of.to_owned());
            }
        } else if kind != "INTERNAL" && kind != "STATIC" {
            entries.push(CacheEntry {
                name: name.into(),
                kind: kind.into(),
                value: value.into(),
                help: help.join(" "),
                advanced: false,
            });
        }
        help.clear();
    }
    for entry in &mut entries {
        entry.advanced = advanced.contains(&entry.name);
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_user_entries_with_help_and_advanced_flags() {
        let text = "# This is the CMakeCache file.\n\n\
            //Choose the type of build.\n//Second line.\nCMAKE_BUILD_TYPE:STRING=Debug\n\n\
            //Path to a program.\nCMAKE_AR:FILEPATH=/usr/bin/ar\n\n\
            //No help, variable specified on the command line.\n\"WEIRD:NAME\":BOOL=ON\n\n\
            ########################\n# INTERNAL cache entries\n########################\n\n\
            //ADVANCED property for variable: CMAKE_AR\nCMAKE_AR-ADVANCED:INTERNAL=1\n\
            CMAKE_CACHEFILE_DIR:INTERNAL=/build\nCMAKE_HOME:STATIC=/src\n";
        let entries = parse(text);
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            ["CMAKE_BUILD_TYPE", "CMAKE_AR", "WEIRD:NAME"]
        );
        assert_eq!(entries[0].help, "Choose the type of build. Second line.");
        assert_eq!((entries[0].kind.as_str(), entries[0].value.as_str()), ("STRING", "Debug"));
        assert!(!entries[0].advanced);
        assert!(entries[1].advanced);
        assert_eq!(entries[2].kind, "BOOL");
    }
}
