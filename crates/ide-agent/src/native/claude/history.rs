//! Claude Code's session transcripts (`<config>/projects/<escaped cwd>/<id>.jsonl`): the
//! conversation of a session, where to cut it to drop turns, and its title.
//!
//! A transcript is a tree: every entry names its parent (`parentUuid`), and resuming at an
//! earlier entry (`--resume-session-at`) starts a branch there. The conversation is the
//! path from the newest leaf to the root.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// The last group of the uuid of a message sent into a running turn (a steer), so a
/// transcript tells them from the messages that started turns.
pub(super) const STEER_MARK: &str = "57ee";

/// The transcript of session `id` started in `cwd`.
pub(super) fn transcript(config_dir: &Path, cwd: &Path, id: &str) -> PathBuf {
    let projects = config_dir.join("projects");
    let direct = projects.join(escape(cwd)).join(format!("{id}.jsonl"));
    if direct.exists() {
        return direct;
    }
    // Long paths are shortened; the session id is unique anyway.
    std::fs::read_dir(&projects)
        .into_iter()
        .flatten()
        .flatten()
        .map(|d| d.path().join(format!("{id}.jsonl")))
        .find(|p| p.exists())
        .unwrap_or(direct)
}

/// Brings session `id` into `config_dir` when it is missing there but another Claude Code
/// configuration directory beside it (`~/.claude`, `~/.claude-work`...) has it: switching
/// `CLAUDE_CONFIG_DIR` (another account) would otherwise lose every earlier conversation.
/// Copies the transcript and its folder (subagents, tool results) under the same project
/// directory name. Returns whether the session is in `config_dir` now.
pub(super) fn adopt(config_dir: &Path, cwd: &Path, id: &str) -> bool {
    if transcript(config_dir, cwd, id).exists() {
        return true;
    }
    let file = format!("{id}.jsonl");
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let mut homes: Vec<PathBuf> = config_dir
        .parent()
        .into_iter()
        .chain(home.as_deref())
        .flat_map(|dir| std::fs::read_dir(dir).into_iter().flatten().flatten())
        .filter(|d| d.file_name().to_string_lossy().starts_with(".claude"))
        .map(|d| d.path())
        .filter(|p| p != config_dir && p.join("projects").is_dir())
        .collect();
    homes.sort();
    homes.dedup();
    let found = homes.iter().find_map(|other| {
        let projects = other.join("projects");
        let direct = projects.join(escape(cwd));
        std::iter::once(direct.clone())
            .chain(std::fs::read_dir(&projects).into_iter().flatten().flatten().map(|d| d.path()))
            .find(|dir| dir.join(&file).is_file())
    });
    let Some(source) = found else { return false };
    let Some(name) = source.file_name() else { return false };
    let target = config_dir.join("projects").join(name);
    let copied = std::fs::create_dir_all(&target)
        .and_then(|()| copy_tree(&source.join(id), &target.join(id)))
        .and_then(|()| std::fs::copy(source.join(&file), target.join(&file)).map(drop));
    match copied {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!("claude session {id}: copying it from {}: {e}", source.display());
            false
        }
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let dest = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &dest)?;
        } else if !dest.exists() {
            std::fs::copy(entry.path(), dest)?;
        }
    }
    Ok(())
}

/// The project directory name Claude Code uses for `cwd`.
pub(crate) fn escape(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

pub(crate) fn read(path: &Path) -> std::io::Result<Vec<Value>> {
    let text = std::fs::read_to_string(path)?;
    Ok(text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect())
}

/// The `[input, cached, output]` tokens the transcript at `path` says the session has used. Claude
/// Code (2.1.277 and later) writes them when it ends by itself, as in a terminal, and a process
/// that resumes the session counts on from the last ones. A killed process writes none.
pub(super) fn saved_tokens(path: &Path) -> Option<[u64; 3]> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines().rev().filter(|l| l.contains("cost-state"));
    let saved = lines.find_map(|l| serde_json::from_str::<Value>(l).ok().filter(|e| kind(e) == "cost-state"))?;
    Some(super::translate::model_tokens(saved.get("modelUsage")?.as_object()?))
}

fn uuid(e: &Value) -> Option<&str> {
    e.get("uuid").and_then(Value::as_str)
}

fn parent(e: &Value) -> Option<&str> {
    e.get("parentUuid").and_then(Value::as_str)
}

fn kind(e: &Value) -> &str {
    e.get("type").and_then(Value::as_str).unwrap_or_default()
}

