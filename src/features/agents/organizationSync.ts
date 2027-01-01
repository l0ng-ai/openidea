/** Mirror this project's task list through the host shared by all its windows. */
import type { AgentTaskOrganization } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { parseOrganize, pruneOrganize, saveOrganize, type TaskOrganize } from "./organize";
import { useAgents } from "./storeState";

type Change = (list: TaskOrganize) => TaskOrganize;

interface Session {
  root: string;
  revision: number;
  saved: TaskOrganize;
  pending: Change[];
  /** How many of `pending` the request in flight carries. */
  sending: number;
  busy: boolean;
}

let active: Session | undefined;
/**
 * Edits of a project's list the window had not sent when it left the project (the host takes
 * writes only for the window's open project): sent over the host's list when it comes back.
 */
const unsent = new Map<string, Change[]>();

export function stopOrganizationSync() {
  const left = active?.pending.slice(active.sending);
  if (active && left?.length) unsent.set(active.root, left);
  active = undefined;
}

export function startOrganizationSync(root: string | undefined) {
  if (!root || typeof commands.agentOrganize !== "function") return;
  const saved = useAgents.getState().organize;
  const pending = unsent.get(root) ?? [];
  unsent.delete(root);
  const session: Session = { root, saved, revision: -1, pending, sending: 0, busy: false };
  active = session;
  return sync(session);
}

function publish(list: TaskOrganize) {
  const { organizeRoot, tasks } = useAgents.getState();
  const organize = pruneOrganize(list, tasks.values());
  useAgents.setState({ organize });
  saveOrganize(organizeRoot, organize);
}

export function receiveOrganization(revision: number, organization: AgentTaskOrganization) {
  if (!active || revision <= active.revision) return;
  active.revision = revision;
  active.saved = parseOrganize(organization);
  // Our own event can arrive before the write reply. Only replay unacknowledged edits.
  if (!active.busy) publish(active.saved);
}

export function changeOrganize(change: Change) {
  const { organize } = useAgents.getState();
  const next = change(organize);
  if (next === organize) return;
  publish(next);
  if (!active) return;
  active.pending.push(change);
  if (!active.busy) void sync(active);
}

async function sync(session: Session) {
  session.busy = true;
  try {
    do {
      const count = session.pending.length;
      session.sending = count;
      const next = session.pending.reduce((list, edit) => edit(list), session.saved);
      const list = pruneOrganize(next, useAgents.getState().tasks.values());
      // An empty list is what the host itself sent, cached: seeding it would replace another
      // device's list that has not reached the host yet.
      const empty = !list.groups.length && !list.pinned.length && !Object.keys(list.order ?? {}).length;
      // A competing window may have won the previous revision. Retry the user's
      // operations against its list, never a stale replacement of the whole list.
      // oxlint-disable-next-line no-await-in-loop
      const [accepted, revision, saved] = await call(
        commands.agentOrganize(
          session.root,
          Math.max(0, session.revision),
          !count && empty ? null : { ...list, order: list.order ?? {} },
        ),
      );
      session.sending = 0;
      if (active !== session) return;
      if (accepted) session.pending.splice(0, count);
      receiveOrganization(revision, saved);
    } while (session.pending.length);
    publish(session.saved);
  } catch (error) {
    if (active !== session) return;
    session.pending = [];
    publish(session.saved);
    if (session.revision >= 0) notifications().notify({ level: "error", title: "Agents", body: String(error) });
    else console.warn("Could not load agent task organization", error);
  } finally {
    session.busy = false;
  }
}
