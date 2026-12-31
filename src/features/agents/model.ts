/** Pure helpers: task grouping, entry updates, labels. */
import { firstTurn } from "./historyPage";
import type {
  AgentEntry,
  AgentIcon,
  AgentStatus,
  AgentSubagentStatus,
  AgentSubagentSummary,
  AgentTask,
  AutomationRunStatus,
  InterruptionReason,
} from "@/bindings";
import { isIconName, logoIcon, type IconName } from "@/ui/icons";
import type { TaskSortBy } from "./taskListOptions";

export const SESSION_KIND = "agent-session";
export const COMPARE_KIND = "agent-compare";
export const HOME_KIND = "agent-home";
export const HOME_KEY = "agent:new";
export const AUTOMATIONS_KIND = "agent-automations";
export const AUTOMATIONS_KEY = "agent:automations";
export const OBSERVABILITY_KIND = "agent-observability";
export const OBSERVABILITY_KEY = "agent:observability";
export const TOOL_WINDOW = "agents";
/** MIME of a dragged agent task (a tree row or the docked conversation bar): the payload is the task id. */
export const TASK_DRAG = "application/x-openidea-agent-task";
/** MIME of a dragged custom agent task group header: the payload is the group id. */
export const GROUP_DRAG = "application/x-openidea-agent-group";
/** Settings › Agents › Agent Setup. */
export const REGISTRY_PAGE = "agents.list";
/** The Settings folder holding the agent pages. */
export const AGENTS_GROUP = "Agents";
/** Settings › Agents › Agent Plugins: composite agent bundles (skills, MCP, rules, hooks). */
export const AGENT_PLUGINS_PAGE = "agents.plugins";
/** Settings › Agents › MCP parent group. */
export const MCP_GROUP_PAGE = "agents.mcp";
/** Settings › Agents › MCP › External Servers. */
export const MCP_PAGE = "agents.mcp.servers";
/** Settings › Agents › MCP › IDE Server. */
export const IDE_MCP_PAGE = "agents.mcp.server";
/** Settings › Agents › Skills: every CLI's SKILL.md folders and their modes. */
export const SKILLS_PAGE = "agents.skills";
/** Settings › Agents › Memory: instructions, path-scoped rules, and auto-memories across agents. */
export const MEMORY_PAGE = "agents.memory";
/** Settings › Agents › Automations: background scheduler, OS login service, misfire & worktree GC. */
export const AUTOMATIONS_PAGE = "agents.automations";
/** Settings › Agents › Observability: local usage index, dead-weight thresholds, and OTLP export. */
export const OBSERVABILITY_PAGE = "agents.observability";
/** Settings › Agents › Command Rules. */
export const SWARM_PAGE = "agents.swarm";

export const POLICY_PAGE = "agents.policy";

export const sessionKey = (task: string) => `agent:${task}`;
/** Tab key of a subagent's own page: `agent:<task>/<subagent>`. */
export const subagentKey = (task: string, subagent: string) => `${sessionKey(task)}/${subagent}`;
/** Tree key of a subagent row under its task. */
export const subagentSection = (task: string, subagent: string) => `agent-sub:${task}:${subagent}`;
export const compareKey = (batchId: string) => `agent-compare:${batchId}`;
/** A task's Changes editor tab: its changed files and their diffs. */
export const USAGE_KIND = "agent-usage";
export const usageKey = (task: string) => `agent-usage:${task}`;
export const CHANGES_KIND = "agent-changes";
export const changesKey = (task: string) => `agent-changes:${task}`;

export const SWARM_KIND = "agent-swarm";
export const swarmKey = (id: string) => `agent-swarm:${id}`;

/** Key of a conversation in the entries store: the task's own, or its subagent `subagent`'s. */
export const entriesKey = (task: string, subagent: string | null) => (subagent ? `${task}/${subagent}` : task);

export type SubagentEntry = Extract<AgentEntry, { type: "subagent" }>;

/** The card of subagent `id` in its parent's `entries`. */
export const findSubagent = (entries: AgentEntry[] | undefined, id: string) =>
  entries?.find((e): e is SubagentEntry => e.type === "subagent" && e.id === id);

export const subagentWorking = (s: AgentSubagentStatus) => s === "running" || s === "needsInput";

/** "Explore", else what it was started for. */
export const subagentTitle = (e: SubagentEntry) => e.title ?? e.description ?? "Subagent";

