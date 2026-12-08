/**
 * The Swarm pane beside a coordinator's conversation: the plan waiting to start, the shared board,
 * and the members with what each is doing.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentSwarm, AgentTask, SwarmMember, SwarmPlan, SwarmPlanMember, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Button, Icon, IconButton, Input, Select, T, Tabs, tooltipAttrs } from "@/ui";
import { confirm, showError } from "@/workbench/messages";
import { formatSentAt } from "./conversation";
import { agentIcon, cancelTask, openTask, useAgents } from "./store";
import {
  MEMBER_GROUPS,
  declineSwarm,
  loadBoard,
  memberState,
  postToSwarm,
  removeSwarmMember,
  resumeSwarm,
  startSwarm,
  stopSwarm,
  swarmProgress,
  useBoard,
  useSwarm,
  type MemberState,
} from "./swarm";
import styles from "./Swarm.module.css";

type Tab = "board" | "members";

const PRODUCT = "OpenIDEA";

const failed = (e: unknown) => void showError("Swarm", e instanceof Error ? e.message : String(e));

export function SwarmPanel({ swarmId, onClose }: { swarmId: string; onClose: () => void }) {
  const tx = useTx();
  const swarm = useSwarm(swarmId);
  const posts = useBoard(swarmId);
  const tasks = useAgents((s) => s.tasks);
  const [tab, setTab] = useState<Tab>("board");
  useEffect(() => {
    void loadBoard(swarmId).catch(() => undefined);
  }, [swarmId]);
  if (!swarm) return null;
  const progress = swarmProgress(swarm, tasks);
  const workers = swarm.members.filter((m) => m.name !== "coordinator");
  return (
    <section className={styles.panel} aria-label={tx("Swarm")}>
      <header className={styles.header}>
        <Icon name="swarm" size={14} />
        <span className={styles.title} title={swarm.title}>
          {swarm.title}
        </span>
        <StateBadge swarm={swarm} />
        <span className={styles.spacer} />
        {(swarm.state === "running" || swarm.state === "done") && workers.length > 0 && (
          <Button size="small" icon="stop" onClick={() => void stopSwarm(swarm.id).catch(failed)}>
            <T>Stop All</T>
          </Button>
        )}
        {swarm.state === "stopped" && (
          <Button size="small" icon="resume" onClick={() => void resumeSwarm(swarm.id).catch(failed)}>
            <T>Resume</T>
          </Button>
        )}
        <IconButton size="small" icon="close" title="Hide Swarm" onClick={onClose} />
      </header>
      {swarm.state !== "planning" && progress.total > 0 && (
        <p className={styles.summary} role="status">
          {summaryText(tx, progress)}
        </p>
      )}
      {swarm.plan ? (
        // A new plan from the coordinator replaces what was being edited.
        <PlanCard key={JSON.stringify(swarm.plan)} swarm={swarm} plan={swarm.plan} />
      ) : (
        swarm.state === "planning" && (
          <p className={styles.waiting}>
            <T>The coordinator is planning the team. Its plan appears here for you to start.</T>
          </p>
        )
      )}
      {workers.length > 0 && (
        <>
          <Tabs
            variant="compact"
            aria-label={tx("Swarm")}
            items={[
              { id: "board", label: tx("Board") },
              { id: "members", label: `${tx("Members")} ${workers.filter((m) => !m.removed).length}` },
            ]}
            activeId={tab}
            onSelect={(id) => setTab(id as Tab)}
          />
          {tab === "board" ? <Board swarm={swarm} posts={posts ?? []} /> : <Members swarm={swarm} tasks={tasks} />}
        </>
      )}
    </section>
  );
}

function summaryText(
  tx: (s: string) => string,
  progress: { total: number; working: number; needsInput: number; failed: number },
): string {
  const parts = [formatMessage(tx("{count} members"), { count: progress.total })];
  if (progress.working) parts.push(formatMessage(tx("{count} working"), { count: progress.working }));
  if (progress.needsInput) parts.push(formatMessage(tx("{count} need input"), { count: progress.needsInput }));
  if (progress.failed) parts.push(formatMessage(tx("Failed: {count}"), { count: progress.failed }));
  return parts.join(" · ");
}

function StateBadge({ swarm }: { swarm: AgentSwarm }) {
  const label =
    swarm.state === "planning"
      ? swarm.plan
        ? "Plan ready"
        : "Planning"
      : swarm.state === "running"
        ? "Running"
        : swarm.state === "stopped"
          ? "Stopped"
          : "Done";
  return (
    <span className={clsx(styles.badge, swarm.state === "running" && styles.badgeLive)}>
      <T>{label}</T>
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// The plan

function PlanCard({ swarm, plan }: { swarm: AgentSwarm; plan: SwarmPlan }) {
  const tx = useTx();
  const providers = useAgents((s) => s.providers);
  const coordinator = swarm.members.find((m) => m.name === "coordinator");
  const [rows, setRows] = useState(() => plan.members.map((member, i) => ({ key: `m${i}`, member })));
  const members = rows.map((r) => r.member);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const agentOptions = useMemo(
    () =>
      providers
        .filter((p) => p.installed)
        .map((p) => ({ value: p.id, label: p.name, verbatim: true, icon: agentIcon(p.id, providers) })),
    [providers],
  );
  const update = (key: string, patch: Partial<SwarmPlanMember>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, member: { ...r.member, ...patch } } : r)));
  const names = members.map((m) => m.name);
  const invalid = members.some(
    (m, i) => !/^[a-z][a-z0-9_-]*$/.test(m.name) || names.indexOf(m.name) !== i || !m.brief.trim(),
  );
  const start = () => {
    setBusy(true);
    void startSwarm(swarm.id, { members })
      .catch(failed)
      .finally(() => setBusy(false));
  };
  const decline = () => {
    setBusy(true);
    void declineSwarm(swarm.id, null)
      .catch(failed)
      .finally(() => setBusy(false));
  };
  return (
    <div className={styles.plan} role="group" aria-label={tx("Swarm plan")}>
      <div className={styles.planHead}>
        <T>Swarm plan</T>
        <span className={styles.muted}>
          {formatMessage(tx("{count} members, each in its own task"), { count: members.length })}
        </span>
      </div>
      <ul className={styles.planRows}>
        {rows.map(({ key, member: m }) => (
          <li key={key} className={styles.planRow}>
            <div className={styles.planLine}>
              <IconButton
                size="small"
                icon={expanded === key ? "chevron-down" : "chevron-right"}
                title={expanded === key ? "Hide Brief" : "Show Brief"}
                aria-expanded={expanded === key}
                onClick={() => setExpanded(expanded === key ? null : key)}
              />
              <Input
                className={styles.nameField}
                aria-label={tx("Member name")}
                value={m.name}
                onChange={(e) => update(key, { name: e.target.value.toLowerCase() })}
              />
              <span className={styles.owns} title={m.owns}>
                {m.owns || (m.workspace === "shared" ? tx("reads and reviews") : "")}
              </span>
              <Select
                variant="ghost"
                aria-label="Agent"
                value={m.provider ?? coordinator?.provider ?? null}
                options={agentOptions}
                renderValue={(o) =>
                  o ? (
                    <span className={styles.agentValue}>
                      {o.icon && <Icon name={o.icon} size={13} />}
                      {o.label}
                    </span>
                  ) : (
                    <T>Agent</T>
                  )
                }
                onChange={(provider) => update(key, { provider, model: null })}
              />
              <Select
                variant="ghost"
                aria-label={tx("Workspace")}
                value={m.workspace ?? "own"}
                options={[
                  { value: "own", label: tx("Own branch"), icon: "branch", detail: tx("changes files") },
                  { value: "shared", label: tx("Shared folder"), icon: "folder", detail: tx("reads and reviews") },
                ]}
                onChange={(workspace) => update(key, { workspace: workspace as "own" | "shared" })}
              />
              <IconButton
                size="small"
                icon="close"
                title="Remove from Plan"
                disabled={members.length <= 1}
                onClick={() => setRows((list) => list.filter((r) => r.key !== key))}
              />
            </div>
            {expanded === key && (
              <textarea
                className={styles.brief}
                aria-label={formatMessage(tx("Brief for {name}"), { name: m.name })}
                value={m.brief}
                rows={6}
                onChange={(e) => update(key, { brief: e.target.value })}
              />
            )}
          </li>
        ))}
      </ul>
      {invalid && (
        <p className={styles.warning} role="alert">
          <T>Each member needs a unique lowercase name and a brief.</T>
        </p>
      )}
      <div className={styles.planActions}>
        <Button size="small" disabled={busy} onClick={decline}>
          <T>Decline</T>
        </Button>
        <Button size="small" variant="primary" disabled={busy || invalid} onClick={start}>
          <T>Start Swarm</T>
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// The board

const LABELS = ["done", "error", "blocked", "silent", "approved"] as const;

function postLabel(text: string): (typeof LABELS)[number] | null {
  const match = /\[(done|error|blocked|silent|approved)\]/.exec(text.slice(0, 200));
  return match ? (match[1] as (typeof LABELS)[number]) : null;
}

function Board({ swarm, posts }: { swarm: AgentSwarm; posts: readonly SwarmPost[] }) {
  const tx = useTx();
  const [filter, setFilter] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const list = useRef<HTMLOListElement>(null);
  const shown = filter ? posts.filter((p) => p.author === filter || (p.mentions ?? []).includes(filter)) : posts;
  useEffect(() => {
    if (follow && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [follow, shown.length]);
  const authors = ["you", ...swarm.members.map((m) => m.name)];
  const jump = (seq: number) => {
    setFilter(null);
    setFollow(false);
    requestAnimationFrame(() =>
      list.current?.querySelector(`[data-seq="${seq}"]`)?.scrollIntoView({ block: "center" }),
    );
  };
  return (
    <div className={styles.board}>
      <div className={styles.boardBar}>
        <Select
          variant="ghost"
          aria-label={tx("Filter by member")}
          value={filter ?? ""}
          options={[
            { value: "", label: tx("All members") },
            ...authors.map((a) => ({ value: a, label: a, verbatim: true })),
          ]}
          onChange={(v) => setFilter(v || null)}
        />
        <span className={styles.spacer} />
        <IconButton
          size="small"
          icon="scroll-to-end"
          title="Follow New Posts"
          pressed={follow}
          onClick={() => setFollow((f) => !f)}
        />
      </div>
      <ol
        className={styles.posts}
        ref={list}
        aria-label={tx("Board")}
        onWheel={(e) => e.deltaY < 0 && setFollow(false)}
      >
        {shown.length === 0 && (
          <li className={styles.muted}>
            <T>No posts yet.</T>
          </li>
        )}
        {shown.map((p) => (
          <PostRow key={p.seq} post={p} onJump={jump} />
        ))}
      </ol>
      {swarm.state !== "planning" && <BoardComposer swarm={swarm} />}
    </div>
  );
}

function PostRow({ post, onJump }: { post: SwarmPost; onJump: (seq: number) => void }) {
  const label = postLabel(post.text);
  const mentions = post.mentions ?? [];
  const system = post.author === "openidea";
  return (
    <li className={clsx(styles.post, system && styles.systemPost)} data-seq={post.seq}>
      <div className={styles.postHead}>
        <span className={styles.seq}>#{post.seq}</span>
        <span className={styles.author}>{system ? PRODUCT : post.author}</span>
        {mentions.length > 0 && (
          <span className={styles.muted}>
            {"→ "}
            {mentions.map((m) => `@${m}`).join(" ")}
          </span>
        )}
        {label && <span className={clsx(styles.label, styles[`label_${label}`])}>{label}</span>}
        <span className={styles.spacer} />
        <span className={styles.time}>{post.timeMs != null && formatSentAt(post.timeMs)}</span>
      </div>
      <div className={styles.postText}>
        <PostText text={post.text} onJump={onJump} />
      </div>
    </li>
  );
}

/** The post's text, with `#12` as links to that post. */
function PostText({ text, onJump }: { text: string; onJump: (seq: number) => void }) {
  return (
    <>
      {splitRefs(text).map(({ key, part }) =>
        /^#\d+$/.test(part) ? (
          <button key={key} type="button" className={styles.ref} onClick={() => onJump(Number(part.slice(1)))}>
            {part}
          </button>
        ) : (
          <span key={key}>{part}</span>
        ),
      )}
    </>
  );
}

