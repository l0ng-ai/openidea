import { StateEffect, StateField, findClusterBreak, type Text, type Range as DecorationRange } from "@codemirror/state";
import {
  Decoration,
  ViewPlugin,
  type ViewUpdate,
  EditorView,
  WidgetType,
  hoverTooltip,
  closeHoverTooltip,
  activateHover,
  type DecorationSet as CmDecorations,
  type Tooltip,
} from "@codemirror/view";
import type { CardAction, Decoration as PluginDecoration, DecorationSet, Range } from "@/bindings";
import { registerEditorContribution, useEditorRegistry, type EditorDocContext } from "@/editor/api";
import { cardActionRow, resizableDecorationHover } from "./decorationHover";
import { highlightInto, loadMarkdown, markupToHtml, renderMarkup } from "@/editor/lsp/markdown";
import { foldChipWidth } from "@/editor/core/cm/folding";
import { executeAction } from "@/platform/actions";
import { commands, isTauri } from "@/platform/ipc";
import { logError } from "@/platform/errorLog";
import { useProject } from "@/platform/project";
import { addPathIconProvider, bumpFileIconRevision } from "@/ui";
import { setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import { isLive, usePlugins } from "./store";
import { updateEditorNotices } from "./editorNotices";
import { pluginActionId } from "./corePoints";
import styles from "./decorations.module.css";

const snapshots = new Map<string, DecorationSet[]>();
const pluginIcons = new Map<string, Map<string, string>>();
let removePathIcons: (() => void) | null = null;
const refresh = StateEffect.define<null>();
const versions = new Map<string, number>();

function resolvePluginPathIcon(path: string): string | null {
  for (const map of pluginIcons.values()) {
    const icon = map.get(path);
    if (icon) return icon;
  }
  return null;
}

function syncPathIconProvider(changed: boolean) {
  let hasAny = false;
  for (const map of pluginIcons.values()) {
    if (map.size > 0) {
      hasAny = true;
      break;
    }
  }
  if (hasAny && !removePathIcons) {
    removePathIcons = addPathIconProvider(resolvePluginPathIcon);
  } else if (!hasAny && removePathIcons) {
    const dispose = removePathIcons;
    removePathIcons = null;
    dispose();
  } else if (changed) {
    bumpFileIconRevision();
  }
}
const colors: Record<string, string> = {
  highlight: "var(--accent)",
  search: "var(--fg-search-match)",
  added: "var(--vcs-added)",
  modified: "var(--vcs-modified)",
  removed: "var(--vcs-deleted)",
  warning: "var(--warning)",
  error: "var(--danger)",
  info: "var(--info)",
  typo: "var(--wave-typo)",
  weak: "var(--fg-weak-warning)",
  underline: "var(--fg-editor)",
  strikethrough: "var(--fg-editor)",
  muted: "var(--fg-muted)",
};
const fontFamilies: Record<string, string> = {
  editor: "var(--openidea-editor-font, var(--font-mono))",
  monospace: "var(--font-mono)",
  ui: "var(--font-ui)",
};
const fontWeights: Record<string, string> = {
  normal: "400",
  medium: "500",
  semibold: "600",
  bold: "700",
};
const fontStyles: Record<string, string> = {
  normal: "normal",
  italic: "italic",
};

function currentSets(sets: DecorationSet[], tree: boolean) {
  // Editor annotations follow the file, so a set applies wherever its file is open —
  // including a file outside this window's project. Tree decorations are per root.
  if (!tree) return sets;
  const root = useProject.getState().project?.root;
  return sets.filter((s) => s.root === root);
}

function mapsEqual(a: Map<string, string> | undefined, b: Map<string, string>): boolean {
  if (!a) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const [k, v] of b) if (a.get(k) !== v) return false;
  return true;
}

