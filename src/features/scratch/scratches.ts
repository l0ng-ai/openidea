/**
 * Scratch files live in the user data dir (`<data>/scratches`) of the host that runs the
 * window's file commands (the server in a remote window), not in the project, like IDEA's
 * config-dir scratches. Creating one picks the next free `scratch[_n].<ext>` name and opens
 * it as a normal document. New Scratch Buffer cycles through five plain-text `buffer<n>.txt`
 * files in the same folder, creating each one only when it is missing.
 */
import { toBase64 } from "@/platform/base64";
import { call, commands, emitLocalIdeEvent, isErrorKind, isTauri } from "@/platform/ipc";
import { scratchesDir as hostScratchesDir } from "@/platform/scratchesDir";
import { editorService, notifications } from "@/workbench/contributions";
import {
  scratchContent,
  scratchFileName,
  scratchLanguageForSelection,
  scratchLanguages,
  type ScratchLanguage,
} from "./model";

export interface ScratchBackend {
  /** Absolute scratches folder, created. */
  scratchesDir(): Promise<string>;
  listNames(dir: string): Promise<string[]>;
  createFile(path: string, text: string): Promise<void>;
  languages(): Promise<ScratchLanguage[]>;
  open(path: string, caret: { line: number; col: number } | null): Promise<void>;
}

export const tauriScratchBackend: ScratchBackend = {
  scratchesDir: hostScratchesDir,
  listNames: async (dir) => (await call(commands.fsReadDir(dir))).map((e) => e.name),
  createFile: async (path, text) =>
    void (await call(
      text ? commands.fsCreateFileBytes(path, toBase64(new TextEncoder().encode(text))) : commands.fsCreateFile(path),
    )),
  languages: async () => scratchLanguages(await commands.languages()),
  open: (path, caret) => editorService().openFile(path, { focus: true, ...(caret && { selection: caret }) }),
};

let backend: ScratchBackend = tauriScratchBackend;

// IDEA's ide.scratch.buffers registry default.
const SCRATCH_BUFFERS = 5;
let currentBuffer = 0;

/** Tests swap the backend. */
export function setScratchBackend(b: ScratchBackend) {
  backend = b;
  currentBuffer = 0;
}

export const scratchBackend = () => backend;

/** The scratches folder, created if needed. */
export async function scratchesDir(): Promise<string> {
  return (await backend.scratchesDir()).replace(/\/+$/, "");
}

export const scratchesAvailable = () => isTauri() || backend !== tauriScratchBackend;

/** Creates `name`, or the next free name when another window or a repeated shortcut took it after `dir` was read. */
async function createFreeFile(dir: string, name: string, ext: string, text: string): Promise<string> {
  try {
    await backend.createFile(`${dir}/${name}`, text);
    return `${dir}/${name}`;
  } catch (e) {
    const next = isErrorKind(e, "alreadyExists") ? scratchFileName(await backend.listNames(dir), ext) : name;
    if (next === name) throw e;
    return createFreeFile(dir, next, ext, text);
  }
}

/** Creates `scratch[_n].<ext>` from selected text or the language template, and opens it. */
export async function createScratch(lang: ScratchLanguage, initialText?: string): Promise<string | null> {
  try {
    const dir = await scratchesDir();
    const { text, caret } =
      initialText === undefined ? scratchContent(lang.template) : { text: initialText, caret: null };
    const path = await createFreeFile(dir, scratchFileName(await backend.listNames(dir), lang.ext), lang.ext, text);
    // The file watcher covers the project only: tell the project view.
    emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
    await backend.open(path, caret);
    return path;
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot create scratch file",
      body: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Creates a numbered scratch from a non-empty selection, without opening the language chooser. */
export async function createScratchFromSelection(
  source: { language: string; path: string },
  text: string,
): Promise<string | null> {
  if (!text) return null;
  try {
    const lang = scratchLanguageForSelection(source, text, await backend.languages());
    return lang ? await createScratch(lang, text) : null;
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot create scratch file",
      body: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Opens an existing scratch file. */
export async function openScratch(path: string): Promise<void> {
  try {
    await backend.open(path, null);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot open scratch file",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function newScratchBuffer(): Promise<string | null> {
  // Advance synchronously so even overlapping invocations choose different buffers.
  currentBuffer = (currentBuffer % SCRATCH_BUFFERS) + 1;
  const name = `buffer${currentBuffer}.txt`;
  try {
    const dir = await scratchesDir();
    const existing = new Map((await backend.listNames(dir)).map((n) => [n.toLowerCase(), n]));
    const path = `${dir}/${existing.get(name.toLowerCase()) ?? name}`;
    if (!existing.has(name.toLowerCase())) {
      try {
        await backend.createFile(path, "");
      } catch (e) {
        // Another window created the buffer after the folder was read: open that one.
        if (!isErrorKind(e, "alreadyExists")) throw e;
      }
      // The file watcher covers the project only: tell the project view.
      emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
    }
    await backend.open(path, null);
    return path;
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot create scratch buffer",
      body: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}