/**
 * The one line a list shows for a subagent: the task it was given, else the agent's own title.
 * OpenCode names a child session after its first message, which is often the command it ran, so
 * the description it was started for reads better in a row.
 */
export const subagentSummaryTitle = (s: { title?: string | null; description?: string | null }) =>
  s.description ?? s.title ?? "Subagent";

/**
 * The subagents the task tree lists: the ones still working, plus the chain that started each so a
 * working subagent keeps its indent. A finished subagent stays while a subagent it started works,
 * and goes with the last of them. Finished, stopped and failed ones stay reachable from the list
 * above the input and from their cards in the conversation.
 */
export function listedSubagents(subs: AgentSubagentSummary[]): AgentSubagentSummary[] {
  if (!subs.length) return [];
  const byId = new Map(subs.map((sub) => [sub.id, sub]));
  const listed = new Set<string>();
  for (const sub of subs) {
    if (!subagentWorking(sub.status)) continue;
    // Up to the task, stopping on a parent the list no longer has or a cycle it could not have.
    for (
      let at: AgentSubagentSummary | undefined = sub;
      at && !listed.has(at.id);
      at = at.parent ? byId.get(at.parent) : undefined
    ) {
      listed.add(at.id);
    }
  }
  return subs.filter((sub) => listed.has(sub.id));
}

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;

/** Display name of a Claude model: `claude-sonnet-5-5` → `Sonnet 5.5`; other ids stay as they are. */
export function modelShortName(model: string): string {
  const parts = model.split("-");
  if (parts[0] !== "claude" || parts.length < 3) return model;
  const rest = parts.slice(1).filter((part) => !/^\d{8}$/.test(part));
  const familyIndex = rest.findIndex((part) => (CLAUDE_FAMILIES as readonly string[]).includes(part));
  if (familyIndex < 0) return model;
  const family = rest[familyIndex]!;
  const versions = [...rest.slice(0, familyIndex), ...rest.slice(familyIndex + 1)].filter((part) =>
    /^\d+(\.\d+)?$/.test(part),
  );
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return versions.length ? `${name} ${versions.join(".")}` : name;
}

export function subagentStatusLabel(s: AgentSubagentStatus): string {
  switch (s) {
    case "running":
      return "Running";
    case "needsInput":
      return "Needs input";
    case "done":
      return "Done";
    case "cancelled":
      return "Stopped";
    case "failed":
      return "Failed";
  }
}

/** Suggests an agent-file id for a display name (`"My Agent!"` → `"my-agent"`). */
export function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The agent a Hermes profile runs as: `hermes` for `default`, else `hermes-<slug>` (`hermes -p <name> acp`). */
export const hermesAgentId = (profile: string) => (profile === "default" ? "hermes" : `hermes-${slugifyId(profile)}`);

/** Providers whose logo is another provider's: legacy and ACP-adapter ids of the same agent. */
const ICON_ALIASES: Record<string, string> = {
  "claude-acp": "claude",
  codebuddy: "codebuddy-code",
  "codex-acp": "codex",
  "kimi-code": "kimi",
  "opencode-v2": "opencode",
};

/**
 * The agent's logo; custom agents get the generic agents icon, Hermes profiles Hermes'. A copy of
 * a built-in agent (`base`) shows the logo of the agent it copies.
 */
export function providerIcon(provider: string, base?: string | null): string {
  if (base) return providerIcon(base);
  const id = ICON_ALIASES[provider] ?? (provider.startsWith("hermes-") ? "hermes" : provider);
  return isIconName(`agent-${id}`) ? `agent-${id}` : "toolwindow-agents";
}

type LogoSource = Partial<Pick<AgentIcon, "url" | "urlDark" | "registryUrl">>;

/** Logo names by agent entry, then by bundled logo: naming an image reads all of it. */
const logoNames = new WeakMap<LogoSource, Map<string, string>>();

/**
 * The icon name of an agent's logo: the image its agent file names, else the bundled logo, else the
 * ACP Registry's icon, else the generic agents icon. An image that does not load shows the next one.
 */
export function providerLogo(agent: { id: string; base?: string | null; icon?: LogoSource | null }): string {
  const bundled = providerIcon(agent.id, agent.base);
  if (!agent.icon) return bundled;
  let names = logoNames.get(agent.icon);
  if (!names) logoNames.set(agent.icon, (names = new Map()));
  let name = names.get(bundled);
  if (name === undefined) names.set(bundled, (name = imageLogo(agent.icon, bundled)));
  return name;
}

