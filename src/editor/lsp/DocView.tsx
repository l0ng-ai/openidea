/**
 * The documentation view with its history toolbar, as IDEA's one documentation
 * component: the F1 popup, the hover and the Documentation tool window show it.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { useStore } from "zustand";
import { IconButton, Menu, selectableText } from "@/ui";
import { useDocumentationSettings, updateDocumentationSettings } from "@/platform/documentationSettings";
import { useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { writeClipboardText } from "@/platform/clipboard";
import { isJumpToSourceKey, registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import {
  docLinkHandler,
  docStep,
  editDocSource,
  linkSignatureTypes,
  moveDocPopupToWindow,
  prepareDocSignature,
  setDocWindowPinned,
  useDocWindowOptions,
  type DocHistory,
  type DocHost,
  type HoverDoc,
} from "./docs";
import { DocFindBar } from "./DocFindBar";
import type { DocEntry } from "./popupStore";
import { activateDocMatch, clearDocSearch, highlightDocSearch, type DocSearchMatch } from "./docSearch";
import { hoverImage } from "./hoverImage";
import { renderMarkup } from "./markdown";
import { useDocumentationFontZoomSurface } from "./fontZoom";
import styles from "./Popups.module.css";

/** External documentation is explicit metadata; only absolute web URLs are actionable. */
function externalDocumentationUrl(url: string | undefined): string | null {
  if (!url || url !== url.trim()) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function DomContent({
  build,
  className,
  contentRef,
  entry,
}: {
  build: () => HTMLElement;
  className?: string;
  contentRef?: RefObject<HTMLDivElement | null>;
  entry?: DocEntry;
}) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = contentRef ?? ownRef;
  // Build the body before paint: the popup is measured as soon as it is created, so an empty first
  // frame would be placed and then moved once the text appeared.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const node = build();
    el.replaceChildren(node);
    el.scrollTop = 0;
    el.scrollLeft = 0;
    return () => el.replaceChildren();
    // Moving a popup to the window can replace the entry without changing its history position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry]);
  return <div ref={ref} className={className} />;
}

/** The entry's import statement once it is known. */
function useImportStatement(entry: DocEntry | undefined): string | null {
  const [found, setFound] = useState<{ entry: DocEntry; statement: string | null } | null>(null);
  useEffect(() => {
    if (!entry?.importStatement) return;
    let live = true;
    void entry.importStatement().then((statement) => live && setFound({ entry, statement }));
    return () => {
      live = false;
    };
  }, [entry]);
  return found && found.entry === entry ? found.statement : null;
}

