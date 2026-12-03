//! The .NET SDK a project resolves to (Settings › .NET) and pinning it in `global.json`.

use crate::exec::query_in;
use crate::{Sdk, discover::dotnet_sdks};
use serde::Serialize;
use serde_json::value::RawValue;
use specta::Type;
use std::collections::BTreeMap;
use std::ops::Range;
use std::path::Path;
use std::time::Duration;

/// The first `dotnet` command of a machine can take a while (first-run setup).
const TIMEOUT: Duration = Duration::from_secs(30);

/// The `global.json` `dotnet` reads for the project: the nearest one at or above its folder.
#[derive(Clone, Debug, PartialEq, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GlobalJson {
    pub path: ide_core::IpcPath,
    /// In the project folder itself, which is the file pinning writes.
    pub in_project: bool,
    /// Why it doesn't parse; `dotnet` then ignores it without a word.
    pub error: Option<String>,
    /// `sdk.version`.
    pub version: Option<String>,
    /// `sdk.rollForward`.
    pub roll_forward: Option<String>,
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DotnetStatus {
    /// `dotnet` is on the project's search path.
    pub found: bool,
    /// `dotnet --list-sdks` in the project folder, newest first.
    pub sdks: Vec<Sdk>,
    /// `dotnet --version` in the project folder; `None` when no installed SDK satisfies it.
    pub effective: Option<String>,
    pub global_json: Option<GlobalJson>,
}

/// What `dotnet` makes of the project in `root`.
pub fn status(root: &Path) -> DotnetStatus {
    let path = ide_core::tool_path::search_path_in(root);
    status_with(root, ide_core::process::find_executable("dotnet", &path).as_deref())
}

fn status_with(root: &Path, dotnet: Option<&Path>) -> DotnetStatus {
    let run = |arg: &str| {
        let env = [("DOTNET_CLI_UI_LANGUAGE", "en"), ("DOTNET_NOLOGO", "1")];
        query_in(dotnet?, &[arg], Some(root), &env, TIMEOUT)
    };
    DotnetStatus {
        found: dotnet.is_some(),
        sdks: dotnet_sdks(&run("--list-sdks").unwrap_or_default()),
        effective: run("--version").and_then(|out| out.lines().last().map(|line| line.trim().to_owned())),
        global_json: global_json(root),
    }
}

fn global_json(root: &Path) -> Option<GlobalJson> {
    let path = root.ancestors().map(|dir| dir.join("global.json")).find(|path| path.is_file())?;
    let parsed = std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|text| parse(&text));
    let sdk = parsed.as_ref().ok().map(|value| &value["sdk"]);
    let text = |key: &str| sdk.and_then(|sdk| sdk[key].as_str()).map(str::to_owned);
    Some(GlobalJson {
        in_project: path.parent() == Some(root),
        version: text("version"),
        roll_forward: text("rollForward"),
        error: parsed.err(),
        path: path.into(),
    })
}

/// `global.json` as `dotnet` reads it: comments and a byte order mark are fine, trailing
/// commas are not.
fn parse(text: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value =
        serde_json::from_str(&ide_core::jsonc::blank_comments(text)).map_err(|e| e.to_string())?;
    if value.is_object() { Ok(value) } else { Err("the top level is not an object".to_owned()) }
}

