//! Swarms: a coordinator task splits work among member tasks that talk on one shared,
//! append-only board.
//!
//! Every member is an ordinary task of this project, with its own session and (usually) its own
//! worktree. Members reach the board through three private MCP tools (`swarm`, `post_message`,
//! `read_board`) bound to the calling member session. A member whose
//! turn ended is waiting: it costs nothing until a post @mentions it, and then
//! [`AgentManager::swarm_tick`] sends it a message with the posts it has to read.
//!
//! The board and roster are plain files: `<store>/swarms/<id>/board.jsonl` (one post per line)
//! and `state.json`.
//!
//! A member may run on another machine ([`crate::machines`]): its task and worktree stay here,
//! its agent runs there in a checkout of its branch. Before anyone is woken the commits of
//! members elsewhere come here, and a member elsewhere gets the others' branches before it is
//! woken. Each machine runs at most its Settings › Agents › Swarm number of members at once;
//! the others wait for a free place.

use crate::{AgentConfigChoice, AgentManager, AgentPrompt, AgentStatus, AgentTask, Isolation, NewAgentTask};
use ide_core::settings::{AgentSwarmSettings, SWARM_LOCAL_MACHINE};
use ide_core::{IdeError, IdeResult, IpcPath};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// The most workers a swarm runs (the coordinator not counted).
pub const MAX_WORKERS: usize = 8;
/// How many posts one `read_board` call or wake-up message carries.
const READ_LIMIT: usize = 30;
/// Longest post text kept on the board.
const MAX_POST_CHARS: usize = 20_000;
/// Longest post text quoted in a wake-up message; the rest is a `read_board` away.
const WAKE_POST_CHARS: usize = 2_000;
/// The board's own author: system notices.
pub const SYSTEM_AUTHOR: &str = "openidea";
pub const COORDINATOR: &str = "coordinator";
/// Names a member can't take.
const RESERVED: [&str; 5] = [COORDINATOR, "all", SYSTEM_AUTHOR, "you", "user"];
/// The scheduler's polling interval while a swarm is active.
const TICK: Duration = Duration::from_millis(800);
/// How long a move waits for the member's stopped turn to end.
const MOVE_STOP_WAIT: Duration = Duration::from_secs(15);

/// Which seat a task holds in a swarm.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskSwarm {
    pub swarm_id: String,
    /// The member's name on the board (`coordinator` for the coordinator).
    pub member: String,
}

impl AgentTaskSwarm {
    pub fn is_coordinator(&self) -> bool {
        self.member == COORDINATOR
    }
}

/// Where a worker works.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SwarmWorkspace {
    /// A worktree on a branch of its own: for members who change files.
    #[default]
    Own,
    /// The coordinator's folder: for members who read and review.
    Shared,
    /// A per-task folder for research that does not need project files.
    Scratch,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SwarmState {
    #[default]
    Running,
    /// The user stopped every member; nobody is woken until it is resumed.
    Stopped,
    /// The coordinator posted `[done]`.
    Done,
}

/// A member as `swarm{action:"add"}` asks for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewMember {
    pub name: String,
    /// What it owns (files, a module, a question): one line.
    pub owns: String,
    /// Everything the member knows about its job.
    pub brief: String,
    /// [`crate::AgentProvider::id`]; the adding member's own agent when absent.
    pub provider: Option<String>,
    /// The model's value; the agent's default when absent.
    pub model: Option<String>,
    /// The thinking effort's value (`low`, `high`…); the agent's default when absent.
    pub effort: Option<String>,
    pub workspace: SwarmWorkspace,
    /// Where it runs: [`LOCAL_HANDLE`], a machine's handle, or anywhere with room (`None`).
    pub machine: Option<String>,
}

/// How the coordinator names this computer.
pub const LOCAL_HANDLE: &str = "this-computer";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMember {
    pub name: String,
    /// Its task; `None` only for the coordinator while its task is being created.
    pub task: Option<String>,
    pub provider: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub workspace: SwarmWorkspace,
    #[serde(default)]
    pub owns: String,
    /// The post that carries its brief.
    #[serde(default)]
    pub brief_seq: Option<u32>,
    /// The newest post it has read.
    #[serde(default)]
    pub read_seq: u32,
    /// The board's head when it was last woken: a post wakes it once.
    #[serde(default)]
    pub woken_seq: u32,
    /// Its newest post.
    #[serde(default)]
    pub post_seq: u32,
    /// Taken off the swarm; its task and branch stay.
    #[serde(default)]
    pub removed: bool,
    /// The post that recorded its removal, if removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub removed_seq: Option<u32>,
    /// The member that added it as a helper; `None` for the coordinator's members.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub parent: Option<String>,
    /// Where it was asked to run: [`LOCAL_HANDLE`], a machine's id, or anywhere (`None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub want: Option<String>,
    /// The machine it runs on (its id); `None` for this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub machine: Option<String>,
    /// That machine's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub machine_label: Option<String>,
    /// Waiting for a free place on a machine; it has no task yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub queued: bool,
}

impl SwarmMember {
    /// Whom it reports to: the member that added it, else the coordinator.
    pub fn boss(&self) -> &str {
        self.parent.as_deref().unwrap_or(COORDINATOR)
    }
}

/// A swarm's roster and state, without its posts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSwarm {
    pub id: String,
    pub title: String,
    /// The coordinator's task.
    pub coordinator: String,
    pub project_root: Option<IpcPath>,
    pub state: SwarmState,
    pub created_ms: f64,
    /// The newest post's number.
    pub head: u32,
    /// The coordinator first.
    pub members: Vec<SwarmMember>,
}

impl AgentSwarm {
    fn member(&self, name: &str) -> Option<&SwarmMember> {
        self.members.iter().find(|m| m.name == name)
    }
    fn member_mut(&mut self, name: &str) -> Option<&mut SwarmMember> {
        self.members.iter_mut().find(|m| m.name == name)
    }
    fn workers(&self) -> impl Iterator<Item = &SwarmMember> {
        self.members.iter().filter(|m| m.name != COORDINATOR && !m.removed)
    }
    fn names(&self) -> Vec<String> {
        self.members.iter().filter(|m| !m.removed).map(|m| m.name.clone()).collect()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SwarmWorkState {
    Planned,
    Running,
    InReview,
    Blocked,
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmWorkItem {
    pub id: String,
    pub title: String,
    pub thread: String,
    pub owner: String,
    pub state: SwarmWorkState,
    #[serde(default)]
    pub summary: String,
    pub waiting_on: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmPost {
    pub seq: u32,
    pub author: String,
    pub text: String,
    pub time_ms: f64,
    /// The members it addresses, as written (`all` for `@all`).
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub work_items: Vec<SwarmWorkItem>,
}

fn latest_work(posts: &[SwarmPost]) -> BTreeMap<&str, &SwarmWorkItem> {
    posts.iter().flat_map(|p| &p.work_items).map(|i| (i.id.as_str(), i)).collect()
}

/// A swarm with its posts, for the Swarm view.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSwarmBoard {
    pub swarm: AgentSwarm,
    pub posts: Vec<SwarmPost>,
}

/// What a new task's seat in a swarm brings with it.
pub(crate) struct Seat {
    pub workspace: SwarmWorkspace,
    pub meta: AgentTaskSwarm,
    /// Sent ahead of the first message and not shown in the conversation.
    pub preface: String,
    /// The other machine the agent runs on.
    pub machine: Option<crate::machines::Machine>,
}

// ---------------------------------------------------------------------------------------------
// Mentions and wake rules

/// `@name` tokens in `text`, in order and without repeats: names of members, `all`, or a
/// group (`@tester` for `tester-1`…). A mention needs a non-word character (or nothing)
/// before the `@`, so an e-mail address is none.
pub fn mentions(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' && (i == 0 || !is_name_char(chars[i - 1])) {
            let start = i + 1;
            let mut end = start;
            while end < chars.len() && is_name_char(chars[end]) {
                end += 1;
            }
            // A trailing `-` or `.` ends the sentence, not the name.
            while end > start && matches!(chars[end - 1], '-' | '.') {
                end -= 1;
            }
            if end > start {
                let name: String = chars[start..end].iter().collect::<String>().to_lowercase();
                if !out.contains(&name) {
                    out.push(name);
                }
            }
            i = end.max(start);
        } else {
            i += 1;
        }
    }
    out
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')
}

/// Whether `post` calls on `member`: by name, as `@all`, or through its group
/// (`@tester` reaches `tester-2`).
pub fn addressed_to(post: &SwarmPost, member: &str) -> bool {
    post.mentions.iter().any(|m| m == member || m == "all" || in_group(member, m))
}

fn in_group(member: &str, group: &str) -> bool {
    member
        .strip_prefix(group)
        .and_then(|rest| rest.strip_prefix('-'))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The first post that should wake `member`: by someone else, newer than everything it has read
/// or been woken for, and addressed to it.
pub fn wake_trigger<'a>(member: &SwarmMember, posts: &'a [SwarmPost]) -> Option<&'a SwarmPost> {
    let after = member.read_seq.max(member.woken_seq);
    posts.iter().find(|p| p.seq > after && p.author != member.name && addressed_to(p, &member.name))
}

/// A member name: lowercase letters, digits, `-` and `_`, starting with a letter.
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && name.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && !name.ends_with('-')
        && !RESERVED.contains(&name)
}

// ---------------------------------------------------------------------------------------------
// Text the models see

pub const COORDINATOR_GUIDE: &str = "\
[OpenIDEA swarm] This task coordinates a swarm. The user asked for it: split the work among \
a team of agents that run at the same time, each in its own task, and report back here. You \
have three tools from the `OpenIDEASwarm` MCP server for it: `swarm`, `post_message` and \
`read_board`.

