/** An agent task as an editor tab: the conversation and a composer. */
import { firstEntry } from "./historyPage";
import { selectionIn } from "./selection";
import { useFormFactor } from "@/platform/formFactor";
import { executeAction } from "@/platform/actions";
import type { AgentSearchHit, AgentTask } from "@/bindings";
import { isWorktreeSession } from "./worktreePath";
import { formatMessage, useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Button, EmptyState, Icon, IconButton, T } from "@/ui";
import { maybeEditorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import clsx from "clsx";
import {
  type ComponentProps,
  type Ref,
  type RefObject,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import styles from "./Session.module.css";
import autoStyles from "./Automations.module.css";
import { useAgentSettings } from "@/platform/agentSettings";
import {
  defaultAutomationsBackend,
  formatShortTimestamp,
  openAutomations,
  refreshAutomations,
  useAutomations,
} from "./automationsModel";
import { useAgentFontZoomSurface } from "./fontZoom";
import { AgentFontZoomIndicator } from "./AgentFontZoomIndicator";
import {
  entriesKey,
  findSubagent,
  sessionKey,
  subagentStatusLabel,
  subagentTitle,
  subagentWorking,
  type SubagentEntry,
} from "./model";
import { openTaskChanges, useChangesRefresh, useLocalHead, useTaskChanges } from "./session/ChangesTab";
import { FoldedContent } from "./session/Folds";
import { QuestionCard, type QuestionAnswer } from "./session/QuestionForm";
import { SessionComposer } from "./session/SessionComposer";
import { SessionHeader } from "./session/SessionHeader";
import { Stream } from "./session/Stream";
import { setConversationJump, useConversationJump } from "./historySearch";
import { openSessionUsage, useObservabilityUi } from "./observabilityModel";
import {
  focusedSession,
  registerReachableSession,
  setFocusedSession,
  useForwardComposerFocus,
  type FocusedSession,
} from "./sessionFocus";
import { cancelTask, loadEntries, markVisible, openSubagent as openSubagentPage, openTask, useAgents } from "./store";
import { PhoneSession } from "./phoneTasks";
import { CoordinatorLink, PhoneDecisions, PhoneHeader } from "./PhoneConversation";
import { useSwarm } from "./swarm";
import swarmStyles from "./Swarm.module.css";

export function SessionEditor({
  input,
  docked = false,
  ref,
}: {
  input: EditorInput;
  docked?: boolean;
  ref?: Ref<FocusedSession>;
}) {
  const data = input.data as { task: string; subagent?: string };
  return <TaskSession ref={ref} key={data.task} id={data.task} input={input} docked={docked} />;
}

/**
 * What `select` reads from the store while this tab is `shown`. Hidden behind another tab, it keeps
 * what it had when it was hidden: a conversation streaming in the background renders nothing here,
 * and the tab catches up in one render when it is shown again.
 */
function useAgentsWhileShown<T>(shown: boolean, select: (s: ReturnType<typeof useAgents.getState>) => T): T {
  const held = useRef<{ value: T } | null>(null);
  return useAgents((s) => {
    if (shown || !held.current) held.current = { value: select(s) };
    return held.current.value;
  });
}

// Subscribe at the stream so streamed text and in-place entry updates don't render the header, composer or question forms.
function SessionStream({ session, ...props }: Omit<ComponentProps<typeof Stream>, "revision"> & { session: string }) {
  const revision = useAgentsWhileShown(usePaneShown(), (s) => s.entryRevisions.get(session) ?? 0);
  return <Stream {...props} revision={revision} />;
}

/**
 * Discrete width breakpoints on `.session` (`data-narrow-<px>`), replacing `container-type:
 * inline-size` on `.session` / `.conversation`. In WebKit, resizing a size container re-evaluates
 * styles across the entire conversation subtree on every frame (even off-screen rows with
 * `content-visibility: auto`), making splitter drags stutter in long chats.
 */
const SESSION_WIDTH_BREAKPOINTS = [640, 580, 560, 420] as const;

function syncSessionBreakpoints(el: HTMLElement, width: number) {
  if (width <= 0) return;
  for (const bp of SESSION_WIDTH_BREAKPOINTS) {
    const attr = `data-narrow-${bp}`;
    if (width <= bp) {
      if (!el.hasAttribute(attr)) el.setAttribute(attr, "");
    } else if (el.hasAttribute(attr)) {
      el.removeAttribute(attr);
    }
  }
}

function useSessionBreakpoints(ref: RefObject<HTMLDivElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !active) return;
    syncSessionBreakpoints(el, el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentBoxSize?.[0]?.inlineSize ?? el.clientWidth;
      syncSessionBreakpoints(el, width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, active]);
}

/** Keep Quote in the header, clear of the native Copy menu and selection handles. */
function QuoteSelection({ root, task }: { root: RefObject<HTMLDivElement | null>; task: string }) {
  const [text, setText] = useState("");
  useEffect(() => {
    const stream = root.current?.querySelector<HTMLElement>("[data-native-selection]");
    if (!stream) return;
    const update = () => setText(selectionIn(stream));
    update();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [root]);
  if (!text.trim()) return null;
  return (
    <Button
      icon="quote"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        window.getSelection()?.removeAllRanges();
        void executeAction("agents.quoteReply", { task, text });
      }}
    >
      Quote
    </Button>
  );
}

