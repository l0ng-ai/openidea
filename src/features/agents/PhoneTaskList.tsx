import { memo, useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import type { AgentTask } from "@/bindings";
import { useActiveWorkspace, type TaskTarget } from "@/platform/phoneWorkspace";
import { Sheet, navigateRows } from "@/phone/WorkspaceViews";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import {
  Badge,
  Button,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  MenuList,
  SearchField,
  Spinner,
  T,
  type MenuItem,
} from "@/ui";
import { canSend } from "./composerModel";
import { isBusy, isInterrupted, taskDisplayTitle, taskStatusLabel, type TaskListState } from "./model";
import { highlightRangesToIndices, hitKindLabel, setConversationJump, useHistorySearch } from "./historySearch";
import { execution, isOpenRequest, requestLabel } from "./phoneTasks";
import { openTaskChanges, useLocalHead } from "./session/ChangesTab";
import { agentIcon, archiveTask, openHome, useAgents } from "./store";
import { useSwarm } from "./swarm";
import { canArchive, taskMenu } from "./taskActions";
import { TaskStatusMark } from "./TaskStatusMark";
import { useTaskList } from "./useTaskList";
import { isWorktreeSession } from "./worktreePath";
import { reducedMotion } from "@/platform/motion";
import { triggerHaptic } from "@/platform/haptics";
import styles from "./AgentsPhone.module.css";

const SWIPE_SLOP = 8;
const ARCHIVE_ACTION_WIDTH = 76;

interface ActionTarget {
  id: string;
  opener: HTMLElement;
  onFind?: () => void;
}

function TaskActions({ id, opener, close, onFind }: ActionTarget & { close: () => void }) {
  const task = useAgents((s) => s.tasks.get(id));
  const provider = useAgents((s) => s.providers.find((p) => p.id === task?.provider)?.name ?? task?.provider);
  const workspace = useActiveWorkspace((s) => s.current);
  const swarm = useSwarm(task?.swarm?.swarmId);
  useEffect(() => () => opener.focus({ preventScroll: true }), [opener]);
  if (!task) return null;
  const { remote, host, branch } = execution(task, swarm, workspace);
  const actions: MenuItem[] = [{ id: "changes", label: "Show Changes", icon: "diff", run: () => openTaskChanges(id) }];
  if (onFind) actions.unshift({ id: "find", label: "Find in Conversation", icon: "search", run: onFind });
  if (!remote)
    actions.push({
      kind: "action",
      action: "terminal.openAt",
      label: "Open in Terminal",
      icon: "terminal",
      arg: task.cwd,
    });
  if (isBusy(task.status))
    actions.push({
      kind: "action",
      action: "agents.stopThisTurn",
      icon: "stop",
      arg: id,
    });
  return (
    <Sheet title={task.title} onDismiss={close}>
      <div className={styles.sheetMeta}>{[provider, branch, host].filter(Boolean).join(" · ")}</div>
      <MenuList aria-label={task.title} items={taskMenu([task], [], { phoneActions: actions })} onDone={close} />
    </Sheet>
  );
}

export function TaskMenuButton({ id, onFind }: { id: string; onFind: () => void }) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  return (
    <>
      <IconButton
        icon="more"
        className={styles.hit}
        title="Task Actions"
        aria-haspopup="dialog"
        aria-expanded={!!opener}
        onClick={(event) => setOpener(event.currentTarget)}
      />
      {opener && <TaskActions id={id} onFind={onFind} opener={opener} close={() => setOpener(null)} />}
    </>
  );
}

interface Section {
  key: string;
  label: string;
  tasks: AgentTask[];
}

interface ListProps {
  current?: string | null;
  pendingOnly?: boolean;
  toggleFilter?: () => void;
  onSelect: (target: TaskTarget, row: HTMLButtonElement) => void;
}

