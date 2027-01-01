import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import type { AgentChange, AgentEntry, AgentTask } from "@/bindings";
import { usePhoneRecovery } from "@/phone/session";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, fileIconName, Icon, T } from "@/ui";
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
import { isWorktreeSession } from "./worktreePath";
import styles from "./AgentsPhone.module.css";

interface Scope {
  task: AgentTask;
  head: string | null;
}

export function PhoneHeader({ task, head, selectionAction }: Scope & { selectionAction: ReactNode }) {
  const tx = useTx();
  const { workspace, select } = useContext(PhoneSession)!;
  const swarm = useSwarm(task.swarm?.swarmId);
  const providers = useAgents((s) => s.providers);
  const provider = providers.find((p) => p.id === task.provider)?.name ?? task.provider;
  const { branch, host, remote } = execution(task, swarm, workspace, head);
  const [expanded, setExpanded] = useState(!!task.swarm && task.swarm.member !== "coordinator");
  const members = swarm?.members.filter((m) => !m.removed && m.task);
  const tasks = useAgents((s) => (swarm ? s.tasks : null));
  return (
    <div className={styles.environment}>
      <div className={styles.facts}>
        <Icon name={agentIcon(task.provider, providers)} size={16} />
        <span>{provider}</span>
        {branch && (
          <>
            <Icon name="branch" size={15} />
            <span>{branch}</span>
          </>
        )}
        <span>{remote ? host : isWorktreeSession(task, workspace?.path) ? tx("Worktree") : tx("Shared checkout")}</span>
        {selectionAction}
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
                  <Icon name={agentIcon(row.provider, providers)} />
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

const needingInput = (tasks: ReadonlyMap<string, AgentTask>) =>
  [...tasks.values()].filter((t) => t.status === "needsInput").length;

/** A quiet, in-flow summary instead of a popup over the input. */
function SwitchNotice({ id }: { id: string }) {
  const tx = useTx();
  const { pick, returned } = useContext(PhoneSession)!;
  const count = useAgents((s) => [...s.tasks.values()].filter((t) => t.id !== id && t.status === "needsInput").length);
  const cleared = useAgents((s) => returned && !needingInput(s.tasks));
  if (cleared)
    return (
      <div className={clsx(styles.notice, styles.done)}>
        <Icon name="check" size={16} />
        <div role="status">
          <T>No pending requests in this project.</T>
        </div>
      </div>
    );
  if (!count) return null;
  return (
    <div className={styles.notice}>
      <Icon name="warning" size={16} />
      <div role="status">{count === 1 ? tx("1 other task needs input") : tx`${count} other tasks need input`}</div>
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
  const { target } = useContext(PhoneSession)!;
  const requested = target?.request ?? entries?.find(isOpenRequest);
  // The host resolving a request must never put another request's Allow button under the same finger.
  const [request, setRequest] = useState<Request | null>(requested ?? null);
  if (!request && requested) setRequest(requested);
  if (!request) return <SwitchNotice id={task.id} />;
  return <RequestPanel {...props} request={request} />;
}

function RequestPanel({
  task,
  head,
  entries,
  changes,
  drafts,
  request,
}: DecisionProps & {
  request: Request;
}) {
  const tx = useTx();
  const { workspace, select, returnTo } = useContext(PhoneSession)!;
  const { host, cwd, branch, remote } = execution(task, useSwarm(task.swarm?.swarmId), workspace, head);
  const cleared = useAgents((s) => !needingInput(s.tasks));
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
      index: relative >= 0 ? relative + offset : undefined,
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
  const next = useAgents((s) => [...s.tasks.values()].find((t) => t.id !== task.id && t.status === "needsInput"));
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
              {settled && cleared && (
                <small>
                  <T>No pending requests in this project.</T>
                </small>
              )}
            </div>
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
            <Button variant="primary" onClick={() => select({ task: next.id })}>
              {tx`Next: ${next.title}`}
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
