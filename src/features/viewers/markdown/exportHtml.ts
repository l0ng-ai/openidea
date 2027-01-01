/** Tools › Export Markdown File to HTML…: the rendered file as a page that needs no other files but media. */
import { activeEditor } from "@/editor/api";
import { relativeImagePath } from "@/editor/core/cm/markdownImages";
import { highlightInto } from "@/editor/lsp/markdown";
import { chooseSavePath } from "@/platform/choosePath";
import { takeDetachedHtml } from "@/platform/detachedDocument";
import { tx } from "@/platform/i18n";
import { ipcPath, pathToFileUri, shareRoot } from "@/platform/paths";
import { basename, dirname, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { openExportedFile, writeExportedFile } from "@/workbench/exportedFile";
import { svgDataUrlSize } from "@/ui/svgSize";
import { imageUrl } from "../previewImages";
import { canExportMarkdown } from "./canExport";
import pageCss from "./exportPage.css?inline";
import proseCss from "./MarkdownProse.module.css?inline";
import { hasMermaid, MERMAID_SELECTOR, renderMermaidSvg } from "./mermaid";
import {
  ANCHOR_PREFIX,
  createMarkdownMarkupRenderer,
  escapeHtml,
  markdownFenceMarker,
  markdownMarkupHtml,
  parseMarkdownBlocks,
  remoteImageUrl,
  resolveLink,
  slugify,
} from "./render";
import { yieldPreviewWork } from "./previewTasks";
import { syncBalancedTableColumns } from "./tableAutoBalance";
import { hasPreviewMathMarkup, markTableMath } from "./tableMath";

/** Attributes only the preview reads. */
const PREVIEW_ATTRIBUTES = [
  "data-line",
  "data-end-line",
  "data-markdown-line-offset",
  "data-markdown-fence",
  "data-markdown-table",
];

/** Both spellings of an attribute with the address of a link: Mermaid's links are SVG. */
const HREF = ["href", "xlink:href"];

/** `path` without the `//?/` the host puts before a Windows path and a save dialog does not. */
const plainPath = (path: string) => path.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");

/** `value` as a browser reads it: without the control characters that could hide `//` from a check. */
const cleanAddress = (value: string) =>
  [...value]
    .filter((c) => c.charCodeAt(0) >= 32)
    .join("")
    .trim();

/** `resolveLink`, which drops a slash of `//server/share`, for a file that may be on a share. */
function resolveFrom(file: string, value: string) {
  const target = resolveLink(file, value);
  const share = shareRoot(file);
  return share && target?.kind === "file" && `/${target.path}`.startsWith(`${share}/`)
    ? { ...target, path: `/${target.path}` }
    : target;
}

/** The address of `path` in a page saved as `page`. */
function linkFrom(page: string, path: string): string {
  const drive = (p: string) => shareRoot(p) || /^[a-z]:/i.exec(p)?.[0] || "";
  const [from, to] = [drive(page), drive(path)];
  if (from.toLowerCase() !== to.toLowerCase()) return pathToFileUri(path);
  return relativeImagePath(page, from + path.slice(to.length)) || "./";
}

/** `value`, written in `file`, as it has to be in `page` to name the same file. */
function moveLink(value: string, file: string, page: string): string {
  const written = cleanAddress(value);
  const target = resolveFrom(file, written);
  // `//host/…` names a site in the file, but a share in a page opened from disk.
  if (!target && !/^[a-z][a-z0-9+.-]*:/i.test(written)) return remoteImageUrl(written)?.url ?? "#";
  if (target?.kind !== "file") return written;
  const [, path, rest] = /^([^?#]*)(.*)$/s.exec(written)!;
  // Only a plain relative path stays as it is: a browser may find a share in `/.//host/…` too.
  if (dirname(file) === dirname(page) && !/^(?:file:|[\\/])|[\\/]{2}/i.test(path!)) return written;
  return linkFrom(page, target.path) + rest!;
}

function eachLink(root: HTMLElement, change: (href: string) => string) {
  for (const a of root.querySelectorAll("a, area"))
    for (const name of HREF) {
      const href = a.getAttribute(name);
      if (href) a.setAttribute(name, change(href));
    }
}

/**
 * Headings get their plain anchors, links inside the file the spelling of the id they lead to, and
 * links to other files their address in `page`.
 */
function adjustLinks(root: HTMLElement, file: string, page: string) {
  const elements = new Set([...root.querySelectorAll("[id], a[name]")].map((el) => el.id || el.getAttribute("name")!));
  for (const el of root.querySelectorAll(`[id^="${ANCHOR_PREFIX}"]`)) {
    const id = el.id.slice(ANCHOR_PREFIX.length);
    if (elements.has(id)) continue;
    elements.delete(el.id);
    elements.add(id);
    el.id = id;
  }
  eachLink(root, (href) => {
    const target = resolveFrom(file, cleanAddress(href));
    const written =
      target?.kind === "anchor" ? target.id : target?.kind === "file" && target.path === file ? target.anchor : null;
    if (!written) return moveLink(href, file, page);
    const slug = slugify(written);
    const id = [written, written.replace(ANCHOR_PREFIX, ""), slug, ANCHOR_PREFIX + slug].find((i) => elements.has(i));
    return id === undefined ? moveLink(href, file, page) : `#${encodeURIComponent(id)}`;
  });
}

/** Puts local images into the page; returns those that could not be read. */
async function embedImages(root: HTMLElement, file: string, page: string): Promise<string[]> {
  const missing = new Set<string>();
  const embed = async (el: Element, from: string, to: string) => {
    const source = cleanAddress(el.getAttribute(from)!);
    el.removeAttribute(from);
    if (/^data:image\//i.test(source)) {
      el.setAttribute(to, source);
      return;
    }
    const target = resolveFrom(file, source);
    if (target?.kind !== "file") {
      const remote = remoteImageUrl(source);
      if (remote) el.setAttribute(to, remote.url);
      return;
    }
    try {
      const url = await imageUrl(target.path);
      el.setAttribute(to, url);
      // As in the preview: a browser gives an SVG with only a `viewBox` a size of its own.
      const size = to === "src" && !el.hasAttribute("width") && !el.hasAttribute("height") && svgDataUrlSize(url);
      if (size) el.setAttribute("width", String(size.w));
    } catch {
      missing.add(source);
      el.setAttribute(to, moveLink(source, file, page));
    }
  };
  await Promise.all([
    ...[...root.querySelectorAll("img[data-src]")].map((img) => embed(img, "data-src", "src")),
    ...[...root.querySelectorAll("video[data-poster]")].map((video) => embed(video, "data-poster", "poster")),
  ]);
  return [...missing];
}

async function typesetMath(root: HTMLElement) {
  const { renderMathSvg } = await import("./mathSvg");
  for (const block of root.querySelectorAll<HTMLElement>(":scope > :has([data-math])")) {
    renderMathSvg(block);
    // What MathJax does not take. MathML needs neither KaTeX's stylesheet nor its fonts.
    const rest = block.querySelectorAll("[data-math]");
    // oxlint-disable-next-line no-await-in-loop -- loaded once, and only for such a formula
    const katex = rest.length ? (await import("katex")).default : null;
    for (const el of rest) {
      el.innerHTML = katex!.renderToString(el.textContent?.trim() ?? "", {
        displayMode: el.getAttribute("data-math") === "display",
        output: "mathml",
        throwOnError: false,
        strict: false,
        trust: false,
      });
    }
    // oxlint-disable-next-line no-await-in-loop -- lets the UI run between blocks
    await yieldPreviewWork(new AbortController().signal);
  }
}

/** The colours the IDE gives the `tok-*` classes used under `root`. */
function tokenCss(root: HTMLElement): string {
  // The file's own HTML can have any class; the name goes into a selector.
  const classes = new Set(
    [...root.querySelectorAll('[class^="tok-"]')].map((el) => el.className).filter((name) => /^[\w -]+$/.test(name)),
  );
  const probe = document.createElement("span");
  probe.hidden = true;
  document.body.append(probe);
  const styleOf = (name: string) => {
    probe.className = name;
    const { color, fontStyle } = getComputedStyle(probe);
    return `color: ${color}; font-style: ${fontStyle};`;
  };
  const plain = styleOf("");
  const rules = [...classes].map((name) => [name, styleOf(name)] as const).filter(([, style]) => style !== plain);
  probe.remove();
  return rules.map(([name, style]) => `[class="${name}"] { ${style} }\n`).join("");
}

/** The current values of the theme's variables that `css` uses. */
function themeCss(css: string): string {
  const theme = getComputedStyle(document.documentElement);
  const names = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!));
  const values = [...names].map((name) => [name, theme.getPropertyValue(name).trim()] as const);
  const scheme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  return `:root { color-scheme: ${scheme}; ${values
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value};`)
    .join(" ")} }\n`;
}

export interface ExportedPage {
  html: string;
  /** Images of the file that could not be read, as written in it. */
  missing: string[];
}

/** The page for `text` of the Markdown file `path`, to be saved as `saveAs`, in the colours of the preview. */
export async function markdownPage(text: string, path: string, saveAs: string, breaks: boolean): Promise<ExportedPage> {
  const [file, page] = [plainPath(path), plainPath(saveAs)];
  const blocks = parseMarkdownBlocks(text, markdownFenceMarker, breaks);
  const markup = await createMarkdownMarkupRenderer({ breaks }).renderAsync(blocks, new AbortController().signal);
  const content = markdownMarkupHtml(markup);
  // A document of its own: an image in the IDE's would be fetched as soon as it has an address.
  const root = document.implementation.createHTMLDocument("").body;
  root.innerHTML = content;
  for (const el of root.querySelectorAll("[background]")) el.removeAttribute("background");
  for (const track of root.querySelectorAll("track[src]"))
    track.setAttribute("src", moveLink(track.getAttribute("src")!, file, page));
  for (const media of root.querySelectorAll("video[data-src], audio[data-src]")) {
    media.setAttribute("src", moveLink(media.getAttribute("data-src")!, file, page));
    media.setAttribute("controls", "");
    media.removeAttribute("data-src");
  }
  if (hasPreviewMathMarkup(content)) {
    markTableMath(root);
    await typesetMath(root);
  }
  for (const code of root.querySelectorAll<HTMLElement>("pre > code")) {
    const language = [...code.classList].find((name) => name.startsWith("language-"))?.slice("language-".length);
    const source = (code.textContent ?? "").replace(/\n+$/, "");
    // oxlint-disable-next-line no-await-in-loop -- one block after another, letting the UI run in between
    if (language && !code.closest(MERMAID_SELECTOR)) await highlightInto(code, source, language);
  }
  if (hasMermaid(root)) {
    for (const block of root.querySelectorAll(MERMAID_SELECTOR)) {
      // oxlint-disable-next-line no-await-in-loop -- Mermaid draws one diagram at a time
      const result = await renderMermaidSvg(block.querySelector("code")?.textContent ?? "").catch(() => null);
      // One that cannot be drawn stays as its source.
      if (result && "svg" in result) block.innerHTML = result.svg;
    }
  }
  adjustLinks(root, file, page);
  syncBalancedTableColumns(root);
  // The block around a balanced table scrolls it; the attribute the preview finds that block by is removed below.
  for (const table of root.querySelectorAll("table[data-col-balanced]")) {
    table.parentElement!.setAttribute("data-table-scroll", "");
  }
  const missing = await embedImages(root, file, page);
  for (const name of PREVIEW_ATTRIBUTES) for (const el of root.querySelectorAll(`[${name}]`)) el.removeAttribute(name);
  // The class name of a CSS module ends in a hash; the page has one element with these rules.
  const css = proseCss.replace(/\.[\w-]*prose[\w-]*/g, "main") + pageCss;
  // A value from a theme or a colour scheme must not end the style element.
  const style = (themeCss(css) + css + tokenCss(root)).replace(/</g, "\\3c ");
  return {
    html: `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(basename(file))}</title>
