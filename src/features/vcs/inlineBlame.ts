import { RangeSet, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  hoverTooltip,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { BlameLine } from "@/bindings";
import { HEAVY_LIMIT, onEditorEvent, shownAgain, type EditorDocContext } from "@/editor/api";
import { CoalescedRefresh } from "@/editor/coalescedRefresh";
import { foldChipWidth } from "@/editor/core/cm/folding";
import { executeAction } from "@/platform/actions";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { isUncommitted } from "./blame";
import { committedPath } from "./changes";
import { repoOf, statusOf, useVcs, vcsKindOf } from "./store";

export function relativeBlameDate(timeMs: number | null, now = Date.now()): string {
  if (timeMs === null) return "";
  const seconds = Math.max(0, (now - timeMs) / 1000);
  const units = [
    ["year", 365 * 86400],
    ["month", 30 * 86400],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
  ] as const;
  const unit = units.find(([, size]) => seconds >= size);
  return unit
    ? new Intl.RelativeTimeFormat(useI18n.getState().locale, { numeric: "always" }).format(
        -Math.floor(seconds / unit[1]),
        unit[0],
      )
    : tx("now");
}

export function formatInlineBlame(line: BlameLine, now = Date.now()): string {
  if (isUncommitted(line)) return tx("You, now · Uncommitted changes");
  const date = relativeBlameDate(line.timeMs, now);
  return `${line.author}${date ? `, ${date}` : ""} · ${line.summary.replace(/\s+/g, " ")}`;
}

/** The four segments Color Scheme › Git › Editor inline blame styles. */
interface BlameSegment {
  text: string;
  key: "author" | "date" | "subject" | "issue";
}

/** Splits the blame text so each part can use its own Git scheme colour. */
export function inlineBlameSegments(line: BlameLine, now = Date.now()): BlameSegment[] {
  if (isUncommitted(line)) return [{ text: formatInlineBlame(line, now), key: "subject" }];
  const date = relativeBlameDate(line.timeMs, now);
  const summary = line.summary.replace(/\s+/g, " ");
  const author = line.author;
  // A trailing (#123) / #ISSUE-1 reference is the issue link, coloured separately.
  const issue = /\s(\(#[^)]+\)|#[\w-]+)\s*$/.exec(summary);
  const subject = issue ? summary.slice(0, issue.index) : summary;
  return [
    { text: date ? `${author}, ` : `${author} · `, key: "author" },
    ...(date ? [{ text: `${date} · `, key: "date" } as BlameSegment] : []),
    { text: subject, key: "subject" },
    ...(issue ? [{ text: summary.slice(issue.index), key: "issue" } as BlameSegment] : []),
  ];
}

/** A line as the backend's blame diff compares it (`blame_hunks`): Ignore Whitespaces drops blanks. */
function diffKey(text: string, ignoreWhitespace: boolean): string {
  return ignoreWhitespace ? text.replace(/[ \t\v\f]/g, "") : text;
}

interface HeadLines {
  /** HEAD's lines as `diffKey` gives them; undefined when they need not be the backend's (not Git). */
  lines: Set<string> | undefined;
  ignoreWhitespace: boolean;
}

/**
 * Only the current document version is retained, including its in-flight request. HEAD's lines
 * are kept until the repository changes: the backend blames the text by diffing it with HEAD, so a
 * line HEAD does not have is always uncommitted and typing it needs no new blame of the file.
 */
class BlameCache {
  private doc: Text | undefined;
  private pending: Promise<BlameLine[]> | undefined;
  private lines: BlameLine[] | undefined;
  private head: Promise<HeadLines | null> | undefined;
  /** Whether every committed line of the blames loaded so far is one of HEAD's lines. A clean
      filter or `ident` can match lines HEAD has otherwise: then every version is blamed. */
  private headComparable: boolean | undefined;

  clear() {
    this.doc = undefined;
    this.pending = undefined;
    this.lines = undefined;
    this.head = undefined;
    this.headComparable = undefined;
  }

  /** The blame of line `number` of `doc`, or undefined when it has none (HEAD lacks the file). */
  async line(
    doc: Text,
    number: number,
    loadHead: () => Promise<HeadLines | null>,
    load: () => Promise<BlameLine[]>,
  ): Promise<BlameLine | undefined> {
    if (!this.head) {
      const pending = loadHead();
      this.head = pending;
      // A failed read is retried by the next refresh.
      pending.catch(() => {
        if (this.head === pending) this.head = undefined;
      });
    }
    const pendingHead = this.head;
    const head = await pendingHead;
    if (!head) return undefined;
    const text = doc.line(number).text;
    if (doc !== this.doc && this.headComparable && head.lines?.has(diffKey(text, head.ignoreWhitespace)) === false)
      // The blame has no entry for the empty line after a final line break.
      return number < doc.lines || text
        ? { commit: "0".repeat(40), author: "Not Committed Yet", timeMs: Date.now(), summary: "" }
        : undefined;
    if (doc !== this.doc || !this.pending) {
      this.doc = doc;
      this.lines = undefined;
      this.pending = load().then((lines) => {
        if (this.doc === doc) this.lines = lines;
        if (this.head === pendingHead && this.headComparable !== false)
          this.headComparable = lines.every(
            (line, i) =>
              isUncommitted(line) ||
              (i < doc.lines && !!head.lines?.has(diffKey(doc.line(i + 1).text, head.ignoreWhitespace))),
          );
        return lines;
      });
    }
    return (await this.pending)[number - 1];
  }

  /** The resolved blame for `doc`, when it is already loaded. */
  peek(doc: Text): BlameLine[] | undefined {
    return doc === this.doc ? this.lines : undefined;
  }
}

/** An element's own custom property in px (its anchor offset), or 0. Inherited custom
    properties resolve through the cascade, so reading the inner box finds the anchor's. */
function offsetOf(el: HTMLElement, property: string): number {
  return Number.parseFloat(getComputedStyle(el).getPropertyValue(property)) || 0;
}

class BlameWidget extends WidgetType {
  /** Last offset applied, so the observer does not rewrite the style on every keystroke. */
  private appliedWidth = -1;
  private observer: MutationObserver | undefined;
  private el: HTMLElement | undefined;
  /** The text drawn, whose age ("2 minutes ago") is the one at creation. */
  private readonly text: string;

  constructor(
    readonly line: BlameLine,
    /** The annotated line has no text: no gap before the label, or the caret would look indented. */
    readonly blank: boolean,
    /** Version Control › Git › Open the commit when the inline blame is clicked. */
    readonly clickable: boolean,
    /** The annotated file, for opening the commit with its changes preselected. */
    readonly path: string,
  ) {
    super();
    this.text = formatInlineBlame(line);
  }

  eq(other: BlameWidget) {
    return (
      this.blank === other.blank &&
      this.clickable === other.clickable &&
      other.text === this.text &&
      other.line.commit === this.line.commit &&
      other.line.originPath === this.line.originPath
    );
  }

  /**
   * Line-end annotations stack left to right: a folded chip drawn after this anchor, the
   * code-vision hint, every plugin's line-end message, then this label. All of them are
   * zero-width anchors with an absolutely positioned inner box (see codeLens.ts,
   * decorations.module.css), so none takes part in the line's flow and a soft wrap can never
   * fold one onto a new visual row. Each message steps past its predecessors itself, so this one
   * steps past the whole chain, as IDEA lays its line-end inlays out. They can also appear (or
   * go away) after this widget mounted, hence the observer below.
   */
  private stepPastLineEnd(el: HTMLElement) {
    const line = el.closest(".cm-line");
    const inner = el.firstElementChild as HTMLElement | null;
    if (!line || !inner) return;
    let width = foldChipWidth(el);
    const hint = line.querySelector<HTMLElement>(".cm-openidea-lensInlineInner");
    // The hint's inner box sits its anchor's `--openidea-hint-offset` past that anchor.
    if (hint) width += Math.round(hint.getBoundingClientRect().width) + offsetOf(hint, "--openidea-hint-offset");
    // Plugin messages are zero-width anchors; their inner boxes carry the visible width and
    // inherit the anchor's `--openidea-message-offset`.
    for (const anchor of line.querySelectorAll<HTMLElement>(".cm-plugin-after")) {
      const box = anchor.firstElementChild as HTMLElement | null;
      if (box) width += Math.round(box.getBoundingClientRect().width) + offsetOf(box, "--openidea-message-offset");
    }
    if (width === this.appliedWidth) return;
    this.appliedWidth = width;
    // `left` parks the out-of-flow label past the whole chain. A blank line has no code to
    // separate from: it sits at the line start. The gap stays virtual — the anchor is zero-width,
    // so the caret at the line end does not move and a pointer over the gap never hits the
    // label (the inner box alone is the hover/click region, so no clip-path is needed).
    inner.style.left = this.blank ? "0" : width ? `calc(3ch + ${width}px)` : "";
  }

  /** Steps past the line end again: its messages can change width without a DOM change (zoom). */
  measure() {
    if (this.el) this.stepPastLineEnd(this.el);
  }

  toDOM() {
    // A zero-width anchor with the label in an absolutely positioned inner box, the way the
    // code-vision hint (codeLens.ts) and plugin line-end messages (decorations.module.css) are
    // drawn: the label takes no part in the line's flow, so a soft wrap can neither fold it onto
    // a new visual row nor stretch the line's height. It runs past the editor edge and is
    // clipped by the scroller instead, as IDEA paints line-end inlays.
    const el = document.createElement("span");
    el.className = this.blank ? "cm-vcs-inline-blame cm-vcs-inline-blame-blank" : "cm-vcs-inline-blame";
    el.contentEditable = "false";
    const inner = document.createElement("span");
    inner.className = "cm-vcs-inline-blame-inner";
    for (const segment of inlineBlameSegments(this.line)) {
      const part = document.createElement("span");
      part.className = `cm-vcs-inline-blame-${segment.key}`;
      part.textContent = segment.text;
      inner.append(part);
    }
    el.append(inner);
    this.el = el;
    // Scrolled out and back, the same widget is drawn anew.
    this.appliedWidth = -1;
    // The element is only measurable once CodeMirror has inserted it: defer to the next task, not a
    // nested frame, so a widget that goes away first simply skips.
    setTimeout(() => {
      if (!el.isConnected) return;
      this.stepPastLineEnd(el);
      const line = el.closest(".cm-line");
      if (!line) return;
      this.observer = new MutationObserver(() => this.stepPastLineEnd(el));
      this.observer.observe(line, { childList: true, subtree: true, characterData: true });
    }, 0);
    if (this.clickable && !isUncommitted(this.line)) {
      // The inner box is the visible, pointer-hit region; the anchor is zero-width.
      inner.setAttribute("role", "button");
      inner.tabIndex = 0;
      const open = () =>
        void executeAction("vcs.showCommit", {
          id: this.line.commit,
          path: this.path,
          file: this.line.originPath ?? this.path,
        });
      inner.addEventListener("mousedown", (e) => e.preventDefault());
      inner.addEventListener("click", open);
      inner.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    }
    return el;
  }

  /** A plain-text label (clicks switched off, or uncommitted changes with no commit to open)
      leaves its events to the editor: a click places the caret as on the empty space past the
      line end instead of being swallowed by the widget. */
  ignoreEvent(): boolean {
    return this.clickable && !isUncommitted(this.line);
  }

  destroy(): void {
    this.observer?.disconnect();
    this.observer = undefined;
  }
}

/**
 * Styles for the line-end blame. Exported so tests lock the out-of-flow layout: the anchor is
 * zero-width and the visible label is absolutely positioned, so a soft wrap can never fold the
 * label onto a new visual row or stretch the line's height.
 */
export const inlineBlameTheme = {
  ".cm-vcs-inline-blame": {
    display: "inline-block",
    width: "0",
    position: "relative",
    height: "var(--openidea-editor-line-height, var(--lh-code))",
    verticalAlign: "top",
    userSelect: "none",
  },
  ".cm-vcs-inline-blame-inner": {
    position: "absolute",
    left: "3ch",
    top: "0",
    whiteSpace: "nowrap",
    pointerEvents: "auto",
  },
  ".cm-vcs-inline-blame-author": {
    color: "var(--git-blame-author, var(--fg-inlay))",
    backgroundColor: "var(--git-blame-author-bg, transparent)",
    fontWeight: "var(--git-blame-author-bold, inherit)",
    fontStyle: "var(--git-blame-author-italic, inherit)",
    textDecoration: "var(--git-blame-author-effect, none)",
    // WebKit takes a decoration with a style or colour only through the prefixed property.
    WebkitTextDecoration: "var(--git-blame-author-effect, none)",
    textDecorationThickness: "var(--git-blame-author-effect-thickness, auto)",
  },
  ".cm-vcs-inline-blame-date": {
    color: "var(--git-blame-date, var(--fg-inlay))",
    backgroundColor: "var(--git-blame-date-bg, transparent)",
    fontWeight: "var(--git-blame-date-bold, inherit)",
    fontStyle: "var(--git-blame-date-italic, inherit)",
    textDecoration: "var(--git-blame-date-effect, none)",
    WebkitTextDecoration: "var(--git-blame-date-effect, none)",
    textDecorationThickness: "var(--git-blame-date-effect-thickness, auto)",
  },
  ".cm-vcs-inline-blame-subject": {
    color: "var(--git-blame-subject, var(--fg-inlay))",
    backgroundColor: "var(--git-blame-subject-bg, transparent)",
    fontWeight: "var(--git-blame-subject-bold, inherit)",
    fontStyle: "var(--git-blame-subject-italic, inherit)",
    textDecoration: "var(--git-blame-subject-effect, none)",
    WebkitTextDecoration: "var(--git-blame-subject-effect, none)",
    textDecorationThickness: "var(--git-blame-subject-effect-thickness, auto)",
  },
  ".cm-vcs-inline-blame-issue": {
    color: "var(--git-blame-issue, var(--fg-inlay))",
    backgroundColor: "var(--git-blame-issue-bg, transparent)",
    fontWeight: "var(--git-blame-issue-bold, inherit)",
    fontStyle: "var(--git-blame-issue-italic, inherit)",
    textDecoration: "var(--git-blame-issue-effect, none)",
    WebkitTextDecoration: "var(--git-blame-issue-effect, none)",
    textDecorationThickness: "var(--git-blame-issue-effect-thickness, auto)",
  },
  // An empty line has no code to separate from: the label sits at the line start, so the
  // caret stays at column 0 instead of jumping past the gap (`stepPastLineEnd` sets left:0).
  ".cm-vcs-inline-blame-blank .cm-vcs-inline-blame-inner": { left: "0" },
  '.cm-vcs-inline-blame-inner[role="button"]': { cursor: "pointer" },
  ".cm-vcs-inline-blame-tooltip": {
    padding: "8px 12px",
    maxWidth: "min(70ch, 80vw)",
    maxHeight: "min(420px, 55vh)",
    overflow: "auto",
    overscrollBehavior: "contain",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
};

const setInlineBlame = StateEffect.define<DecorationSet>();
const inlineBlameField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    if (tr.docChanged || tr.selection) return Decoration.none;
    for (const effect of tr.effects) if (effect.is(setInlineBlame)) return effect.value;
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Created once: every `EditorView.baseTheme` call mounts new CSS rules into the document. */
const INLINE_BLAME_THEME = EditorView.baseTheme(inlineBlameTheme);

/** What a blame stands on, null for a file without one: another commit makes the blame wrong, not
    merely old. */
function blameBase(path: string): string | null {
  const vcs = useVcs.getState();
  const repo = repoOf(path);
  const status = statusOf(path);
  if (
    !vcs.available ||
    !vcs.statusLoaded ||
    repo === null ||
    status?.unstaged === "untracked" ||
    status?.unstaged === "ignored"
  )
    return null;
  // Systems other than Git have no head commit: there the file's own change coming or going
  // (committed, updated, rolled back) is what gives it another blame, as for annotations.
  const own = vcsKindOf(repo) === "git" ? null : `${status?.staged}/${status?.unstaged}`;
  return JSON.stringify([repo, vcs.heads[repo]?.headCommit, own]);
}

export function inlineBlame(ctx: EditorDocContext): Extension {
  if (ctx.virtual || ctx.readOnly) return [];
  const plugin = ViewPlugin.fromClass(
    class {
      private readonly cache = new BlameCache();
      /** Hidden when it was to ask: a label drawn while detached cannot measure its neighbours. */
      private skipped = false;
      private readonly messages = new Map<string, Promise<string>>();
      private readonly off: (() => void)[];
      private refresh = this.newRefresh();
      /** The `blameBase` of the label, the cache and the requests: all go when it changes. */
      private base = blameBase(ctx.path);
      /** The element the pointer last moved over; the hover belongs to the label alone. */
      hoverTarget: EventTarget | null = null;
      line: BlameLine | undefined;

      constructor(readonly view: EditorView) {
        // Record the real pointer target: CodeMirror resolves a hover over any line-end
        // widget (a plugin lens, a code-vision hint) to the same offset as the blame, so
        // position alone cannot tell the label apart from its neighbours.
        const onMove = (e: MouseEvent) => {
          this.hoverTarget = e.target;
        };
        view.dom.addEventListener("mousemove", onMove);
        this.off = [
          () => view.dom.removeEventListener("mousemove", onMove),
          useVcs.subscribe((s, prev) => {
            const base = blameBase(ctx.path);
            if (base !== this.base) {
              this.base = base;
              this.invalidate();
            } else if (s.version !== prev.version) this.reload();
          }),
          onEditorEvent((e) => {
            if (e.type === "docSaved" && e.path === ctx.path) this.reload();
          }),
          onWorkflowSettingsChange(
            (s) => s.vcs.git.inlineBlame,
            () => this.invalidate(),
          ),
          onWorkflowSettingsChange(
            (s) => s.vcs.git.annotate,
            () => this.invalidate(),
          ),
          // Only the label's behaviour changes: redraw it from the loaded blame.
          onWorkflowSettingsChange(
            (s) => s.vcs.git.inlineBlameClickable,
            () => {
              this.clear();
              this.restart();
              void this.run(0);
            },
          ),
          useI18n.subscribe(() => this.invalidate()),
        ];
        this.refresh.schedule();
      }

      private enabled() {
        return (
          workflowSettings().vcs.git.inlineBlame &&
          isTauri() &&
          this.base !== null &&
          this.view.state.doc.length <= HEAVY_LIMIT
        );
      }

      private newRefresh() {
        return new CoalescedRefresh((ticket) => void this.run(ticket), 300);
      }

      /** Drops the scheduled request and the answers still to come. */
      private restart() {
        this.refresh.close();
        this.refresh = this.newRefresh();
      }

      private clear() {
        this.line = undefined;
        if (this.view.state.field(inlineBlameField).size)
          this.view.dispatch({ effects: setInlineBlame.of(Decoration.none) });
      }

      private invalidate() {
        this.clear();
        this.restart();
        this.reload();
      }

      /** Asks again, showing the current label until an answer replaces it. */
      private reload() {
        this.cache.clear();
        this.refresh.schedule();
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet) {
          this.line = undefined;
          this.restart();
          // A caret move in a document whose blame is already loaded needs no git
          // call, so show it without the debounce that protects that call (#3396).
          if (!update.docChanged && this.cache.peek(update.state.doc) !== undefined) void this.run(0);
          else this.refresh.schedule();
        } else if (this.skipped && shownAgain(update)) {
          this.restart();
          void this.run(0);
        }
      }

      private async run(ticket: number) {
        if (!this.enabled()) return this.clear();
        this.skipped = !this.view.dom.isConnected;
        if (this.skipped) return;
        const { doc, selection } = this.view.state;
        const caret = doc.lineAt(selection.main.head);
        if (doc.lineAt(selection.main.from).number !== doc.lineAt(selection.main.to).number) return;
        const { refresh } = this;
        let line: BlameLine | undefined;
        try {
          line = await this.cache.line(
            doc,
            caret.number,
            async () => {
              // Blame also returns synthetic entries for paths absent from HEAD (ignored / new files).
              const text = await call(commands.vcsFileAt(committedPath(statusOf(ctx.path), ctx.path), "HEAD"));
              if (text === null) return null;
              const { ignoreWhitespace } = workflowSettings().vcs.git.annotate;
              const git = vcsKindOf(repoOf(ctx.path)) === "git";
              const lines = git
                ? new Set(text.split(/\r\n|\r|\n/).map((l) => diffKey(l, ignoreWhitespace)))
                : undefined;
              return { lines, ignoreWhitespace };
            },
            () => call(commands.vcsBlame(ctx.path, doc.toString(), null)),
          );
        } catch {
          // Repository removed, unborn HEAD, inaccessible file, etc.: leave the line undecorated.
        }
        if (!refresh.current(ticket)) return;
        this.skipped = !this.view.dom.isConnected;
        if (this.skipped) return;
        refresh.show(ticket);
        if (!line) return this.clear();
        const widget = Decoration.widget({
          widget: new BlameWidget(
            line,
            caret.text.trim().length === 0,
            workflowSettings().vcs.git.inlineBlameClickable,
            ctx.path,
          ),
          // After a plugin's line-end message (side 1): git hint | lens | blame.
          side: 2,
        }).range(caret.to);
        const next = Decoration.set([widget]);
        const shown = this.view.state.field(inlineBlameField);
        // The same label drawn again would only close its tooltip.
        if (this.line && RangeSet.eq([shown], [next])) {
          (shown.iter().value!.spec.widget as BlameWidget).measure();
          return;
        }
        this.line = line;
        this.view.dispatch({ effects: setInlineBlame.of(next) });
      }

      message(line: BlameLine): Promise<string> {
        if (isUncommitted(line)) return Promise.resolve(tx("You, now · Uncommitted changes"));
        let message = this.messages.get(line.commit);
        if (!message) {
          message = call(
            commands.vcsLog(repoOf(ctx.path), {
              branch: line.commit,
              path: null,
              author: null,
              text: null,
              skip: 0,
              limit: 1,
            }),
          ).then(
            (commits) => commits[0]?.message ?? line.summary,
            () => line.summary,
          );
          if (this.messages.size >= 100) this.messages.delete(this.messages.keys().next().value!);
          this.messages.set(line.commit, message);
        }
        return message;
      }

      destroy() {
        this.refresh.close();
        this.off.forEach((off) => off());
      }
    },
  );
  return [
    inlineBlameField,
    plugin,
    hoverTooltip(
      async (view, pos, side) => {
        const instance = view.plugin(plugin);
        const line = instance?.line;
        const end = view.state.doc.lineAt(view.state.selection.main.head).to;
        if (!instance || !line || pos !== end || side < 0) return null;
        // The lens and other line-end widgets share the blame's offset, so a hover over
        // them resolves here too; only the label itself opens the commit tooltip.
        const target = instance.hoverTarget;
        if (!(target instanceof Element) || !target.closest(".cm-vcs-inline-blame")) return null;
        const message = await instance.message(line);
        if (view.plugin(plugin)?.line !== line) return null;
        return {
          pos: end,
          above: true,
          create() {
            const dom = document.createElement("div");
            dom.className = "cm-vcs-inline-blame-tooltip";
            dom.textContent = isUncommitted(line)
              ? message
              : `${line.author}\n${line.timeMs === null ? "" : new Date(line.timeMs).toLocaleString()}\n${line.commit}\n\n${message}`;
            return { dom };
          },
        };
      },
      {
        hideOnChange: true,
        hideOn: (tr) => tr.effects.some((effect) => effect.is(setInlineBlame)),
      },
    ),
    INLINE_BLAME_THEME,
  ];
}
