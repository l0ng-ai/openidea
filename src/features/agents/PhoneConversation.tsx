import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import clsx from "clsx";
import { useShallow } from "zustand/react/shallow";
import type { AgentChange, AgentEntry, AgentTask } from "@/bindings";
import { allowsInboxBanner, pendingCount, usePhoneInbox } from "@/phone/inbox";
import { usePhoneRecovery } from "@/phone/session";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, fileIconName, Icon, IconButton, T } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { RemoteKindTag } from "@/workbench/ProjectBadge";
import { FormCard } from "./FormCard";
import { firstEntry } from "./historyPage";
import { asksInCard, permissionResult } from "./permission";
import { awaitingConfirmation, reviewRequest, type Review, type ReviewTarget } from "./phoneReply";
import { execution, isOpenRequest, PhoneSession, sameRequest, type Decision, type Request } from "./phoneTasks";
import { openTaskChanges } from "./session/ChangesTab";
import { PermissionLine, QuestionForm, type QuestionAnswer } from "./session/QuestionForm";
import { InlineDiffOutput } from "./session/toolEntries";
import { agentIcon, loadEntries, useAgents } from "./store";
import { useSwarm } from "./swarm";
import { TaskStatusMark } from "./TaskStatusMark";
import styles from "./AgentsPhone.module.css";

interface Scope {
  task: AgentTask;
  head: string | null;
}

export function PhoneHeader({ task, head }: Scope) {
  const tx = useTx();
  const { workspace, select } = useContext(PhoneSession)!;
  const swarm = useSwarm(task.swarm?.swarmId);
  const provider = useAgents((s) => s.providers.find((p) => p.id === task.provider)?.name ?? task.provider);
  const { branch, host, remote } = execution(task, swarm, workspace, head);
  const [expanded, setExpanded] = useState(!!task.swarm && task.swarm.member !== "coordinator");
  const members = swarm?.members.filter((m) => !m.removed && m.task);
  const tasks = useAgents((s) => (swarm ? s.tasks : null));
  return (
    <div className={styles.environment}>
      <div className={styles.facts}>
        <Icon name={agentIcon(task.provider)} size={16} />
        <span>{provider}</span>
        {branch && (
          <>
            <Icon name="branch" size={15} />
            <span>{branch}</span>
          </>
        )}
        <span>{remote ? host : task.isolation === "worktree" ? tx("Worktree") : tx("Shared checkout")}</span>
      </div>
      {swarm && members && (
        <>
          <button type="button" className={styles.team} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <Icon name="swarm" />
            <strong>{swarm.title}</strong>
            {members.length === 2 ? tx("1 member") : tx`${Math.max(0, members.length - 1)} members`}
            <Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} />
          </button>
          {expanded &&
            members.map((m) => {
              const row = m.task && tasks?.get(m.task);
              if (!row) return null;
              const scope = execution(row, swarm, workspace, head);
              return (
                <button
                  key={row.id}
                  type="button"
                  aria-current={task.id === row.id || undefined}
                  className={clsx(styles.row, task.id === row.id && styles.selected)}
                  onClick={() => select({ task: row.id })}
                >
                  <Icon name={agentIcon(row.provider)} />
                  <span className={styles.rowText}>
                    <span className={styles.rowTitle}>{row.title}</span>
                    <span className={styles.rowDetail}>
                      {[row.id === swarm.coordinator && tx("Coordinator"), scope.host, scope.branch]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <TaskStatusMark task={row.id} />
                </button>
              );
            })}
        </>
      )}
    </div>
  );
}

export function CoordinatorLink({ task }: { task: AgentTask }) {
  const { select } = useContext(PhoneSession)!;
  const swarm = useSwarm(task.swarm?.swarmId);
  return (
    <div className={styles.coordinator}>
      <Button icon="swarm" disabled={!swarm} onClick={() => swarm && select({ task: swarm.coordinator })}>
        Message Coordinator
      </Button>
    </div>
  );
}