function TaskSession({
  id,
  input,
  docked,
  ref,
}: {
  id: string;
  input: EditorInput;
  docked: boolean;
  ref?: Ref<FocusedSession>;
}) {
  const data = input.data as { task: string; subagent?: string };
  // A subagent's own tab opens on that subagent; the task's tab opens on its conversation.
  const tabSubagent = data.subagent ?? null;
  // A kept-alive tab stays mounted behind the shown one: it isn't read there, nor searched.
  const shown = usePaneShown();
  const task = useAgents((s) => s.tasks.get(id));
  const phone = useContext(PhoneSession);
  const member = !!task?.swarm && task.swarm.member !== "coordinator";
  const entries = useAgentsWhileShown(shown, (s) => s.entries.get(id));
  const { changes, commits, recorded } = useTaskChanges(id);
  useChangesRefresh(id);
  const project = useProject((s) => s.project);
  const head = useLocalHead(
    task && !isWorktreeSession(task, project?.root) ? task.status : null,
    project?.workspace ? (task?.projectRoot ?? project.root) : null,
  );
  // The subagent conversation shown, with the subagents that lead to it (empty: the task's own).
  const dockedSubagent = useAgents((s) => (docked ? s.dockedSubagent : null));
  const [path, setPath] = useState<string[]>(() =>
    tabSubagent ? [tabSubagent] : dockedSubagent ? [dockedSubagent] : [],
  );
  // The docked session follows the list: opening a subagent there shows it in place.
  const [dockedSeen, setDockedSeen] = useState(dockedSubagent);
  if (docked && dockedSeen !== dockedSubagent) {
    setDockedSeen(dockedSubagent);
    setPath(dockedSubagent ? [dockedSubagent] : []);
  }
  const view = path.at(-1) ?? null;
  const viewEntries = useAgentsWhileShown(shown, (s) => s.entries.get(entriesKey(id, view)));
  const loadError = useAgents((s) => s.entryLoads.get(entriesKey(id, view))?.error);
  // Each subagent's card, from its parent's conversation.
  const cards = useAgentsWhileShown(
    shown,
    useShallow((s) => path.map((sub, i) => findSubagent(s.entries.get(entriesKey(id, path[i - 1] ?? null)), sub))),
  );
  // Connecting to the project's agents clears what was loaded before: a tab restored with the
  // project reads its conversation once that is done and the tab is shown, not before (#2414).
  const connected = useAgents((s) => s.loaded);
  useEffect(() => {
    if (!connected || !shown) return;
    // Loaded entries are kept current by the task's events: reopening the tab needn't fetch them again.
    if (!useAgents.getState().entries.has(id)) void loadEntries(id).catch(() => undefined);
  }, [id, connected, shown]);
  useEffect(() => {
    if (shown) return markVisible(id);
  }, [id, shown]);
  useEffect(() => {
    if (connected && shown && view && !useAgents.getState().entries.has(entriesKey(id, view))) {
      void loadEntries(id, view).catch(() => undefined);
    }
  }, [id, view, connected, shown]);
  // A card opens the subagent's page: its own tab beside the task, or in place when docked.
  const openSubagent = useCallback(
    (sub: string) => {
      if (!docked) openSubagentPage(id, sub);
      else setPath((p) => (p.includes(sub) ? p : [...p, sub]));
    },
    [docked, id],
  );
  // Answers in flight, kept across entry reloads so a refresh doesn't lose what was typed.
  const drafts = useRef(new Map<string, QuestionAnswer[]>());
  const [finding, setFinding] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [turnsRequest, setTurnsRequest] = useState(0);
  const [inputFocus, setInputFocus] = useState(0);
  const { conversationWidth } = useAgentSettings();
  const sessionRoot = useRef<HTMLDivElement>(null);
  useSessionBreakpoints(sessionRoot, shown && !!task);
  const { fontZoom, zoomStyle, customChat, indicator } = useAgentFontZoomSurface(
    sessionRoot,
    sessionKey(id),
    docked,
    !!task,
  );
  const canFocusInput = shown && !!task && task.status !== "archived" && !view && !(phone && member);
  const touch = useFormFactor((s) => s.touch);
  const selectionAction = touch && canFocusInput && <QuoteSelection root={sessionRoot} task={id} />;
  const session = useMemo<FocusedSession>(
    () => ({
      taskId: id,
      openFind: () => {
        setFinding(true);
        setFindFocus((n) => n + 1);
      },
      openTurns: () => setTurnsRequest((n) => n + 1),
      focusInput: canFocusInput ? () => setInputFocus((n) => n + 1) : undefined,
    }),
    [canFocusInput, id],
  );
  useImperativeHandle(ref, () => session, [session]);
  useLayoutEffect(() => {
    if (shown && sessionRoot.current?.contains(document.activeElement)) setFocusedSession(session);
    return () => {
      if (focusedSession() === session) setFocusedSession(null);
    };
  }, [session, shown]);
  useLayoutEffect(() => {
    if (session.focusInput) return registerReachableSession(session);
  }, [session]);
  const requestComposerFocus = useCallback(() => setInputFocus((n) => n + 1), []);
  useForwardComposerFocus(sessionRoot, canFocusInput, requestComposerFocus);
  /** Subagent pages only read: back goes up a level, and out of a subagent's own tab to its task. */
  const goBack = () => {
    if (!docked && tabSubagent && path.length <= 1) {
      void Promise.resolve(maybeEditorService()?.closeInput?.(input.key)).then(() => openTask(id));
      return;
    }
    const next = path.slice(0, -1);
    setPath(next);
    if (docked && !next.length) useAgents.setState({ dockedSubagent: null });
  };
  // Forward editor-tab focus to the composer. In the tool window keep arrow navigation on the tab strip.
  useEffect(() => {
    if (!canFocusInput || phone) return;
    const active = document.activeElement;
    if (active && active !== document.body && (docked || !active.closest('[role="tab"]'))) return;
    sessionRoot.current
      ?.querySelector<HTMLElement>("[data-agent-composer] .cm-content")
      ?.focus({ preventScroll: true });
  }, [canFocusInput, phone, docked]);
  const seat = task?.swarm ?? null;
  const coordinating = seat?.member === "coordinator";
  const jump = useObservabilityUi((s) => (s.jump?.task === id ? s.jump : undefined));
  const searchJump = useConversationJump((s) => (s.jump?.task === id ? s.jump : undefined));
  const lastFindQuery = useConversationJump((s) => s.queries[id] ?? "");
  if (shown && jump) {
    if (typeof jump.target === "string") {
      if (path.length !== 1 || view !== jump.target) setPath([jump.target]);
    } else if (view) setPath([]);
  } else if (shown && searchJump) {
    if (searchJump.subagent) {
      if (path.length !== 1 || view !== searchJump.subagent) setPath([searchJump.subagent]);
    } else if (view) setPath([]);
  }
  useLayoutEffect(() => {
    if (shown && typeof jump?.target === "string") useObservabilityUi.setState({ jump: undefined });
  }, [shown, jump]);
  const subagentTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const sub of task?.subagents ?? []) map.set(sub.id, sub.title ?? sub.description ?? "Subagent");
    for (const entry of entries ?? []) {
      if (entry.type === "subagent" && !map.has(entry.id)) map.set(entry.id, subagentTitle(entry));
    }
    return map;
  }, [task?.subagents, entries]);
  const handleJumpSearchHit = useCallback(
    (hit: AgentSearchHit, query: string) => {
      setConversationJump(id, hit, query);
      if (!docked && tabSubagent && (hit.subagentId ?? null) !== tabSubagent) {
        openTask(id, { focus: true });
      }
    },
    [docked, id, tabSubagent],
  );
  if (!task) return <EmptyState title="This agent task no longer exists" />;
  return (
    <div
      ref={sessionRoot}
      className={clsx(
        styles.session,
        docked && styles.docked,
        conversationWidth === "wide" && styles.wideWidth,
        conversationWidth === "full" && styles.fitWidth,
      )}
      style={zoomStyle}
      data-agent-custom-chat={customChat ? "" : undefined}
      onFocusCapture={() => shown && setFocusedSession(session)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && focusedSession() === session) {
          setFocusedSession(null);
        }
      }}
    >
      <div className={styles.conversation}>
        {!view &&
          (phone ? (
            <PhoneHeader task={task} head={head} selectionAction={selectionAction} />
          ) : (
            <SessionHeader
              selectionAction={selectionAction}
              task={task}
              entries={entries ?? null}
              head={head}
              onFocusComposer={() => setInputFocus((n) => n + 1)}
            />
          ))}
        {!phone && seat && !coordinating && !view && <MemberBanner swarmId={seat.swarmId} member={seat.member} />}
        {task.automation && <AutomationProvenanceBanner task={task} />}
        {view && <SubagentBar task={task} path={path} cards={cards} onNavigate={setPath} />}
        <FoldedContent.Provider value={finding && shown}>
          <SessionStream
            key={view ?? ""}
            task={task}
            entries={viewEntries ?? null}
            session={entriesKey(id, view)}
            loadError={loadError}
            subagent={view ? (cards.at(-1) ?? null) : null}
            rootCardIndex={cards[0] && entries && firstEntry(entries) + entries.indexOf(cards[0])}
            onOpenSubagent={openSubagent}
            traceEntry={shown && !view && typeof jump?.target === "number" ? jump.target : undefined}
            searchJump={
              shown && searchJump && (searchJump.subagent ?? null) === view
                ? { entryIndex: searchJump.entryIndex, query: searchJump.query, seq: searchJump.seq }
                : null
            }
            initialFindQuery={lastFindQuery}
            subagentTitles={subagentTitles}
            onJumpSearchHit={handleJumpSearchHit}
            finding={finding}
            findFocus={findFocus}
            turnsRequest={turnsRequest}
            fontZoom={fontZoom}
            onCloseFind={() => setFinding(false)}
            drafts={drafts}
          />
        </FoldedContent.Provider>
        {view ? (
          <>
            <div className={styles.readOnly}>
              <T>Subagents take their instructions from the agent that started them.</T>
            </div>
            <div className={styles.subagentFooter}>
              <Button variant="ghost" icon="arrow-left" onClick={goBack}>
                <T>{tabSubagent && path.length <= 1 ? "Back to Task" : "Back to conversation"}</T>
              </Button>
            </div>
          </>
        ) : (
          <>
            {phone ? (
              <PhoneDecisions
                key={JSON.stringify([phone.target?.request?.type, phone.target?.request?.id])}
                task={task}
                head={head}
                entries={entries ?? null}
                drafts={drafts}
                changes={changes}
              />
            ) : (
              <QuestionCard task={task} entries={entries ?? null} drafts={drafts} />
            )}
            {phone && member ? (
              <CoordinatorLink task={task} />
            ) : (
              <SessionComposer
                task={task}
                focusRequest={inputFocus}
                focusRoot={sessionRoot}
                entries={entries ?? null}
                changes={changes ?? null}
                recordedChanges={recorded}
                commits={commits}
                onOpenChanges={() => openTaskChanges(id)}
                onOpenSubagent={openSubagent}
                onOpenUsageFacet={(facet) => openSessionUsage(id, facet)}
              />
            )}
          </>
        )}
      </div>
      <AgentFontZoomIndicator indicator={indicator} />
    </div>
  );
}

