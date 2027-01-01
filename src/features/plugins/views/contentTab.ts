import type { DiffReview, FileDiff, PluginEvent } from "@/bindings";
import {
  DIFF_REVIEW_KIND,
  closeDiffReview,
  diffReviewSession,
  registerDiffReview,
} from "@/workbench/review/diffSession";
import { executeAction, executeActionOrThrow } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { ICON_NAMES, type IconName } from "@/ui";
import { pluginsBackend } from "../backend";
import { itemsOf } from "../projection";
import { usePlugins } from "../store";
import { onViewMessage } from "./viewStore";

export const WASM_CONTENT_VIEW = "@wasm-content";

export const PLUGIN_CONTENT_EDITOR_KIND = "pluginContent";

const BUILTIN_ICONS = new Set<string>(ICON_NAMES);

export interface PluginContentActionSpec {
  id: string;
  label: string;
  icon?: IconName;
  primary?: boolean;
  save?: boolean;
}

export interface DocumentSessionDecl {
  loadAction: string;
  closeAction: string;
  label?: { editor: string; setting: string; suffix: string };
}

export interface PluginContentEditorData {
  session?: DocumentSessionDecl;
  pluginId: string;
  view: string;
  key: string;
  title: string;
  language?: string;
  fileName?: string;
  content: string;
  readOnly: boolean;
  actions: PluginContentActionSpec[];
}

export interface ContentTabDiff {
  /** `null`: the file doesn't exist on this side (added or deleted). */
  left: string | null;
  right: string | null;
  leftLabel?: string;
  rightLabel?: string;
  title?: string;
}

export interface ContentTabReply {
  op: "content-tab-reply";
  requestId: string;
  content?: string;
  saved?: boolean;
  readOnly?: boolean;
  status?: string;
  error?: string;
  diff?: ContentTabDiff;
}

const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\0\r\n]/.test(v);

const bodyText = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !v.includes("\0");

export function contentTabKey(pluginId: string, view: string, key: string): string {
  return `${PLUGIN_CONTENT_EDITOR_KIND}:${JSON.stringify([pluginId, view, key])}`;
}

/** Validates an `open-content-tab` message from a plugin web view. */
export function contentTabData(pluginId: string, view: string, value: object, length: number): PluginContentEditorData {
  const m = value as Record<string, unknown>;
  const { title, key = title, language, fileName, content, readOnly = false, actions = [] } = m;
  if (
    length > 2 << 20 ||
    !text(title, 256) ||
    !text(key, 128) ||
    (language !== undefined && !text(language, 64)) ||
    (fileName !== undefined && (!text(fileName, 256) || /[/\\]/.test(fileName))) ||
    !bodyText(content, 1 << 20) ||
    typeof readOnly !== "boolean" ||
    !Array.isArray(actions) ||
    actions.length > 16
  ) {
    throw new Error(tx("Invalid content editor configuration"));
  }
  const parsedActions: PluginContentActionSpec[] = [];
  const ids = new Set<string>();
  let saveCount = 0;
  for (const raw of actions) {
    if (!raw || typeof raw !== "object") throw new Error(tx("Invalid content editor configuration"));
    const a = raw as Record<string, unknown>;
    if (
      !text(a.id, 64) ||
      ids.has(a.id) ||
      !text(a.label, 128) ||
      (a.icon !== undefined && (typeof a.icon !== "string" || !BUILTIN_ICONS.has(a.icon))) ||
      (a.primary !== undefined && typeof a.primary !== "boolean") ||
      (a.save !== undefined && typeof a.save !== "boolean")
    ) {
      throw new Error(tx("Invalid content editor configuration"));
    }
    ids.add(a.id);
    if (a.save === true) saveCount++;
    if (saveCount > 1) throw new Error(tx("Invalid content editor configuration"));
    parsedActions.push({
      id: a.id,
      label: a.label,
      icon: a.icon as IconName | undefined,
      primary: a.primary === true ? true : undefined,
      save: a.save === true ? true : undefined,
    });
  }
  const plugin = usePlugins.getState().plugins.find((p) => p.id === pluginId);
  if (!plugin?.enabled) {
    throw new Error(tx("Invalid content editor configuration"));
  }
  // Capture the contract at open time. Other commands of the same plugin
  // may open ordinary tabs, even with similarly named toolbar actions.
  const session =
    readOnly && content === "" && saveCount === 1
      ? itemsOf<DocumentSessionDecl>(usePlugins.getState().ui, "documentSessions", pluginId).find(({ decl }) =>
          [decl.loadAction, decl.closeAction].every((id) => parsedActions.some((a) => a.id === id && !a.save)),
        )?.decl
      : undefined;
  return {
    ...(session ? { session } : {}),
    pluginId,
    view,
    key,
    title,
    language: language as string | undefined,
    fileName: fileName as string | undefined,
    content,
    readOnly,
    actions: parsedActions,
  };
}

