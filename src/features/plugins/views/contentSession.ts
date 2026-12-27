/** The open plugin content tabs and what an editor tab does with them, apart from the view that edits one. */
import type { EditorView } from "@codemirror/view";
import { tx } from "@/platform/i18n";
import { fileIconName } from "@/ui";
import { notifyEditorDocumentChanged, type EditorDocumentLifecycle, type EditorInput } from "@/workbench/contributions";
import { dispatchContentTabAction, type PluginContentEditorData } from "./contentTab";

export function pluginContentEditorTitle(input: EditorInput): string {
  const s = sessions.get(input.key);
  if (s) return s.data.title;
  const data = input.data as Partial<PluginContentEditorData> | undefined;
  return data?.title || input.key;
}

export function pluginContentEditorIcon(input: EditorInput): string {
  const s = sessions.get(input.key);
  const data = s?.data ?? (input.data as Partial<PluginContentEditorData> | undefined);
  return fileIconName(data?.fileName || data?.title || "untitled.txt");
}

export interface ContentSession {
  key: string;
  data: PluginContentEditorData;
  baselineText: string;
  currentText: string;
  readOnly: boolean;
  closing: boolean;
  requestedLoad?: boolean;
  view: EditorView | null;
  pending?: Promise<void>;
  invokeAction?: (id: string, fromSave: boolean) => Promise<void>;
  setClosing?: (closing: boolean) => void;
  discard?: () => void;
  syncData?: (next: PluginContentEditorData) => void;
}

export const sessions = new Map<string, ContentSession>();

export function ensureSession(key: string, data: PluginContentEditorData): ContentSession {
  let s = sessions.get(key);
  if (!s) {
    s = {
      key,
      data,
      baselineText: data.content,
      currentText: data.content,
      readOnly: data.readOnly,
      closing: false,
      view: null,
    };
    sessions.set(key, s);
  }
  return s;
}

export function syncContentTabSession(key: string, data: PluginContentEditorData) {
  const s = sessions.get(key);
  if (!s) {
    ensureSession(key, data);
    return;
  }
  s.syncData?.(data);
}

export function closeContentSession(key: string) {
  const s = sessions.get(key);
  sessions.delete(key);
  if (s) notifyEditorDocumentChanged();
}

export const pluginContentEditorDocument: EditorDocumentLifecycle = {
  isDirty: (input) => {
    const s = sessions.get(input.key);
    return !!s && s.currentText !== s.baselineText;
  },
  flush: async () => {},
  save: async (input) => {
    const s = sessions.get(input.key);
    if (s?.pending) await s.pending;
    if (!s || s.currentText === s.baselineText) return;
    const saveAction =
      s.data.actions.find((a) => a.save) ??
      s.data.actions.find((a) => a.id === "save") ??
      s.data.actions.find((a) => a.primary);
    if (!saveAction) throw new Error(tx("No save action is configured for this tab"));
    if (s.invokeAction) {
      await s.invokeAction(saveAction.id, true);
    } else {
      const snapshot = s.currentText;
      s.pending = dispatchContentTabAction(s.data, saveAction.id, snapshot)
        .then((reply) => {
          if (reply.error) throw new Error(reply.error);
          if (reply.saved === false) throw new Error(tx("The plugin did not save the content"));
          if (reply.content !== undefined && s.currentText === snapshot) s.currentText = reply.content;
          s.baselineText = reply.content ?? snapshot;
          notifyEditorDocumentChanged();
        })
        .finally(() => {
          s.pending = undefined;
        });
      await s.pending;
    }
  },
  prepareClose: async (input) => {
    const s = sessions.get(input.key);
    if (s) {
      s.closing = true;
      s.setClosing?.(true);
      await s.pending?.catch(() => {});
    }
  },
  cancelClose: (input) => {
    const s = sessions.get(input.key);
    if (s) {
      s.closing = false;
      s.setClosing?.(false);
    }
  },
  discard: async (input) => {
    const s = sessions.get(input.key);
    if (!s) return;
    if (s.discard) s.discard();
    else {
      s.currentText = s.baselineText;
      notifyEditorDocumentChanged();
    }
  },
  close: async (input) => {
    const s = sessions.get(input.key);
    closeContentSession(input.key);
    if (s?.data.session) {
      // Never send the buffer during close, particularly after Discard.
      void dispatchContentTabAction(s.data, s.data.session.closeAction, "").catch(() => {});
    }
  },
  undo: async (input) => {
    const v = sessions.get(input.key)?.view;
    if (v) (await import("@codemirror/commands")).undo(v);
  },
  redo: async (input) => {
    const v = sessions.get(input.key)?.view;
    if (v) (await import("@codemirror/commands")).redo(v);
  },
};
