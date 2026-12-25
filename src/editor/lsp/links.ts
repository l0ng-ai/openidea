/**
 * References that Go to Declaration and ⌘-click follow when the language
 * server has no definition there, in every language:
 *  - document links from the server (`textDocument/documentLink`: HTML `href`,
 *    CSS `url()`, Markdown links, `#include`, JSON `$schema`…);
 *  - without one, URLs in the text and quoted strings naming an existing file
 *    (IDEA's file references: `open("data/x.csv")`, `include_str!("a.txt")`).
 */
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { anchorLine } from "@/editor/navigationProviders";
import { whenSynced, type EditorDocContext } from "@/editor/api";
import { call, commands, isTauri, type DocumentLink } from "@/platform/ipc";
import { onOtherShare } from "@/platform/paths";
import { openExternalUrl } from "@/platform/openUrl";
import { CJK_PUNCTUATION } from "@/platform/urlText";
import { executeAction } from "@/platform/actions";
import { editorService } from "@/workbench/contributions";
import { workflowUsesReference } from "./githubWorkflows";
import { lspRequest } from "./lsp";
import { npmDependencyReference } from "./npmDependencies";
import { rangeToOffsets } from "./positions";

export type Reference =
  | { kind: "file"; from: number; to: number; path: string; fragment?: string | null }
  | { kind: "url"; from: number; to: number; url: string }
  /** A quoted path that still has to be resolved against the file system. */
  | { kind: "path"; from: number; to: number; value: string }
  /** A folder: revealed in the project view. */
  | { kind: "folder"; from: number; to: number; path: string }
  /** A link whose file does not exist (reported, never opened). */
  | { kind: "missing"; from: number; to: number; value: string };

// --- document links ----------------------------------------------------------

const linkCache = new WeakMap<Text, Promise<DocumentLink[]>>();
const fetchedLinks = new WeakMap<Text, DocumentLink[]>();

/** The server's links of the document as it is now (cached per document version). */
export function documentLinks(view: EditorView, doc: EditorDocContext): Promise<DocumentLink[]> {
  const text = view.state.doc;
  let links = linkCache.get(text);
  if (!links) {
    links = whenSynced(view)
      .then(() => lspRequest(() => commands.lspDocumentLinks(doc.doc)))
      .catch(() => [])
      .then((list) => {
        fetchedLinks.set(text, list);
        return list;
      });
    linkCache.set(text, links);
  }
  return links;
}

/** Links already fetched for the current text, if any (the ⌘-hover underline is synchronous). */
export function knownLinks(view: EditorView): DocumentLink[] | undefined {
  return fetchedLinks.get(view.state.doc);
}

/** The server's link around `offset` in the document at `path`; none to a network share that document is not on. */
export function linkReference(
  text: Text,
  links: readonly DocumentLink[],
  offset: number,
  path: string,
): Reference | null {
  for (const l of links) {
    const { from, to } = rangeToOffsets(text, l.range);
    if (offset < from || offset > to) continue;
    if (l.path && onOtherShare(l.path, path)) return null;
    if (l.path) return { kind: "file", from, to, path: l.path, fragment: l.fragment };
    if (l.url) return { kind: "url", from, to, url: l.url };
  }
  return null;
}

// --- references found in the text -------------------------------------------

const URL_END = `\\s"'\`<>()[\\]{}${CJK_PUNCTUATION}`;
const URL_CHAR = `[^${URL_END}]`;
const URL_LAST = `[^${URL_END},.;:!?]`;
const GROUP_CHAR = `(?!https?:\\/\\/|mailto:)${URL_CHAR}`;
/** Balanced parentheses, around no other URL. */
const URL_GROUP = `\\((?:${GROUP_CHAR}|\\((?:${GROUP_CHAR})*\\))*\\)`;
/** Parentheses right after punctuation are not part of the URL: `/Foo_(bar)` is whole, `/Foo.(bar)` ends at `Foo`. */
const URL_PART = `[,.;:!?]*${URL_LAST}(?:${URL_GROUP})*`;
const URL_RE = new RegExp(
  `\\b(?:https?:\\/\\/[^${URL_END}/?#]+(?:[/#](?:${URL_GROUP})*(?:${URL_PART})*|\\?(?:${URL_PART})+)` +
    `|(?:https?:\\/\\/|mailto:)${URL_CHAR}+${URL_LAST})`,
  "g",
);
const QUOTED_RE = /"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n]*)`/g;
/** Unquoted targets: Markdown `[x](path)` / `![x](path "title")`, CSS `url(path)`. */
const BARE_RE = /\]\(([^()\s]+)(?:\s+"[^"]*")?\)|\burl\(\s*([^()'"\s]+)\s*\)/g;
const MAX_PATH = 260;

/**
 * A JSP expression for the web application's context path at the start of a URL
 * (`${pageContext.request.contextPath}/js/a.js`, `<%= request.getContextPath() %>/js/a.js`):
 * what follows is served from the web content folder's root, as a `/` path is.
 */