// --- Frame & backend action dispatch ----------------------------------------------

const frameSenders = new Map<string, Set<(message: object) => void>>();
const pendingRequests = new Map<
  string,
  {
    pluginId: string;
    resolve: (reply: ContentTabReply) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
let nextReqSeq = 1;

export function registerContentTabSender(pluginId: string, view: string, send: (message: object) => void): () => void {
  const k = `${pluginId}/${view}`;
  let set = frameSenders.get(k);
  if (!set) {
    set = new Set();
    frameSenders.set(k, set);
  }
  set.add(send);
  const offBackend = onViewMessage(pluginId, view, (raw) => {
    handleContentTabReplyText(pluginId, raw);
  });
  return () => {
    offBackend();
    set?.delete(send);
    if (set?.size === 0) frameSenders.delete(k);
  };
}

/** Largest side of a plugin diff, as the host checks it (`MAX_DIFF_SIDE`). */
const MAX_DIFF_SIDE = 8 << 20;

function validDiff(v: unknown): ContentTabDiff | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object") throw new Error(tx("Invalid content editor configuration"));
  const d = v as Record<string, unknown>;
  for (const side of [d.left, d.right]) {
    if (typeof side === "string" && side.length > MAX_DIFF_SIDE) {
      throw new Error(tx`Diff too large: a side is over ${MAX_DIFF_SIDE >> 20} MiB`);
    }
  }
  const validSide = (v: unknown): v is string | null => v === null || bodyText(v, MAX_DIFF_SIDE);
  if (
    !validSide(d.left) ||
    !validSide(d.right) ||
    (d.left === null && d.right === null) ||
    (d.leftLabel !== undefined && !text(d.leftLabel, 128)) ||
    (d.rightLabel !== undefined && !text(d.rightLabel, 128)) ||
    (d.title !== undefined && !text(d.title, 256))
  ) {
    throw new Error(tx("Invalid content editor configuration"));
  }
  return {
    left: d.left,
    right: d.right,
    leftLabel: d.leftLabel as string | undefined,
    rightLabel: d.rightLabel as string | undefined,
    title: d.title as string | undefined,
  };
}

/** Opens a plugin's two texts in the diff viewer; `path` picks the syntax highlighting. */
/**
 * A plugin diff's path: the file name only picks the syntax highlighting. It is virtual, so the
 * diff viewer never probes or opens a file of that name (a plugin may lack file system access).
 */
export function pluginDiffPath(name: string, session?: string): string {
  const base =
    name
      .split(/[\\/]/)
      .pop()
      ?.replace(/[\u0000-\u001f:]/g, "") || "diff";
  return session ? `plugin-diff:/discussion/${session}/${base}` : `plugin-diff:/${base}`;
}

export function pluginDiffData(diff: ContentTabDiff | FileDiff, name: string, title: string, session?: string) {
  // A missing side is the IDE's own added / deleted file side: the diff viewer shows the other one alone.
  const side = (text: string | null, label: string) =>
    text === null ? { type: "text", text: "", label, absent: true } : { type: "text", text, label };
  return {
    path: pluginDiffPath(name, session),
    title: diff.title ?? title,
    left: side(diff.left, diff.leftLabel ?? tx("Before")),
    right: side(diff.right, diff.rightLabel ?? tx("After")),
  };
}

export function reviewDiffPrefix(mount: string, comparison: string) {
  return "plugin-diff:/review/" + mount + "/" + encodeURIComponent(comparison) + "/";
}

