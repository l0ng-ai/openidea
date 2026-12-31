import type { FileMove } from "@/bindings";
import { create } from "zustand";
import type { FileRefactorOptions } from "./fileRefactor";

export type FileRefactorRequest =
  | {
      kind: "rename";
      path: string;
      dir: boolean;
      siblings: string[];
      onDone?: (moves: FileMove[]) => void;
    }
  | {
      kind: "move";
      paths: string[];
      /** Initial target folder. */
      target: string;
      /** The single moved item is a folder. */
      dir?: boolean;
      /** Called after the files moved (tree refresh / reveal). */
      onDone?: (moves: FileMove[]) => void;
    }
  | {
      kind: "copy";
      paths: string[];
      /** Initial target folder. */
      target: string;
      /** The single copied item is a folder. */
      dir?: boolean;
      /** Non-conflicting name already chosen for a local clipboard item. */
      initialName?: string;
      /** Save As always opens the copy without changing the remembered Copy option. */
      forceOpenInEditor?: boolean;
      /** Copies into `target` (`name`: the single item's new name); false keeps the dialog open. */
      copy: (target: string, name: string | null, openInEditor: boolean) => Promise<boolean>;
    };

export const useRequest = create<{ request: (FileRefactorRequest & { seq: number }) | null }>(() => ({
  request: null,
}));
let seq = 0;

export function openFileRefactorDialog(request: FileRefactorRequest) {
  useRequest.setState({ request: { ...request, seq: ++seq } });
}

export function closeFileRefactorDialog() {
  useRequest.setState({ request: null });
}

/** Test hook: the open dialog's request. */
export function pendingFileRefactorDialog(): FileRefactorRequest | null {
  return useRequest.getState().request;
}

// ---------------------------------------------------------------------------
// Remembered options (IDEA keeps the last choice per dialog)

const OPTIONS_KEY = "openidea.projectTree.refactorOptions";
export interface StoredOptions extends FileRefactorOptions {
  openInEditor: boolean;
}
const DEFAULT_OPTIONS: StoredOptions = { references: true, textOccurrences: true, openInEditor: false };

export function loadOptions(kind: string): StoredOptions {
  try {
    const raw = localStorage.getItem(`${OPTIONS_KEY}.${kind}`);
    return raw ? { ...DEFAULT_OPTIONS, ...(JSON.parse(raw) as Partial<StoredOptions>) } : DEFAULT_OPTIONS;
  } catch {
    return DEFAULT_OPTIONS;
  }
}

export function saveOptions(kind: string, o: StoredOptions) {
  try {
    localStorage.setItem(`${OPTIONS_KEY}.${kind}`, JSON.stringify(o));
  } catch {
    /* storage unavailable */
  }
}

/** The options last used in the Rename / Move dialog (for moves without a dialog: cut & paste). */
export function rememberedOptions(kind: "rename" | "move"): StoredOptions {
  return loadOptions(kind);
}
