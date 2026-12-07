/**
 * Roslyn leaves its nested code actions ("Suppress or configure issues": suppressions and
 * `.editorconfig` severities) to the client. Their entries are listed under their group's title
 * and each is resolved and applied like any code action.
 */
import type { EditorView } from "@codemirror/view";
import type { CodeAction } from "@/platform/ipc";
import { applyCodeAction } from "./intentions";
import { caretAnchor, openPopup } from "./popupStore";

export const ROSLYN_NESTED_COMMAND = "roslyn.client.nestedCodeAction";

/** Fix All needs a scope the IDE has no dialog for. */
const ROSLYN_FIX_ALL_COMMAND = "roslyn.client.fixAllCodeAction";

interface NestedAction {
  title: string;
  kind?: string;
  data?: { CodeActionPath?: string[] };
  command?: { title: string; command: string; arguments?: unknown[] };
}

export async function chooseRoslynAction(
  view: EditorView,
  args: readonly unknown[],
  parent: CodeAction,
): Promise<boolean> {
  const nested = (args[0] as { NestedCodeActions?: NestedAction[] } | undefined)?.NestedCodeActions;
  const entries = nested?.filter((a) => a.command?.command !== ROSLYN_FIX_ALL_COMMAND);
  if (!entries?.length) return false;
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, view.state.selection.main.head),
    title: parent.title,
    themeClasses: view.themeClasses,
    items: entries.map((entry, i) => {
      // The path is the parent's title, the group's, then the entry's own.
      const group = entry.data?.CodeActionPath?.slice(1, -1).join(" › ") ?? "";
      return {
        id: `roslyn:${i}`,
        label: entry.title,
        section: { id: group, label: group },
        run: () =>
          applyCodeAction(view, {
            ...parent,
            title: entry.title,
            kind: entry.kind ?? parent.kind,
            data: (entry.data ?? null) as CodeAction["data"],
            edit: null,
            command: entry.command
              ? { ...entry.command, arguments: (entry.command.arguments ?? []) as string[] }
              : null,
          }),
      };
    }),
  });
  return true;
}
