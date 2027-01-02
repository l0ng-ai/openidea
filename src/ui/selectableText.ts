/**
 * Read-only text the user can select and copy, like IDEA's Markdown preview,
 * Quick Documentation and message panes. The workbench body is unselectable
 * (chrome); content opts back in with `selectableText`. A right-click on a
 * selection, or anywhere in such content, offers Copy (`copyMenuFor`).
 */
import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { noteCopySource, type CopySource } from "@/platform/clipboardSource";
import { isTauri } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import type { KeyboardEvent } from "react";
import { hasPrimaryModifier, formatBinding, isMacHost } from "@/platform/keymap";
import type { MenuItem } from "./Menu";
import styles from "./SelectableText.module.css";

export const selectableText = styles.selectable!;

const renderedSources = new WeakMap<Element, (range: Range) => CopySource | null>();

export function registerRenderedCopySource(root: HTMLElement, read: (range: Range) => CopySource | null) {
  renderedSources.set(root, read);
  return () => {
    renderedSources.delete(root);
  };
}

export function renderedCopySource(target: Element, range: Range) {
  const root = target.closest(`.${selectableText}`);
  return root ? (renderedSources.get(root)?.(range) ?? null) : null;
}

// Opening the menu can collapse the selection before Copy runs.
function menuCopy(text: string, target: Element) {
  const selection = target.ownerDocument.getSelection();
  const source = text && selection?.rangeCount ? renderedCopySource(target, selection.getRangeAt(0)) : null;
  return () => void copyText(text, target.ownerDocument, source);
}

/** The label of the platform's clipboard shortcut for `key`: ⌘ on macOS, Ctrl elsewhere. */
const primaryShortcut = (key: string) => formatBinding(`${isMacHost() ? "Meta" : "Ctrl"}+${key}`);

const EDITABLE = "input, textarea, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']";
/** Input types that hold editable text. */
const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

function selectionCovers(sel: Selection | null, target: Node): boolean {
  if (!sel || sel.isCollapsed || !sel.toString()) return false;
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (range.intersectsNode(target) || target.contains(range.commonAncestorContainer)) return true;
  }
  return false;
}

/** The destination of the link `el` is in; empty for an in-page one. */
function linkOf(el: Element): string {
  const href = el.closest("a[href]")?.getAttribute("href") ?? "";
  return href.startsWith("#") ? "" : href;
}

function linkItems(link: string, doc: Document): MenuItem[] {
  if (!link) return [];
  const items: MenuItem[] = [{ id: "copy-link", label: "Copy Link Address", run: () => void copyText(link, doc) }];
  if (/^https?:\/\//i.test(link)) {
    // Bypass plugin URL handlers so the user always has a direct browser escape hatch.
    items.push({ id: "open-in-browser", label: "Open in Browser", run: () => void openExternalUrl(link) });
  }
  return items;
}

/**
 * The Copy menu for a right-click on `target`, or null when it is not on readable text. On a link
 * it also offers Copy Link Address, as browsers do; Copy keeps copying the selected text.
 */
export function copyMenuFor(target: EventTarget | null): MenuItem[] | null {
  // Not `instanceof`: a detached tool window's nodes come from its own window's globals.
  const node = target as Node | null;
  const el = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : (node?.parentElement ?? null);
  if (!el || el.closest(EDITABLE)) return null;
  const sel = el.ownerDocument.getSelection();
  const text = selectionCovers(sel, el) ? sel!.toString() : "";
  const link = linkOf(el);
  if (!text && !link && !el.closest(`.${selectableText}`)) return null;
  return [
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      shortcut: primaryShortcut("C"),
      disabled: !text,
      run: menuCopy(text, el),
    },
    ...linkItems(link, el.ownerDocument),
  ];
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** The text selected in a text field; empty when its type has no text selection (number, email…). */
function fieldSelection(el: TextField): string {
  try {
    const { selectionStart: from, selectionEnd: to } = el;
    return from == null || to == null ? "" : el.value.slice(from, to);
  } catch {
    return "";
  }
}

/**
 * Cut / Copy / Paste / Select All for a right-click in a text field or other editable
 * text no component gave a menu of its own, as desktop text fields offer; null elsewhere.
 * On a link in editable text it also offers what `copyMenuFor` does for the link.
 * Edits go through the field's own editing commands, so its undo and input events follow.
 */
