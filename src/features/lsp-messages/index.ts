/**
 * Language-server questions with action buttons (`window/showMessageRequest`).
 * Dart uses this to ask "Rename Anyway" when a rename would be invisible in
 * another file; answering null makes the server cancel the rename.
 *
 * Also the documents a server asks to show (`window/showDocument`), e.g. the
 * expansion file of sourcekit-lsp's Expand Macro, or a web link for the browser.
 */
import { openCodeLocation } from "@/editor/api";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { ask } from "@/workbench/messages";

const pending = new Map<number, AbortController>();

function abortAll() {
  pending.forEach((controller) => controller.abort());
  pending.clear();
}

export function activate(): () => void {
  const disposers = [
    onIdeEvent("lspMessageRequest", async (event) => {
      const controller = new AbortController();
      pending.set(event.id, controller);
      const buttons = event.actions.map((label, index) => ({ id: String(index), label, primary: index === 0 }));
      const result = await ask({
        title: event.server,
        body: event.message,
        buttons,
        // The server may already offer its own Cancel; don't add a second one.
        cancel: !event.actions.some((label) => /cancel/i.test(label)),
        verbatim: true,
        signal: controller.signal,
      });
      if (pending.get(event.id) !== controller) return;
      pending.delete(event.id);
      const index = Number(result.button);
      const choice = Number.isInteger(index) ? (event.actions[index] ?? null) : null;
      await call(commands.lspMessageRequestAnswer(event.id, choice));
    }),
    onIdeEvent("lspMessageRequestDone", (event) => {
      pending.get(event.id)?.abort();
      pending.delete(event.id);
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) abortAll();
    }),
    useRemote.subscribe((s, prev) => {
      if (s.session !== prev.session || (s.lost !== null && prev.lost === null)) abortAll();
    }),
    onIdeEvent("lspShowDocument", async ({ uri, path, selection, takeFocus }) => {
      if (!path) return openExternalUrl(uri);
      const range = selection
        ? {
            line: selection.start.line,
            col: selection.start.col,
            endLine: selection.end.line,
            endCol: selection.end.col,
          }
        : undefined;
      await openCodeLocation(path, range, { focus: takeFocus });
    }),
  ];
  return () => {
    disposers.forEach((dispose) => dispose());
    abortAll();
  };
}
