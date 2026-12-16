import { useId, useMemo, useRef, useState, type RefObject } from "react";
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { VirtualElement } from "@floating-ui/react-dom";
import { fieldEcho, type TextFieldHandle } from "@/editor/TextField";
import type { FileStatus } from "@/bindings";
import { applyFilePath, filePathQuery, matchFilePaths } from "./commitFileCompletion";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { HighlightedText, List, Popup, listNavigate } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { applyTrailerAuthor, matchTrailerAuthors, trailerAuthorQuery, type TrailerQuery } from "./commitTrailers";
import { fetchLogUsers, knownLogUsers } from "./log/logUsers";
import { useVcs } from "./store";
import styles from "./CommitView.module.css";

const ROW_HEIGHT = 24;
const MAX_ROWS = 8;
const LIST_PADDING = 8;
const ZERO_RECT = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  toJSON: () => ({}),
};

function gitRootsOf(): Array<string | null> {
  const { roots, kinds, repo, root } = useVcs.getState();
  const gitRoots = roots.filter((r) => (kinds[r] ?? "git") === "git");
  if (gitRoots.length > 0) return gitRoots;
  if (repo !== null) return [repo];
  if (root !== null) return [root];
  return [null];
}

function makeCaretAnchor(
  field: RefObject<TextFieldHandle | null>,
  pos: number,
  fallback: RefObject<HTMLDivElement | null>,
): VirtualElement {
  return {
    getBoundingClientRect: () => {
      const view = field.current?.view() ?? null;
      const coords = view?.coordsAtPos(Math.min(pos, view.state.doc.length));
      if (coords && (coords.bottom > coords.top || coords.left > 0 || coords.top > 0)) {
        const width = Math.max(1, coords.right - coords.left);
        const height = Math.max(1, coords.bottom - coords.top);
        return {
          x: coords.left,
          y: coords.top,
          width,
          height,
          top: coords.top,
          right: coords.left + width,
          bottom: coords.top + height,
          left: coords.left,
          toJSON: () => ({}),
        };
      }
      return fallback.current?.getBoundingClientRect() ?? ZERO_RECT;
    },
  };
}

type CompletionQuery = TrailerQuery & { message: string; kind: "author" | "explicit" | "automatic" };
type Suggestion = { label: string; match: number[] };

