/**
 * vtsls' own TypeScript commands (`workspace/executeCommand`): Go to Source Definition, Go to
 * Project Configuration, Open TS Server Log and the target file of Move to File. vtsls opens the
 * configuration and the log itself (`window/showDocument`). web-ls and TypeScript 7 have only Go to
 * Source Definition; typescript-language-server and the Vue / Astro servers have none of them.
 */
import type { EditorView } from "@codemirror/view";
import type { Command, Location } from "@/bindings";
import { whenSynced } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { basename, dirname, relativePath, useProject } from "@/platform/project";
import { choosePath } from "@/platform/choosePath";
import { fileIconName } from "@/ui";
import { confirm } from "@/workbench/messages";
import { notifications } from "@/workbench/contributions";
import { showHint } from "./hint";
import { docOf, isUnavailable, lspRequest, reportLspError } from "./lsp";
import { locationItems, navigateTo, startGesture } from "./navigation";
import { caretAnchor, openPopup } from "./popupStore";
import { offsetToPos } from "./positions";

export const TYPESCRIPT_LANGUAGES = ["typescript", "typescriptreact", "javascript", "javascriptreact"];
export const TYPESCRIPT_WHEN = TYPESCRIPT_LANGUAGES.map((id) => `editorLangId == ${id}`).join(" || ");
export const MOVE_TO_FILE_COMMAND = "_typescript.moveToFileRefactoring";

function report(view: EditorView, e: unknown) {
  if (isUnavailable(e)) showHint(view, "This needs the vtsls TypeScript language server", { tone: "error" });
  else reportLspError(view, e, true);
}

/** Navigate › Source Definition: the library's JavaScript instead of its `.d.ts`. */
export async function gotoSourceDefinition(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx) return;
  const head = view.state.selection.main.head;
  const superseded = startGesture(view);
  let locs: Location[];
  try {
    await whenSynced(view);
    if (superseded()) return;
    const pos = offsetToPos(view.state.doc, head);
    locs = await lspRequest(
      () => commands.lspSourceDefinition(nextRequestId(), ctx.doc, pos),
      () => !superseded(),
    );
  } catch (e) {
    if (!superseded()) reportLspError(view, e, true);
    return;
  }
  if (superseded()) return;
  if (!locs.length) {
    showHint(view, "Cannot find source definition", { tone: "error" });
    return;
  }
  if (locs.length === 1) {
    await navigateTo(locs[0]!);
    return;
  }
  const items = await locationItems(locs);
  if (superseded()) return;
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, head),
    targetKind: "sourceDefinition",
    title: tx("Choose Source Definition"),
    items,
  });
}

/** Opens the `tsconfig.json` / `jsconfig.json` the file belongs to. */
export async function openProjectConfig(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx) return;
  try {
    await lspRequest(() => commands.lspOpenTypescriptFile(ctx.doc, "projectConfig"));
  } catch (e) {
    report(view, e);
  }
}

/** Opens the TS Server log, after offering to turn logging on (which restarts vtsls). */
export async function openTsServerLog(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx) return;
  const level = useProject.getState().settings?.languages?.typescript?.tsserverLog ?? "off";
  if (level === "off") {
    const ok = await confirm({
      title: "Open TS Server Log",
      message: tx("TS Server logging is off. Turn on verbose logging (typescript.tsserver.log) and restart vtsls?"),
      ok: "Enable Logging",
    });
    if (!ok) return;
    try {
      const settings = await call(commands.settingsSet("global", "languages.typescript.tsserverLog", '"verbose"'));
      useProject.setState({ settings });
    } catch (e) {
      reportLspError(view, e, true);
      return;
    }
    notifications().notify({
      level: "info",
      title: "TS Server logging is on",
      body: tx("vtsls restarts with logging. Run Open TS Server Log again to open the log."),
    });
    return;
  }
  try {
    await lspRequest(() => commands.lspOpenTypescriptFile(ctx.doc, "serverLog"));
  } catch (e) {
    report(view, e);
  }
}

/**
 * vtsls' Move to File code action (`[action, uri, range]`): asks for the target file, tsserver's
 * suggestions first, then runs the command with it appended. vtsls applies the moves and import
 * updates as one workspace edit (one Undo).
 */
export async function moveToFile(view: EditorView, args: readonly unknown[]): Promise<boolean> {
  const ctx = docOf(view);
  if (!ctx) return false;
  const command = (target?: string): Command => ({
    title: "Move to file",
    command: MOVE_TO_FILE_COMMAND,
    // The arguments are JSON values (the bindings type them as strings).
    arguments: (target === undefined ? args : [...args, target]) as string[],
  });
  let files: string[];
  try {
    await whenSynced(view);
    files = await lspRequest(() => commands.lspMoveToFileTargets(nextRequestId(), ctx.doc, command()));
  } catch (e) {
    report(view, e);
    return true;
  }
  const move = async (target: string) => {
    try {
      await whenSynced(view);
      await lspRequest(() => commands.lspExecuteCommand(ctx.doc, command(target)));
    } catch (e) {
      if (!isCancelled(e)) report(view, e);
    }
  };
  const root = useProject.getState().project?.root ?? "";
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, view.state.selection.main.head),
    title: tx("Move to File"),
    items: [
      ...files
        .filter((f) => f !== ctx.path)
        .map((f, i) => ({
          id: `${i}`,
          label: basename(f),
          detail: relativePath(root, f),
          icon: fileIconName(basename(f), f),
          run: () => void move(f),
        })),
      {
        id: "choose",
        label: tx("Choose File…"),
        run: () =>
          void choosePath({ directory: false, title: tx("Move to File"), defaultPath: dirname(ctx.path) }).then((f) => {
            if (f && f !== ctx.path) void move(f);
          }),
      },
    ],
  });
  return true;
}
