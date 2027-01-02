/** Popup of a coverage stripe: how often the line ran, and the way to the next line covered differently. */
import { useEffect, useMemo } from "react";
import type { VirtualElement } from "@floating-ui/react-dom";
import type { EditorView } from "@codemirror/view";
import { useEditorRegistry } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { IconButton, Popup } from "@/ui";
import { adjacentCoverageMark, closeCoveragePopup, coverageMarkAt, stepCoverageMark, useCoveragePopup } from "./gutter";
import type { LineState } from "./model";
import styles from "./Coverage.module.css";

const NEXT: Record<LineState, string> = {
  covered: "Next Fully Covered",
  partial: "Next Partially Covered",
  uncovered: "Next Uncovered",
};
const PREVIOUS: Record<LineState, string> = {
  covered: "Previous Fully Covered",
  partial: "Previous Partially Covered",
  uncovered: "Previous Uncovered",
};

function lineAnchor(view: EditorView, pos: number): VirtualElement {
  return {
    contextElement: view.contentDOM,
    getBoundingClientRect: () => {
      const visible = view.scrollDOM.getBoundingClientRect();
      const lane = view.dom.querySelector(".cm-openidea-lane")?.getBoundingClientRect();
      const block = view.lineBlockAt(Math.min(pos, view.state.doc.length));
      const clampY = (y: number) => Math.min(visible.bottom, Math.max(visible.top, y));
      const top = clampY(view.documentTop + block.top);
      return new DOMRect(lane?.right ?? visible.left, top, 0, clampY(view.documentTop + block.bottom) - top);
    },
  };
}

export function CoveragePopup() {
  const target = useCoveragePopup((s) => s.target);
  const anchor = useMemo(() => target && lineAnchor(target.view, target.pos), [target]);
  // A tab switched from the keyboard only detaches its editor.
  useEffect(
    () =>
      useEditorRegistry.subscribe(({ editors }, prev) => {
        const removed = [...prev.editors].some((e) => e.view === target?.view && !editors.has(e));
        if (removed) closeCoveragePopup();
      }),
    [target],
  );
  const mark = target && coverageMarkAt(target.view.state, target.pos);
  if (!target || !mark) return null;
  const { view, pos } = target;
  const previous = adjacentCoverageMark(view.state, -1, pos);
  const next = adjacentCoverageMark(view.state, 1, pos);
  return (
    <Popup
      open
      anchor={anchor}
      offset={2}
      onClose={(reason) => {
        closeCoveragePopup();
        if (reason === "escape") view.focus();
      }}
      aria-label={tx("Coverage")}
      className={styles.linePopup}
    >
      <IconButton
        icon="arrow-up"
        title={previous ? PREVIOUS[previous.state] : "Previous Coverage Mark"}
        shortcut={shortcutLabel("coverage.previousMark")}
        size="small"
        disabled={!previous}
        onClick={() => stepCoverageMark(view, -1)}
      />
      <IconButton
        icon="arrow-down"
        title={next ? NEXT[next.state] : "Next Coverage Mark"}
        shortcut={shortcutLabel("coverage.nextMark")}
        size="small"
        disabled={!next}
        data-autofocus
        onClick={() => stepCoverageMark(view, 1)}
      />
      <span className={styles.lineTitle}>{mark.title}</span>
    </Popup>
  );
}