const CONTEXT_PATH = /^(?:\$\{\s*pageContext\.request\.contextPath\s*\}|<%=\s*request\.getContextPath\(\)\s*%>)(?=\/)/;

/** `value` without a leading context path expression: the `/` path it names, without its query; or null. */
function contextRooted(value: string): { path: string; offset: number } | null {
  const root = CONTEXT_PATH.exec(value);
  if (!root) return null;
  const path = value.slice(root[0].length).replace(/[?#].*$/, "");
  return looksLikePath(path) ? { path, offset: root[0].length } : null;
}

/** A Terraform path from its module's folder, without interpolations after it: `"${path.module}/user.tftpl"`. */
const MODULE_PATH = /"\$\{\s*path\.module\s*\}(\/(?:[^"\\$%\n]|[$%](?!\{))+)"/g;

/** The path after `${path.module}` at `col` of `line`, also in a string nested in an interpolation. */
function modulePath(line: string, col: number): { value: string; from: number; to: number } | null {
  for (const m of line.matchAll(MODULE_PATH)) {
    const to = m.index + m[0].length - 1;
    const from = to - m[1]!.length;
    // It has no query, fragment or percent escapes: those characters belong to the file name.
    if (from <= col && col <= to) return { value: `.${m[1]!.replace(/[%?#]/g, encodeURIComponent)}`, from, to };
  }
  return null;
}