function imageLogo({ url, urlDark, registryUrl }: LogoSource, bundled: string): string {
  let name = bundled;
  if (registryUrl && name === "toolwindow-agents")
    name = logoIcon({ light: registryUrl, dark: registryUrl, fallback: name, black: true });
  const light = url ?? urlDark;
  return light ? logoIcon({ light, dark: urlDark ?? light, fallback: name }) : name;
}

export const isBusy = (s: AgentStatus) => s === "running" || s === "starting" || s === "needsInput";

/** Work that outlives the turn: shells and monitors, not subagents (they show as their own chips). */
export const backgroundTasks = (task: Pick<AgentTask, "background">) =>
  (task.background ?? []).filter((background) => background.kind !== "local_agent");

export const hasBackgroundTasks = (task: Pick<AgentTask, "background">) => backgroundTasks(task).length > 0;

export function backgroundTaskIcon(task: Pick<AgentTask, "background">): IconName {
  return backgroundTasks(task).some((background) => background.kind === "local_bash") ? "terminal" : "eye";
}

export const isInterrupted = (t: Pick<AgentTask, "status" | "interrupted"> | null | undefined) =>
  t?.status === "ready" && !!t.interrupted;

/** The tasks that wait for the user, as counted on the Agents icon and the app's icon. */
export const waitingTasks = (tasks: Iterable<AgentTask>, unread: ReadonlySet<string>) =>
  [...tasks].filter((t) => t.status === "needsInput" || isInterrupted(t) || unread.has(t.id));

export const isWaitingForNetwork = (t: Pick<AgentTask, "status" | "retry"> | null | undefined) =>
  !!t && isBusy(t.status) && t.retry?.deadlineMs != null;

type AttentionTone = "neutral" | "success" | "warning" | "danger";

export function taskAttentionTone(
  task: Pick<AgentTask, "status" | "interrupted" | "retry">,
  unread: boolean,
): Exclude<AttentionTone, "neutral"> | null {
  if (task.status === "failed" || task.status === "limited") return "danger";
  if (task.status === "needsInput" || isWaitingForNetwork(task) || isInterrupted(task)) return "warning";
  if (task.status === "ready" && unread) return "success";
  return null;
}

export function automationRunTone(status: AutomationRunStatus): AttentionTone {
  switch (status) {
    case "completed":
      return "success";
    case "needsInput":
      return "warning";
    case "failed":
      return "danger";
    case "running":
    case "cancelled":
      return "neutral";
  }
}

/** Team status used only for sorting and displaying a coordinator in the task list. */
export type TaskListState = { swarmStatus?: "running" | "needsInput" | "failed" | "limited" | "stopped" };

export interface TaskGroup {
  status:
    | "needsInput"
    | "failed"
    | "limited"
    | "running"
    | "interrupted"
    | "ready"
    | "automated"
    | "archived"
    | "stopped";
  label: string;
  tasks: AgentTask[];
}

/** Groups in attention order: what waits for the user comes first; non-urgent automated runs sit in their own group. */
const GROUPS: Array<[TaskGroup["status"], string, AgentStatus[]]> = [
  ["needsInput", "Needs Input", ["needsInput"]],
  ["failed", "Failed", ["failed"]],
  ["limited", "Usage Limit", ["limited"]],
  ["running", "Running", ["running", "starting"]],
  ["interrupted", "Interrupted", []],
  ["stopped", "Stopped", []],
  ["ready", "Ready to Review", ["ready"]],
  ["automated", "Automations", []],
  ["archived", "Archived", ["archived"]],
];

const STATUS_RANK: Record<AgentStatus, number> = {
  needsInput: 0,
  failed: 1,
  limited: 2,
  running: 3,
  starting: 3,
  ready: 5,
  archived: 6,
};

/** The group a status is shown in (`starting` runs). */
const groupStatus = (status: AgentStatus): TaskGroup["status"] =>
  GROUPS.find(([, , members]) => members.includes(status))?.[0] ?? "ready";

/** Whether an automated task needs immediate attention and should escalate out of `Automations`. */
export const isUrgentTask = (task: Pick<AgentTask, "status">): boolean =>
  task.status === "needsInput" || task.status === "failed" || task.status === "limited";