<style>
${style}</style>
</head>
<body>
<main>
${takeDetachedHtml(root)}
</main>
</body>
</html>
`,
    missing,
  };
}

export async function exportMarkdown() {
  const editor = activeEditor();
  if (!canExportMarkdown(editor)) return;
  const file = editor.tabPath ?? editor.ctx.path;
  const text = editor.view.state.doc.toString();
  const failed = "Cannot export to HTML";
  const key = "export-markdown";
  try {
    const chosen = await chooseSavePath({
      title: tx("Export Markdown File to HTML"),
      defaultPath: file.replace(/(?:\.[^./\\]*)?$/, ".html"),
      filters: [{ name: "HTML", extensions: ["html"] }],
    });
    if (!chosen) return;
    const target = ipcPath(chosen);
    const breaks = useProject.getState().settings?.languages?.markdown?.softLineBreaks === "break";
    const { html, missing } = await markdownPage(text, file, target, breaks);
    // The save dialog has asked about an existing file.
    if (!(await writeExportedFile(target, html, { title: failed, failed, key, confirmed: true }))) return;
    const images = missing.join(", ");
    notifications().notify({
      level: missing.length ? "warning" : "info",
      title: "Exported to HTML",
      body: missing.length ? tx`${target}. Images not found: ${images}` : target,
      key,
      actions: [{ label: "Open in Browser", run: () => void openExportedFile(target) }],
    });
  } catch (e) {
    notifications().notify({ level: "error", title: failed, body: e instanceof Error ? e.message : String(e), key });
  }
}
