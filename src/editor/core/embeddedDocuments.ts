/** Live document services for a native comparison window, without editor tabs or session restoration. */
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { _provideCodePreview, _provideDocumentAttacher } from "@/editor/api";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { tx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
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
}
interface AdoptResult {
  id: string;
  /** The adopted documents, in the request's order. */
  docs?: number[];
  error?: string;
}

/**
 * Takes a reference to each document a comparison window of this project window hands over
 * before it closes; `adopt` resolves with the document it now holds.
 */
export function installEmbeddedDocumentHost(adopt: (path: string, doc: number) => Promise<number>): () => void {
  if (!isTauri()) return () => {};
  const native = getCurrentWindow();
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void native
    .listen<AdoptRequest>(ADOPT, async ({ payload }) => {
      if (auxiliaryWindow(payload.label)?.parent !== native.label) return;
      const result: AdoptResult = { id: payload.id };
      try {
        result.docs = await Promise.all(payload.paths.map((path, i) => adopt(path, payload.docs[i]!)));
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
      }
      await emitTo(payload.label, ADOPTED, result);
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

async function handOff(parent: string, models: DocModel[]) {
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
    const request: AdoptRequest = { id, label: native.label, paths, docs: models.map((model) => model.doc) };
    await emitTo(parent, ADOPT, request);
    const { docs, error } = await result;
    if (error) throw new Error(error);
    if (!models.every((model, i) => docs?.[i] === model.doc)) {
      throw new Error(`${tx("File is read-only")}: ${paths.join(", ")}`);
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
    dirty: () => [...manager.byPath.values()].some((model) => model.getMeta().dirty),
    save: () => manager.saveAll("explicit"),
    savePaths: (paths: readonly string[]) =>
      Promise.all(paths.map((path) => manager.get(path)?.save("explicit"))).then(() => {}),
    /**
     * The save before this window releases its documents. `save` skips a document made read-only on
     * disk, so the project window then takes a reference to those with changes, which stay unsaved
     * there. Each handoff is followed by a save, and so is each save this window's text changed during,
     * which keeps text typed while they ran.
     */
    async saveAndHandOff(parent: string, save: () => Promise<void>) {
      const handed = new Set<DocModel>();
      const handOffNew = async () => {
        const models = [...manager.byPath.values()];
        await Promise.all(models.map((model) => model.sync.whenIdle()));
        const unsaved = models.filter((m) => !handed.has(m) && m.getMeta().readOnly && m.getMeta().dirty);
        if (!unsaved.length) return false;
        await handOff(parent, unsaved);
        for (const model of unsaved) handed.add(model);
        return true;
      };
      // Edits this window made after a save started may have missed it: `acked` counts local edits only,
      // so edits another window made to a shared document don't make this window save them.
      const acked = new Map<DocModel, number>();
      const mark = () => {
        for (const model of manager.byPath.values()) acked.set(model, model.sync.acked);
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
        const edited = [...manager.byPath.values()].filter(
          (model) => !handed.has(model) && model.sync.acked !== acked.get(model),
        );
        if (!edited.length) return;
        mark();
        // oxlint-disable-next-line no-await-in-loop -- writes what was typed during the save before
        await Promise.all(edited.map((model) => model.save("explicit")));
      }
    },
    async dispose() {
      _provideDocumentAttacher(null);
      _provideCodePreview(null);
      offSettings();
      offColor();
      manager.stop();
      const results = await Promise.allSettled(
        [...manager.byPath.values()].map(async (model) => {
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