/** Preserve the shared manual order. While a finger is down, even a status change must not replace its target. */
function useHeldSections(sections: Section[]) {
  const [held, setHeld] = useState<Section[] | null>(null);
  useEffect(() => {
    if (!held) return;
    let frame: number;
    const release = () => {
      frame = requestAnimationFrame(() => setHeld(null));
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, [held]);
  return { sections: held ?? sections, hold: () => setHeld(sections) };
}

export function PhoneTaskList({ current, pendingOnly, toggleFilter, onSelect }: ListProps) {
  const tx = useTx();
  const loaded = useAgents((s) => s.loaded);
  const error = useAgents((s) => s.error);
  const project = useProject((s) => s.project);
  const workspace = useActiveWorkspace((s) => s.current);
  const picker = !!current;
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Map<string, boolean>>(() => new Map());
  const [menu, setMenu] = useState<ActionTarget | null>(null);
  const [swipedId, setSwipedId] = useState<string | null>(null);
  const closeSwipe = useCallback(() => setSwipedId(null), []);
  const showActions = useCallback((id: string, opener: HTMLElement) => {
    setSwipedId(null);
    setMenu({ id, opener });
  }, []);
  const listRef = useRef<HTMLDivElement>(null);
  const swipedIdRef = useRef<string | null>(null);
  useEffect(() => {
    swipedIdRef.current = swipedId;
  }, [swipedId]);
  const head = useLocalHead(workspace && project?.isGit && !project.workspace ? "ready" : null, null);
  const { tasks, unread, matches, organize, pinned, custom, groups, swarmMembers } = useTaskList(
    query,
    head ?? workspace?.branch ?? null,
    workspace?.path ?? null,
  );
  const history = useHistorySearch(query, loaded && tasks.size > 0 && !pendingOnly);
  const historyItems = history.results
    .map((result) => {
      const task = tasks.get(result.taskId);
      return task ? { task, result } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  const needsInput = (task: AgentTask) => task.status === "needsInput";
  const memberNeedsInput = (id: string) => swarmMembers.byCoordinator.get(id)?.some(needsInput);
  const source: Section[] = [
    { key: "pinned", label: tx("Pinned"), tasks: pinned },
    ...custom.map(({ group, tasks }) => ({ key: `c:${group.id}`, label: group.name, tasks })),
    ...groups.map((g) => ({ key: `g:${g.status}`, label: tx(g.label), tasks: g.tasks })),
  ];
  const needs: Section = { key: "g:needsInput", label: tx("Needs Input"), tasks: [] };
  const sections = [needs];
  for (const section of source) {
    const rest: AgentTask[] = [];
    for (const task of section.tasks) {
      const team = !matches && memberNeedsInput(task.id);
      if (needsInput(task) || (!pendingOnly && (team || section.key === needs.key))) needs.tasks.push(task);
      else if (!pendingOnly) rest.push(task);
      if (pendingOnly && team) needs.tasks.push(...swarmMembers.byCoordinator.get(task.id)!.filter(needsInput));
    }
    if (rest.length) sections.push({ ...section, tasks: rest });
  }
  const list = useHeldSections(sections.filter((s) => s.tasks.length));
  useEffect(() => {
    const root = listRef.current;
    if (!root || picker) return;
    let start: { id: string; content: HTMLElement; x: number; y: number; base: number; t: number } | null = null;
    let dragging = false;
    let offset = 0;
    let lastX = 0;
    let lastT = 0;
    let velocity = 0;
    let ticked = false;
    const clearInline = (content: HTMLElement) => {
      content.style.removeProperty("translate");
      content.style.removeProperty("transition");
      content.removeAttribute("data-swiping");
    };
    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      const el = event.target as Element;
      if (el.closest("[data-swipe-action]")) return;
      const row = el.closest<HTMLElement>("[data-agent-task-row]");
      const id = row?.dataset.agentTaskRow;
      if (swipedIdRef.current && swipedIdRef.current !== id) setSwipedId(null);
      const task = id ? useAgents.getState().tasks.get(id) : undefined;
      const content = row?.querySelector<HTMLElement>("[data-swipe-content]");
      if (!row || !id || !task || !canArchive(task) || !content || el.closest("[data-no-swipe]")) {
        start = null;
        return;
      }
      const base = swipedIdRef.current === id ? -ARCHIVE_ACTION_WIDTH : 0;
      start = { id, content, x: touch.clientX, y: touch.clientY, base, t: event.timeStamp };
      dragging = false;
      offset = base;
      lastX = touch.clientX;
      lastT = event.timeStamp;
      velocity = 0;
      ticked = false;
    };
    const onMove = (event: TouchEvent) => {
      if (!start || event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (!dragging) {
        if (Math.hypot(dx, dy) < SWIPE_SLOP) return;
        if (Math.abs(dy) >= Math.abs(dx) || (start.base === 0 && dx >= 0)) {
          start = null;
          return;
        }
        dragging = true;
        start.content.style.transition = "none";
        start.content.setAttribute("data-swiping", "");
      }
      if (event.cancelable) event.preventDefault();
      const dt = event.timeStamp - lastT;
      if (dt > 0) velocity = (touch.clientX - lastX) / dt;
      lastX = touch.clientX;
      lastT = event.timeStamp;
      const raw = start.base + dx;
      if (raw < -ARCHIVE_ACTION_WIDTH) {
        const excess = -ARCHIVE_ACTION_WIDTH - raw;
        offset = -ARCHIVE_ACTION_WIDTH - Math.min(24, Math.pow(excess, 0.7));
      } else {
        offset = Math.min(0, raw);
      }
      const nowTicked = offset <= -ARCHIVE_ACTION_WIDTH / 2;
      if (nowTicked && !ticked) triggerHaptic("selection");
      ticked = nowTicked;
      start.content.style.translate = `${offset}px 0`;
    };
    const onEnd = () => {
      if (!start) return;
      const { id, content } = start;
      const wasDragging = dragging;
      start = null;
      dragging = false;
      if (!wasDragging) return;
      const shouldOpen = offset < -ARCHIVE_ACTION_WIDTH / 2 || (velocity < -0.35 && offset < -16);
      if (reducedMotion()) {
        clearInline(content);
      } else {
        content.style.transition = "translate 180ms cubic-bezier(0.22, 1, 0.36, 1)";
        content.style.translate = shouldOpen ? `${-ARCHIVE_ACTION_WIDTH}px 0` : "0px 0";
        window.setTimeout(() => clearInline(content), 200);
      }
      setSwipedId(shouldOpen ? id : null);
    };
    const onScroll = () => {
      if (swipedIdRef.current) setSwipedId(null);
    };
    root.addEventListener("touchstart", onStart, { passive: true });
    root.addEventListener("touchmove", onMove, { passive: false });
    root.addEventListener("touchend", onEnd);
    root.addEventListener("touchcancel", onEnd);
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("touchstart", onStart);
      root.removeEventListener("touchmove", onMove);
      root.removeEventListener("touchend", onEnd);
      root.removeEventListener("touchcancel", onEnd);
      root.removeEventListener("scroll", onScroll);
    };
  }, [loaded, picker]);
  const visibleCount = source.filter((s) => s.key !== "g:archived").reduce((sum, s) => sum + s.tasks.length, 0);
  const count = needs.tasks.length;
  const toggle = (key: string, value: boolean) => setExpanded((before) => new Map(before).set(key, value));
  if (!loaded)
    return (
      <div className={styles.skeletonList} role="status" aria-label={tx("Loading…")}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className={styles.skeletonRow} aria-hidden="true">
            <span className={styles.skeletonAvatar} />
            <span className={styles.skeletonLines}>
              <span className={styles.skeletonTitle} />
              <span className={styles.skeletonDetail} />
            </span>
          </div>
        ))}
      </div>
    );
  if (error) return <EmptyState title="Cannot load agent tasks">{error}</EmptyState>;
  return (
    <div className={clsx(styles.page, picker && styles.picker)} onKeyDown={navigateRows}>
      {!picker && (
        <div className={styles.toolbar}>
          <h2>
            <T>Agents</T>
          </h2>
          <span>{visibleCount === 1 ? tx("1 task") : tx`${visibleCount} tasks`}</span>
          <Button variant="ghost" icon="plus" onClick={() => openHome()}>
            New Task
          </Button>
        </div>
      )}
      {!!tasks.size && (
        <div className={styles.listBar}>
          <SearchField
            className={styles.search}
            value={query}
            onChange={setQuery}
            placeholder="Search tasks"
            title={tx("Search tasks, agents or branches")}
            aria-label="Search tasks"
          />
          {toggleFilter && (
            <IconButton
              icon="filter"
              title="Show only tasks that need input"
              pressed={pendingOnly}
              className={styles.hit}
              onClick={toggleFilter}
            />
          )}
        </div>
      )}
      <div ref={listRef} className={styles.list} onPointerDownCapture={list.hold}>
        {list.sections.length === 0 && historyItems.length === 0 && !history.indexing && (
          <div className={styles.center}>
            {matches ? (
              <T>No matching tasks</T>
            ) : pendingOnly ? (
              <T>No pending requests in this project.</T>
            ) : (
              <>
                <Icon name="toolwindow-agents" size={32} />
                <T>No agent tasks yet</T>
                <Button variant="primary" onClick={() => openHome()}>
                  New Task
                </Button>
              </>
            )}
          </div>
        )}
        {list.sections.map((section) => {
          const collapsible = !matches && !pendingOnly && (!picker || section.key === "g:archived");
          const folded = collapsible && !(expanded.get(section.key) ?? section.key !== "g:archived");
          const heading = (
            <>
              {section.label}
              <span className={styles.count}>{section.tasks.length}</span>
            </>
          );
          const rows = (folded ? [] : section.tasks).flatMap((task) => {
            const members = matches || pendingOnly ? undefined : swarmMembers.byCoordinator.get(task.id);
            const open =
              !!members &&
              (expanded.get(task.id) ?? !!(memberNeedsInput(task.id) || members.some((m) => m.id === current)));
            return [task, ...(open ? members! : [])].map((row) => {
              const member = swarmMembers.nested.has(row.id);
              return (
                <TaskRow
                  key={row.id}
                  task={tasks.get(row.id) ?? row}
                  head={head}
                  unread={unread.has(row.id)}
                  pinned={organize.pinned.includes(row.id) && section.key !== "pinned"}
                  highlight={matches?.get(row.id)}
                  projectName={project?.workspace ? basename(row.projectRoot ?? project.root) : undefined}
                  current={current}
                  member={member && !matches && !pendingOnly}
                  team={
                    row.id === task.id && members
                      ? { count: members.length, expanded: open, toggle: () => toggle(row.id, !open) }
                      : undefined
                  }
                  onSelect={onSelect}
                  actions={picker ? undefined : showActions}
                  swiped={!picker && swipedId === row.id}
                  onCloseSwipe={closeSwipe}
                />
              );
            });
          });
          return (
            <section key={section.key}>
              {collapsible ? (
                <button
                  type="button"
                  className={styles.sectionHead}
                  aria-expanded={!folded}
                  onClick={() => toggle(section.key, folded)}
                >
                  <Icon name={folded ? "chevron-right" : "chevron-down"} size={14} />
                  {heading}
                </button>
              ) : (
                <h3 className={styles.sectionHead}>{heading}</h3>
              )}
              {!folded && <ul className={styles.rows}>{rows}</ul>}
            </section>
          );
        })}
        {matches && (historyItems.length > 0 || history.indexing) && (
          <section>
            <h3 className={styles.sectionHead}>
              <Icon name="search" size={14} />
              <T>In Conversations</T>
              <span className={styles.count}>{historyItems.length}</span>
              {history.indexing && (
                <span className={styles.indexingStatus}>
                  <Spinner size={11} />
                  <T>Indexing…</T>
                </span>
              )}
            </h3>
            <ul className={styles.rows}>
              {historyItems.map(({ task, result }) => {
                const extraMatches = result.matchCount - result.topHits.length;
                return result.topHits.map((hit, idx) => (
                  <li key={`${task.id}:${hit.subagentId ?? ""}:${hit.entryIndex}`} className={styles.line}>
                    <button
                      type="button"
                      className={styles.historyRow}
                      onClick={(event) => {
                        setConversationJump(task.id, hit, query);
                        onSelect({ task: task.id }, event.currentTarget);
                      }}
                    >
                      {idx === 0 && (
                        <span className={styles.historyHeader}>
                          <span className={styles.rowTitleText}>{taskDisplayTitle(task)}</span>
                          {task.status === "archived" && (
                            <span className={styles.historyTag}>
                              <T>Archived</T>
                            </span>
                          )}
                          {extraMatches > 0 && <span className={styles.count}>{tx`+${extraMatches} more`}</span>}
                        </span>
                      )}
                      <span className={styles.historyExcerpt}>
                        <span className={styles.historyTag}>{tx(hitKindLabel(hit.kind))}</span>
                        <span className={styles.historySnippet}>
                          <HighlightedText text={hit.snippet} indices={highlightRangesToIndices(hit.highlights)} />
                        </span>
                      </span>
                    </button>
                  </li>
                ));
              })}
            </ul>
          </section>
        )}
      </div>
      {!picker && count > 0 && (
        <footer className={styles.footer}>
          <Badge dot tone="warning">
            {tx("Needs Input")}
          </Badge>
          <span>{count === 1 ? tx("1 needs input") : tx`${count} need input`}</span>
        </footer>
      )}
      {menu && <TaskActions {...menu} close={() => setMenu(null)} />}
    </div>
  );
}

