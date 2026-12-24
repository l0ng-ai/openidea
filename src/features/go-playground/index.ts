/** Open In › Go Playground: uploads the selected Go code, or the whole file, to go.dev/play and opens its page. */
import { activeEditor, editorsFor, type TextEditorHandle } from "@/editor/api";
import { registerActions } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { basename } from "@/platform/project";
import { notifications, registerMenuGroup } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";

const ACTION = "go.openInPlayground";
const isGoFile = (path: string) => path.endsWith(".go");

/** The active editor, when it shows Go code. */
function goEditor(): TextEditorHandle | null {
  const editor = activeEditor();
  return editor?.ctx.language === "go" ? editor : null;
}

interface Snippet {
  text: string;
  /** The file's name; null for a selection. */
  file: string | null;
}

/** The file the menu names (`arg`, unsaved edits included), else the active editor's selection or whole document. */
async function snippet(arg: unknown): Promise<Snippet | null> {
  if (typeof arg === "string") {
    const open = editorsFor(arg)[0];
    const text = open ? open.view.state.doc.toString() : await call(commands.fsReadText(arg));
    return { text, file: basename(arg) };
  }
  const editor = goEditor();
  if (!editor) return null;
  const { state } = editor.view;
  const selected = state.selection.ranges.filter((r) => !r.empty).map((r) => state.sliceDoc(r.from, r.to));
  return selected.length
    ? { text: selected.join("\n"), file: null }
    : { text: state.doc.toString(), file: basename(editor.ctx.path) };
}

const notify = (n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) =>
  notifications().notify({ group: "tools", key: "go-playground", userInitiated: true, ...n });

async function openInPlayground(arg: unknown): Promise<void> {
  let url: string;
  try {
    const code = await snippet(arg);
    if (!code) return;
    if (!code.text.trim()) {
      notify({ level: "warning", title: "No code to share in the Go Playground" });
      return;
    }
    const agreed = await confirm({
      title: "Share in Go Playground",
      message:
        code.file === null
          ? tx("The selected code will be uploaded to go.dev/play. Anyone with the link can read it.")
          : tx`'${code.file}' will be uploaded to go.dev/play. Anyone with the link can read it.`,
      ok: "Share",
    });
    if (!agreed) return;
    url = await call(commands.goPlaygroundShare(code.text));
  } catch (e) {
    notify({
      level: "error",
      title: "Couldn't share the code in the Go Playground",
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  notify({
    level: "info",
    title: "Shared in the Go Playground",
    body: url,
    actions: [
      { label: "Open in Browser", run: () => void openExternalUrl(url) },
      { label: "Copy URL", run: () => void writeClipboardText(url) },
    ],
  });
  await openExternalUrl(url);
}

export function activate(): () => void {
  const disposers = [
    registerActions([
      {
        id: ACTION,
        title: "Open in Go Playground",
        description: "Shares the selected Go code, or the whole file, on go.dev/play after asking.",
        category: "Go",
        icon: "external-link",
        keywords: ["golang", "playground", "share", "snippet"],
        enabled: ({ arg }) => (typeof arg === "string" ? isGoFile(arg) : !!goEditor()),
        run: ({ arg }) => openInPlayground(arg),
      },
    ]),
    registerMenuGroup({
      id: "go.playground",
      menus: ["openIn"],
      items: (_menu, { paths, dirs, line }) => {
        const path = paths[0];
        if (paths.length !== 1 || !path || dirs?.[0] || !isGoFile(path)) return [];
        // Only the editor's own menu has a line: it shares the selection, the others the file.
        const arg = line === undefined ? path : undefined;
        return [{ kind: "action", action: ACTION, arg, label: "Go Playground", verbatim: true }];
      },
    }),
  ];
  return () => disposers.forEach((dispose) => dispose());
}
