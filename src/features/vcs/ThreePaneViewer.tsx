import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { IconButton, isPopupOpen } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { focusedDiffNavigator, setFocusedDiffNavigator, type DiffNavigator } from "./diffNavigator";
import { compareThreeTexts, ThreePaneDiff, type ThreePanes } from "./ThreePaneDiff";
import styles from "./DiffEditor.module.css";

type Model = ReturnType<typeof compareThreeTexts>;

/** Moves the middle pane, and the pane the change compares it with, to change `index`. */
function revealThreePaneChange(views: ThreePanes<EditorView>, model: Model, index: number, focus: boolean) {
  const change = model.changes[index];
  if (!change) return;
  const { pair, chunk } = change;
  const offset = (pane: 0 | 1 | 2) => model.ranges?.[pane].from ?? 0;
  const at = (view: EditorView, pos: number) => {
    const head = Math.min(view.state.doc.length, pos);
    view.dispatch({ selection: { anchor: head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
  };
  if (pair === 0) at(views[0], offset(0) + chunk.fromA);
  else at(views[2], offset(2) + chunk.fromB);
  at(views[1], offset(1) + (pair === 0 ? chunk.fromB : chunk.fromA));
  if (focus) views[1].focus();
}

/**
 * A read-only three-pane comparison with a toolbar: Previous / Next Difference (F7 / ⇧F7),
 * the count, and Select Opposite Diff Pane. Opens scrolled to the first difference.
 */
export function ThreePaneViewer({
  path,
  labels,
  model,
  onClose,
}: {
  path: string;
  labels: ThreePanes<string>;
  model: Model | null;
  onClose?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const views = useRef<ThreePanes<EditorView> | null>(null);
  const [selected, setSelected] = useState(-1);
  const changes = model?.changes ?? [];

  const reveal = useCallback(
    (index: number, focus = true) => {
      if (!views.current || !model) return;
      revealThreePaneChange(views.current, model, index, focus);
      setSelected(index);
    },
    [model],
  );
  const onEditors = useCallback(
    (next: ThreePanes<EditorView> | null) => {
      views.current = next;
      setSelected(-1);
      // Scrolled there without taking focus: the log's preview keeps it in the file list.
      if (next && model?.changes.length) reveal(0, false);
    },
    [model, reveal],
  );
  const step = (dir: 1 | -1) => {
    const index = selected < 0 && dir === -1 ? changes.length - 1 : selected + dir;
    if (index >= 0 && index < changes.length) reveal(index);
  };

  // When a neighbouring tab closes the editor area focuses this tab's host.
  const shown = usePaneShown();
  useLayoutEffect(() => {
    const viewer = root.current;
    const host = shown && onClose && viewer?.closest<HTMLElement>("[data-editor-focus]");
    if (!host || !viewer) return;
    const forward = () => {
      if (views.current) views.current[1].focus();
      else viewer.focus({ preventScroll: true });
    };
    host.addEventListener("focus", forward);
    if (document.activeElement === host) forward();
    return () => host.removeEventListener("focus", forward);
  }, [shown, onClose]);

  const navigator = useRef<DiffNavigator>({
    next: () => {},
    prev: () => {},
    file: () => {},
    jumpToSource: () => {},
    showSettings: () => {},
    applyChange: () => false,
    focusOpposite: () => false,
    close: () => false,
    swapSides: () => false,
    showInExternalTool: () => false,
  });
  useEffect(() => {
    const nav = navigator.current;
    nav.next = () => step(1);
    nav.prev = () => step(-1);
    nav.close = () => {
      onClose?.();
      return !!onClose;
    };
    nav.focusOpposite = () => {
      const panes = views.current;
      if (!panes) return false;
      const at = panes.findIndex((view) => view.hasFocus);
      panes[(at + 1) % panes.length]?.focus();
      return true;
    };
  });
  const clearFocus = () => {
    if (focusedDiffNavigator() !== navigator.current) return;
    setFocusedDiffNavigator(null);
    setContext("diffEditorFocus", false);
  };
  useEffect(() => clearFocus, []);

  return (
    <div
      ref={root}
      className={styles.root}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          !e.defaultPrevented &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing &&
          !isPopupOpen() &&
          navigator.current.close()
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onFocusCapture={() => {
        setFocusedDiffNavigator(navigator.current);
        setContext("diffEditorFocus", true);
      }}
      onBlurCapture={(event) => {
        if (!root.current?.contains(event.relatedTarget as Node | null)) clearFocus();
      }}
    >
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Diff")}>
        <IconButton
          icon="arrow-up"
          title="Previous Difference"
          shortcut={shortcutLabel("diff.prevDifference")}
          size="small"
          disabled={changes.length === 0}
          onClick={() => step(-1)}
        />
        <IconButton
          icon="arrow-down"
          title="Next Difference"
          shortcut={shortcutLabel("diff.nextDifference")}
          size="small"
          disabled={changes.length === 0}
          onClick={() => step(1)}
        />
        <span className={styles.count} role="status">
          {!model
            ? tx("Loading…")
            : model.binary
              ? null
              : changes.length === 0
                ? tx("No differences")
                : selected >= 0
                  ? tx`${selected + 1} of ${changes.length} differences`
                  : changes.length === 1
                    ? tx`${changes.length} difference`
                    : tx`${changes.length} differences`}
        </span>
      </div>
      <ThreePaneDiff path={path} labels={labels} model={model} onEditors={onEditors} />
    </div>
  );
}
