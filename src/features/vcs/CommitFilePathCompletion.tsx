import { useId, useMemo, useState, type RefObject } from "react";
import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { fieldEcho, type TextFieldHandle } from "@/editor/TextField";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { HighlightedText, List, Popup, listNavigate } from "@/ui";
import { useRowHeight } from "@/ui/density";
import {
  applyFilePath,
  filePathQuery,
  matchFilePaths,
  type FilePathQuery,
  type FilePathSuggestion,
} from "./commitFileCompletion";
import { makeCaretAnchor } from "./CommitTrailerCompletion";
import { trailerAuthorQuery } from "./commitTrailers";
import styles from "./CommitView.module.css";

const ROW_HEIGHT = 24;
const MAX_ROWS = 8;
const LIST_PADDING = 8;

/**
 * File-name completion for the commit message field (#10539): Ctrl+Space opens the
 * included changes' relative paths at the caret, typing narrows the open list,
 * Enter/Tab inserts the path, Escape closes it. Trailer-author completion keeps
 * precedence: a caret after `Co-authored-by: ` never opens this list.
 */
export function useCommitFilePathCompletion({
  enabled,
  message,
  paths,
  field,
  fieldAnchor,
  onApplied,
}: {
  enabled: boolean;
  message: string;
  /** Relative paths of the changes the commit includes. */
  paths: readonly string[];
  field: RefObject<TextFieldHandle | null>;
  fieldAnchor: RefObject<HTMLDivElement | null>;
  onApplied: (nextMessage: string) => void;
}) {
  const listId = useId();
  const rowHeight = useRowHeight(ROW_HEIGHT);
  const [query, setQuery] = useState<(FilePathQuery & { message: string }) | null>(null);
  const [active, setActive] = useState(0);
  // Ctrl+Space opens the list; Escape or accepting closes it. Typing only ever
  // narrows an open list — a dismissed one stays closed until it is asked for again.
  const [requested, setRequested] = useState(false);

  const close = () => {
    setRequested(false);
    setQuery(null);
    setActive(0);
  };

  const activeQuery = enabled && requested && query?.message === message ? query : null;

  const suggestions = useMemo(
    () => (activeQuery ? matchFilePaths(paths, activeQuery.query) : []),
    [activeQuery, paths],
  );

  const activeIndex = suggestions.length > 0 ? Math.min(active, suggestions.length - 1) : -1;
  // A fragment typed out to a full path needs no list: Enter then starts the next line.
  const complete = activeQuery !== null && suggestions.length === 1 && suggestions[0]!.path === activeQuery.query;
  const open = activeQuery !== null && suggestions.length > 0 && !complete;

  const onChange = (text: string, view: EditorView) => {
    if (!enabled || !requested) return;
    const head = view.state.selection.main.head;
    if (trailerAuthorQuery(text, head)) return;
    const next = filePathQuery(text, head);
    setQuery(next && { ...next, message: text });
    setActive(0);
  };

  const onSelectionChange = (head: number, view: EditorView) => {
    if (!activeQuery) return;
    const text = view.state.doc.toString();
    const next = filePathQuery(text, head);
    // A caret moved away from the completed fragment closes the list.
    if (!next || next.replaceFrom !== activeQuery.replaceFrom) close();
    else {
      setQuery({ ...next, message: text });
      setActive(0);
    }
  };

  const accept = (suggestion: FilePathSuggestion | undefined) => {
    const view = field.current?.view();
    if (!view || !activeQuery || !suggestion) return;
    const current = view.state.doc.toString();
    const applied = applyFilePath(current, activeQuery, suggestion.path);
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
    if (!enabled || event.isComposing || view.composing || isImeKey(event)) return false;

    if (event.ctrlKey && !event.metaKey && !event.altKey && (event.code === "Space" || event.key === " ")) {
      // Trailer authors own the caret after a trailer prefix.
      if (trailerAuthorQuery(view.state.doc.toString(), view.state.selection.main.head)) return false;
      const next = filePathQuery(view.state.doc.toString(), view.state.selection.main.head);
      if (next) {
        event.preventDefault();
        event.stopPropagation();
        setRequested(true);
        setQuery({ ...next, message: view.state.doc.toString() });
        setActive(0);
        return true;
      }
      return false;
    }

    if (!open) return false;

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

    if ((event.key === "Enter" && !event.metaKey && !event.ctrlKey) || event.key === "Tab") {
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
          <span key={s.path}>{s.path}</span>
        ))}
      </div>
      <div className={styles.trailerListWrap} style={{ height: rows * rowHeight + LIST_PADDING }}>
        <List
          id={listId}
          items={suggestions}
          getKey={(s) => s.path}
          activeIndex={activeIndex}
          onActiveChange={setActive}
          onActivate={(s) => accept(s)}
          focusable={false}
          hoverSelects
          rowHeight={rowHeight}
          aria-label={tx("Included files")}
          className={styles.trailerList}
          renderItem={(s, state) => (
            <span className={styles.trailerRow} title={s.path}>
              <HighlightedText
                className={styles.trailerName}
                text={s.path}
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
    activeOptionId: open ? `${listId}-${activeIndex}` : undefined,
    popup,
  };
}
