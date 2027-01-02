/**
 * Plugin dialogs (`[[contributes.dialogs]]`, API 1.18): a package web page in a modal IDE dialog
 * with the platform's title bar, after IntelliJ's DialogWrapper. The plugin's code opens it with
 * `views.reveal(id)` in the invoking window; the user resizes it (the size is remembered) and
 * closes it with the close button or Escape, or the page closes it with `openidea.dialog.close()`.
 * A `popup` dialog (API 1.21) is a lightweight popup instead, closed by a click outside it too.
 * With `views.reveal-at(id, path, range)` (API 1.27), a `popup` dialog anchors to that editor
 * range when the file is visible, falling back to the centred popup otherwise.
 * The plugin hears of the close as a `closed` view event. Messages travel as in any web view.
 */
import { useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { RevealAnchor } from "@/bindings";
import { activeEditor, editorsFor } from "@/editor/api";
import { Dialog, Popup } from "@/ui";
import { registerOverlay } from "@/workbench/contributions";
import { pluginsBackend } from "../backend";
import { WebView, type FrameDialog } from "./WebView";
import styles from "./dialog.module.css";

export interface DialogDecl {
  id: string;
  title: string;
  web: string;
  /** Pixels, 320–1600 and 200–1200 (checked by the backend). */
  width: number;
  height: number;
  /** API 1.21: popup chrome; closes on a click outside it or when the window loses focus. */
  popup?: boolean;
  /** Persistent and non-modal, including on the welcome screen. */
  modeless?: boolean;
  /** API 1.28: closes the modal dialog on outside click in the IDE window without closing on app deactivation. */
  dismissOnOutsideClick?: boolean;
}

const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
const POPUP_MIN_WIDTH = 200;
const POPUP_MIN_HEIGHT = 80;
const MAX_WIDTH = 1600;
const MAX_HEIGHT = 1200;

interface ViewAnchor {
  contextElement: HTMLIFrameElement;
  getBoundingClientRect(): DOMRect;
  showHeader: boolean;
  side: PopupSide;
}

const POPUP_SIDES = ["bottom", "top", "left", "right"] as const;
type PopupSide = (typeof POPUP_SIDES)[number];

interface OpenDialogEntry {
  viewAnchor?: ViewAnchor;
  anchor: RevealAnchor | null;
  seq: number;
}

const dialogKey = (pluginId: string, id: string) => `${pluginId}/${id}`;

/** The plugin dialogs open in this window, by `<plugin>/<dialog>`. */
const useOpenDialogs = create<{ open: ReadonlyMap<string, OpenDialogEntry> }>(() => ({ open: new Map() }));
/** The dialogs declared by live plugins, so `revealView` knows a dialog from a tool window. */
const declared = new Map<string, DialogDecl>();
const pending = new Set<string>();
let openSeq = 0;

/** A background reveal may arrive before the initial plugin declarations. */
export function deferPluginDialog(pluginId: string, id: string) {
  if (pending.size < 32) pending.add(dialogKey(pluginId, id));
}

function setOpen(key: string, open: boolean, anchor: RevealAnchor | null = null, viewAnchor?: ViewAnchor) {
  const current = useOpenDialogs.getState().open;
  if (!open && !current.has(key)) return;
  const next = new Map(current);
  if (open) next.set(key, { anchor, viewAnchor, seq: ++openSeq });
  else next.delete(key);
  useOpenDialogs.setState({ open: next });
}

/**
 * Opens the plugin's dialog `id` (from `views.reveal` / `views.reveal-at`);
 * false when the plugin declares none by that id.
 */
export function openPluginDialog(pluginId: string, id: string, anchor: RevealAnchor | null = null): boolean {
  const key = dialogKey(pluginId, id);
  if (!declared.has(key)) return false;
  setOpen(key, true, anchor);
  return true;
}

/** Only the sending frame supplies the origin. Never accept a plugin or window id from the payload. */
export function showViewPopup(pluginId: string, source: HTMLIFrameElement, args: Record<string, unknown>) {
  const { id, x, y, width, height, showHeader } = args;
  const side = POPUP_SIDES.find((s) => s === args.side);
  if (typeof id !== "string" || !declared.get(dialogKey(pluginId, id))?.popup) {
    throw new Error("expected a declared popup dialog");
  }
  if (!side) throw new Error(`expected a side: ${POPUP_SIDES.join(", ")}`);
  let bounds = source.getBoundingClientRect();
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof showHeader !== "boolean" ||
    ![x, y, width, height].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x + width > bounds.width ||
    y + height > bounds.height
  ) {
    throw new Error("expected a rectangle inside this view");
  }
  setOpen(dialogKey(pluginId, id), true, null, {
    contextElement: source,
    showHeader,
    side,
    getBoundingClientRect() {
      const rect = source.getBoundingClientRect();
      // A hidden view has no place; the popup stays where it was.
      if (rect.width && rect.height) bounds = rect;
      return new DOMRect(bounds.left + x, bounds.top + y, width, height);
    },
  });
}

const sizeStorageKey = (key: string) => `openidea.plugins.dialogSize.${key}`;

