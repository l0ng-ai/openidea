/** ⌘F in the terminal: search the scrollback (xterm addon-search) with Match Case / Words / Regex. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { IconButton, SearchField } from "@/ui";
import {
  ACTIVE_SEARCH_DECORATION_CLASS,
  type TerminalSearchOptions,
  type TerminalSearchResult,
  type TerminalSession,
} from "./session";
import { activeSession } from "./store";
import styles from "./Terminal.module.css";
import { formatBinding, hasPrimaryModifier } from "@/platform/keymap";
import { tx } from "@/platform/i18n";

export const useTerminalFind = create<{
  open: boolean;
  seq: number;
  query: string;
  options: TerminalSearchOptions;
  /** The terminal editor tab's session the bar searches; null: the tool window's active session. */
  target: TerminalSession | null;
}>(() => ({
  open: false,
  seq: 0,
  query: "",
  options: { caseSensitive: false, regex: false, wholeWord: false },
  target: null,
}));

/** The session the find bar searches. */
function findSession(): TerminalSession | undefined {
  return useTerminalFind.getState().target ?? activeSession();
}

/**
 * Opens (or refocuses) the find bar, seeding it with the terminal selection: over the tool window's
 * active session, or over `target`, the session of a terminal editor tab.
 */
export function openTerminalFind(target: TerminalSession | null = null) {
  // While open, a selection placed by SearchAddon is the current match: keep the query.
  // A fresh user selection in the terminal still seeds the find bar.
  const session = target ?? activeSession();
  const { open, target: previous } = useTerminalFind.getState();
  const reopen = open && previous === target;
  if (open && !reopen) findSession()?.clearSearch();
  const selection = session && (!reopen || !session.isSearchSelection) ? session.term.getSelection().trim() : "";
  useTerminalFind.setState((s) => ({
    open: true,
    seq: s.seq + 1,
    target,
    query: selection && !selection.includes("\n") ? selection : s.query,
  }));
}

export function closeTerminalFind() {
  if (!useTerminalFind.getState().open) return;
  const session = findSession();
  useTerminalFind.setState({ open: false, target: null });
  session?.clearSearch();
  session?.focus();
}

/** "3/12", "999+" style counter text. */
export function matchCounter(r: TerminalSearchResult | null, query: string): string {
  if (!query || !r) return "";
  if (r.count === 0) return "0 results";
  return r.index >= 0 ? `${r.index + 1}/${r.count}` : `${r.count}+`;
}

/** The last open request the find bar took focus for. */
let focusedSeq = 0;
const SEARCH_DELAY_MS = 150;

/**
 * The find bar over the tool window's active session, or with `session` over a terminal editor
 * tab's own session; only the bar of the session the find was opened for shows.
 */