function updateTree(plugin: string, sets: DecorationSet[]) {
  const items = new Map<string, FileDecoration>();
  const icons = new Map<string, string>();
  for (const s of currentSets(sets, true)) {
    if (!s.tree || !s.file) continue;
    const path = String(s.path).replace(/\\/g, "/");
    if (s.file.icon) {
      icons.set(path, `ext:fileIcon/${plugin}/${s.file.icon}`);
    }
    if (Object.hasOwn(colors, s.file.style) || s.file.note || (s.file.icon && s.file.tooltip)) {
      items.set(s.path, {
        color: Object.hasOwn(colors, s.file.style) ? colors[s.file.style] : undefined,
        badge: s.file.badge ?? undefined,
        tooltip: s.file.tooltip ?? undefined,
        faded: s.file.style === "muted",
        error: s.file.style === "error",
        // A note: muted text after the name, like the VCS branch of a root.
        suffix: s.file.note ? [{ text: s.file.note }] : undefined,
      });
    }
  }
  const prevIcons = pluginIcons.get(plugin);
  const iconsChanged = !mapsEqual(prevIcons, icons);
  if (icons.size > 0) pluginIcons.set(plugin, icons);
  else pluginIcons.delete(plugin);
  syncPathIconProvider(iconsChanged);
  setFileDecorations(`plugin:${plugin}`, items);
}

/** Replace a plugin's snapshots. Project roots are filtered on every render. */
export function setPluginDecorations(plugin: string, sets: DecorationSet[]) {
  versions.set(plugin, (versions.get(plugin) ?? 0) + 1);
  const previous = snapshots.get(plugin) ?? [];
  snapshots.set(plugin, sets);
  if (updateEditorNotices(plugin, sets)) {
    // A notice publication carries the whole snapshot. Replaying unchanged ranges
    // would move marks mapped through unsaved edits back to their original offsets.
    const other = (s: DecorationSet) => !s.notice;
    if (JSON.stringify(previous.filter(other)) === JSON.stringify(sets.filter(other))) return;
  }
  updateTree(plugin, sets);
  refreshOpenHovers(plugin);
  for (const editor of useEditorRegistry.getState().editors) editor.view.dispatch({ effects: refresh.of(null) });
}

function offset(doc: Text, pos: Range["start"]): number | null {
  if (pos.line >= doc.lines) return null;
  const line = doc.line(pos.line + 1);
  return pos.col <= line.length ? line.from + pos.col : null;
}

/** An element's own custom property in px (its anchor offset), or 0. */
function offsetOf(el: HTMLElement, property: string): number {
  return Number.parseFloat(getComputedStyle(el).getPropertyValue(property)) || 0;
}

/** A host-validated `set-styled` color; anything else is dropped rather than injected into a style. */
const HEX_COLOR = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;

function hexColor(color: string | null | undefined): string | null {
  return color && HEX_COLOR.test(color) ? color : null;
}

/** Inline CSS for an item's own colors (API 1.17), or null. */
function colorStyle(item: PluginDecoration, background: boolean): string | null {
  const foreground = hexColor(item.colors?.foreground);
  const fill = background ? hexColor(item.colors?.background) : null;
  const css = [foreground && `color: ${foreground}`, fill && `background-color: ${fill}`].filter(Boolean);
  return css.length ? `${css.join("; ")};` : null;
}

/** A validated percentage font size (API 1.26), or null. */
function fontSizePercent(size: number | null | undefined): number | null {
  return typeof size === "number" && Number.isInteger(size) && size >= 50 && size <= 200 ? size : null;
}

/** Inline CSS for an item's typography override (API 1.26), or null. Unset dimensions emit nothing. */
function fontStyle(item: PluginDecoration): string | null {
  const font = item.font;
  if (!font) return null;
  const css: string[] = [];
  const family = font.family ? fontFamilies[font.family] : null;
  if (family) css.push(`font-family: ${family}`);
  const size = fontSizePercent(font.sizePercent);
  if (size != null) css.push(`font-size: ${size}%`);
  const weight = font.weight ? fontWeights[font.weight] : null;
  if (weight) css.push(`font-weight: ${weight}`);
  const style = font.style ? fontStyles[font.style] : null;
  if (style) css.push(`font-style: ${style}`);
  return css.length ? `${css.join("; ")};` : null;
}

/** Combines optional inline declarations, or null when there are none. */
function joinCss(...parts: (string | null)[]): string | null {
  const css = parts.filter(Boolean).join(" ");
  return css || null;
}