/** The group a task is shown in (`ready` with `interrupted` goes to `interrupted`; non-urgent, non-archived automated tasks go to `automated`). */
export const taskGroupStatus = (
  task: Pick<AgentTask, "status" | "interrupted" | "automation"> & TaskListState,
): TaskGroup["status"] => {
  if (task.status === "archived") return "archived";
  if (task.swarmStatus) return task.swarmStatus;
  if (task.automation && !isUrgentTask(task)) return "automated";
  return isInterrupted(task) ? "interrupted" : groupStatus(task.status);
};

export const taskAttentionRank = (task: Pick<AgentTask, "status" | "interrupted"> & TaskListState): number =>
  task.swarmStatus === "stopped" || isInterrupted(task) ? 4 : (STATUS_RANK[task.swarmStatus ?? task.status] ?? 6);

/** Display title in the task list: strips auto-generated `(#N)` suffix on automated tasks since `#runNumber` is shown separately. */
export function taskDisplayTitle(task: Pick<AgentTask, "title" | "automation">): string {
  const auto = task.automation;
  if (!auto) return task.title;
  const prefix = `${auto.automationName} (#`;
  if (task.title.startsWith(prefix) && task.title.endsWith(")")) {
    const num = task.title.slice(prefix.length, -1);
    if (num.length > 0 && /^\d+$/.test(num)) return auto.automationName;
  }
  return task.title;
}

/** Active sections sort by creation time by default (newest first) so turns don't reshuffle rows. */
export const compareTaskCreated = (a: AgentTask, b: AgentTask): number =>
  (b.createdMs ?? b.updatedMs ?? 0) - (a.createdMs ?? a.updatedMs ?? 0) || (b.updatedMs ?? 0) - (a.updatedMs ?? 0);

/** Last-update order (newest first), with creation time as a deterministic tie-breaker. */
export const compareTaskUpdated = (a: AgentTask, b: AgentTask): number =>
  (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0) || (b.createdMs ?? 0) - (a.createdMs ?? 0);

export function groupTasks(tasks: Iterable<AgentTask>, sortBy: TaskSortBy = "created"): TaskGroup[] {
  const list = [...tasks];
  const compareActive = sortBy === "updated" ? compareTaskUpdated : compareTaskCreated;
  return GROUPS.map(([status, label]) => ({
    status,
    label,
    tasks: list
      .filter((t) => taskGroupStatus(t) === status)
      .sort(
        status === "archived"
          ? compareTaskUpdated
          : status === "automated"
            ? (a, b) => taskAttentionRank(a) - taskAttentionRank(b) || compareTaskUpdated(a, b)
            : compareActive,
      ),
  })).filter((g) => g.tasks.length > 0);
}

/** Whether `task` runs outside the project root (its own worktree, or an imported subfolder). */
export const hasTaskTerminal = (task: AgentTask, projectRoot?: string | null) =>
  task.isolation === "worktree" || (!!projectRoot && task.cwd !== projectRoot);

/** `entries` with `entry` at `index` (appended when `index` is the length; gaps wait for a reload). */
export function upsertEntry(entries: AgentEntry[], index: number, entry: AgentEntry): AgentEntry[] | null {
  if (index > entries.length) return null;
  const next = entries.slice();
  next[index] = entry;
  return next;
}

/** `shown` with `text`, which follows its first `from` units, added; `null` when `shown` is too short to take it. */
function grown(shown: string, from: number, text: string): string | null {
  if (shown.length < from) return null;
  return shown.length >= from + text.length ? shown : shown + text.slice(shown.length - from);
}

/**
 * `entry` with `text` appended, which read its first `from` UTF-16 units when the backend last
 * sent it: the entry itself when it already holds the text, `null` when it can't take it.
 */
function appendedEntry(entry: AgentEntry | undefined, from: number, text: string): AgentEntry | null {
  if (entry?.type === "tool") {
    const output = grown(entry.output ?? "", from, text);
    if (output === null) return null;
    return output === entry.output ? entry : { ...entry, output };
  }
  if (entry?.type === "agent" || entry?.type === "thought") {
    const added = grown(entry.text, from, text);
    if (added === null) return null;
    return added === entry.text ? entry : { ...entry, text: added };
  }
  return null;
}

/**
 * `entries` with `text` appended to the message at `index` (or to the output of the tool call
 * there), which read its first `from` UTF-16 units when the backend last sent it; `null` when
 * the copy here can't take it (a gap, or another kind of entry), so the conversation is
 * loaded again. A copy loaded while the text streamed may already hold some of it.
 */