/** The text cut around `#12` references, each part keyed by where it starts. */
function splitRefs(text: string): { key: string; part: string }[] {
  const out: { key: string; part: string }[] = [];
  let at = 0;
  for (const part of text.split(/(#\d+)/)) {
    out.push({ key: `p${at}`, part });
    at += part.length;
  }
  return out;
}

function BoardComposer({ swarm }: { swarm: AgentSwarm }) {
  const tx = useTx();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const send = () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    void postToSwarm(swarm.id, body)
      .then(() => setText(""))
      .catch(failed)
      .finally(() => setSending(false));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  return (
    <div className={styles.boardComposer}>
      <textarea
        className={styles.boardInput}
        aria-label={tx("Post to the board")}
        placeholder={tx("Post to the board as you. @name wakes a member.")}
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <IconButton icon="send" title="Post" disabled={!text.trim() || sending} onClick={send} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Members

const GROUP_LABELS: Record<MemberState, string> = {
  needsInput: "Needs Input",
  failed: "Failed",
  limited: "Usage Limit Reached",
  working: "Working",
  starting: "Starting",
  waiting: "Waiting",
  removed: "Removed",
};

function Members({ swarm, tasks }: { swarm: AgentSwarm; tasks: ReadonlyMap<string, AgentTask> }) {
  const tx = useTx();
  const rows = swarm.members.map((m) => ({
    member: m,
    task: m.task ? tasks.get(m.task) : undefined,
    state: memberState(m.task ? tasks.get(m.task) : undefined, m.removed ?? false),
  }));
  return (
    <div className={styles.members}>
      {MEMBER_GROUPS.map((group) => {
        const inGroup = rows.filter((r) => r.state === group);
        if (!inGroup.length) return null;
        return (
          <section key={group} aria-label={tx(GROUP_LABELS[group])}>
            <h3 className={styles.groupHead}>
              <T>{GROUP_LABELS[group]}</T> <span className={styles.muted}>{inGroup.length}</span>
            </h3>
            <ul className={styles.memberRows}>
              {inGroup.map((r) => (
                <MemberRow key={r.member.name} swarm={swarm} member={r.member} task={r.task} state={r.state} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function MemberRow({
  swarm,
  member,
  task,
  state,
}: {
  swarm: AgentSwarm;
  member: SwarmMember;
  task: AgentTask | undefined;
  state: MemberState;
}) {
  const tx = useTx();
  const providers = useAgents((s) => s.providers);
  const provider = providers.find((p) => p.id === member.provider);
  const coordinator = member.name === "coordinator";
  const facts = [provider?.name ?? member.provider, task?.model ?? member.model, task?.branch].filter(Boolean);
  const remove = async () => {
    const ok = await confirm({
      title: tx("Remove from Swarm"),
      message: formatMessage(tx("{name} stops and leaves the swarm. Its task and branch stay."), { name: member.name }),
      ok: tx("Remove"),
    });
    if (ok) await removeSwarmMember(swarm.id, member.name).catch(failed);
  };
  return (
    <li className={styles.memberRow}>
      <button
        type="button"
        className={styles.memberMain}
        disabled={!task}
        onClick={() => task && openTask(task.id)}
        {...tooltipAttrs(task ? tx("Open Conversation") : tx("Starting"))}
      >
        <Icon name={agentIcon(member.provider, providers)} size={14} />
        <span className={styles.memberName}>{member.name}</span>
        <span className={styles.memberFacts}>{facts.join(" · ")}</span>
        {member.owns && <span className={styles.memberOwns}>{member.owns}</span>}
        {state === "failed" && task?.error && <span className={styles.memberError}>{task.error}</span>}
      </button>
      {(state === "working" || state === "needsInput") && task && (
        <IconButton size="small" icon="stop" title="Stop" onClick={() => void cancelTask(task.id)} />
      )}
      {!coordinator && state !== "removed" && (
        <IconButton size="small" icon="trash" title="Remove from Swarm" onClick={() => void remove()} />
      )}
    </li>
  );
}
