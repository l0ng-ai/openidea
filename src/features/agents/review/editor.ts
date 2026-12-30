/** Draws the review queue's hunks in a file's text editor. */
import { Compartment, type Extension, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type PluginValue,
  type ViewUpdate,
} from "@codemirror/view";
import { HEAVY_LIMIT, whenSynced, type EditorDocContext } from "@/editor/api";
import { inlineBackground } from "@/editor/core/cm/inlineBg";
import { LINE_INSET } from "@/editor/core/cm/lineInset";
import { clearContext, setContext } from "@/platform/context";
import { useFormFactor } from "@/platform/formFactor";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useAgents } from "../storeState";
import { reviewActions, reviewContext } from "./context";
import { holdingCaretLine, hunkAtCaret, reviewField, setControls, setReview } from "./hunks";
import { keepInEditor } from "./keep";
import { arrive, arriveKept, isArriving } from "./navigation";
import { reviewPanel } from "./panel";
import { queuedElsewhere, queuedFile, queuePath, setRealPath, useReview } from "./store";
import { undoInEditor } from "./undo";
import { agentWorking } from "./working";
import { hunkWords } from "./words";

/** As for the Git markers: an answer is asked for once typing pauses. */
const EDIT_DELAY = 300;

class ReviewFetcher implements PluginValue {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;
  private editedAt = 0;
  private readonly unsubscribe: () => void;
  private readonly unwatch: () => void;
  private controlsTimer: ReturnType<typeof setTimeout> | undefined;
  private atHunk = false;
  private inFile = false;
  private destroyed = false;

  constructor(
    private readonly view: EditorView,
    private readonly path: string,
  ) {
    if (queuedFile(path)) this.schedule(30);
    void call(commands.fsCanonicalize(path)).then(
      (real) => {
        if (this.destroyed || real === path) return;
        setRealPath(path, real);
        this.schedule(0);
        this.controls();
      },
      // A file not on disk yet has no other name.
      () => {},
    );
    // Not during a construction or an update, where nothing may be dispatched.
    this.controlsTimer = setTimeout(() => this.controls());
    this.unwatch = useAgents.subscribe((s, prev) => {
      if (s.tasks !== prev.tasks) this.controls();
    });
    this.unsubscribe = useReview.subscribe((s, prev) => {
      const next = queuedFile(path, s.files);
      const last = queuedFile(path, prev.files);
      if (s.files !== prev.files) this.controls();
      if (next?.revision === last?.revision) return;
      // The user's own typing changes the revision too: it must not cut the pause short.
      this.schedule(Math.max(30, this.editedAt + EDIT_DELAY - Date.now()));
    });
  }

  private controls() {
    const next = {
      working: agentWorking(),
      pending: !!queuedFile(this.path)?.pending,
      elsewhere: queuedElsewhere(this.path),
    };
    const { controls: now, hunks } = this.view.state.field(reviewField);
    if (next.working === now.working && next.pending === now.pending && next.elsewhere === now.elsewhere) return;
    const apply = () => this.view.dispatch({ effects: setControls.of(next) });
    // The bar of a file without changes comes and goes with the others in the queue.
    if (next.elsewhere !== now.elsewhere && !hunks.length && !isArriving(this.path)) holdingCaretLine(this.view, apply);
    else apply();
  }

  /** Whether the shortcuts of a hunk have one to act on: in the focused editor, at the caret. */
  private context() {
    const atHunk = this.view.hasFocus && !!hunkAtCaret(this.view.state);
    if (atHunk !== this.atHunk) setContext("agentReviewHunk", (this.atHunk = atHunk));
    const inFile = this.view.hasFocus && this.view.state.field(reviewField).hunks.length > 0;
    if (inFile !== this.inFile) setContext("agentReviewFile", (this.inFile = inFile));
  }

