/**
 * Swarm editor with the shared board, member conversations, and mention history.
 */
import clsx from "clsx";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentSwarm, AgentTask, SwarmMachineInfo, SwarmMember, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Select,
  SearchField,
  showContextMenu,
  T,
  Tabs,
  tooltipAttrs,
  type MenuItem,
} from "@/ui";
import type { EditorInput } from "@/workbench/contributions";
import { confirm, showError } from "@/workbench/messages";
import { formatSentAt } from "./conversation";
import { cancelTask, openTask, useAgents } from "./store";
import {
  MEMBER_GROUPS,
  loadBoard,
  moveSwarmMember,
  removeSwarmMember,
  renameSwarm,
  resumeSwarm,
  stateOfMember,
  stopSwarm,
  swarmMachines,
  swarmProgress,
  switchSwarmMemberModel,
  useBoard,
  useSwarm,
  type MemberState,
} from "./swarm";
import { filterPosts } from "./swarmBoard";
import { Markdown } from "./Markdown";
import { SwarmOverview } from "./SwarmOverview";
import { SwarmAvatar } from "./SwarmAvatar";
import { SwarmGraph } from "./SwarmGraph";
import styles from "./Swarm.module.css";

type Tab = "overview" | "board" | "members" | "graph";

const PRODUCT = "OpenIDEA";

const failed = (e: unknown) => void showError("Swarm", e instanceof Error ? e.message : String(e));

export function SwarmEditor({ input }: { input: EditorInput }) {
  const { swarmId, member = "coordinator" } = input.data as {
    swarmId: string;
    member?: string;
  };
  return <SwarmPanel key={swarmId + ":" + member} swarmId={swarmId} reader={member} />;
}