fn in_chain(e: &Value) -> bool {
    uuid(e).is_some()
        && matches!(kind(e), "user" | "assistant" | "system" | "attachment")
        && e.get("isSidechain").and_then(Value::as_bool) != Some(true)
}

/// The conversation: the entries from the root to `upto` (default: the newest leaf), with
/// tool results that branched off it put back after their calls.
pub(super) fn chain<'a>(entries: &'a [Value], upto: Option<&str>) -> Vec<&'a Value> {
    let by_id: HashMap<&str, &Value> =
        entries.iter().filter(|e| in_chain(e)).filter_map(|e| Some((uuid(e)?, e))).collect();
    let leaf = match upto {
        Some(u) => by_id.get(u).copied(),
        None => {
            let parents: HashSet<&str> = entries.iter().filter(|e| in_chain(e)).filter_map(parent).collect();
            entries.iter().rev().filter(|e| in_chain(e)).find(|e| !parents.contains(uuid(e).unwrap_or_default()))
        }
    };
    let mut path = Vec::new();
    let mut seen = HashSet::new();
    let mut at = leaf;
    while let Some(e) = at {
        if !seen.insert(uuid(e).unwrap_or_default()) {
            break;
        }
        path.push(e);
        at = parent(e).and_then(|p| by_id.get(p).copied());
    }
    path.reverse();
    // Results of parallel tool calls can hang off another branch of the same message.
    let answered: HashSet<&str> = path.iter().flat_map(|e| block_ids(e, "tool_result", "tool_use_id")).collect();
    let mut out = Vec::with_capacity(path.len());
    for e in path {
        out.push(e);
        for call in block_ids(e, "tool_use", "id") {
            if answered.contains(call) {
                continue;
            }
            if let Some(r) = entries.iter().find(|r| {
                kind(r) == "user" && in_chain(r) && block_ids(r, "tool_result", "tool_use_id").any(|id| id == call)
            }) {
                out.push(r);
            }
        }
    }
    out
}

fn block_ids<'a>(e: &'a Value, ty: &'a str, key: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    e.pointer("/message/content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(move |b| b.get("type").and_then(Value::as_str) == Some(ty))
        .filter_map(move |b| b.get(key).and_then(Value::as_str))
}

/// Whether `e` is a message that started a turn: the user's own, not a tool result, a
/// steer, or text Claude Code added (a compaction's summary among it).
pub(crate) fn is_turn_start(e: &Value) -> bool {
    let flag = |key: &str| e.get(key).and_then(Value::as_bool) == Some(true);
    if kind(e) != "user" || flag("isMeta") || flag("isCompactSummary") {
        return false;
    }
    if uuid(e).is_some_and(|u| u.ends_with(STEER_MARK)) {
        return false;
    }
    if e.pointer("/origin/kind").and_then(Value::as_str).is_some_and(|k| k != "human") {
        return false;
    }
    match e.pointer("/message/content") {
        Some(Value::String(s)) => !s.starts_with("<local-command") && !s.starts_with("[Request interrupted"),
        Some(Value::Array(blocks)) => {
            !blocks.is_empty()
                && blocks.iter().all(|b| b.get("type").and_then(Value::as_str) != Some("tool_result"))
                && !blocks.iter().any(|b| {
                    b.get("text").and_then(Value::as_str).is_some_and(|t| t.starts_with("[Request interrupted"))
                })
        }
        _ => false,
    }
}

/// Where to resume `chain` to drop its last `turns` turns: the entry before the first
/// dropped turn's message. `Ok(None)`: nothing is left.
pub(super) fn cut(chain: &[&Value], turns: usize) -> Result<Option<String>, String> {
    if turns == 0 {
        return Ok(chain.last().and_then(|e| uuid(e)).map(str::to_owned));
    }
    let starts: Vec<&Value> = chain.iter().copied().filter(|e| is_turn_start(e)).collect();
    if turns > starts.len() {
        return Err(format!("the session has only {} turns", starts.len()));
    }
    let first_dropped = starts[starts.len() - turns];
    Ok(parent(first_dropped).map(str::to_owned))
}

/// Where to fork `chain` to keep only its first `turns` turns: the entry the last kept
/// turn ends with, as [`cut`] reports it. `None` when the chain has fewer turns.
pub(super) fn keep(chain: &[&Value], turns: usize) -> Option<Option<String>> {
    let total = chain.iter().filter(|e| is_turn_start(e)).count();
    if turns > total {
        return None;
    }
    // A turn that runs now is in the chain up to where it got: it is dropped like any other.
    cut(chain, total - turns).ok()
}