export function textFieldMenuFor(target: EventTarget | null): MenuItem[] | null {
  const node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const el = node?.closest<HTMLElement>(EDITABLE);
  if (!el) return null;
  const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  if (field instanceof HTMLInputElement && !TEXT_INPUTS.has(field.type)) return null;
  const editable = field ? !field.disabled && !field.readOnly : el.isContentEditable;
  const secret = field instanceof HTMLInputElement && field.type === "password";
  const selected = field ? fieldSelection(field) : (window.getSelection()?.toString() ?? "");
  // A field can sit inside a link, as a linked image's path does; that link isn't its text.
  const link = field ? [] : linkItems(linkOf(node!), el.ownerDocument);
  const focus = () => el.focus({ preventScroll: true });
  return [
    {
      id: "cut",
      label: "Cut",
      icon: "cut",
      shortcut: primaryShortcut("X"),
      disabled: !editable || secret || !selected,
      run: () => {
        focus();
        // Synchronously, as the editor's Cut does: the text deleted is the text copied.
        if (document.activeElement === el) document.execCommand("cut");
      },
    },
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      shortcut: primaryShortcut("C"),
      disabled: secret || !selected,
      run: field ? () => void copyText(selected) : menuCopy(selected, el),
    },
    {
      id: "paste",
      label: "Paste",
      icon: "paste",
      shortcut: primaryShortcut("V"),
      disabled: !editable,
      run: () =>
        void readClipboardPlainText()
          .then((text) => {
            focus();
            if (text) document.execCommand("insertText", false, text.replace(/\r\n?/g, "\n"));
          })
          .catch(() => {}),
    },
    { kind: "separator" },
    ...(link.length ? [...link, { kind: "separator" } as const] : []),
    {
      id: "selectAll",
      label: "Select All",
      shortcut: primaryShortcut("A"),
      disabled: field ? !field.value : !el.textContent,
      run: () => {
        focus();
        if (field) field.select();
        else document.execCommand("selectAll");
      },
    },
  ];
}

/** Writes `text` to the clipboard; falls back to copying the live selection. */
export async function copyText(
  text: string,
  doc: Document = document,
  renderedSource: CopySource | null = null,
): Promise<void> {
  let failure: unknown;
  try {
    if (isTauri() || typeof navigator.clipboard?.writeText === "function") {
      await writeClipboardText(text);
      noteCopySource(text, renderedSource, true);
      return;
    }
  } catch (error) {
    // Clipboard API refused (permissions): the selection is still there.
    failure = error;
  }
  const selection = doc.getSelection();
  // execCommand only copies a live DOM selection; without one it would silently copy nothing.
  if (selection && !selection.isCollapsed && selection.toString() && doc.execCommand("copy")) return;
  throw failure ?? new Error("Clipboard is unavailable");
}

/** Copy a DOM output selection locally, leaving editable children and other views alone. */
export function copySelectionOnKeyDown(
  e: Pick<
    KeyboardEvent<HTMLElement>,
    | "key"
    | "ctrlKey"
    | "metaKey"
    | "altKey"
    | "shiftKey"
    | "defaultPrevented"
    | "nativeEvent"
    | "target"
    | "currentTarget"
    | "preventDefault"
    | "stopPropagation"
  >,
  /** Text to copy instead of `selection.toString()`, for views that do not mount all their text. */
  textOf: (selection: Selection) => string = (selection) => selection.toString(),
): boolean {
  if (e.defaultPrevented || e.nativeEvent.isComposing || e.altKey || e.shiftKey) return false;
  const copy =
    (e.key.toLowerCase() === "c" && (e.ctrlKey || hasPrimaryModifier(e))) ||
    (e.key === "Insert" && e.ctrlKey && !e.metaKey);
  const target = e.target as Node | null;
  // Not `instanceof Element`: a detached tool window's nodes come from its own window's globals.
  if (!copy || (target?.nodeType === Node.ELEMENT_NODE && (target as Element).closest(EDITABLE))) return false;
  // The pane's own document: a detached tool window has a selection of its own.
  const selection = e.currentTarget.ownerDocument.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    !selection.toString() ||
    !e.currentTarget.contains(selection.anchorNode) ||
    !e.currentTarget.contains(selection.focusNode)
  )
    return false;
  e.preventDefault();
  e.stopPropagation();
  void copyText(textOf(selection), e.currentTarget.ownerDocument);
  return true;
}