/** A label's own colors (API 1.25) and typography (API 1.26), as the custom properties its `::before` reads. */
function labelStyle(item: PluginDecoration): string | null {
  const foreground = hexColor(item.colors?.foreground);
  const background = hexColor(item.colors?.background);
  const css = [foreground && `--label-fg: ${foreground}`, background && `--label-bg: ${background}`].filter(Boolean);
  const font = item.font;
  if (font) {
    const family = font.family ? fontFamilies[font.family] : null;
    if (family) css.push(`--label-font-family: ${family}`);
    const size = fontSizePercent(font.sizePercent);
    if (size != null) css.push(`--label-font-size: ${size}%`);
    const weight = font.weight ? fontWeights[font.weight] : null;
    if (weight) css.push(`--label-font-weight: ${weight}`);
    const style = font.style ? fontStyles[font.style] : null;
    if (style) css.push(`--label-font-style: ${style}`);
  }
  return css.length ? `${css.join("; ")};` : null;
}

/** The class an editor item renders with: a palette style, or none for an item that brings its own colors. */
function itemClass(item: PluginDecoration): string | null {
  if (item.label) return "";
  if (Object.hasOwn(colors, item.style)) return styles[item.style] ?? "";
  return item.style === "" && (colorStyle(item, true) || fontStyle(item)) ? "" : null;
}

/**
 * An inline label (API 1.25 `set-labels`) at a line end, where there is no character to carry it:
 * an empty inline span, so it adds no break opportunity and wraps with the text before it.
 */
