import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTabs } from "@/editor/core/controller";
import { useContextKeys } from "@/platform/context";
import {
  bindingsFor,
  isFindStroke,
  keyboardDispatchSuspended,
  normalizeBinding,
  registerKeyClaim,
  strokeOf,
} from "@/platform/keymap";
import { MAX_COUNT } from "@/editor/core/cm/find";
import { ConsoleFindBar } from "@/ui/ConsoleFindBar";
import { DEFAULT_FIND_OPTIONS, type FindOptions } from "@/ui/consoleFind";
import {
  PREVIEW_FIND_HIGHLIGHT,
  PREVIEW_FIND_CURRENT_HIGHLIGHT,
  findIndexedMatches,
  invalidatePreviewIndex,
  openDetailsContaining,
  previewSelectionOf,
  revealPreviewRange,
  usePreviewHighlights,
} from "./highlight";

export function PreviewFind({
  root,
  shown,
  previewOnly,
  onCloseFocus,
}: {
  root: RefObject<HTMLDivElement | null>;
  shown: boolean;
  previewOnly: boolean;
  onCloseFocus?: () => void;
}) {
  const available = shown;
  const [open, setOpen] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const setPreviewHighlight = usePreviewHighlights(available && open);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<FindOptions>(DEFAULT_FIND_OPTIONS);
  const [count, setCount] = useState({ total: 0, current: 0 });
  const bar = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const focusedSeq = useRef(0);
  const ranges = useRef<AbstractRange[]>([]);
  const index = useRef(0);
  const applied = useRef<{ pane: HTMLElement; search: string; options: FindOptions } | null>(null);
  const needsReveal = useRef(false);

  const highlight = useCallback(
    (pane: HTMLElement, reveal: boolean) => {
      const current = ranges.current[index.current];
      if (current && reveal) {
        openDetailsContaining(current, pane);
        revealPreviewRange(current, pane);
      }
      setPreviewHighlight(
        PREVIEW_FIND_HIGHLIGHT,
        pane,
        ranges.current.filter((range) => range !== current),
      );
      setPreviewHighlight(PREVIEW_FIND_CURRENT_HIGHLIGHT, pane, current ? [current] : []);
      setCount({ total: ranges.current.length, current: current ? index.current + 1 : 0 });
    },
    [setPreviewHighlight],
  );

  const step = useCallback(
    (pane: HTMLElement | null, delta: number) => {
      const total = ranges.current.length;
      if (!pane || !total) return;
      needsReveal.current = false;
      index.current = (index.current + delta + total) % total;
      highlight(pane, true);
    },
    [highlight],
  );

  const close = useCallback(
    (pane: HTMLElement | null) => {
      setOpen(false);
      if (onCloseFocus) onCloseFocus();
      else pane?.focus({ preventScroll: true });
    },
    [onCloseFocus],
  );

  useEffect(() => {
    if (!available || !open || focusSeq === focusedSeq.current) return;
    focusedSeq.current = focusSeq;
    field.current?.focus();
    field.current?.select();
  }, [available, open, focusSeq]);

  useEffect(() => {
    const pane = root.current;
    if (!available || !pane) return;
    const actionFor = (event: KeyboardEvent, stroke: string | null) => {
      if (!stroke || pane.closest("[inert]") || useContextKeys.getState().popupOpen) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inFindBar = !!bar.current?.contains(target);
      const inPreview = pane.contains(target) || inFindBar;
      if (open && inPreview) {
        if (stroke === "Escape") {
          // Let nested form fields inside the surface (e.g. code language or math TeX inputs) handle Escape first.
          if (!inFindBar && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
          return "close";
        }
        if (matchesFindBinding("find.next", stroke)) return "next";
        if (matchesFindBinding("find.previous", stroke)) return "previous";
      }
      if (!inPreview && !(previewOnly && ownsPreviewPane(pane, target))) return;
      if (isFindStroke(stroke)) return "open";
      if (matchesFindBinding("find.replaceInFile", stroke)) return "ignoreReplace";
    };
    const off = registerKeyClaim((event, stroke) => {
      const action = actionFor(event, stroke);
      return !!action && action !== "ignoreReplace";
    });
    const keydown = (event: KeyboardEvent) => {
      if (keyboardDispatchSuspended() || event.defaultPrevented || event.isComposing) return;
      const action = actionFor(event, strokeOf(event));
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "ignoreReplace") return;
      if (action === "close") {
        close(pane);
      } else if (action === "open") {
        // Like Find in the editor, a single-line selection in the preview becomes the search.
        const selected = previewSelectionOf(pane)?.text;
        if (selected) setSearch(selected);
        setOpen(true);
        setFocusSeq((n) => n + 1);
      } else {
        step(pane, action === "next" ? 1 : -1);
      }
    };
    document.addEventListener("keydown", keydown, true);
    return () => {
      off();
      document.removeEventListener("keydown", keydown, true);
    };
  }, [available, close, open, previewOnly, root, step]);

  useEffect(() => {
    const pane = root.current;
    if (!open) {
      applied.current = null;
      needsReveal.current = false;
      ranges.current = [];
      index.current = 0;
      return;
    }
    if (!available || !pane) return;
    const prev = applied.current;
    const queryChanged =
      prev !== null &&
      (prev.pane !== pane ||
        prev.search !== search ||
        prev.options.caseSensitive !== options.caseSensitive ||
        prev.options.wholeWord !== options.wholeWord ||
        prev.options.regex !== options.regex);
    if (prev === null || queryChanged) {
      applied.current = { pane, search, options };
      index.current = 0;
      ranges.current = [];
      // Only a query/option change reveals the first match; returning to a hidden tab
      // or reopening the bar with the previous query preserves the reader's scroll position.
      needsReveal.current = queryChanged && !!search;
    }
    let frame = 0;
    const cancelReveal = () => {
      needsReveal.current = false;
    };
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        ranges.current = search
          ? findIndexedMatches(pane, {
              search,
              caseSensitive: options.caseSensitive,
              wholeWord: options.wholeWord,
              regexp: options.regex,
            })
          : [];
        index.current = Math.min(index.current, Math.max(0, ranges.current.length - 1));
        const reveal = needsReveal.current && ranges.current.length > 0;
        if (reveal) needsReveal.current = false;
        highlight(pane, reveal);
      });
    };
    update();
    const observer = new MutationObserver(() => {
      invalidatePreviewIndex(pane);
      update();
    });
    observer.observe(pane, { subtree: true, childList: true, characterData: true });
    const scrollGestures = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const event of scrollGestures) pane.addEventListener(event, cancelReveal, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      for (const event of scrollGestures) pane.removeEventListener(event, cancelReveal, true);
    };
  }, [available, highlight, options, open, root, search]);

  if (!available || !open) return null;
  return (
    <div ref={bar}>
      <ConsoleFindBar
        query={search}
        onChange={setSearch}
        options={options}
        onOptionsChange={setOptions}
        count={count.total}
        active={count.current - 1}
        overflow={count.total >= MAX_COUNT}
        invalid={options.regex && !!search && !validRegex(search)}
        inputRef={field}
        onNext={() => step(root.current, 1)}
        onPrevious={() => step(root.current, -1)}
        onClose={() => close(root.current)}
        label="Find in Preview"
      />
    </div>
  );
}

function validRegex(source: string) {
  try {
    new RegExp(source, "u");
    return true;
  } catch {
    return false;
  }
}

function ownsPreviewPane(host: HTMLElement, target: Node) {
  const pane = host.closest("[data-pane-id]");
  return (
    !!pane &&
    pane.getAttribute("data-pane-id") === useTabs.getState().activePane &&
    (target === document.body || pane.contains(target))
  );
}

function matchesFindBinding(action: "find.replaceInFile" | "find.next" | "find.previous", stroke: string) {
  return bindingsFor(action).some((binding) => normalizeBinding(binding) === stroke);
}
