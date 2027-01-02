import type { AgentEntry, AgentImage, AgentTurnSummary } from "@/bindings";
import { swarmNames, swarmNotice, useSwarm, useSwarms } from "../swarm";
import { SwarmNotice } from "./SwarmNotice";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { isMacHost } from "@/platform/keymap";
import { basename, useProject } from "@/platform/project";
import { Button, copyText, fileIconName, Icon, IconButton, T, tooltipAttrs } from "@/ui";
import { notifications, usePaneShown } from "@/workbench/contributions";
import clsx from "clsx";
import {
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { PhoneSession } from "../phoneTasks";
import { AgentReply, MessageActions, ReplyActions } from "../AgentReply";
import { CliSignInDialog } from "@/workbench/CliSignInDialog";
import { Composer } from "../Composer";
import { mobileImage, originalImages } from "../mobileImages";
import { ImageStrip } from "../ImageStrip";
import { ReferencedText } from "../ReferenceChip";
import styles from "../Session.module.css";
import { useSubagentMentions } from "../subagentMentions";
import { SubmitButton } from "../SubmitButton";
import { useAgentSettings } from "@/platform/agentSettings";
import {
  canSend,
  messageTokens,
  parseMention,
  resolveTyped,
  subagentMention,
  toPrompt,
  type FileRef,
} from "../composerModel";
import { prependImagePrompt } from "../composerImages";
import {
  formatClockTooltip,
  formatDuration,
  formatSentAt,
  formatTimeRange,
  isLongTurn,
  userMessageText,
} from "../conversation";
import { isSignInErrorMessage, useAgentErrorText } from "../loginHint";
import {
  canForkAt,
  fileCheckpointExpired,
  isBusy,
  recoveryDividerLabel,
  type ReplyTimes,
  type ReplyTurn,
} from "../model";
import { useReadAloudWhenFinished } from "../readAloud";
import { useRevealedText } from "../reveal";
import {
  NO_COMMANDS,
  composerDraft,
  forkTask,
  refreshProviders,
  removeComposerDraft,
  rerunFrom,
  resendMessage,
  retrySubmittedDraft,
  submittedDraft,
  updateComposer,
  useAgentCommands,
  useAgents,
} from "../store";
import { isHiddenPermission } from "../permission";
import { openTaskChanges } from "./ChangesTab";
import { setChangesOptions } from "../changesOptions";
import { PermissionLine, QuestionForm, QuestionRecord, type QuestionAnswer } from "./QuestionForm";
import { providerName, type RowTask, samePropsExcept, type UserEntry } from "./shared";
import { PlanEntry, SubagentCard, ThoughtEntry, ToolEntry } from "./toolEntries";

const NO_IMAGES: AgentImage[] = [];
// The transcript stores Codex review notices as errors and keeps only their text.
const CODEX_APPROVED =
  /^Automatic approval review approved \(risk: (?:low|medium|high|critical), authorization: (?:unknown|low|medium|high)\)(?:: |$)/;

/** When a message was sent, or when the turn behind a reply finished, and how long it took. */
function MessageTime({
  sentMs,
  doneMs,
  at = "sent",
}: {
  sentMs: number | null;
  doneMs: number | null;
  /** Replies show when they finished; messages show when they were sent. */
  at?: "sent" | "done";
}) {
  const shown = at === "done" ? doneMs : sentMs;
  if (shown == null) return null;
  const elapsed = sentMs != null && doneMs != null ? Math.max(0, doneMs - sentMs) : null;
  const showRange = at === "done" && sentMs != null && doneMs != null && isLongTurn(sentMs, doneMs);
  const label = showRange ? formatTimeRange(sentMs, doneMs) : formatSentAt(shown);
  const tooltip = showRange ? formatClockTooltip(sentMs, doneMs) : formatClockTooltip(shown);
  return (
    <span className={styles.messageTime} title={tooltip}>
      {label}
      {elapsed != null && ` · ${formatDuration(elapsed)}`}
    </span>
  );
}

/** Memoized: the earlier entries rendered behind a reopened conversation leave the rest alone. */
function AgentMessage({
  task,
  sessionKey,
  entryIndex,
  text,
  sentMs,
  turnCount,
  reply,
  time,
  working,
  onDiagramDrawn,
}: {
  task: RowTask;
  sessionKey?: string;
  entryIndex?: number;
  text: string;
  sentMs?: number | null;
  turnCount: number;
  reply?: ReplyTurn;
  time?: ReplyTimes | null;
  /** The reply streams: its text is revealed at a pace. */
  working: boolean;
  onDiagramDrawn: () => void;
}) {
  const { smoothText, readRepliesAloud } = useAgentSettings();
  const shown = useRevealedText(text, working && smoothText);
  const watchReadAloud = readRepliesAloud && !!reply && reply.turn === turnCount - 1;
  const paneShown = usePaneShown(watchReadAloud);
  // Settings › Agents › General › Read replies aloud: the turn this reply ends has finished.
  useReadAloudWhenFinished(
    !!reply && reply.turn === turnCount - 1 && task.status === "ready",
    text,
    watchReadAloud && paneShown,
  );
  // The revealed text grows the conversation between its renders: keep following the end.
  useLayoutEffect(() => {
    if (working) onDiagramDrawn();
  }, [shown, working, onDiagramDrawn]);
  const showFinalFooter = !!reply && !(isBusy(task.status) && reply.turn === turnCount - 1);
  return (
    <div className={styles.agentMessage}>
      {!showFinalFooter && sentMs != null && text.trim() && (
        <time
          className={styles.stepTime}
          dateTime={new Date(sentMs).toISOString()}
          {...tooltipAttrs(formatClockTooltip(sentMs), undefined, true)}
        >
          {formatSentAt(sentMs)}
        </time>
      )}
      <div className={styles.agentCard}>
        <AgentReply
          text={shown}
          streaming={working}
          cwd={task.cwd}
          task={task}
          sessionKey={sessionKey}
          entryIndex={entryIndex}
          reply={reply}
          turnCount={turnCount}
          onDiagramDrawn={onDiagramDrawn}
          actions={false}
        />
      </div>
      {/* Only a turn's final reply carries its time and actions, once the turn has ended. */}
      {showFinalFooter && (
        <div className={styles.messageFooter}>
          <MessageTime sentMs={time?.sentMs ?? null} doneMs={time?.doneMs ?? null} at="done" />
          <ReplyActions text={text} task={task} reply={reply} turnCount={turnCount} />
        </div>
      )}
    </div>
  );
}

interface EntryProps {
  index: number;
  task: RowTask;
  authorBase?: string;
  /** Conversation entries key (`task.id` or `entriesKey(task.id, subagent.id)`). */
  sessionKey?: string;
  entry: AgentEntry;
  /** Number of the turn this message started (from 0), when it started one. */
  turn: number | null;
  turnCount: number;
  reply?: ReplyTurn;
  /** When the turn this reply answered was asked and finished. */
  time?: ReplyTimes | null;
  /** How long a finished thought took. */
  thoughtMs?: number | null;
  working: boolean;
  /** Answers in flight, kept across entry reloads so a refresh doesn't lose what was typed. */
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
  onOpenSubagent: (id: string) => void;
  onDiagramDrawn: () => void;
}

function EntryView({
  index,
  task,
  authorBase,
  sessionKey,
  entry,
  turn,
  turnCount,
  reply,
  time,
  thoughtMs,
  working,
  drafts,
  onOpenSubagent,
  onDiagramDrawn,
}: EntryProps) {
  const phone = useContext(PhoneSession);
  switch (entry.type) {
    case "user":
      return <UserMessage task={task} entry={entry} turn={turn} turnCount={turnCount} />;
    case "agent":
      return (
        <AgentMessage
          task={task}
          sessionKey={sessionKey}
          entryIndex={index}
          text={entry.text}
          sentMs={entry.sentMs ?? null}
          turnCount={turnCount}
          reply={reply}
          time={time}
          working={working}
          onDiagramDrawn={onDiagramDrawn}
        />
      );
    case "thought":
      return (
        <ThoughtEntry
          task={task}
          sessionKey={sessionKey}
          entryIndex={index}
          text={entry.text}
          startedMs={entry.startedMs ?? null}
          took={thoughtMs ?? null}
          working={working}
          onDiagramDrawn={onDiagramDrawn}
        />
      );
    case "tool":
      return <ToolEntry task={task} entry={entry} />;
    case "plan":
      return <PlanEntry items={entry.items} explanation={entry.explanation} foldId={`plan:${index}`} />;
    case "subagent":
      return (
        <SubagentCard
          task={task}
          sessionKey={sessionKey}
          entryIndex={index}
          entry={entry}
          onOpen={() => onOpenSubagent(entry.id)}
          onDiagramDrawn={onDiagramDrawn}
        />
      );
    case "message":
      return entry.incoming ? (
        <div className={styles.message}>
          <div className={styles.messageFrom}>
            <T>Task from the parent agent</T>
          </div>
          <div className={styles.user}>
            <ReferencedText text={entry.text} cwd={task.cwd} />
          </div>
        </div>
      ) : (
        <div>
          <div className={styles.messageFrom}>
            <T>Report to the parent agent</T>
          </div>
          <AgentReply
            text={entry.text}
            cwd={task.cwd}
            task={task}
            sessionKey={sessionKey}
            entryIndex={index}
            onDiagramDrawn={onDiagramDrawn}
          />
        </div>
      );
    case "permission":
      // An open AskUserQuestion is the card itself, scrolling with the conversation; answered,
      // the record stays. Pinned requests and settled plain approvals stay out of the stream.
      if (isHiddenPermission(entry)) return null;
      if (entry.chosen) return <PermissionLine task={task} entry={entry} onDiagramDrawn={onDiagramDrawn} />;
      if (phone) return null;
      return (
        <QuestionForm
          key={entry.id}
          task={task}
          entry={entry}
          questions={entry.questions!}
          drafts={drafts}
          onDiagramDrawn={onDiagramDrawn}
        />
      );
    case "question":
      if (entry.chosen) return <QuestionRecord task={task} entry={entry} onDiagramDrawn={onDiagramDrawn} />;
      if (phone) return null;
      return (
        <div className={clsx(styles.permissionLine, styles.permissionAsking)}>
          <Icon name="warning" size={14} />
          <div className={styles.permissionBody}>
            <span className={styles.permissionTitle}>{entry.title}</span>
          </div>
        </div>
      );
    case "notice":
      return <NoticeEntry entry={entry} />;
    case "error":
      if (authorBase === "codex" && CODEX_APPROVED.test(entry.message)) {
        return (
          <div className={clsx(styles.permissionLine, styles.permissionDone)} role="status">
            <Icon name="green-checkmark" size={14} />
            <span className={styles.permissionDetail}>{entry.message}</span>
          </div>
        );
      }
      if (entry.warning) {
        return (
          <div className={styles.notice} role="status">
            <Icon name="warning" size={14} />
            <span>{entry.message}</span>
          </div>
        );
      }
      return <AgentErrorEntry task={task} message={entry.message} />;
  }
}

/** An agent's notice: the permission row's shape, its severity in the icon and feedback colours. */
function NoticeEntry({ entry }: { entry: Extract<AgentEntry, { type: "notice" }> }) {
  const tx = useTx();
  const level = entry.severity === "warning" || entry.severity === "error" ? entry.severity : "info";
  const label =
    level === "error"
      ? tx("Agent notice: error")
      : level === "warning"
        ? tx("Agent notice: warning")
        : tx("Agent notice: information");
  return (
    <div
      className={clsx(styles.permissionLine, styles[`notice${level[0]!.toUpperCase()}${level.slice(1)}`])}
      role="status"
    >
      <Icon
        name={level === "error" ? "error" : level === "warning" ? "warning" : "info"}
        size={14}
        aria-hidden="true"
      />
      <div className={styles.permissionBody} aria-label={label}>
        <span className={styles.permissionTitle}>{entry.title}</span>
        {entry.description && <span className={styles.noticeDescription}>{entry.description}</span>}
      </div>
    </div>
  );
}

/** The reply and its times are rebuilt from the conversation with every chunk: what they say is what counts. */
export const Entry = memo(
  EntryView,
  samePropsExcept<EntryProps>({
    reply: (a, b) =>
      a.reply === b.reply ||
      (!!a.reply &&
        !!b.reply &&
        a.reply.turn === b.reply.turn &&
        a.reply.steered === b.reply.steered &&
        a.reply.prompt === b.reply.prompt),
    time: (a, b) =>
      a.time === b.time || (!!a.time && !!b.time && a.time.sentMs === b.time.sentMs && a.time.doneMs === b.time.doneMs),
  }),
);

/** Offers recovery for the current writer conflict without replacing the saved conversation. */
function AgentErrorEntry({ task, message }: { task: RowTask; message: string }) {
  const [signingIn, setSigningIn] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const text = useAgentErrorText(message);
  const providerCanSignIn = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.canSignIn ?? false);
  const providerBase = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.base ?? task.provider);
  const entries = useAgents((s) => s.entries.get(task.id));
  const canSignIn = isTauri() && providerCanSignIn && isSignInErrorMessage(message);
  const locked =
    providerBase === "codex" &&
    task.status === "failed" &&
    task.error === message &&
    message.includes("already has an active writer");
  const lastUser = locked
    ? entries?.findLast((entry): entry is UserEntry => entry.type === "user" && !entry.steered)
    : undefined;
  const name = providerName(task.provider);
  // Restore the unsent message alongside any text typed since the failed attempt.
  const recover = async (fork: boolean) => {
    setRecovering(true);
    try {
      const original =
        (lastUser && submittedDraft(task.id, lastUser.text)) ??
        (lastUser
          ? { text: lastUser.text, images: await originalImages(lastUser.images ?? []), files: [] }
          : undefined);
      if (!fork) {
        if (original) await retrySubmittedDraft(task.id, original);
        return;
      }
      const target = await forkTask(task.id, null);
      if (target && original) {
        const draft = composerDraft(task.id);
        updateComposer(target, {
          ...prependImagePrompt(draft, original),
          files: [...original.files, ...draft.files],
        });
      }
    } catch (error) {
      notifications().notify({
        level: "error",
        title: fork ? "Couldn't fork the task" : "Couldn't retry the message",
        body: String(error),
      });
    } finally {
      setRecovering(false);
    }
  };
  return (
    <div className={styles.error} role="alert">
      <Icon name="error" size={14} />
      <div className={styles.errorContent}>
        <span>{text}</span>
        {locked && (
          <div className={styles.errorActions}>
            <Button size="small" disabled={recovering || !lastUser} onClick={() => void recover(false)}>
              <T>Retry</T>
            </Button>
            <Button size="small" disabled={recovering} onClick={() => void recover(true)}>
              <T>Fork</T>
            </Button>
          </div>
        )}
        {canSignIn && (
          <div>
            <Button size="small" onClick={() => setSigningIn(true)}>
              <T>Sign In…</T>
            </Button>
          </div>
        )}
      </div>
      {signingIn && (
        <CliSignInDialog
          target={{ kind: "agent", id: task.provider, name, baseId: providerBase }}
          onClose={() => setSigningIn(false)}
          onCompleted={() => {
            void refreshProviders();
            void call(commands.agentRefreshModels(task.provider, true, null)).catch(() => {});
          }}
        />
      )}
    </div>
  );
}

