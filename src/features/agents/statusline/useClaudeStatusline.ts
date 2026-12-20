import { useCallback, useContext, useEffect, useId, useSyncExternalStore } from "react";
import { useAgentSettings } from "@/platform/agentSettings";
import { call, commands, nextRequestId, type AgentTask, type RequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { usePaneShown } from "@/ui/paneShown";
import { PopupDocument } from "@/ui/popupDocument";
import { isBusy } from "../model";

const MIN_INTERVAL_MS = 5_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

// Splits share a request. Only the start time survives the last pane closing.
const polls = new Map<string, StatuslinePoll>();
const lastStarts = new Map<string, number>();
// The last line survives the composer unmounting (tab switch), so a remount does not blank
// the strip while the 5 s minimum between runs holds the next request back. One entry per
// task; it is valid only for the project, host and provider it was produced for.
const lastTexts = new Map<string, { key: string; text: string }>();

function cachedText(id: string, key: string | null): string | null {
  const entry = lastTexts.get(id);
  if (!entry) return null;
  if (entry.key === key) return entry.text;
  lastTexts.delete(id);
  return null;
}

class StatuslinePoll {
  readonly views = new Map<string, { notify: () => void; active: boolean }>();
  text: string | null;
  private request: RequestId | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private pending = true;
  private refreshAt: number | null = null;
  private previous?: { busy: boolean; model: string | null; effort: string | null };

  constructor(
    private readonly taskId: string,
    private readonly taskKey: string,
    private readonly key: string,
  ) {
    this.text = cachedText(taskId, key);
  }

  update(busy: boolean, model: string | null, effort: string | null) {
    const prev = this.previous;
    if (prev && ((prev.busy && !busy) || prev.model !== model || prev.effort !== effort)) this.pending = true;
    this.previous = { busy, model, effort };
  }

  schedule() {
    clearTimeout(this.timer);
    if (![...this.views.values()].some((view) => view.active)) return;
    const due = this.pending ? 0 : this.refreshAt;
    if (due === null) return;
    const earliest = (lastStarts.get(this.taskKey) ?? -Infinity) + MIN_INTERVAL_MS;
    const delay = Math.max(due, earliest) - Date.now();
    // Long intervals can exceed the signed 32-bit timeout supported by browsers.
    this.timer = setTimeout(
      () => {
        if (delay > MAX_TIMEOUT_MS) this.schedule();
        else void this.start();
      },
      Math.min(MAX_TIMEOUT_MS, Math.max(0, delay)),
    );
  }

  cancel() {
    clearTimeout(this.timer);
    if (this.request !== null) void commands.cancelRequest(this.request).catch(() => {});
    this.request = null;
  }

  private async start() {
    this.cancel();
    this.pending = false;
    this.refreshAt = null;
    const started = Date.now();
    for (const [key, time] of lastStarts) {
      if (started - time >= MIN_INTERVAL_MS) lastStarts.delete(key);
    }
    lastStarts.set(this.taskKey, started);
    const id = nextRequestId();
    this.request = id;
    const result = await call(commands.agentStatusline(this.taskId, null, id)).catch(() => null);
    if (this.request !== id) return;
    this.request = null;
    this.text = result?.text ?? null;
    if (this.text === null) lastTexts.delete(this.taskId);
    else lastTexts.set(this.taskId, { key: this.key, text: this.text });
    if (result?.refreshIntervalSeconds) this.refreshAt = started + result.refreshIntervalSeconds * 1000;
    for (const view of this.views.values()) view.notify();
    this.schedule();
  }
}

export function useClaudeStatusline(task: AgentTask) {
  const root = useProject((s) => (s.project?.trusted ? s.project.root : null));
  const host = useRemote((s) => s.session?.host);
  const { showClaudeStatusLine } = useAgentSettings();
  const shown = usePaneShown();
  const doc = useContext(PopupDocument) ?? document;
  const { id, provider, status, config } = task;
  const enabled =
    root && showClaudeStatusLine && status !== "archived" && (provider === "claude" || provider === "claude-acp");
  const taskKey = JSON.stringify([host, root, id]);
  const key = enabled ? taskKey + provider : null;
  const model = task.model ?? config.find((o) => o.category === "model")?.current ?? null;
  const effort =
    config.find((o) => o.category === "thought_level" || o.id === "effort" || o.id === "reasoning_effort")?.current ??
    null;
  const viewId = useId();
  const cached = cachedText(id, key);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!key) return () => {};
      const poll = polls.get(key) ?? new StatuslinePoll(id, taskKey, key);
      polls.set(key, poll);
      poll.views.set(viewId, { notify, active: false });
      return () => {
        poll.views.delete(viewId);
        if (poll.views.size) poll.schedule();
        else {
          poll.cancel();
          polls.delete(key);
        }
      };
    },
    [key, id, taskKey, viewId],
  );
  const text = useSyncExternalStore(subscribe, () => (key ? (polls.get(key)?.text ?? cached) : null));

  useEffect(() => {
    if (!key) return;
    const poll = polls.get(key);
    const view = poll?.views.get(viewId);
    if (!poll || !view) return;
    poll.update(isBusy(status), model, effort);
    const win = doc.defaultView;
    const update = (event?: Event) => {
      view.active = shown && doc.visibilityState !== "hidden" && event?.type !== "blur" && doc.hasFocus();
      poll.schedule();
    };
    update();
    win?.addEventListener("focus", update);
    win?.addEventListener("blur", update);
    doc.addEventListener("visibilitychange", update);
    return () => {
      win?.removeEventListener("focus", update);
      win?.removeEventListener("blur", update);
      doc.removeEventListener("visibilitychange", update);
    };
  }, [key, viewId, doc, shown, status, model, effort]);

  return { text };
}
