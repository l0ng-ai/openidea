/**
 * Zero-width joiners (U+200C ZWNJ, U+200D ZWJ) in text pasted from web pages.
 *
 * Next to a CJK character they join nothing, but WebKitGTK looks up a glyph for the
 * character and the joiner together and draws a box when its fallback font lacks the joiner
 * (#7019). There the joiner is split off as an empty widget, so the character is drawn on its
 * own. Between ASCII characters (or at a line edge) it is shown like the other invisible
 * characters. Next to any other non-ASCII character (Arabic, Indic scripts, emoji sequences)
 * it shapes its neighbours and stays as it is.
 */
import {
  type EditorView,
  Decoration,
  type DecorationSet,
  MatchDecorator,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { LONG_LINE_LIMIT } from "./longLineGuard";

const JOINER = /[‌‍]/g;

/** CJK ideographs, kana, Hangul, CJK and fullwidth punctuation (UTF-16 units; surrogates of the supplementary ideographs too). */
function isCjk(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xd840 && code <= 0xd87f) ||
    (code >= 0xdc00 && code <= 0xdfff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** A neighbour the joiner may shape: non-ASCII, not CJK, not another invisible format character. */
function shapes(code: number | undefined): boolean {
  if (code == null || code < 0x80 || isCjk(code)) return false;
  return !(code >= 0x200b && code <= 0x200f) && code !== 0xfeff;
}

export type JoinerKind = "keep" | "split" | "show";

/** How the joiner between `before` and `after` (UTF-16 code units; undefined at a line edge) is drawn. */
export function joinerKind(before: number | undefined, after: number | undefined): JoinerKind {
  if (shapes(before) || shapes(after)) return "keep";
  if ((before != null && isCjk(before)) || (after != null && isCjk(after))) return "split";
  return "show";
}

class SplitWidget extends WidgetType {
  override eq() {
    return true;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-zeroWidthJoiner";
    return span;
  }
  override ignoreEvent() {
    return false;
  }
}

class ShowWidget extends WidgetType {
  constructor(readonly code: number) {
    super();
  }
  override eq(other: ShowWidget) {
    return other.code === this.code;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-specialChar";
    span.textContent = "•";
    span.title = `\\u${this.code.toString(16)}`;
    span.setAttribute("aria-label", span.title);
    return span;
  }
  override ignoreEvent() {
    return false;
  }
}

const split = Decoration.replace({ widget: new SplitWidget() });
const shown = new Map([0x200c, 0x200d].map((c) => [c, Decoration.replace({ widget: new ShowWidget(c) })]));

const decorator = new MatchDecorator({
  regexp: JOINER,
  maxLength: LONG_LINE_LIMIT,
  decoration: (match, view, pos) => {
    const line = view.state.doc.lineAt(pos);
    if (line.length > LONG_LINE_LIMIT) return null;
    const at = pos - line.from;
    const before = at > 0 ? line.text.charCodeAt(at - 1) : undefined;
    const after = at + 1 < line.length ? line.text.charCodeAt(at + 1) : undefined;
    const kind = joinerKind(before, after);
    if (kind === "keep") return null;
    return kind === "split" ? split : (shown.get(match[0]!.charCodeAt(0)) ?? null);
  },
});

export const zeroWidthJoiners = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorator.createDeco(view);
    }
    update(update: ViewUpdate) {
      this.decorations = decorator.updateDeco(update, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);