export function reviewDiffPath(path: string, mount: string, comparison: string) {
  return path.replace("plugin-diff:/", () => reviewDiffPrefix(mount, comparison));
}

/** Line count matching CodeMirror's CR / CRLF / LF splitting (at least 1). */
function diffSideLines(text: string | null): number {
  return (text ?? "").split(/\r\n|\r|\n/).length;
}

/** Maps a plugin diff position (`open-file-diff-at` / `open-review-diff-at`) into `vcs.openDiff` fields. */
function pluginDiffReveal(
  diff: Pick<ContentTabDiff | FileDiff, "left" | "right">,
  at: PluginDiffPosition | null | undefined,
): { line: number; lineSide: "left" | "right" } | undefined {
  if (!at) return undefined;
  const text = diff[at.side];
  // A line past the end of that side shows its last line (0 when that side is absent).
  const line = text === null ? 0 : Math.min(Math.max(0, at.line), diffSideLines(text) - 1);
  // DiffEditor shows any one-sided diff (deleted or added) in its only (`right`) pane.
  const lineSide = diff.left === null || diff.right === null ? "right" : at.side;
  return { line, lineSide };
}

export function openPluginReviewDiff(
  {
    session,
    review,
    diff,
    path,
    at,
  }: Pick<Extract<PluginEvent, { type: "openReviewDiff" }>, "session" | "review" | "diff" | "path" | "at">,
  origin?: { mount: string; comparison: string; preview: boolean },
) {
  const backend = pluginsBackend();
  // DiffEditor shows a deleted file's original text in its only (right) pane.
  // The plugin and the host always use the original, left-side coordinates.
  const deleted = diff.right === null;
  const forViewer = (snapshot: DiffReview): DiffReview =>
    deleted ? { ...snapshot, threads: snapshot.threads.map((thread) => ({ ...thread, side: "right" })) } : snapshot;
  // The host reuses the session of the same review diff open in this window, so the
  // path below matches its tab, which is focused and shows the new threads.
  const reopened = !!diffReviewSession({ kind: DIFF_REVIEW_KIND, session });
  const context = registerDiffReview(
    session,
    forViewer(review),
    async (action) => {
      const original = deleted && action.kind === "comment" ? { ...action, side: "left" as const } : action;
      return forViewer(await backend.diffReviewAction(session, original));
    },
    () => backend.closeDiffReview(session),
  );
  const data = pluginDiffData(diff, path, path, session);
  if (origin) data.path = reviewDiffPath(data.path, origin.mount, origin.comparison);
  const reveal = pluginDiffReveal(diff, at);
  const input = { ...data, ...(reveal ?? {}), context };
  return executeActionOrThrow(
    "vcs.openDiff",
    origin?.preview ? { ...input, preview: true, focus: false } : input,
  ).catch((error: unknown) => {
    if (!reopened) closeDiffReview(context);
    console.warn("Could not open review diff", error);
  });
}

/** Where a plugin's diff opens scrolled to (`open-file-diff-at` / `open-review-diff-at`): a zero-based line of one side. */
export interface PluginDiffPosition {
  line: number;
  side: "left" | "right";
}

export function openPluginDiff(diff: ContentTabDiff, name: string, title: string, at?: PluginDiffPosition) {
  const data = pluginDiffData(diff, name, title);
  const reveal = pluginDiffReveal(diff, at);
  void executeAction("vcs.openDiff", reveal ? { ...data, ...reveal } : data);
}

/** `open-diff` from a plugin web view, or the `views.open-diff` host call. */
export function openPluginDiffRequest(value: object, length: number) {
  const m = value as Record<string, unknown>;
  // Both sides as JSON (escapes included), with room for the labels.
  if (length > 4 * MAX_DIFF_SIDE + (1 << 20) || (m.fileName !== undefined && !text(m.fileName, 256))) {
    throw new Error(tx("Invalid content editor configuration"));
  }
  const fileName = m.fileName as string | undefined;
  const diff = validDiff({
    left: m.left,
    right: m.right,
    leftLabel: m.leftLabel,
    rightLabel: m.rightLabel,
    title: m.title,
  });
  if (!diff) throw new Error(tx("Invalid content editor configuration"));
  const at = m.at as Partial<PluginDiffPosition> | undefined;
  const position =
    at && Number.isInteger(at.line) && at.line! >= 0 && (at.side === "left" || at.side === "right")
      ? { line: at.line!, side: at.side }
      : undefined;
  openPluginDiff(diff, fileName ?? diff.title ?? "", fileName ?? tx("Diff"), position);
}