function SwarmPanel({ swarmId, reader }: { swarmId: string; reader: string }) {
  const tx = useTx();
  const swarm = useSwarm(swarmId);
  const posts = useBoard(swarmId);
  const tasks = useAgents((s) => s.tasks);
  const [tab, setTab] = useState<Tab>(reader === "coordinator" ? "overview" : "board");
  const [thread, setThread] = useState<string | null>(null);
  const [target, setTarget] = useState<{
    seq: number;
    revision: number;
  } | null>(null);
  const showPost = (seq: number) => {
    if (!posts?.some((post) => post.seq === seq)) return;
    setTarget((last) => ({ seq, revision: (last?.revision ?? 0) + 1 }));
    setTab("board");
  };
  const connected = useAgents((s) => s.loaded);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!connected) return;
    let live = true;
    void loadBoard(swarmId).catch((e: unknown) => {
      if (live) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      live = false;
    };
  }, [connected, swarmId]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  if (error && !posts) return <EmptyState title="Couldn’t load Swarm">{error}</EmptyState>;
  if (!swarm) return <EmptyState title="Loading…" />;
  const progress = swarmProgress(swarm, tasks);
  const workers = swarm.members.filter((m) => m.name !== "coordinator");
  const needsInputMembers = swarm.members.filter(
    (m) => !m.removed && m.task && stateOfMember(m, tasks) === "needsInput",
  );
  const beginRename = () => {
    setTitleDraft(swarm.title);
    setEditingTitle(true);
  };
  const commitRename = () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next !== swarm.title) void renameSwarm(swarm.id, next).catch(failed);
  };
  const openMemberConversation = (name: string) => {
    const task = swarm.members.find((m) => m.name === name)?.task;
    if (task) openTask(task);
  };
  return (
    <section className={styles.panel} aria-label={tx("Swarm")}>
      <header className={styles.header}>
        <Icon name="swarm" size={14} />
        {editingTitle ? (
          <div className={styles.titleEdit}>
            <Input
              className={styles.titleInput}
              aria-label={tx("Swarm title")}
              value={titleDraft}
              autoFocus
              onChange={(e) => setTitleDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                else if (e.key === "Escape") setEditingTitle(false);
              }}
            />
            <IconButton size="small" icon="check" title="Save title" onClick={commitRename} />
            <IconButton size="small" icon="close" title="Cancel" onClick={() => setEditingTitle(false)} />
          </div>
        ) : (
          <>
            <span className={styles.title} title={swarm.title} onDoubleClick={beginRename}>
              {swarm.title}
            </span>
            <IconButton size="small" icon="edit" title="Rename Swarm" onClick={beginRename} />
            <StateBadge swarm={swarm} />
            <span className={styles.spacer} />
          </>
        )}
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
      </header>
      {needsInputMembers.length > 0 && (
        <div className={styles.needsInputBar} role="status">
          <Icon name="warning" size={13} />
          <span>
            <T>Waiting for approval:</T>
          </span>
          {needsInputMembers.map((m) => (
            <Button key={m.name} size="small" variant="secondary" onClick={() => m.task && openTask(m.task)}>
              {m.name}
            </Button>
          ))}
        </div>
      )}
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
      <>
        <Tabs
          className={styles.navigation}
          variant="compact"
          aria-label={tx("Swarm")}
          items={[
            { id: "overview", label: tx("Overview") },
            {
              id: "board",
              label: tx("Board"),
              trailing: posts?.length ?? swarm.head,
            },
            {
              id: "members",
              label: tx("Members"),
              trailing: swarm.members.filter((m) => !m.removed).length,
            },
            { id: "graph", label: tx("Graph") },
          ]}
          activeId={tab}
          onSelect={(id) => setTab(id as Tab)}
        />
        {tab === "overview" && (
          <SwarmOverview swarm={swarm} posts={posts ?? []} onJump={showPost} thread={thread} onThread={setThread} />
        )}
        <div hidden={tab !== "board"} className={styles.tabBody}>
          <Board
            key={target?.revision ?? 0}
            swarm={swarm}
            posts={posts ?? []}
            reader={reader}
            active={tab === "board"}
            target={target?.seq}
            onJump={showPost}
          />
        </div>
        <div hidden={tab !== "members"} className={styles.tabBody}>
          <Members swarm={swarm} tasks={tasks} posts={posts ?? []} onJump={showPost} />
        </div>
        {tab === "graph" && (
          <SwarmGraph
            onThread={(name) => {
              setThread(name);
              setTab("overview");
            }}
            onOpenMember={openMemberConversation}
            swarm={swarm}
            posts={posts ?? []}
            onJump={showPost}
          />
        )}
      </>
    </section>
  );
}