export function appendEntry(entries: AgentEntry[], index: number, from: number, text: string): AgentEntry[] | null {
  const entry = entries[index];
  const next = appendedEntry(entry, from, text);
  if (!next) return null;
  if (next === entry) return entries;
  const copy = entries.slice();
  copy[index] = next;
  return copy;
}

/**
 * `appendEntry` writing into `entries` itself: the conversation keeps its identity, so its
 * subscribers read it again by revision instead. `null` when it can't take the text, `false`
 * when it already holds it.
 */
export function appendEntryInPlace(entries: AgentEntry[], index: number, from: number, text: string): boolean | null {
  const entry = entries[index];
  const next = appendedEntry(entry, from, text);
  if (!next) return null;
  if (next === entry) return false;
  entries[index] = next;
  return true;
}

function sameAttribution(
  a: Extract<AgentEntry, { type: "tool" }>["attribution"],
  b: Extract<AgentEntry, { type: "tool" }>["attribution"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.category === b.category &&
    a.mcpServer === b.mcpServer &&
    a.mcpTool === b.mcpTool &&
    a.skillName === b.skillName &&
    a.memoryOp === b.memoryOp &&
    a.memoryEntryId === b.memoryEntryId
  );
}

/**
 * Whether replacing `have` with `next` at the same index leaves conversation structure,
 * row grouping, turn/reply numbering, thought durations, and composer/header usage counts
 * unchanged, so it can mutate `entries` in place and notify subscribers by revision.
 */
export function canUpdateEntryInPlace(have: AgentEntry, next: AgentEntry): boolean {
  if (have === next) return true;
  if (have.type !== next.type) return false;
  switch (have.type) {
    case "agent": {
      const n = next as Extract<AgentEntry, { type: "agent" }>;
      return Boolean(have.text.trim()) === Boolean(n.text.trim()) && have.sentMs === n.sentMs;
    }
    case "thought": {
      const n = next as Extract<AgentEntry, { type: "thought" }>;
      return have.startedMs === n.startedMs;
    }
    case "tool": {
      const n = next as Extract<AgentEntry, { type: "tool" }>;
      return (
        have.id === n.id &&
        have.kind === n.kind &&
        have.title === n.title &&
        have.startedMs === n.startedMs &&
        (have.status === "failed") === (n.status === "failed") &&
        have.diffs.length === 0 &&
        n.diffs.length === 0 &&
        have.locations.length === n.locations.length &&
        have.locations.every((loc, i) => loc === n.locations[i]) &&
        sameAttribution(have.attribution, n.attribution)
      );
    }
    default:
      return false;
  }
}

/**
 * Replaces `entries[index]` in place when `canUpdateEntryInPlace` holds. Returns `true` when
 * mutated, `false` when callers must publish a new list (append, structural change, or gap).
 */
export function updateEntryInPlace(entries: AgentEntry[], index: number, entry: AgentEntry): boolean {
  if (index < 0 || index >= entries.length) return false;
  const have = entries[index]!;
  if (!canUpdateEntryInPlace(have, entry)) return false;
  entries[index] = entry;
  return true;
}

