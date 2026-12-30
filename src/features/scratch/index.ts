/**
 * Scratch Files (⇧⌘N): throwaway files in any language, stored in the app
 * data dir and listed under "Scratches" in the Project view.
 */
import type { EditorView } from "@codemirror/view";
import { intentionProviders, registerEditorContribution, type ContributedIntention } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { registerActions } from "@/platform/actions";
import { onFileOperation } from "@/platform/fileOps";
import { tx, useI18n } from "@/platform/i18n";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import {
  notifications,
  registerMenuGroup,
  registerOverlay,
  registerProjectViewRoot,
  type ContextMenuId,
  type MenuGroupContext,
  type MenuGroupContribution,
} from "@/workbench/contributions";
import { ScratchChooserHost } from "./ScratchChooser";
import { closeChooser, openChooser, openScratchFiles, useScratch } from "./store";
import {
  createScratchFromSelection,
  newScratchBuffer,
  scratchBackend,
  scratchesAvailable,
  scratchesDir,
} from "./scratches";

export { newScratchBuffer };

export async function newScratchFile() {
  // An open popup gives the focus back before the next one takes it.
  closeChooser();
  openChooser(await scratchBackend().languages());
}

/** IDEA's Show Scratch Files: a searchable list of them all. */
export async function showScratchFiles() {
  closeChooser();
  const { seq } = useScratch.getState();
  try {
    const { listScratchFiles } = await import("./scratchFiles");
    const files = await listScratchFiles(await scratchesDir());
    // Another popup opened during a slow listing stays.
    if (useScratch.getState().seq === seq) openScratchFiles(files);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot list scratch files",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** IDEA's Create New Scratch File from Selection, available only for a non-empty selection. */
export function scratchFromSelectionIntentions(view: EditorView): ContributedIntention[] {
  if (!scratchesAvailable()) return [];
  const state = view.state;
  const selection = state.selection.main;
  const source = docOf(view);
  if (!source || selection.empty) return [];
  const text = state.doc.sliceString(selection.from, selection.to);
  return [
    {
      id: "scratch.createFromSelection",
      label: tx("Create new scratch file from selection"),
      icon: "scratches",
      run: async () => {
        // The popup may have been open while the source document or selection changed.
        if (view.state.doc !== state.doc || !view.state.selection.main.eq(selection)) return;
        const current = docOf(view);
        if (current) await createScratchFromSelection(current, text);
      },
    },
  ];
}

/** Change Language, on one file of the scratches folder `dir`. */
function changeLanguageMenu(dir: () => string | null): MenuGroupContribution {
  let choose: ((menu: ContextMenuId, path: string, row?: HTMLElement) => void) | null = null;
  const scratch = ({ paths, dirs }: MenuGroupContext) => {
    const root = dir();
    const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
    return root && path?.startsWith(`${root}/`) ? path : null;
  };
  return {
    id: "scratch.changeLanguage",
    menus: ["projectView", "editorTab"],
    // Above Override File Type.
    order: 89,
    prepare: async (_menu, ctx) => {
      if (!scratch(ctx)) return;
      const { allLanguages, chooseScratchLanguage } = await import("./changeLanguage");
      const languages = await allLanguages();
      choose = (menu, path, row) => chooseScratchLanguage(menu, path, languages, row);
    },
    items: (menu, ctx) => {
      const path = scratch(ctx);
      return path && choose ? [{ label: "Change Language", run: (row) => choose?.(menu, path, row) }] : [];
    },
  };
}

export function activate(): () => void {
  let disposed = false;
  let unregisterRoot = () => {};
  let dir: string | null = null;
  let generation = 0;
  // Registering the same id replaces the root in place, so the old disposer is a no-op.
  const showRoot = (path: string) => {
    unregisterRoot = registerProjectViewRoot({
      id: "scratches",
      // IDEA names the folder that holds scratch files "Scratches"; database consoles are a root of their own.
      label: tx("Scratches"),
      icon: "scratches",
      path,
      order: 10,
      scope: "scratches",
    });
  };
  const registerRoot = () => {
    const current = ++generation;
    unregisterRoot();
    unregisterRoot = () => {};
    dir = null;
    void scratchesDir()
      .then((path) => {
        if (disposed || current !== generation) return;
        dir = path;
        showRoot(path);
      })
      .catch((e: unknown) => console.warn("scratch files: no scratches folder", e));
  };
  if (scratchesAvailable()) registerRoot();
  const disposers = [
    registerEditorContribution({
      id: "scratch.fromSelection",
      extensions: () => intentionProviders.of(scratchFromSelectionIntentions),
    }),
    // The root's label is read once per registration: relabel it in the new language.
    useI18n.subscribe((state, previous) => {
      if (state.texts !== previous.texts && dir) showRoot(dir);
    }),
    // Attaching to (or leaving) a remote server moves the scratches to that host.
    useRemote.subscribe((state, previous) => {
      if (state.session !== previous.session && scratchesAvailable()) registerRoot();
    }),
    // The file watcher covers the project only: deleted scratches close their editors like watched files.
    onFileOperation((op) => {
      const removed = dir && op.kind === "deleted" ? op.paths.filter((p) => p === dir || p.startsWith(`${dir}/`)) : [];
      if (removed.length) emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed });
    }),
    registerOverlay({ id: "scratch.chooser", component: ScratchChooserHost }),
    // IDEA lists it near the top of the New popup.
    registerMenuGroup({
      id: "scratch.new",
      menus: ["new"],
      order: 0,
      items: () => [{ kind: "action", action: "file.newScratchFile", label: "Scratch File" }],
    }),
    registerMenuGroup(changeLanguageMenu(() => dir)),
    registerActions([
      {
        id: "file.newScratchFile",
        title: "New Scratch File…",
        category: "File",
        icon: "scratches",
        keywords: ["scratch", "temporary file", "buffer"],
        when: "projectOpen",
        run: () => newScratchFile(),
      },
      {
        id: "file.newScratchBuffer",
        title: "New Scratch Buffer",
        category: "File",
        icon: "scratches",
        keywords: ["scratch", "temporary file", "buffer", "plain text"],
        when: "projectOpen",
        run: async () => {
          await newScratchBuffer();
        },
      },
      {
        id: "file.showScratchFiles",
        title: "Show Scratch Files",
        category: "File",
        icon: "scratches",
        keywords: ["scratch", "temporary file", "buffer"],
        when: "projectOpen",
        run: () => showScratchFiles(),
      },
    ]),
  ];
  return () => {
    disposed = true;
    unregisterRoot();
    disposers.reverse().forEach((d) => d());
  };
}
