import type { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";

/**
 * Runs a plugin's gutter or hover action from an editor. An action placed for older text is not
 * run (its line may now mean something else) and says so; a failure shows at the line, not only
 * in the console.
 */
export async function runEditorAction(
  view: EditorView,
  ctx: EditorDocContext,
  run: { plugin: string; command: string; argument: unknown; title: string; pos: number; current: boolean },
): Promise<void> {
  const pos = Math.min(run.pos, view.state.doc.length);
  if (!run.current) {
    showHint(view, tx("Plugin actions are updating for the edited text"), { pos });
    return;
  }
  try {
    await call(
      commands.lspExecuteCommand(ctx.doc, {
        title: run.title,
        command: `openidea.plugin-language:${run.plugin}:${run.command}`,
        arguments: [JSON.stringify(run.argument)],
      }),
    );
  } catch (e) {
    console.warn(e);
    const reason = e instanceof Error ? e.message : String(e);
    if (view.dom.isConnected) showHint(view, tx`'${run.title}' failed: ${reason}`, { pos, tone: "error" });
  }
}
