import { EditorState, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import { activeEditor, vimJumpOrigin } from "@/editor/api";
import { executeAction } from "@/platform/actions";

interface JumpRequest {
  forward: boolean;
  repeat: number;
  handled: boolean;
}

let pendingWalk = Promise.resolve(true);

/** Text tabs collect Vim motions in the Vim jump list. Embedded editors keep their local list. */
export function vimJumpHistory(later: (run: () => void) => void): Extension {
  let origin: { line: number; col: number } | undefined;
  return [
    ViewPlugin.define((view) => {
      const cm = getCM(view);
      const record = (from: { line: number; ch: number }) => {
        origin = { line: from.line, col: from.ch };
        const jump = origin;
        queueMicrotask(() => {
          if (origin === jump) origin = undefined;
        });
      };
      const walk = (request: JumpRequest) => {
        const editor = activeEditor();
        if (!editor?.tabId || editor.view !== view) return;
        request.handled = true;
        const action = request.forward ? "vim.jumpForward" : "vim.jumpBack";
        later(() => {
          pendingWalk = pendingWalk.then(() => executeAction(action, request.repeat));
        });
      };
      cm?.on("openidea-vim-jump", record);
      cm?.on("openidea-vim-jump-walk", walk);
      return {
        destroy() {
          cm?.off("openidea-vim-jump", record);
          cm?.off("openidea-vim-jump-walk", walk);
        },
      };
    }),
    EditorState.transactionExtender.of((tr) => {
      if (!tr.selection || !origin) return null;
      const from = origin;
      origin = undefined;
      return tr.docChanged ? null : { annotations: vimJumpOrigin.of(from) };
    }),
  ];
}