/** A quiet, in-flow summary instead of a second Inbox or a popup over the input. */
function SwitchNotice({ id }: { id: string }) {
  const tx = useTx();
  const { workspace, pick, returned } = useContext(PhoneSession)!;
  const other = usePhoneInbox(
    useShallow((s) =>
      s.items.filter(
        (i) => i.workspaceKey === workspace.key && i.task !== id && i.kind === "input" && allowsInboxBanner(i),
      ),
    ),
  );
  const cleared = usePhoneInbox((s) => returned && !pendingCount(s.items, workspace.key));
  if (cleared)
    return (
      <div className={clsx(styles.notice, styles.done)}>
        <Icon name="check" size={16} />
        <div role="status">
          <T>No pending requests in this project.</T>
        </div>
        <Button variant="ghost" onClick={() => void executeAction("phone.inbox")}>
          Inbox
        </Button>
      </div>
    );
  if (!other.length) return null;
  const count = new Set(other.map((i) => i.task)).size;
  const questions = other.filter((i) => i.question || i.request?.type === "question").length;
  const approvals = other.length - questions;
  return (
    <div className={styles.notice}>
      <Icon name="warning" size={16} />
      <div role="status">
        {count === 1 ? tx("1 other task needs input") : tx`${count} other tasks need input`}
        <small>
          {[
            approvals && (approvals === 1 ? tx("1 approval") : tx`${approvals} approvals`),
            questions && (questions === 1 ? tx("1 question") : tx`${questions} questions`),
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </div>
      <Button variant="ghost" aria-haspopup="dialog" onClick={pick}>
        Switch
      </Button>
    </div>
  );
}

function ChangesPreview({ task, first }: { task: AgentTask; first?: AgentChange }) {
  const tx = useTx();
  const [diff, setDiff] = useState<{ first: AgentChange; text: string }>();
  useEffect(() => {
    if (!first || task.remote) return;
    let live = true;
    void call(commands.vcsDiffText(first.path, false))
      .then((text) => {
        const hunk = text.indexOf("@@ ");
        if (live && hunk >= 0) setDiff({ first, text: text.slice(hunk).split("\n", 24).join("\n") });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [first, task.remote]);
  return (
    <div className={styles.changes}>
      <button type="button" aria-label={tx("Show Changes")} onClick={() => openTaskChanges(task.id)}>
        {first ? (
          <>
            <Icon name={fileIconName(first.relPath, first.path)} size={15} />
            <span>{first.relPath}</span>
            <span>+{first.added}</span>
            <span>−{first.removed}</span>
          </>
        ) : (
          <span>
            <T>Show Changes</T>
          </span>
        )}
        <Icon name="diff" size={16} />
      </button>
      {diff && diff.first === first && <InlineDiffOutput text={diff.text} />}
    </div>
  );
}

function networkChanged(update: () => void) {
  window.addEventListener("offline", update);
  window.addEventListener("online", update);
  return () => {
    window.removeEventListener("offline", update);
    window.removeEventListener("online", update);
  };
}

interface DecisionProps extends Scope {
  entries: AgentEntry[] | null;
  changes: AgentChange[] | null;
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
}

export function PhoneDecisions(props: DecisionProps) {
  const { task, entries } = props;
  const { workspace, target } = useContext(PhoneSession)!;
  const item = usePhoneInbox((s) =>
    s.items.find(
      (i) =>
        i.workspaceKey === workspace.key &&
        i.kind === "input" &&
        i.task === task.id &&
        (!target?.request || sameRequest(i.request, target.request)),
    ),
  );
  const requested = target?.request ?? item?.request ?? entries?.find(isOpenRequest);
  // The host resolving a request must never put another request's Allow button under the same finger.
  const [request, setRequest] = useState<Request | null>(requested ?? null);
  if (!request && requested) setRequest(requested);
  if (!request) return <SwitchNotice id={task.id} />;
  return <RequestPanel {...props} request={request} initialIndex={item?.index} />;
}

function RequestPanel({
  task,
  head,
  entries,
  changes,
  drafts,
  request,
  initialIndex,
}: DecisionProps & {
  request: Request;
  initialIndex?: number;
}) {
  const tx = useTx();
  const { workspace, select, returnTo } = useContext(PhoneSession)!;
  const { host, cwd, branch, remote } = execution(task, useSwarm(task.swarm?.swarmId), workspace, head);
  const items = usePhoneInbox((s) => s.items);
  const shown = usePaneShown();
  const online = useSyncExternalStore(networkChanged, () => navigator.onLine !== false);
  const recovering = usePhoneRecovery((s) => s.current !== null);
  const offset = firstEntry(entries);
  const [target] = useState<ReviewTarget>(() => {
    const relative =
      entries?.findLastIndex((e) => (e.type === "question" || e.type === "permission") && sameRequest(e, request)) ??
      -1;
    return {
      task: task.id,
      workspace: workspace.key,
      request,
      index: initialIndex ?? (relative >= 0 ? relative + offset : undefined),
    };
  });
  const [review, setReview] = useState<Review>({ state: "checking" });
  const cached =
    target.index === undefined
      ? entries?.findLast((e) => (e.type === "question" || e.type === "permission") && sameRequest(e, request))
      : entries?.[target.index - offset];
  const chosen =
    (cached?.type === "question" || cached?.type === "permission") && sameRequest(cached, request)
      ? cached.chosen
      : null;
  const version = useRef({ run: 0 });
  const panel = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const settled = review.state === "confirmed" || review.state === "answered" || review.state === "expired";
  const available = online && !recovering && shown && !!host && !!cwd;
  const check = useCallback(
    async (reply?: { entry: Decision; value: string | null; index: number }) => {
      const run = ++version.current.run;
      if (!available) return;
      const active = () => version.current.run === run;
      const result = await reviewRequest(reply ? { ...target, index: reply.index } : target, active, reply);
      if (!active()) return;
      setReview(result);
      if (result.state === "changed") drafts.current.delete(`${request.type}:${request.id}`);
      if ((result.state === "confirmed" || result.state === "answered" || result.state === "expired") && !chosen) {
        void loadEntries(task.id);
      }
    },
    [target, request, task.id, available, chosen, drafts],
  );
  useLayoutEffect(() => {
    // Invalidate a check still in flight if the user switches tasks, the machine changes, or we disconnect.
    const versionHere = version.current;
    return () => {
      versionHere.run++;
    };
  }, [target, host, cwd, branch, available, task.provider, task.status]);
  useEffect(() => {
    if (!settled) void check();
  }, [check, host, cwd, branch, task.provider, task.status, settled]);
  useLayoutEffect(() => {
    if (moveFocus.current && review.state !== "checking") {
      moveFocus.current = false;
      if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true });
    }
  }, [review]);
  const pending = review.state === "ready" && available && chosen == null ? review.entry : null;
  const submit = async (value: string | null) => {
    if (review.state !== "ready") return;
    moveFocus.current = !!panel.current?.contains(document.activeElement);
    setReview({ state: "checking" });
    await check({ entry: review.entry, index: review.index, value });
  };
  const tasks = useAgents((s) => s.tasks);
  const next = items.find(
    (i) =>
      i.kind === "input" &&
      i.workspaceKey === workspace.key &&
      (i.task !== task.id || !sameRequest(i.request, request)) &&
      tasks.has(i.task),
  );
  const global = pendingCount(items);
  const scope = (
    <div className={styles.scope}>
      {remote && <RemoteKindTag kind="ssh" label="SSH" />}
      <strong>{host}</strong>
      {remote && tx`via ${workspace.hostName}`}
      {workspace.via && tx`via ${workspace.via}`}
      {branch && (
        <span>
          <Icon name="branch" size={13} />
          {branch}
        </span>
      )}
      <code>{cwd}</code>
    </div>
  );
  const confirmed = review.state === "confirmed";
  const waiting = review.state === "waiting" || (!available && !settled && awaitingConfirmation(target));
  function message() {
    if (review.state === "confirmed")
      return review.entry.type === "permission" && !asksInCard(review.entry)
        ? permissionResult(review.entry).label
        : tx`Answer received on ${host}`;
    if (review.state === "answered") return tx("Already answered");
    if (review.state === "expired") return tx("This request is no longer available.");
    if (waiting) return tx("Waiting for confirmation");
    if (review.state === "changed") return tx("The request changed. Review it again.");
    if (!host || !cwd) return tx("Execution details unavailable");
    if (review.state === "offline" || !available) return tx("Unable to verify this request. Reconnect to review it.");
    return tx("Checking request…");
  }
  return (
    <div ref={panel} tabIndex={-1} className={styles.review}>
      {pending?.type === "permission" && !asksInCard(pending) ? (
        <>
          <ChangesPreview task={task} first={changes?.[0]} key={changes?.[0]?.path} />
          <PermissionLine task={task} entry={pending} onReply={submit}>
            {scope}
          </PermissionLine>
        </>
      ) : pending ? (
        <>
          {scope}
          {pending.type === "permission" && pending.form ? (
            <FormCard task={task} entry={pending} form={pending.form} onReply={submit} />
          ) : (
            <QuestionForm
              task={task}
              entry={pending}
              questions={pending.questions ?? []}
              drafts={drafts}
              onReply={submit}
            />
          )}
        </>
      ) : (
        <>
          <div className={clsx(styles.notice, confirmed ? styles.done : settled && styles.info)}>
            <Icon name={confirmed ? "check" : settled ? "info" : "warning"} size={16} />
            <div role="status">
              {message()}
              {waiting && (
                <small>
                  <T>Your reply won’t be sent again. Check its status after reconnecting.</T>
                </small>
              )}
              {settled && !pendingCount(items, workspace.key) && (
                <small>
                  <T>No pending requests in this project.</T>
                </small>
              )}
            </div>
            {settled && (
              <IconButton
                icon="bell"
                title="Inbox"
                className={styles.hit}
                aria-description={global === 1 ? tx("1 needs input") : tx`${global} need input`}
                onClick={() => void executeAction("phone.inbox")}
              />
            )}
          </div>
          {!settled && review.state !== "checking" && (
            <Button
              variant="ghost"
              className={styles.quietLink}
              icon="refresh"
              disabled={!available}
              onClick={() => void check()}
            >
              Check Status
            </Button>
          )}
          {settled && next && (
            <Button variant="primary" onClick={() => select(next)}>
              {tx`Next: ${next.title || tasks.get(next.task)?.title}`}
            </Button>
          )}
        </>
      )}
      {returnTo && (settled || pending?.type === "question") && (
        <Button
          icon="undo"
          className={settled && !next ? undefined : styles.quietLink}
          variant={settled && !next ? "primary" : "ghost"}
          onClick={() => returnTo.run(confirmed)}
        >
          {tx`Return to ${returnTo.name}`}
        </Button>
      )}
    </div>
  );
}