/// The newest title Claude Code gave the session.
pub(crate) fn title(entries: &[Value]) -> Option<String> {
    entries
        .iter()
        .rev()
        .find(|e| kind(e) == "ai-title" || kind(e) == "custom-title")
        .and_then(|e| e.get("aiTitle").or_else(|| e.get("customTitle")).and_then(Value::as_str))
        .map(str::to_owned)
}

/// Claude Code titles a session from the last 1000 characters of its text.
const TITLE_SOURCE_CHARS: usize = 1000;
/// Below this Claude Code gives no title without asking the model.
const TITLE_SOURCE_MIN_CHARS: usize = 10;

/// The conversation's own text to title the session after: the prompts and the replies,
/// without the files attached to the prompts. `None` while there is too little.
pub(super) fn title_source(entries: &[Value]) -> Option<String> {
    let mut text = String::new();
    for e in chain(entries, None) {
        if !(is_turn_start(e) || kind(e) == "assistant") {
            continue;
        }
        let blocks = match e.pointer("/message/content") {
            Some(Value::String(s)) => vec![s.as_str()],
            Some(Value::Array(blocks)) => blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .filter(|t| !t.starts_with("\n<context ref="))
                .collect(),
            _ => Vec::new(),
        };
        for block in blocks {
            text.push_str(block);
            text.push('\n');
        }
    }
    let text = text.trim();
    let len = text.chars().count();
    if len < TITLE_SOURCE_MIN_CHARS {
        return None;
    }
    Some(text.chars().skip(len.saturating_sub(TITLE_SOURCE_CHARS)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(id: &str, parent: Option<&str>, text: &str) -> Value {
        json!({"type": "user", "uuid": id, "parentUuid": parent, "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
    }

    fn assistant(id: &str, parent: &str, content: Value) -> Value {
        json!({"type": "assistant", "uuid": id, "parentUuid": parent, "message": {"role": "assistant", "content": content}})
    }

    #[test]
    fn the_last_saved_totals_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s1.jsonl");
        let saved = |lines: &[Value]| {
            std::fs::write(&path, lines.iter().map(|l| format!("{l}\n")).collect::<String>()).unwrap();
            saved_tokens(&path)
        };
        let totals = |input: u32| {
            json!({"type": "cost-state", "sessionId": "s1", "totalCostUSD": 1.5, "modelUsage": {
                "a": {"inputTokens": input, "cacheReadInputTokens": 20, "cacheCreationInputTokens": 3, "outputTokens": 7},
                "b": {"inputTokens": 1, "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0, "outputTokens": 2}}})
        };

        assert_eq!(saved_tokens(&path), None, "no transcript");
        assert_eq!(saved(&[user("u1", None, "what does cost-state mean?")]), None);
        // A message about it, sent later, is not one.
        let lines = [totals(100), totals(500), user("u1", None, "what does cost-state mean?")];
        assert_eq!(saved(&lines), Some([524, 20, 9]));
    }

    #[test]
    fn a_session_from_another_config_dir_is_copied_in() {
        let root = tempfile::tempdir().unwrap();
        let (old, new) = (root.path().join(".claude-2"), root.path().join(".claude-3"));
        let cwd = Path::new("/work/app");
        let project = old.join("projects").join(escape(cwd));
        std::fs::create_dir_all(project.join("s1/subagents")).unwrap();
        std::fs::write(project.join("s1.jsonl"), "{}\n").unwrap();
        std::fs::write(project.join("s1/subagents/a.jsonl"), "{}\n").unwrap();
        std::fs::create_dir_all(new.join("projects")).unwrap();

        assert!(!adopt(&new, cwd, "missing"));
        assert!(adopt(&new, cwd, "s1"));
        let copied = new.join("projects").join(escape(cwd));
        assert_eq!(transcript(&new, cwd, "s1"), copied.join("s1.jsonl"));
        assert!(copied.join("s1/subagents/a.jsonl").is_file());
        assert!(project.join("s1.jsonl").is_file(), "the original stays");
        assert!(adopt(&new, cwd, "s1"));
    }

    #[test]
    fn the_newest_branch_is_the_conversation() {
        let entries = vec![
            json!({"type": "attachment", "uuid": "h", "parentUuid": null}),
            user("u1", Some("h"), "one"),
            assistant("a1", "u1", json!([{"type": "text", "text": "ok"}])),
            user("u2", Some("a1"), "two"),
            assistant("a2", "u2", json!([{"type": "text", "text": "ok"}])),
            json!({"type": "ai-title", "aiTitle": "Words"}),
            // Resumed at a1: a new branch.
            user("u3", Some("a1"), "three"),
            assistant("a3", "u3", json!([{"type": "text", "text": "ok"}])),
        ];
        let ids = |c: Vec<&Value>| c.iter().map(|e| e["uuid"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        assert_eq!(ids(chain(&entries, None)), ["h", "u1", "a1", "u3", "a3"]);
        assert_eq!(ids(chain(&entries, Some("u2"))), ["h", "u1", "a1", "u2"]);
        let c = chain(&entries, None);
        assert_eq!(cut(&c, 1), Ok(Some("a1".into())));
        assert_eq!(cut(&c, 2), Ok(Some("h".into())));
        assert!(cut(&c, 3).is_err());
        assert_eq!(cut(&c, 0), Ok(Some("a3".into())));
        assert_eq!(title(&entries).as_deref(), Some("Words"));
    }

    #[test]
    fn steers_tool_results_and_interruptions_start_no_turn() {
        let steer = format!("aaaaaaaa-0000-4000-8000-00000000{STEER_MARK}");
        let entries = vec![
            user("u1", None, "go"),
            assistant(
                "a1",
                "u1",
                json!([{"type": "tool_use", "id": "t1", "name": "Bash", "input": {}},
                {"type": "tool_use", "id": "t2", "name": "Bash", "input": {}}]),
            ),
            json!({"type": "user", "uuid": "r1", "parentUuid": "a1", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1"}]}}),
            // The second result on a branch of its own.
            json!({"type": "user", "uuid": "r2", "parentUuid": "a1", "message": {"content": [{"type": "tool_result", "tool_use_id": "t2"}]}}),
            user(&steer, Some("r1"), "also this"),
            user("i", Some(&steer), "[Request interrupted by user]"),
        ];
        let c = chain(&entries, None);
        let ids: Vec<&str> = c.iter().map(|e| e["uuid"].as_str().unwrap()).collect();
        assert_eq!(ids, ["u1", "a1", "r2", "r1", steer.as_str(), "i"]);
        assert_eq!(c.iter().filter(|e| is_turn_start(e)).count(), 1);
        assert_eq!(cut(&c, 1), Ok(None));
    }

    #[test]
    fn a_compaction_summary_starts_no_turn() {
        let entries = vec![
            user("u0", None, "before"),
            json!({"type": "system", "subtype": "compact_boundary", "uuid": "b1", "parentUuid": null, "logicalParentUuid": "u0"}),
            json!({"type": "user", "uuid": "s1", "parentUuid": "b1", "isCompactSummary": true, "isVisibleInTranscriptOnly": true,
                "message": {"role": "user", "content": "This session is being continued from a previous conversation."}}),
            user("u1", Some("s1"), "one"),
            assistant("a1", "u1", json!([{"type": "text", "text": "first"}])),
            user("u2", Some("a1"), "two"),
            assistant("a2", "u2", json!([{"type": "text", "text": "second"}])),
        ];
        let c = chain(&entries, None);
        assert_eq!(c[1]["uuid"], "s1", "the summary stays in the conversation");
        assert_eq!(keep(&c, 1), Some(Some("a1".into())));
        assert_eq!(keep(&c, 3), None);
        assert_eq!(cut(&c, 2), Ok(Some("s1".into())));
        assert!(cut(&c, 3).is_err(), "never drops the summary");
        assert_eq!(title_source(&entries).as_deref(), Some("one\nfirst\ntwo\nsecond"));
    }

    #[test]
    fn titles_come_from_prompts_and_replies() {
        let mut prompt = user("u1", None, "Fix the login form");
        prompt["message"]["content"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type": "text", "text": "\n<context ref=\"file:///p/a.rs\">\nfn a() {}\n</context>"}));
        let entries = vec![
            prompt,
            assistant(
                "a1",
                "u1",
                json!([{"type": "thinking", "thinking": "hm"}, {"type": "text", "text": "Done."},
                    {"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}]),
            ),
            json!({"type": "user", "uuid": "r1", "parentUuid": "a1", "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "out"}]}}),
        ];
        assert_eq!(title_source(&entries).as_deref(), Some("Fix the login form\nDone."));
        assert_eq!(title_source(&[user("u1", None, "hi")]), None);
        let long = "x".repeat(TITLE_SOURCE_CHARS + 5);
        assert_eq!(title_source(&[user("u1", None, &long)]).map(|t| t.chars().count()), Some(TITLE_SOURCE_CHARS));
    }

    #[test]
    fn project_directory_names() {
        assert_eq!(escape(Path::new("/private/tmp/a.b/c_d")), "-private-tmp-a-b-c-d");
    }
}
