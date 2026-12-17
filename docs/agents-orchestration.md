# OpenIDEA multi-agent orchestration: design and first implementation

Status: work in progress on branch `openidea_agents`.
Scope of this document: desktop-first orchestration UX (the plan's phase 1), the web-served UI at `:9090` (phase 2), and the shared foundation the future mobile/TUI surfaces reuse. Decisions in this document follow the research reports in `.orchestration-reports/` and a 3-way design quorum (votes A: ide-native, B: cockpit, C: window-first).

## Product goal

The IDE remains a regular IDE, but the primary workflow becomes: several AI coding agents (jcode, Codex, Claude Code, others via ACP) work in parallel, each in its own git worktree of the same repo (or another workspace root). The person orchestrates by jumping between agent chats; each jump lands in the right project context: the git log, commit tool window, file explorer, run configurations and problems all belong to the window's worktree.

Later phases reuse the same state model over the web (LAN, port 9090, any machine with the IP and port) and on a TUI. Mobile-friendly follows from the same list-first board.

## What exists today (research citations)

- **ACP layer**: `crates/ide-agent/src/acp/` speaks ACP v1 and v2, normalization, discovery. Native drivers: `codex app-server` (`native/codex/`), Claude stream-json (`native/claude/`), Copilot (`native/copilot/`). Any ACP-speaking agent can be added via `<config>/agents/<id>.toml` (`provider.rs`, `registry.rs`). **jcode is not a built-in provider yet**; its `jcode acp` adapter speaks ACP v1 (verified by hand: initialize handshake works, `agentInfo.name = jcode`, capabilities include session fork/resume).
- **Worktrees**: `crates/ide-agent/src/worktree.rs::create_for_task` creates `git worktree add -b agent/<slug>` under `agent_worktrees_dir` (`project.rs:2651`: sibling `<repo>.worktrees/<slug>`), records an ownership marker `openidea-worktree.json` in the worktree's private git dir. `AgentTask` carries `cwd`, `branch`, `base_branch`, `base_commit`, `project_root`, `isolation`.
- **Per-window projects**: `Host.projects: RwLock<HashMap<window, Arc<Project>>>` (`lib.rs:170`); each `Project` has its own `AgentManager` built per root via `project_services` -> `take_or_build_project_agents` (`automations/mod.rs:445`) with `store_dir = data_dir/agents/<project_key(root)>`. Two windows on different roots have different managers and see each other's tasks through persistence only.
- **Frontend agents feature**: task tree with status groups/unread (`AgentsView.tsx`), sessions as editor tabs (`SessionEditor.tsx`, `SESSION_KIND`), lightweight aux windows for conversations (`taskWindows.ts`, only the view moves), cross-window draft sync, window groups (`windowGroups.ts`). `openTask` routes to lightweight windows only, never to project windows.
- **Web**: `openidea-server --web` (`ide-host/src/web_server/`) already serves the full workbench from a web dir with WebSocket IPC bridge (`webBridge.ts`), token auth, per-`?window=` label sessions, and `--host/--port/--web-dir/--project/--token` flags.

## Design decisions

### D1. Window-per-worktree is the orchestration unit (quorum C core + A chat tabs)

A window's project root is never silently re-targeted when the user jumps to a chat. Re-targeting destroys window context (editor tabs, git log scroll, run selection) and forces a project reload cycle per jump (indexing, LSP), the exact thing `windowGroups` restore machinery is careful about. Instead:

1. **Chats are editor tabs in their window** (existing `openTask` behaviour). Jumping to a chat in this window is instant.
2. **Worktree windows**: opening a task's worktree as a project window (new action `agents.openTaskInWorktreeWindow`) creates/focuses a window whose project is the task's worktree root. Its explorer/git/run tool windows follow that root by construction.
3. **Global task switcher** (`agents.taskSwitcher`, default `Cmd+Shift+T`): overlay listing every agent task across all open windows + unopened worktrees. Rows: status glyph, provider icon, title, branch, window indicator, unread badge. Enter focuses the task's window and activates its chat tab; for an unopened worktree it offers opening it as a window. Escape returns focus to source. This is the primary orchestration surface across windows, reachable from any window.
4. **Status strip**: the existing `AgentsStatus` status-bar item is extended with per-other-window status (dot + branch) so cross-worktree awareness is ambient. Click opens the switcher.

Reasons to prefer C's core over A's single-window re-targeting: the user said "the window defines the location" and the same IDE window is a stable context for git commits, file explorer and run configurations; per quorum C's argument, re-targeting churns built-up context. B's always-visible board is folded into the switcher + status strip: on desktop the task tree in the Agents tool window already covers in-window awareness; the switcher covers cross-window. A's editor-tab navigation stays as the in-window path.

The switcher is also the surface that ports to the web (a page overlay listing tasks of all sessions) and the TUI (same list) with no redesign.

### D2. A worktree window shares the owning project's agent store

Gap (from research): a window opened on `<repo>.worktrees/<slug>` gets a fresh `AgentManager` for that root and sees zero tasks (tasks persist under the parent root's project_key). A worktree window must operate on the owning project's tasks and sessions.

Decision: **`Host::open_project` adopts the owner's AgentManager for owned agent worktree roots.** When the root is an agent-owned worktree (ownership marker `openidea-worktree.json` in the worktree's git dir, `owner: openidea-agent`), the project opened on it reuses the agent manager of the owner project's root, so:

- `agent_subscribe` from the worktree window returns the parent's tasks; events fan out to all subscribers.
- Prompts, changes, accept-changes, terminals all act on the same task registry. The agent process keeps running in the parent's manager; only the view is per window (same principle as `taskWindows.ts`: windows own views, never tasks).
- No new protocol surface is needed: `agent_*` commands already go through `host.project(window)?.agents`.

Implementation sketch (backend, `ide-host`):

1. `worktree.rs`: expose `pub fn ownership_of(cwd: &Path) -> IdeResult<Option<OwnedWorktree>>` reading the marker from the worktree's git metadata dir. Pure fs + `Repo::discover`, no manager state.
2. `automations/mod.rs`: `take_or_build_project_agents` gains an owner resolution: if `ownership_of(root)` names an owner root, look up `self.headless_agents` / an `owner_agents: Mutex<HashMap<PathBuf, Arc<AgentManager>>>` registry for the canonical owner root and return that manager instead of building one; else fall back to normal construction (the owner project may not be open; its manager is built lazily on first worktree-window open and cached by root).
3. The worktree window's `Project` keeps its own root (explorer/git/run scope to the worktree), but its `agents` field points at the shared manager. Hooks already read `project_root` from `AgentPaths` at manager construction; a shared manager keeps the owner's root, which is what prompts/changes want (`AgentTask.cwd` carries the worktree path already).
4. Trust: owning a worktree grants no trust of its own. `ownership_of` reads the marker, then checks
   every field it carries against real git metadata: `repo_root` must be the worktree's own common
   dir owner, `worktree_root` must match the discovered root, and `project_root` must name a
   directory whose git metadata belongs to that owner repository. A marker that fails any check
   yields `None`, so a forged one selects no manager and unlocks nothing (asserted by
   `a_forged_marker_does_not_attach_another_projects_agent_manager`).

Detail handled in implementation: `take_or_build_project_agents` may run while the owner project is not open anywhere. The registry keyed by canonical owner root constructs the owner manager eagerly in that case (tasks persist under the owner's `project_key`, so both windows converge on the same task files), and does not require the owner project window to be open.

### D3. Window identity: task-bound launch

`Launch` (windows.rs) gains a task field so a worktree window opened for a task:

- is titled after the task (project name + branch, per D5)
- focuses that task's session tab on startup and on `openidea://launch` re-delivery (`consumePendingLaunch`, windows.ts)

### D4. Unread and attention across windows

Unread marks stay global per task (backend-owned, `task.unread`); the switcher shows them on rows. The waiting-on-user state jumps the row to the top group (same ordering as the Agents task tree status groups). `notifyAttention` currently only fires in the project window; with several project-class windows the switcher status dot covers awareness, and the balloon fires in the window holding that task's session tab open (tracked via the `detached` map pattern from `taskWindows.ts`).

### D5. Window title shows worktree

Project window titles become `repo (branch) - OpenIDEA` when the window's root is an agent worktree, driven from the ownership marker's branch plus project name. Status bar keeps the existing branch chip.

### D6. jcode as a first-class ACP agent (config-only)

No code change to `provider.rs` built-ins is required for jcode: the ACP registry/custom-agent TOML path (`<config>/agents/jcode.toml` with `command = ["jcode", "acp"]`) already supports any ACP binary. First implementation ships a detection entry so `jcode acp` appears in the provider list when the binary is on PATH (see `registry.rs` auto-detection of installed CLIs). Codex is already built-in (`Driver::Codex`).

### D7. Web serving at 9090

Already implemented upstream: `openidea-server --web --host 0.0.0.0 --port 9090 --web-dir dist --project <root>`. First implementation wires the operational path:

- `pnpm build` output (dist/) is served by the debug `openidea-server` binary built from this worktree.
- Launch recipe: `openidea-server --web --host 0.0.0.0 --port 9090 --web-dir dist/ --project <the openidea repo>` so the full workbench (agents tool window, chats, switcher) is reachable from `http://192.168.1.3:9090` on the LAN with token auth (token printed in server output, also `--token`).
- Verification: browser loads page, webBridge connects via `api/ws`, agents tool window lists tasks, chat renders.
- In web mode there is one window label per browser tab (`?window=` param); the switcher lists the same global task registry (all windows share one host), so the web surface is orchestration-complete day one.

Security notes carried from research: token in URL query leaks into history; LAN exposure grants trusted-command access (terminal, shell) to token holders; documented for the user, TLS termination left to a reverse proxy (out of scope).

## Implementation plan (first pass)

Phase A (backend, one worker):

1. `worktree.rs`: `ownership_of` marker reader.
2. `automations/mod.rs`: owner-manager registry + adoption in `take_or_build_project_agents`.
3. Ops: no new commands needed (`agent_*` already window-scoped through `host.project(window)`). Add `agent_task_window_hint`? Only if the frontend needs the worktree root's task binding; `AgentTask.cwd` already carries it.
4. Tests: unit test adoption (open project on worktree root -> same manager), marker parsing.

Phase B (frontend, one worker):

1. Action `agents.openTaskInWorktreeWindow` (context menu on task row + switcher row): opens/focuses the worktree project window via `windowOpenProject(task.cwd, newWindow=true)` then routes the session tab with a task-bound launch.
2. Task Switcher component (`src/features/agents/taskSwitcher/`): overlay per D1, keyboard-driven, status/unread from `useAgents`, window list from `windowGroups` + task registry.
3. `consumePendingLaunch` task field for focus-on-launch.
4. Status strip extension on `AgentsStatus`.
5. Tests: switcher filter/selection logic, action registration, launch task binding.

Phase C (web verification, coordinator):

1. `pnpm build`.
2. Launch `openidea-server --web --host 0.0.0.0 --port 9090 --web-dir dist --project <repo>`.
3. Browser check: page loads, connects, agents view works. Evidence captured for the user to follow at `http://192.168.1.3:9090`.

## Non-goals (this pass)

- TUI: only the state model is TUI-ready (global task registry + switcher list); no TUI is built.
- Mobile layout: web UI at 9090 is the desktop workbench; mobile-specific layouts come later.
- Multi-user auth on web (per-user tokens), TLS: out of scope, documented.
- Restructuring the Agents tool window into a board surface: the switcher + status strip cover orchestration; the existing tree remains the in-window surface.
- Any menu restructure needing a maintainer decision: `needs-decision` items are listed in the issue, not implemented.
