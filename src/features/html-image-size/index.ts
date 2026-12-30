/** Insert / Update image size (⌥↵ on an `<img>` tag): writes the size of its image file to `width` and `height`. */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  asyncIntentionProviders,
  registerEditorContribution,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { join } from "@/platform/gradleCatalogs";
import { tx } from "@/platform/i18n";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { isSameOrInside, opensOtherShare } from "@/platform/paths";
import { dirname, projectFolder, samePath, useProject } from "@/platform/project";
import { parseLengthPx, parseViewBoxSize } from "@/ui/svgSize";

const LANGUAGES = new Set(["html", "php", "vue", "svelte"]);
/** Folders whose files build tools serve from the root of the site. */
const PUBLIC_FOLDERS = ["public", "static"];
/** The address or size also comes from elsewhere: `:width`, `[attr.width]`, `{width}`, `th:src`, `data-src`, `v-bind="…"`. */
const BOUND = /^(?:[vx]-bind|:|(?:data-)?th[:-]attr)$|[^a-z](?:src|width|height)(?![a-z-])/;
/** Part of the text comes from a template: `{{ … }}`, `{…}`, `<?= … ?>`, `<% … %>`. */
const TEMPLATE = /[{}<]/;
/** Svelte's `{alt}`, short for `alt={alt}`. */
const SHORTHAND = /^\{\w+\}$/;

/** How much of an SVG file is searched for its `<svg>` tag. */
const SVG_HEAD = 16 * 1024;

interface Size {
  w: number;
  h: number;
}

interface Attribute {
  name: string;
  from: number;
  to: number;
  /** The value without its quotes, null for an attribute without one. */
  value: { from: number; to: number; text: string; quote: string } | null;
}

interface ImageTag {
  src: string;
  quote: string;
  width?: Attribute;
  height?: Attribute;
  /** Where another attribute goes, and the space before it. */
  end: number;
  space: string;
}

function readAttribute(state: EditorState, { from, to }: SyntaxNode): Attribute {
  const [, name, equals, raw] = /^([^\s=]+)(\s*=\s*)?([^]*)$/.exec(state.sliceDoc(from, to)) ?? ["", "", "", ""];
  const attribute: Attribute = { name: name!.toLowerCase(), from, to, value: null };
  if (!equals || !raw) return attribute;
  const quote = /^(["'])[^]*\1$/.exec(raw)?.[1] ?? "";
  const start = to - raw.length + quote.length;
  const end = to - quote.length;
  return { ...attribute, value: { from: start, to: end, text: state.sliceDoc(start, end), quote } };
}

/** The finished `<img>` tag that `pos` is in or next to. */
function tagAt(state: EditorState, pos: number, language: string): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && !/^(OpenTag|SelfClosingTag)$/.test(node.name)) node = node.parent;
    const tagName = node?.getChild("TagName");
    if (!node || !tagName || node.lastChild?.type.isError) continue;
    const name = state.sliceDoc(tagName.from, tagName.to);
    // `<Img>` is a component in Vue and Svelte.
    if ((language === "vue" || language === "svelte" ? name : name.toLowerCase()) === "img") return node;
  }
  return null;
}

/** The image at the caret; null when a template makes up its address or its size. */
function imageAt(state: EditorState, language: string): ImageTag | null {
  if (state.readOnly || state.selection.ranges.length > 1 || !state.selection.main.empty) return null;
  const tag = tagAt(state, state.selection.main.head, language);
  if (!tag) return null;
  const nodes = tag.getChildren("Attribute");
  const attributes = nodes.map((node) => readAttribute(state, node));
  if (attributes.some(({ name }) => BOUND.test(name) || (TEMPLATE.test(name) && !SHORTHAND.test(name)))) return null;
  // Template code between the attributes may add some, or make the one before it conditional.
  const gaps = nodes.map((node, i) => state.sliceDoc((nodes[i - 1] ?? node.prevSibling!).to, node.from));
  if (![...gaps, state.sliceDoc(nodes.at(-1)?.to ?? tag.to, tag.to).replace(/\/?>$/, "")].every((gap) => !gap.trim())) {
    return null;
  }
  // Browsers use the first of attributes with the same name.
  const [src, width, height] = ["src", "width", "height"].map((n) => attributes.find((a) => a.name === n));
  if (!src?.value?.text.trim() || [src, width, height].some((a) => TEMPLATE.test(a?.value?.text ?? ""))) return null;

  return {
    src: src.value.text.trim().replace(/&amp;/g, "&"),
    quote: src.value.quote || '"',
    width,
    height,
    end: nodes.at(-1)!.to,
    space: gaps.at(-1) || " ",
  };
}

