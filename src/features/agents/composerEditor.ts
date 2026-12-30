/**
 * The composer's CodeMirror extensions. The text stays plain (`@src/a.rs:10-20`, `/triage`,
 * `> quote`) and is what's stored and sent; references to files of the draft are drawn as
 * chips over their text, commands tagged, and quote lines as a block without their `>`.
 *
 * A chip moves and deletes as one piece. Backspace right after one turns it back into its
 * text to edit (the completion opens on it); it folds again once the caret leaves it.
 *
 * Links to an issue, a pull request or a commit, and `[label](url)`, are chips too once the caret
 * leaves them: a click opens the page. Any other URL stays as written.
 *
 * A ``` block (pasted code or terminal output) is a card while the caret is outside it; a click
 * on the card, or the caret at its end, opens it as text, with its language above it to change.
 */
import { EditorState, StateEffect, StateField, type Extension, type Range, type Text } from "@codemirror/state";
import { invertedEffects } from "@codemirror/commands";
import { Decoration, EditorView, WidgetType, hoverTooltip, keymap, type DecorationSet } from "@codemirror/view";
import type { AgentCommand, AgentImage } from "@/bindings";
import { tx } from "@/platform/i18n";
import { iconNode } from "@/ui/iconNode";
import { openLanguagePopup } from "@/workbench/LanguagePopup";
import { shortcutLabel } from "@/platform/keymap";
import {
  commandArgHintAt,
  fencedBlocks,
  fenceLabel,
  fileRefOfMention,
  isQuoteLine,
  messageTokens,
  parseMention,
  type FileRef,
  type Mention,
} from "./composerModel";
import { fenceLanguages, languageTitle } from "./codeLanguages";
import { linkInfo, linkSpans } from "./composerLinks";
import { chipElement, chipStyles, codeCardElement, linkChipElement, openReference } from "./ReferenceChip";
import { imagePlaceholders, retainedImages } from "./composerImages";
import { imageSrc } from "./imageActions";
import styles from "./Composer.module.css";

export const setComposerImages = StateEffect.define<AgentImage[]>();
export const composerImages = StateField.define<{ images: AgentImage[]; marks: DecorationSet }>({
  create: () => ({ images: [], marks: Decoration.none }),
  update(previous, tr) {
    const input = tr.effects.find((effect) => effect.is(setComposerImages))?.value ?? previous.images;
    if (input === previous.images && !tr.docChanged) return previous;
    const text = tr.newDoc.toString();
    const images = retainedImages(text, input);
    const marks = Decoration.set(
      imagePlaceholders(text, images).map(({ from, to }) =>
        Decoration.mark({ class: styles.inlineImage }).range(from, to),
      ),
    );
    return { images, marks };
  },
});

export function composerImageExtensions(): Extension {
  return [
    composerImages,
    EditorView.decorations.from(composerImages, (value) => value.marks),
    EditorView.atomicRanges.of((view) => view.state.field(composerImages).marks),
    invertedEffects.of((tr) => {
      const before = tr.startState.field(composerImages).images;
      return before === tr.state.field(composerImages).images ? [] : [setComposerImages.of(before)];
    }),
    hoverTooltip((view, pos, side) => {
      const { doc } = view.state;
      const marker = imagePlaceholders(doc.toString(), view.state.field(composerImages).images).find(
        ({ from, to }) => (pos > from || (pos === from && side > 0)) && (pos < to || (pos === to && side < 0)),
      );
      if (!marker) return null;
      return {
        pos: marker.from,
        end: marker.to,
        above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = styles.inlineImagePreview!;
          const image = document.createElement("img");
          image.src = imageSrc(marker.image);
          image.alt = marker.image.name ?? tx("Image");
          dom.append(image);
          return { dom };
        },
      };
    }),
  ];
}

/** The draft's referenced files: mentions of these are chips. */
export const setReferences = StateEffect.define<readonly FileRef[]>();
const references = StateField.define<readonly FileRef[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setReferences)) return e.value;
    return value;
  },
});

/** Available slash commands: drives the inline argument hint after `/command `. */
export const setCommands = StateEffect.define<readonly AgentCommand[]>();
const commandsField = StateField.define<readonly AgentCommand[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCommands)) return e.value;
    return value;
  },
});

/** A reference or link drawn as a chip. */
interface Chip {
  from: number;
  to: number;
}

