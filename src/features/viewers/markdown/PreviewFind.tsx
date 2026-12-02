import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTabs } from "@/editor/core/controller";
import { useContextKeys } from "@/platform/context";
import {
  bindingsFor,
  keyboardDispatchSuspended,
  normalizeBinding,
  registerKeyClaim,
  strokeOf,
} from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { IconButton, SearchField } from "@/ui";
import {
  PREVIEW_FIND_HIGHLIGHT,
  PREVIEW_FIND_CURRENT_HIGHLIGHT,
  findMatchesInNode,
  openDetailsContaining,
  revealPreviewRange,
  setPreviewHighlight,
} from "./highlight";
import styles from "./Markdown.module.css";

export function PreviewFind({
  root,
  shown,
  native,
  previewOnly,
  request = 0,
}: {
  root: RefObject<HTMLDivElement | null>;
  shown: boolean;
  native: boolean;
  previewOnly: boolean;
  request?: number;
}) {
  const available = shown && (native || previewOnly);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [count, setCount] = useState({ total: 0, current: 0 });
  const bar = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const ranges = useRef<Range[]>([]);
  const index = useRef(0);
  const received = useRef(0);

  const highlight = useCallback((pane: HTMLElement, reveal: boolean) => {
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
  }, []);

  const step = useCallback(
    (pane: HTMLElement | null, delta: number) => {
      const total = ranges.current.length;
      if (!pane || !total) return;
      index.current = (index.current + delta + total) % total;
      highlight(pane, true);
    },
    [highlight],
  );

  const close = useCallback((pane: HTMLElement | null) => {
    setOpen(false);
    pane?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (available && open) {
      field.current?.focus();
      field.current?.select();
    }
  }, [available, open, request]);

  useEffect(() => {
    if (!available || request === received.current) return;
    const frame = requestAnimationFrame(() => {
      received.current = request;
      setOpen(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [request, available]);

  useEffect(() => {
    const pane = root.current;
    if (!available || !pane) return;
    const actionFor = (event: KeyboardEvent, stroke: string | null) => {
      if (!stroke || pane.closest("[inert]") || useContextKeys.getState().popupOpen) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inPreview = pane.contains(target) || bar.current?.contains(target);
      if (open && (native || inPreview)) {
        if (stroke === "Escape") return "close";
        if (matchesFindBinding("find.next", stroke)) return "next";
        if (matchesFindBinding("find.previous", stroke)) return "previous";
      }
      if (matchesFindBinding("find.inFile", stroke) && (native || inPreview || ownsPreviewPane(pane, target)))
        return "open";
    };
    const off = native ? undefined : registerKeyClaim((event, stroke) => !!actionFor(event, stroke));
    const keydown = (event: KeyboardEvent) => {
      if (keyboardDispatchSuspended() || event.defaultPrevented || event.isComposing) return;
      const action = actionFor(event, strokeOf(event));
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "close") {
        close(pane);
      } else if (action === "open") {
        setOpen(true);
        field.current?.focus();
        field.current?.select();
      } else {
        step(pane, action === "next" ? 1 : -1);
      }
    };
    document.addEventListener("keydown", keydown, true);
    return () => {
      off?.();
      document.removeEventListener("keydown", keydown, true);
    };
  }, [available, close, native, open, root, step]);

  useEffect(() => {
    const pane = root.current;
    if (!available || !open || !pane) return;
    index.current = 0;
    ranges.current = [];
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const hadMatches = ranges.current.length > 0;
        ranges.current = search
          ? findMatchesInNode(pane, { search, caseSensitive: matchCase, wholeWord: false, regexp: false })
          : [];
        index.current = Math.min(index.current, Math.max(0, ranges.current.length - 1));
        highlight(pane, !hadMatches);
      });
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(pane, { subtree: true, childList: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      setPreviewHighlight(PREVIEW_FIND_HIGHLIGHT, pane, []);
      setPreviewHighlight(PREVIEW_FIND_CURRENT_HIGHLIGHT, pane, []);
    };
  }, [available, highlight, matchCase, open, root, search]);

  if (!available || !open) return null;
  return (
    <div ref={bar} className={styles.previewFind} role="search" aria-label={tx("Find in Preview")}>
      <SearchField
        ref={field}
        value={search}
        onChange={setSearch}
        placeholder={tx("Find in Preview")}
        aria-label={tx("Find in Preview")}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          step(root.current, event.shiftKey ? -1 : 1);
        }}
        toggles={[{ id: "case", icon: "case", title: tx("Match Case"), pressed: matchCase, onToggle: setMatchCase }]}
      />
      <span role="status">{search ? `${count.current}/${count.total}` : ""}</span>
      <IconButton
        icon="chevron-up"
        title="Previous Occurrence"
        disabled={!count.total}
        onClick={() => step(root.current, -1)}
      />
      <IconButton
        icon="chevron-down"
        title="Next Occurrence"
        disabled={!count.total}
        onClick={() => step(root.current, 1)}
      />
      <IconButton icon="close" title="Close" onClick={() => close(root.current)} />
    </div>
  );
}

export function ownsPreviewPane(host: HTMLElement, target: Node) {
  const pane = host.closest("[data-pane-id]");
  return (
    !!pane &&
    pane.getAttribute("data-pane-id") === useTabs.getState().activePane &&
    (target === document.body || pane.contains(target))
  );
}

export function matchesFindBinding(action: "find.inFile" | "find.next" | "find.previous", stroke: string) {
  return bindingsFor(action).some((binding) => normalizeBinding(binding) === stroke);
}
