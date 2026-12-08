/**
 * The Swarm pane beside a coordinator's conversation: the shared board, read-only, and the members
 * with what each is doing.
 */
import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import type { AgentSwarm, AgentTask, SwarmMachineInfo, SwarmMember, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Button, Icon, IconButton, Select, showContextMenu, T, Tabs, tooltipAttrs, type MenuItem } from "@/ui";
import { confirm, showError } from "@/workbench/messages";
import { formatSentAt } from "./conversation";
import { agentIcon, cancelTask, openTask, useAgents } from "./store";
import {
  MEMBER_GROUPS,
  loadBoard,
  moveSwarmMember,
  removeSwarmMember,
  resumeSwarm,
  stateOfMember,
  stopSwarm,
  swarmMachines,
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
        {swarm.state === "running" && workers.length > 0 && (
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
      {progress.total > 0 && (
        <p className={styles.summary} role="status">
          {summaryText(tx, progress)}
        </p>
      )}
      {workers.length === 0 && (
        <p className={styles.waiting}>
          <T>The coordinator adds members as the work needs them. They appear here.</T>
        </p>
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
  progress: { total: number; working: number; queued: number; needsInput: number; failed: number },
): string {
  const parts = [formatMessage(tx("{count} members"), { count: progress.total })];
  if (progress.working) parts.push(formatMessage(tx("{count} working"), { count: progress.working }));
  if (progress.queued) parts.push(formatMessage(tx("{count} waiting for a place"), { count: progress.queued }));
  if (progress.needsInput) parts.push(formatMessage(tx("{count} need input"), { count: progress.needsInput }));
  if (progress.failed) parts.push(formatMessage(tx("Failed: {count}"), { count: progress.failed }));
  return parts.join(" · ");
}

function StateBadge({ swarm }: { swarm: AgentSwarm }) {
  const label = swarm.state === "running" ? "Running" : swarm.state === "stopped" ? "Stopped" : "Done";
  return (
    <span
      className={clsx(
        styles.badge,
        swarm.state === "running" && styles.badgeLive,
        swarm.state === "done" && styles.badgeDone,
      )}
    >
      <T>{label}</T>
    </span>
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
  const authors = swarm.members.map((m) => m.name);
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
    </div>
  );
}

function PostRow({ post, onJump }: { post: SwarmPost; onJump: (seq: number) => void }) {
  const label = postLabel(post.text);
  const mentions = (post.mentions ?? []).filter((m) => m !== post.author);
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

// ---------------------------------------------------------------------------------------------
// Members

/** Where a member can go: the other machines turned on for swarms, and anywhere with room. */
async function memberMenu(
  swarm: AgentSwarm,
  member: SwarmMember,
  state: MemberState,
  remove: () => Promise<void>,
): Promise<MenuItem[]> {
  const machines = (await swarmMachines()).filter((m) => m.enabled);
  const here = member.machine ?? "local";
  const move = (machine: SwarmMachineInfo | null) => () =>
    void moveSwarmMember(swarm.id, member.name, machine ? machine.handle : null).catch(failed);
  const items: MenuItem[] = [];
  if (member.task && state !== "queued" && machines.length > 1) {
    items.push({
      id: "move",
      label: "Move to Another Machine",
      submenu: [
        ...machines.map((m) => ({
          id: `move:${m.id}`,
          label: m.label,
          verbatim: m.id !== "local",
          checked: m.id === here,
          disabled: m.id === here,
          run: move(m),
        })),
        { kind: "separator" as const },
        { id: "move:auto", label: "Any Machine With Room", run: move(null) },
      ],
    });
    items.push({ kind: "separator" });
  }
  items.push({ id: "remove", label: "Remove from Swarm…", icon: "trash", danger: true, run: () => void remove() });
  return items;
}

const GROUP_LABELS: Record<MemberState, string> = {
  needsInput: "Needs Input",
  failed: "Failed",
  limited: "Usage Limit Reached",
  working: "Working",
  starting: "Starting",
  queued: "Waiting for a Place",
  waiting: "Waiting",
  removed: "Removed",
};

function Members({ swarm, tasks }: { swarm: AgentSwarm; tasks: ReadonlyMap<string, AgentTask> }) {
  const tx = useTx();
  const rows = swarm.members
    .filter((m) => m.name !== "coordinator")
    .map((m) => ({
      member: m,
      task: m.task ? tasks.get(m.task) : undefined,
      state: stateOfMember(m, tasks),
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
  const facts = [
    member.parent ? formatMessage(tx("helper of {name}"), { name: member.parent }) : null,
    member.machineLabel ? formatMessage(tx("runs on {machine}"), { machine: member.machineLabel }) : null,
    provider?.name ?? member.provider,
    task?.model ?? member.model,
    task?.branch,
  ].filter(Boolean);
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
      {state !== "removed" && (
        <IconButton
          size="small"
          icon="more-horizontal"
          title="More Actions"
          onClick={(e) => {
            const at = e.currentTarget.getBoundingClientRect();
            void memberMenu(swarm, member, state, remove).then((items) =>
              showContextMenu({ clientX: at.left, clientY: at.bottom }, items),
            );
          }}
        />
      )}
    </li>
  );
}