function summaryText(
  tx: (s: string) => string,
  progress: {
    total: number;
    working: number;
    queued: number;
    needsInput: number;
    failed: number;
  },
): string {
  const parts = [
    progress.total === 1 ? tx("1 worker") : formatMessage(tx("{count} workers"), { count: progress.total }),
  ];
  if (progress.working) parts.push(formatMessage(tx("{count} working"), { count: progress.working }));
  if (progress.queued)
    parts.push(
      formatMessage(tx("{count} waiting for a place"), {
        count: progress.queued,
      }),
    );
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

const LABELS = ["done", "error", "blocked", "silent", "stall", "approved"] as const;

function postLabel(text: string): (typeof LABELS)[number] | null {
  const match = /\[(done|error|blocked|silent|stall|approved)\]/.exec(text.slice(0, 200));
  return match ? (match[1] as (typeof LABELS)[number]) : null;
}

function Board({
  swarm,
  posts,
  reader,
  active,
  target,
  onJump,
}: {
  swarm: AgentSwarm;
  posts: readonly SwarmPost[];
  reader: string;
  active: boolean;
  target?: number;
  onJump: (seq: number) => void;
}) {
  const tx = useTx();
  const [query, setQuery] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [follow, setFollow] = useState(target == null);
  const list = useRef<HTMLOListElement>(null);
  const recipient = swarm.members.find((m) => m.name === to);
  const shown = useMemo(() => filterPosts(posts, query, from, recipient), [posts, query, from, recipient]);
  const member = swarm.members.find((m) => m.name === reader);
  const firstNew = member && shown.find((p) => p.seq > (member.readSeq ?? 0) && p.author !== reader);
  useLayoutEffect(() => {
    if (target == null) return;
    const row = list.current?.querySelector<HTMLElement>(`[data-seq="${target}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
  }, [target]);
  useEffect(() => {
    if (active && follow && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [active, follow, shown.length]);
  const members = swarm.members.map((m) => ({
    value: m.name,
    label: m.name,
    verbatim: true,
  }));
  const senders = [...new Set([...members.map((m) => m.value), ...posts.map((p) => p.author)])];
  return (
    <div className={styles.board}>
      <div className={styles.boardBar}>
        <SearchField
          className={styles.search}
          value={query}
          onChange={setQuery}
          placeholder="Search posts"
          aria-label="Search posts"
        />
        <Select
          variant="ghost"
          aria-label="Filter by sender"
          value={from}
          onChange={setFrom}
          options={[
            { value: "", label: "All senders" },
            ...senders.map((name) => ({
              value: name,
              label: name === "openidea" ? PRODUCT : name,
              verbatim: true,
            })),
          ]}
        />
        <Select
          variant="ghost"
          aria-label="Filter by recipient"
          value={to}
          onChange={setTo}
          options={[{ value: "", label: "All recipients" }, ...members]}
        />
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
            <T>{posts.length ? "No matching posts" : "No posts yet."}</T>
          </li>
        )}
        {active &&
          shown.map((p) => (
            <Fragment key={p.seq}>
              {p.seq === firstNew?.seq && (
                <li className={styles.unread}>{formatMessage(tx("Unread by {member}"), { member: reader })}</li>
              )}
              <PostRow cwd={swarm.projectRoot ?? ""} post={p} onJump={onJump} selected={target === p.seq} />
            </Fragment>
          ))}
      </ol>
    </div>
  );
}

function PostRow({
  post,
  onJump,
  selected,
  cwd,
}: {
  cwd: string;
  post: SwarmPost;
  onJump: (seq: number) => void;
  selected: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const lines = post.text.split("\n");
  const preview = lines.slice(0, 5).join("\n").slice(0, 420);
  const long = preview.length < post.text.length;
  const label = postLabel(post.text);
  const mentions = (post.mentions ?? []).filter((m) => m !== post.author);
  const system = post.author === "openidea";
  return (
    <li
      className={clsx(styles.post, system && styles.systemPost, selected && styles.selectedPost)}
      data-seq={post.seq}
      tabIndex={-1}
    >
      <div className={styles.postHead}>
        <SwarmAvatar name={post.author} />
        <span className={styles.author}>{system ? PRODUCT : post.author}</span>
        {mentions.length > 0 && (
          <span className={styles.muted}>
            {"→ "}
            {mentions.map((m) => `@${m}`).join(" ")}
          </span>
        )}
        {label && <span className={clsx(styles.label, styles[`label_${label}`])}>{label}</span>}
        <span className={styles.spacer} />
        <span className={styles.seq}>#{post.seq}</span>
        <span className={styles.time}>{post.timeMs != null && formatSentAt(post.timeMs)}</span>
      </div>
      <div className={styles.postText}>
        <Markdown
          text={long && !expanded ? preview.trimEnd() + "…" : post.text}
          cwd={cwd}
          boardPost={{ seq: post.seq, onJump }}
        />
        {long && (
          <button type="button" className={styles.ref} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <T>{expanded ? "Show less" : "Show more"}</T>
          </button>
        )}
      </div>
    </li>
  );
}

// Members

/** Where a member can go or switch: another model/agent, another machine, or removal. */
async function memberMenu(
  swarm: AgentSwarm,
  member: SwarmMember,
  task: AgentTask | undefined,
  state: MemberState,
  remove: () => Promise<void>,
): Promise<MenuItem[]> {
  const machines = (await swarmMachines()).filter((m) => m.enabled);
  const here = member.machine ?? "local";
  const move = (machine: SwarmMachineInfo | null) => () =>
    void moveSwarmMember(swarm.id, member.name, machine ? machine.handle : null).catch(failed);
  const items: MenuItem[] = [];
  const canSwitch = member.task && state !== "working" && state !== "starting" && state !== "queued";
  if (canSwitch) {
    const { modelCatalogs, providers, hiddenProviders } = useAgents.getState();
    const currentModel = task?.model ?? member.model ?? "";
    const options =
      task?.config ??
      modelCatalogs.get(member.provider)?.config ??
      providers.find((p) => p.id === member.provider)?.config ??
      [];
    const modelOption = options.find((o) => o.category === "model");
    if (modelOption && modelOption.values.length > 1) {
      items.push({
        id: "switch-model",
        label: "Switch Model",
        submenu: modelOption.values.map((v) => ({
          id: `model:${v.value}`,
          label: v.name || v.value,
          verbatim: true,
          checked: v.value === currentModel,
          disabled: v.value === currentModel,
          run: () =>
            void switchSwarmMemberModel(swarm.id, member.name, {
              model: v.value,
              reason: state === "limited" ? "usage limit" : "user request",
            }).catch(failed),
        })),
      });
    }
    const otherAgents = providers.filter(
      (p) => p.installed && p.id !== member.provider && !hiddenProviders.includes(p.id),
    );
    if (otherAgents.length > 0) {
      items.push({
        id: "switch-agent",
        label: "Switch Agent",
        submenu: otherAgents.map((p) => ({
          id: `agent:${p.id}`,
          label: p.name,
          verbatim: true,
          run: () =>
            void switchSwarmMemberModel(swarm.id, member.name, {
              agent: p.id,
              reason: state === "limited" ? "usage limit" : "user request",
            }).catch(failed),
        })),
      });
    }
    if (items.length > 0) items.push({ kind: "separator" });
  }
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
  items.push({
    id: "remove",
    label: "Remove from Swarm…",
    icon: "trash",
    danger: true,
    run: () => void remove(),
  });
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

function Members({
  swarm,
  tasks,
  posts,
  onJump,
}: {
  swarm: AgentSwarm;
  tasks: ReadonlyMap<string, AgentTask>;
  posts: readonly SwarmPost[];
  onJump: (seq: number) => void;
}) {
  const tx = useTx();
  const [query, setQuery] = useState("");
  const [removedOpen, setRemovedOpen] = useState(false);
  const latest = useMemo(() => new Map(posts.filter((p) => !p.workItems?.length).map((p) => [p.author, p])), [posts]);
  const needle = query.trim().toLowerCase();
  const rows = swarm.members
    .map((member) => ({
      member,
      task: member.task ? tasks.get(member.task) : undefined,
      state: stateOfMember(member, tasks),
      post: latest.get(member.name),
    }))
    .filter(
      ({ member, task, post }) =>
        !needle ||
        [
          member.name,
          member.owns,
          task?.model ?? member.model,
          member.provider,
          member.machineLabel,
          task?.branch,
          post?.text,
        ].some((value) => value?.toLowerCase().includes(needle)),
    );
  const coordinator = rows.find((r) => r.member.name === "coordinator");
  const row = (r: (typeof rows)[number]) => <MemberRow key={r.member.name} swarm={swarm} {...r} onJump={onJump} />;
  return (
    <div className={styles.board}>
      <div className={styles.boardBar}>
        <SearchField
          className={styles.search}
          placeholder="Search members"
          aria-label="Search members"
          value={query}
          onChange={setQuery}
        />
      </div>
      <div className={styles.members}>
        {coordinator && (
          <section aria-label={tx("Coordinator")}>
            <h3 className={styles.groupHead}>
              <T>Coordinator</T>
            </h3>
            <ul className={styles.memberRows}>{row(coordinator)}</ul>
          </section>
        )}
        {MEMBER_GROUPS.map((group) => {
          const matching = rows.filter((r) => r.member.name !== "coordinator" && r.state === group);
          if (!matching.length) return null;
          const label = (
            <>
              <T>{GROUP_LABELS[group]}</T> <span className={styles.muted}>{matching.length}</span>
            </>
          );
          const collapsible = group === "removed" && !needle;
          const expanded = !collapsible || removedOpen;
          return (
            <section key={group} aria-label={tx(GROUP_LABELS[group])}>
              <h3 className={styles.groupHead}>
                {collapsible ? (
                  <button
                    className={styles.disclosure}
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setRemovedOpen(!expanded)}
                  >
                    <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />
                    {label}
                  </button>
                ) : (
                  label
                )}
              </h3>
              {expanded && <ul className={styles.memberRows}>{matching.map(row)}</ul>}
            </section>
          );
        })}
        {!rows.length && <EmptyState title="No matching members" />}
      </div>
    </div>
  );
}

function MemberRow({
  swarm,
  member,
  task,
  state,
  post,
  onJump,
}: {
  swarm: AgentSwarm;
  member: SwarmMember;
  task: AgentTask | undefined;
  state: MemberState;
  post?: SwarmPost;
  onJump: (seq: number) => void;
}) {
  const tx = useTx();
  const providers = useAgents((s) => s.providers);
  const provider = providers.find((p) => p.id === member.provider);
  const coordinator = member.name === "coordinator";
  const workspaceLabel =
    !coordinator && member.workspace === "shared"
      ? tx("shared folder")
      : !coordinator && member.workspace === "scratch"
        ? tx("scratch")
        : null;
  const facts = [
    coordinator ? tx(GROUP_LABELS[state]) : null,
    member.parent ? formatMessage(tx("helper of {name}"), { name: member.parent }) : null,
    member.machineLabel ? formatMessage(tx("runs on {machine}"), { machine: member.machineLabel }) : null,
    provider?.name ?? member.provider,
    task?.model ?? member.model,
    member.effort ? formatMessage(tx("effort {effort}"), { effort: member.effort }) : null,
    workspaceLabel,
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
        aria-label={formatMessage(tx("Open conversation with {member}"), {
          member: member.name,
        })}
        disabled={!task}
        onClick={() => task && openTask(task.id)}
        {...tooltipAttrs(task ? tx("Open Conversation") : tx("Starting"))}
      >
        <SwarmAvatar name={member.name} />
        <span className={styles.memberName}>{member.name}</span>
        <span className={styles.memberFacts}>{facts.join(" · ")}</span>
        {member.owns && <span className={styles.memberOwns}>{member.owns}</span>}
        {post && (
          <span className={styles.memberReport} title={post.text}>
            {post.text}
          </span>
        )}
        {state === "failed" && task?.error && <span className={styles.memberError}>{task.error}</span>}
      </button>
      {post && (
        <button
          type="button"
          className={styles.ref}
          aria-label={formatMessage(tx("Show post #{seq} on board"), {
            seq: post.seq,
          })}
          onClick={() => onJump(post.seq)}
        >
          #{post.seq}
        </button>
      )}
      {!coordinator && (state === "working" || state === "needsInput") && task && (
        <IconButton size="small" icon="stop" title="Stop" onClick={() => void cancelTask(task.id)} />
      )}
      {!coordinator && state !== "removed" && (
        <IconButton
          size="small"
          icon="more-horizontal"
          title="More Actions"
          onClick={(e) => {
            const at = e.currentTarget.getBoundingClientRect();
            void memberMenu(swarm, member, task, state, remove).then((items) =>
              showContextMenu({ clientX: at.left, clientY: at.bottom }, items),
            );
          }}
        />
      )}
    </li>
  );
}
