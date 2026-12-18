/**
 * Copy Path/Reference… › Agent Reference: the clipboard text of the `@` mentions "Send to Agent"
 * writes into the composer, so a selection or a Project view file can be pasted into a terminal
 * agent as `@src/app.ts` / `@src/app.ts:12-18`.
 */
import { commands } from "@/bindings";
import { activeEditor } from "@/editor/api";
import { executeAction, type Action } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { getContext } from "@/platform/context";
import { call } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { isVirtualUri } from "@/platform/virtualDocs";
import { notifications, projectViewSelection, registerMenuGroup } from "@/workbench/contributions";
import { mentionOf, referenceOf } from "./composerModel";
import { composerReferenceContext, type ReferenceTarget } from "./store";

/** The `@` mentions of `targets`, space-separated as the composer writes them; null for none. */
export function agentReferences(targets: readonly ReferenceTarget[]): string | null {
  const { roots } = composerReferenceContext();
  const mentions = targets
    .filter(({ path }) => !isVirtualUri(path))
    .map(({ path, lines }) => {
      const ref = referenceOf(roots, path);
      if (!ref) return mentionOf(path, lines);
      const folder = /[\\/]$/.test(path);
      return mentionOf(folder && ref.rel !== "." ? `${ref.rel}/` : ref.rel, lines);
    });
  return mentions.length ? mentions.join(" ") : null;
}

async function copy(text: string) {
  try {
    await writeClipboardText(text);
    void executeAction("editor.showHint", { text: tx`Copied ${text}` });
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx("Cannot access the clipboard"),
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What a run without targets (a shortcut, Find Action) copies: the Project view's selection while
 * it has focus, folders with a trailing slash; otherwise the active editor's file with the selected
 * lines, or a plain path when only a caret is placed, as the editor's menu does.
 */
async function contextTargets(): Promise<ReferenceTarget[]> {
  if (getContext().projectViewFocus) {
    const paths = projectViewSelection();
    const kinds = await Promise.all(paths.map((path) => call(commands.fsEntryKind(path)).catch(() => null)));
    return paths.map((path, i) => ({ path: kinds[i] === "dir" ? `${path}/` : path }));
  }
  const handle = activeEditor();
  if (!handle) return [];
  const { doc, selection } = handle.view.state;
  const { from, to } = selection.main;
  const first = doc.lineAt(from).number;
  // A selection ending at a line start does not include that line.
  const last = Math.max(first, doc.lineAt(to).number - (to > from && doc.lineAt(to).from === to ? 1 : 0));
  // A plain path without lines unless there is a real selection: a caret line (`@p:12`) confuses
  // ChatGPT / Antigravity, which cannot resolve the `:line` suffix (#11195).
  return [{ path: handle.ctx.path, lines: to > from ? { from: first, to: last } : undefined }];
}

export const copyAgentReferenceActions: Action[] = [
  {
    id: "agents.copyAgentReference",
    title: "Copy Agent Reference",
    description:
      "Copies the `@` reference of the Project view selection, or of the editor's file and selected lines, for pasting into a terminal agent.",
    category: "Edit",
    icon: "copy",
    when: "projectOpen",
    keywords: ["agent", "reference", "mention", "path", "clipboard"],
    run: async ({ arg }) => {
      const targets = Array.isArray(arg) ? (arg as ReferenceTarget[]) : await contextTargets();
      const text = agentReferences(targets);
      if (text) await copy(text);
    },
  },
];

export function registerCopyAgentReference(): () => void {
  return registerMenuGroup({
    id: "agents.copyAgentReference",
    menus: ["copyPath"],
    items: (_menu, { paths, dirs, line, endLine, editorSelection }) => {
      if (!paths.length) return [];
      const targets: ReferenceTarget[] = paths.map((path, i) => ({
        path: dirs?.[i] ? `${path}/` : path,
        // A selection's 1-based range; omit the caret line when nothing is selected (#11195).
        lines:
          line === undefined || editorSelection === false ? undefined : { from: line + 1, to: (endLine ?? line) + 1 },
      }));
      const text = agentReferences(targets);
      if (!text) return [];
      return [
        {
          id: "agents.copyAgentReference",
          label: "Agent Reference",
          preview: text,
          run: () => void executeAction("agents.copyAgentReference", targets),
        },
      ];
    },
  });
}