interface LineToken {
  kind: "file" | "command" | "link";
  from: number;
  to: number;
  value: string;
  /** A link's URL and label. */
  url?: string;
  label?: string | null;
}

/** `@`, `/` and link tokens of the line around `pos`, in document positions. */
export function lineTokens(doc: Text, pos: number): LineToken[] {
  const line = doc.lineAt(pos);
  const links: LineToken[] = linkSpans(line.text).map((l) => ({
    kind: "link",
    from: line.from + l.from,
    to: line.from + l.to,
    value: line.text.slice(l.from, l.to),
    url: l.url,
    label: l.label,
  }));
  const out: LineToken[] = [...links];
  let offset = line.from;
  for (const token of messageTokens(line.text)) {
    const from = offset;
    const to = offset + token.value.length;
    offset = to;
    // `@` or `/` inside a link (its label or URL) is part of it.
    if (token.kind === "text" || links.some((l) => from < l.to && to > l.from)) continue;
    out.push({ kind: token.kind, from, to, value: token.value });
  }
  return out.sort((a, b) => a.from - b.from);
}

const unfold = StateEffect.define<number>();
/** Start of the chip being edited as text, while the caret stays in it. */
const unfolded = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(unfold)) return e.value;
    if (value === null) return null;
    const start = tr.changes.mapPos(value, 1);
    const head = tr.state.selection.main.head;
    const token = lineTokens(tr.state.doc, start).find((t) => t.from === start && t.kind !== "command");
    return token && head > token.from && head <= token.to ? start : null;
  },
});

class ChipWidget extends WidgetType {
  constructor(
    readonly path: string,
    readonly mention: Mention,
    readonly text: string,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(other: ChipWidget) {
    return other.path === this.path && other.text === this.text && other.selected === this.selected;
  }
  updateDOM(dom: HTMLElement, _view: EditorView, from: ChipWidget) {
    if (from.path !== this.path || from.text !== this.text) return false;
    dom.classList.toggle(chipStyles.selected!, this.selected);
    return true;
  }
  toDOM(view: EditorView) {
    const chip: HTMLElement = chipElement(this.path, this.mention, () => removeChip(view, chip));
    chip.classList.toggle(chipStyles.selected!, this.selected);
    // Keep the editor's focus and caret; a click opens the file.
    chip.addEventListener("mousedown", (e) => e.preventDefault());
    chip.addEventListener("click", (e) => {
      e.stopPropagation();
      openReference(this.path, this.mention);
    });
    return chip;
  }
  ignoreEvent() {
    return true;
  }
}

/** Deletes the chip at `dom`, with the space typed after it. */
function removeChip(view: EditorView, dom: HTMLElement) {
  const from = view.posAtDOM(dom);
  const at = view.state.field(painted).chips.find((c) => c.from === from);
  if (!at) return;
  const end = view.state.sliceDoc(at.to, at.to + 1) === " " ? at.to + 1 : at.to;
  view.dispatch({ changes: { from: at.from, to: end }, userEvent: "delete" });
  view.focus();
}

class LinkChipWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly label: string | null,
    readonly selected: boolean,
  ) {
    super();
  }
  eq(other: LinkChipWidget) {
    return other.url === this.url && other.label === this.label && other.selected === this.selected;
  }
  updateDOM(dom: HTMLElement, _view: EditorView, from: LinkChipWidget) {
    if (from.url !== this.url || from.label !== this.label) return false;
    dom.classList.toggle(chipStyles.selected!, this.selected);
    return true;
  }
  toDOM(view: EditorView) {
    const chip: HTMLElement = linkChipElement(this.url, this.label, () => removeChip(view, chip));
    chip.classList.toggle(chipStyles.selected!, this.selected);
    // Keep the editor's focus and caret.
    chip.addEventListener("mousedown", (e) => e.preventDefault());
    return chip;
  }
  ignoreEvent() {
    return true;
  }
}