/** "agent/fix-lexer" → "fix-lexer". */
export const branchLabel = (branch: string | null) => (branch ?? "").replace(/^agent\//, "");

export function statusLabel(s: AgentStatus): string {
  switch (s) {
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "needsInput":
      return "Needs input";
    case "ready":
      return "Ready";
    case "failed":
      return "Failed";
    case "limited":
      return "Usage limit";
    case "archived":
      return "Archived";
  }
}

export function taskStatusLabel(task: Pick<AgentTask, "status" | "interrupted" | "retry">): string {
  if (isWaitingForNetwork(task)) return "Waiting for network";
  if (isInterrupted(task)) return "Interrupted";
  return statusLabel(task.status);
}

export function interruptionBannerText(reason: InterruptionReason, wasWaitingForInput = false): string {
  if (wasWaitingForInput) return "Interrupted while waiting for your approval.";
  switch (reason) {
    case "windowClose":
      return "Interrupted when the project window closed.";
    case "quit":
      return "Interrupted when OpenIDEA quit.";
    case "restart":
      return "Interrupted when OpenIDEA restarted.";
    case "backendUpgrade":
      return "Interrupted when the OpenIDEA backend upgraded.";
    case "backendStop":
      return "Interrupted when the OpenIDEA backend stopped.";
    case "unexpectedExit":
      return "Interrupted when OpenIDEA exited unexpectedly.";
    case "cursorCapacity":
      return "Cursor requests kept failing. Automatic retries have stopped.";
    case "networkTimeout":
      return "Paused after the network retry window expired.";
  }
}

export function recoveryDividerLabel(reason: InterruptionReason): string {
  switch (reason) {
    case "windowClose":
      return "Resumed after window close";
    case "quit":
      return "Resumed after OpenIDEA quit";
    case "restart":
      return "Resumed after OpenIDEA restart";
    case "backendUpgrade":
      return "Resumed after backend upgrade";
    case "backendStop":
      return "Resumed after backend stop";
    case "unexpectedExit":
      return "Resumed after unexpected exit";
    case "cursorCapacity":
      return "Retry after a Cursor error";
    case "networkTimeout":
      return "Resumed after network drop";
  }
}

/** Index of each turn-starting message in `entries`: its turn's number (messages steered into a running turn don't start one). */
export function turnNumbers(entries: AgentEntry[]): Map<number, number> {
  const out = new Map<number, number>();
  const offset = firstTurn(entries);
  entries.forEach((e, i) => {
    if (e.type === "user" && !e.steered) out.set(i, offset + out.size);
  });
  return out;
}

export interface ReplyTurn {
  turn: number;
  prompt: Extract<AgentEntry, { type: "user" }>;
  steered: boolean;
}

export interface ReplyTimes {
  sentMs: number | null;
  doneMs: number | null;
}

/** When the turn behind each agent reply was asked and finished, by entry index. */
export function replyTimes(entries: AgentEntry[]): Map<number, ReplyTimes> {
  const out = new Map<number, ReplyTimes>();
  let current: Extract<AgentEntry, { type: "user" }> | null = null;
  entries.forEach((entry, i) => {
    if (entry.type === "user" && !entry.steered) current = entry;
    else if (entry.type === "agent" && current)
      out.set(i, {
        sentMs: current.sentMs ?? null,
        doneMs: current.doneMs ?? null,
      });
  });
  return out;
}

/** Only the last reply of a turn offers actions that change the conversation. */
export function replyTurns(entries: AgentEntry[]): Map<number, ReplyTurn> {
  const out = new Map<number, ReplyTurn>();
  let current: ReplyTurn | null = null;
  let previous: number | null = null;
  let turn = firstTurn(entries);
  entries.forEach((entry, i) => {
    if (entry.type === "user") {
      if (!entry.steered) {
        current = { turn: turn++, prompt: entry, steered: false };
        previous = null;
      } else if (current) current.steered = true;
    } else if (entry.type === "agent" && entry.text.trim() && current) {
      if (previous !== null) out.delete(previous);
      out.set(i, current);
      previous = i;
    }
  });
  return out;
}

type ForkTask = Pick<AgentTask, "status" | "capabilities" | "expiredCheckpoints">;

export function fileCheckpointExpired(task: Pick<AgentTask, "expiredCheckpoints">, turn: number): boolean {
  return turn < (task.expiredCheckpoints?.turns ?? 0);
}

/** Whether the task can be copied now: while a turn runs, the copy drops it, which needs rollback. */
export function canForkTask(task: ForkTask): boolean {
  const { fork = false, rollback = false } = task.capabilities ?? {};
  return task.status !== "archived" && fork && (!isBusy(task.status) || rollback);
}

/** Whether the task can be copied up to and including `turn` of its `turnCount` turns. */
export function canForkAt(task: ForkTask, turn: number, turnCount: number): boolean {
  if (!canForkTask(task)) return false;
  const latest = turn === turnCount - 1;
  // A running turn is the latest one: only the finished ones before it can be copied.
  if (isBusy(task.status)) return !latest;
  return !!task.capabilities?.rollback || latest;
}

export function replyOperations(task: ForkTask, reply: ReplyTurn | undefined, turnCount: number) {
  const idle = task.status !== "archived" && !isBusy(task.status) && !!reply;
  const latest = reply?.turn === turnCount - 1;
  const { rollback = false } = task.capabilities ?? {};
  return {
    regenerate:
      idle &&
      latest &&
      rollback &&
      !fileCheckpointExpired(task, reply.turn) &&
      !reply.steered &&
      !!reply.prompt.text.trim() &&
      reply.prompt.attachments.length === (reply.prompt.images?.length ?? 0),
    fork: !!reply && canForkAt(task, reply.turn, turnCount),
  };
}

/** "3m", "2h", "5d" since `ms`. */
export function age(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}