How a swarm works:
- Every member is a separate agent session with a clean context. Everyone shares one \
append-only board. Every post has a number (#7); cite posts by number instead of copying them.
- `@name` in a post wakes that member, `@all` wakes everyone, `@tester` wakes `tester-1`, \
`tester-2`... A member that ends its turn waits for free until someone mentions it. You are \
woken the same way when a post mentions `@coordinator`, and when every member has stopped and \
there are posts you have not read.
- The user talks only to you, in this conversation, and watches the board and the members \
beside it. Pass what the user asks for on to the members it concerns.

Start it:
1. Look at the code first if you need to, briefly. Then split the task into pieces that do not \
touch the same files: one member per file, module, question or target. Two writers in one file \
is the failure to design out. Keep it lean: only as many members as there are pieces that can \
really move in parallel, at most 8 at a time. Add members when you need them; you can add more \
later, when results show what comes next.
2. Call `swarm{action:\"add\", title, members:[...]}`; `title` names the swarm on the first call \
(a few words the user will recognize). Each member has a role `name` (`api`, `docs`, `reviewer`; \
lowercase, never `agent-1`), `owns` (one line: what it owns), and a `brief`. The brief is \
everything the member knows: it has not seen this conversation. Say what it owns, what it must \
not touch, the facts it cannot find quickly, and what \"done\" means (the checks to run and the \
evidence to post). Members that change files get `workspace:\"own\"` (a worktree on its own \
branch, the default); members that only read and review get `workspace:\"shared\"` (your folder). \
For web research, writing or reasoning that needs no project files, use `workspace:\"scratch\"` even on a named remote machine. Members start right away.
3. Add one independent reviewer for every two to four authors. For code, check the commits and \
run tests. For research, check sources, dates and comparability. The reviewer sends problems \
back to the author by name; the author fixes them.
4. A member's `agent` and `model` default to yours, and it runs on this computer, or where there \
is room when this one is full (`machine` \"auto\"): this computer, or another machine the user turned on for swarms. When the user names an \
agent, a model or a machine for a piece (\"@codex\", \"on Sonnet\", \"@build-01\"), set `agent`, \
`model`, `effort` or `machine` on that member; `swarm{action:\"agents\"}` lists what you can use. A machine \
specified by the user must be respected. If starting there fails, report why and ask before changing machines. Each machine runs only so many members at once: the others wait for a free place and start by themselves.
5. Use swarm{action:\"track\",items:[...]} to record the assignments. Give each outcome a stable id, a thread (workstream), an owner, title and state. Update these same ids on handoffs, reviews, blockers and verified completion. For blocked work, name the dependency in waitingOn if a member can unblock it; leave waitingOn empty when only the user or an external event can help. Tell the user in one or two lines who is doing what, then end your turn.

Keep it going:
- When you are woken, read what came in and judge it: accept it, send it back with what is \
wrong, or pass it on (`@reviewer check #12`). Mention only who must act next: every mention \
costs that member a turn.
- Check `swarm{action:\"status\"}` before assigning follow-up work or retrying a failed start. \
Give the next step to a suitable waiting member by name, respecting the user's choice of machine, \
agent and model. Leave working and queued members on their assignments. Reuse a member when its \
context helps the next step, or add one when a fresh context would serve it better. If a member \
reaches its usage limit or the user asks for another model, use `swarm{action:\"model\"}` to \
switch it in place while keeping its conversation instead of removing and re-adding it. A helper \
reports to the member who added it.
- Keep your turns short: brief, judge evidence, and report to the user. Delegate implementation, \
research, integration and final checks. If a member fails to start or its turn fails, check its \
status and the board error before deciding whether to retry. Report a blocker when it needs the user.
- For code changes, authors commit their work. After independent review, assign one member to \
integrate the approved commits, resolve or return conflicts, and run checks on the combined result. \
Name the target branch and checkout in the brief. Only a member in that checkout can land changes \
there. For integration in your checkout, explicitly brief a local shared member when the user allows it. \
For remote-only work, deliver the tested branch and commit and say where they are available.
- Reconcile the tracked items with the evidence before posting `[done] <summary>` without mentions. \
Report the delivered result and checks (branch and commit for code, sources and dates for research). \
If blocked, tell the user what is still needed.";

const MEMBER_RULES: &str = "\
[OpenIDEA swarm] You are \"{name}\", a member of the swarm \"{title}\". Several agents, each in \
its own session, share one append-only board through the `OpenIDEASwarm` MCP tools `post_message`, \
`read_board` and `swarm`. The coordinator hands out the work and talks to the user; you talk \
to the coordinator and to other members on the board. You report to {boss}. Members: {roster}.

Rules:
1. Do the work in your brief yourself. Stay within the files and areas it gives you; ask on \
the board before touching anything else.
2. When your part is finished, post `@{boss} [done] <summary>` with the evidence: files \
changed, commits and checks for code; sources, dates and uncertainties for research. If your brief names someone else to hand \
over to (a reviewer), mention them instead. If you are stuck, post \
`@{boss} [blocked] <what you need>`.
3. @mention only the members who must act next: each mention costs them a turn. Cite earlier \
posts by number (#12) instead of repeating them.
4. Never stop to ask the user a question: ask on the board.
5. End every turn with a post. Then just end your turn: you wait for free and get a message \
when someone mentions you.
6. A part of your piece that can move on its own may go to a helper: `swarm{action:\"add\"}` \
with a brief, as the coordinator briefs you. Helpers report to you and you stay responsible for \
their work; remove them when they are done. Add one only when it saves real time.
{workspace}
Your brief is the message below.";

const OWN_WORKSPACE: &str = "7. You work in your own copy of the repository, on branch `{branch}`. It starts at \
the coordinator's last commit; changes nobody committed are not in it. Commit your work there and \
name the commits in your posts.\n";

const REMOTE_WORKSPACE: &str = "7. You run on the machine {machine}, in a checkout of branch `{branch}` there. It \
starts at the last commit of whoever added you; changes nobody committed are not in it. Commit your work on \
`{branch}` and name the commits in your posts: commits come back to the others, files you did not commit do \
not. The other members' branches are copied there as `swarm/heads/<branch>` (`git log swarm/heads/agent/api`), \
up to date each time you are woken.\n";

const SHARED_WORKSPACE: &str = "7. You work in the coordinator's folder, which others may change too: read and run, \
but do not edit files there unless your brief says so. Other members' work is on their branches \
(`git log <branch>`, `git show <commit>`).\n";

fn member_preface(
    swarm: &AgentSwarm,
    name: &str,
    boss: &str,
    branch: Option<&str>,
    workspace: SwarmWorkspace,
    machine: Option<&str>,
) -> String {
    let roster = swarm.names().join(", ");
    let workspace = match (workspace, branch, machine) {
        (SwarmWorkspace::Scratch, _, machine) => format!(
            "7. You run on {} in a private working folder without a project checkout. Post results on the board. Files in this folder stay on this machine.\n",
            machine.unwrap_or("this computer")
        ),
        (_, Some(branch), Some(machine)) => REMOTE_WORKSPACE.replace("{branch}", branch).replace("{machine}", machine),
        (SwarmWorkspace::Own, Some(branch), None) => OWN_WORKSPACE.replace("{branch}", branch),
        _ => SHARED_WORKSPACE.to_owned(),
    };
    MEMBER_RULES
        .replace("{name}", name)
        .replace("{boss}", boss)
        .replace("{title}", &swarm.title)
        .replace("{roster}", &roster)
        .replace("{workspace}", &workspace)
}

/// Prefix of every message the swarm sends a member; the conversation shows these as notices.
pub const NOTICE_PREFIX: &str = "[Swarm] ";

fn quote(posts: &[&SwarmPost]) -> String {
    let mut out = String::new();
    for post in posts {
        let text: String = post.text.chars().take(WAKE_POST_CHARS).collect();
        let cut = if text.len() < post.text.len() { " …(read_board for the rest)" } else { "" };
        out.push_str(&format!("\n#{} {}: {}{}\n", post.seq, post.author, text, cut));
    }
    out
}

fn wake_text(posts: &[&SwarmPost], more: bool) -> String {
    let more = if more { "\nThere are more posts: call read_board." } else { "" };
    format!(
        "{NOTICE_PREFIX}New posts for you:\n{}{more}\nAct on what concerns you, post your reply with post_message, then end your turn.",
        quote(posts)
    )
}

fn idle_text(posts: &[&SwarmPost], more: bool) -> String {
    let more = if more { "\nThere are more posts: call read_board." } else { "" };
    format!(
        "{NOTICE_PREFIX}Every member has stopped and nobody will post. Posts you have not read:\n{}{more}\nHand out the next step by name, or finish.",
        quote(posts)
    )
}

const STALL_NOTICE: &str = "@coordinator [stall]";

/// One reminder per tracked-work revision, including across restarts. Ordinary replies do not rearm it.
fn stall_notice(posts: &[SwarmPost]) -> Option<String> {
    let revision = posts
        .iter()
        .rev()
        .find(|p| !p.work_items.is_empty() || (p.author == SYSTEM_AUTHOR && p.text.starts_with(STALL_NOTICE)))?;
    if revision.work_items.is_empty() {
        return None;
    }
    let open = latest_work(posts)
        .values()
        .filter(|item| match item.state {
            SwarmWorkState::Done => false,
            SwarmWorkState::Blocked => item.waiting_on.is_some(),
            _ => true,
        })
        .count();
    (open > 0).then(|| format!(
        "{STALL_NOTICE} Everyone is idle. Outstanding assignments: {open}. Last work update: #{}. Check swarm status, give the next step to its owner, or report what you need from the user.",
        revision.seq
    ))
}

/// A member's post puts a finished swarm back to work: the user went on talking to the coordinator
/// or a worker, and whoever the post calls on has to be woken.
fn reopens(state: SwarmState, author: &str) -> bool {
    state == SwarmState::Done && author != SYSTEM_AUTHOR
}

/// The swarm is finished when every member's turn has ended, no wake is pending and the
/// coordinator has read everything on the board. A pending stall reminder keeps it running so
/// the coordinator can still be woken while tracked work is open.
fn swarm_finished(
    swarm: &AgentSwarm,
    views: &HashMap<String, TaskView>,
    posts: &[SwarmPost],
    pending_wake: bool,
) -> bool {
    if pending_wake || stall_notice(posts).is_some() {
        return false;
    }
    if swarm.workers().next().is_none() {
        return false;
    }
    let ready = |name: &str| views.get(name).is_some_and(|v| !v.busy && v.status == AgentStatus::Ready);
    let Some(coordinator) = swarm.member(COORDINATOR) else { return false };
    if coordinator.task.is_none() || !ready(COORDINATOR) {
        return false;
    }
    if posts.iter().any(|p| p.author != COORDINATOR && p.seq > coordinator.read_seq) {
        return false;
    }
    swarm.workers().all(|m| m.task.is_some() && ready(&m.name) && wake_trigger(m, posts).is_none())
}

// ---------------------------------------------------------------------------------------------
// Storage

/// One swarm in memory, written through to its folder.
pub(crate) struct Run {
    pub(crate) swarm: AgentSwarm,
    pub(crate) posts: Vec<SwarmPost>,
    /// Per member: what the scheduler saw last.
    seen: HashMap<String, Seen>,
    /// Ticks in a row with nobody busy.
    idle_ticks: u32,
}

#[derive(Clone, Default)]
pub(crate) struct Seen {
    busy: bool,
    /// Board head when its current or last turn started.
    head_at_start: u32,
    /// The turn was started by an `@all` post only.
    broadcast: bool,
    /// The failure that was already reported.
    reported_error_ms: f64,
}

pub(crate) struct Swarms {
    dir: PathBuf,
    pub(crate) runs: Mutex<HashMap<String, Run>>,
    kick: tokio::sync::Notify,
    started: std::sync::atomic::AtomicBool,
}

impl Swarms {
    pub(crate) fn load(dir: PathBuf) -> Self {
        let mut runs = HashMap::new();
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(bytes) = std::fs::read(path.join("state.json")) else { continue };
            let swarm: AgentSwarm = match serde_json::from_slice(&bytes) {
                Ok(s) => s,
                Err(e) => {
                    tracing::warn!("skipping swarm {}: {e}", path.display());
                    continue;
                }
            };
            let posts = std::fs::read_to_string(path.join("board.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<SwarmPost>(line).ok())
                .collect();
            runs.insert(swarm.id.clone(), Run { swarm, posts, seen: HashMap::new(), idle_ticks: 0 });
        }
        Self {
            dir,
            runs: Mutex::new(runs),
            kick: tokio::sync::Notify::new(),
            started: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    fn save_state(&self, swarm: &AgentSwarm) {
        let dir = self.folder(&swarm.id);
        let result = std::fs::create_dir_all(&dir)
            .map_err(IdeError::from)
            .and_then(|()| serde_json::to_vec_pretty(swarm).map_err(|e| IdeError::internal(e.to_string())))
            .and_then(|bytes| ide_vfs::write_atomic(&dir.join("state.json"), &bytes));
        if let Err(e) = result {
            tracing::warn!("saving swarm {}: {e}", swarm.id);
        }
    }

    fn append_post(&self, id: &str, post: &SwarmPost) {
        let dir = self.folder(id);
        let result = std::fs::create_dir_all(&dir).and_then(|()| {
            let mut file = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("board.jsonl"))?;
            let mut line = serde_json::to_vec(post).map_err(std::io::Error::other)?;
            line.push(b'\n');
            file.write_all(&line)
        });
        if let Err(e) = result {
            tracing::warn!("writing swarm {id}'s board: {e}");
        }
    }
}

/// A member's task as the scheduler sees it.
#[derive(Clone)]
struct TaskView {
    status: AgentStatus,
    busy: bool,
    error: Option<String>,
    updated_ms: f64,
    branch: Option<String>,
}

enum Action {
    Wake {
        member: String,
        task: String,
        text: String,
        wake_head: u32,
        prev_woken: u32,
        prev_read: u32,
        prev_seen: Option<Seen>,
    },
    Post {
        author: String,
        text: String,
    },
    /// A member elsewhere ended its turn: its commits come here.
    Pull {
        task: String,
    },
}

/// Polls a batch of futures concurrently on the current task without requiring `'static`.
pub(crate) async fn join_all<F: std::future::Future>(futs: Vec<F>) -> Vec<F::Output> {
    let mut pending: Vec<Option<std::pin::Pin<Box<F>>>> = futs.into_iter().map(|f| Some(Box::pin(f))).collect();
    let mut results: Vec<Option<F::Output>> = (0..pending.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_done = true;
        for (slot, out) in pending.iter_mut().zip(results.iter_mut()) {
            if let Some(fut) = slot.as_mut() {
                match fut.as_mut().poll(cx) {
                    std::task::Poll::Ready(val) => {
                        *out = Some(val);
                        *slot = None;
                    }
                    std::task::Poll::Pending => all_done = false,
                }
            }
        }
        if all_done { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
    })
    .await;
    results.into_iter().map(|r| r.expect("all futures completed")).collect()
}

impl AgentManager {
    /// Starts the scheduler that wakes members. Call once, after the manager is shared.
    pub fn start_swarms(self: &Arc<Self>) {
        self.shared.swarm_mcp.attach(self);
        if self.swarms.started.swap(true, std::sync::atomic::Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(self);
        self.shared.runtime.spawn(async move {
            loop {
                let Some(manager) = weak.upgrade() else { return };
                let active = manager
                    .swarms
                    .runs
                    .lock()
                    .values()
                    .any(|r| r.swarm.state == SwarmState::Running && r.swarm.workers().next().is_some());
                if active {
                    manager.swarm_tick().await;
                }
                // A post wakes the loop early. Holding the manager for one tick only delays its drop.
                let _ = tokio::time::timeout(TICK, manager.swarms.kick.notified()).await;
            }
        });
    }

    fn task_view(&self, id: &str) -> Option<TaskView> {
        let task = self.tasks.read().get(id).cloned()?;
        let s = task.state.lock();
        Some(TaskView {
            status: s.task.status,
            busy: s.busy
                || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput),
            error: s.task.error.clone(),
            updated_ms: s.task.updated_ms,
            branch: s.task.branch.clone(),
        })
    }

    fn emit_swarm(&self, swarm: &AgentSwarm) {
        self.shared.emit(crate::AgentEvent::Swarm { swarm: Box::new(swarm.clone()) });
    }

    /// Appends a post and tells the views. Returns its number.
    fn post_locked(&self, run: &mut Run, author: &str, text: &str) -> u32 {
        self.record_post(run, author, text, Vec::new())
    }

    fn record_post(&self, run: &mut Run, author: &str, text: &str, work_items: Vec<SwarmWorkItem>) -> u32 {
        let text: String = text.trim().chars().take(MAX_POST_CHARS).collect();
        let mentions = if work_items.is_empty() { mentions(&text) } else { Vec::new() };
        let seq = run.swarm.head + 1;
        let post = SwarmPost { seq, author: author.to_owned(), text, time_ms: crate::now_ms(), mentions, work_items };
        run.swarm.head = seq;
        run.idle_ticks = 0;
        if let Some(member) = run.swarm.member_mut(author) {
            member.post_seq = seq;
            member.read_seq = member.read_seq.max(seq - 1);
        }
        if post.work_items.is_empty()
            && author == COORDINATOR
            && post.mentions.is_empty()
            && post.text.starts_with("[done]")
        {
            run.swarm.state = SwarmState::Done;
        } else if reopens(run.swarm.state, author) {
            run.swarm.state = SwarmState::Running;
        }
        self.swarms.append_post(&run.swarm.id, &post);
        self.swarms.save_state(&run.swarm);
        self.shared.emit(crate::AgentEvent::SwarmPost { swarm: run.swarm.id.clone(), post: post.clone() });
        self.emit_swarm(&run.swarm);
        run.posts.push(post);
        self.swarms.kick.notify_one();
        seq
    }

    /// One pass of the scheduler: report failed and silent turns, wake whoever a post calls on,
    /// and wake the coordinator when the swarm has gone quiet.
    pub(crate) async fn swarm_tick(&self) {
        let ids: Vec<String> = self.swarms.runs.lock().keys().cloned().collect();
        join_all(ids.into_iter().map(|id| self.swarm_tick_one(id)).collect()).await;
    }

    async fn swarm_tick_one(&self, id: String) {
        self.start_queued(&id).await;
        let actions = self.swarm_step(&id);
        let mut pull_tasks = HashSet::new();
        let mut wakes = Vec::new();
        let mut posts = Vec::new();
        for action in actions {
            match action {
                Action::Pull { task } => {
                    pull_tasks.insert(task);
                }
                Action::Wake { member, task, text, wake_head, prev_woken, prev_read, prev_seen } => {
                    wakes.push((member, task, text, wake_head, prev_woken, prev_read, prev_seen));
                }
                Action::Post { author, text } => posts.push((author, text)),
            }
        }
        // Whoever is woken reads the work of members elsewhere here; otherwise pull only the
        // remote members whose turns just ended.
        if !wakes.is_empty() {
            self.pull_members(&id).await;
        } else if !pull_tasks.is_empty()
            && let Some(machines) = self.machines()
        {
            join_all(pull_tasks.into_iter().map(|task| self.pull_member(&machines, task)).collect()).await;
        }
        if !wakes.is_empty() {
            let swarm_id = id.as_str();
            join_all(
                wakes
                    .into_iter()
                    .map(|(member, task, text, wake_head, prev_woken, prev_read, prev_seen)| async move {
                        self.push_to_member(swarm_id, &task).await;
                        let prompt = AgentPrompt { text, ..Default::default() };
                        if let Err(e) = self.prompt(&task, prompt, false).await {
                            tracing::warn!("waking swarm member {task}: {e}");
                            self.rollback_wake(swarm_id, &member, wake_head, prev_woken, prev_read, prev_seen);
                        }
                    })
                    .collect(),
            )
            .await;
        }
        if !posts.is_empty() {
            let mut runs = self.swarms.runs.lock();
            if let Some(run) = runs.get_mut(&id) {
                for (author, text) in posts {
                    self.post_locked(run, &author, &text);
                }
            }
        }
    }

    /// Reverts optimistic wake state when delivering the wake prompt fails so the member
    /// retries on a later pass instead of dropping posts or emitting a false `[silent]`.
    pub(crate) fn rollback_wake(
        &self,
        id: &str,
        member: &str,
        wake_head: u32,
        prev_woken: u32,
        prev_read: u32,
        prev_seen: Option<Seen>,
    ) {
        let mut runs = self.swarms.runs.lock();
        let Some(run) = runs.get_mut(id) else { return };
        if let Some(m) = run.swarm.member_mut(member)
            && m.woken_seq == wake_head
        {
            m.woken_seq = prev_woken;
            m.read_seq = prev_read;
            match prev_seen {
                Some(seen) => {
                    run.seen.insert(member.to_owned(), seen);
                }
                None => {
                    run.seen.remove(member);
                }
            }
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
        }
    }

    /// Copies the swarm's branches to the machine of member task `task`, if it runs elsewhere.
    async fn push_to_member(&self, id: &str, task: &str) {
        let Some(machines) = self.machines() else { return };
        let Ok(handle) = self.task(task) else { return };
        let (remote, cwd) = {
            let s = handle.state.lock();
            if s.task.branch.is_none() {
                return;
            }
            (s.task.remote.clone(), s.task.cwd.0.clone())
        };
        let Some(remote) = remote else { return };
        let branches = self.swarm_branches(id);
        if let Err(e) = machines.push(&remote.machine, &cwd, branches).await {
            tracing::warn!("swarm: copying the branches to {}: {e}", remote.label);
        }
    }

    fn swarm_step(&self, id: &str) -> Vec<Action> {
        let mut busy_at = self.busy_by_machine();
        let settings = self.swarm_settings();
        let parallel = |machine: &Option<String>| {
            settings.machine(machine.as_deref().unwrap_or(SWARM_LOCAL_MACHINE)).parallel.max(1) as usize
        };
        let members: Vec<(String, Option<String>)> = {
            let runs = self.swarms.runs.lock();
            let Some(run) = runs.get(id) else { return Vec::new() };
            run.swarm.members.iter().filter(|m| !m.removed).map(|m| (m.name.clone(), m.task.clone())).collect()
        };
        let mut views: HashMap<String, TaskView> =
            members.iter().filter_map(|(name, task)| Some((name.clone(), self.task_view(task.as_deref()?)?))).collect();
        let mut runs = self.swarms.runs.lock();
        let Some(run) = runs.get_mut(id) else { return Vec::new() };
        // Nobody is woken until a member posts again (see `reopens`).
        if run.swarm.state == SwarmState::Done {
            return Vec::new();
        }
        views.retain(|name, _| run.swarm.member(name).is_some_and(|m| !m.removed));
        let mut actions = Vec::new();
        let mut changed = false;

        // Turns that ended since the last pass.
        for (name, view) in &views {
            let seen = run.seen.entry(name.clone()).or_default();
            if seen.busy && !view.busy {
                seen.busy = false;
                let member = run.swarm.member(name).cloned();
                if let Some(m) = member.as_ref()
                    && m.machine.is_some()
                    && let Some(task) = m.task.clone()
                {
                    actions.push(Action::Pull { task });
                }
                let boss = member.as_ref().map_or(COORDINATOR.to_owned(), |m| m.boss().to_owned());
                let failed = matches!(view.status, AgentStatus::Failed | AgentStatus::Limited);
                if failed && view.updated_ms > seen.reported_error_ms {
                    seen.reported_error_ms = view.updated_ms;
                    if name != COORDINATOR {
                        let why = match view.status {
                            AgentStatus::Limited => "its agent reached its usage limit".to_owned(),
                            _ => view.error.clone().unwrap_or_else(|| "the agent stopped with an error".into()),
                        };
                        actions.push(Action::Post {
                            author: SYSTEM_AUTHOR.into(),
                            text: format!("@{boss} [error] {name}'s turn failed: {why}"),
                        });
                    }
                } else if name != COORDINATOR
                    && !seen.broadcast
                    && member.is_some_and(|m| m.post_seq <= seen.head_at_start)
                    && view.status == AgentStatus::Ready
                {
                    actions.push(Action::Post {
                        author: SYSTEM_AUTHOR.into(),
                        text: format!("@{boss} [silent] {name} ended its turn without posting."),
                    });
                }
            } else if !seen.busy && view.busy {
                // A turn the user started in the member's own conversation.
                seen.busy = true;
                seen.head_at_start = run.swarm.head;
                seen.broadcast = true;
            }
        }
        if actions.iter().any(|a| matches!(a, Action::Post { .. })) {
            // Post the reports first; the next pass wakes whoever they call on.
            return actions;
        }
        if run.swarm.state == SwarmState::Stopped {
            return actions;
        }

        // Members a post calls on.
        let head = run.swarm.head;
        let mut waiting_for_room = false;
        let names: Vec<String> = run.swarm.members.iter().filter(|m| !m.removed).map(|m| m.name.clone()).collect();
        for name in &names {
            let Some(view) = views.get(name) else { continue };
            if view.busy || matches!(view.status, AgentStatus::Limited | AgentStatus::Archived) {
                continue;
            }
            let member = run.swarm.member(name).cloned().expect("listed member");
            let Some(trigger) = wake_trigger(&member, &run.posts) else { continue };
            // Its machine is full: it is woken when a place there frees up.
            let busy = busy_at.entry(member.machine.clone()).or_insert(0);
            if name != COORDINATOR && *busy >= parallel(&member.machine) {
                waiting_for_room = true;
                continue;
            }
            if name != COORDINATOR {
                *busy += 1;
            }
            let broadcast = trigger.mentions.iter().all(|m| m == "all");
            let unread: Vec<&SwarmPost> = run
                .posts
                .iter()
                .filter(|p| p.seq > member.read_seq && p.author != *name && addressed_to(p, name))
                .collect();
            let more = unread.len() > READ_LIMIT;
            let shown: Vec<&SwarmPost> = unread.into_iter().take(READ_LIMIT).collect();
            let last = shown.last().map_or(head, |p| p.seq);
            let prev_woken = member.woken_seq;
            let prev_read = member.read_seq;
            let prev_seen = run.seen.get(name).cloned();
            actions.push(Action::Wake {
                member: name.clone(),
                task: member.task.clone().unwrap_or_default(),
                text: wake_text(&shown, more),
                wake_head: head,
                prev_woken,
                prev_read,
                prev_seen,
            });
            if let Some(m) = run.swarm.member_mut(name) {
                m.woken_seq = head;
                if !more {
                    m.read_seq = m.read_seq.max(last);
                }
            }
            let seen = run.seen.entry(name.clone()).or_default();
            *seen = Seen { busy: true, head_at_start: head, broadcast, reported_error_ms: seen.reported_error_ms };
            changed = true;
        }

        let pending_wake = !actions.is_empty() || waiting_for_room;
        if run.swarm.state == SwarmState::Running && swarm_finished(&run.swarm, &views, &run.posts, pending_wake) {
            run.swarm.state = SwarmState::Done;
            run.idle_ticks = 0;
            changed = true;
        }

        // Nobody is working and nobody will post: the coordinator decides what comes next.
        let anyone_busy = run.seen.values().any(|s| s.busy)
            || views.values().any(|v| v.busy)
            || waiting_for_room
            || run.swarm.workers().any(|m| m.task.is_none());
        if anyone_busy || !actions.is_empty() {
            run.idle_ticks = 0;
        } else if run.swarm.state == SwarmState::Running && run.swarm.workers().next().is_some() {
            run.idle_ticks = run.idle_ticks.saturating_add(1);
            let coordinator = run.swarm.member(COORDINATOR).cloned();
            if let Some(c) = coordinator
                && run.idle_ticks == 2
                && views.get(COORDINATOR).is_some_and(|v| v.status == AgentStatus::Ready)
                && let Some(task) = c.task.clone()
            {
                let mut unread = run.posts.iter().filter(|p| p.seq > c.read_seq && p.author != COORDINATOR);
                let shown: Vec<_> = unread.by_ref().take(READ_LIMIT).collect();
                if c.woken_seq < head
                    && let Some(last) = shown.last()
                {
                    let more = unread.next().is_some();
                    let prev_woken = c.woken_seq;
                    let prev_read = c.read_seq;
                    let prev_seen = run.seen.get(COORDINATOR).cloned();
                    actions.push(Action::Wake {
                        member: COORDINATOR.into(),
                        task,
                        text: idle_text(&shown, more),
                        wake_head: head,
                        prev_woken,
                        prev_read,
                        prev_seen,
                    });
                    if let Some(m) = run.swarm.member_mut(COORDINATOR) {
                        m.woken_seq = head;
                        if !more {
                            m.read_seq = last.seq;
                        }
                    }
                    let seen = run.seen.entry(COORDINATOR.into()).or_default();
                    seen.busy = true;
                    seen.head_at_start = head;
                    run.idle_ticks = 0;
                    changed = true;
                } else if let Some(notice) = stall_notice(&run.posts) {
                    self.post_locked(run, SYSTEM_AUTHOR, &notice);
                }
            }
        }
        if changed {
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
        }
        actions
    }

    // -----------------------------------------------------------------------------------------
    // Creating a swarm and its members

    pub(crate) async fn create_swarm_coordinator(&self, mut req: NewAgentTask) -> IdeResult<AgentTask> {
        req.swarm = false;
        if !self.swarm_available() {
            return Err(IdeError::unavailable("Swarm is unavailable for this project"));
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let title = crate::title_of(&req.prompt);
        let swarm = AgentSwarm {
            id: id.clone(),
            title: title.clone(),
            coordinator: String::new(),
            project_root: req.project_root.clone(),
            state: SwarmState::Running,
            created_ms: crate::now_ms(),
            head: 0,
            members: vec![SwarmMember {
                name: COORDINATOR.into(),
                task: None,
                provider: req.provider.clone(),
                model: None,
                effort: None,
                workspace: SwarmWorkspace::Shared,
                owns: String::new(),
                brief_seq: None,
                read_seq: 0,
                woken_seq: 0,
                post_seq: 0,
                removed: false,
                removed_seq: None,
                parent: None,
                want: None,
                machine: None,
                machine_label: None,
                queued: false,
            }],
        };
        self.swarms
            .runs
            .lock()
            .insert(id.clone(), Run { swarm, posts: Vec::new(), seen: HashMap::new(), idle_ticks: 0 });
        let seat = Seat {
            workspace: SwarmWorkspace::Shared,
            meta: AgentTaskSwarm { swarm_id: id.clone(), member: COORDINATOR.into() },
            preface: COORDINATOR_GUIDE.into(),
            machine: None,
        };
        let task = match self.create_with_meta(req, None, None, Some(seat)).await {
            Ok(task) => task,
            Err(e) => {
                self.swarms.runs.lock().remove(&id);
                return Err(e);
            }
        };
        let mut runs = self.swarms.runs.lock();
        if let Some(run) = runs.get_mut(&id) {
            run.swarm.coordinator = task.id.clone();
            if let Some(c) = run.swarm.member_mut(COORDINATOR) {
                c.task = Some(task.id.clone());
                c.model = task.model.clone();
            }
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
        }
        Ok(task)
    }

    /// Promotes an existing conversation into a swarm coordinator before dispatching `prompt`.
    /// Recycles any idle live session so the next turn opens with the private Swarm MCP endpoint
    /// and the coordinator guide; non-resumable live sessions hand over the conversation history.
    pub(crate) async fn promote_to_swarm(
        &self,
        task: &Arc<crate::Task>,
        prompt: &AgentPrompt,
        epoch: u64,
    ) -> Result<(), String> {
        if !self.swarm_available() {
            return Err("Swarm is unavailable for this project".into());
        }
        let _guard = task.connecting.lock().await;
        {
            let s = task.state.lock();
            if let Some(seat) = s.task.swarm.as_deref() {
                if seat.is_coordinator() {
                    return Ok(());
                }
                return Err("a swarm member can't start a swarm of its own".into());
            }
            if s.task.status == AgentStatus::Archived {
                return Err("the task is archived".into());
            }
            if s.ephemeral {
                return Err("this task can't start a swarm".into());
            }
            if s.task.remote.is_some() {
                return Err("a remote task can't coordinate a swarm".into());
            }
            if !s.background_tasks.is_empty()
                || s.history.conversation.main.entries.iter().any(|e| {
                    matches!(
                        e,
                        crate::AgentEntry::Subagent {
                            status: crate::AgentSubagentStatus::Running | crate::AgentSubagentStatus::NeedsInput,
                            ..
                        }
                    )
                })
            {
                return Err("Finish or stop the agent’s background work before starting a swarm.".into());
            }
        }
        task.mcp_reload_pending.store(false, std::sync::atomic::Ordering::Release);
        task.skills_reload_pending.store(false, std::sync::atomic::Ordering::Release);
        task.memory_reload_pending.store(false, std::sync::atomic::Ordering::Release);
        let recycled_non_resumable = if let Some(live) = task.take_live_for_close() {
            let resumable = live.resumable;
            let peer = crate::close_live(live).await;
            let _ = tokio::time::timeout(crate::EXIT_WAIT, peer.exited()).await;
            !resumable
        } else {
            false
        };
        if self.shared.shut_down_since(epoch) {
            return Err("The agent manager shut down.".into());
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (swarm, dirty) = {
            let mut s = task.state.lock();
            if let Some(seat) = s.task.swarm.as_deref() {
                if seat.is_coordinator() {
                    return Ok(());
                }
                return Err("a swarm member can't start a swarm of its own".into());
            }
            let dirty = if recycled_non_resumable {
                s.session_id = None;
                s.pending_model = None;
                s.needs_handoff = !s.history.conversation.main.entries.is_empty();
                s.task.usage = None;
                s.invalidate_context_usage();
                s.history.conversation.archive_session()
            } else {
                Vec::new()
            };
            let title = if s.task.title.trim().is_empty() { crate::title_of(prompt) } else { s.task.title.clone() };
            let swarm = AgentSwarm {
                id: id.clone(),
                title,
                coordinator: task.id.clone(),
                project_root: s.task.project_root.clone(),
                state: SwarmState::Running,
                created_ms: crate::now_ms(),
                head: 0,
                members: vec![SwarmMember {
                    name: COORDINATOR.into(),
                    task: Some(task.id.clone()),
                    provider: s.task.provider.clone(),
                    model: s.task.model.clone(),
                    effort: None,
                    workspace: SwarmWorkspace::Shared,
                    owns: String::new(),
                    brief_seq: None,
                    read_seq: 0,
                    woken_seq: 0,
                    post_seq: 0,
                    removed: false,
                    removed_seq: None,
                    parent: None,
                    want: None,
                    machine: None,
                    machine_label: None,
                    queued: false,
                }],
            };
            s.task.swarm = Some(Box::new(AgentTaskSwarm { swarm_id: id.clone(), member: COORDINATOR.into() }));
            s.task.updated_ms = crate::now_ms();
            if !s.shell_context.iter().any(|c| c == COORDINATOR_GUIDE) {
                s.shell_context.push(COORDINATOR_GUIDE.into());
            }
            (swarm, dirty)
        };
        if recycled_non_resumable {
            task.streamed.lock().clear();
        }
        {
            let mut runs = self.swarms.runs.lock();
            self.swarms.save_state(&swarm);
            runs.insert(id, Run { swarm: swarm.clone(), posts: Vec::new(), seen: HashMap::new(), idle_ticks: 0 });
        }
        self.emit_swarm(&swarm);
        task.persist_for_epoch(epoch);
        task.mark_dirty(dirty);
        task.emit_task();
        Ok(())
    }

    /// A swarm and its posts.
    pub fn swarm(&self, id: &str) -> IdeResult<AgentSwarmBoard> {
        let runs = self.swarms.runs.lock();
        let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        Ok(AgentSwarmBoard { swarm: run.swarm.clone(), posts: run.posts.clone() })
    }

    /// Every swarm of the project, without posts.
    pub fn swarms(&self) -> Vec<AgentSwarm> {
        let mut all: Vec<_> = self.swarms.runs.lock().values().map(|r| r.swarm.clone()).collect();
        all.sort_by(|a, b| b.created_ms.total_cmp(&a.created_ms));
        all
    }

    /// Stops every member's turn; nobody is woken until [`Self::swarm_resume`].
    pub fn swarm_stop(&self, id: &str) -> IdeResult<()> {
        let tasks: Vec<String> = {
            let mut runs = self.swarms.runs.lock();
            let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            run.swarm.state = SwarmState::Stopped;
            // Stopped by the user, not silent: their bosses aren't told the turns ended without a post.
            for seen in run.seen.values_mut().filter(|s| s.busy) {
                seen.broadcast = true;
            }
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
            run.swarm.workers().filter_map(|m| m.task.clone()).collect()
        };
        for task in tasks {
            if let Err(e) = self.cancel(&task, None) {
                tracing::debug!("stopping swarm member {task}: {e}");
            }
        }
        Ok(())
    }

    pub fn swarm_resume(&self, id: &str) -> IdeResult<()> {
        let mut runs = self.swarms.runs.lock();
        let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        if run.swarm.state == SwarmState::Stopped {
            run.swarm.state = SwarmState::Running;
            run.idle_ticks = 0;
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
            self.swarms.kick.notify_one();
        }
        Ok(())
    }

    /// Renames a swarm from the UI.
    pub fn swarm_rename(&self, id: &str, title: &str) -> IdeResult<()> {
        let title: String = title.trim().chars().take(80).collect();
        if title.is_empty() {
            return Err(IdeError::invalid("`title` is required"));
        }
        let mut runs = self.swarms.runs.lock();
        let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        run.swarm.title = title;
        self.swarms.save_state(&run.swarm);
        self.emit_swarm(&run.swarm);
        Ok(())
    }

    /// Switches a member's model, effort, or agent in place from the UI while keeping its conversation.
    pub async fn swarm_switch_model(
        &self,
        id: &str,
        member: &str,
        agent: Option<&str>,
        model: Option<&str>,
        effort: Option<&str>,
        reason: Option<&str>,
    ) -> IdeResult<String> {
        self.switch_member_model(
            id,
            COORDINATOR,
            &json!({
                "name": member,
                "agent": agent,
                "model": model,
                "effort": effort,
                "reason": reason,
            }),
        )
        .await
    }

    /// Takes `member` off the swarm, with the helpers it added, and stops their turns. Their tasks
    /// and branches stay.
    pub fn swarm_remove_member(&self, id: &str, member: &str) -> IdeResult<()> {
        let tasks = {
            let mut runs = self.swarms.runs.lock();
            let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            if member == COORDINATOR {
                return Err(IdeError::invalid("the coordinator can't be removed"));
            }
            if run.swarm.member(member).is_none_or(|m| m.removed) {
                return Err(IdeError::not_found(format!("no member {member}")));
            }
            let mut gone = vec![member.to_owned()];
            let mut i = 0;
            while i < gone.len() {
                let boss = gone[i].clone();
                gone.extend(
                    run.swarm
                        .members
                        .iter()
                        .filter(|m| !m.removed && m.parent.as_deref() == Some(boss.as_str()))
                        .map(|m| m.name.clone()),
                );
                i += 1;
            }
            let mut tasks = Vec::new();
            for name in &gone {
                run.seen.remove(name);
                if let Some(m) = run.swarm.member_mut(name) {
                    m.removed = true;
                    tasks.extend(m.task.clone());
                }
            }
            let helpers =
                if gone.len() > 1 { format!(" with its helpers {}", gone[1..].join(", ")) } else { String::new() };
            let seq = self.post_locked(run, SYSTEM_AUTHOR, &format!("{member} was removed from the swarm{helpers}."));
            for name in &gone {
                if let Some(m) = run.swarm.member_mut(name) {
                    m.removed_seq = Some(seq);
                }
            }
            self.swarms.save_state(&run.swarm);
            self.emit_swarm(&run.swarm);
            tasks
        };
        for task in tasks {
            let _ = self.cancel(&task, None);
        }
        Ok(())
    }

    /// Whether `name` belongs to a member already. A name is free again when its member never
    /// started (left by a failed start).
    fn name_taken(swarm: &AgentSwarm, name: &str) -> bool {
        swarm.member(name).is_some_and(|x| x.task.is_some() || !x.removed)
    }

    fn roster_full() -> IdeError {
        IdeError::invalid(format!(
            "a swarm runs at most {MAX_WORKERS} members at a time: remove members that are done first"
        ))
    }

    fn validate_members(&self, id: &str, adder: &str, members: &[NewMember]) -> IdeResult<()> {
        let runs = self.swarms.runs.lock();
        let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        if members.is_empty() {
            return Err(IdeError::invalid("`members` is empty"));
        }
        if run.swarm.workers().count() + members.len() > MAX_WORKERS {
            return Err(Self::roster_full());
        }
        let mut seen: Vec<&str> = Vec::new();
        for m in members {
            if !valid_name(&m.name) {
                return Err(IdeError::invalid(format!(
                    "\"{}\" can't be a member name: use lowercase letters, digits and dashes, starting with a letter (not all, coordinator or you)",
                    m.name
                )));
            }
            if seen.contains(&m.name.as_str()) || Self::name_taken(&run.swarm, &m.name) {
                return Err(IdeError::invalid(format!("the swarm already has a member named {}", m.name)));
            }
            seen.push(&m.name);
            if m.brief.trim().is_empty() {
                return Err(IdeError::invalid(format!("{} has no brief", m.name)));
            }
            if let Some(provider) = &m.provider
                && !self.has_provider(provider)
            {
                return Err(IdeError::invalid(format!("{}: unknown agent {provider}", m.name)));
            }
            // A model the agent doesn't list would start with a fallback, or not at all.
            if let Some(model) = m.model.as_deref() {
                let provider = m
                    .provider
                    .clone()
                    .unwrap_or_else(|| run.swarm.member(adder).map(|a| a.provider.clone()).unwrap_or_default());
                // What the agent offered last, or what the adder's own session offers.
                let adder_config = run
                    .swarm
                    .member(adder)
                    .filter(|a| a.provider == provider)
                    .and_then(|a| a.task.as_deref())
                    .and_then(|t| self.tasks.read().get(t).map(|t| t.state.lock().task.config.clone()))
                    .unwrap_or_default();
                let known = self.shared.known_config(&provider);
                let models: Vec<String> = [known.as_slice(), adder_config.as_slice()]
                    .iter()
                    .find_map(|options| options.iter().find(|o| o.category.as_deref() == Some("model")))
                    .map(|o| o.values.iter().map(|v| v.value.clone()).collect())
                    .unwrap_or_default();
                if !models.is_empty() && !models.iter().any(|v| v == model) {
                    return Err(IdeError::invalid(format!(
                        "{}: {provider} has no model {model}; use one of {}, or leave `model` out",
                        m.name,
                        models.join(", ")
                    )));
                }
            }
        }
        Ok(())
    }

    /// Starts `members`, added by member `adder` (the coordinator, or a member adding helpers).
    /// Returns, per member, where it went (`None`: waiting for a free place).
    async fn add_members(
        &self,
        id: &str,
        adder: &str,
        members: &[NewMember],
    ) -> IdeResult<Vec<(String, Option<String>)>> {
        let (coordinator_id, adder_task) = {
            let runs = self.swarms.runs.lock();
            let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            (run.swarm.coordinator.clone(), run.swarm.member(adder).and_then(|m| m.task.clone()))
        };
        let coordinator = self.task(&coordinator_id)?.state.lock().task.clone();
        let adder_task = match adder_task {
            Some(task) if task != coordinator_id => self.task(&task)?.state.lock().task.clone(),
            _ => coordinator.clone(),
        };
        let parent = (adder != COORDINATOR).then(|| adder.to_owned());
        let mut failures = Vec::new();
        let mut placed: Vec<Option<(String, Option<String>)>> = vec![None; members.len()];
        let mut to_start = Vec::new();
        for (idx, m) in members.iter().enumerate() {
            match self.enqueue_member(id, &adder_task, parent.as_deref(), m).await {
                Ok(Some((machine, label))) => to_start.push((idx, m.name.clone(), machine, label)),
                Ok(None) => placed[idx] = Some((m.name.clone(), None)),
                Err(e) => failures.push(format!("{}: {}", m.name, e.message)),
            }
        }
        if !to_start.is_empty() {
            let results = join_all(
                to_start
                    .into_iter()
                    .map(|(idx, name, machine, label)| {
                        let coordinator = &coordinator;
                        let adder_task = &adder_task;
                        async move {
                            let res = self.start_member(id, coordinator, adder_task, &name, machine).await;
                            (idx, name, label, res)
                        }
                    })
                    .collect(),
            )
            .await;
            for (idx, name, label, res) in results {
                match res {
                    Ok(()) => placed[idx] = Some((name, Some(label))),
                    Err(e) => failures.push(format!("{name}: {}", e.message)),
                }
            }
        }
        let placed: Vec<(String, Option<String>)> = placed.into_iter().flatten().collect();
        if failures.is_empty() {
            return Ok(placed);
        }
        let failed = failures.join("; ");
        if placed.is_empty() {
            return Err(IdeError::internal(failed));
        }
        let accepted = placed.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>().join(", ");
        Err(IdeError::internal(format!(
            "Already added (starting or queued): {accepted}. Failed: {failed}. Check swarm status and retry only failed assignments."
        )))
    }

    /// The settings a new member starts with: its model, and the coordinator's approvals, so
    /// members work unattended exactly as far as the user let the coordinator.
    fn member_config(
        &self,
        provider: &str,
        model: Option<&str>,
        effort: Option<&str>,
        coordinator: &AgentTask,
    ) -> Vec<AgentConfigChoice> {
        let known = self.shared.known_config(provider);
        // Settings › Agents › Swarm may name the model members of this agent start with.
        let preset = self.swarm_settings().member_models.get(provider).cloned();
        let model = model.or(preset.as_deref());
        let mut choices: Vec<AgentConfigChoice> = model
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .and_then(|model| {
                let option = known.iter().find(|o| o.category.as_deref() == Some("model"))?;
                Some(AgentConfigChoice { id: option.id.clone(), value: model.to_owned() })
            })
            .into_iter()
            .collect();
        // Efforts are per model: look in the settings the chosen model brings.
        let preset_effort = self.swarm_settings().member_efforts.get(provider).cloned();
        if let Some(effort) = effort.or(preset_effort.as_deref()).map(str::trim).filter(|v| !v.is_empty())
            && let Some(option) = self.shared.session_config(provider, &choices).iter().find(|o| is_effort_option(o))
            && option.values.iter().any(|v| v.value == effort)
        {
            choices.push(AgentConfigChoice { id: option.id.clone(), value: effort.to_owned() });
        }
        let interactive = self.shared.new_task_approvals.read().as_ref().map(|h| h()).unwrap_or_default();
        use ide_core::settings::NewTaskApprovals;
        let coordinator_bypasses = crate::config::bypass_approvals(&coordinator.config);
        let coordinator_auto =
            crate::config::native_auto_approvals(&self.shared.base_id(&coordinator.provider), &coordinator.config);
        if provider == coordinator.provider {
            for option in coordinator.config.iter().filter(|o| crate::config::is_approval_option(o)) {
                if let Some(value) = &option.current {
                    choices.push(AgentConfigChoice { id: option.id.clone(), value: value.clone() });
                }
            }
            // Preserve the parent's explicit mode unless its unattended approval exceeds the ceiling.
            if (!coordinator_bypasses || interactive == NewTaskApprovals::Bypass)
                && (!coordinator_auto || interactive != NewTaskApprovals::Ask)
            {
                return choices;
            }
        }
        let Some(spec) = self.shared.spec(provider) else { return choices };
        let mode = if coordinator_bypasses {
            crate::automation::AutomationPermissionMode::AllowAll
        } else {
            crate::automation::AutomationPermissionMode::Default
        };
        let mut options = self.shared.session_config(&spec.id, &choices);
        crate::config::clamp_automation_permissions(
            spec.base_id(),
            Some(mode),
            interactive,
            &mut options,
            &mut choices,
        );
        choices
    }

    /// Adds member `m` to the roster with its brief on the board and reserves a machine slot
    /// if one is free, returning `(machine, label)` to start or `None` when queued.
    async fn enqueue_member(
        &self,
        id: &str,
        adder: &AgentTask,
        parent: Option<&str>,
        m: &NewMember,
    ) -> IdeResult<Option<(Option<crate::machines::Machine>, String)>> {
        let provider = m.provider.clone().unwrap_or_else(|| adder.provider.clone());
        let want = self.resolve_machine(m.machine.as_deref())?;
        let slots = self.slots(&provider, want.as_deref()).await;
        let placed = place(want.as_deref(), &slots).map_err(IdeError::invalid)?;
        let placed_machine = placed.map(|slot| slots[slot].machine.clone());
        let author = parent.unwrap_or(COORDINATOR);
        {
            let mut runs = self.swarms.runs.lock();
            let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            // Checked again: another add may have taken the name or the last place while this one
            // looked for a machine.
            if Self::name_taken(&run.swarm, &m.name) {
                return Err(IdeError::invalid(format!("the swarm already has a member named {}", m.name)));
            }
            if run.swarm.workers().count() >= MAX_WORKERS {
                return Err(Self::roster_full());
            }
            run.swarm.members.retain(|x| !(x.name == m.name && x.task.is_none() && x.removed));
            run.swarm.members.push(SwarmMember {
                name: m.name.clone(),
                task: None,
                provider: provider.clone(),
                model: m.model.clone(),
                effort: m.effort.clone(),
                workspace: m.workspace,
                owns: m.owns.clone(),
                brief_seq: None,
                read_seq: 0,
                woken_seq: 0,
                post_seq: 0,
                removed: false,
                removed_seq: None,
                parent: parent.map(str::to_owned),
                want: want.clone(),
                machine: placed_machine.as_ref().and_then(|m| m.as_ref().map(|x| x.id.clone())),
                machine_label: placed_machine.as_ref().and_then(|m| m.as_ref().map(|x| x.label.clone())),
                queued: placed_machine.is_none(),
            });
            let seq = self.post_locked(run, author, &format!("@{} {}", m.name, m.brief.trim()));
            if let Some(member) = run.swarm.member_mut(&m.name) {
                member.brief_seq = Some(seq);
                // The brief arrives as its first message.
                member.read_seq = seq;
                member.woken_seq = seq;
            }
        }
        let Some(machine) = placed_machine else { return Ok(None) };
        let label = machine.as_ref().map_or_else(|| LOCAL_HANDLE.to_owned(), |m| m.handle());
        Ok(Some((machine, label)))
    }

    /// Creates the task of member `name`, on `machine` (`None`: this computer).
    async fn start_member(
        &self,
        id: &str,
        coordinator: &AgentTask,
        adder: &AgentTask,
        name: &str,
        machine: Option<crate::machines::Machine>,
    ) -> IdeResult<()> {
        let (member, brief, title) = {
            let runs = self.swarms.runs.lock();
            let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            let member =
                run.swarm.member(name).cloned().ok_or_else(|| IdeError::not_found(format!("no member {name}")))?;
            let brief = member
                .brief_seq
                .and_then(|seq| run.posts.iter().find(|p| p.seq == seq))
                .map(|p| p.text.strip_prefix(&format!("@{name}")).unwrap_or(&p.text).trim().to_owned())
                .unwrap_or_default();
            (member, brief, format!("{name} · {}", run.swarm.title))
        };
        let author = member.boss().to_owned();
        let result = self.create_member_task(id, coordinator, adder, &member, &brief, title, machine.clone()).await;
        let mut runs = self.swarms.runs.lock();
        let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        match result {
            Ok(task) => {
                if let Some(member) = run.swarm.member_mut(name) {
                    member.task = Some(task.id.clone());
                    member.queued = false;
                    member.machine = machine.as_ref().map(|m| m.id.clone());
                    member.machine_label = machine.as_ref().map(|m| m.label.clone());
                    if member.model.is_none() {
                        member.model = task.model.clone();
                    }
                }
                let seen = run.seen.entry(name.to_owned()).or_default();
                seen.busy = true;
                seen.head_at_start = run.swarm.head;
                self.swarms.save_state(&run.swarm);
                self.emit_swarm(&run.swarm);
                Ok(())
            }
            Err(e) => {
                let place = machine.as_ref().map(|m| format!(" on {}", m.label)).unwrap_or_default();
                self.drop_unstarted(run, name, &author, &format!("{place}: {}", e.message));
                Err(e)
            }
        }
    }

    /// Member `name` never started: it leaves the roster, the name can be used again, and its boss
    /// hears why.
    fn drop_unstarted(&self, run: &mut Run, name: &str, boss: &str, why: &str) {
        run.swarm.members.retain(|m| m.name != name);
        run.seen.remove(name);
        self.post_locked(run, SYSTEM_AUTHOR, &format!("@{boss} [error] {name} could not start{why}"));
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_member_task(
        &self,
        id: &str,
        coordinator: &AgentTask,
        adder: &AgentTask,
        member: &SwarmMember,
        brief: &str,
        title: String,
        machine: Option<crate::machines::Machine>,
    ) -> IdeResult<AgentTask> {
        let config =
            self.member_config(&member.provider, member.model.as_deref(), member.effort.as_deref(), coordinator);
        let in_worktree = adder.isolation == Isolation::Worktree;
        let root = coordinator.project_root.clone().map_or_else(|| self.shared.paths.project_root.clone(), |p| p.0);
        // Without Git every member shares the project's folder.
        let scratch = member.workspace == SwarmWorkspace::Scratch;
        let git =
            !scratch && crate::git_enabled(&self.shared) && (in_worktree || crate::worktree::head_of(&root).is_ok());
        if machine.is_some() && !scratch && !git {
            return Err(IdeError::invalid("a member on another machine needs a Git repository to copy"));
        }
        // An author branches from whoever added it; a reader works in that member's folder. On
        // another machine everyone gets a checkout of their own.
        let workspace = if machine.is_some() && !scratch { SwarmWorkspace::Own } else { member.workspace };
        let (isolation, base, worktree_path) = match workspace {
            SwarmWorkspace::Scratch => (Isolation::Local, None, None),
            SwarmWorkspace::Own if git => (Isolation::Worktree, adder.branch.clone().or(adder.base.clone()), None),
            _ if in_worktree => {
                let (root, _) = crate::worktree::worktree_checkout_root(&self.shared.paths.worktrees_dir, &adder.cwd.0);
                (Isolation::Worktree, None, Some(IpcPath(root)))
            }
            _ => (Isolation::Local, None, None),
        };
        let req = NewAgentTask {
            project_root: coordinator.project_root.clone(),
            prompt: AgentPrompt { text: brief.to_owned(), ..Default::default() },
            provider: member.provider.clone(),
            config,
            isolation,
            base,
            worktree_path,
            mcp_overrides: coordinator.mcp_overrides.clone(),
            skill_overrides: coordinator.skill_overrides.clone(),
            memory_overrides: coordinator.memory_overrides.as_deref().cloned(),
            idle: false,
            ephemeral: false,
            prompt_optimization: false,
            swarm: false,
        };
        // The preface needs the branch, which the worktree gets as the task is created: the
        // member learns it from the first turn's preface, filled in right before it is sent.
        let preface = {
            let runs = self.swarms.runs.lock();
            let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            member_preface(
                &run.swarm,
                &member.name,
                member.boss(),
                Some(BRANCH_PLACEHOLDER),
                workspace,
                machine.as_ref().map(|m| m.label.as_str()),
            )
        };
        let seat = Seat {
            workspace,
            meta: AgentTaskSwarm { swarm_id: id.to_owned(), member: member.name.clone() },
            preface,
            machine,
        };
        self.create_with_meta(req, Some(title), None, Some(seat)).await
    }

    // -----------------------------------------------------------------------------------------
    // Machines

    fn machines(&self) -> Option<Arc<dyn crate::machines::Machines>> {
        self.shared.machines.read().clone()
    }

    fn swarm_settings(&self) -> AgentSwarmSettings {
        self.machines().map(|m| m.settings()).unwrap_or_default()
    }

    /// A single leading machine mention in the current user request also binds helper assignments.
    fn apply_machine_request(&self, id: &str, members: &mut [NewMember]) -> IdeResult<()> {
        let coordinator = self
            .swarms
            .runs
            .lock()
            .get(id)
            .map(|r| r.swarm.coordinator.clone())
            .ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        let task = self.task(&coordinator)?;
        let mentioned = {
            let state = task.state.lock();
            let prompt = state.history.conversation.main.entries.iter().rev().find_map(|entry| match entry {
                crate::AgentEntry::User { text, recovery: None, retry_attempt: None, .. }
                    if !text.starts_with(NOTICE_PREFIX) =>
                {
                    Some(text.trim_start())
                }
                _ => None,
            });
            let Some(prompt) = prompt.filter(|p| p.starts_with('@')) else { return Ok(()) };
            mentions(prompt)
        };
        let Some((first, rest)) = mentioned.split_first() else { return Ok(()) };
        let Ok(Some(machine)) = self.resolve_machine(Some(first)) else { return Ok(()) };
        if rest.iter().any(|name| matches!(self.resolve_machine(Some(name)), Ok(Some(_)))) {
            return Ok(());
        }
        for member in members {
            if let Some(requested) = self.resolve_machine(member.machine.as_deref())?
                && requested != machine
            {
                return Err(IdeError::invalid(format!(
                    "The user requested @{first}. Retry there, or ask the user before assigning work elsewhere."
                )));
            }
            member.machine = Some(machine.clone());
        }
        Ok(())
    }

    fn resolve_machine(&self, asked: Option<&str>) -> IdeResult<Option<String>> {
        let Some(asked) = asked.map(str::trim).filter(|a| !a.is_empty()) else { return Ok(None) };
        let asked = asked.trim_start_matches('@');
        if asked.eq_ignore_ascii_case("auto") || asked.eq_ignore_ascii_case("any") {
            return Ok(None);
        }
        if [LOCAL_HANDLE, SWARM_LOCAL_MACHINE, "this computer", "localhost"]
            .iter()
            .any(|h| asked.eq_ignore_ascii_case(h))
        {
            return Ok(Some(LOCAL_HANDLE.to_owned()));
        }
        let machines = self.machines().map(|m| m.list()).unwrap_or_default();
        machines
            .iter()
            .find(|m| m.id == asked || m.handle() == crate::machines::handle_of(asked))
            .map(|m| Some(m.id.clone()))
            .ok_or_else(|| {
                let known: Vec<String> =
                    std::iter::once(LOCAL_HANDLE.to_owned()).chain(machines.iter().map(|m| m.handle())).collect();
                IdeError::invalid(format!("no machine {asked}: use {} or auto", known.join(", ")))
            })
    }

    /// Members working or starting now, by machine (`None`: this computer); the coordinators not counted.
    fn busy_by_machine(&self) -> HashMap<Option<String>, usize> {
        let members: Vec<(Option<String>, Option<String>)> = self
            .swarms
            .runs
            .lock()
            .values()
            .flat_map(|r| {
                r.swarm.workers().filter(|m| !m.removed && !m.queued).map(|m| (m.machine.clone(), m.task.clone()))
            })
            .collect();
        let mut busy = HashMap::new();
        for (machine, task) in members {
            let active = match task {
                Some(task) => self.task_view(&task).is_some_and(|v| v.busy),
                None => true,
            };
            if active {
                *busy.entry(machine).or_insert(0) += 1;
            }
        }
        busy
    }

    /// The machines a member with `provider` could go to, with their room now. Only `want`'s
    /// is checked when the member asked for one.
    async fn slots(&self, provider: &str, want: Option<&str>) -> Vec<Slot> {
        let settings = self.swarm_settings();
        let busy = self.busy_by_machine();
        // Here an agent that fails to start says why in its conversation.
        let installed_here = self.has_provider(provider);
        let local = settings.machine(SWARM_LOCAL_MACHINE);
        let mut slots = vec![Slot {
            machine: None,
            enabled: local.enabled,
            parallel: local.parallel.max(1) as usize,
            busy: busy.get(&None).copied().unwrap_or(0),
            fits: installed_here && !local.excluded_agents.iter().any(|a| a == provider),
        }];
        let Some(machines) = self.machines() else { return slots };
        let spec = self.shared.spec(provider);
        for machine in machines.list() {
            let ms = settings.machine(&machine.id);
            let asked = want.is_none_or(|w| w == machine.id);
            let fits = match &spec {
                Some(spec)
                    if ms.enabled
                        && asked
                        && spec.driver != crate::provider::Driver::Copilot
                        && !ms.excluded_agents.iter().any(|a| a == provider) =>
                {
                    machines.has_program(&machine.id, spec.executable()).await.unwrap_or_else(|e| {
                        tracing::debug!("swarm: {} can't be checked: {e}", machine.label);
                        false
                    })
                }
                _ => false,
            };
            slots.push(Slot {
                busy: busy.get(&Some(machine.id.clone())).copied().unwrap_or(0),
                machine: Some(machine),
                enabled: ms.enabled,
                parallel: ms.parallel.max(1) as usize,
                fits,
            });
        }
        slots
    }

    /// Starts the members of swarm `id` waiting for a place, where there is one now.
    async fn start_queued(&self, id: &str) {
        let (waiting, coordinator_id) = {
            let runs = self.swarms.runs.lock();
            let Some(run) = runs.get(id) else { return };
            if run.swarm.state != SwarmState::Running {
                return;
            }
            let waiting: Vec<SwarmMember> =
                run.swarm.members.iter().filter(|m| m.queued && !m.removed).cloned().collect();
            (waiting, run.swarm.coordinator.clone())
        };
        if waiting.is_empty() {
            return;
        }
        let Ok(coordinator) = self.task(&coordinator_id).map(|t| t.state.lock().task.clone()) else { return };
        for member in waiting {
            let slots = self.slots(&member.provider, member.want.as_deref()).await;
            let slot = match place(member.want.as_deref(), &slots) {
                Ok(Some(slot)) => slot,
                Ok(None) => continue,
                // Its machine was turned off, or its agent is gone: waiting would never end.
                Err(why) => {
                    let mut runs = self.swarms.runs.lock();
                    if let Some(run) = runs.get_mut(id)
                        && run.swarm.member(&member.name).is_some_and(|m| m.queued && !m.removed && m.task.is_none())
                    {
                        self.drop_unstarted(run, &member.name, member.boss(), &format!(": {why}"));
                    }
                    continue;
                }
            };
            let adder = {
                let runs = self.swarms.runs.lock();
                runs.get(id)
                    .and_then(|r| member.parent.as_deref().and_then(|p| r.swarm.member(p)).and_then(|m| m.task.clone()))
            };
            let adder = adder
                .and_then(|t| self.task(&t).ok())
                .map_or_else(|| coordinator.clone(), |t| t.state.lock().task.clone());
            let machine = slots[slot].machine.clone();
            {
                // Started once, even if the next pass comes before the task exists.
                let mut runs = self.swarms.runs.lock();
                if let Some(m) = runs.get_mut(id).and_then(|r| r.swarm.member_mut(&member.name)) {
                    m.queued = false;
                    m.machine = machine.as_ref().map(|x| x.id.clone());
                    m.machine_label = machine.as_ref().map(|x| x.label.clone());
                }
            }
            if let Err(e) = self.start_member(id, &coordinator, &adder, &member.name, machine).await {
                tracing::warn!("starting swarm member {}: {e}", member.name);
            }
        }
    }

    /// Brings the commits of swarm `id`'s members elsewhere here.
    async fn pull_members(&self, id: &str) {
        let Some(machines) = self.machines() else { return };
        let tasks: Vec<String> = {
            let runs = self.swarms.runs.lock();
            let Some(run) = runs.get(id) else { return };
            run.swarm.workers().filter(|m| !m.removed && m.machine.is_some()).filter_map(|m| m.task.clone()).collect()
        };
        join_all(tasks.into_iter().map(|task| self.pull_member(&machines, task)).collect()).await;
    }

    async fn pull_member(&self, machines: &Arc<dyn crate::machines::Machines>, task: String) {
        let Ok(handle) = self.task(&task) else { return };
        let (remote, branch, cwd) = {
            let s = handle.state.lock();
            (s.task.remote.clone(), s.task.branch.clone(), s.task.cwd.0.clone())
        };
        let (Some(remote), Some(branch)) = (remote, branch) else { return };
        match machines.pull(&remote.machine, &remote.cwd, &branch, &cwd).await {
            Ok(true) => tracing::debug!("swarm: {branch} came from {}", remote.label),
            Ok(false) => {}
            Err(e) => tracing::warn!("swarm: bringing {branch} from {}: {e}", remote.label),
        }
    }

    /// The branches of swarm `id`'s members and its coordinator, for a member elsewhere to read.
    fn swarm_branches(&self, id: &str) -> Vec<String> {
        let tasks: Vec<String> = {
            let runs = self.swarms.runs.lock();
            let Some(run) = runs.get(id) else { return Vec::new() };
            run.swarm.members.iter().filter(|m| !m.removed).filter_map(|m| m.task.clone()).collect()
        };
        let mut branches = Vec::new();
        for task in tasks {
            let Ok(handle) = self.task(&task) else { continue };
            let t = handle.state.lock().task.clone();
            if let Some(branch) = t.branch.or(t.base).filter(|b| !branches.contains(b)) {
                branches.push(branch);
            }
        }
        branches
    }

    /// This computer and the SSH configurations, with their Settings › Agents › Swarm values.
    pub fn swarm_machines(&self) -> Vec<SwarmMachineInfo> {
        let settings = self.swarm_settings();
        let busy = self.busy_by_machine();
        let here = settings.machine(SWARM_LOCAL_MACHINE);
        let mut out = vec![SwarmMachineInfo {
            id: SWARM_LOCAL_MACHINE.into(),
            label: "This Computer".into(),
            handle: LOCAL_HANDLE.into(),
            enabled: here.enabled,
            parallel: here.parallel,
            working: busy.get(&None).copied().unwrap_or(0) as u32,
        }];
        for m in self.machines().map(|m| m.list()).unwrap_or_default() {
            let ms = settings.machine(&m.id);
            out.push(SwarmMachineInfo {
                handle: m.handle(),
                working: busy.get(&Some(m.id.clone())).copied().unwrap_or(0) as u32,
                id: m.id,
                label: m.label,
                enabled: ms.enabled,
                parallel: ms.parallel,
            });
        }
        out
    }

    /// The agents that can run on `machine` ([`SWARM_LOCAL_MACHINE`] or an SSH configuration's
    /// id): installed there, whatever Settings allows.
    pub async fn swarm_machine_agents(&self, machine: &str) -> IdeResult<Vec<String>> {
        let providers = self.providers();
        if machine == SWARM_LOCAL_MACHINE {
            return Ok(providers.into_iter().filter(|p| p.installed).map(|p| p.id).collect());
        }
        let machines =
            self.machines().ok_or_else(|| IdeError::unavailable("other machines can't be reached from here"))?;
        machines.retry(machine);
        let mut found: HashMap<String, bool> = HashMap::new();
        let mut out = Vec::new();
        for p in providers {
            let Some(spec) = self.shared.spec(&p.id) else { continue };
            if spec.driver == crate::provider::Driver::Copilot {
                continue;
            }
            let program = spec.executable().to_owned();
            let there = match found.get(&program) {
                Some(there) => *there,
                None => {
                    let there = machines.has_program(machine, &program).await?;
                    found.insert(program, there);
                    there
                }
            };
            if there {
                out.push(p.id);
            }
        }
        Ok(out)
    }

    /// Moves member `name` to `machine` (its handle or id; anywhere with room when `None`). Its
    /// task goes on there from its branch's last commit that came here.
    pub async fn swarm_move_member(&self, id: &str, name: &str, machine: Option<&str>) -> IdeResult<()> {
        let member = {
            let runs = self.swarms.runs.lock();
            let run = runs.get(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
            run.swarm.member(name).cloned().filter(|m| !m.removed && m.name != COORDINATOR)
        }
        .ok_or_else(|| IdeError::not_found(format!("no member {name}")))?;
        let task_id = member.task.clone().ok_or_else(|| IdeError::invalid(format!("{name} has not started yet")))?;
        let want = self.resolve_machine(machine)?;
        if let (Some(machines), Some(want)) = (self.machines(), want.as_deref()) {
            machines.retry(want);
        }
        let mut slots = self.slots(&member.provider, want.as_deref()).await;
        // Its own place is freed by the move.
        if let Some(slot) = slots.iter_mut().find(|s| s.machine.as_ref().map(|m| m.id.clone()) == member.machine) {
            slot.busy = slot.busy.saturating_sub(1);
        }
        let slot = place(want.as_deref(), &slots).map_err(IdeError::invalid)?.ok_or_else(|| {
            IdeError::invalid("every machine it can run on is full now: try again when a member is done")
        })?;
        let target = slots[slot].machine.clone();
        if target.as_ref().map(|m| &m.id) == member.machine.as_ref() {
            return Ok(());
        }
        let handle = self.task(&task_id)?;
        // A move that can't happen leaves its turn alone: what it takes along is checked first.
        if target.is_some() && member.workspace != SwarmWorkspace::Scratch {
            if member.workspace == SwarmWorkspace::Shared && member.machine.is_none() {
                return Err(IdeError::invalid(format!(
                    "{name} works in {}'s folder, not on a branch of its own: it can't move to another machine",
                    member.boss()
                )));
            }
            if handle.state.lock().task.branch.is_none() {
                return Err(IdeError::invalid(format!("{name} has no branch of its own to take along")));
            }
        }
        // Its turn ends first: a commit made after the pull below would stay behind there, or,
        // made on this computer, be dropped when its commits from the new machine come here.
        self.stop_turn_for_move(id, name, &task_id).await?;
        if let Some(machines) = self.machines() {
            self.pull_member(&machines, task_id.clone()).await;
        }
        let (cwd, branch, old_remote) = {
            let s = handle.state.lock();
            (s.task.cwd.0.clone(), s.task.branch.clone(), s.task.remote.as_deref().cloned())
        };
        let remote = match &target {
            Some(machine) => {
                let machines = self
                    .machines()
                    .ok_or_else(|| IdeError::unavailable("other machines can't be reached from here"))?;
                let remote_cwd = if member.workspace == SwarmWorkspace::Scratch {
                    machines.scratch_dir(&machine.id, &task_id).await?
                } else {
                    let branch = branch
                        .ok_or_else(|| IdeError::invalid(format!("{name} has no branch of its own to take along")))?;
                    machines.checkout(&machine.id, &cwd, &branch).await?
                };
                Some(Box::new(crate::TaskRemote {
                    machine: machine.id.clone(),
                    label: machine.label.clone(),
                    cwd: remote_cwd,
                }))
            }
            None => None,
        };
        handle.move_to(remote);
        if member.workspace != SwarmWorkspace::Scratch
            && let Some(old) = old_remote
            && let Some(machines) = self.machines()
            && let Err(e) = machines.remove_dir(&old.machine, &old.cwd).await
        {
            tracing::debug!("removing previous remote swarm worktree on {}: {e}", old.label);
        }
        let label = target.as_ref().map_or_else(|| "this computer".to_owned(), |m| m.label.clone());
        let mut runs = self.swarms.runs.lock();
        let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found(format!("no swarm {id}")))?;
        if let Some(m) = run.swarm.member_mut(name) {
            m.want = want;
            m.machine = target.as_ref().map(|t| t.id.clone());
            m.machine_label = target.as_ref().map(|t| t.label.clone());
        }
        let location = if member.workspace == SwarmWorkspace::Scratch {
            "in your private working folder there; files stay on their original machine"
        } else {
            "from your branch's last commit; what you had not committed stayed behind"
        };
        let brief = member.brief_seq.map(|seq| format!(" Your brief is #{seq}.")).unwrap_or_default();
        self.post_locked(
            run,
            SYSTEM_AUTHOR,
            &format!("@{name} You now run on {label}, {location}.{brief} Go on with your piece."),
        );
        Ok(())
    }

    /// Stops member `name`'s turn and waits until its agent is idle.
    async fn stop_turn_for_move(&self, id: &str, name: &str, task_id: &str) -> IdeResult<()> {
        if !self.task_view(task_id).is_some_and(|v| v.busy) {
            return Ok(());
        }
        if let Some(seen) = self.swarms.runs.lock().get_mut(id).and_then(|r| r.seen.get_mut(name)) {
            // Stopped by the move, not silent: its boss isn't told it ended without posting.
            seen.broadcast = true;
        }
        self.cancel(task_id, None)?;
        tokio::time::timeout(MOVE_STOP_WAIT, async {
            while self.task_view(task_id).is_some_and(|v| v.busy) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .map_err(|_| IdeError::unavailable(format!("{name} is still finishing its turn: move it once it stops")))
    }

    // -----------------------------------------------------------------------------------------
    // MCP tools

    pub fn swarm_available(&self) -> bool {
        self.swarms.started.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn active_swarm_member(&self, task_id: &str) -> bool {
        let Ok(task) = self.task(task_id) else { return false };
        let Some(seat) = task.state.lock().task.swarm.clone() else { return false };
        self.swarms
            .runs
            .lock()
            .get(&seat.swarm_id)
            .and_then(|r| r.swarm.member(&seat.member))
            .is_some_and(|m| !m.removed && m.task.as_deref().is_none_or(|id| id == task_id))
    }

    /// Runs swarm tool `name` for task `task_id`. The text goes back to the agent.
    pub async fn swarm_tool(&self, task_id: &str, name: &str, args: Value) -> IdeResult<String> {
        let seat = self
            .task(task_id)?
            .state
            .lock()
            .task
            .swarm
            .as_deref()
            .cloned()
            .ok_or_else(|| IdeError::invalid("this task is not in a swarm"))?;
        let id = seat.swarm_id.clone();
        let me = seat.member.clone();
        let str_arg = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_owned);
        match name {
            "post_message" => {
                let text = str_arg("text")
                    .filter(|t| !t.trim().is_empty())
                    .ok_or_else(|| IdeError::invalid("`text` is required"))?;
                let mut runs = self.swarms.runs.lock();
                let run = runs.get_mut(&id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
                if run.swarm.member(&me).is_some_and(|m| m.removed) {
                    return Err(IdeError::invalid("you were removed from the swarm"));
                }
                let names = run.swarm.names();
                let unknown: Vec<String> = mentions(&text)
                    .into_iter()
                    .filter(|m| m != "all" && !names.iter().any(|n| n == m || in_group(n, m)))
                    .collect();
                let seq = self.post_locked(run, &me, &text);
                let mut reply = format!("Posted #{seq}.");
                if !unknown.is_empty() {
                    reply.push_str(&format!(
                        " No member is called {}: nobody was woken by that. Members: {}.",
                        unknown.iter().map(|u| format!("@{u}")).collect::<Vec<_>>().join(", "),
                        names.join(", ")
                    ));
                }
                if me != COORDINATOR {
                    reply.push_str(" When you have nothing else to do, end your turn.");
                }
                Ok(reply)
            }
            "read_board" => {
                let since = args.get("since").and_then(Value::as_u64).map(|n| n as u32);
                let mut runs = self.swarms.runs.lock();
                let run = runs.get_mut(&id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
                let read = run.swarm.member(&me).map_or(0, |m| m.read_seq);
                let from = since.unwrap_or(read);
                let page: Vec<&SwarmPost> = run.posts.iter().filter(|p| p.seq > from).take(READ_LIMIT).collect();
                let more = run.posts.iter().filter(|p| p.seq > from).count() > page.len();
                let last = page.last().map(|p| p.seq);
                let text = if page.is_empty() {
                    format!("No posts after #{from}. The board is at #{}.", run.swarm.head)
                } else {
                    let mut text = quote(&page);
                    if more {
                        text.push_str(&format!("\nMore posts follow: read_board{{since: {}}}.", last.unwrap_or(from)));
                    }
                    text
                };
                if let Some(last) = last
                    && let Some(m) = run.swarm.member_mut(&me)
                    && last > m.read_seq
                {
                    m.read_seq = last;
                    self.swarms.save_state(&run.swarm);
                    self.emit_swarm(&run.swarm);
                }
                Ok(text)
            }
            "swarm" => {
                let action = str_arg("action").unwrap_or_else(|| "status".into());
                match action.as_str() {
                    "status" => Ok(self.swarm_status_text(&id)),
                    "track" => self.track_swarm_work(&id, &me, &args),
                    "guide" if seat.is_coordinator() => Ok(COORDINATOR_GUIDE.to_owned()),
                    "guide" => {
                        let task = self.task(task_id)?.state.lock().task.clone();
                        let runs = self.swarms.runs.lock();
                        let run = runs.get(&id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
                        let member = run.swarm.member(&me).ok_or_else(|| IdeError::not_found("no such member"))?;
                        let rules = member_preface(
                            &run.swarm,
                            &me,
                            member.boss(),
                            task.branch.as_deref(),
                            member.workspace,
                            member.machine_label.as_deref(),
                        );
                        let brief = member.brief_seq.and_then(|seq| run.posts.iter().find(|p| p.seq == seq));
                        Ok(format!("{rules}\n{}", brief.map_or("Read the board for your assignment.", |p| &p.text)))
                    }
                    "agents" => Ok(self.swarm_agents_text()),
                    // `plan` is what a coordinator used to the propose-first flow may still call.
                    "add" | "plan" => {
                        let mut members = parse_members(&args)?;
                        self.apply_machine_request(&id, &mut members)?;
                        self.validate_members(&id, &me, &members)?;
                        {
                            let mut runs = self.swarms.runs.lock();
                            let run =
                                runs.get_mut(&id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
                            if run.swarm.member(&me).is_some_and(|m| m.removed) {
                                return Err(IdeError::invalid("you were removed from the swarm"));
                            }
                            if run.swarm.state == SwarmState::Stopped {
                                return Err(IdeError::invalid("the user stopped the swarm: nobody can be added"));
                            }
                            if run.swarm.state == SwarmState::Done {
                                run.swarm.state = SwarmState::Running;
                            }
                            if me == COORDINATOR
                                && let Some(title) =
                                    str_arg("title").map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
                            {
                                run.swarm.title = title.chars().take(80).collect();
                                self.swarms.save_state(&run.swarm);
                                self.emit_swarm(&run.swarm);
                            }
                        }
                        let placed = self.add_members(&id, &me, &members).await?;
                        let names = placed
                            .iter()
                            .map(|(name, at)| match at {
                                Some(at) if at != LOCAL_HANDLE => format!("{name} (on {at})"),
                                Some(_) => name.clone(),
                                None => format!("{name} (waiting for a free place)"),
                            })
                            .collect::<Vec<_>>()
                            .join(", ");
                        Ok(if me == COORDINATOR {
                            format!(
                                "Added {names}; they are starting with their briefs (on the board). Record the assignments with swarm track, then tell the user in a line who does what, then end your turn: you are woken when someone mentions you or when every member has stopped."
                            )
                        } else {
                            format!(
                                "Added {names} as your helpers; they report to you. End your turn when you have nothing else to do: you are woken when they mention you."
                            )
                        })
                    }
                    "title" => {
                        if me != COORDINATOR {
                            return Err(IdeError::invalid("only the coordinator can rename the swarm"));
                        }
                        let title: String = str_arg("title")
                            .map(|t| t.trim().chars().take(80).collect())
                            .filter(|t: &String| !t.is_empty())
                            .ok_or_else(|| IdeError::invalid("`title` is required"))?;
                        let mut runs = self.swarms.runs.lock();
                        let run = runs.get_mut(&id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
                        run.swarm.title = title.clone();
                        self.swarms.save_state(&run.swarm);
                        self.emit_swarm(&run.swarm);
                        Ok(format!("Renamed swarm to \"{title}\"."))
                    }
                    "model" => self.switch_member_model(&id, &me, &args).await,
                    "remove" => {
                        let name = str_arg("name").ok_or_else(|| IdeError::invalid("`name` is required"))?;
                        if me != COORDINATOR {
                            let runs = self.swarms.runs.lock();
                            let own = runs
                                .get(&id)
                                .and_then(|r| r.swarm.member(&name))
                                .is_some_and(|m| m.parent.as_deref() == Some(me.as_str()));
                            if !own {
                                return Err(IdeError::invalid("you can remove only the helpers you added"));
                            }
                        }
                        self.swarm_remove_member(&id, &name)?;
                        Ok(format!("Removed {name}. Its task and branch stay for the user."))
                    }
                    other => Err(IdeError::invalid(format!(
                        "unknown action {other}: use add, track, status, model, title, remove, agents or guide"
                    ))),
                }
            }
            other => Err(IdeError::invalid(format!("unknown swarm tool {other}"))),
        }
    }

    /// Switches a member (or the caller) to another model, effort, or agent while keeping its
    /// conversation history. Wakes another waiting/limited member so it resumes unfinished work.
    async fn switch_member_model(&self, id: &str, caller: &str, args: &Value) -> IdeResult<String> {
        let s = |k: &str| args.get(k).and_then(Value::as_str).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        let target_name = s("name").map(|n| n.to_lowercase()).unwrap_or_else(|| caller.to_owned());
        let new_agent = s("agent").or_else(|| s("provider"));
        let new_model = s("model");
        let new_effort = s("effort");
        let reason = s("reason");
        if new_agent.is_none() && new_model.is_none() && new_effort.is_none() {
            return Err(IdeError::invalid("specify at least one of `model`, `effort` or `agent`"));
        }
        let (member, coordinator_id) = {
            let runs = self.swarms.runs.lock();
            let run = runs.get(id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
            if run.swarm.member(caller).is_some_and(|m| m.removed) {
                return Err(IdeError::invalid("you were removed from the swarm"));
            }
            if run.swarm.state == SwarmState::Stopped {
                return Err(IdeError::invalid("the user stopped the swarm"));
            }
            let member = run
                .swarm
                .member(&target_name)
                .cloned()
                .filter(|m| !m.removed)
                .ok_or_else(|| IdeError::not_found(format!("no member {target_name}")))?;
            if caller != COORDINATOR && target_name != caller && member.parent.as_deref() != Some(caller) {
                return Err(IdeError::invalid("you can switch only yourself or the helpers you added"));
            }
            (member, run.swarm.coordinator.clone())
        };
        let task_id =
            member.task.clone().ok_or_else(|| IdeError::invalid(format!("{target_name} has not started yet")))?;
        if let Some(view) = self.task_view(&task_id) {
            if view.status == AgentStatus::Archived {
                return Err(IdeError::invalid(format!("{target_name} is archived")));
            }
            if target_name != caller && view.busy {
                return Err(IdeError::invalid(format!(
                    "wait until {target_name} finishes its turn before switching its model"
                )));
            }
        }
        let provider = new_agent.clone().unwrap_or_else(|| member.provider.clone());
        if !self.has_provider(&provider) {
            return Err(IdeError::invalid(format!("unknown agent {provider}")));
        }
        let switching_provider = provider != member.provider;
        let task_config =
            if switching_provider { Vec::new() } else { self.task(&task_id)?.state.lock().task.config.clone() };
        let known = self.shared.known_config(&provider);
        if let Some(model) = new_model.as_deref() {
            let models: Vec<String> = [known.as_slice(), task_config.as_slice()]
                .iter()
                .find_map(|options| options.iter().find(|o| o.category.as_deref() == Some("model")))
                .map(|o| o.values.iter().map(|v| v.value.clone()).collect())
                .unwrap_or_default();
            if !models.is_empty() && !models.iter().any(|v| v == model) {
                return Err(IdeError::invalid(format!(
                    "{provider} has no model {model}; use one of {}",
                    models.join(", ")
                )));
            }
        }
        let mut desc_parts = vec![provider.clone()];
        if let Some(m) = new_model.as_deref() {
            desc_parts.push(m.to_owned());
        }
        if let Some(e) = new_effort.as_deref() {
            desc_parts.push(format!("effort {e}"));
        }
        let desc = desc_parts.join(" · ");
        let why = reason.as_deref().map(|r| format!(" ({r})")).unwrap_or_default();
        let wake_notice = format!(
            "{NOTICE_PREFIX}You were switched to {desc}{why}, keeping your conversation. Resume any unfinished work, post on the board when done, then end your turn."
        );

        if switching_provider {
            let coordinator = self.task(&coordinator_id)?.state.lock().task.clone();
            let target_config =
                self.member_config(&provider, new_model.as_deref(), new_effort.as_deref(), &coordinator);
            let prompt = AgentPrompt {
                text: wake_notice,
                target_provider: Some(provider.clone()),
                target_config,
                ..Default::default()
            };
            self.prompt(&task_id, prompt, false).await?;
            let mut runs = self.swarms.runs.lock();
            if let Some(run) = runs.get_mut(id) {
                if let Some(m) = run.swarm.member_mut(&target_name) {
                    m.provider = provider.clone();
                    m.model = new_model.clone();
                    m.effort = new_effort.clone();
                }
                let seen = run.seen.entry(target_name.clone()).or_default();
                seen.busy = true;
                seen.head_at_start = run.swarm.head;
                seen.broadcast = true;
                self.post_locked(run, SYSTEM_AUTHOR, &format!("{target_name} switched to {desc}{why}."));
            }
        } else {
            if let Some(model) = new_model.as_deref() {
                let opt_id = [task_config.as_slice(), known.as_slice()]
                    .iter()
                    .find_map(|opts| opts.iter().find(|o| o.category.as_deref() == Some("model")))
                    .map(|o| o.id.clone())
                    .ok_or_else(|| IdeError::invalid(format!("{provider} has no selectable model option")))?;
                self.set_config(&task_id, &opt_id, model.to_owned()).await?;
            }
            if let Some(effort) = new_effort.as_deref() {
                let session_opts = self.shared.session_config(&provider, &[]);
                let opt_id = [task_config.as_slice(), session_opts.as_slice()]
                    .iter()
                    .find_map(|opts| opts.iter().find(|o| is_effort_option(o)))
                    .map(|o| o.id.clone())
                    .ok_or_else(|| IdeError::invalid(format!("{provider} has no selectable effort option")))?;
                self.set_config(&task_id, &opt_id, effort.to_owned()).await?;
            }
            {
                let mut runs = self.swarms.runs.lock();
                if let Some(run) = runs.get_mut(id) {
                    if let Some(m) = run.swarm.member_mut(&target_name) {
                        if let Some(model) = &new_model {
                            m.model = Some(model.clone());
                        }
                        if let Some(effort) = &new_effort {
                            m.effort = Some(effort.clone());
                        }
                    }
                    self.post_locked(run, SYSTEM_AUTHOR, &format!("{target_name} switched to {desc}{why}."));
                }
            }
            if target_name != caller {
                let prompt = AgentPrompt { text: wake_notice, ..Default::default() };
                if let Err(e) = self.prompt(&task_id, prompt, false).await {
                    tracing::warn!("waking swarm member {task_id} after model switch: {e}");
                } else {
                    let mut runs = self.swarms.runs.lock();
                    if let Some(run) = runs.get_mut(id) {
                        let seen = run.seen.entry(target_name.clone()).or_default();
                        seen.busy = true;
                        seen.head_at_start = run.swarm.head;
                        seen.broadcast = true;
                    }
                }
            }
        }
        Ok(format!("Switched {target_name} to {desc}{why}."))
    }

    fn track_swarm_work(&self, id: &str, author: &str, args: &Value) -> IdeResult<String> {
        if author != COORDINATOR {
            return Err(IdeError::invalid("only the coordinator can track work"));
        }
        let items: Vec<SwarmWorkItem> = serde_json::from_value(args["items"].clone())
            .map_err(|e| IdeError::invalid(format!("invalid work items: {e}")))?;
        if items.is_empty() || items.len() > 64 {
            return Err(IdeError::invalid("track 1 to 64 work items at a time"));
        }
        let mut runs = self.swarms.runs.lock();
        let run = runs.get_mut(id).ok_or_else(|| IdeError::not_found("the swarm no longer exists"))?;
        if run.swarm.state == SwarmState::Stopped {
            return Err(IdeError::invalid("the user stopped the swarm"));
        }
        let mut seen = HashSet::new();
        for item in &items {
            if [&item.id, &item.title, &item.thread].iter().any(|s| s.trim().is_empty() || s.len() > 512)
                || item.summary.len() > 4096
                || !seen.insert(&item.id)
                || run.swarm.member(&item.owner).is_none()
                || item.waiting_on.as_ref().is_some_and(|name| name == &item.owner || run.swarm.member(name).is_none())
            {
                return Err(IdeError::invalid("use unique item ids, a title, a thread and valid member names"));
            }
        }
        let latest = latest_work(&run.posts);
        let changes: Vec<_> = items.into_iter().filter(|item| latest.get(item.id.as_str()) != Some(&item)).collect();
        if changes.is_empty() {
            return Ok("Work items are up to date.".into());
        }
        let message = changes
            .iter()
            .map(|item| format!("- {} ({}, {:?}) {}", item.title, item.owner, item.state, item.summary))
            .collect::<Vec<_>>()
            .join("\n");
        let seq = self.record_post(run, author, &message, changes);
        Ok(format!("Work items updated in #{seq}."))
    }

    fn swarm_status_text(&self, id: &str) -> String {
        let runs = self.swarms.runs.lock();
        let Some(run) = runs.get(id) else { return "The swarm no longer exists.".into() };
        let mut lines =
            vec![format!("Swarm \"{}\": {:?}, board at #{}.", run.swarm.title, run.swarm.state, run.swarm.head)];
        for m in &run.swarm.members {
            let view = m.task.as_deref().and_then(|t| self.task_view(t));
            let state = match (&view, m.removed) {
                (_, true) => "removed".to_owned(),
                (None, _) if m.queued => "waiting for a free place on a machine".to_owned(),
                (None, _) => "starting".to_owned(),
                (Some(v), _) => match v.status {
                    AgentStatus::Starting | AgentStatus::Running => "working".to_owned(),
                    AgentStatus::NeedsInput => "waiting for the user's approval".to_owned(),
                    AgentStatus::Failed => format!("failed: {}", v.error.clone().unwrap_or_default()),
                    AgentStatus::Limited => "usage limit reached".to_owned(),
                    AgentStatus::Archived => "archived".to_owned(),
                    AgentStatus::Ready => "waiting".to_owned(),
                },
            };
            let mut branch = view.and_then(|v| v.branch).map(|b| format!(", branch {b}")).unwrap_or_default();
            if let Some(label) = &m.machine_label {
                branch.push_str(&format!(", on {label}"));
            }
            lines.push(format!(
                "- {} ({}{}{}{}): {state}; read up to #{}, last post #{}",
                m.name,
                m.provider,
                m.model.as_deref().map(|x| format!(" · {x}")).unwrap_or_default(),
                m.effort.as_deref().map(|x| format!(" · effort {x}")).unwrap_or_default(),
                branch,
                m.read_seq,
                m.post_seq
            ));
        }
        let work = latest_work(&run.posts);
        if !work.is_empty() {
            lines.push(format!("Tracked work: {}", json!(work)));
        }
        lines.join("\n")
    }

    fn swarm_agents_text(&self) -> String {
        let mut lines = vec!["Agents a member can use (`agent` is the id):".to_owned()];
        for p in self.providers() {
            if !p.installed {
                continue;
            }
            let models: Vec<String> = self
                .shared
                .known_config(&p.id)
                .iter()
                .find(|o| o.category.as_deref() == Some("model"))
                .map(|o| o.values.iter().map(|v| v.value.clone()).collect())
                .unwrap_or_default();
            let models = if models.is_empty() { String::new() } else { format!("; models: {}", models.join(", ")) };
            let efforts: Vec<String> = self
                .shared
                .session_config(&p.id, &[])
                .iter()
                .find(|o| is_effort_option(o))
                .map(|o| o.values.iter().map(|v| v.value.clone()).collect())
                .unwrap_or_default();
            let efforts = if efforts.is_empty() { String::new() } else { format!("; efforts: {}", efforts.join(", ")) };
            lines.push(format!("- {} ({}){models}{efforts}", p.id, p.name));
        }
        let settings = self.swarm_settings();
        let busy = self.busy_by_machine();
        let here = settings.machine(SWARM_LOCAL_MACHINE);
        lines.push("Machines a member can run on (`machine`):".to_owned());
        let room = |enabled: bool, parallel: u32, busy: usize| {
            if enabled {
                format!("{} of {parallel} places free", (parallel as usize).saturating_sub(busy))
            } else {
                "turned off".to_owned()
            }
        };
        lines.push(format!(
            "- {LOCAL_HANDLE}: {}",
            room(here.enabled, here.parallel, busy.get(&None).copied().unwrap_or(0))
        ));
        for m in self.machines().map(|m| m.list()).unwrap_or_default() {
            let ms = settings.machine(&m.id);
            if !ms.enabled {
                continue;
            }
            lines.push(format!(
                "- {} ({}): {}; its agents are checked when a member is added",
                m.handle(),
                m.label,
                room(true, ms.parallel, busy.get(&Some(m.id.clone())).copied().unwrap_or(0))
            ));
        }
        lines.join("\n")
    }

    /// Drops the swarm a deleted coordinator task held, with its board, or takes a deleted
    /// member off its swarm as [`Self::swarm_remove_member`] does.
    pub(crate) fn forget_swarm_of(&self, task: &AgentTask) {
        let Some(seat) = task.swarm.as_deref() else { return };
        if !seat.is_coordinator() {
            let holds_seat = self
                .swarms
                .runs
                .lock()
                .get(&seat.swarm_id)
                .and_then(|r| r.swarm.member(&seat.member))
                .is_some_and(|m| !m.removed && m.task.as_deref() == Some(task.id.as_str()));
            if holds_seat && let Err(e) = self.swarm_remove_member(&seat.swarm_id, &seat.member) {
                tracing::debug!("taking deleted swarm member {} off: {e}", seat.member);
            }
            return;
        }
        if self.swarms.runs.lock().remove(&seat.swarm_id).is_some() {
            let _ = std::fs::remove_dir_all(self.swarms.folder(&seat.swarm_id));
            self.shared.emit(crate::AgentEvent::SwarmRemoved { swarm: seat.swarm_id.clone() });
        }
    }
}

/// A machine members may run on, as Settings and the composer show it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMachineInfo {
    /// [`SWARM_LOCAL_MACHINE`] for this computer, else the SSH configuration's id.
    pub id: String,
    pub label: String,
    /// How the coordinator and `@` name it.
    pub handle: String,
    pub enabled: bool,
    pub parallel: u32,
    /// Members working there now.
    pub working: u32,
}

/// A machine as the scheduler sees it for one member.
#[derive(Clone, Debug)]
pub(crate) struct Slot {
    /// `None` for this computer.
    pub machine: Option<crate::machines::Machine>,
    pub enabled: bool,
    pub parallel: usize,
    /// Members working there now.
    pub busy: usize,
    /// The member's agent is there and allowed.
    pub fits: bool,
}

fn slot_label(slot: &Slot) -> String {
    slot.machine.as_ref().map_or_else(|| "this computer".to_owned(), |m| m.label.clone())
}

/// Where a member goes among `slots` (this computer first): `want`'s machine, or with `None` this
/// computer while it has room (nothing to copy), else the machine with the most room that has the
/// agent. `Ok(None)`: it waits for a free place; `Err`: it
/// can't run where asked, or anywhere.
pub(crate) fn place(want: Option<&str>, slots: &[Slot]) -> Result<Option<usize>, String> {
    let free = |i: usize| slots[i].busy < slots[i].parallel;
    match want {
        Some(want) => {
            let i = slots
                .iter()
                .position(|s| s.machine.as_ref().map_or(want == LOCAL_HANDLE, |m| m.id == want))
                .ok_or_else(|| format!("no machine {want}"))?;
            let slot = &slots[i];
            if !slot.enabled {
                return Err(format!("{} is turned off for swarms in Settings › Agents › Swarm", slot_label(slot)));
            }
            if !slot.fits {
                return Err(format!("this agent is not installed on {}, or not allowed there", slot_label(slot)));
            }
            Ok(free(i).then_some(i))
        }
        None => {
            let fit: Vec<usize> = (0..slots.len()).filter(|&i| slots[i].enabled && slots[i].fits).collect();
            if fit.is_empty() {
                return Err("no machine turned on for swarms has this agent".into());
            }
            if slots[0].machine.is_none() && fit.contains(&0) && free(0) {
                return Ok(Some(0));
            }
            Ok(fit
                .into_iter()
                .filter(|&i| free(i))
                .max_by_key(|&i| (slots[i].parallel - slots[i].busy, std::cmp::Reverse(i))))
        }
    }
}

/// Filled in with the member's branch right before its first message goes out.
pub(crate) const BRANCH_PLACEHOLDER: &str = "\u{1}branch\u{1}";

pub(crate) fn fill_branch(preface: &str, branch: Option<&str>) -> String {
    preface.replace(BRANCH_PLACEHOLDER, branch.unwrap_or("your branch"))
}

/// The option that sets how hard the agent thinks.
fn is_effort_option(o: &crate::AgentConfigOption) -> bool {
    o.category.as_deref() == Some("thought_level") || matches!(o.id.as_str(), "effort" | "reasoning_effort")
}

fn parse_members(args: &Value) -> IdeResult<Vec<NewMember>> {
    let list = args.get("members").and_then(Value::as_array).ok_or_else(|| {
        IdeError::invalid(
            "`members` is required: [{name, owns, brief, agent?, model?, effort?, workspace?, n?, tasks?}]",
        )
    })?;
    let mut out = Vec::with_capacity(list.len());
    for m in list {
        let s = |k: &str| m.get(k).and_then(Value::as_str).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        let workspace = match s("workspace").as_deref() {
            None | Some("own" | "worktree" | "branch" | "clone") => SwarmWorkspace::Own,
            Some("shared" | "share") => SwarmWorkspace::Shared,
            Some("scratch") => SwarmWorkspace::Scratch,
            Some(other) => {
                return Err(IdeError::invalid(format!("unknown workspace {other}: use own, shared or scratch")));
            }
        };
        let base_name = s("name").unwrap_or_default().to_lowercase();
        let base_owns = s("owns").unwrap_or_default();
        let base_brief = s("brief").unwrap_or_default();
        let provider = s("agent").or_else(|| s("provider"));
        let model = s("model");
        let effort = s("effort");
        let machine = s("machine");
        let count = match m.get("n") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let n = v.as_u64().ok_or_else(|| IdeError::invalid("`n` must be a positive integer"))?;
                if n == 0 || n as usize > MAX_WORKERS {
                    return Err(IdeError::invalid(format!("`n` must be between 1 and {MAX_WORKERS}")));
                }
                Some(n as usize)
            }
        };
        let tasks = match m.get("tasks") {
            None | Some(Value::Null) => None,
            Some(v) => {
                let arr = v.as_array().ok_or_else(|| IdeError::invalid("`tasks` must be an array of strings"))?;
                if arr.is_empty() || arr.len() > MAX_WORKERS {
                    return Err(IdeError::invalid(format!("`tasks` must have 1 to {MAX_WORKERS} items")));
                }
                let mut items = Vec::with_capacity(arr.len());
                for item in arr {
                    let t = item
                        .as_str()
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .ok_or_else(|| IdeError::invalid("every item in `tasks` must be a non-empty string"))?;
                    items.push(t.to_owned());
                }
                Some(items)
            }
        };
        if count.is_some() && tasks.is_some() {
            return Err(IdeError::invalid("set either `n` or `tasks` on a member, not both"));
        }
        if let Some(tasks) = tasks {
            for (i, slice) in tasks.into_iter().enumerate() {
                let owns = if base_owns.is_empty() { slice.clone() } else { format!("{base_owns}: {slice}") };
                let brief = if base_brief.is_empty() {
                    String::new()
                } else {
                    format!("{base_brief}\n\nAssigned target: {slice}")
                };
                out.push(NewMember {
                    name: format!("{base_name}-{}", i + 1),
                    owns,
                    brief,
                    provider: provider.clone(),
                    model: model.clone(),
                    effort: effort.clone(),
                    workspace,
                    machine: machine.clone(),
                });
            }
        } else if let Some(n) = count {
            if n == 1 {
                out.push(NewMember {
                    name: base_name,
                    owns: base_owns,
                    brief: base_brief,
                    provider,
                    model,
                    effort,
                    workspace,
                    machine,
                });
            } else {
                for i in 1..=n {
                    out.push(NewMember {
                        name: format!("{base_name}-{i}"),
                        owns: base_owns.clone(),
                        brief: base_brief.clone(),
                        provider: provider.clone(),
                        model: model.clone(),
                        effort: effort.clone(),
                        workspace,
                        machine: machine.clone(),
                    });
                }
            }
        } else {
            out.push(NewMember {
                name: base_name,
                owns: base_owns,
                brief: base_brief,
                provider,
                model,
                effort,
                workspace,
                machine,
            });
        }
    }
    Ok(out)
}

/// The tools of the private Swarm endpoint.
pub fn tool_schemas() -> Vec<(&'static str, &'static str, Value, bool)> {
    let member = json!({
        "type": "object",
        "properties": {
            "name": { "type": "string", "description": "Role name: lowercase letters, digits and dashes (api, docs, reviewer)" },
            "owns": { "type": "string", "description": "One line: the files, module or question it owns" },
            "brief": { "type": "string", "description": "Everything the member knows about its job: what it owns, what it must not touch, the facts it needs, what done means and whom to tell" },
            "agent": { "type": "string", "description": "Agent id from swarm{action:\"agents\"}; your own agent when omitted" },
            "model": { "type": "string", "description": "Model for that agent; its default when omitted" },
            "effort": { "type": "string", "description": "Thinking effort for that agent, such as low, medium, high; its default when omitted. Set it only when the user asks for one" },
            "workspace": { "type": "string", "enum": ["own", "shared", "scratch"], "description": "scratch: a private folder with no Git transfer for web research and tasks independent of the project; own: a worktree on its own branch (members who change files, the default); shared: the coordinator's folder (readers and reviewers)" },
            "machine": { "type": "string", "description": "Where it runs: this-computer, a machine from swarm{action:\"agents\"}, or auto (the default: this computer while it has room, else the machine with the most room)" },
            "n": { "type": "integer", "description": "Optional number of homogeneous copies to spawn (<name>-1 through <name>-<n>) sharing one brief" },
            "tasks": { "type": "array", "items": { "type": "string" }, "description": "Optional per-member slice targets to spawn a sharded group (<name>-1 through <name>-<k>), each combining the shared brief with its target" }
        },
        "required": ["name", "brief"]
    });
    vec![
        (
            "swarm",
            "Manage the swarm this task belongs to. `add` starts members right away, each with its brief (the coordinator adds members; a member adds helpers that report to it); `model` switches a waiting or limited member (or yourself) to another model, effort or agent while keeping its conversation; `title` renames the swarm (coordinator); `remove` takes one off (a member removes only its own helpers); `status` lists the members and what they are doing; `agents` lists the agents, models and machines a member can use; `guide` repeats how a swarm works.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["add", "track", "status", "model", "title", "remove", "agents", "guide"] },
                    "items": {"type":"array","description":"track (coordinator): upsert entire work items by stable id. waitingOn names a member.","items":{
                        "type":"object","required":["id","thread","title","owner","state"],
                        "properties":{"id":{"type":"string"},"thread":{"type":"string"},"title":{"type":"string"},
                        "owner":{"type":"string"},"state":{"type":"string","enum":["planned","running","inReview","blocked","done"]},
                        "summary":{"type":"string"},"waitingOn":{"type":"string"}}}},
                    "title": { "type": "string", "description": "add/title (coordinator): names the swarm, a few words the user will recognize" },
                    "members": { "type": "array", "items": member, "description": "add: the members" },
                    "name": { "type": "string", "description": "remove/model: the member (model defaults to yourself when omitted)" },
                    "agent": { "type": "string", "description": "model: target agent id from swarm{action:\"agents\"}; keeps the current agent when omitted" },
                    "model": { "type": "string", "description": "model: target model value" },
                    "effort": { "type": "string", "description": "model: target thinking effort" },
                    "reason": { "type": "string", "description": "model: why the member is being switched (e.g. usage limit, user request)" }
                },
                "required": ["action"]
            }),
            false,
        ),
        (
            "post_message",
            "Post on the swarm's board. `@name` wakes that member, `@all` everyone, `@tester` the tester-N group; mention only who must act next. Cite earlier posts by number (#12).",
            json!({
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            }),
            false,
        ),
        (
            "read_board",
            "Read the swarm's board: the posts you have not read, or those after `since`.",
            json!({
                "type": "object",
                "properties": { "since": { "type": "integer", "description": "Read the posts after this number" } }
            }),
            true,
        ),
    ]
}

/// A folder under `dir` for the swarms of the project whose tasks are kept in `store_dir`.
pub(crate) fn dir_for(store_dir: &Path) -> PathBuf {
    store_dir.join("swarms")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn post(seq: u32, author: &str, text: &str) -> SwarmPost {
        SwarmPost {
            seq,
            author: author.into(),
            text: text.into(),
            time_ms: 0.0,
            mentions: mentions(text),
            work_items: Vec::new(),
        }
    }

    fn member(name: &str) -> SwarmMember {
        SwarmMember {
            name: name.into(),
            task: Some(format!("task-{name}")),
            provider: "claude".into(),
            model: None,
            effort: None,
            workspace: SwarmWorkspace::Own,
            owns: String::new(),
            brief_seq: None,
            read_seq: 0,
            woken_seq: 0,
            post_seq: 0,
            removed: false,
            removed_seq: None,
            parent: None,
            want: None,
            machine: None,
            machine_label: None,
            queued: false,
        }
    }

    fn slot(machine: Option<&str>, parallel: usize, busy: usize, fits: bool) -> Slot {
        Slot {
            machine: machine.map(|id| crate::machines::Machine { id: id.into(), label: id.to_uppercase() }),
            enabled: true,
            parallel,
            busy,
            fits,
        }
    }

    #[test]
    fn a_member_goes_to_this_computer_first_then_where_there_is_most_room() {
        let slots = [slot(None, 4, 3, true), slot(Some("b1"), 8, 1, true), slot(Some("gpu"), 8, 2, false)];
        assert_eq!(place(None, &slots), Ok(Some(0)), "this computer while it has room");
        let slots = [slot(None, 2, 2, true), slot(Some("b1"), 4, 3, true), slot(Some("b2"), 4, 1, true)];
        assert_eq!(place(None, &slots), Ok(Some(2)), "then the machine with the most room");
        let slots = [slot(None, 2, 0, false), slot(Some("b1"), 4, 1, true)];
        assert_eq!(place(None, &slots), Ok(Some(1)), "an agent this computer may not run goes elsewhere");
        let full = [slot(None, 2, 2, true), slot(Some("b1"), 1, 1, true)];
        assert_eq!(place(None, &full), Ok(None), "everything full: it waits");
        let none = [slot(None, 2, 0, false), slot(Some("b1"), 1, 0, false)];
        assert!(place(None, &none).is_err(), "no machine has the agent");
    }

    #[test]
    fn a_member_asked_for_a_machine_waits_there_or_says_why_it_cannot() {
        let mut slots = vec![slot(None, 4, 0, true), slot(Some("b1"), 1, 1, true), slot(Some("gpu"), 2, 0, false)];
        assert_eq!(place(Some("b1"), &slots), Ok(None), "full: it waits for b1");
        assert_eq!(place(Some(LOCAL_HANDLE), &slots), Ok(Some(0)));
        assert!(place(Some("gpu"), &slots).unwrap_err().contains("not installed on GPU"));
        slots[1].enabled = false;
        assert!(place(Some("b1"), &slots).unwrap_err().contains("turned off"));
        assert!(place(Some("nope"), &slots).is_err());
    }

    #[test]
    fn mentions_are_names_after_a_non_word_character() {
        assert_eq!(mentions("@api please, then @reviewer."), ["api", "reviewer"]);
        assert_eq!(mentions("mail me at a@b.com"), Vec::<String>::new());
        assert_eq!(mentions("@all @API @api"), ["all", "api"]);
        assert_eq!(mentions("(@tester-2) and @web-"), ["tester-2", "web"]);
        assert_eq!(mentions("@"), Vec::<String>::new());
    }

    #[test]
    fn a_group_mention_reaches_its_numbered_members() {
        let p = post(1, "coordinator", "@tester run them");
        assert!(addressed_to(&p, "tester-1"));
        assert!(addressed_to(&p, "tester"));
        assert!(!addressed_to(&p, "tester-x"));
        assert!(!addressed_to(&p, "testers-1"));
        assert!(addressed_to(&post(2, "x", "@all go"), "web"));
    }

    #[test]
    fn a_post_wakes_a_member_once_and_never_its_author() {
        let posts = vec![post(1, "coordinator", "@api build it"), post(2, "api", "@api note to self")];
        let mut m = member("api");
        assert_eq!(wake_trigger(&m, &posts).map(|p| p.seq), Some(1));
        m.woken_seq = 1;
        assert!(wake_trigger(&m, &posts).is_none(), "its own post does not wake it");
        let mut web = member("web");
        assert!(wake_trigger(&web, &posts).is_none());
        web.read_seq = 5;
        let later = vec![post(4, "api", "@web done")];
        assert!(wake_trigger(&web, &later).is_none(), "already read");
    }

    #[test]
    fn a_stall_is_reported_once_per_actionable_work_update() {
        let mut posts = vec![post(1, "api", "Finished my part")];
        assert!(stall_notice(&posts).is_none());
        let update = |seq, state, waiting_on| {
            let mut p = post(seq, COORDINATOR, "Review");
            p.work_items = vec![SwarmWorkItem {
                id: "review".into(),
                title: "Review".into(),
                thread: "API".into(),
                owner: "api".into(),
                summary: String::new(),
                state,
                waiting_on,
            }];
            p
        };
        posts.push(update(2, SwarmWorkState::InReview, None));
        let notice = stall_notice(&posts).unwrap();
        assert!(notice.contains("#2"));
        posts.push(post(3, SYSTEM_AUTHOR, &notice));
        posts.push(post(4, COORDINATOR, "Waiting for review"));
        assert!(stall_notice(&posts).is_none());
        posts.push(update(5, SwarmWorkState::Blocked, None));
        assert!(stall_notice(&posts).is_none(), "waiting for the user or an external event");
        posts.push(update(6, SwarmWorkState::Blocked, Some("tester".into())));
        assert!(stall_notice(&posts).unwrap().contains("#6"));
        posts.push(update(7, SwarmWorkState::Done, None));
        assert!(stall_notice(&posts).is_none());
    }

    #[test]
    fn a_finished_swarm_waits_for_every_turn_and_read_post() {
        let swarm = AgentSwarm {
            id: "s".into(),
            title: "T".into(),
            coordinator: "c".into(),
            project_root: None,
            state: SwarmState::Running,
            created_ms: 0.0,
            head: 0,
            members: vec![member(COORDINATOR), member("api")],
        };
        let view = |status: AgentStatus| TaskView {
            status,
            busy: matches!(status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput),
            error: None,
            updated_ms: 0.0,
            branch: None,
        };
        let all_ready = |statuses: &[(&str, AgentStatus)]| -> HashMap<String, TaskView> {
            statuses.iter().map(|(name, status)| ((*name).to_owned(), view(*status))).collect()
        };
        let views = all_ready(&[(COORDINATOR, AgentStatus::Ready), ("api", AgentStatus::Ready)]);
        assert!(swarm_finished(&swarm, &views, &[], false));
        assert!(!swarm_finished(&swarm, &views, &[], true), "a decided wake is still pending");
        let working = all_ready(&[(COORDINATOR, AgentStatus::Ready), ("api", AgentStatus::Running)]);
        assert!(!swarm_finished(&swarm, &working, &[], false));
        let busy_coordinator = all_ready(&[(COORDINATOR, AgentStatus::Running), ("api", AgentStatus::Ready)]);
        assert!(!swarm_finished(&swarm, &busy_coordinator, &[], false));

        let mut posts = vec![post(1, "api", "@coordinator report")];
        assert!(!swarm_finished(&swarm, &views, &posts, false), "unread report keeps it running");
        let mut read = swarm.clone();
        read.member_mut(COORDINATOR).unwrap().read_seq = 1;
        assert!(swarm_finished(&read, &views, &posts, false));
        posts.push(post(2, COORDINATOR, "@api follow up"));
        assert!(!swarm_finished(&read, &views, &posts, false), "unread mention wakes the worker");
        read.member_mut("api").unwrap().read_seq = 2;
        assert!(swarm_finished(&read, &views, &posts, false));

        let mut track = post(3, COORDINATOR, "Review");
        track.work_items = vec![SwarmWorkItem {
            id: "review".into(),
            title: "Review".into(),
            thread: "API".into(),
            owner: "api".into(),
            summary: String::new(),
            state: SwarmWorkState::InReview,
            waiting_on: None,
        }];
        let tracked = agent_swarm_with_posts(&swarm, &[track]);
        assert!(!swarm_finished(&tracked.0, &views, &tracked.1, false), "a pending stall reminder keeps it running");

        let lone = AgentSwarm { members: vec![member(COORDINATOR)], ..swarm.clone() };
        assert!(!swarm_finished(&lone, &all_ready(&[(COORDINATOR, AgentStatus::Ready)]), &[], false));
    }

    #[test]
    fn a_members_post_reopens_a_finished_swarm() {
        assert!(reopens(SwarmState::Done, COORDINATOR));
        assert!(reopens(SwarmState::Done, "api"));
        assert!(!reopens(SwarmState::Done, SYSTEM_AUTHOR));
        assert!(!reopens(SwarmState::Stopped, COORDINATOR));
        assert!(!reopens(SwarmState::Running, COORDINATOR));
    }

    fn agent_swarm_with_posts(swarm: &AgentSwarm, posts: &[SwarmPost]) -> (AgentSwarm, Vec<SwarmPost>) {
        let mut swarm = swarm.clone();
        let head = posts.iter().map(|p| p.seq).max().unwrap_or(0);
        swarm.head = head;
        if let Some(c) = swarm.member_mut(COORDINATOR) {
            c.read_seq = head;
            c.post_seq = head;
        }
        (swarm, posts.to_vec())
    }

    #[test]
    fn member_names_are_lowercase_roles() {
        assert!(valid_name("api"));
        assert!(valid_name("tester-2"));
        assert!(valid_name("db_migrations"));
        for bad in ["", "Api", "1api", "api-", "all", "coordinator", "you", "a b", "x".repeat(33).as_str()] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn members_parse_from_the_tool_arguments() {
        let args = json!({ "members": [
            { "name": "API", "brief": "build", "agent": "codex", "workspace": "worktree" },
            { "name": "reviewer", "brief": "review", "workspace": "shared", "model": "opus", "effort": "high" }
        ]});
        let members = parse_members(&args).unwrap();
        assert_eq!(members[0].name, "api");
        assert_eq!(members[0].provider.as_deref(), Some("codex"));
        assert_eq!(members[0].workspace, SwarmWorkspace::Own);
        assert_eq!(members[1].workspace, SwarmWorkspace::Shared);
        assert_eq!(members[1].model.as_deref(), Some("opus"));
        assert_eq!(members[1].effort.as_deref(), Some("high"));
        assert_eq!(members[0].effort, None);
        assert!(parse_members(&json!({ "members": [{ "name": "a", "brief": "b", "workspace": "cloud" }] })).is_err());
    }

    #[test]
    fn members_expand_homogeneous_n_and_sharded_tasks() {
        let copies = parse_members(&json!({ "members": [
            { "name": "tester", "owns": "e2e", "brief": "run suite", "n": 2 }
        ]}))
        .unwrap();
        assert_eq!(copies.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["tester-1", "tester-2"]);
        assert_eq!(copies[0].brief, "run suite");
        assert_eq!(copies[1].owns, "e2e");

        let single = parse_members(&json!({ "members": [
            { "name": "solo", "brief": "work", "n": 1 }
        ]}))
        .unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].name, "solo");

        let sharded = parse_members(&json!({ "members": [
            { "name": "audit", "owns": "crates", "brief": "check safety", "tasks": ["auth", "billing"] }
        ]}))
        .unwrap();
        assert_eq!(sharded.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["audit-1", "audit-2"]);
        assert_eq!(sharded[0].owns, "crates: auth");
        assert!(sharded[1].brief.contains("Assigned target: billing"));

        assert!(parse_members(&json!({ "members": [{ "name": "x", "brief": "b", "n": 2, "tasks": ["a"] }] })).is_err());
        assert!(parse_members(&json!({ "members": [{ "name": "x", "brief": "b", "n": 0 }] })).is_err());
        assert!(parse_members(&json!({ "members": [{ "name": "x", "brief": "b", "tasks": [] }] })).is_err());
    }

    #[test]
    fn the_member_preface_names_its_branch_and_roster() {
        let swarm = AgentSwarm {
            id: "s".into(),
            title: "OAuth".into(),
            coordinator: "c".into(),
            project_root: None,
            state: SwarmState::Running,
            created_ms: 0.0,
            head: 0,
            members: vec![member("coordinator"), member("api")],
        };
        let text = fill_branch(
            &member_preface(&swarm, "api", "coordinator", Some(BRANCH_PLACEHOLDER), SwarmWorkspace::Own, None),
            Some("agent/api"),
        );
        assert!(text.contains("You are \"api\""));
        assert!(text.contains("Members: coordinator, api."));
        assert!(text.contains("branch `agent/api`"));
        let shared = member_preface(&swarm, "api-1", "api", None, SwarmWorkspace::Shared, None);
        assert!(shared.contains("You report to api."));
        assert!(shared.contains("`@api [done]"));
        assert!(shared.contains("coordinator's folder"));
    }
}