/** Whether a string literal looks like a file path rather than prose or an identifier. */
export function looksLikePath(value: string): boolean {
  if (!value || value.length > MAX_PATH || /^[a-z][\w+.-]*:/i.test(value) || /[\s<>|*?]/.test(value)) return false;
  const bare = value.replace(/[?#].*$/, "");
  return /\//.test(bare) || /^\.{0,2}[\w@~-][\w.@~-]*\.[A-Za-z0-9]{1,8}$/.test(bare);
}

/** Longest `href = ` looked for before a quoted string. */
const MAX_ATTRIBUTE = 200;

interface TargetText {
  value: string;
  from: number;
  /** It may be a bare `#fragment`. */
  fragment: boolean;
}

/** The quoted strings and unquoted targets of `line` with `col` in them; a line can hold a whole minified file. */
function* stringsAround(line: string, col: number): Generator<TargetText> {
  for (const m of line.matchAll(QUOTED_RE)) {
    const from = m.index + 1;
    if (from > col) break;
    const value = m[1] ?? m[2] ?? m[3] ?? "";
    if (col > from + value.length) continue;
    const before = line.slice(Math.max(0, m.index - MAX_ATTRIBUTE), m.index);
    yield { value, from, fragment: /\bhref\s*=\s*$/i.test(before) };
  }
  for (const m of line.matchAll(BARE_RE)) {
    if (m.index > col) break;
    const value = m[1] ?? m[2] ?? "";
    const from = m.index + m[0].indexOf(value);
    if (from <= col && col <= from + value.length) yield { value, from, fragment: m[1] !== undefined };
  }
}

/** A URL or path-like quoted string at `offset`, found on its line. */
export function textReference(text: Text, offset: number): Reference | null {
  const line = text.lineAt(offset);
  const col = offset - line.from;
  for (const m of line.text.matchAll(URL_RE)) {
    if (m.index > col) break;
    if (col <= m.index + m[0].length)
      return { kind: "url", from: line.from + m.index, to: line.from + m.index + m[0].length, url: m[0] };
  }
  const module = modulePath(line.text, col);
  if (module) return { kind: "path", from: line.from + module.from, to: line.from + module.to, value: module.value };
  for (const { value, from, fragment } of stringsAround(line.text, col)) {
    const rooted = contextRooted(value);
    if (rooted) {
      const start = from + rooted.offset;
      if (col < start || col > start + rooted.path.length) continue;
      return { kind: "path", from: line.from + start, to: line.from + start + rooted.path.length, value: rooted.path };
    }
    if (!looksLikePath(value) && !(fragment && /^#[^\s]+$/.test(value))) continue;
    return { kind: "path", from: line.from + from, to: line.from + from + value.length, value };
  }
  return null;
}

async function isFile(path: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await call(commands.fsProbe(path));
    return true;
  } catch {
    return false;
  }
}

const percentDecoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
};

/** Resolves a `path` reference (in the backend, like IDEA's file references); null when nothing exists there. */
export async function resolvePath(ref: Reference, from: string): Promise<Reference | null> {
  if (ref.kind !== "path") return ref;
  if (ref.value.startsWith("#")) {
    const fragment = percentDecoded(ref.value.slice(1));
    return fragment === null ? null : { kind: "file", from: ref.from, to: ref.to, path: from, fragment };
  }
  if (!isTauri()) return null;
  const path = await call(commands.fsResolveReference(from, ref.value)).catch(() => null);
  if (!path) return null;
  const raw = ref.value.split("#")[1] ?? null;
  const fragment = raw && (percentDecoded(raw) ?? raw);
  return (await isFile(path))
    ? { kind: "file", from: ref.from, to: ref.to, path, fragment }
    : { kind: "folder", from: ref.from, to: ref.to, path };
}

// --- following ----------------------------------------------------------------

/**
 * The attribute of the element a browser scrolls to for `#fragment`: the first one with that `id`, else the
 * first `<a name>`. Any other `id` or `name`, then a commented-out one, counts only when there is none.
 */
function elementOffset(text: string, fragment: string): number | null {
  const value = `\\s*=\\s*["']?${fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=["'\\s>])`;
  // Not `data-id`, `:id`, `[id]` or a URL's `?id=`.
  const id = new RegExp(`(^|[^\\w:.?&;-])(?:xml:)?[iI][dD]${value}`);
  const named = new RegExp(`(<[aA](?=\\s)(?:"[^"<]*"|'[^'<]*'|[^"'<>])*?\\s)[nN][aA][mM][eE]${value}`);
  const visible = text.replace(/<!--(?:-?>|[\s\S]*?(?:-->|$))/g, (comment) => " ".repeat(comment.length));
  const any = new RegExp(`(\\b)(?:id|name)${value}`);
  const m = id.exec(visible) ?? named.exec(visible) ?? any.exec(visible) ?? any.exec(text);
  return m && m.index + m[1]!.length;
}

/** The offset a `#fragment` names in `text` of `path`: `L12[,5]`, a Markdown heading, an element id or the start of `L12-L20`. */
export async function fragmentOffset(text: string, path: string, fragment: string): Promise<number | null> {
  const lines = text.split("\n");
  const lineStart = (n: number) => lines.slice(0, n).reduce((a, l) => a + l.length + 1, 0);
  const position = (m: RegExpExecArray) => {
    const n = Math.min(Number(m[1]) - 1, lines.length - 1);
    if (n < 0) return null;
    const col = Math.min(Math.max(Number(m[2] ?? 1) - 1, 0), lines[n]!.length);
    return lineStart(n) + col;
  };
  const line = /^L(\d+)(?:[,:C](\d+))?$/i.exec(fragment);
  if (line) return position(line);
  const anchor = await anchorLine(path, text, fragment);
  if (anchor !== null) return lineStart(anchor);
  const element = elementOffset(text, fragment);
  if (element !== null) return element;
  // Last: `L1-L2` can also be a heading.
  const range = /^L(\d+)(?:C(\d+))?-L?\d+(?:C\d+)?$/i.exec(fragment);
  return range && position(range);
}

export async function followReference(ref: Reference): Promise<void> {
  if (ref.kind === "missing") throw new Error(`Cannot find file '${ref.value}'`);
  if (ref.kind === "folder") {
    await executeAction("navigate.selectIn", { path: ref.path });
    return;
  }
  if (ref.kind === "url") {
    await openExternalUrl(ref.url, { allowHandlers: true });
    return;
  }
  if (ref.kind !== "file") return;
  let selection: { line: number; col: number } | undefined;
  if (ref.fragment) {
    const text = await call(commands.fsReadText(ref.path)).catch(() => null);
    const offset = text === null ? null : await fragmentOffset(text, ref.path, ref.fragment);
    if (text !== null && offset !== null) {
      const before = text.slice(0, offset);
      const line = before.split("\n").length - 1;
      selection = { line, col: offset - (before.lastIndexOf("\n") + 1) };
    }
  }
  await editorService().openFile(ref.path, { focus: true, ...(selection ? { selection } : {}) });
}

/**
 * The reference at `offset`: a server link, else a URL or an existing file
 * named by a quoted path. Null when there is none.
 */
export async function referenceAt(view: EditorView, doc: EditorDocContext, offset: number): Promise<Reference | null> {
  const link = linkReference(view.state.doc, await documentLinks(view, doc), offset, doc.path);
  const ref = textReference(view.state.doc, offset);
  if (link?.kind !== "file") {
    if (link) return link;
    // A dependency entry in `package.json` names its installed package — a name or a
    // version, which the generic quoted-path guess below cannot resolve (#7665, #7734).
    if (!doc.virtual) {
      const npm = await npmDependencyReference(view.state.doc, offset, doc.path);
      if (npm) return npm;
      const uses = await workflowUsesReference(view.state.doc, offset, doc.path);
      if (uses) return uses;
    }
    if (!ref || doc.virtual) return ref?.kind === "url" ? ref : null;
    return resolvePath(ref, doc.path);
  }
  if (await isFile(link.path)) {
    // A workspace package the server reaches through `node_modules` opens where it lives in the project.
    if (link.path === doc.path) return link;
    const real = await call(commands.fsRealProjectPath(link.path)).catch(() => null);
    return real ? { ...link, path: real } : link;
  }
  // Servers resolve `/x` against the file system or workspace root; web roots (`public/`) are ours.
  const own = ref && !doc.virtual ? await resolvePath(ref, doc.path) : null;
  if (own) return own;
  return { kind: "missing", from: link.from, to: link.to, value: view.state.sliceDoc(link.from, link.to) };
}
