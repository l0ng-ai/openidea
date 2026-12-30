/**
 * The bar above a file with pending hunks: moving between them and between files, and whole-file
 * answers. While other files wait, a file without any has the way to the next one there.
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
import { Button, IconButton, showContextMenu, tooltipAttrs } from "@/ui";
import { reviewField } from "./hunks";
import { keepInEditor } from "./keep";
import { goToChange, goToFile } from "./navigation";
import { queuedFile, queueFiles, queuePath, useReview } from "./store";
import { undoInEditor } from "./undo";
import styles from "./Panel.module.css";

interface State {
  /** 0-based, the hunk under the caret or the nearest one below. */
  current: number;
  hunks: number;
  working: boolean;
  pending: boolean;
}

const stateOf = (view: EditorView): State => {
  const { current, hunks, controls } = view.state.field(reviewField);
  return { current, hunks: hunks.length, ...controls };
};

const BUSY = "An agent is working in this project: stop it to undo its changes";

/** Below this width of the bar Undo File moves to its menu too (as `Panel.module.css` hides it). */
const MEDIUM = 480;

function Bar({ view, ctx, store }: { view: EditorView; ctx: EditorDocContext; store: StoreApi<State> }) {
  const tx = useTx();
  const { current, hunks, working, pending } = useStore(store);
  const files = useReview((s) => s.files);
  const paths = queueFiles(files);
  const file = paths.indexOf(queuePath(ctx.path));
  const bar = useRef<HTMLDivElement>(null);
  const editor = { view, ctx };
  if (!hunks) {
    // Its own changes are about to be drawn, or the file is too large for them.
    const late = !!queuedFile(ctx.path, files)?.hunks;
    return (
      <div className={styles.bar} role="toolbar" aria-label={tx("Agent changes")} data-agent-review-bar>
        <div className={clsx(styles.row, late && styles.late)}>
          {/* At the start, where the full bar that may take its place has only moves: a second
              click must not land on Undo or Keep. */}
          <Button
            size="small"
            {...tooltipAttrs(tx("Next File with Agent Changes"), shortcutLabel("agents.review.nextFile"))}
            onClick={() => void goToFile(1, editor)}
          >
            Next File
          </Button>
          <span className={styles.waiting}>
            {paths.length === 1
              ? tx`${paths.length} file with agent changes`
              : tx`${paths.length} files with agent changes`}
          </span>
        </div>
      </div>
    );
  }
  const keepKey = shortcutLabel("agents.review.keepFile");
  const undoBlocked = working ? tx(BUSY) : undefined;
  const keepFile = () => void (pending || keepInEditor(view, ctx));
  const undoFile = () => void (pending || undoInEditor(view, ctx));
  const undoAll = () => void executeAction("agents.review.undoAll");
  const keepAll = () => void executeAction("agents.review.keepAll");
  const more = (button: HTMLElement) => {
    const { left, bottom } = button.getBoundingClientRect();
    const narrow = (bar.current?.getBoundingClientRect().width ?? 0) < MEDIUM;
    showContextMenu({ x: left, y: bottom }, [
      ...(narrow ? [{ label: "Undo File", disabled: working || pending, run: undoFile }] : []),
      { label: "Undo All", disabled: working, run: undoAll },
      { label: "Keep All", run: keepAll },
    ]);
  };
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
        {step("chevron-left", "Previous File with Agent Changes", () => void goToFile(-1, editor), paths.length < 2)}
        <span className={styles.count}>
          {counter(
            paths.length === 1 ? tx`${file + 1} of ${paths.length} File` : tx`${file + 1} of ${paths.length} Files`,
            paths.length,
            file + 1,
          )}
        </span>
        {step("chevron-right", "Next File with Agent Changes", () => void goToFile(1, editor), paths.length < 2)}
        <span className={styles.spacer} />
        <Button
          variant="ghost"
          size="small"
          className={styles.all}
          aria-disabled={working || undefined}
          {...tooltipAttrs(undoBlocked)}
          onClick={undoAll}
        >
          Undo All
        </Button>
        <Button variant="ghost" size="small" className={styles.all} onClick={keepAll}>
          Keep All
        </Button>
        <Button
          variant="ghost"
          size="small"
          className={styles.undoFile}
          aria-disabled={working || pending || undefined}
          {...tooltipAttrs(undoBlocked)}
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
    const store = createStore<State>(() => stateOf(view));
    const root = createRoot(dom);
    root.render(<Bar view={view} ctx={ctx} store={store} />);
    return {
      dom,
      top: true,
      update: (u) => {
        if (u.startState.field(reviewField) !== u.state.field(reviewField)) store.setState(stateOf(u.view));
      },
      destroy: () => queueMicrotask(() => root.unmount()),
    };
  };
  // First among the top panels.
  return Prec.highest(showPanel.from(reviewField, (s) => (s.hunks.length || s.controls.elsewhere ? create : null)));
}
