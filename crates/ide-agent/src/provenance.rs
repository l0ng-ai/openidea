//! AI provenance: which agents changed which files in a session, and in which turns, saved next to
//! each other as Markdown (for people) and JSON (for tools).

use crate::model::{AgentEntry, AgentTask, Isolation};
use crate::observability::{
    ObservabilityCatalog, ObservabilityScope, TaskObservabilitySnapshot, build_session_report, provider_at,
};
use serde::Serialize;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// Identifies the JSON layout; bump the version when a field changes meaning or is removed.
pub const PROVENANCE_FORMAT: &str = "openidea.ai-provenance/1";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceRecord {
    pub format: &'static str,
    pub generator: ProvenanceGenerator,
    pub generated_ms: f64,
    pub task: ProvenanceTask,
    pub turns: Vec<ProvenanceTurn>,
    /// Files changed by completed tool calls, sorted by path.
    pub changes: Vec<ProvenanceChange>,
    /// Subagents that changed files: id and title.
    pub subagents: Vec<ProvenanceSubagent>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceGenerator {
    pub name: &'static str,
    pub version: &'static str,
}

/// Paths and prompts are kept short on purpose: the file often lives in the repository, so it
/// holds no absolute paths (they name the user's home folder) and only the first line of each prompt.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceTask {
    pub id: String,
    pub title: String,
    /// Whether the agent worked in its own worktree or in the project folder.
    pub isolation: Isolation,
    pub branch: Option<String>,
    pub base: Option<String>,
    pub base_commit: Option<String>,
    pub created_ms: f64,
    pub updated_ms: f64,
    /// Agent providers in the order they worked on the task; the last is the current one.
    pub agents: Vec<String>,
    /// The model the task runs on now. Earlier turns may have used another one.
    pub current_model: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceTurn {
    /// 1-based.
    pub index: u32,
    pub agent: String,
    /// First line of the prompt, shortened.
    pub prompt: String,
    pub started_ms: Option<f64>,
    pub ended_ms: Option<f64>,
    pub added_lines: u32,
    pub removed_lines: u32,
    /// Files the turn changed, as in [`ProvenanceChange::path`].
    pub files: Vec<String>,
    /// The agent's requests for permission in this turn and how the user answered them.
    pub approvals: ProvenanceApprovals,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceApprovals {
    pub asked: u32,
    pub allowed: u32,
    pub rejected: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceChange {
    /// Relative to the task's working directory; outside it, absolute with the home folder as `~`.
    pub path: String,
    pub added: u32,
    pub removed: u32,
    /// Completed tool calls that changed the file.
    pub edits: u32,
    pub turns: Vec<u32>,
    /// Agent providers that changed it, in order of their first change.
    pub providers: Vec<String>,
    pub subagent_ids: Vec<String>,
    /// Some changes were seen in the working copy without an edit reporting them (a shell
    /// command, a generator…), so they're known per turn rather than per tool call.
    pub outside_edit: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenanceSubagent {
    pub id: String,
    pub title: String,
}

/// `home` is the user's home folder, written as `~` in paths outside the working directory.
pub fn provenance_record(
    snapshot: &TaskObservabilitySnapshot,
    home: Option<&Path>,
    generated_ms: f64,
) -> ProvenanceRecord {
    let task = &snapshot.task;
    // File changes don't depend on the attached assets, so an empty catalog is enough.
    let report = build_session_report(snapshot, &ObservabilityCatalog::default(), ObservabilityScope::Session);
    let mut turn_agents: Vec<&str> = Vec::new();
    let mut approvals: Vec<ProvenanceApprovals> = Vec::new();
    for (idx, entry) in snapshot.entries.iter().enumerate() {
        match entry {
            AgentEntry::User { steered: false, .. } => {
                turn_agents.push(provider_at(task, idx));
                approvals.push(ProvenanceApprovals::default());
            }
            AgentEntry::Permission { options, chosen, questions, form, .. }
                if questions.is_empty() && form.is_none() =>
            {
                let Some(turn) = approvals.last_mut() else { continue };
                turn.asked += 1;
                let kind =
                    chosen.as_deref().and_then(|c| options.iter().find(|o| o.name == c)).map(|o| o.kind.as_str());
                match kind {
                    Some(k) if k.starts_with("allow") => turn.allowed += 1,
                    Some(k) if k.starts_with("reject") => turn.rejected += 1,
                    _ => {}
                }
            }
            _ => {}
        }
    }
    let shown = |path: &str| match home.and_then(|h| Path::new(path).strip_prefix(h).ok()) {
        Some(rest) => format!("~/{}", rest.to_string_lossy().replace('\\', "/")),
        None => path.to_owned(),
    };
    let turns = report
        .turns
        .iter()
        .map(|t| ProvenanceTurn {
            index: t.turn_index,
            agent: turn_agents
                .get(t.turn_index.saturating_sub(1) as usize)
                .copied()
                .unwrap_or(&task.provider)
                .to_owned(),
            prompt: t.prompt_preview.clone(),
            started_ms: t.started_ms,
            ended_ms: t.ended_ms,
            added_lines: t.added_lines,
            removed_lines: t.removed_lines,
            files: report
                .changes
                .iter()
                .filter(|c| c.turns.contains(&t.turn_index))
                .map(|c| shown(&c.display_path))
                .collect(),
            approvals: approvals.get(t.turn_index.saturating_sub(1) as usize).copied().unwrap_or_default(),
        })
        .collect();
    let subagents = report
        .subagents
        .iter()
        .filter(|s| report.changes.iter().any(|c| c.subagent_ids.contains(&s.id)))
        .map(|s| ProvenanceSubagent { id: s.id.clone(), title: s.title.clone() })
        .collect();
    let mut agents: Vec<String> = task.previous_agents.iter().map(|s| s.provider.clone()).collect();
    agents.push(task.provider.clone());
    agents.dedup();
    ProvenanceRecord {
        format: PROVENANCE_FORMAT,
        generator: ProvenanceGenerator { name: "OpenIDEA", version: env!("CARGO_PKG_VERSION") },
        generated_ms,
        task: ProvenanceTask {
            id: task.id.clone(),
            title: task.title.clone(),
            isolation: task.isolation,
            branch: task.branch.clone(),
            base: task.base.clone(),
            base_commit: task.base_commit.clone(),
            created_ms: task.created_ms,
            updated_ms: task.updated_ms,
            agents,
            current_model: task.model.clone(),
        },
        turns,
        changes: report
            .changes
            .into_iter()
            .map(|c| ProvenanceChange {
                path: shown(&c.display_path),
                added: c.added,
                removed: c.removed,
                edits: c.edits,
                turns: c.turns,
                providers: c.providers,
                subagent_ids: c.subagent_ids,
                outside_edit: c.outside_edit,
            })
            .collect(),
        subagents,
    }
}

/// File name without extension: the task's creation date and id, so it stays the same when the
/// task is renamed and every save of a session replaces the previous one.
pub fn provenance_file_stem(task: &AgentTask) -> String {
    let id: String = task.id.chars().filter(char::is_ascii_alphanumeric).take(12).collect();
    format!("{}-{}", local_time(task.created_ms, "%Y-%m-%d"), if id.is_empty() { "task" } else { &id })
}

/// Writes `<stem>.md` and `<stem>.json` into `dir` (created when missing); returns both paths.
pub fn write_provenance(dir: &Path, task: &AgentTask, record: &ProvenanceRecord) -> std::io::Result<[PathBuf; 2]> {
    std::fs::create_dir_all(dir)?;
    let stem = provenance_file_stem(task);
    let md = dir.join(format!("{stem}.md"));
    let json = dir.join(format!("{stem}.json"));
    write_atomic(&md, render_provenance_markdown(record).as_bytes())?;
    let mut body = serde_json::to_vec_pretty(record).map_err(std::io::Error::other)?;
    body.push(b'\n');
    write_atomic(&json, &body)?;
    Ok([md, json])
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.tmp"));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

pub fn render_provenance_markdown(record: &ProvenanceRecord) -> String {
    let task = &record.task;
    let mut out = String::new();
    let _ = writeln!(out, "# AI provenance: {}\n", inline(&task.title));
    out.push_str("| | |\n|---|---|\n");
    let _ = writeln!(out, "| Task | `{}` |", code(&task.id));
    let _ = writeln!(out, "| Agents | {} |", inline(&task.agents.join(" → ")));
    if let Some(model) = &task.current_model {
        let _ = writeln!(out, "| Current model | {} |", inline(model));
    }
    if let Some(branch) = &task.branch {
        let from = match (&task.base, &task.base_commit) {
            (Some(base), Some(commit)) => format!(" (from {} at `{}`)", inline(base), code(commit)),
            (Some(base), None) => format!(" (from {})", inline(base)),
            (None, Some(commit)) => format!(" (from `{}`)", code(commit)),
            (None, None) => String::new(),
        };
        let _ = writeln!(out, "| Branch | {}{from} |", inline(branch));
    }
    let isolation = match task.isolation {
        Isolation::Worktree => "Own worktree",
        _ => "Project folder",
    };
    let _ = writeln!(out, "| Worked in | {isolation} |");
    let _ = writeln!(out, "| Started | {} |", local_time(task.created_ms, DATE_TIME));
    let _ = writeln!(
        out,
        "| Saved | {} by {} {} |",
        local_time(record.generated_ms, DATE_TIME),
        record.generator.name,
        record.generator.version
    );

    let subagent_title =
        |id: &str| record.subagents.iter().find(|s| s.id == id).map_or_else(|| id.to_owned(), |s| s.title.clone());
    out.push_str("\n## Changed files\n\n");
    if record.changes.is_empty() {
        out.push_str("The agents haven't changed any files.\n");
    } else {
        out.push_str("| File | Lines | Turns | Changed by |\n|---|---:|---|---|\n");
        for c in &record.changes {
            let mut by: Vec<String> = c.providers.iter().map(|p| inline(p)).collect();
            by.extend(c.subagent_ids.iter().map(|id| format!("subagent “{}”", inline(&subagent_title(id)))));
            let turns: Vec<String> = c.turns.iter().map(u32::to_string).collect();
            let _ = writeln!(
                out,
                "| `{}`{} | +{} −{} | {} | {} |",
                code(&c.path),
                if c.outside_edit { " †" } else { "" },
                c.added,
                c.removed,
                turns.join(", "),
                by.join(", ")
            );
        }
    }
    out.push_str(
        "\nLists the agents' completed edits and the files that changed in the working copy during their turns.",
    );
    if record.changes.iter().any(|c| c.outside_edit) {
        out.push_str(" † Changed outside an edit, for example by a shell command: known per turn, not per tool call.");
    }
    out.push('\n');

    if !record.turns.is_empty() {
        out.push_str("\n## Turns\n");
        for t in &record.turns {
            let _ = writeln!(out, "\n### Turn {} · {}\n", t.index, inline(&t.agent));
            if !t.prompt.is_empty() {
                let _ = writeln!(out, "> {}\n", inline(&t.prompt));
            }
            let mut when = t.started_ms.map(|ms| local_time(ms, DATE_TIME)).unwrap_or_default();
            if let Some(end) = t.ended_ms {
                let _ = write!(when, " – {}", local_time(end, "%H:%M"));
            }
            let _ = write!(out, "{} · +{} −{}", when.trim(), t.added_lines, t.removed_lines);
            let a = t.approvals;
            if a.asked > 0 {
                let _ = write!(out, " · approvals: {} asked, {} allowed, {} rejected", a.asked, a.allowed, a.rejected);
            }
            out.push('\n');
            for f in &t.files {
                let _ = writeln!(out, "- `{}`", code(f));
            }
        }
    }
    out
}

const DATE_TIME: &str = "%Y-%m-%d %H:%M (UTC%:z)";

fn local_time(ms: f64, format: &str) -> String {
    jiff::Timestamp::from_millisecond(ms.round() as i64)
        .map(|ts| ts.to_zoned(jiff::tz::TimeZone::system()).strftime(format).to_string())
        .unwrap_or_default()
}

/// Text inside a Markdown table cell or heading: one line, no column breaks.
fn inline(text: &str) -> String {
    text.replace(['\r', '\n'], " ").replace('|', "\\|")
}

/// Text inside a code span in a table cell.
fn code(text: &str) -> String {
    inline(text).replace('`', "'")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AgentPermissionOption, AgentSegment, AgentToolDiff, AgentToolStatus};
    use ide_core::IpcPath;

    fn user(text: &str, sent: f64) -> AgentEntry {
        AgentEntry::User {
            text: text.into(),
            attachments: Vec::new(),
            images: Vec::new(),
            sent_ms: Some(sent),
            done_ms: Some(sent + 1_000.0),
            steered: false,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
        }
    }

    fn edit(path: &str, added: u32, at: f64) -> AgentEntry {
        AgentEntry::Tool {
            id: format!("edit-{at}"),
            title: "Edit".into(),
            kind: "edit".into(),
            status: AgentToolStatus::Completed,
            locations: Vec::new(),
            images: Vec::new(),
            output: None,
            diffs: vec![AgentToolDiff {
                path: IpcPath(PathBuf::from(path)),
                added,
                removed: 1,
                preview: None,
                after_tool_id: None,
            }],
            started_ms: Some(at),
            ended_ms: Some(at + 10.0),
            command: None,
            raw_command: None,
            description: None,
            attribution: None,
        }
    }

    fn snapshot() -> TaskObservabilitySnapshot {
        let mut add_test = user("Add a test", 5_000.0);
        if let AgentEntry::User { turn_diffs, .. } = &mut add_test {
            // `cargo test` rewrote the lockfile without an edit event.
            turn_diffs.push(AgentToolDiff {
                path: IpcPath(PathBuf::from("/repo/Cargo.lock")),
                added: 2,
                removed: 2,
                preview: None,
                after_tool_id: None,
            });
        }
        let mut task = crate::observability::tests::sample_task("abc123def4567890", "claude");
        task.title = "Fix | the probe".into();
        task.cwd = IpcPath(PathBuf::from("/repo"));
        task.model = Some("claude-sonnet-4.6".into());
        task.previous_agents = Box::new(vec![AgentSegment { provider: "codex".into(), end_entry: 2 }]);
        TaskObservabilitySnapshot {
            task,
            entries: vec![
                user("Harden the probe\nwith details", 1_000.0),
                edit("/repo/src/probe.rs", 5, 1_100.0),
                add_test,
                AgentEntry::Permission {
                    id: 1,
                    title: "Edit tests/probe.rs".into(),
                    command: None,
                    options: vec![
                        AgentPermissionOption { id: "a".into(), name: "Allow".into(), kind: "allow_once".into() },
                        AgentPermissionOption { id: "r".into(), name: "Reject".into(), kind: "reject_once".into() },
                    ],
                    questions: Vec::new(),
                    form: None,
                    url_elicitation: None,
                    chosen: Some("Allow".into()),
                },
                edit("/repo/tests/probe.rs", 9, 5_100.0),
                edit("/home/dev/.config/tool.toml", 1, 5_200.0),
            ],
            subagents: Vec::new(),
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        }
    }

    #[test]
    fn records_each_turns_agent_and_files() {
        let record = provenance_record(&snapshot(), Some(Path::new("/home/dev")), 9_000.0);
        assert_eq!(record.format, PROVENANCE_FORMAT);
        assert_eq!(record.task.agents, ["codex", "claude"]);
        let turns: Vec<(u32, &str, &[String])> =
            record.turns.iter().map(|t| (t.index, t.agent.as_str(), t.files.as_slice())).collect();
        let second = ["~/.config/tool.toml".to_owned(), "Cargo.lock".to_owned(), "tests/probe.rs".to_owned()];
        assert_eq!(turns, [(1, "codex", &["src/probe.rs".to_owned()][..]), (2, "claude", &second[..])]);
        assert_eq!(record.turns[0].approvals, ProvenanceApprovals::default());
        assert_eq!(record.turns[1].approvals, ProvenanceApprovals { asked: 1, allowed: 1, rejected: 0 });
        assert_eq!(record.generator.name, "OpenIDEA");
        assert_eq!(record.turns[0].prompt, "Harden the probe");

        let md = render_provenance_markdown(&record);
        assert!(md.starts_with("# AI provenance: Fix \\| the probe\n"), "{md}");
        assert!(md.contains("| Agents | codex → claude |"));
        assert!(md.contains("| `src/probe.rs` | +5 −1 | 1 | codex |"));
        assert!(md.contains("| `Cargo.lock` † | +2 −2 | 2 | claude |"), "{md}");
        assert!(md.contains("† Changed outside an edit"));
        assert!(record.changes.iter().any(|c| c.path == "Cargo.lock" && c.outside_edit && c.edits == 0));
        assert!(md.contains("### Turn 2 · claude"));
        assert!(md.contains("approvals: 1 asked, 1 allowed, 0 rejected"));
        let json = serde_json::to_string(&record).unwrap();
        assert!(!json.contains("/repo") && !json.contains("/home/dev"), "no absolute paths: {json}");
    }

    #[test]
    fn writes_markdown_and_json_and_replaces_them_on_the_next_save() {
        let dir = tempfile::tempdir().unwrap();
        let snap = snapshot();
        let save = |at| write_provenance(&dir.path().join("nested"), &snap.task, &provenance_record(&snap, None, at));
        let first = save(9_000.0).unwrap();
        let again = save(10_000.0).unwrap();
        assert_eq!(first, again);
        assert!(first[0].file_name().unwrap().to_string_lossy().ends_with("-abc123def456.md"));
        let json: serde_json::Value = serde_json::from_slice(&std::fs::read(&first[1]).unwrap()).unwrap();
        assert_eq!(json["format"], PROVENANCE_FORMAT);
        assert_eq!(json["generatedMs"], 10_000.0);
        let probe = json["changes"].as_array().unwrap().iter().find(|c| c["path"] == "src/probe.rs").unwrap();
        assert_eq!(probe["providers"][0], "codex");
        assert_eq!(std::fs::read_dir(dir.path().join("nested")).unwrap().count(), 2, "no temporary files left");
    }
}