  update(u: ViewUpdate) {
    if (u.selectionSet || u.focusChanged || u.startState.field(reviewField) !== u.state.field(reviewField))
      this.context();
    // Not during an update, where nothing may be dispatched.
    if (u.focusChanged && u.view.hasFocus && isArriving(this.path))
      setTimeout(() => {
        if (!this.destroyed) arriveKept(this.view, this.path);
      });
    if (!u.docChanged || !queuedFile(this.path)) return;
    this.editedAt = Date.now();
    this.schedule(EDIT_DELAY);
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    const ticket = ++this.seq;
    this.timer = setTimeout(() => void this.fetch(ticket), delay);
  }

  private async fetch(ticket: number) {
    if (ticket !== this.seq || !isTauri()) return;
    if (!queuedFile(this.path) || this.view.state.doc.length > HEAVY_LIMIT) return this.clear();
    try {
      await whenSynced(this.view);
      if (ticket !== this.seq) return;
      const { doc } = this.view.state;
      const answer = await call(commands.agentReviewHunks(queuePath(this.path)));
      // Its line numbers are for the document it was asked about.
      if (ticket !== this.seq || this.view.state.doc !== doc) return;
      const show = () => this.view.dispatch({ effects: setReview.of(answer) });
      // A file opened for one of its hunks goes there instead of keeping its place.
      if (!isArriving(this.path)) return holdingCaretLine(this.view, show);
      show();
      arrive(this.view, this.path);
    } catch {
      if (ticket === this.seq) this.clear();
    }
  }

  private clear() {
    if (this.view.state.field(reviewField).hunks.length)
      holdingCaretLine(this.view, () => this.view.dispatch({ effects: setReview.of({ revision: 0, hunks: [] }) }));
  }

  destroy() {
    this.destroyed = true;
    this.seq++;
    clearTimeout(this.timer);
    clearTimeout(this.controlsTimer);
    if (this.atHunk) clearContext("agentReviewHunk");
    if (this.inFile) clearContext("agentReviewFile");
    this.unwatch();
    this.unsubscribe();
  }
}

