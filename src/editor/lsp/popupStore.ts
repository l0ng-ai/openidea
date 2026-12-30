/** State of the React popups the LSP editor features open (rendered by `Popups.tsx`). */
import { create } from "zustand";
import type { EditorView } from "@codemirror/view";
import type { CSSProperties } from "react";
import type { Location, Markup } from "@/bindings";
import type { MenuItem } from "@/ui";
import type { WorkspaceEditSummary } from "./workspaceEdit";

export interface PopupPoint {
  x: number;
  y: number;
}

export interface ListPopupItem {
  id: string;
  label: string;
  /** Adjacent actions with the same section id share a caption or divider. */
  section?: { id: string; label?: string };
  /** Muted trailing text (file:line, kind…). */
  detail?: string;
  /** Container beside the symbol name, and the location aligned to the trailing edge. */
  target?: { container: string | null; path: string };
  /** In its own column before the label (for example, a timestamp). */
  leadingDetail?: string;
  /** Second line / muted text after the label (code preview). */
  preview?: string;
  icon?: string;
  /** Inspection fix, independent of the icon chosen for its severity. */
  quickFix?: boolean;
  /** Whether this fix repairs an error (red bulb); unset: judged by the caret line. */
  errorFix?: boolean;
  /** Symbol badge kind (`ui/icons` `SymbolBadge`) shown instead of an icon. */
  symbol?: string;
  emphasis?: boolean;
  /** Disabled reason; disabled rows are shown but not activatable. */
  disabled?: string | null;
  shortcut?: string;
  /** The place the row goes to (`data-path` / `data-line`, 0-based, on the row). */
  location?: { path: string; line: number };
  run: () => void | Promise<void>;
  /** IDEA's right-arrow menu of the row (inspection options of a fix). */
  submenu?: MenuItem[];
  /** Called on selection. May return a cleanup for when the row is no longer active. */
  onActive?: () => void | (() => void);
}

/** Side panel content for the selected row of a list popup (intention preview). */
export type ListPreview =
  | { kind: "diff"; lines: DiffLine[]; /** Other files the change touches. */ note?: string }
  | { kind: "text"; text: string };

export interface DiffLine {
  kind: "context" | "added" | "removed" | "gap";
  text: string;
}

export interface DocEntry {
  markup: Markup;
  language: string | null;
  /** The file the documentation was asked about in (its imports qualify Go signatures). */
  file?: string;
  /** Declaration of the documented element (Edit Source), resolved on demand. */
  source?: () => Promise<Location | null>;
  /** Trusted external documentation supplied by the language, never parsed from Markdown. */
  externalUrl?: string;
  /** The statement that imports the documented symbol, resolved on demand. */
  importStatement?: () => Promise<string | null>;
}

export interface DefinitionTarget {
  location: Location;
  /** Name shown in the switcher (symbol or file name). */
  name: string;
  firstLine: number;
  text: string;
  language: string | null;
}

export interface ReformatOptions {
  selectionOnly: boolean;
  /** Only the lines changed since the last commit (IDEA's "Only VCS changed text"); not with `selectionOnly`. */
  changedTextOnly: boolean;
  optimizeImports: boolean;
  /** Rearrange entries: class members in arrangement order (whole file only). */
  rearrange: boolean;
}