/** Shown in a member's conversation: which swarm it works for, and the way to its board. */
function MemberBanner({ swarmId, member }: { swarmId: string; member: string }) {
  const tx = useTx();
  const swarm = useSwarm(swarmId);
  if (!swarm) return null;
  const machine = swarm.members.find((m) => m.name === member)?.machineLabel;
  return (
    <div className={swarmStyles.memberBanner}>
      <Icon name="swarm" size={13} />
      <span>
        {tx("Member")} <strong>{member}</strong> · {swarm.title}
        {machine && ` · ${formatMessage(tx("runs on {machine}"), { machine })}`}
      </span>
      <span className={swarmStyles.spacer} />
      <Button size="small" onClick={() => void executeAction("agents.openSwarm", { swarmId, member })}>
        <T>Open Swarm</T>
      </Button>
    </div>
  );
}

/** Where a subagent conversation sits: the way back to the task, and the subagent's state. */
function SubagentBar({
  task,
  path,
  cards,
  onNavigate,
}: {
  task: AgentTask;
  path: string[];
  cards: Array<SubagentEntry | undefined>;
  onNavigate: (path: string[]) => void;
}) {
  const tx = useTx();
  const card = cards.at(-1);
  return (
    <div className={styles.subagentBar}>
      <IconButton icon="arrow-left" title="Back" onClick={() => onNavigate(path.slice(0, -1))} />
      <nav className={styles.crumbs} aria-label={tx("Subagent")}>
        <button type="button" className={styles.crumb} onClick={() => onNavigate([])} title={task.title}>
          {task.title}
        </button>
        {path.map((sub, i) => {
          const title = cards[i] ? subagentTitle(cards[i]) : tx("Subagent");
          return (
            <Fragment key={sub}>
              <Icon name="chevron-right" size={12} className={styles.muted} />
              {i === path.length - 1 ? (
                <span className={styles.crumbCurrent} title={cards[i]?.description ?? title}>
                  {title}
                </span>
              ) : (
                <button type="button" className={styles.crumb} onClick={() => onNavigate(path.slice(0, i + 1))}>
                  {title}
                </button>
              )}
            </Fragment>
          );
        })}
      </nav>
      {card && (
        <span className={styles.muted}>
          <T>{subagentStatusLabel(card.status)}</T>
        </span>
      )}
      {card && subagentWorking(card.status) && card.cancellable && (
        <IconButton icon="stop" title="Stop Subagent" onClick={() => void cancelTask(task.id, card.id)} />
      )}
    </div>
  );
}

