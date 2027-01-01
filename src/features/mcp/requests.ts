/** Window requests from the built-in MCP server, answered through window-scoped IPC. */
import { create } from "zustand";
import { executeActionOrThrow } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { call, commands, type McpUiRequest } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { editorService, opensExternally } from "@/workbench/contributions";
import { addProposedEdit, dropProposedEdit } from "@/workbench/review/proposedEdit";

type Confirm = Extract<McpUiRequest, { type: "confirm" }> & { id: number; error?: string };
export const useMcpConfirms = create<{ queue: Confirm[] }>(() => ({ queue: [] }));
export type Respond = (id: number, allow: boolean, error?: string) => Promise<void>;
const respond: Respond = async (id, allow, error) => {
  await call(commands.mcpRespond(id, allow, error ?? null));
};
const respondValue = async (id: number, allow: boolean, error: string | null, value: string | null) => {
  await call(commands.mcpRespondWith(id, allow, error, value));
};
const sending = new Set<number>();
export function dropConfirm(id: number) {
  sending.delete(id);
  useMcpConfirms.setState((s) => ({ queue: s.queue.filter((c) => c.id !== id) }));
}
export function answerConfirm(c: Confirm, allow: boolean, send: Respond = respond) {
  dropConfirm(c.id);
  sending.add(c.id);
  void send(c.id, allow).then(
    () => sending.delete(c.id),
    (error: unknown) => {
      if (!sending.delete(c.id)) return;
      useMcpConfirms.setState((s) => ({ queue: [{ ...c, error: String(error) }, ...s.queue] }));
    },
  );
}
/**
 * The window stops answering: its own requests are denied; a background project's are dropped
 * unanswered, and the host shows them in another window once this one stops being ready.
 */