class CodeCardWidget extends WidgetType {
  constructor(
    readonly info: string,
    readonly body: string,
  ) {
    super();
  }
  eq(other: CodeCardWidget) {
    return other.info === this.info && other.body === this.body;
  }
  toDOM(view: EditorView) {
    const range = (dom: HTMLElement) => {
      const from = view.posAtDOM(dom);
      return view.state.field(painted).cards.find((c) => c.from === from) ?? null;
    };
    const card: HTMLElement = codeCardElement(
      this.info,
      this.body,
      () => {
        const at = range(card);
        if (at) view.dispatch({ selection: { anchor: at.to } });
        view.focus();
      },
      () => {
        const at = range(card);
        if (!at) return;
        const end = view.state.sliceDoc(at.to, at.to + 1) === "\n" ? at.to + 1 : at.to;
        view.dispatch({ changes: { from: at.from, to: end }, userEvent: "delete" });
        view.focus();
      },
    );
    return card;
  }
  ignoreEvent() {
    return true;
  }
}

/** The opening fence of the block being edited: its language, which a click changes. */
class LanguageWidget extends WidgetType {
  constructor(readonly language: string | null) {
    super();
  }
  eq(other: LanguageWidget) {
    return other.language === this.language;
  }
  toDOM(view: EditorView) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = chipStyles.codeLanguage!;
    button.append(languageTitle(this.language), iconNode("chevron-down", 12));
    button.setAttribute("aria-haspopup", "dialog");
    // The caret stays in the block, which would fold without it.
    button.addEventListener("mousedown", (e) => e.preventDefault());
    button.addEventListener("click", () => this.change(view, button));
    const keys = shortcutLabel("code.showIntentions");
    if (keys) button.title = keys;
    return button;
  }
  private change(view: EditorView, button: HTMLElement) {
    openLanguagePopup({
      title: tx("Code language"),
      current: this.language ?? "",
      languages: ["", ...fenceLanguages()].map((id) => ({ id, name: languageTitle(id || null) })),
      anchor: button,
      placement: "bottom-start",
      onChoose: (language) => {
        view.focus();
        if (!button.isConnected) return;
        const line = view.state.doc.lineAt(view.posAtDOM(button));
        const ticks = /^`+/.exec(line.text)?.[0];
        if (!ticks) return;
        view.dispatch({ changes: { from: line.from, to: line.to, insert: ticks + language }, userEvent: "input" });
      },
    });
  }
  ignoreEvent() {
    return true;
  }
}

class ArgHintWidget extends WidgetType {
  constructor(readonly hint: string) {
    super();
  }
  eq(other: ArgHintWidget) {
    return other.hint === this.hint;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = chipStyles.argHint!;
    el.setAttribute("aria-hidden", "true");
    el.textContent = this.hint;
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

const quoteMarker = Decoration.replace({});
/** The button that changes the language of the block the caret is in. */
export const codeLanguageButton = (box: Element | null): HTMLButtonElement | null =>
  box?.querySelector<HTMLButtonElement>(`.${chipStyles.codeLanguage}`) ?? null;

/** A fence line hidden while the caret edits inside its block (the text stays in the draft). */
const hiddenFenceLine = Decoration.line({ class: chipStyles.hiddenFence });
const hiddenFence = Decoration.replace({});

interface Painted {
  decorations: DecorationSet;
  atomic: DecorationSet;
  chips: readonly Chip[];
  cards: readonly { from: number; to: number }[];
}

function paint(state: EditorState): Painted {
  const refs = state.field(references);
  const editing = state.field(unfolded);
  const decorations: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const chips: Chip[] = [];
  const cards: { from: number; to: number }[] = [];
  const { doc } = state;
  const selection = state.selection.main;
  const head = selection.head;
  const selected = (token: LineToken) => !selection.empty && selection.from < token.to && selection.to > token.from;
  // Line numbers (1-based) inside ``` blocks: no chips or quotes there.
  const coded = new Set<number>();
  for (const fence of fencedBlocks(doc.toString().split("\n"))) {
    const from = doc.line(fence.open + 1).from;
    const to = doc.line(fence.close + 1).to;
    for (let n = fence.open + 1; n <= fence.close + 1; n++) coded.add(n);
    const isPlainMarkdown = fence.info.trim() === "";
    if (isPlainMarkdown || (head > from && head <= to)) {
      // Hide both fence lines while the caret edits inside the block (and always for plain
      // markdown blocks, which stay as a shaded rounded zone instead of collapsing to a card).
      // While the caret is in the block its opening fence shows the language instead.
      const label = fenceLabel(fence.info);
      const header = head > from && head <= to && label.kind === "code";
      for (let n = fence.open + 1; n <= fence.close + 1; n++) {
        const line = doc.line(n);
        const isFence = n === fence.open + 1 || n === fence.close + 1;
        if (header && n === fence.open + 1) {
          const cls = `${chipStyles.codeBlock} ${chipStyles.codeBlockFirst}`;
          decorations.push(Decoration.line({ class: cls }).range(line.from));
          const widget = new LanguageWidget(label.language);
          decorations.push(Decoration.replace({ widget }).range(line.from, line.to));
          continue;
        }
        if (isFence) {
          decorations.push(hiddenFenceLine.range(line.from));
          if (line.length > 0) decorations.push(hiddenFence.range(line.from, line.to));
          continue;
        }
        const cls = [
          chipStyles.codeBlock,
          !header && n === fence.open + 2 ? chipStyles.codeBlockFirst : "",
          n === fence.close ? chipStyles.codeBlockLast : "",
        ]
          .filter(Boolean)
          .join(" ");
        decorations.push(Decoration.line({ class: cls }).range(line.from));
      }
      continue;
    }
    const body =
      fence.close > fence.open + 1 ? doc.sliceString(doc.line(fence.open + 2).from, doc.line(fence.close).to) : "";
    const card = Decoration.replace({ widget: new CodeCardWidget(fence.info, body), block: true });
    decorations.push(card.range(from, to));
    atomic.push(card.range(from, to));
    cards.push({ from, to });
  }
  for (let n = 1; n <= doc.lines; n++) {
    if (coded.has(n)) continue;
    const line = doc.line(n);
    if (isQuoteLine(line.text)) {
      const prev = n > 1 && isQuoteLine(doc.line(n - 1).text);
      const next = n < doc.lines && isQuoteLine(doc.line(n + 1).text);
      const cls = [chipStyles.quoteLine, !prev && chipStyles.quoteFirst, !next && chipStyles.quoteLast];
      decorations.push(Decoration.line({ class: cls.filter(Boolean).join(" ") }).range(line.from));
      const marker = line.text.startsWith("> ") ? 2 : 1;
      decorations.push(quoteMarker.range(line.from, line.from + marker));
      atomic.push(quoteMarker.range(line.from, line.from + marker));
    }
    for (const token of lineTokens(doc, line.from)) {
      if (token.kind === "command") {
        decorations.push(Decoration.mark({ class: chipStyles.command }).range(token.from, token.to));
        continue;
      }
      if (token.kind === "link") {
        // A chip of a plain page would hide the scheme and the query and say nothing more.
        const plain = !token.label && linkInfo(token.url!).kind === "web";
        // Still being typed or pasted (the caret at its end), or opened to edit: as text.
        if (plain || editing === token.from || (selection.empty && head > token.from && head <= token.to)) {
          decorations.push(Decoration.mark({ class: chipStyles.pending }).range(token.from, token.to));
          continue;
        }
        const chip = Decoration.replace({
          widget: new LinkChipWidget(token.url!, token.label ?? null, selected(token)),
        });
        decorations.push(chip.range(token.from, token.to));
        atomic.push(chip.range(token.from, token.to));
        chips.push({ from: token.from, to: token.to });
        continue;
      }
      const mention = parseMention(token.value);
      const ref = mention && fileRefOfMention(refs, mention.rel);
      if (!mention || !ref || editing === token.from) {
        decorations.push(Decoration.mark({ class: chipStyles.pending }).range(token.from, token.to));
        continue;
      }
      const chip = Decoration.replace({
        widget: new ChipWidget(ref.path, mention, token.value, selected(token)),
      });
      decorations.push(chip.range(token.from, token.to));
      atomic.push(chip.range(token.from, token.to));
      chips.push({ from: token.from, to: token.to });
    }
  }
  const argHint = commandArgHintAt(doc.toString(), head, state.field(commandsField));
  if (argHint) {
    decorations.push(Decoration.widget({ widget: new ArgHintWidget(argHint), side: 1 }).range(head));
  }
  return {
    decorations: Decoration.set(decorations, true),
    atomic: Decoration.set(atomic, true),
    chips,
    cards,
  };
}

const painted = StateField.define<Painted>({
  create: paint,
  update(value, tr) {
    // A ``` block opens while the caret is in it; a link is text while the caret is at its end;
    // a leading `/command ` shows its inline argument hint only while the caret sits at the end.
    const doc = tr.selection && tr.state.doc.toString();
    const selectionSensitive = !!doc && (doc.includes("```") || doc.includes("://") || doc.trimStart().startsWith("/"));
    const changed =
      tr.docChanged ||
      selectionSensitive ||
      (tr.selection &&
        value.chips.length > 0 &&
        (!tr.startState.selection.main.empty || !tr.newSelection.main.empty)) ||
      tr.effects.some((e) => e.is(setReferences) || e.is(setCommands) || e.is(unfold)) ||
      tr.startState.field(unfolded) !== tr.state.field(unfolded);
    return changed ? paint(tr.state) : value;
  },
  provide: (f) => [
    EditorView.decorations.from(f, (p) => p.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
  ],
});

/** Backspace right after a chip turns it back into its text. */
const unfoldOnBackspace = keymap.of([
  {
    key: "Backspace",
    run(view) {
      const sel = view.state.selection.main;
      if (!sel.empty) return false;
      const chip = view.state.field(painted).chips.find((c) => c.to === sel.head);
      if (!chip) return false;
      view.dispatch({ effects: unfold.of(chip.from), userEvent: "unfold" });
      return true;
    },
  },
]);

export function referenceExtensions(): Extension {
  return [references, commandsField, unfolded, painted, unfoldOnBackspace];
}

const autoDirectionLine = Decoration.line({ attributes: { dir: "auto" } });

/** Each line takes the direction of its first strong character: Persian, Arabic or Hebrew lines run right to left. */
export function lineDirectionExtensions(): Extension {
  return [
    EditorView.perLineTextDirection.of(true),
    EditorView.decorations.compute(["doc"], (state) => {
      const lines: Range<Decoration>[] = [];
      for (let n = 1; n <= state.doc.lines; n++) lines.push(autoDirectionLine.range(state.doc.line(n).from));
      return Decoration.set(lines);
    }),
  ];
}

interface TouchSuggestion {
  text: string;
  useLabel: string;
  useHint: string;
  onUse(): void;
  /** Position among several suggestions (`1/3`), or null for a single one. */
  count: string | null;
  nextHint: string;
  onNext(): void;
}

class TouchSuggestionWidget extends WidgetType {
  constructor(private readonly suggestion: TouchSuggestion) {
    super();
  }
  toDOM() {
    const { text, useLabel, useHint, onUse, count, nextHint, onNext } = this.suggestion;
    const wrap = document.createElement("span");
    wrap.className = styles.ghostTouch ?? "";
    wrap.setAttribute("data-prompt-suggestion", "");
    const button = (label: string, hint: string, run: () => void) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = styles.ghostButton ?? "";
      el.textContent = label;
      el.setAttribute("aria-label", hint);
      // Keeps the focus, and with it the on-screen keyboard, as it was.
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", run);
      return el;
    };
    wrap.append(document.createTextNode(text), button(useLabel, useHint, onUse));
    if (count) wrap.append(button(count, nextHint, onNext));
    return wrap;
  }
  /** The caret of the empty box stands before the text, one line high. */
  coordsAt(dom: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(dom.firstChild!);
    const rect = range.getClientRects()[0];
    if (!rect) return null;
    const x = getComputedStyle(dom).direction === "rtl" ? rect.right : rect.left;
    return { left: x, right: x, top: rect.top, bottom: rect.bottom };
  }
  ignoreEvent(e: Event) {
    return e.target instanceof Element && !!e.target.closest("button");
  }
}

/**
 * A prompt suggestion in the empty box of a touch device, whose on-screen keyboard has no Tab:
 * a button or Space uses it, and tapping the count shows the next one.
 */
export function touchSuggestion(suggestion: TouchSuggestion): Extension {
  const widget = Decoration.set(Decoration.widget({ widget: new TouchSuggestionWidget(suggestion), side: 1 }).range(0));
  return [
    EditorView.decorations.of((view) => (view.state.doc.length ? Decoration.none : widget)),
    EditorView.contentAttributes.of({ "aria-placeholder": suggestion.text }),
    // The inserted text, not the key: on-screen keyboards often send no usable keydown for Space.
    EditorView.inputHandler.of((view, _from, _to, text) => {
      if (view.state.doc.length || view.composing || !/^[ \u00a0\u3000]$/.test(text)) return false;
      suggestion.onUse();
      return true;
    }),
  ];
}