/** The size the user last gave the dialog, if any and still sane. */
export function rememberedDialogSize(key: string, popup = false): { w: number; h: number } | null {
  const minW = popup ? POPUP_MIN_WIDTH : MIN_WIDTH;
  const minH = popup ? POPUP_MIN_HEIGHT : MIN_HEIGHT;
  try {
    const saved = JSON.parse(localStorage.getItem(sizeStorageKey(key)) ?? "null") as { w?: unknown; h?: unknown };
    return typeof saved?.w === "number" && typeof saved.h === "number" && saved.w > 0 && saved.h > 0
      ? { w: Math.max(minW, saved.w), h: Math.max(minH, saved.h) }
      : null;
  } catch {
    return null;
  }
}

function rememberDialogSize(key: string, size: { w: number; h: number }) {
  try {
    localStorage.setItem(sizeStorageKey(key), JSON.stringify({ w: Math.round(size.w), h: Math.round(size.h) }));
  } catch {
    // Private mode or storage disabled: the dialog opens at its declared size next time.
  }
}

/** Clamps a programmatic `openidea.dialog.resize` request against dialog bounds. */
export function resizeDialog(
  current: { w: number; h: number },
  args: Record<string, unknown>,
  popup = false,
): { width: number; height: number } {
  const minW = popup ? POPUP_MIN_WIDTH : MIN_WIDTH;
  const minH = popup ? POPUP_MIN_HEIGHT : MIN_HEIGHT;
  let width = current.w;
  let height = current.h;
  if (args.width !== undefined) {
    if (typeof args.width !== "number" || !Number.isFinite(args.width)) throw new Error("width must be a number");
    width = Math.round(Math.min(MAX_WIDTH, Math.max(minW, args.width)));
  }
  if (args.height !== undefined) {
    if (typeof args.height !== "number" || !Number.isFinite(args.height)) throw new Error("height must be a number");
    height = Math.round(Math.min(MAX_HEIGHT, Math.max(minH, args.height)));
  }
  return { width, height };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function rectFromCoords(
  a: { left: number; right: number; top: number; bottom: number },
  b: { left: number; right: number; top: number; bottom: number },
  visible: DOMRect,
): DOMRect {
  const rawLeft = Math.min(a.left, b.left);
  const rawRight = Math.max(a.right, b.right);
  const rawTop = Math.min(a.top, b.top);
  const rawBottom = Math.max(a.bottom, b.bottom);
  const left = clamp(rawLeft, visible.left, visible.right);
  const right = clamp(rawRight, left, visible.right);
  const top = clamp(rawTop, visible.top, visible.bottom);
  const bottom = clamp(rawBottom, top, visible.bottom);
  return new DOMRect(left, top, Math.max(1, right - left), Math.max(1, bottom - top));
}

/**
 * Resolves a `views.reveal-at` editor range to a screen rectangle inside the visible editor
 * showing `anchor.path`, or `null` when no visible editor shows that file or `range` is out of range.
 */
export function resolveRevealAnchor(anchor: RevealAnchor): DOMRect | null {
  const candidates = editorsFor(anchor.path);
  if (candidates.length === 0) return null;
  const active = activeEditor();
  const editor = (active && candidates.includes(active) ? active : candidates[0])!;
  const view = editor.view;
  const doc = view.state.doc;

  let start = anchor.range.start;
  let end = anchor.range.end;
  if (start.line > end.line || (start.line === end.line && start.col > end.col)) {
    [start, end] = [end, start];
  }
  if (start.line < 0 || start.line >= doc.lines) return null;

  const visible = view.scrollDOM.getBoundingClientRect();
  if (visible.width <= 0 || visible.height <= 0) return null;

  const startLine = doc.line(start.line + 1);
  const endLine = doc.line(Math.min(Math.max(start.line, end.line), doc.lines - 1) + 1);
  const from = startLine.from + clamp(start.col, 0, startLine.length);
  const to = endLine.from + clamp(end.col, 0, endLine.length);

  const startCoords = view.coordsAtPos(from, 1);
  const endCoords = from === to ? startCoords : (view.coordsAtPos(to, -1) ?? startCoords);

  if (startCoords && endCoords) {
    if (start.line < end.line) {
      const span = rectFromCoords(startCoords, endCoords, visible);
      // A very tall selection leaves little space above or below; anchor near the end line instead.
      if (span.height > visible.height * 0.7) {
        const endInView = endCoords.bottom >= visible.top && endCoords.top <= visible.bottom;
        const chosen = endInView ? endCoords : startCoords;
        return rectFromCoords(chosen, chosen, visible);
      }
      return span;
    }
    return rectFromCoords(startCoords, endCoords, visible);
  }
  if (startCoords) return rectFromCoords(startCoords, startCoords, visible);
  if (endCoords) return rectFromCoords(endCoords, endCoords, visible);

  // Target line is outside CodeMirror's rendered viewport: clamp to the visible edge of the editor.
  const firstRendered = doc.lineAt(view.viewport.from).number;
  const lastRendered = doc.lineAt(view.viewport.to).number;
  const y =
    startLine.number <= firstRendered
      ? visible.top
      : startLine.number > lastRendered
        ? visible.bottom - 2
        : visible.top;
  const x = clamp(visible.left + 24, visible.left, visible.right);
  return new DOMRect(x, y, 1, 1);
}

function PluginDialog({ pluginId, decl }: { pluginId: string; decl: DialogDecl }) {
  const key = dialogKey(pluginId, decl.id);
  const entry = useOpenDialogs((s) => s.open.get(key));
  if (!entry) return null;
  return <OpenPluginDialog pluginId={pluginId} decl={decl} dialogKey={key} entry={entry} />;
}

function OpenPluginDialog({
  pluginId,
  decl,
  dialogKey: key,
  entry,
}: {
  pluginId: string;
  decl: DialogDecl;
  dialogKey: string;
  entry: OpenDialogEntry;
}) {
  const [initialSize] = useState(() => rememberedDialogSize(key, decl.popup) ?? { w: decl.width, h: decl.height });
  const currentSizeRef = useRef(initialSize);
  const [dynamicSize, setDynamicSize] = useState<{ w: number; h: number } | null>(null);

  const anchorRect = useMemo(
    () => (decl.popup && entry.anchor ? resolveRevealAnchor(entry.anchor) : null),
    [decl.popup, entry.anchor, entry.seq],
  );
  const editorAnchor = useMemo(() => (anchorRect ? { getBoundingClientRect: () => anchorRect } : null), [anchorRect]);

  function close() {
    setOpen(key, false);
    pluginsBackend()
      .viewEvent(pluginId, decl.id, { kind: "closed" }, null)
      .catch((e: unknown) => console.warn(`plugin ${pluginId}: ${e instanceof Error ? e.message : String(e)}`));
  }

  const frame = useMemo<FrameDialog>(
    () => ({
      close: () => close(),
      resize: (args) => {
        const next = resizeDialog(currentSizeRef.current, args, decl.popup);
        currentSizeRef.current = { w: next.width, h: next.height };
        setDynamicSize({ w: next.width, h: next.height });
        return next;
      },
      takesFocus: !decl.modeless,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [decl.modeless, decl.popup],
  );

  const anchorElement = entry.viewAnchor ?? editorAnchor;
  if (decl.popup && anchorElement) {
    return (
      <Popup
        open
        anchor={anchorElement}
        placement={`${entry.viewAnchor?.side ?? "bottom"}-start`}
        offset={4}
        onClose={close}
        autoFocus
        restoreFocus
        closeOnOutsideClick
        closeOnDeactivate
        draggable
        resizable="both"
        minWidth={POPUP_MIN_WIDTH}
        minHeight={POPUP_MIN_HEIGHT}
        initialSize={initialSize}
        onResizeStart={() => setDynamicSize(null)}
        onResized={(size) => {
          currentSizeRef.current = size;
          setDynamicSize(null);
          rememberDialogSize(key, size);
        }}
        className={styles.anchoredPopup}
        style={dynamicSize ? { width: dynamicSize.w, height: dynamicSize.h } : undefined}
        aria-label={decl.title}
      >
        {entry.viewAnchor?.showHeader !== false && (
          <div className={styles.popupHeader} data-popup-drag="">
            <span className={styles.popupTitle}>{decl.title}</span>
          </div>
        )}
        <div className={styles.page} data-dialog-body="">
          <WebView pluginId={pluginId} view={decl.id} label={decl.title} pluginDialog={frame} />
        </div>
      </Popup>
    );
  }

  return (
    <Dialog
      open
      title={decl.title}
      onClose={close}
      popup={decl.popup}
      modeless={decl.modeless}
      dismissOnBackdrop={decl.dismissOnOutsideClick || undefined}
      resizable="both"
      width={initialSize.w}
      initialSize={initialSize}
      requestedSize={dynamicSize}
      minWidth={decl.popup ? POPUP_MIN_WIDTH : MIN_WIDTH}
      minHeight={decl.popup ? POPUP_MIN_HEIGHT : MIN_HEIGHT}
      onResized={(size) => {
        currentSizeRef.current = size;
        setDynamicSize(null);
        rememberDialogSize(key, size);
      }}
      className={styles.dialog}
      aria-label={decl.title}
    >
      <div className={styles.page}>
        <WebView pluginId={pluginId} view={decl.id} label={decl.title} pluginDialog={frame} />
      </div>
    </Dialog>
  );
}

/** Lets `views.reveal(id)` and `views.reveal-at(id, path, range)` open the dialog in this window while the plugin is live. */
export function projectDialog(pluginId: string, decl: DialogDecl): () => void {
  const key = dialogKey(pluginId, decl.id);
  function Overlay() {
    return <PluginDialog pluginId={pluginId} decl={decl} />;
  }
  declared.set(key, decl);
  if (pending.delete(key) && decl.modeless) setOpen(key, true);
  const remove = registerOverlay({ id: `plugin.${pluginId}.dialog.${decl.id}`, component: Overlay });
  return () => {
    remove();
    declared.delete(key);
    setOpen(key, false);
  };
}
