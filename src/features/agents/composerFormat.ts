import { type Extension, type Range, StateEffect, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type CodeToken, codeHighlighter } from "@/editor/lsp/markdown";
import { lineTokens } from "./composerEditor";
import { type Fence, fencedBlocks, fenceLabel, isQuoteLine, parseMention } from "./composerModel";
import { formatSpans, type TextRange } from "./messageFormat";
import { chipStyles } from "./ReferenceChip";

// ponytail: each change reads the whole draft (3 ms at this size); read only the changed lines if longer ones matter.
const MAX_LENGTH = 20_000;

const mark = Decoration.mark({ class: chipStyles.liveMark });
const content = {
  code: Decoration.mark({ class: chipStyles.code }),
  strong: Decoration.mark({ class: chipStyles.liveStrong }),
  heading: Decoration.mark({ class: chipStyles.liveStrong }),
  em: Decoration.mark({ class: chipStyles.liveEm }),
  bullet: null,
};

/** The Markdown a sent message will show, styled as typed: the marks stay, dimmed. */
function formatDraft(doc: Text, fences: readonly Fence[]): DecorationSet {
  // A `!` draft is a shell command.
  if (doc.line(1).text.startsWith("!")) return Decoration.none;
  const out: Range<Decoration>[] = [];
  const add = (deco: Decoration, from: number, to: number) => {
    if (to > from) out.push(deco.range(from, to));
  };
  // Like a sent message, each run of lines between code blocks and quotes is read on its own.
  const formatLines = (first: number, last: number) => {
    if (first > last) return;
    const start = doc.line(first).from;
    const text = doc.sliceString(start, doc.line(last).to);
    if (!/[*`#-]/.test(text)) return;
    const held: TextRange[] = [];
    const files: TextRange[] = [];
    for (let n = first; n <= last; n++)
      for (const token of lineTokens(doc, doc.line(n).from)) {
        const range = { from: token.from - start, to: token.to - start };
        if (token.kind === "file") {
          if (!parseMention(token.value)) continue;
          files.push(range);
        }
        held.push(range);
      }
    for (const { kind, from, to, inner } of formatSpans(text, held, files)) {
      add(mark, start + from, start + inner.from);
      const deco = content[kind];
      if (deco) add(deco, start + inner.from, start + inner.to);
      add(mark, start + inner.to, start + to);
    }
  };
  let first = 1;
  let fence = 0;
  for (let n = 1; n <= doc.lines; n++) {
    const block = fences[fence];
    if (block && n === block.open + 1) {
      formatLines(first, n - 1);
      n = block.close + 1;
      fence++;
    } else if (isQuoteLine(doc.line(n).text)) formatLines(first, n - 1);
    else continue;
    first = n + 1;
  }
  formatLines(first, doc.lines);
  return Decoration.set(out, true);
}

interface OpenCode {
  from: number;
  text: string;
  language: string;
}

/** The code of the ``` block the caret is in, when its language is known. */
function openCode(doc: Text, fences: readonly Fence[], head: number): OpenCode | null {
  for (const { open, close, info } of fences) {
    if (head <= doc.line(open + 1).from || head > doc.line(close + 1).to) continue;
    const { kind, language } = fenceLabel(info);
    if (kind !== "code" || !language || close <= open + 1) return null;
    const { from } = doc.line(open + 2);
    return { from, text: doc.sliceString(from, doc.line(close).to), language };
  }
  return null;
}

/** On Android CodeMirror reads what an input method wrote a frame after it ends; a dispatch before that would drop it. */
const AFTER_COMPOSITION_MS = 50;

const highlighted = StateEffect.define<{ from: number; tokens: readonly CodeToken[] }>();

class DraftFormat {
  marks: DecorationSet = Decoration.none;
  code: DecorationSet = Decoration.none;
  private doc: Text | null = null;
  private fences: readonly Fence[] = [];
  private open: OpenCode | null = null;
  private stale = false;
  private destroyed = false;

  constructor(view: EditorView) {
    this.format(view.state.doc);
    this.highlight(view);
  }

  update({ view, state, docChanged, selectionSet, changes, transactions }: ViewUpdate) {
    if (docChanged) {
      this.marks = this.marks.map(changes);
      this.code = this.code.map(changes);
    }
    if (docChanged || selectionSet) this.stale = true;
    for (const effect of transactions.flatMap((tr) => tr.effects))
      if (effect.is(highlighted)) {
        const { from, tokens } = effect.value;
        this.code = Decoration.set(
          tokens.map((t) => Decoration.mark({ class: t.cls }).range(from + t.from, from + t.to)),
          true,
        );
      }
    // New elements around the text an input method is composing would end the composition.
    if (view.compositionStarted || !this.stale) return;
    this.stale = false;
    if (state.doc !== this.doc) this.format(state.doc);
    this.highlight(view);
  }

  private format(doc: Text) {
    this.doc = doc;
    const short = doc.length <= MAX_LENGTH;
    this.fences = short ? fencedBlocks(doc.toString().split("\n")) : [];
    this.marks = short ? formatDraft(doc, this.fences) : Decoration.none;
  }

  /** Styles what an input method wrote, after the editor has read the last of it. */
  composed(view: EditorView) {
    setTimeout(() => {
      if (this.stale && !this.destroyed && !view.compositionStarted) view.dispatch({});
    }, AFTER_COMPOSITION_MS);
  }

  destroy() {
    this.destroyed = true;
  }

  /** Colours the open block; until that is done, what was coloured stays. */
  private highlight(view: EditorView) {
    const previous = this.open;
    const { doc, selection } = view.state;
    const code = openCode(doc, this.fences, selection.main.head);
    if (code && previous?.from === code.from && previous.text === code.text && previous.language === code.language)
      return;
    this.open = code;
    if (!code || code.language !== previous?.language) this.code = Decoration.none;
    if (!code) return;
    const isCurrent = () => !this.destroyed && this.open === code;
    void codeHighlighter(code.text, code.language, isCurrent).then((tokensIn) => {
      const tokens = tokensIn?.(0, code.text.length);
      if (!tokens || !isCurrent()) return;
      // The text changed since, in a composition: colour it once that ends.
      if (this.stale || view.compositionStarted) {
        this.open = null;
        this.stale = true;
      } else view.dispatch({ effects: highlighted.of({ from: code.from, tokens }) });
    });
  }
}

export function formatExtensions(): Extension {
  return ViewPlugin.fromClass(DraftFormat, {
    eventHandlers: {
      compositionend(_event, view) {
        this.composed(view);
      },
    },
    provide: (plugin) =>
      [(v: DraftFormat) => v.marks, (v: DraftFormat) => v.code].map((of) =>
        EditorView.decorations.of((view) => {
          const value = view.plugin(plugin);
          return value ? of(value) : Decoration.none;
        }),
      ),
  });
}
