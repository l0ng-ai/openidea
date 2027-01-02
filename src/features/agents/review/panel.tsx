/**
 * The bar above a file with pending hunks: moving between them and between files, and whole-file
 * answers. While other files wait, a file without any has the moves between files and the answers
 * to the whole queue there.
 */
import { EditorView, showPanel, type Panel } from "@codemirror/view";
import { Prec, type Extension } from "@codemirror/state";
import { createRoot } from "react-dom/client";
import { useRef } from "react";
import clsx from "clsx";
import { createStore, useStore, type StoreApi } from "zustand";
import type { EditorDocContext } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { isMacHost, shortcutLabel } from "@/platform/keymap";
import { Button, IconButton, showContextMenu, tooltipAttrs, type MenuItem } from "@/ui";
import { reviewField } from "./hunks";
import { keepAll, keepInEditor } from "./keep";
import { goToChange, goToFile } from "./navigation";
import { queuedFile, queueFiles, queuePath, useReview } from "./store";
import { undoInEditor } from "./undo";
import styles from "./Panel.module.css";

interface State {
  /** 0-based, the hunk under the caret or the nearest one below. */
  current: number;
  hunks: number;
  pending: boolean;
}

const stateOf = (view: EditorView): State => {
  const { current, hunks, pending } = view.state.field(reviewField);
  return { current, hunks: hunks.length, pending };
};

/** Below this width of the bar Undo File moves to its menu too (as `Panel.module.css` hides it). */
const MEDIUM = 480;

