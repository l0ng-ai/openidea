/** Live document services for a native comparison window, without editor tabs or session restoration. */
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { _provideCodePreview, _provideDocumentAttacher } from "@/editor/api";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { tx } from "@/platform/i18n";
import { isTauri, type Range } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { ipcBackend } from "./backend";
import { previewExtensions } from "./cm/preview";
import { installColorScheme } from "./colorSchemeRuntime";
import { attachDocument } from "./model/attachment";
import { DocumentManager, type DocModel } from "./model/document";

class EmbeddedDocumentManager extends DocumentManager {
  // Keep files visited in this comparison until it closes, including unsaved
  // edits in a row that is no longer selected. No project tab/session is made.
  override release(_model: DocModel) {}
}

/** A comparison window asks its project window to keep these documents open. */
const ADOPT = "openidea://documents/adopt";
const ADOPTED = "openidea://documents/adopted";
interface AdoptRequest {
  id: string;
  label: string;
  paths: string[];
  docs: number[];
  /** Selections to show, when the documents' tabs move there rather than only their changes. */
  selections?: Range[];
}
interface AdoptResult {
  id: string;
  /** The adopted documents, in the request's order. */
  docs?: number[];
  error?: string;
}

/**
 * Takes a reference to each document a comparison or editor window of this project window hands
 * over before it closes; `adopt` resolves with the document it now holds.
 */
export function installEmbeddedDocumentHost(
  adopt: (path: string, doc: number, selection?: Range) => Promise<number>,
): () => void {
  if (!isTauri()) return () => {};
  const native = getCurrentWindow();
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void native
    .listen<AdoptRequest>(ADOPT, async ({ payload }) => {
      if (auxiliaryWindow(payload.label)?.parent !== native.label) return;
      const result: AdoptResult = { id: payload.id };
      try {
        result.docs = await Promise.all(
          payload.paths.map((path, i) => {
            const selection = payload.selections?.[i];
            return selection ? adopt(path, payload.docs[i]!, selection) : adopt(path, payload.docs[i]!);
          }),
        );
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
      await emitTo(payload.label, ADOPTED, result);
      if (!payload.selections || result.error) return;
      await native.unminimize();
      await native.show();
      await native.setFocus();
    })
    .then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Has project window `parent` hold `models` too; with `selections`, it also shows them in tabs. */
export async function handOff(parent: string, models: DocModel[], selections?: Range[]) {
  const native = getCurrentWindow();
  const id = crypto.randomUUID();
  const paths = models.map((model) => model.path);
  let finish!: (result: AdoptResult) => void;
  const result = new Promise<AdoptResult>((resolve) => (finish = resolve));
  const off = await native.listen<AdoptResult>(ADOPTED, ({ payload }) => {
    if (payload.id === id) finish(payload);
  });
  const timer = setTimeout(() => finish({ id }), 15000);
  try {
    const request: AdoptRequest = {
      id,
      label: native.label,
      paths,
      docs: models.map((model) => model.doc),
      selections,
    };
    await emitTo(parent, ADOPT, request);
    const { docs, error } = await result;
    if (error) throw new Error(error);
    const refused = models.filter((model, i) => docs?.[i] !== model.doc);
    if (refused.length) {
      const readOnly = refused.filter((model) => model.getMeta().readOnly).map((model) => model.path);
      const changed = refused
        .filter((model) => !model.getMeta().readOnly)
        .map((model) => tx`${model.path} changed on disk`);
      throw new Error(
        [...(readOnly.length ? [`${tx("File is read-only")}: ${readOnly.join(", ")}`] : []), ...changed].join("\n"),
      );
    }
  } finally {
    clearTimeout(timer);
    off();
  }
}

export function activateEmbeddedDocuments() {
  const manager = new EmbeddedDocumentManager(ipcBackend, {
    settings: () => useProject.getState().settings,
    notify: (message) => notifications().notify(message),
  });
  manager.start();
  _provideDocumentAttacher((path, options) => attachDocument(manager, path, options));
  _provideCodePreview((path) => previewExtensions(path, useProject.getState().settings?.editor, ipcBackend));
  const offColor = installColorScheme();
  const offSettings = useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings) manager.applySettings();
  });
  return {
    dirty: () => [...manager.byId.values()].some((model) => model.getMeta().dirty),
    save: (written?: Set<string>, keepDiskChanges = false) =>
      manager.saveAll("explicit", false, keepDiskChanges ? new Set() : undefined, written),
    savePaths: (paths: readonly string[]) =>
      Promise.all(paths.map((path) => manager.get(path)?.save("explicit"))).then(() => {}),
    /**
     * The save before this window releases its documents, after `before`. It skips a document made
     * read-only on disk and, with `keepDiskChanges` (autosave on, as when a tab closes), one changed on
     * disk since it was edited here; the project window then takes a reference to those with changes, which stay unsaved
     * there. Each handoff is followed by a save, and so is each save this window's text changed during,
     * which keeps text typed while they ran.
     */
    async saveAndHandOff(parent: string, keepDiskChanges: boolean, before: () => Promise<void> = async () => {}) {
      const refused = new Set<DocModel>();
      const save = async () => {
        await before();
        await manager.saveAll("explicit", false, keepDiskChanges ? refused : undefined);
      };
      const saveModel = async (model: DocModel) => {
        if (!keepDiskChanges) return model.save("explicit");
        if (!(await model.save("explicit", { keepDiskChanges: true }))) refused.add(model);
      };
      const handed = new Set<DocModel>();
      const handOffNew = async () => {
        const models = [...manager.byId.values()];
        await Promise.all(models.map((model) => model.sync.whenIdle()));
        const unsaved = models.filter(
          (m) => !handed.has(m) && m.getMeta().dirty && (m.getMeta().readOnly || refused.has(m)),
        );
        if (!unsaved.length) return false;
        await handOff(parent, unsaved);
        for (const model of unsaved) handed.add(model);
        return true;
      };
      // Edits this window made after a save started may have missed it: `acked` counts local edits only,
      // so edits another window made to a shared document don't make this window save them.
      const acked = new Map<DocModel, number>();
      const mark = () => {
        for (const model of manager.byId.values()) acked.set(model, model.sync.acked);
      };
      mark();
      await save();
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- hands off what the save before skipped
        if (await handOffNew()) {
          mark();
          // oxlint-disable-next-line no-await-in-loop -- writes what was typed during the handoff
          await save();
          continue;
        }
        const edited = [...manager.byId.values()].filter(
          (model) => !handed.has(model) && model.sync.acked !== acked.get(model),
        );
        if (!edited.length) return;
        mark();
        // oxlint-disable-next-line no-await-in-loop -- writes what was typed during the save before
        await Promise.all(edited.map(saveModel));
      }
    },
    async dispose() {
      _provideDocumentAttacher(null);
      _provideCodePreview(null);
      offSettings();
      offColor();
      manager.stop();
      const results = await Promise.allSettled(
        [...manager.byId.values()].map(async (model) => {
          await model.sync.whenIdle();
          model.dispose();
          await ipcBackend.close(model.doc);
        }),
      );
      manager.byPath.clear();
      manager.byId.clear();
      const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failure) throw failure.reason;
    },
  };
}