export function denyAll(send: Respond = respond) {
  const queue = useMcpConfirms.getState().queue;
  useMcpConfirms.setState({ queue: [] });
  sending.clear();
  for (const c of queue) if (!c.background) void send(c.id, false).catch(() => {});
}
export async function handleMcpRequest(
  id: number,
  request: McpUiRequest,
  send: Respond = respond,
  editor = editorService,
) {
  if (request.type === "confirm") {
    useMcpConfirms.setState((s) =>
      s.queue.some((c) => c.id === id) ? s : { queue: [...s.queue, { ...request, id }] },
    );
    return;
  }
  if (request.type === "reviewEdit") {
    const { path, oldText, newText } = request;
    const name = basename(path);
    const context = addProposedEdit(id, (accept) => void send(id, accept).catch(() => {}));
    if (!context) return;
    try {
      await executeActionOrThrow("vcs.openDiff", {
        path,
        title: tx`Claude Code: ${name}`,
        left: { type: "text", text: oldText ?? "", label: tx("Current version"), absent: oldText === null },
        right: { type: "text", text: newText, label: tx("Proposed by Claude Code") },
        context,
        // The user may be typing in the terminal Claude runs in.
        focus: false,
      });
    } catch (error) {
      dropProposedEdit(id);
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  if (request.type === "runConfiguration") {
    // A run configuration an agent started: a Run tool window tab, as if the user pressed Run.
    try {
      await executeActionOrThrow("run.mcpStart", request.config);
      await send(id, true);
    } catch (error) {
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  if (request.type === "debugConfiguration") {
    // The IDE's Debug action builds the launch; the answer carries the session it started.
    try {
      let session: number | null = null;
      await executeActionOrThrow("debug.mcpStart", {
        config: request.config,
        onStarted: (started: number) => (session = started),
      });
      await respondValue(id, true, null, session == null ? null : String(session));
    } catch (error) {
      await respondValue(id, false, error instanceof Error ? error.message : String(error), null).catch(() => {});
    }
    return;
  }
  if (request.type === "runPoints") {
    try {
      const { path, text, line } = request;
      let points: unknown[] = [];
      await executeActionOrThrow("run.mcpPoints", {
        path,
        text,
        line,
        onFound: (found: unknown[]) => (points = found),
      });
      await respondValue(id, true, null, JSON.stringify(points));
    } catch (error) {
      await respondValue(id, false, error instanceof Error ? error.message : String(error), null).catch(() => {});
    }
    return;
  }
  if (request.type === "setBreakpoint") {
    try {
      await executeActionOrThrow("debug.mcpSetBreakpoint", request);
      await send(id, true);
    } catch (error) {
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  if (request.type === "removeBreakpoints") {
    try {
      await executeActionOrThrow("debug.mcpRemoveBreakpoints", request);
      await send(id, true);
    } catch (error) {
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  if (request.type === "flushBreakpoints") {
    try {
      await executeActionOrThrow("debug.mcpFlushBreakpoints", undefined);
      await send(id, true);
    } catch (error) {
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  if (request.type === "agentRun") {
    // The Run tool window starts it in the agent tab; the answer says whether it started.
    try {
      const { name, command, cwd, env, target } = request;
      await executeActionOrThrow("run.agentStart", { name, command, cwd, env, target });
      await send(id, true);
    } catch (error) {
      await send(id, false, error instanceof Error ? error.message : String(error)).catch(() => {});
    }
    return;
  }
  try {
    const { path, line, column, endLine, endColumn, focus, preview } = request;
    const service = editor();
    const alreadyOpen = service.openPaths?.().includes(path) ?? false;
    const focused = document.activeElement;
    const inAgentPanel = focused?.closest('[data-toolwindow="agents"]');
    const inAgentTab = !inAgentPanel && (getContext().agentSessionFocus || focused?.closest("[data-agent-composer]"));
    const moveFocus = focus ?? !(inAgentPanel || inAgentTab);
    // Activating a file in the composer's own pane would unmount the focused input.
    const kind = service.activeInput?.()?.kind;
    const besideAgent = !moveFocus && inAgentTab && (kind === "agent-session" || kind === "agent-home");
    const options = {
      selection:
        line != null
          ? {
              line: line - 1,
              col: (column ?? 1) - 1,
              endLine: endLine != null ? endLine - 1 : undefined,
              endCol: endLine != null ? (endColumn ?? 1) - 1 : undefined,
            }
          : undefined,
      scroll: "center" as const,
      focus: moveFocus,
      ...(besideAgent ? { side: true } : {}),
      preview: preview ?? false,
    };
    await service.openFile(path, options);
    // Creating the first split can remount the composer. Its restored focus cancels the
    // pending reveal, so finish it in the existing split only if that composer regained focus.
    if (
      besideAgent &&
      !focused?.isConnected &&
      document.activeElement?.closest("[data-agent-composer]") &&
      service.activeInput?.()?.kind === kind &&
      service.openPaths?.().includes(path)
    ) {
      await service.openFile(path, options);
    }
    // A preview open that a later open replaced, or an open that found no pane, ends without an error;
    // only a file that did not reach a tab (and is not handed to another application) is a failure.
    const shown = service.openPaths?.().includes(path) || service.activeInput?.()?.path === path;
    if (!shown && !opensExternally(path)) throw new Error(`${path} was not opened: another request replaced it`);
    // The tab's real state: preview tabs can be off in settings, or the file may sit in a regular tab.
    const inPreview = service.activeInput?.({ previewOnly: true })?.path === path;
    const text = line != null ? service.lastTextEditor?.() : null;
    let selection;
    if (text?.path === path) {
      const { doc, selection: ranges } = text.state;
      const { from, to } = ranges.main;
      const start = doc.lineAt(from);
      const end = doc.lineAt(to);
      selection = {
        startLine: start.number,
        startColumn: from - start.from + 1,
        endLine: end.number,
        endColumn: to - end.from + 1,
      };
    }
    await respondValue(id, true, null, JSON.stringify({ alreadyOpen, preview: inPreview, selection }));
  } catch (error) {
    await send(id, false, String(error)).catch(() => {});
  }
}
