import { usePhoneRecovery } from "@/phone/session";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { isErrorKind } from "@/platform/ipc";
import { firstEntry, withHistoryTimeout } from "./historyPage";
import { sameRequest, type Decision, type Request } from "./phoneTasks";
import { answerQuestion, readEntriesPage, respond, useAgents, type EntriesPage } from "./store";

export type Review =
  | { state: "ready"; entry: Decision; index: number }
  | { state: "answered" | "confirmed"; entry: Decision }
  | { state: "checking" | "waiting" | "offline" | "expired" | "changed" };

/** Persist only request identities, never answers or commands. A missing acknowledgement is not a retry. */
const awaiting = new Set<string>();
function mark(key: string, sent: boolean) {
  if (sent) awaiting.add(key);
  else awaiting.delete(key);
  try {
    if (sent) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Storage disabled: still guard against re-opening a task or reattaching in this session.
  }
}
function unconfirmed(key: string) {
  try {
    return awaiting.has(key) || localStorage.getItem(key) === "1";
  } catch {
    return awaiting.has(key);
  }
}

export interface ReviewTarget {
  workspace: string;
  task: string;
  request: Request;
  index?: number;
}

export function awaitingConfirmation(target: ReviewTarget) {
  return unconfirmed(receiptKey(target));
}

const receiptKey = ({ workspace, task, request, index }: ReviewTarget) =>
  `openidea.agents.awaiting.v1:${JSON.stringify([workspace, task, request.type, request.id, index])}`;

/** Recheck the exact host entry by index, never the first pending request in a paged tail. */
export async function reviewRequest(
  target: ReviewTarget,
  active: () => boolean,
  reply?: { entry: Decision; value: string | null },
): Promise<Review> {
  const { workspace, task, request, index } = target;
  let key = receiptKey(target);
  const original = useAgents.getState().tasks.get(task);
  const current = () =>
    active() &&
    useActiveWorkspace.getState().current?.key === workspace &&
    useActiveWorkspace.getState().viewingTask === task &&
    !usePhoneRecovery.getState().current &&
    navigator.onLine !== false &&
    useAgents.getState().docked === task;
  const unavailable = (): Review => ({ state: unconfirmed(key) ? "waiting" : "offline" });
  const read = async (): Promise<Review> => {
    if (!current()) return unavailable();
    let at = index;
    if (at === undefined) {
      // Prefer the loaded page's absolute index; otherwise pages are read back from the end.
      const loaded = useAgents.getState().entries.get(task);
      if (loaded) {
        const relative = loaded.findLastIndex(
          (e) => (e.type === "permission" || e.type === "question") && sameRequest(e, request),
        );
        if (relative >= 0) at = firstEntry(loaded) + relative;
      }
    }
    let page: EntriesPage;
    try {
      page = await readEntriesPage(task, null, at === undefined ? null : at + 1, at ?? null);
    } catch (error) {
      if (current() && isErrorKind(error, "invalidInput")) {
        mark(key, false);
        return { state: "expired" };
      }
      throw error;
    }
    if (!current()) return unavailable();
    if (at === undefined) {
      const find = () =>
        page.entries.findLastIndex(
          (e) => (e.type === "permission" || e.type === "question") && sameRequest(e, request),
        );
      let relative = find();
      while (relative < 0 && page.start > 0) {
        // oxlint-disable-next-line no-await-in-loop -- each page ends where the one after it starts
        page = await readEntriesPage(task, null, page.start, null);
        if (!current()) return unavailable();
        relative = find();
      }
      if (relative < 0) return { state: "expired" };
      at = page.start + relative;
    }
    const entry = page.entries[at - page.start];
    if (!entry || (entry.type !== "permission" && entry.type !== "question") || !sameRequest(entry, request)) {
      return { state: "expired" };
    }
    key = receiptKey({ ...target, index: at });
    // An entry event may overtake an older snapshot on the wire.
    const entries = useAgents.getState().entries.get(task);
    const latest = entries?.[at - firstEntry(entries)];
    const answer =
      (latest?.type === "question" || latest?.type === "permission") &&
      sameRequest(latest, request) &&
      latest.chosen != null
        ? latest
        : entry;
    if (answer.chosen != null) {
      const confirmed = unconfirmed(key);
      mark(key, false);
      return { state: confirmed ? "confirmed" : "answered", entry: answer };
    }
    if (unconfirmed(key)) return { state: "waiting" };
    const metadata = useAgents.getState().tasks.get(task);
    if (
      !metadata ||
      metadata.status === "archived" ||
      (entry.type === "permission" && metadata.status !== "needsInput")
    ) {
      return { state: "expired" };
    }
    if (
      metadata.cwd !== original?.cwd ||
      metadata.branch !== original.branch ||
      metadata.provider !== original.provider ||
      metadata.remote?.machine !== original.remote?.machine ||
      metadata.remote?.cwd !== original.remote?.cwd
    )
      return { state: "changed" };
    return { state: "ready", entry, index: at };
  };
  try {
    const checked = await read();
    if (!reply || checked.state !== "ready") return checked;
    if (!current() || unconfirmed(key)) return unavailable();
    // A reused id or a changed command/options must be reviewed again, not authorized by the old tap.
    if (JSON.stringify(checked.entry) !== JSON.stringify(reply.entry)) return { state: "changed" };
    mark(key, true);
    const sent =
      request.type === "permission"
        ? respond(task, request.id, reply.value)
        : answerQuestion(task, request.id, reply.value);
    await withHistoryTimeout(sent);
    return await read();
  } catch (error) {
    if (current() && isErrorKind(error, "notFound")) {
      mark(key, false);
      return { state: "expired" };
    }
    return unavailable();
  }
}