function Bar({ view, ctx, store }: { view: EditorView; ctx: EditorDocContext; store: StoreApi<State> }) {
  const tx = useTx();
  const { current, hunks, pending } = useStore(store);
  const files = useReview((s) => s.files);
  const paths = queueFiles(files);
  const file = paths.indexOf(queuePath(ctx.path));
  const bar = useRef<HTMLDivElement>(null);
  const editor = { view, ctx };
  const step = (icon: string, label: string, run: () => void, disabled = false, action?: string) => (
    <IconButton
      icon={icon}
      size="small"
      title={label}
      shortcut={action ? shortcutLabel(action) : undefined}
      disabled={disabled}
      onClick={run}
    />
  );
  const undoAll = () => void executeAction("agents.review.undoAll");
  const fileStep = (direction: 1 | -1, disabled = false) =>
    step(
      direction > 0 ? "chevron-right" : "chevron-left",
      direction > 0 ? "Next File with Agent Changes" : "Previous File with Agent Changes",
      () => void goToFile(direction, editor),
      disabled,
      direction > 0 ? "agents.review.nextFile" : "agents.review.previousFile",
    );
  const menu = (button: HTMLElement, items: MenuItem[]) => {
    const { left, bottom } = button.getBoundingClientRect();
    showContextMenu({ x: left, y: bottom }, items);
  };
  if (!hunks) {
    // Its own changes are about to be drawn, or the file is too large for them.
    const late = !!queuedFile(ctx.path, files)?.hunks;
    // Another group's editor may be the active one, so the action can't tell what is on screen here.
    const keep = () => void keepAll(true);
    return (
      <div className={styles.bar} role="toolbar" aria-label={tx("Agent changes")} data-agent-review-bar>
        <div className={clsx(styles.row, late && styles.late)}>
          {/* At the start, where the full bar that may take its place has only moves: a second
              click must not land on Undo or Keep. */}
          {fileStep(-1)}
          <span className={styles.count}>
            {paths.length === 1 ? tx`${paths.length} file` : tx`${paths.length} files`}
          </span>
          {fileStep(1)}
          <span className={styles.spacer} />
          <Button variant="ghost" size="small" className={styles.roomy} onClick={undoAll}>
            Undo All
          </Button>
          <Button variant="ghost" size="small" className={styles.roomy} onClick={keep}>
            Keep All
          </Button>
          <span className={styles.tight}>
            <IconButton
              icon="more"
              size="small"
              title="More Agent Review Actions"
              onClick={(e) =>
                menu(e.currentTarget, [
                  { label: "Undo All", run: undoAll },
                  { label: "Keep All", run: keep },
                ])
              }
            />
          </span>
        </div>
      </div>
    );
  }
  const keepKey = shortcutLabel("agents.review.keepFile");
  const keepFile = () => void (pending || keepInEditor(view, ctx));
  const undoFile = () => void (pending || undoInEditor(view, ctx));
  const keepQueue = () => void executeAction("agents.review.keepAll");
  const more = (button: HTMLElement) => {
    const narrow = (bar.current?.getBoundingClientRect().width ?? 0) < MEDIUM;
    menu(button, [
      ...(narrow ? [{ label: "Undo File", disabled: pending, run: undoFile }] : []),
      { label: "Undo All", run: undoAll },
      { label: "Keep All", run: keepQueue },
    ]);
  };
  const counter = (long: string, of: number, at: number) => (
    <>
      <span className={styles.long}>{long}</span>
      <span className={styles.short}>
        {at}/{of}
      </span>
    </>
  );
  return (
    <div className={styles.bar} role="toolbar" aria-label={tx("Agent changes")} ref={bar} data-agent-review-bar>
      <div className={styles.row}>
        {step(
          "chevron-up",
          "Previous Agent Change",
          () => void goToChange(-1, editor),
          false,
          "agents.review.previousChange",
        )}
        <span className={styles.count}>{counter(tx`${current + 1} of ${hunks}`, hunks, current + 1)}</span>
        {step("chevron-down", "Next Agent Change", () => void goToChange(1, editor), false, "agents.review.nextChange")}
        <span className={styles.separator} />
        {fileStep(-1, paths.length < 2)}
        <span className={styles.count}>
          {counter(
            paths.length === 1 ? tx`${file + 1} of ${paths.length} File` : tx`${file + 1} of ${paths.length} Files`,
            paths.length,
            file + 1,
          )}
        </span>
        {fileStep(1, paths.length < 2)}
        <span className={styles.spacer} />
        <Button variant="ghost" size="small" className={styles.all} onClick={undoAll}>
          Undo All
        </Button>
        <Button variant="ghost" size="small" className={styles.all} onClick={keepQueue}>
          Keep All
        </Button>
        <Button
          variant="ghost"
          size="small"
          className={styles.undoFile}
          aria-disabled={pending || undefined}
          onClick={undoFile}
        >
          Undo File
        </Button>
        <Button
          variant="primary"
          size="small"
          aria-disabled={pending || undefined}
          {...tooltipAttrs(tx("Keep Agent Changes in File"), keepKey)}
          onClick={keepFile}
        >
          {tx("Keep File")}
          {keepKey && isMacHost() && <kbd className={styles.key}>{keepKey}</kbd>}
        </Button>
        <span className={styles.more}>
          <IconButton
            icon="more"
            size="small"
            title="More Agent Review Actions"
            onClick={(e) => more(e.currentTarget)}
          />
        </span>
      </div>
    </div>
  );
}

/** A panel rather than an overlay, so that it covers no code. */
export function reviewPanel(ctx: EditorDocContext): Extension {
  const create = (view: EditorView): Panel => {
    const dom = document.createElement("div");
    // Sized before React renders: the editor measures the panel as soon as it is added.
    dom.className = styles.panel!;
    // WebKit doesn't focus a button on click: a dialog it opens, and `destroy`, would not know where the focus was.
    dom.addEventListener("click", (e) => (e.target as Element).closest("button")?.focus(), true);
    const store = createStore<State>(() => stateOf(view));
    const root = createRoot(dom);
    root.render(<Bar view={view} ctx={ctx} store={store} />);
    return {
      dom,
      top: true,
      update: (u) => {
        if (u.startState.field(reviewField) !== u.state.field(reviewField)) store.setState(stateOf(u.view));
      },
      destroy: () => {
        // The answer that emptied the queue takes the button it was given with.
        const focused = dom.contains(document.activeElement);
        queueMicrotask(() => {
          root.unmount();
          if (focused && view.dom.isConnected) view.focus();
        });
      },
    };
  };
  // First among the top panels.
  return Prec.highest(showPanel.from(reviewField, (s) => (s.hunks.length || s.elsewhere ? create : null)));
}