/** The files `src` may name in the page at `page`, the likeliest first. */
export function imagePaths(src: string, page: string, root: string | undefined): string[] {
  let written = src.replace(/[?#][^]*$/, "");
  try {
    written = decodeURIComponent(written);
  } catch {
    // A lone `%` stands for itself.
  }
  if (!written || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(written) || written.includes("\\")) return [];
  const folder = dirname(page);
  let paths = [join(folder, written)];
  if (written.startsWith("/")) {
    // The site may be served from any folder above the page.
    const folders = [folder];
    if (root && isSameOrInside(folder, root)) {
      for (let at = folder; !samePath(at, root) && at !== dirname(at); at = dirname(at)) folders.push(dirname(at));
    }
    const inside = written.replace(/^\/+/, "");
    paths = folders.flatMap((at) =>
      [...PUBLIC_FOLDERS.map((name) => `${name}/${inside}`), inside].map((path) => join(at, path)),
    );
  }
  return paths.filter((path) => !opensOtherShare(path, written, page));
}

/** Undefined for a length that follows from the other or the view box, null for one in a unit unknown here. */
function svgLength(raw: string | null): number | null | undefined {
  const text = raw?.trim();
  if (!text || text === "auto" || text.endsWith("%")) return undefined;
  // An SVG shown as an image has the browser's default font size.
  const em = /^([\d.]+)r?em$/i.exec(text);
  return em ? Number(em[1]) * 16 : parseLengthPx(text);
}

function svgSize(text: string): Size | null {
  const tag = /<svg\b(?:"[^"]*"|'[^']*'|[^'">])*>/i.exec(text.slice(0, SVG_HEAD).replace(/<!--[^]*?-->/g, ""))?.[0];
  const svg = tag && new DOMParser().parseFromString(tag, "text/html").querySelector("svg");
  if (!svg) return null;
  const width = svgLength(svg.getAttribute("width"));
  const height = svgLength(svg.getAttribute("height"));
  if (width === null || height === null) return null;
  const box = parseViewBoxSize(svg.getAttribute("viewBox"));
  const w = Math.round(width ?? (box ? (height ? (height * box.w) / box.h : box.w) : 0));
  const h = Math.round(height ?? (box ? (width ? (width * box.h) / box.w : box.h) : 0));
  return w && h ? { w, h } : null;
}

/** Null for a file whose size can't be told, undefined when there is no such file. */
async function fileSize(path: string): Promise<Size | null | undefined> {
  const size = await call(commands.fsImageSize(path)).catch((e: unknown) =>
    isErrorKind(e, "notFound") ? undefined : null,
  );
  if (size) return { w: size[0], h: size[1] };
  if (size === undefined || !/\.svg$/i.test(path)) return size;
  return svgSize(await call(commands.fsReadText(path)).catch(() => ""));
}

async function imageSize(src: string, page: string): Promise<Size | null> {
  const root = projectFolder(useProject.getState().project, page)?.root;
  const sizes = await Promise.all(imagePaths(src, page, root).map(fileSize));
  return sizes.find((size) => size !== undefined) ?? null;
}

/** Whether the attribute already gives this many pixels, read as browsers do: `600px` is 600. */
const gives = (attribute: Attribute | undefined, pixels: number) => {
  const text = attribute?.value?.text ?? "";
  return !/%\s*$/.test(text) && parseInt(text, 10) === pixels;
};

function sizeChanges(tag: ImageTag, { w, h }: Size): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  let added = "";
  for (const [name, attribute, pixels] of [
    ["width", tag.width, w],
    ["height", tag.height, h],
  ] as const) {
    const written = `${name}=${tag.quote}${pixels}${tag.quote}`;
    if (!attribute) added += tag.space + written;
    else if (gives(attribute, pixels)) continue;
    else if (attribute.value) changes.push({ from: attribute.value.from, to: attribute.value.to, insert: `${pixels}` });
    else changes.push({ from: attribute.from, to: attribute.to, insert: written });
  }
  if (added) changes.push({ from: tag.end, insert: added });
  return changes;
}

export async function imageSizeIntentions(
  view: EditorView,
  { path, language }: Pick<EditorDocContext, "path" | "language">,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const { state } = view;
  const tag = imageAt(state, language);
  const size = tag && (await imageSize(tag.src, path));
  if (!size || signal.aborted || !sizeChanges(tag, size).length) return [];
  return [
    {
      id: "htmlImageSize",
      label: tag.width || tag.height ? tx`Update image size` : tx`Insert image size`,
      icon: "bulb",
      run: () => {
        if (view.state.doc !== state.doc || view.state.readOnly) return;
        view.dispatch({ changes: sizeChanges(tag, size), userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}

export function activate(): () => void {
  return registerEditorContribution({
    id: "htmlImageSize",
    extensions: (ctx) =>
      LANGUAGES.has(ctx.language) && !ctx.virtual && !ctx.readOnly
        ? asyncIntentionProviders.of((view, signal) => imageSizeIntentions(view, ctx, signal))
        : [],
  });
}