/// Writes `sdk.version` to `global.json` in `root`, creating the file if needed.
pub fn pin(root: &Path, version: &str) -> Result<(), String> {
    let path = root.join("global.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    let pinned = pin_version(&text, version)?;
    ide_vfs::write_atomic(&path, pinned.as_bytes()).map(drop).map_err(|e| e.to_string())
}

/// `text` with `sdk.version` set, every other byte as it was.
fn pin_version(text: &str, version: &str) -> Result<String, String> {
    let version = serde_json::Value::from(version).to_string();
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    if text.trim_start_matches('\u{feff}').trim().is_empty() {
        return Ok(["{", "  \"sdk\": {", &format!("    \"version\": {version}"), "  }", "}", ""].join(newline));
    }
    parse(text)?;
    // Same length as `text`, so offsets into it are offsets into `text`.
    let blank = ide_core::jsonc::blank_comments(text);
    let span = |raw: &str| {
        let start = raw.as_ptr() as usize - blank.as_ptr() as usize;
        start..start + raw.len()
    };
    let members = |json| serde_json::from_str::<BTreeMap<String, &RawValue>>(json).map_err(|e| e.to_string());
    let root = members(blank.trim())?;
    let mut out = text.to_owned();
    let Some(sdk) = root.get("sdk").map(|raw| raw.get()) else {
        let object = |indent: &str, unit: &str| {
            ["\"sdk\": {".to_owned(), format!("{indent}{unit}\"version\": {version}"), format!("{indent}}}")]
                .join(newline)
        };
        add_member(&mut out, span(blank.trim()), root.is_empty(), newline, object);
        return Ok(out);
    };
    let range = span(sdk);
    match members(sdk) {
        Err(_) => out.replace_range(range, &format!("{{ \"version\": {version} }}")),
        Ok(sdk) => match sdk.get("version") {
            Some(old) => out.replace_range(span(old.get()), &version),
            None => add_member(&mut out, range, sdk.is_empty(), newline, |_, _| format!("\"version\": {version}")),
        },
    }
    Ok(out)
}

/// Adds a member first in the object at `range` of `out`, laid out like its neighbours.
/// `member` gets the member's indentation and one indentation step.
fn add_member(
    out: &mut String,
    range: Range<usize>,
    empty: bool,
    newline: &str,
    member: impl Fn(&str, &str) -> String,
) {
    let line = &out[out[..range.start].rfind('\n').map_or(0, |i| i + 1)..range.start];
    let outer = line[..line.len() - line.trim_start().len()].to_owned();
    let inside = &out[range.start + 1..range.end - 1];
    let gap = &inside[..inside.len() - inside.trim_start().len()];
    let own_line = gap.rfind('\n').map(|i| gap[i + 1..].to_owned());
    let unit = "  ";
    if empty && inside.trim().is_empty() {
        let indent = format!("{outer}{unit}");
        let object = ["{".to_owned(), format!("{indent}{}", member(&indent, unit)), format!("{outer}}}")].join(newline);
        out.replace_range(range, &object);
    } else if let Some(indent) = own_line.filter(|indent| !empty && !indent.is_empty()) {
        let step = indent.strip_prefix(&outer).filter(|step| !step.is_empty()).unwrap_or(unit);
        let added = format!("{newline}{indent}{},", member(&indent, step));
        out.insert_str(range.start + 1, &added);
    } else {
        // `{"rollForward": "major"}` on one line stays on one line.
        let added = format!(" {}{}", member(&outer, unit), if empty { " " } else { "," });
        out.insert_str(range.start + 1, &added);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinning_keeps_everything_else_as_it_was() {
        for (before, after) in [
            ("", "{\n  \"sdk\": {\n    \"version\": \"9.0.1\"\n  }\n}\n"),
            ("{}", "{\n  \"sdk\": {\n    \"version\": \"9.0.1\"\n  }\n}"),
            (
                "// pin\n{\n  \"sdk\": { \"version\": /* old */ \"8.0.100\", \"rollForward\": \"major\" },\n  \"msbuild-sdks\": {}\n}\n",
                "// pin\n{\n  \"sdk\": { \"version\": /* old */ \"9.0.1\", \"rollForward\": \"major\" },\n  \"msbuild-sdks\": {}\n}\n",
            ),
            (
                "\u{feff}{\r\n    \"sdk\": {\r\n        \"rollForward\": \"major\" // why\r\n    }\r\n}\r\n",
                "\u{feff}{\r\n    \"sdk\": {\r\n        \"version\": \"9.0.1\",\r\n        \"rollForward\": \"major\" // why\r\n    }\r\n}\r\n",
            ),
            (
                "{\"sdk\": {\"rollForward\": \"major\"}}",
                "{\"sdk\": { \"version\": \"9.0.1\",\"rollForward\": \"major\"}}",
            ),
            ("{\n  \"sdk\": {}\n}\n", "{\n  \"sdk\": {\n    \"version\": \"9.0.1\"\n  }\n}\n"),
            ("{\n  \"sdk\": null\n}\n", "{\n  \"sdk\": { \"version\": \"9.0.1\" }\n}\n"),
            (
                "{\n\t\"test\": { \"runner\": \"Microsoft.Testing.Platform\" }\n}\n",
                "{\n\t\"sdk\": {\n\t\t\"version\": \"9.0.1\"\n\t},\n\t\"test\": { \"runner\": \"Microsoft.Testing.Platform\" }\n}\n",
            ),
        ] {
            let pinned = pin_version(before, "9.0.1").unwrap();
            assert_eq!(pinned, after, "from {before:?}");
            assert_eq!(parse(&pinned).unwrap()["sdk"]["version"], "9.0.1");
        }
    }

    #[test]
    fn a_global_json_dotnet_cannot_read_is_reported_and_not_overwritten() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("global.json");
        for broken in ["{ bad", "{\"sdk\": {\"version\": \"8.0.100\",},}", "[]"] {
            std::fs::write(&file, broken).unwrap();
            assert!(global_json(tmp.path()).unwrap().error.is_some(), "{broken}");
            assert!(pin(tmp.path(), "9.0.1").is_err(), "{broken}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);
        }
    }

    #[test]
    fn the_nearest_global_json_applies_and_no_dotnet_is_not_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("repo/app");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(tmp.path().join("repo/global.json"), "{\"sdk\": {\"version\": \"8.0.100\"}}").unwrap();
        let status = status_with(&project, None);
        assert!(!status.found && status.sdks.is_empty() && status.effective.is_none());
        let file = status.global_json.unwrap();
        assert_eq!((file.in_project, file.version.as_deref()), (false, Some("8.0.100")));
        std::fs::write(project.join("global.json"), "{\"sdk\": {\"rollForward\": \"latestMajor\"}}").unwrap();
        let file = global_json(&project).unwrap();
        assert_eq!((file.in_project, file.version, file.roll_forward.as_deref()), (true, None, Some("latestMajor")));
    }

    /// The real CLI; with `CI` set a missing `dotnet` fails the test instead of skipping it.
    #[test]
    fn real_dotnet_resolves_what_the_status_reports() {
        let Some(dotnet) = crate::exec::which("dotnet") else {
            assert!(std::env::var_os("CI").is_none(), "dotnet is not on PATH");
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let parent = dunce::canonicalize(tmp.path()).unwrap();
        let project = parent.join("app");
        std::fs::create_dir(&project).unwrap();
        let read = || status_with(&project, Some(&dotnet));
        let write = |dir: &Path, text: &str| std::fs::write(dir.join("global.json"), text).unwrap();

        let plain = read();
        let newest = plain.sdks[0].version.clone().unwrap();
        assert!(plain.global_json.is_none());
        assert!(plain.sdks.iter().any(|sdk| sdk.version == plain.effective));

        // A pinned version nothing satisfies, from a parent folder, with comments and a BOM.
        write(&parent, "\u{feff}// pinned\n{\"sdk\": {\"version\": \"1.0.100\"}}");
        let missing = read();
        assert_eq!(missing.effective, None);
        assert!(!missing.sdks.is_empty());
        assert!(!missing.global_json.unwrap().in_project);

        // Pinning writes the project's own file, which then wins.
        pin(&project, &newest).unwrap();
        let pinned = read();
        assert_eq!(pinned.effective.as_deref(), Some(newest.as_str()));
        assert!(pinned.global_json.unwrap().in_project);
        assert!(std::fs::read_to_string(parent.join("global.json")).unwrap().contains("1.0.100"));

        for (roll_forward, resolves) in [("disable", false), ("patch", false), ("major", true), ("latestMajor", true)] {
            write(&project, &format!("{{\"sdk\": {{\"version\": \"1.0.100\", \"rollForward\": \"{roll_forward}\"}}}}"));
            assert_eq!(read().effective.is_some(), resolves, "{roll_forward}");
        }

        // `dotnet` ignores a file with a trailing comma, which is what the status says.
        write(&project, "{\"sdk\": {\"version\": \"1.0.100\"},}");
        let ignored = read();
        assert!(ignored.global_json.unwrap().error.is_some());
        assert!(ignored.effective.is_some());

        // A second SDK root (`sdk.paths`, .NET 10 and newer).
        let local = project.join(".dotnet/sdk/99.0.100");
        std::fs::create_dir_all(&local).unwrap();
        std::fs::write(local.join("dotnet.dll"), "").unwrap();
        write(&project, "{\"sdk\": {\"paths\": [\".dotnet\", \"$host$\"]}}");
        let sdks = read().sdks;
        assert_eq!(sdks[0].version.as_deref(), Some("99.0.100"));
        assert!(sdks.len() > 1);
    }
}