export function TerminalFindBar({
  sessionKey,
  session: own,
}: {
  sessionKey: string | null;
  session?: TerminalSession;
}) {
  const { seq, query, options } = useTerminalFind();
  const open = useTerminalFind((s) => s.open && s.target === (own ?? null));
  const current = () => own ?? activeSession();
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<number | null>(null);
  const [result, setResult] = useState<TerminalSearchResult | null>(null);

  // Only an open request focuses the field: the bar also re-mounts when another
  // tab group becomes active, and must not take focus from its terminal then.
  useEffect(() => {
    if (!open || seq === focusedSeq) return;
    focusedSeq = seq;
    input.current?.focus();
    input.current?.select();
  }, [open, seq]);

  // Each decorated search scans the scrollback and rebuilds up to 2,000 highlights.
  useEffect(() => {
    if (!open) return;
    const session = current();
    if (!session) return;
    const off = session.onSearchResults(setResult);
    if (query) {
      pending.current = window.setTimeout(() => {
        pending.current = null;
        session.find(query, options, "next", true);
      }, SEARCH_DELAY_MS);
    } else {
      session.clearSearch();
    }
    return () => {
      off();
      if (pending.current !== null) {
        window.clearTimeout(pending.current);
        pending.current = null;
      } else if (query) {
        session.clearSearch();
      }
    };
  }, [open, query, options, sessionKey]);

  // Measure against the bar's default upper-right position, even when it has moved.
  useLayoutEffect(() => {
    if (!open) return;
    const element = bar.current;
    const output = element?.parentElement;
    const session = current();
    if (!element || !output || !session) return;
    let frame = 0;
    const update = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const match = session.isSearchSelection
          ? session.term.element?.querySelector(`.${ACTIVE_SEARCH_DECORATION_CLASS}`)?.getBoundingClientRect()
          : undefined;
        if (!match?.width) {
          element.removeAttribute("data-match-covered");
          return;
        }
        const top = output.getBoundingClientRect().top;
        const { left, right, height } = element.getBoundingClientRect();
        element.toggleAttribute(
          "data-match-covered",
          match.bottom > top && match.top < top + height && match.right > left && match.left < right,
        );
      });
    };
    const render = session.term.onRender(update);
    const observer = new ResizeObserver(update);
    observer.observe(output);
    observer.observe(element);
    update();
    return () => {
      render.dispose();
      observer.disconnect();
      cancelAnimationFrame(frame);
      element.removeAttribute("data-match-covered");
    };
  }, [open, sessionKey]);

  if (!open) return null;

  const find = (direction: "next" | "previous") => {
    if (pending.current !== null) window.clearTimeout(pending.current);
    pending.current = null;
    current()?.find(query, options, direction);
  };
  const toggle = (k: keyof TerminalSearchOptions) =>
    useTerminalFind.setState((s) => ({ options: { ...s.options, [k]: !s.options[k] } }));
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeTerminalFind();
    } else if (e.key === "Enter") {
      if ((e.target as Element).closest("button")) return;
      e.preventDefault();
      find(e.shiftKey ? "previous" : "next");
    } else if (e.key === "F3" || (hasPrimaryModifier(e) && e.key.toLowerCase() === "g")) {
      e.preventDefault();
      find(e.shiftKey ? "previous" : "next");
    } else if (e.altKey && !e.metaKey && !e.ctrlKey) {
      const k =
        e.code === "KeyC" ? "caseSensitive" : e.code === "KeyW" ? "wholeWord" : e.code === "KeyX" ? "regex" : null;
      if (k) {
        e.preventDefault();
        toggle(k);
      }
    }
  };
  const counter = matchCounter(result, query);
  const none = !!query && result?.count === 0;

  return (
    <div
      ref={bar}
      className={styles.find}
      role="search"
      aria-label={tx("Find in terminal")}
      data-terminal-find=""
      onKeyDown={onKeyDown}
    >
      <SearchField
        ref={input}
        className={styles.findField}
        value={query}
        onChange={(q) => {
          setResult(null);
          useTerminalFind.setState({ query: q });
        }}
        placeholder="Find in terminal"
        aria-label="Find in terminal"
        invalid={none}
      />
      <div className={styles.findControls}>
        <div className={styles.findOptions}>
          <IconButton
            icon="case"
            title="Match Case"
            shortcut={formatBinding("Alt+C")}
            pressed={options.caseSensitive}
            size="small"
            onClick={() => toggle("caseSensitive")}
          />
          <IconButton
            icon="word"
            title="Words"
            shortcut={formatBinding("Alt+W")}
            pressed={options.wholeWord}
            size="small"
            onClick={() => toggle("wholeWord")}
          />
          <IconButton
            icon="regex"
            title="Regex"
            shortcut={formatBinding("Alt+X")}
            pressed={options.regex}
            size="small"
            onClick={() => toggle("regex")}
          />
        </div>
        <div className={styles.findActions}>
          <span className={clsx(styles.findCount, none && styles.findCountNone)} aria-live="polite">
            {counter}
          </span>
          <IconButton
            icon="arrow-up"
            title="Previous Occurrence"
            shortcut={formatBinding("Shift+Enter")}
            size="small"
            disabled={!query || !result?.count}
            onClick={() => find("previous")}
          />
          <IconButton
            icon="arrow-down"
            title="Next Occurrence"
            shortcut="↵"
            size="small"
            disabled={!query || !result?.count}
            onClick={() => find("next")}
          />
        </div>
        <IconButton
          className={styles.findClose}
          icon="close"
          title="Close"
          shortcut="⎋"
          size="small"
          onClick={closeTerminalFind}
        />
      </div>
    </div>
  );
}