export function handleContentTabReplyText(pluginId: string, rawText: string): boolean {
  if (!rawText.startsWith("{") || !rawText.includes('"content-tab-reply"')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { op?: unknown }).op !== "content-tab-reply") {
    return false;
  }
  const m = parsed as Record<string, unknown>;
  if (typeof m.requestId !== "string") return true;
  const entry = pendingRequests.get(m.requestId);
  if (!entry || entry.pluginId !== pluginId) return true;
  pendingRequests.delete(m.requestId);
  clearTimeout(entry.timer);
  try {
    if (
      (m.content !== undefined && !bodyText(m.content, 1 << 20)) ||
      (m.saved !== undefined && typeof m.saved !== "boolean") ||
      (m.readOnly !== undefined && typeof m.readOnly !== "boolean") ||
      (m.status !== undefined && (typeof m.status !== "string" || m.status.length > 512)) ||
      (m.error !== undefined && (typeof m.error !== "string" || m.error.length > 1024))
    ) {
      throw new Error(tx("Invalid content editor configuration"));
    }
    const diff = validDiff(m.diff);
    entry.resolve({
      op: "content-tab-reply",
      requestId: m.requestId,
      content: m.content as string | undefined,
      saved: m.saved as boolean | undefined,
      readOnly: m.readOnly as boolean | undefined,
      status: m.status as string | undefined,
      error: m.error as string | undefined,
      diff,
    });
  } catch (err) {
    entry.reject(err instanceof Error ? err : new Error(String(err)));
  }
  return true;
}

export function dispatchContentTabAction(
  data: PluginContentEditorData,
  action: string,
  content: string,
  timeoutMs = 15_000,
): Promise<ContentTabReply> {
  const plugin = usePlugins.getState().plugins.find((p) => p.id === data.pluginId);
  if (!plugin?.enabled) {
    return Promise.reject(new Error(tx("Invalid content editor configuration")));
  }
  const requestId = `ct-${nextReqSeq++}`;
  const payload = JSON.stringify({
    op: "content-tab-action",
    requestId,
    key: data.key,
    action,
    content,
  });
  return new Promise<ContentTabReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(tx("Content editor action timed out")));
    }, timeoutMs);
    pendingRequests.set(requestId, { pluginId: data.pluginId, resolve, reject, timer });

    const senders = frameSenders.get(`${data.pluginId}/${data.view}`);
    if (senders) {
      for (const send of senders) send({ text: payload });
    }
    if (data.view === WASM_CONTENT_VIEW) {
      void pluginsBackend()
        .contentTabAction(data.pluginId, { requestId, key: data.key, action, content })
        .catch((err: unknown) => {
          if (!pendingRequests.delete(requestId)) return;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    } else if (plugin.hasCode) {
      let offOnce = () => {};
      offOnce = onViewMessage(data.pluginId, data.view, (raw) => {
        if (handleContentTabReplyText(data.pluginId, raw)) offOnce();
      });
      pluginsBackend()
        .viewEvent(data.pluginId, data.view, { kind: "message", text: payload }, null)
        .catch((err: unknown) => {
          offOnce();
          if ((!senders || senders.size === 0) && pendingRequests.has(requestId)) {
            pendingRequests.delete(requestId);
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    } else if (!senders || senders.size === 0) {
      pendingRequests.delete(requestId);
      clearTimeout(timer);
      reject(new Error(tx("Content editor action timed out")));
    }
  });
}

export function cancelPluginContentRequests(pluginId?: string) {
  for (const [id, entry] of pendingRequests) {
    if (!pluginId || entry.pluginId === pluginId) {
      pendingRequests.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(tx("Content editor action timed out")));
    }
  }
}