class LabelEnd extends WidgetType {
  constructor(
    readonly text: string,
    readonly css: string | null,
    readonly flip: boolean,
  ) {
    super();
  }
  eq(other: LabelEnd) {
    return other.text === this.text && other.css === this.css && other.flip === this.flip;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = (styles.label ?? "") + (this.flip ? ` ${styles.labelFlip ?? ""}` : "");
    span.dataset.label = this.text;
    if (this.css) span.style.cssText = this.css;
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

class AfterText extends WidgetType {
  /** Last offset applied, so the observer does not rewrite the style on every keystroke. */
  private appliedWidth = -1;
  private observer: MutationObserver | undefined;

  constructor(
    readonly text: string,
    readonly style: string,
    readonly hover: string | null,
    readonly markdown: string | null,
    readonly css: string | null = null,
  ) {
    super();
  }
  override eq(other: AfterText) {
    return (
      this.text === other.text &&
      this.style === other.style &&
      this.hover === other.hover &&
      this.markdown === other.markdown &&
      this.css === other.css
    );
  }
  /**
   * Line-end annotations stack left to right: the code-vision git hint, every plugin message on
   * the line, then the inline blame. Each message steps past the hint and its predecessors on the
   * inner box's offset, not the anchor's margin: a margin would shift the in-flow siblings (the
   * blame) too, and the blame would count them a second time. Neighbours can appear (or go away)
   * after this widget mounted, hence the observer below.
   */
  private stepPastLineEnd(el: HTMLElement) {
    const line = el.closest(".cm-line");
    const inner = el.firstElementChild as HTMLElement | null;
    if (!line || !inner) return;
    const own = offsetOf(el, "--openidea-message-offset");
    const hint = line.querySelector<HTMLElement>(".cm-openidea-lensInlineInner");
    // A folded chip drawn after this anchor paints under the box; step past it first (folding.ts).
    let width = foldChipWidth(el);
    // The hint's inner box sits `--openidea-hint-offset` past its zero-width anchor.
    if (hint) width += Math.round(hint.getBoundingClientRect().width) + offsetOf(hint, "--openidea-hint-offset");
    // Every message before this one adds its own width and offset.
    for (const other of line.querySelectorAll<HTMLElement>(".cm-plugin-after")) {
      if (other === el || other.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) continue;
      const box = other.firstElementChild;
      if (box) width += Math.round(box.getBoundingClientRect().width) + offsetOf(other, "--openidea-message-offset");
    }
    if (width === this.appliedWidth) return;
    this.appliedWidth = width;
    // The stylesheet parks the message `own` past the anchor; shift it past the chain too.
    if (width) inner.style.left = `${width + own}px`;
    else inner.style.removeProperty("left");
  }
  override toDOM() {
    // A zero-width anchor with the message in an absolutely positioned inner box, the way the
    // code-vision hint is drawn: the annotation takes no part in the line's flow, so it neither
    // stretches the line nor moves the caret at the line end.
    const span = document.createElement("span");
    span.className = styles.after ?? "";
    // A stable hook for the inline blame, which steps past this message (inlineBlame.ts).
    span.classList.add("cm-plugin-after");
    const text = document.createElement("span");
    text.className = `${styles.afterInner ?? ""} ${this.style}`;
    text.textContent = this.text;
    if (this.css) text.style.cssText = this.css;
    // The Markdown hover card replaces the native tooltip; two would stack.
    if (this.hover && !this.markdown) text.title = this.hover;
    span.appendChild(text);
    // The element is only measurable once CodeMirror has inserted it: defer to the next task, not a
    // nested frame, so a widget that goes away first simply skips.
    setTimeout(() => {
      if (!span.isConnected) return;
      this.stepPastLineEnd(span);
      const line = span.closest(".cm-line");
      if (!line) return;
      this.observer = new MutationObserver(() => this.stepPastLineEnd(span));
      this.observer.observe(line, { childList: true, subtree: true, characterData: true });
    }, 0);
    return span;
  }
  override destroy() {
    this.observer?.disconnect();
    this.observer = undefined;
  }
}

/**
 * A Markdown hover placed on a range (and its `after` label). `label` is where the label is
 * drawn: the end of the line its range ends on, re-derived on every edit so the label stays
 * glued to that line (see the field's update below).
 */
interface PlacedHover {
  plugin: string;
  path: string;
  range: Range;
  from: number;
  to: number;
  /** The end of the line the label is drawn on (the widget anchor; AfterText). */
  label: number;
  after: string | null;
  markdown: string;
  actions: CardAction[];
}

/** One placed snapshot item: the mapped range plus everything needed to re-place its drawing. */
interface Piece {
  plugin: string;
  /** The range as the plugin published it, for matching a later snapshot (refreshedCard). */
  range: Range;
  from: number;
  to: number;
  /** The 1-based line the item's `after` label is drawn on. */
  line: number;
  after: string | null;
  className: string | null;
  hover: string | null;
  markdown: string;
  actions: CardAction[];
  css: string | null;
  markCss: string | null;
  /** An inline label's text, drawn over the text at `from`. */
  label: string | null;
}

/** The end of a line by number, clamped to the document (edits may have removed lines). */
function lineEnd(doc: Text, line: number): number {
  return doc.line(Math.min(Math.max(line, 1), doc.lines)).to;
}

/** A hover card that is open now; refreshed when its plugin pushes new data. */
interface OpenHover {
  plugin: string;
  path: string;
  range: Range;
  after: string | null;
  close: () => void;
  uiMode: EditorDocContext["uiMode"];
  /** Rebuild the body (action row + Markdown) for republished data. */
  refresh: (markdown: string, actions: CardAction[]) => void;
}

const openHovers = new Set<OpenHover>();

function sameRange(a: Range, b: Range) {
  return (
    a.start.line === b.start.line && a.start.col === b.start.col && a.end.line === b.end.line && a.end.col === b.end.col
  );
}

/** The conversation a plugin now has for an open card, if it is still there. */
function refreshedCard(card: OpenHover): { markdown: string; actions: CardAction[] } | null {
  for (const set of currentSets(snapshots.get(card.plugin) ?? [], false))
    if (!set.tree && set.path === card.path)
      for (const item of set.items)
        if (
          item.markdownHover &&
          itemClass(item) != null &&
          item.after === card.after &&
          sameRange(item.range, card.range)
        )
          return { markdown: item.markdownHover, actions: item.actions ?? [] };
  return null;
}

/** Plugin Markdown has no authority to load resources from the workbench. */
function withoutPluginResources(html: string): string {
  // Template contents are inert: strip resources before they enter the rendered DOM.
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll("img, picture, audio, video, source, track"))
    element.remove();
  for (const element of template.content.querySelectorAll("[src], [srcset], [poster], [background]")) {
    for (const attribute of ["src", "srcset", "poster", "background"]) element.removeAttribute(attribute);
  }
  return template.innerHTML;
}

/** Keep the shared renderer's links/styles without its unfiltered async Markdown rewrite. */
function renderPluginMarkdown(value: string, language: string | null): HTMLElement {
  const dom = renderMarkup({ kind: "plaintext", value: "" }, language);
  let rendered: string | undefined;
  const update = () => {
    const html = withoutPluginResources(markupToHtml({ kind: "markdown", value }));
    if (html === rendered) return;
    rendered = html;
    dom.innerHTML = html;
    for (const code of dom.querySelectorAll<HTMLElement>("pre > code")) {
      const declared = [...code.classList].find((name) => name.startsWith("language-"));
      const text = (code.textContent ?? "").replace(/\n+$/, "");
      code.textContent = text;
      void highlightInto(code, text, declared?.slice("language-".length) ?? language);
    }
  };
  update();
  void loadMarkdown()
    .then(update)
    .catch((error: unknown) => logError("cannot render plugin Markdown", error));
  return dom;
}

/** Replace the content of cards whose labels were published again. */
function refreshOpenHovers(plugin: string) {
  for (const card of openHovers) {
    if (card.plugin !== plugin) continue;
    const next = refreshedCard(card);
    if (next) card.refresh(next.markdown, next.actions);
    else card.close();
  }
}

interface PlacedDecorations {
  decorations: CmDecorations;
  hovers: PlacedHover[];
  /** One entry per placed snapshot item; positions are mapped piece by piece (see update). */
  pieces: Piece[];
  /** Labels drawn leftwards from their character, which would cross the text's right edge (see labelEdges). */
  flipped: ReadonlySet<number>;
}

const setFlippedLabels = StateEffect.define<ReadonlySet<number>>();

/** A label's width in columns: East Asian wide characters take two. */
const labelColumns = (text: string) => [...text].reduce((n, c) => n + ((c.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1), 0);

export function decorationExtension(ctx: EditorDocContext) {
  const field = StateField.define<PlacedDecorations>({
    create: (state) => build(state.doc),
    update: (value, tr) => {
      // The text is unchanged, so last measure's flips still hold until the next one corrects them.
      if (tr.effects.some((e) => e.is(refresh))) return build(tr.state.doc, value.flipped);
      const flip = tr.effects.find((e) => e.is(setFlippedLabels));
      if (!tr.docChanged) {
        if (!flip) return value; // A caret move must not drop the hover data.
        const marks: DecorationRange<Decoration>[] = [];
        const hovers: PlacedHover[] = [];
        place(value.pieces, tr.state.doc, marks, hovers, flip.value);
        return { decorations: Decoration.set(marks, true), hovers, pieces: value.pieces, flipped: flip.value };
      }
      // Plugin snapshots hold stale (line, col) data until republished, so a plain rebuild
      // would anchor marks back to pre-edit columns. Positions are mapped instead — piece by
      // piece — with one exception: an `after` label is glued to the end of its line, while
      // CodeMirror maps a `side: 1` point widget across an insertion typed at its position
      // (which would walk the lens into the line an Enter creates). The label follows the
      // range's end (mapped close to the text, before an insertion at its edge), so it stays
      // on its line across Enter there and still moves with the text when the line is split
      // inside the range. Everything is re-placed from the mapped pieces.
      const marks: DecorationRange<Decoration>[] = [];
      const hovers: PlacedHover[] = [];
      const pieces: Piece[] = [];
      const mappedFlips = new Set<number>();
      for (const piece of value.pieces) {
        const to = tr.changes.mapPos(piece.to, -1);
        // An empty range (a point annotation) stays a point before what is typed at it.
        const from = piece.from === piece.to ? to : tr.changes.mapPos(piece.from, 1);
        if (from > to) continue; // The edit deleted the item's text: drop it until republish.
        if (piece.label != null && piece.from < piece.to && from === to) continue; // Its character too.
        if (value.flipped.has(piece.from)) mappedFlips.add(from);
        pieces.push({ ...piece, from, to, line: tr.newDoc.lineAt(to).number });
      }
      const flipped = flip?.value ?? mappedFlips;
      place(pieces, tr.newDoc, marks, hovers, flipped);
      return { decorations: Decoration.set(marks, true), hovers, pieces, flipped };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });

  const place = (
    pieces: Piece[],
    doc: Text,
    marks: DecorationRange<Decoration>[],
    hovers: PlacedHover[],
    flipped: ReadonlySet<number>,
  ) => {
    for (const piece of pieces) {
      const { from, to } = piece;
      const label = lineEnd(doc, piece.line);
      if (piece.markdown) {
        hovers.push({
          plugin: piece.plugin,
          path: ctx.path,
          range: piece.range,
          from,
          to,
          label,
          after: piece.after,
          markdown: piece.markdown,
          actions: piece.actions,
        });
      }
      if (piece.label != null) {
        // The label covers the character it marks: a `::before` on that character's own span,
        // so it moves with it through wrapping, folding and zoom.
        if (from < to) {
          const attributes: Record<string, string> = { "data-label": piece.label };
          if (piece.markCss) attributes.style = piece.markCss;
          const flip = flipped.has(from) ? ` ${styles.labelFlip ?? ""}` : "";
          marks.push(Decoration.mark({ class: (styles.label ?? "") + flip, attributes }).range(from, to));
        } else {
          marks.push(
            Decoration.widget({ widget: new LabelEnd(piece.label, piece.markCss, flipped.has(from)), side: 1 }).range(
              from,
            ),
          );
        }
        continue;
      }
      if (from < to) {
        marks.push(
          Decoration.mark({
            class: piece.className ?? "",
            attributes: {
              ...(piece.hover && !piece.markdown ? { title: piece.hover } : {}),
              ...(piece.markCss ? { style: piece.markCss } : {}),
            },
          }).range(from, to),
        );
      }
      if (piece.after) {
        // The message belongs at the line end even when the diagnostic's range ends mid-line
        // (a typo in the middle of a long line). `side: 1` keeps it after the caret there; the
        // inline blame steps past it, so: git hint | lens | blame.
        marks.push(
          Decoration.widget({
            widget: new AfterText(piece.after, piece.className ?? "", piece.hover, piece.markdown, piece.css),
            side: 1,
          }).range(label),
        );
      }
    }
  };

  const build = (doc: Text, flipped: ReadonlySet<number> = new Set()): PlacedDecorations => {
    const marks: DecorationRange<Decoration>[] = [];
    const hovers: PlacedHover[] = [];
    const pieces: Piece[] = [];
    for (const [plugin, sets] of snapshots)
      for (const set of currentSets(sets, false))
        if (!set.tree && String(set.path) === String(ctx.path)) {
          for (const item of set.items) {
            const className = itemClass(item);
            if (className == null) continue;
            let from = offset(doc, item.range.start),
              to = offset(doc, item.range.end);
            if (from == null || to == null || from > to) continue;
            const line = item.label ? doc.lineAt(from) : null;
            if (line && from < line.to) {
              // A label marks the whole grapheme at its position (an emoji sequence, a letter with its
              // accents): a span around part of one would change its shape.
              const end = findClusterBreak(line.text, from - line.from);
              from = line.from + findClusterBreak(line.text, end, false);
              to = line.from + end;
            }
            pieces.push({
              plugin,
              range: item.range,
              from,
              to,
              line: doc.lineAt(to).number,
              after: item.after,
              className,
              hover: item.hover,
              markdown: item.markdownHover || "",
              actions: item.actions ?? [],
              css: joinCss(colorStyle(item, false), fontStyle(item)),
              markCss: item.label ? labelStyle(item) : joinCss(colorStyle(item, true), fontStyle(item)),
              label: item.label ?? null,
            });
          }
        }
    place(pieces, doc, marks, hovers, flipped);
    return { decorations: Decoration.set(marks, true), hovers, pieces, flipped };
  };

  const tooltip: ReturnType<typeof hoverTooltip> = hoverTooltip(
    markdownHover(
      field,
      ctx,
      (view) => view.dispatch({ effects: closeHoverTooltip(tooltip) }),
      (view, pos, side) => activateHover(view, pos, side, { tooltip }),
    ),
    { hideOnChange: true },
  );
  // Like AceJump's tags, a label that would cross the text's right edge is drawn leftwards from its
  // character, so it never widens the scroll area. Read from the drawn labels, only while there are any.
  const labelEdges = ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        this.check(view);
      }
      // Any update may move a label (an inlay hint arriving before it, say), so every one is checked.
      update(u: ViewUpdate) {
        this.check(u.view);
      }
      check(view: EditorView) {
        const { pieces, flipped } = view.state.field(field);
        if (!flipped.size && !pieces.some((p) => p.label != null)) return;
        view.requestMeasure({
          key: this,
          read: (v) => {
            const right = v.contentDOM.getBoundingClientRect().right;
            const next = new Set<number>();
            for (const el of v.contentDOM.querySelectorAll<HTMLElement>(`.${styles.label}[data-label]`)) {
              const left = el.getBoundingClientRect().left;
              const guess = labelColumns(el.dataset.label ?? "") * v.defaultCharacterWidth;
              if (left + 4 * guess <= right) continue; // Far from the edge (even for wide glyphs): skip the style read.
              // The drawn width covers fallback fonts; jsdom draws nothing, so the guess stands in there.
              const drawn = parseFloat(getComputedStyle(el, "::before").width) * v.scaleX;
              if (left + (drawn > 0 ? drawn : guess) > right) next.add(v.posAtDOM(el));
            }
            return next;
          },
          write: (next, v) => {
            const current = v.state.field(field).flipped;
            if (next.size === current.size && [...next].every((p) => current.has(p))) return;
            // Not inside the measure cycle: a state update there is refused.
            queueMicrotask(() => {
              if (v.dom.isConnected) v.dispatch({ effects: setFlippedLabels.of(next) });
            });
          },
        });
      }
    },
  );
  return [field, tooltip, labelEdges];
}