export function DocView({
  host,
  history,
  themeClasses,
  onResize,
}: {
  host: DocHost;
  history: DocHistory;
  themeClasses: string;
  /** The view grew or shrank after it was first shown. */
  onResize?: () => void;
}) {
  const entry = history.entries[history.index];
  const tx = useTx();
  const openInPopup = useDocumentationSettings((s) => s.openInPopup);
  const autoUpdate = useDocumentationSettings((s) => s.autoUpdate);
  const pinned = useDocWindowOptions((s) => s.pinned);
  const moreButton = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const fontZoom = useDocumentationFontZoomSurface(frameRef);
  const findInputRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<DocSearchMatch[] | null>(null);
  const activeMatchRef = useRef(-1);
  const [moreOpen, setMoreOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeMatch, setActiveMatch] = useState(-1);

  const atStart = history.index === 0;
  const atEnd = history.index >= history.entries.length - 1;
  // A popup offers the URL only in More Actions, so read the entry's lazy URL when that menu opens.
  const externalUrl = host !== "popup" || moreOpen ? externalDocumentationUrl(entry?.externalUrl) : null;
  const importStatement = useImportStatement(entry);
  useLayoutEffect(() => {
    if (importStatement) onResize?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importStatement]);
  const openExternal = () => {
    if (externalUrl) void openExternalUrl(externalUrl).catch(() => {});
  };
  const focusFind = () => {
    findInputRef.current?.focus();
    findInputRef.current?.select();
  };
  const openFind = () => {
    setFindOpen(true);
    if (findOpen) focusFind();
    else requestAnimationFrame(focusFind);
  };
  const closeFind = () => {
    setFindOpen(false);
    setQuery("");
    frameRef.current?.focus({ preventScroll: true });
  };
  const goToMatch = (delta: -1 | 1) => {
    const matches = searchRef.current;
    if (!matches?.length) return;
    const next = (activeMatchRef.current + delta + matches.length) % matches.length;
    activeMatchRef.current = next;
    setActiveMatch(next);
    activateDocMatch(matches, next);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (host === "window" && !e.altKey && !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      openFind();
      return;
    }
    if (findOpen && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
      return;
    }
    if ((e.target as Element | null)?.closest?.("input, textarea, [contenteditable='true'], [data-doc-find]")) return;
    if (entry?.source && isJumpToSourceKey(e)) {
      e.preventDefault();
      void editDocSource(host);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    // F1 focuses the frame, but the scrollable body is its child, not an ancestor.
    const body = contentRef.current;
    if (host === "popup" && e.target === e.currentTarget && body) {
      const page = e.key === "PageUp" || e.key === "PageDown";
      if (page || e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const step = page ? body.clientHeight : Number.parseFloat(getComputedStyle(body).lineHeight) || 16;
        body.scrollTop += e.key === "PageUp" || e.key === "ArrowUp" ? -step : step;
        return;
      }
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      // The focused button may be missing on the next page.
      frameRef.current?.focus({ preventScroll: true });
      docStep(host, e.key === "ArrowLeft" ? -1 : 1);
    }
  };

  // The IDE keymap captures keys before React. Keep Documentation's Find shortcut and the open
  // bar's own keys (notably Escape) out of that dispatcher; popup and hover hosts claim nothing.
  useEffect(() => {
    if (host !== "window") return;
    return registerKeyClaim((e, stroke) => {
      if (!frameRef.current?.contains(e.target as Node)) return false;
      if (findOpen && (e.key === "Escape" || (e.target as Element | null)?.closest?.("[data-doc-find]"))) return true;
      return stroke === "Ctrl+F" || stroke === "Meta+F";
    });
  }, [host, findOpen]);

  useLayoutEffect(() => {
    if (findOpen) focusFind();
    // Reopening an already-open bar focuses and selects in the key handler.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen]);

  useLayoutEffect(() => {
    const body = contentRef.current;
    if (!findOpen || !query || !body) {
      activeMatchRef.current = -1;
      setMatchCount(0);
      setActiveMatch(-1);
      return;
    }
    let matches: DocSearchMatch[] = [];
    let disposed = false;
    const observer = new MutationObserver(() => apply(true, false));
    const apply = (keepActive: boolean, scroll: boolean) => {
      if (disposed) return;
      observer.disconnect();
      matches = highlightDocSearch(body, query);
      const active = matches.length
        ? keepActive
          ? Math.min(Math.max(activeMatchRef.current, 0), matches.length - 1)
          : 0
        : -1;
      activeMatchRef.current = active;
      searchRef.current = matches;
      setMatchCount(matches.length);
      setActiveMatch(active);
      if (active >= 0) activateDocMatch(matches, active, { scroll });
      observer.observe(body, { childList: true, characterData: true, subtree: true });
    };
    apply(false, true);
    // Markdown and code highlighting can finish after the first paint. Re-mark without moving the
    // viewport; only a new query or documentation page scrolls to its first active match.
    return () => {
      disposed = true;
      observer.disconnect();
      clearDocSearch(
        body,
        matches.flatMap((match) => match),
      );
      if (searchRef.current === matches) searchRef.current = null;
    };
  }, [findOpen, query, entry]);

  return (
    <div
      ref={frameRef}
      tabIndex={-1}
      data-lsp-doc={typeof host === "object" ? "hover" : host}
      className={clsx(themeClasses, host === "window" ? styles.docWindowFrame : styles.docFrame)}
      style={{ "--documentation-font-zoom": `${fontZoom}px` } as CSSProperties}
      onKeyDown={onKeyDown}
    >
      {entry && (
        <DomContent
          entry={entry}
          contentRef={contentRef}
          className={clsx(styles.docBody, selectableText)}
          build={() => {
            const dom = renderMarkup(entry.markup, entry.language, docLinkHandler(host), prepareDocSignature);
            linkSignatureTypes(dom, host, entry);
            if (!entry.image) return dom;
            const body = document.createElement("div");
            body.append(dom, hoverImage(entry.image, onResize));
            return body;
          }}
        />
      )}
      {host === "window" && findOpen && (
        <DocFindBar
          query={query}
          onChange={setQuery}
          count={matchCount}
          active={activeMatch}
          inputRef={findInputRef}
          onNext={() => goToMatch(1)}
          onPrevious={() => goToMatch(-1)}
          onClose={closeFind}
        />
      )}
      <div className={styles.docToolbar}>
        {host !== "popup" && (
          <>
            <IconButton
              icon="arrow-left"
              size="small"
              title="Back"
              shortcut="←"
              disabled={atStart}
              onClick={() => docStep(host, -1)}
            />
            <IconButton
              icon="arrow-right"
              size="small"
              title="Forward"
              shortcut="→"
              disabled={atEnd}
              onClick={() => docStep(host, 1)}
            />
            {!importStatement && <span className={styles.spacer} />}
          </>
        )}
        {importStatement && (
          <span className={styles.docImport}>
            <code className={selectableText} title={importStatement}>
              {importStatement}
            </code>
            <IconButton
              icon="copy"
              size="small"
              title="Copy Import Statement"
              onClick={() => void writeClipboardText(importStatement)}
            />
          </span>
        )}
        {entry?.source && (
          <IconButton
            icon="edit"
            size="small"
            title="Edit Source"
            shortcut={shortcutLabel("view.jumpToSource", "F4")}
            onClick={() => void editDocSource(host)}
          />
        )}
        {host !== "popup" && externalUrl && (
          <IconButton icon="web" size="small" title="External Documentation" onClick={openExternal} />
        )}
        {host === "window" && (
          <>
            <IconButton
              icon="search"
              size="small"
              title={tx("Find in Documentation")}
              shortcut={shortcutLabel("find.inFile") || undefined}
              onClick={openFind}
            />
            <IconButton
              icon="pin"
              size="small"
              title="Keep This Documentation"
              pressed={pinned}
              onClick={() => setDocWindowPinned(!pinned)}
            />
            <IconButton
              icon="rerun-automatically"
              size="small"
              title="Auto-Update"
              pressed={autoUpdate}
              onClick={() => updateDocumentationSettings({ autoUpdate: !autoUpdate })}
            />
          </>
        )}
        {host === "popup" ? (
          <>
            <IconButton
              ref={moreButton}
              icon="more-horizontal"
              size="small"
              title="More Actions"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            />
            <Menu
              open={moreOpen}
              onClose={() => setMoreOpen(false)}
              anchor={moreButton}
              placement="bottom-end"
              aria-label={tx("More Actions")}
              items={[
                {
                  label: "Show in Documentation Tool Window",
                  icon: "open-in-tool-window",
                  shortcut: shortcutLabel("code.quickDocumentation") || undefined,
                  run: () => moveDocPopupToWindow(host),
                },
                ...(externalUrl ? [{ label: "External Documentation", icon: "web", run: openExternal }] : []),
                {
                  label: "Open quick documentation in popup",
                  checked: openInPopup,
                  keepOpen: true,
                  run: () => updateDocumentationSettings({ openInPopup: !openInPopup }),
                },
                { kind: "separator" },
                {
                  label: "Back",
                  icon: "arrow-left",
                  shortcut: "←",
                  disabled: atStart,
                  run: () => docStep(host, -1),
                },
                {
                  label: "Forward",
                  icon: "arrow-right",
                  shortcut: "→",
                  disabled: atEnd,
                  run: () => docStep(host, 1),
                },
              ]}
            />
          </>
        ) : host !== "window" ? (
          <IconButton
            icon="open-in-tool-window"
            size="small"
            title="Show in Documentation Tool Window"
            onClick={() => moveDocPopupToWindow(host)}
          />
        ) : null}
      </div>
    </div>
  );
}

function HoverDocView({ doc, onResize }: { doc: HoverDoc; onResize?: () => void }) {
  return <DocView host={doc} history={useStore(doc)} themeClasses="" onResize={onResize} />;
}

/** Mounts a hover's documentation into its CodeMirror tooltip; returns its unmount. */
export function mountHoverDoc(el: HTMLElement, doc: HoverDoc, onResize?: () => void): () => void {
  const root = createRoot(el);
  // Render before returning: CodeMirror measures the tooltip right after `create()`, so a popup
  // that is still empty at that point is placed a second time when the text arrives.
  flushSync(() => root.render(<HoverDocView doc={doc} onResize={onResize} />));
  return () => queueMicrotask(() => root.unmount());
}