const TaskRow = memo(function TaskRow({
  task,
  head,
  unread,
  pinned,
  highlight,
  projectName,
  current,
  member,
  team,
  onSelect,
  actions,
  swiped,
  onCloseSwipe,
}: {
  task: AgentTask & TaskListState;
  head: string | null;
  unread: boolean;
  pinned: boolean;
  highlight?: number[];
  projectName?: string;
  current?: string | null;
  member: boolean;
  team?: { count: number; expanded: boolean; toggle: () => void };
  onSelect: ListProps["onSelect"];
  actions?: (id: string, opener: HTMLElement) => void;
  swiped: boolean;
  onCloseSwipe: () => void;
}) {
  const tx = useTx();
  const workspace = useActiveWorkspace((s) => s.current);
  const provider = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.name ?? task.provider);
  const draft = useAgents((s) => {
    const composer = s.composers.get(task.id);
    return !!composer && canSend(composer);
  });
  const request = useAgents((s) =>
    task.status !== "needsInput" ? undefined : s.entries.get(task.id)?.findLast(isOpenRequest),
  );
  const swarm = useSwarm(task.swarm?.swarmId);
  const { branch, host, remote } = execution(task, swarm, workspace, head);
  const icon = useAgents((s) => (team ? "swarm" : agentIcon(task.provider, s.providers)));
  const currentBranch = head ?? workspace?.branch ?? null;
  const effectiveStatus = task.swarmStatus ?? task.status;
  const status = effectiveStatus === "stopped" ? "Stopped" : taskStatusLabel({ ...task, status: effectiveStatus });
  const quietStatus = (effectiveStatus === "ready" || effectiveStatus === "archived") && !isInterrupted(task);
  const showStatusLabel = !!request || draft || !quietStatus;
  const showState = showStatusLabel || unread || current === task.id;
  const details: string[] = [];
  if (!team && icon === "toolwindow-agents" && provider) details.push(provider);
  if (projectName) details.push(projectName);
  if ((member || remote) && host) details.push(host);
  if (team) details.push(team.count === 1 ? tx("1 member") : tx`${team.count} members`);
  const branchLabel =
    !team && (branch ? branch !== currentBranch : isWorktreeSession(task, workspace?.path))
      ? (branch ?? tx("Worktree"))
      : null;
  const showDetail = details.length > 0 || branchLabel !== null;
  return (
    <li className={clsx(styles.line, member && styles.member, swiped && styles.swiped)} data-agent-task-row={task.id}>
      {actions && canArchive(task) && (
        <button
          type="button"
          data-swipe-action=""
          className={styles.swipeArchive}
          aria-label={tx("Archive")}
          tabIndex={swiped ? 0 : -1}
          onClick={() => {
            onCloseSwipe();
            void archiveTask(task.id);
          }}
        >
          <Icon name="archive" size={16} />
          <span>
            <T>Archive</T>
          </span>
        </button>
      )}
      <div data-swipe-content="" className={clsx(styles.swipeContent, current === task.id && styles.selected)}>
        <button
          type="button"
          data-workspace-row=""
          className={styles.row}
          aria-current={current === task.id || undefined}
          aria-description={[
            team ? tx("Swarm") : provider,
            workspace?.name,
            host,
            branch,
            unread && tx("Unread"),
            tx(status),
          ]
            .filter(Boolean)
            .join(" · ")}
          onClick={(event) => {
            if (swiped) {
              onCloseSwipe();
              return;
            }
            if (useAgents.getState().tasks.has(task.id)) onSelect({ task: task.id, request }, event.currentTarget);
          }}
          onContextMenu={
            actions &&
            ((e) => {
              e.preventDefault();
              actions(task.id, e.currentTarget);
            })
          }
        >
          <Icon name={icon} size={19} />
          <span className={styles.rowText}>
            <span className={clsx(styles.rowTitle, (unread || request) && styles.unread)}>
              {pinned && <Icon name="pin" size={12} label={tx("Pinned")} />}
              <span className={styles.rowTitleText}>
                {highlight?.length ? <HighlightedText text={task.title} indices={highlight} /> : task.title}
              </span>
            </span>
            {showDetail && (
              <span className={styles.rowDetail}>
                {details.join(" · ")}
                {branchLabel && (
                  <span className={styles.branch}>
                    <Icon name="branch" size={12} />
                    {branchLabel}
                  </span>
                )}
              </span>
            )}
          </span>
          {showState && (
            <span className={styles.state}>
              {(showStatusLabel || unread) && (
                <span>
                  {request ? (
                    <Icon name="warning" size={14} />
                  ) : (
                    <span aria-hidden="true">
                      <TaskStatusMark task={task.id} />
                    </span>
                  )}
                  {showStatusLabel && (request ? requestLabel(request) : draft ? tx("Draft") : tx(status))}
                </span>
              )}
              {request && draft && (
                <span>
                  <T>Draft</T>
                </span>
              )}
              {current === task.id && (
                <span className={styles.current}>
                  <T>Current</T>
                </span>
              )}
            </span>
          )}
        </button>
        {team && (
          <IconButton
            icon={team.expanded ? "chevron-down" : "chevron-right"}
            className={styles.hit}
            title="Swarm members"
            data-no-swipe=""
            aria-description={task.title}
            aria-expanded={team.expanded}
            onClick={team.toggle}
          />
        )}
      </div>
    </li>
  );
});