/**
 * The decoration under the pointer, preferring an `after` label when the
 * pointer is on its widget rather than on the decorated text.
 */
function markdownHover(
  field: StateField<PlacedDecorations>,
  ctx: EditorDocContext,
  close: (view: EditorView) => void,
  lock: (view: EditorView, pos: number, side: -1 | 1) => void,
) {
  const active = new WeakMap<EditorView, { placed: PlacedHover; fromLabel: boolean; tooltip: Tooltip }>();
  return (view: EditorView, pos: number, side: -1 | 1): Tooltip | null => {
    const hovers = view.state.field(field).hovers;
    // An after label is a widget drawn at the end of its line (`label`), which can be past the
    // range when the annotation ends mid-line.
    const candidates = hovers.filter((h) => (h.from <= pos && pos <= h.to) || pos === h.label);
    const placed = candidates.find((h) => h.label === pos && side >= 0) ?? candidates[candidates.length - 1];
    if (!placed) return null;
    const fromLabel = !!placed.after && placed.label === pos && side >= 0;
    const current = active.get(view);
    if (
      current?.placed.plugin === placed.plugin &&
      current.fromLabel === fromLabel &&
      sameRange(current.placed.range, placed.range) &&
      current.placed.after === placed.after
    )
      return current.tooltip;
    let label: HTMLElement | undefined;
    let mounted = false;
    const anchor = fromLabel
      ? () => {
          // The widget is drawn at the end of the hover's line (AfterText), which can be past
          // the range end when the annotation ends mid-line.
          const at = placed.label;
          if (!label?.isConnected) {
            const matches = [...view.dom.querySelectorAll<HTMLElement>(`.${styles.after}`)].filter(
              (node) => node.textContent === placed.after && view.posAtDOM(node) === at,
            );
            label = matches.length === 1 ? matches[0] : undefined;
          }
          if (!label && mounted)
            queueMicrotask(() => {
              if (active.get(view)?.tooltip === tooltip) close(view);
            });
          return label ?? null;
        }
      : undefined;
    if (anchor && !anchor()) return null;
    const tooltip: Tooltip = {
      pos: fromLabel ? placed.label : placed.from,
      end: placed.to,
      above: true,
      create: () => {
        // The document the card's actions were placed for; an edit makes them stale.
        let text = view.state.doc;
        const run = (action: CardAction) => {
          if (view.state.doc !== text) return;
          void executeAction(pluginActionId(placed.plugin, action.command), action.argument);
          close(view);
        };
        const body = (markdown: string, actions: CardAction[]) => {
          text = view.state.doc;
          return {
            row: cardActionRow(placed.plugin, actions, run),
            markdown: renderPluginMarkdown(markdown, ctx.uiMode),
          };
        };
        const initial = body(placed.markdown, placed.actions);
        const hover = resizableDecorationHover(view, initial.markdown, {
          anchor,
          position: fromLabel ? placed.label : placed.from,
          close: () => close(view),
          containsSource: (event) => {
            if (!(event.target instanceof Node) || !view.contentDOM.contains(event.target)) return false;
            const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
            return at != null && ((placed.from <= at && at <= placed.to) || at === placed.label);
          },
          actions: initial.row ?? undefined,
        });
        const card: OpenHover = {
          plugin: placed.plugin,
          path: placed.path,
          range: placed.range,
          after: placed.after,
          close: () => close(view),
          uiMode: ctx.uiMode,
          refresh: (markdown, actions) => {
            const next = body(markdown, actions);
            hover.content.replaceChildren(...(next.row ? [next.row, next.markdown] : [next.markdown]));
          },
        };
        openHovers.add(card);
        let live = true;
        return {
          ...hover,
          mount: () => {
            mounted = true;
            // Activate only our provider, after CodeMirror finishes creating its tooltip views.
            queueMicrotask(() => {
              if (live) lock(view, pos, side);
            });
          },
          destroy: () => {
            live = false;
            mounted = false;
            hover.destroy?.();
            openHovers.delete(card);
            if (active.get(view)?.tooltip === tooltip) active.delete(view);
          },
        };
      },
    };
    active.set(view, { placed, fromLabel, tooltip });
    return tooltip;
  };
}