export function useCommitMessageCompletion({
  trailers,
  files,
  message,
  field,
  fieldAnchor,
  onApplied,
}: {
  trailers: boolean;
  files: readonly FileStatus[];
  message: string;
  field: RefObject<TextFieldHandle | null>;
  fieldAnchor: RefObject<HTMLDivElement | null>;
  onApplied: (nextMessage: string) => void;
}) {
  const listId = useId();
  const rowHeight = useRowHeight(ROW_HEIGHT);
  const [query, setQuery] = useState<CompletionQuery | null>(null);
  const [authors, setAuthors] = useState<readonly string[]>([]);
  const [active, setActive] = useState(0);
  const fetchToken = useRef(0);

  const loadAuthors = () => {
    const targets = gitRootsOf();
    const cached = targets.flatMap((r) => knownLogUsers(r));
    if (cached.length > 0) setAuthors(cached);
    const token = ++fetchToken.current;
    void Promise.all(targets.map((r) => fetchLogUsers(r))).then((lists) => {
      if (fetchToken.current !== token) return;
      setAuthors(lists.flat());
    });
  };

  const close = () => {
    setQuery(null);
    setActive(0);
  };

  const activeQuery = query?.message === message ? query : null;
  const suggestions = useMemo((): Suggestion[] => {
    if (!activeQuery) return [];
    const { kind, query: prefix } = activeQuery;
    if (kind === "author") {
      return trailers
        ? matchTrailerAuthors(authors, prefix).map(({ author, match }) => ({ label: author, match }))
        : [];
    }
    return matchFilePaths(
      files.map((file) => file.relPath),
      prefix,
      kind === "automatic",
    ).map(({ path, match }) => ({ label: path, match }));
  }, [activeQuery, authors, files, trailers]);

  const activeIndex = Math.min(active, suggestions.length - 1);
  const complete = suggestions.length === 1 && suggestions[0]!.label === activeQuery?.query.trim();
  const open = suggestions.length > 0 && !complete;

  const onChange = (text: string, view: EditorView, typed: boolean) => {
    const { head, empty } = view.state.selection.main;
    if (!empty || view.composing) return close();
    const author = trailers && trailerAuthorQuery(text, head);
    if (author) {
      setQuery({ ...author, kind: "author", message: text });
      setActive(0);
      loadAuthors();
      return;
    }
    const next = filePathQuery(text, head);
    if (!next) return close();
    if (activeQuery?.kind === "explicit" && next.replaceFrom === activeQuery.replaceFrom) {
      setQuery({ ...next, kind: "explicit", message: text });
      setActive(0);
    } else if (typed && next.query.length >= 5 && /[\p{L}\p{N}_]$/u.test(next.query)) {
      // Like IDEA, automatic filename suggestions leave Enter free to start a new line.
      setQuery({ ...next, kind: "automatic", message: text });
      setActive(-1);
    } else close();
  };

  const onSelectionChange = (head: number, view: EditorView) => {
    if (!activeQuery) return;
    if (activeQuery.kind !== "author" || !view.state.selection.main.empty) return close();
    const text = view.state.doc.toString();
    const next = trailerAuthorQuery(text, head);
    setQuery(next && { ...next, kind: "author", message: text });
    if (!next) setActive(0);
  };

  const accept = (suggestion: Suggestion | undefined) => {
    const view = field.current?.view();
    if (!view || !activeQuery || !suggestion) return;
    const current = view.state.doc.toString();
    const apply = activeQuery.kind === "author" ? applyTrailerAuthor : applyFilePath;
    const applied = apply(current, activeQuery, suggestion.label);
    view.dispatch({
      changes: { from: activeQuery.replaceFrom, to: activeQuery.replaceTo, insert: applied.insert },
      selection: EditorSelection.cursor(applied.caret),
      annotations: [fieldEcho.of(true), isolateHistory.of("full")],
    });
    onApplied(applied.text);
    close();
    view.focus();
  };

  const onKeyDownFirst = (event: KeyboardEvent, view: EditorView): boolean => {
    if (event.isComposing || view.composing || isImeKey(event)) return false;

    if (event.ctrlKey && !event.metaKey && !event.altKey && (event.code === "Space" || event.key === " ")) {
      const { head, empty } = view.state.selection.main;
      if (!empty) return false;
      const text = view.state.doc.toString();
      const author = trailers && trailerAuthorQuery(text, head);
      const next = author || filePathQuery(text, head);
      if (!next || (!author && !files.length)) return false;
      event.preventDefault();
      event.stopPropagation();
      setQuery({ ...next, kind: author ? "author" : "explicit", message: text });
      setActive(0);
      if (author) loadAuthors();
      return true;
    }

    if (!open || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;

    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "PageDown" ||
      event.key === "PageUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      const next = listNavigate(event.key, {
        items: suggestions,
        active: activeIndex,
        wrap: true,
        pageSize: MAX_ROWS,
      });
      if (next !== null) {
        event.preventDefault();
        event.stopPropagation();
        setActive(next);
        return true;
      }
    }

    if (activeIndex >= 0 && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      event.stopPropagation();
      accept(suggestions[activeIndex]);
      return true;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return true;
    }

    return false;
  };

  const anchor = open && activeQuery ? makeCaretAnchor(field, activeQuery.replaceFrom, fieldAnchor) : null;
  const rows = Math.min(MAX_ROWS, Math.max(1, suggestions.length));

  const popup = (
    <Popup
      open={open}
      anchor={anchor}
      onClose={close}
      placement="bottom-start"
      offset={4}
      autoFocus={false}
      restoreFocus={false}
      role="presentation"
      className={styles.trailerPopup}
    >
      <div className={styles.trailerSizer} aria-hidden>
        {suggestions.map((s) => (
          <span key={s.label}>{s.label}</span>
        ))}
      </div>
      <div className={styles.trailerListWrap} style={{ height: rows * rowHeight + LIST_PADDING }}>
        <List
          id={listId}
          items={suggestions}
          getKey={(s) => s.label}
          activeIndex={activeIndex}
          onActiveChange={setActive}
          onActivate={(s) => accept(s)}
          focusable={false}
          hoverSelects
          rowHeight={rowHeight}
          aria-label={activeQuery?.kind === "author" ? tx("Commit authors") : tx("Included files")}
          className={styles.trailerList}
          renderItem={(s, state) => (
            <span className={styles.trailerRow} title={s.label}>
              <HighlightedText
                className={styles.trailerName}
                text={s.label}
                indices={s.match}
                tone={state.active ? "accent" : "strong"}
              />
            </span>
          )}
        />
      </div>
    </Popup>
  );

  return {
    onChange,
    onSelectionChange,
    onKeyDownFirst,
    onBlur: close,
    listboxId: open ? listId : undefined,
    activeOptionId: open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined,
    popup,
  };
}