/** Where words were only removed. */
class Gap extends WidgetType {
  override eq() {
    return true;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-openidea-reviewGap";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

const word = Decoration.mark({ class: "cm-openidea-reviewWord" });
const gap = Decoration.widget({ widget: new Gap(), side: 1 });

/** Line backgrounds and words of the hunks in the viewport. */
function inlineMarks(view: EditorView): DecorationSet {
  const { hunks, since, current } = view.state.field(reviewField);
  const { doc } = view.state;
  const { from: top, to: bottom } = view.viewport;
  const out: Range<Decoration>[] = [];
  hunks.forEach((h, i) => {
    if (h.to <= h.from || h.to < top || h.from > bottom) return;
    // Compared only for the texts of the answer; edits since then just move the result.
    const words = h.oldText ? hunkWords(h.oldText, h.newText) : null;
    const moved = (offset: number, assoc: -1 | 1) => since?.mapPos(h.at + offset, assoc) ?? h.at + offset;
    // Which of the answer's lines had their words compared, by where each starts now.
    const answered = new Map<number, boolean>();
    for (let offset = 0, line = 0; offset < h.newText.length; line++) {
      answered.set(doc.lineAt(moved(offset, 1)).from, !!words?.newLines.has(line));
      offset = h.newText.indexOf("\n", offset) + 1 || h.newText.length;
    }
    // A line typed since then takes after the one above it, or the first answered one.
    let fine = answered.values().next().value ?? false;
    const last = doc.lineAt(h.to - 1).number;
    for (let n = doc.lineAt(h.from).number; n <= last; n++) {
      const { from } = doc.line(n);
      let classes = "cm-openidea-lineBg cm-openidea-reviewLine";
      fine = answered.get(from) ?? fine;
      if (fine) classes += " cm-openidea-reviewFine";
      if (i === current) classes += " cm-openidea-reviewCurrent";
      out.push(Decoration.line({ class: classes }).range(from));
    }
    for (const span of words?.new ?? []) {
      const from = moved(span.from, 1);
      const to = moved(span.to, -1);
      if (from < to) out.push(word.range(from, to));
    }
    for (const offset of words?.gaps ?? []) out.push(gap.range(moved(offset, -1)));
  });
  return Decoration.set(out, true);
}

const marks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = inlineMarks(view);
    }
    update(u: ViewUpdate) {
      if (u.viewportChanged || u.startState.field(reviewField) !== u.state.field(reviewField))
        this.decorations = inlineMarks(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

const tint = (kind: "inserted" | "deleted", pct: number) =>
  `color-mix(in srgb, var(--diff-${kind}) ${pct}%, transparent)`;

// The accent bar tells a hunk from a file Git marks as added from top to bottom. It is drawn
// in the last gutter: the text starts too close to the gutters to hold it.
const bar = {
  ".cm-gutter:last-child .cm-openidea-reviewGutter": { position: "relative" },
  ".cm-gutter:last-child .cm-openidea-reviewGutter::after": {
    content: '""',
    position: "absolute",
    insetBlock: "0",
    right: "0",
    width: "2px",
    background: "var(--accent)",
    pointerEvents: "none",
  },
  ".cm-gutter:last-child .cm-openidea-reviewGutter.cm-openidea-reviewCurrent::after": { width: "4px" },
  // Without the fold arrows the Git lane is last: the bar goes past its markers and out of the
  // column, into the hairline and the text's inset. No column changes its width for it.
  ".cm-gutter.cm-openidea-lane:last-child": { overflow: "visible" },
  ".cm-openidea-lane:last-child .cm-openidea-reviewGutter::after": { left: "3px", right: "auto" },
  // Distraction Free Mode has no gutters, and room beside its centred text.
  "&.cm-openidea-distractionFree .cm-line.cm-openidea-reviewLine::after": {
    content: '""',
    position: "absolute",
    insetBlock: "0",
    right: "100%",
    width: "2px",
    background: "var(--accent)",
  },
};

// The diff viewer's strengths: a line with marked words is light, so that they stand out.
const theme = EditorView.theme({
  ...bar,
  ".cm-line.cm-openidea-reviewLine": { "--openidea-line-bg": tint("inserted", 70) },
  ".cm-line.cm-openidea-reviewLine.cm-openidea-reviewFine": { "--openidea-line-bg": tint("inserted", 28) },
  ".cm-line .cm-openidea-reviewWord": inlineBackground(tint("inserted", 85)),
  // A parameter hint inside a changed word is not part of the change: its chip is see-through,
  // so the editor's background goes under it.
  ".cm-openidea-reviewWord .cm-lsp-inlay": {
    backgroundColor: "var(--bg-editor)",
    backgroundImage:
      "linear-gradient(var(--bg-inlay, color-mix(in srgb, var(--fg-subtle) 12%, transparent)), var(--bg-inlay, color-mix(in srgb, var(--fg-subtle) 12%, transparent)))",
  },
  ".cm-openidea-reviewGap": {
    display: "inline-block",
    width: "2px",
    height: "1lh",
    marginInline: "-1px",
    verticalAlign: "top",
    background: "var(--diff-deleted-stripe)",
  },
  ".cm-openidea-reviewRemovedRow": {
    minHeight: "1lh",
    paddingLeft: `${LINE_INSET}px`,
    // As the document's lines (core/cm/theme.ts): wrapped text stays clear of the overview lane.
    paddingRight: "calc(16px + var(--cm-corner-inset, 0px))",
    background: tint("deleted", 70),
  },
  ".cm-openidea-reviewRemovedRow.cm-openidea-reviewFine": { background: tint("deleted", 28) },
  ".cm-openidea-reviewRemovedRow .cm-openidea-reviewWord": inlineBackground(tint("deleted", 85)),
  // The visible width of the text, not that of the longest line, and held there sideways.
  ".cm-openidea-reviewActions": {
    position: "sticky",
    left: "var(--openidea-review-left, 0)",
    width: "var(--openidea-review-width, auto)",
    boxSizing: "border-box",
    containerType: "inline-size",
    display: "flex",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: "var(--space-1)",
    height: "24px",
    paddingInline: "var(--space-1) calc(var(--space-1) + var(--cm-overview-width, 10px))",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-small)",
    whiteSpace: "nowrap",
  },
  ".cm-openidea-reviewActions button": {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--space-1)",
    height: "20px",
    padding: "0 var(--space-2)",
    border: "none",
    borderRadius: "var(--radius-toolbar-button)",
    background: "transparent",
    color: "var(--fg-secondary)",
    font: "inherit",
    cursor: "default",
  },
  ".cm-openidea-reviewActions button:hover": { background: "var(--bg-toolbar-hover)", color: "var(--fg-strong)" },
  ".cm-openidea-reviewActions button:focus-visible": { outline: "2px solid var(--accent)", outlineOffset: "-2px" },
  // Secondary beside the ghost Undo: a frame, no fill.
  ".cm-openidea-reviewActions button.cm-openidea-reviewKeep": {
    boxShadow: "inset 0 0 0 1px var(--border)",
    color: "var(--fg)",
  },
  ".cm-openidea-reviewActions button[aria-disabled]": { background: "transparent", color: "var(--fg-faint)" },
  ".cm-openidea-reviewActions kbd": { font: "inherit", color: "var(--fg-muted)" },
  "@container (max-width: 320px)": { ".cm-openidea-reviewActions kbd": { display: "none" } },
});

/** Where the visible text area is, for the button rows to stay at its right edge. */
const geometry = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.measure(view);
    }
    update(u: ViewUpdate) {
      if (u.geometryChanged) this.measure(u.view);
    }
    measure(view: EditorView) {
      view.requestMeasure({
        key: this,
        read: () => {
          const gutters = view.scrollDOM.querySelector<HTMLElement>(".cm-gutters")?.offsetWidth ?? 0;
          return { left: gutters, width: view.scrollDOM.clientWidth - gutters };
        },
        write: ({ left, width }) => {
          view.dom.style.setProperty("--openidea-review-left", `${left}px`);
          view.dom.style.setProperty("--openidea-review-width", `${width}px`);
        },
      });
    }
  },
);

