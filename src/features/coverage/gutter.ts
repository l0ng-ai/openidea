/**
 * Coverage stripes in the editor's change lane (as in IDEA, on top of VCS
 * markers): green covered, yellow partly covered (branches / blocks), red
 * not covered. Lines are mapped through edits until the next run.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { create } from "zustand";
import { LaneMarker, gutterLaneMarkers, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import type { FileCoverage } from "@/platform/ipc";
import { lineState, type LineState } from "./model";
import { shownFileCoverage, useCoverage } from "./store";

const COLOR: Record<LineState, string> = {
  covered: "var(--coverage-covered)",
  partial: "var(--coverage-partial)",
  uncovered: "var(--coverage-uncovered)",
};

function title(l: FileCoverage["lines"][number]): string {
  const { hits, branchesCovered: covered, branchesTotal: total } = l;
  const line = hits === 0 ? tx("Not covered") : tx`Hits: ${hits}`;
  return total > 0 ? `${line}, ${tx`${covered}/${total} branches covered`}` : line;
}

class CoverageMarker extends LaneMarker {
  constructor(
    readonly state: LineState,
    override readonly title: string,
  ) {
    super(COLOR[state], "bar", title);
  }
}

const setCoverage = StateEffect.define<FileCoverage | null>();

export function coverageMarkers(file: FileCoverage | null, doc: Text): RangeSet<CoverageMarker> {
  if (!file) return RangeSet.empty;
  const ranges = [];
  for (const l of file.lines) {
    if (l.line >= doc.lines) continue;
    ranges.push(new CoverageMarker(lineState(l), title(l)).range(doc.line(l.line + 1).from));
  }
  return RangeSet.of(ranges, true);
}

const coverageField = StateField.define<RangeSet<CoverageMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCoverage)) return coverageMarkers(e.value, tr.state.doc);
    return tr.docChanged ? value.map(tr.changes) : value;
  },
});

export interface CoverageMark {
  /** Start of the line. */
  from: number;
  state: LineState;
  title: string;
}

/** One mark per line of the document, in order: edits can move two marks onto the same line. */
function coverageMarks(state: EditorState): CoverageMark[] {
  const out: CoverageMark[] = [];
  state.field(coverageField, false)?.between(0, state.doc.length, (pos, _to, marker) => {
    const { from } = state.doc.lineAt(pos);
    if (out.at(-1)?.from !== from) out.push({ from, state: marker.state, title: marker.title });
  });
  return out;
}

export function coverageMarkAt(state: EditorState, pos: number): CoverageMark | undefined {
  const { from } = state.doc.lineAt(pos);
  return coverageMarks(state).find((m) => m.from === from);
}

/**
 * The nearest line below (`1`) or above (`-1`) whose coverage differs from that of the line at `pos`,
 * going on from the other end of the file, as IDEA's Next / Previous Coverage Mark.
 */
export function adjacentCoverageMark(state: EditorState, dir: 1 | -1, pos: number): CoverageMark | undefined {
  const { from } = state.doc.lineAt(pos);
  const marks = coverageMarks(state);
  const current = marks.find((m) => m.from === from)?.state;
  if (dir === -1) marks.reverse();
  const ahead = (m: CoverageMark) => (m.from - from) * dir > 0;
  const differs = (m: CoverageMark) => m.state !== current;
  return marks.find((m) => ahead(m) && differs(m)) ?? marks.find(differs);
}

/** The line whose coverage popup is open. */
export const useCoveragePopup = create<{ target: { view: EditorView; pos: number } | null }>(() => ({ target: null }));

export const closeCoveragePopup = () => useCoveragePopup.setState({ target: null });

/** Moves the caret to the next / previous coverage mark: from the line of the open popup, which follows, or the caret. */
export function stepCoverageMark(view: EditorView, dir: 1 | -1) {
  const { target } = useCoveragePopup.getState();
  const popup = target?.view === view ? target : null;
  const mark = adjacentCoverageMark(view.state, dir, popup?.pos ?? view.state.selection.main.head);
  if (mark) {
    view.dispatch({
      selection: { anchor: mark.from },
      effects: EditorView.scrollIntoView(mark.from, { y: "center" }),
    });
    if (popup) useCoveragePopup.setState({ target: { view, pos: mark.from } });
  }
  if (!popup) view.focus();
}

class CoverageSync {
  private readonly unsub: () => void;
  private shown: FileCoverage | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly path: string,
  ) {
    this.unsub = useCoverage.subscribe(() => this.sync());
    // Not inside the constructor's update cycle.
    queueMicrotask(() => this.sync());
    // The lane is outside `contentDOM`. Changed lines open the VCS popup, whose listener captures the event.
    view.scrollDOM.addEventListener("mousedown", this.onMouseDown);
  }

  private destroyed = false;

  sync() {
    if (this.destroyed) return;
    const file = shownFileCoverage(this.path);
    if (file === this.shown) return;
    this.shown = file;
    this.closePopup();
    this.view.dispatch({ effects: setCoverage.of(file) });
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.closePopup();
  }

  private closePopup() {
    if (useCoveragePopup.getState().target?.view === this.view) closeCoveragePopup();
  }

  private onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!(e.target instanceof Element) || !e.target.closest(".cm-openidea-laneBar")) return;
    const pos = this.view.lineBlockAtHeight(e.clientY - this.view.documentTop).from;
    if (!coverageMarkAt(this.view.state, pos)) return;
    e.preventDefault();
    e.stopPropagation();
    useCoveragePopup.setState({ target: { view: this.view, pos } });
  };

  destroy() {
    this.destroyed = true;
    this.closePopup();
    this.view.scrollDOM.removeEventListener("mousedown", this.onMouseDown);
    this.unsub();
  }
}

/** Extensions for one text editor. */
export function coverageGutter(ctx: EditorDocContext): Extension {
  if (ctx.virtual) return [];
  return [
    coverageField,
    gutterLaneMarkers.from(coverageField),
    ViewPlugin.define((view) => new CoverageSync(view, ctx.path)),
  ];
}