function AutomationProvenanceBanner({ task }: { task: AgentTask }) {
  const meta = task.automation!;
  const parent = useAutomations((s) => s.snapshot.automations.find((a) => a.id === meta.automationId));
  return (
    <div className={autoStyles.provenanceBanner} data-testid="automation-provenance-banner">
      <div className={autoStyles.provenanceLeft}>
        <Icon name="clock" size={13} />
        <span>
          <T>Automated by</T> <strong>{meta.automationName}</strong>
        </span>
        <span className={autoStyles.mono}>#{meta.runNumber}</span>
        {parent?.enabled && parent.nextRunMs ? (
          <span className={autoStyles.provenanceNext} data-testid="automation-provenance-next">
            <span>·</span>
            <span>
              {parent.nextRunOverrideMs != null ? <T>Next (by agent):</T> : <T>Next:</T>}{" "}
              {formatShortTimestamp(parent.nextRunMs)}
            </span>
          </span>
        ) : null}
        {task.status === "needsInput" && (
          <span className={clsx(autoStyles.tag, autoStyles.tagWarn)}>
            <Icon name="warning" size={11} />
            <T>Waiting for approval</T>
          </span>
        )}
      </div>
      <div className={autoStyles.provenanceActions}>
        {parent?.enabled && (
          <Button
            size="small"
            icon="pause"
            onClick={() => void defaultAutomationsBackend.setEnabled(parent.id, false).then(() => refreshAutomations())}
          >
            <T>Pause Schedule</T>
          </Button>
        )}
        <Button size="small" onClick={() => openAutomations({ tab: "schedules", automationId: meta.automationId })}>
          <T>Open Automation</T>
        </Button>
      </div>
    </div>
  );
}