/** Whether an editor has anything to do for review: the option is on, or files wait. */
const wanted = () => useReview.getState().files.size > 0 || !!useProject.getState().settings?.agents?.reviewEdits;

/** Puts `parts` into the editor while they are wanted: with review off it does no work. */
function whileWanted(path: string, parts: Extension): Extension {
  const installed = new Compartment();
  const follow = ViewPlugin.define((view) => {
    let on = view.state.facet(reviewContext) !== null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Not from inside an update, where nothing may be dispatched.
    const check = () => {
      if (wanted() === on) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        on = wanted();
        const apply = () => view.dispatch({ effects: installed.reconfigure(on ? parts : []) });
        // The bar, removed lines and buttons come and go with the parts. A file about to be
        // moved to its change has no place to keep.
        if (isArriving(path)) apply();
        else holdingCaretLine(view, apply);
      });
    };
    const unqueue = useReview.subscribe(check);
    const unset = useProject.subscribe(check);
    check();
    return {
      destroy() {
        clearTimeout(timer);
        unqueue();
        unset();
      },
    };
  });
  return [installed.of(wanted() ? parts : []), follow];
}

export function reviewExtension(ctx: EditorDocContext): Extension {
  // Library classes are not in the checkout, and the phone has no review.
  if (ctx.virtual || useFormFactor.getState().formFactor === "phone") return [];
  return whileWanted(ctx.path, [
    reviewContext.of(ctx),
    reviewActions.of({
      undo: (view, hunk) => void undoInEditor(view, ctx, view.state.field(reviewField).hunks[hunk]),
      keep: (view, hunk) => void keepInEditor(view, ctx, view.state.field(reviewField).hunks[hunk]),
    }),
    reviewField,
    reviewPanel(ctx),
    marks,
    geometry,
    theme,
    ViewPlugin.define((view) => new ReviewFetcher(view, ctx.path)),
  ]);
}