function livePlugins() {
  const { loaded, plugins } = usePlugins.getState();
  return loaded ? new Set(plugins.filter((p) => isLive(p.status)).map((p) => p.id)) : null;
}

/** Catch up editors and project trees opened after publication. */
export function startPluginDecorations(): () => void {
  let disposed = false;
  let revision = 0;
  const load = (resume?: Set<string>) => {
    const at = resume ? revision : ++revision;
    const before = new Map(versions);
    if (isTauri())
      void Promise.resolve(commands.pluginDecorationSets())
        .then((all) => {
          if (disposed || at !== revision) return;
          const live = livePlugins();
          for (const plugin of resume ?? new Set([...snapshots.keys(), ...Object.keys(all)])) {
            if (versions.get(plugin) !== before.get(plugin) || (live && !live.has(plugin))) continue;
            if (all[plugin] || snapshots.get(plugin)?.length) setPluginDecorations(plugin, all[plugin] ?? []);
          }
        })
        .catch(() => {});
  };
  // A disabled plugin's final clear event can be filtered out for this window.
  // On re-enable, recover its shared snapshot without replaying other plugins' mapped ranges.
  const offPlugins = usePlugins.subscribe((state, prev) => {
    if (state.plugins === prev.plugins) return;
    const live = livePlugins();
    if (!live) return;
    for (const [plugin, sets] of snapshots) {
      if (sets.length && !live.has(plugin)) setPluginDecorations(plugin, []);
    }
    if (!prev.loaded) return;
    for (const p of prev.plugins) if (isLive(p.status)) live.delete(p.id);
    // Ignore outstanding reads from before this plugin was enabled, even on first publication.
    for (const plugin of live) versions.set(plugin, (versions.get(plugin) ?? 0) + 1);
    if (live.size) load(live);
  });
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root === prev.project?.root) return;
    for (const [plugin, sets] of snapshots) updateTree(plugin, sets);
    for (const editor of useEditorRegistry.getState().editors) editor.view.dispatch({ effects: refresh.of(null) });
    load();
  });
  const off = registerEditorContribution({
    id: "plugins.decorations",
    extensions: decorationExtension,
  });
  load();
  return () => {
    disposed = true;
    offPlugins();
    offProject();
    off();
    for (const plugin of snapshots.keys()) setPluginDecorations(plugin, []);
    snapshots.clear();
    versions.clear();
  };
}