export function UserMessage({
  task,
  entry,
  turn,
  turnCount,
  pending = false,
}: {
  task: RowTask;
  entry: UserEntry;
  turn: number | null;
  turnCount: number;
  pending?: boolean;
}) {
  const tx = useTx();
  const [editing, setEditing] = useState<AgentImage[] | null>(null);
  const [editWidth, setEditWidth] = useState<number | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const swarm = useSwarm(useAgents((s) => s.tasks.get(task.id)?.swarm?.swarmId));
  const providers = useAgents((s) => s.providers);
  const machines = useSwarms((s) => s.machines);
  // A task update brings a new list each time: only changed names draw the message again.
  const sessionSubagents = useAgents(useShallow((s) => s.tasks.get(task.id)?.subagentTypes?.map((t) => t.name)));
  // `@` also names subagents, and in a swarm agents and machines: they stay text too.
  const names = useMemo(() => {
    const subagents = providers.flatMap((p) => p.subagentTypes?.map((t) => t.name) ?? []);
    return new Set([
      ...[...subagents, ...(sessionSubagents ?? [])].flatMap((name) => subagentMention(name)?.slice(1) ?? []),
      ...(swarm ? [...swarmNames(swarm), ...providers.map((p) => p.id), ...machines.map((m) => m.handle)] : []),
    ]);
  }, [swarm, providers, sessionSubagents, machines]);
  if (entry.recovery) {
    const attempt = entry.retryAttempt;
    return (
      <div className={styles.recoveryDivider} role="separator">
        <span className={styles.recoveryRule} aria-hidden="true" />
        <span className={styles.recoveryPill}>
          <Icon name="agent-resume" size={12} />
          <span>{attempt != null ? tx`Retry ${attempt}` : tx(recoveryDividerLabel(entry.recovery))}</span>
          <MessageTime sentMs={entry.sentMs ?? null} doneMs={null} />
        </span>
        <span className={styles.recoveryRule} aria-hidden="true" />
      </div>
    );
  }
  const notice = swarmNotice(entry.text);
  if (notice !== null) return <SwarmNotice text={notice} />;
  const failed = (title: string) => (e: unknown) => notifications().notify({ level: "error", title, body: String(e) });
  const fail = failed("Couldn't send the message");
  const archived = task.status === "archived";
  const { rollback = false } = task.capabilities ?? {};
  const expired = turn !== null && fileCheckpointExpired(task, turn);
  // Editing and running again from a message need an agent that can drop turns.
  const canRewind = !archived && rollback && turn !== null;
  const inPlace = canRewind && !expired;
  const canFork = turn !== null && canForkAt(task, turn, turnCount);
  const text = userMessageText(entry.text);
  const images = entry.images ?? NO_IMAGES;
  const startEditing = () => {
    const width = bubbleRef.current?.getBoundingClientRect().width ?? 0;
    setEditWidth(width > 0 ? width : null);
    if (images.some(mobileImage)) void originalImages(images).then(setEditing, fail);
    else setEditing(images);
  };
  // Images are listed after the files in `attachments` and shown as thumbnails instead.
  // Files mentioned in the text are chips there already.
  const mentioned = new Set(
    messageTokens(text).flatMap((t) => {
      const m = t.kind === "file" ? parseMention(t.value) : null;
      return m ? [basename(m.rel.replace(/\/$/, ""))] : [];
    }),
  );
  const files = entry.attachments.slice(0, entry.attachments.length - images.length).filter((a) => !mentioned.has(a));
  return (
    <div className={clsx(styles.message, styles.userMessage)}>
      <div className={styles.messageHead}>
        {!pending && !(editing && turn !== null) && (
          <MessageActions
            items={[
              { icon: "copy", title: "Copy", onClick: () => void copyText(text) },
              !archived &&
                !!text.trim() && {
                  icon: "quote",
                  title: "Quote",
                  action: "agents.quoteReply",
                  actionArg: { task: task.id, text },
                },
              inPlace && !!entry.text && { icon: "edit", title: "Edit", onClick: startEditing },
              canRewind && {
                icon: "diff-revert",
                iconSize: 14,
                title: expired ? "File rollback is unavailable because this checkpoint expired." : "Roll Back to Here",
                disabled: expired,
                action: "agents.rollBackToMessage",
                actionArg: { task: task.id, turn },
              },
              !archived &&
                !!entry.text &&
                entry.attachments.length === 0 && {
                  icon: "refresh",
                  title: inPlace ? "Run Again From Here" : "Send Again",
                  onClick: () =>
                    void (
                      inPlace
                        ? rerunFrom(task.id, turn, entry.text, images, {
                            title: "Run Again From Here",
                            later: turn < turnCount - 1,
                          })
                        : resendMessage(task.id, entry.text)
                    ).catch(fail),
                },
              canFork && {
                icon: "branch",
                title: "Fork",
                onClick: () => void forkTask(task.id, turn + 1).catch(failed("Couldn't fork the task")),
              },
            ]}
          />
        )}
        <MessageTime sentMs={entry.sentMs ?? null} doneMs={null} />
        <span className={styles.role}>
          <T>You</T>
        </span>
      </div>
      {editing && turn !== null ? (
        <MessageEditor
          key={`edit:${task.id}:${turn}`}
          task={task}
          turn={turn}
          initial={text}
          initialImages={editing}
          initialWidth={editWidth}
          names={names}
          later={turn < turnCount - 1}
          onCancel={() => setEditing(null)}
          onSend={async (nextText, nextImages, nextFiles) => {
            if (await rerunFrom(task.id, turn, nextText, nextImages, undefined, nextFiles)) setEditing(null);
          }}
        />
      ) : (
        <div ref={bubbleRef} className={styles.user}>
          <ReferencedText text={text} cwd={task.cwd} names={names} />
          <ImageStrip images={images} />
          {files.length > 0 && (
            <div className={styles.attachments}>
              {files.map((a, i) => (
                // oxlint-disable-next-line react/no-array-index-key -- attachments from different directories can share a basename
                <span key={i} className={styles.attachment}>
                  <Icon name={fileIconName(a)} size={12} />
                  {a}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      {entry.doneMs != null && entry.turnSummary != null && (
        <TurnDiff task={task} summary={entry.turnSummary} turn={turn} turnCount={turnCount} />
      )}
    </div>
  );
}

/** File mentions already written in `text`, so they render as chips while editing; `names` are not files. */
function mentionFilesOf(text: string, cwd: string, names: ReadonlySet<string>): FileRef[] {
  const seen = new Set<string>();
  const out: FileRef[] = [];
  for (const token of messageTokens(text)) {
    if (token.kind !== "file" || names.has(token.value.slice(1))) continue;
    const mention = parseMention(token.value);
    if (!mention || seen.has(mention.rel)) continue;
    seen.add(mention.rel);
    out.push({ path: resolveTyped(cwd, mention.rel), rel: mention.rel });
  }
  return out;
}

/**
 * What the finished turn changed, as a quiet line under the message: clicking it opens the
 * task's Changes tab on the last turn's scope. Only that turn exists there, so the button is
 * disabled on earlier turns: their counts stay, the wrong-diff action does not.
 */
function TurnDiff({
  task,
  summary,
  turn,
  turnCount,
}: {
  task: RowTask;
  summary: AgentTurnSummary;
  turn: number | null;
  turnCount: number;
}) {
  const tx = useTx();
  const last = turn != null && turn === turnCount - 1;
  return (
    <button
      type="button"
      className={styles.turnDiff}
      disabled={!last}
      aria-label={last ? tx("Open the changes of the last turn") : undefined}
      onClick={() => {
        setChangesOptions({ scope: "turn" });
        openTaskChanges(task.id);
      }}
    >
      {summary.files === 1 ? tx`${summary.files} file changed` : tx`${summary.files} files changed`}
      <span className={styles.added}>+{summary.added}</span>
      <span className={styles.removed}>−{summary.removed}</span>
    </button>
  );
}

/** An earlier message edited in place using the full Composer: sending runs the conversation again from it. */
function MessageEditor({
  task,
  turn,
  initial,
  initialImages,
  initialWidth,
  names,
  later,
  onCancel,
  onSend,
}: {
  task: RowTask;
  turn: number;
  initial: string;
  initialImages: AgentImage[];
  /** Measured width of the bubble being replaced, so editing starts in place without jumping. */
  initialWidth: number | null;
  /** `@` mentions that are not files. */
  names: ReadonlySet<string>;
  /** Turns follow it (they are dropped on send). */
  later: boolean;
  onCancel: () => void;
  onSend: (text: string, images: AgentImage[], files: string[]) => Promise<void>;
}) {
  const project = useProject((s) => s.project);
  const fullTask = useAgents((s) => s.tasks.get(task.id));
  const agentCommands = useAgentCommands(task.provider, task.id, fullTask?.commands ?? NO_COMMANDS);
  const provider = useAgents((s) => s.providers.find((p) => p.id === task.provider));
  const mentions = useSubagentMentions(undefined, provider, fullTask?.subagentTypes);
  const editKey = `edit:${task.id}:${turn}`;
  const draft = useAgents((s) => s.composers.get(editKey));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const [initialSnapshot] = useState(() => ({
    text: initial,
    files: mentionFilesOf(initial, task.cwd, names),
    images: initialImages,
  }));

  useLayoutEffect(() => {
    updateComposer(editKey, initialSnapshot);
    const card = cardRef.current;
    // Focus without native autoFocus scroll jumps; only nudge if the expanded footer sits past the bottom edge.
    card?.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true });
    const scroller = card?.closest(`.${styles.stream}`);
    if (card && scroller instanceof HTMLElement) {
      const view = scroller.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      if (rect.bottom > view.bottom) {
        const nudge = Math.min(rect.bottom - view.bottom + 8, Math.max(0, rect.top - view.top));
        if (nudge > 0) scroller.scrollTop += nudge;
      }
    }
    return () => removeComposerDraft(editKey);
  }, [editKey, initialSnapshot]);

  const canSubmit = !!draft && canSend(draft);
  const send = async () => {
    const current = composerDraft(editKey);
    if (!canSend(current) || pending.current) return;
    const prompt = toPrompt(current);
    pending.current = true;
    setSending(true);
    setError(null);
    try {
      await onSend(prompt.text, prompt.images, prompt.files);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      notifications().notify({
        level: "error",
        title: "Couldn't send the message",
        body: String(e),
      });
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  const cardStyle = initialWidth ? ({ "--edit-width": `${initialWidth}px` } as CSSProperties) : undefined;
  return (
    <>
      <div ref={cardRef} className={styles.editCard} style={cardStyle}>
        <Composer
          id={editKey}
          placeholder="Edit message"
          root={task.cwd}
          projectRoot={fullTask?.projectRoot ?? project?.root ?? task.cwd}
          commands={agentCommands}
          mentions={mentions}
          history={[]}
          config={[]}
          sendWithOverride="modEnter"
          hideStash
          readOnly={sending}
          disabled={!canSubmit || sending}
          onSubmit={() => void send()}
          onEscape={() => {
            if (!pending.current) onCancel();
          }}
          toolbar={
            <span className={styles.editHint} aria-hidden="true">
              <kbd>{isMacHost() ? "⌘" : "Ctrl"}</kbd>
              <kbd>↵</kbd>
            </span>
          }
          actions={
            <span className={styles.editButtons}>
              <IconButton icon="close" title="Cancel" disabled={sending} onClick={onCancel} />
              <SubmitButton
                label="Send"
                pending={sending}
                disabled={!canSubmit || sending}
                onClick={() => void send()}
              />
            </span>
          }
        />
      </div>
      {error && (
        <div className={clsx(styles.error, styles.editError)} role="alert">
          <Icon name="error" size={14} />
          <span>
            <T>Couldn't send the message</T>: {error}
          </span>
        </div>
      )}
      <div className={styles.editNote}>
        {later ? (
          <T>
            The messages after this one are replaced, and the files the agent changed since go back to how they were
            before this message was sent.
          </T>
        ) : (
          <T>The files the agent changed since go back to how they were before this message was sent.</T>
        )}
      </div>
    </>
  );
}