export type LspPopup =
  | {
      kind: "importsOnPaste";
      /** Imports with the same `choice` are candidates for one name: at most one is selected. */
      imports: { title: string; choice: number | null }[];
      onApply: (selected: number[]) => void;
      onClose: () => void;
    }
  | {
      kind: "doc";
      anchor: PopupPoint;
      /** Navigation history (links followed inside the popup); `index` is shown. */
      entries: DocEntry[];
      index: number;
      themeClasses: string;
    }
  | {
      /** Read-only file contents shown without creating an editor tab (Project Quick Preview). */
      kind: "filePreview";
      path: string;
      anchor: PopupPoint;
    }
  | {
      kind: "definition";
      anchor: PopupPoint;
      /** Every target (⌥Space on an overloaded / multiply defined symbol); `index` is shown. */
      targets: DefinitionTarget[];
      index: number;
      themeClasses: string;
      codeStyle: Pick<CSSProperties, "fontFamily" | "fontSize" | "fontWeight" | "lineHeight" | "tabSize">;
    }
  | {
      kind: "list";
      anchor: PopupPoint | "center";
      title: string;
      items: ListPopupItem[];
      /** The resizable Copy Path/Reference chooser with trailing path previews. */
      layout?: "copyPath";
      /** Stable size key for navigation targets, independent of the localized title and symbol. Defaults to declaration. */
      targetKind?: string;
      /** Rows 1-9 get a number; typing it runs the row (IDEA's numbered popups). */
      numbered?: boolean;
      /** Compact action list, with room for icons only when a row has one. */
      compact?: boolean;
      /** More rows are still being looked for (`aria-busy`). */
      busy?: boolean;
      /** Header pin button (e.g. "Open in Find Tool Window"). */
      pin?: { label: string; run: () => void };
      /** Side panel for the selected row, fetched lazily; `signal` aborts when the selection moves. */
      preview?: (item: ListPopupItem, signal: AbortSignal) => Promise<ListPreview | null>;
      /** Whether `preview` has anything for the row (default: yes); other rows never open the side panel. */
      hasPreview?: (item: ListPopupItem) => boolean;
      /** What previews are computed from, e.g. the document: shown ones are reused until it changes. */
      previewSource?: () => unknown;
      themeClasses?: string;
      /** Runs when the popup goes away (closed, replaced or a row ran). */
      onClose?: () => void;
    }
  | {
      kind: "reformat";
      title: string;
      hasSelection: boolean;
      /** Whether the file has lines changed since the last commit. */
      hasVcsChanges: boolean;
      /** Whether the server offers Optimize Imports for the file. */
      canOptimizeImports: boolean;
      /** Whether Rearrange Code supports the file's language. */
      canRearrange: boolean;
      initial: ReformatOptions;
      onRun: (options: ReformatOptions) => void;
    }
  | {
      kind: "rename";
      allowEmpty?: boolean;
      anchor: PopupPoint;
      title: string;
      initial: string;
      /** Muted line under the input, e.g. that the rename is based on syntax only. */
      note?: string;
      /** Name suggestions listed under the input (↑↓ to pick), e.g. for Introduce Variable. */
      suggestions?: string[];
      /** Replaces the default "↵ Rename · Esc Cancel" footer. */
      hint?: string;
      onSubmit: (name: string) => void;
    }
  | {
      kind: "symbolRename";
      title: string;
      initial: string;
      note?: string;
      /** Offers "Search in comments and strings" (Python). */
      commentsOption?: boolean;
      /** Optional asynchronous validation, returning an inline refusal or null. */
      validate?: (name: string) => Promise<string | null>;
      themeClasses: string;
      onSubmit: (name: string) => void;
    }
  | {
      kind: "preview";
      title: string;
      summary: WorkspaceEditSummary;
      confirmLabel: string;
      /** `excluded`: indexes into `textMatches` the user unchecked; `excludedFiles`: paths they unchecked. */
      onConfirm: (excluded?: ReadonlySet<number>, excludedFiles?: ReadonlySet<string>) => void;
      /** Comment and string matches of a rename, each with its line and a checkbox to leave it out. */
      textMatches?: (PreviewOccurrence & { path: string })[];
      /** Why confirmation is needed (shown as warnings above the changes). */
      warnings?: string[];
      /** Individual occurrences with line previews (single-file syntax-based renames). */
      occurrences?: PreviewOccurrence[];
      /** The editor theme for a symbol rename and its occurrence snippets. */
      renameThemeClasses?: string;
      /** A TypeScript rename check is running; the confirm button waits for it. */
      renameCheckPending?: boolean;
      /** New TypeScript errors the rename would introduce. */
      renameErrors?: RenameCheckErrorPreview[];
      /** The TypeScript rename check failed or timed out; the rename can still be applied. */
      renameCheckFailed?: boolean;
      /** Called when the preview is dismissed without confirming. */
      onClose?: () => void;
    };

export interface PreviewOccurrence {
  line: number;
  /** The line's text and the occurrence within it. */
  text: string;
  from: number;
  to: number;
}

export interface RenameCheckErrorPreview {
  path: string;
  /** 0-based line. */
  line: number;
  message: string;
  code?: string | null;
}

interface PopupState {
  popup: LspPopup | null;
  /** Bumped per open so React remounts a popup of the same kind. */
  seq: number;
  /** Bumped to move focus into the open popup (F1 on an open documentation popup). */
  focusSeq: number;
}

export const useLspPopup = create<PopupState>(() => ({ popup: null, seq: 0, focusSeq: 0 }));

export function focusPopup() {
  useLspPopup.setState((s) => ({ focusSeq: s.focusSeq + 1 }));
}

function disposed(popup: LspPopup | null) {
  if (popup?.kind === "list" || popup?.kind === "importsOnPaste" || popup?.kind === "preview") popup.onClose?.();
}

export function openPopup(popup: LspPopup) {
  const previous = useLspPopup.getState().popup;
  useLspPopup.setState((s) => ({ popup, seq: s.seq + 1 }));
  if (previous !== popup) disposed(previous);
}

export function closePopup() {
  const previous = useLspPopup.getState().popup;
  useLspPopup.setState({ popup: null });
  disposed(previous);
}

/** Dismiss Project Quick Preview without closing an unrelated editor popup. */
export function closeFilePreview() {
  if (useLspPopup.getState().popup?.kind === "filePreview") closePopup();
}

/** Replaces the open popup's state without remounting it (doc history, definition switching). */
export function updatePopup<K extends LspPopup["kind"]>(kind: K, patch: Partial<Extract<LspPopup, { kind: K }>>): void {
  const current = useLspPopup.getState().popup;
  if (current?.kind !== kind) return;
  useLspPopup.setState({ popup: { ...current, ...patch } as LspPopup });
}

/** Screen point just below `pos` (falls back to the editor's top-left). */
export function caretAnchor(view: EditorView, pos: number, side: "below" | "above" = "below"): PopupPoint {
  const c = view.coordsAtPos(pos) ?? view.coordsAtPos(pos, -1);
  if (c) return { x: c.left, y: side === "below" ? c.bottom : c.top };
  const r = view.dom.getBoundingClientRect();
  return { x: r.left + 40, y: r.top + 40 };
}
