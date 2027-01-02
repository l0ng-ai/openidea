/**
 * Agent messages: Markdown → sanitized HTML (marked + DOMPurify). Fenced code is
 * highlighted and gets a Copy button; inline code naming a file of the task, or a symbol
 * the index has, opens it.
 * Mermaid fences become `[data-mermaid]` placeholders drawn by the Markdown viewer's
 * shared renderer after each render; the block keeps a Copy button of its own, since
 * the drawn diagram hides the code block, and `onDiagramDrawn` lets the conversation
 * follow the end when a diagram draws after the last streamed chunk.
 */
import type { AgentTask } from "@/bindings";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { highlightInto } from "@/editor/lsp/markdown";
import { mathExtension } from "@/editor/lsp/markdownMath";
import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import { iconNode } from "@/ui/iconNode";
import { executeAction } from "@/platform/actions";
import { takeDetachedHtml } from "@/platform/detachedDocument";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type SymbolMatch } from "@/platform/ipc";
import { effectiveRoots } from "@/platform/languageSettings";
import { openExternalUrl } from "@/platform/openUrl";
import { ipcPath } from "@/platform/paths";
import { basename, useProject } from "@/platform/project";
import { attachedProjectOf, currentDetectedRoots, currentRoots, useProjectRoots } from "@/platform/projectRoots";
import { copyText, fileIconName } from "@/ui";
import { editorService, type DeclarationChoice } from "@/workbench/contributions";
import { hasMermaid, renderMermaidIn } from "@/features/viewers/markdown/mermaid";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { fileHref, pathLink, symbolRef, webUrl, type PathLink, type SymbolRef } from "./conversation";
import {
  fetchGithubMeta,
  getResolvedMeta,
  isStaleMeta,
  issueIcon,
  openGithubItem,
  parseGithubItemUrl,
  prIcon,
  type ParsedGithubItemUrl,
} from "./ghMeta";
import { useAgentsHomeDir } from "./home";
import { loadImages, type MessageImages } from "./markdownImages";
import { fileExists, referenceHover } from "./ReferenceChip";
import {
  parseRemoteCoordinates,
  type IssueAssetState,
  type PullRequestAssetState,
  type RemoteItemMeta,
} from "./sessionAssetsModel";
import { useAgents } from "./store";
import { conversationContextTiers, folderPathHint } from "./symbolContext";
import {
  contextLookupRoots,
  lookupLinkedWorktrees,
  lookupRepoRoots,
  lookupSymbolsAcross,
  nestedReposUnder,
  symbolLookupPlan,
  symbolsForTask,
  symbolTargets,
} from "./symbolLinks";
import { originRemoteUrl } from "./originRemote";
import styles from "./Session.module.css";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang, raw }) {
      if (lang?.trim().split(/\s+/)[0]?.toLowerCase() !== "mermaid") return false;
      // Marked emits a code token even while its closing fence is still arriving.
      const opening = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
      const closing = /\n {0,3}(`{3,}|~{3,}) *\n?$/.exec(raw)?.[1];
      const source = `<pre><code class="language-mermaid">${escapeHtml(text)}</code></pre>`;
      return opening && closing?.startsWith(opening) ? `<div data-mermaid="">${source}</div>\n` : `${source}\n`;
    },
  },
}).use(mathExtension());

/** Rendered messages by text, least recently used first: reopening a conversation renders it again. */
const rendered = new Map<string, string>();
const RENDERED_MAX = 500;
/** Cap total cached HTML characters (~4 MB UTF-16) so 500 large replies cannot pin tens of MB in WebKit. */
const RENDERED_MAX_CHARS = 2 * 1024 * 1024;
let renderedChars = 0;

let purifier: ReturnType<typeof DOMPurify> | null = null;

/** Whether the webview would read `value` as an address on another host: it drops blanks and takes `\` for `/`. */
const namesHost = (value: string) =>
  /^(https?:|[\\/]{2})/i.test([...value].filter((c) => c.charCodeAt(0) > 32).join(""));

function purify(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  const p = DOMPurify(window);
  // A reply reaches another host only when the user asks: a link they click, an image `loadImages` holds.
  // `poster`, `background` and the `src` of other tags would fetch as soon as the reply renders.
  p.addHook("uponSanitizeAttribute", (node, data) => {
    if (data.attrName === "alt" || data.attrName === "title") return;
    if (data.attrName === "href" && node.tagName === "A") {
      // A drive letter or local `file://` URL looks like an unsafe scheme to DOMPurify.
      // Keep only validated local paths.
      const link = fileHref(data.attrValue, "");
      if (link && (/^[a-z]:\//i.test(link.path) || /^file:\/\//i.test(data.attrValue))) data.forceKeepAttr = true;
      return;
    }
    if (namesHost(data.attrValue)) data.keepAttr = false;
  });
  const sources = new WeakMap<Node, string>();
  // Preserve image-only file URLs without relaxing URI sanitizing for links or other tags.
  p.addHook("beforeSanitizeAttributes", (node) => {
    if (node.tagName !== "IMG") return;
    sources.set(node, node.getAttribute("src") ?? "");
    node.removeAttribute("src");
  });
  p.addHook("afterSanitizeAttributes", (node) => {
    const src = sources.get(node);
    if (src) node.setAttribute("data-image-src", src);
  });
  purifier = p;
  return p;
}

/**
 * `text` cut into its top-level blocks (a paragraph, a list, a fence…), each with the
 * blank lines after it, so they join back into `text`. While a reply streams only its
 * last block changes: the others keep their rendering. Reference links reach across
 * blocks, and an HTML block can open in one token and close in another, so a text with
 * either stays whole. The blocks before the last of `previous` (this text's blocks
 * before it streamed on) have ended: when `text` still starts with them, only the rest
 * is cut again.
 */
export function markdownBlocks(text: string, previous: readonly string[] = []): string[] {
  let stable = 0;
  let offset = 0;
  while (stable < previous.length - 1 && text.startsWith(previous[stable]!, offset))
    offset += previous[stable++]!.length;
  if (stable) {
    const rest = lexBlocks(text.slice(offset));
    if (rest) return [...previous.slice(0, stable), ...rest];
  }
  return lexBlocks(text) ?? [text];
}

/** `text`'s blocks, or `null` when it has to render whole. */
function lexBlocks(text: string): string[] | null {
  const tokens = marked.lexer(text);
  if (Object.keys(tokens.links).length || tokens.some((t) => t.type === "html")) return null;
  const blocks: string[] = [];
  for (const t of tokens) {
    if (t.type === "space" && blocks.length) blocks[blocks.length - 1] += t.raw;
    else blocks.push(t.raw);
  }
  // The lexer can drop what it doesn't keep in a token (trailing whitespace); keep the text whole.
  return blocks.join("") === text ? blocks : null;
}

export function markdownHtml(text: string): string {
  let html = rendered.get(text);
  if (html === undefined) {
    html = renderHtml(text);
    const entryChars = text.length + html.length;
    if (entryChars > RENDERED_MAX_CHARS) return html;
    while (rendered.size >= RENDERED_MAX || (rendered.size > 0 && renderedChars + entryChars > RENDERED_MAX_CHARS)) {
      const oldestKey = rendered.keys().next().value!;
      const oldestVal = rendered.get(oldestKey)!;
      rendered.delete(oldestKey);
      renderedChars -= oldestKey.length + oldestVal.length;
    }
    renderedChars += entryChars;
  } else {
    rendered.delete(text);
  }
  rendered.set(text, html);
  return html;
}

function renderHtml(text: string): string {
  const html = marked.parse(text, { async: false }) as string;
  // Replies can quote repository content. Styles would reach the whole IDE, and the click
  // handlers below trust `data-copy` / `data-path`, which only `enhance` may set.
  const root = purify().sanitize(html, {
    USE_PROFILES: { html: true },
    RETURN_DOM: true,
    FORBID_TAGS: ["style", "form", "source"],
    FORBID_ATTR: ["style", "srcset"],
    ALLOW_DATA_ATTR: false,
    // Only the mermaid and math placeholders written by the renderer above; data attributes
    // quoted in a reply stay out.
    ADD_ATTR: ["data-mermaid", "data-math"],
  });
  if (!(root instanceof HTMLElement)) return "";
  renderMath(root);
  root.querySelectorAll("li").forEach(wrapLooseText);
  setTextDirections(root);
  // WebKit cuts controls inside <pre> out of a text selection, even when transparent.
  root.querySelectorAll("pre").forEach((pre) => {
    if (pre.parentElement?.hasAttribute("data-mermaid")) return;
    const block = document.createElement("div");
    block.className = styles.codeBlock!;
    pre.replaceWith(block);
    block.appendChild(pre);
  });
  return takeDetachedHtml(root);
}

const UNDIRECTED = "pre, code, .katex";
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;

/**
 * Text blocks take the direction of their first letter outside code, so a Persian, Arabic or
 * Hebrew paragraph, list, quote or table runs right to left. Set on each block rather than
 * `dir="auto"`, which skips descendants that have their own `dir` (a quote's paragraphs, a
 * list's items). Inline code follows its own text; code blocks and math stay left to right.
 */
function setTextDirections(root: HTMLElement) {
  for (const el of root.querySelectorAll("p, li, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, table"))
    el.setAttribute("dir", textDirection(el));
  for (const el of root.querySelectorAll(":not(pre) > code")) el.setAttribute("dir", "auto");
  for (const el of root.querySelectorAll("pre, .katex")) el.setAttribute("dir", "ltr");
}

function textDirection(block: Element): "ltr" | "rtl" {
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node instanceof Element && node.matches(UNDIRECTED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const letter = /\p{L}/u.exec(node.textContent ?? "")?.[0];
    if (letter) return RTL_LETTER.test(letter) ? "rtl" : "ltr";
  }
  return "ltr";
}

const BLOCK = new Set(["UL", "OL", "P", "PRE", "BLOCKQUOTE", "TABLE", "HR", "DIV", "H1", "H2", "H3", "H4", "H5", "H6"]);

/**
 * Puts the text of an item that also holds a nested list (or other blocks) in its own
 * block. Otherwise WebKit paints a stray sliver of selection from the end of that text
 * to the right edge when a selection ends there.
 */
function wrapLooseText(li: Element) {
  const nodes = [...li.childNodes];
  if (!nodes.some((n) => BLOCK.has(n.nodeName))) return;
  let run: ChildNode[] = [];
  const flush = () => {
    if (run.some((n) => n.nodeType !== Node.TEXT_NODE || n.textContent!.trim())) {
      const div = li.ownerDocument.createElement("div");
      run[0]!.before(div);
      div.append(...run);
    }
    run = [];
  };
  for (const n of nodes) {
    if (BLOCK.has(n.nodeName)) flush();
    else run.push(n);
  }
  flush();
}

export function openPathLink(link: PathLink) {
  const selection = link.line === undefined ? undefined : { line: link.line, col: link.col ?? 0 };
  if (selection) {
    void editorService().openFile(link.path, { selection, focus: true });
    return;
  }
  const trimmed = link.path.replace(/[\\/]+$/, "");
  if (link.path.endsWith("/") || link.path.endsWith("\\")) {
    void executeAction("navigate.selectInProjectView", trimmed || link.path);
    return;
  }
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  // Paths without a file extension (e.g. `fixtures/java-app` from Find/Search tool locations)
  // are often directories; probe first so we select them in the Project view instead of opening
  // a broken "is a directory" editor tab.
  const looksLikeFile = name.includes(".") && !name.startsWith(".");
  if (!looksLikeFile && isTauri() && typeof commands.fsProbe === "function") {
    void call(commands.fsProbe(link.path)).then(
      () => void editorService().openFile(link.path, { focus: true }),
      (err: unknown) => {
        const msg =
          typeof err === "object" && err && "message" in err
            ? String((err as { message: unknown }).message)
            : String(err);
        if (/is a directory/i.test(msg)) {
          void executeAction("navigate.selectInProjectView", trimmed || link.path);
        } else {
          void editorService().openFile(link.path, { focus: true });
        }
      },
    );
    return;
  }
  void editorService().openFile(link.path, { selection, focus: true });
}

/** The symbol each inline code span names. */
const symbolRefs = new WeakMap<Element, SymbolRef>();
/** Whether inline code that names a symbol also names an existing file (which it then opens). */
const fileChecks = new WeakMap<Element, Promise<boolean>>();
/** Inline code naming a symbol defined in several places: the chooser's targets. */
const choices = new WeakMap<Element, DeclarationChoice[]>();
/** Finds again what an inline code span linked to a symbol names: its definition may have moved. */
const symbolLinked = new WeakMap<Element, () => Promise<SymbolMatch[]>>();
/** How long a reply's text stays unchanged before its symbols are looked up. */
const SETTLE_MS = 400;
/** Backoff delays (ms) when retrying symbol links after transient worktree enumeration failures. */
const WORKTREE_RETRY_DELAYS_MS = [1000, 3000, 8000] as const;

/**
 * Shared IntersectionObserver for Markdown symbol resolution: observes each `<Markdown>`
 * block container rather than every inline `<code>` span so long conversations do not create
 * hundreds of observers or tens of thousands of `RenderInline` rect walks per frame.
 */
type SharedSymbolObserver = {
  ctor: typeof IntersectionObserver;
  observer: IntersectionObserver;
  callbacks: Map<Element, () => void>;
};
let sharedSymbolObserver: SharedSymbolObserver | null = null;

function observeMarkdownSymbols(el: Element, onVisible: () => void): () => void {
  const Ctor = globalThis.IntersectionObserver;
  if (!sharedSymbolObserver || sharedSymbolObserver.ctor !== Ctor) {
    sharedSymbolObserver?.observer.disconnect();
    const callbacks = new Map<Element, () => void>();
    const observer = new Ctor((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = callbacks.get(entry.target);
        if (!cb) continue;
        callbacks.delete(entry.target);
        observer.unobserve(entry.target);
        cb();
      }
      if (callbacks.size === 0 && sharedSymbolObserver?.observer === observer) {
        observer.disconnect();
        sharedSymbolObserver = null;
      }
    });
    sharedSymbolObserver = { ctor: Ctor, observer, callbacks };
  }
  const state = sharedSymbolObserver;
  state.callbacks.set(el, onVisible);
  state.observer.observe(el);
  return () => {
    if (state.callbacks.delete(el)) {
      state.observer.unobserve(el);
      if (state.callbacks.size === 0 && sharedSymbolObserver === state) {
        state.observer.disconnect();
        sharedSymbolObserver = null;
      }
    }
  };
}

function mentionedPaths(
  root: HTMLElement,
  cwd: string,
  home: string | null,
  nestedRepos: readonly string[],
): { files: string[]; contextPaths: string[] } {
  const files: string[] = [];
  const contextPaths: string[] = [];
  const seenFiles = new Set<string>();
  const seenContext = new Set<string>();
  const addFile = (path: string | undefined) => {
    if (!path || seenFiles.has(path)) return;
    seenFiles.add(path);
    files.push(path);
  };
  const addContext = (path: string | null | undefined) => {
    if (!path || seenContext.has(path)) return;
    seenContext.add(path);
    contextPaths.push(path);
  };
  const normCwd = ipcPath(cwd).replace(/\/+$/, "");
  const foldCase = /^[A-Za-z]:\//.test(normCwd) || normCwd.startsWith("//");
  const repoByName = new Map<string, string>();
  const prefix = normCwd ? (normCwd.endsWith("/") ? normCwd : `${normCwd}/`) : "";
  for (const repo of nestedRepos) {
    if (!prefix) continue;
    const match = foldCase ? repo.toLowerCase().startsWith(prefix.toLowerCase()) : repo.startsWith(prefix);
    if (!match) continue;
    const rel = repo.slice(prefix.length);
    if (rel && !rel.includes("/")) repoByName.set(foldCase ? rel.toLowerCase() : rel, repo);
  }
  for (const code of root.querySelectorAll("code")) {
    if (code.parentElement?.tagName === "PRE") continue;
    const text = code.textContent ?? "";
    const symbolFile = symbolRefs.get(code)?.file;
    if (symbolFile) {
      addContext(pathLink(symbolFile, cwd, home)?.path);
      continue;
    }
    const relFile = pathLink(text, "", home)?.path;
    if (relFile) {
      addFile(relFile);
      addContext(pathLink(text, cwd, home)?.path);
      continue;
    }
    const dir = folderPathHint(text, cwd, home);
    if (dir) {
      addContext(dir);
      continue;
    }
    const trimmed = text.trim();
    const repo = repoByName.get(foldCase ? trimmed.toLowerCase() : trimmed);
    if (repo) addContext(repo);
  }
  for (const anchor of root.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href") ?? "";
    const relFile = fileHref(href, "", home)?.path;
    if (relFile && !relFile.endsWith("/")) addFile(relFile);
    const resolved = fileHref(href, cwd, home)?.path;
    if (resolved) addContext(resolved.replace(/\/+$/, ""));
  }
  return { files, contextPaths };
}

/** Cached GitHub `owner/repo` per workspace root so PR/Issue clicks know if an item is local. */
const repoOwnerCache = new Map<string, Promise<string | null>>();

function currentGithubRepo(repoRoot: string | null): Promise<string | null> {
  if (!isTauri() || typeof commands.vcsRemotes !== "function") return Promise.resolve(null);
  const key = repoRoot ?? "";
  let cached = repoOwnerCache.get(key);
  if (!cached) {
    cached = originRemoteUrl(repoRoot).then((url) => {
      const parsed = parseRemoteCoordinates(url);
      return parsed?.kind === "github" ? parsed.repo : null;
    });
    repoOwnerCache.set(key, cached);
  }
  return cached;
}

function relativeDisplay(path: string, cwd: string): string {
  const normCwd = cwd.replace(/[\\/]+$/, "");
  if (normCwd && (path.startsWith(`${normCwd}/`) || path.startsWith(`${normCwd}\\`))) {
    return path.slice(normCwd.length + 1);
  }
  return basename(path.replace(/[\\/]+$/, "")) || path;
}

function setLeadingIcon(el: HTMLElement, icon: string, size: number) {
  let holder = el.querySelector<HTMLElement>(`:scope > .${styles.inlineEntityIcon}`);
  if (!holder) {
    holder = document.createElement("span");
    holder.className = styles.inlineEntityIcon!;
    holder.setAttribute("aria-hidden", "true");
    el.prepend(holder);
    el.style.setProperty("--reference-icon-size", `${size}px`);
    el.classList.add(styles.iconReference!);
    // A short identifier can set a table column’s minimum width. Long paths and titles must wrap.
    if (/^\S{1,16}$/u.test(el.textContent ?? "")) el.classList.add(styles.shortReference!);
  }
  holder.replaceChildren(iconNode(icon, size));
}

function markPath(element: HTMLElement, link: PathLink, cwd = "", showIcon = true) {
  element.classList.add(styles.fileLink!);
  element.dataset.path = link.path;
  if (link.line !== undefined) element.dataset.line = String(link.line);
  if (link.col !== undefined) element.dataset.col = String(link.col);
  element.title = tx`Open ${link.path}`;
  const isDir = link.path.endsWith("/") || link.path.endsWith("\\");
  const rel = relativeDisplay(link.path, cwd);
  element.dataset.refPath = link.path;
  element.dataset.refRel = isDir && !rel.endsWith("/") ? `${rel}/` : rel;
  if (link.line !== undefined) element.dataset.refLines = String(link.line + 1);
  if (showIcon) {
    const clean = link.path.replace(/[\\/]+$/, "");
    const icon = isDir ? "folder" : fileIconName(basename(clean), clean);
    setLeadingIcon(element, icon, 13);
  }
}

/** Commits already found, by repository and abbreviated id: a streaming reply repaints its last block on every chunk. */
const knownCommits = new Map<string, string>();
const commitLookups = new Map<string, Promise<string | null>>();

/** The full id of `sha` in `repo`; null when it is missing or ambiguous there. */
function findCommit(repo: string, sha: string): Promise<string | null> {
  const key = `${repo}\0${sha}`;
  const pending = commitLookups.get(key);
  if (pending) return pending;
  const lookup = call(
    commands.vcsLog(repo, { branch: sha, path: null, author: null, text: null, skip: 0, limit: 1 }),
  ).then(
    ([commit]) => {
      if (!commit?.id.startsWith(sha)) return null;
      if (knownCommits.size >= 1000) knownCommits.clear();
      knownCommits.set(key, commit.id);
      return commit.id;
    },
    () => null,
  );
  commitLookups.set(key, lookup);
  // The commit may be made, or fetched, later.
  void lookup.then(() => setTimeout(() => commitLookups.delete(key), 5000));
  return lookup;
}

/** Matches a 7–40 char lowercase hex commit SHA containing both digits and a–f letters. */
function isCommitSha(text: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(text) && /[0-9]/.test(text) && /[a-f]/.test(text);
}

function buildLookupPlan(cwd: string, taskProjectRoot?: string | null, isolation?: AgentTask["isolation"]) {
  const { project } = useProject.getState();
  const attached = attachedProjectOf(cwd) ?? (taskProjectRoot ? attachedProjectOf(taskProjectRoot) : null);
  return symbolLookupPlan({
    cwd,
    taskProjectRoot,
    isolation,
    windowRoot: project?.root,
    workspaceProjects: project?.workspace?.projects,
    roots: attached ? effectiveRoots(attached.detected, attached.structure) : currentRoots(),
    detectedRoots: attached ? attached.detected : currentDetectedRoots(),
    rootsBase: attached ? attached.root : project?.root,
  });
}

function planSignature(plan: ReturnType<typeof symbolLookupPlan>): string {
  return `${plan.within}\0${plan.sourceRoot}\0${plan.remapTo ?? ""}\0${plan.excludeFromRemap?.join("\0") ?? ""}`;
}

interface SymbolLinkPass {
  isCurrent(): boolean;
  spansForContext(key: string): HTMLElement[];
  didLookUp(span: HTMLElement): void;
  retry(): void;
}

/** Opens what an inline code span links to, or offers the places a symbol is defined in. */
function openCodeLink(code: HTMLElement) {
  const targets = choices.get(code);
  if (targets) {
    const rect = code.getBoundingClientRect();
    void editorService().chooseDeclaration?.(targets, symbolRefs.get(code)!.name, { x: rect.left, y: rect.bottom + 2 });
    return;
  }
  const { path, line, col } = code.dataset;
  if (!path) return;
  openPathLink({
    path,
    line: line === undefined ? undefined : Number(line),
    col: col === undefined ? undefined : Number(col),
  });
}

function clearSymbolLink(code: HTMLElement) {
  choices.delete(code);
  delete code.dataset.path;
  delete code.dataset.line;
  delete code.dataset.col;
  delete code.dataset.refPath;
  delete code.dataset.refRel;
  delete code.dataset.refLines;
  code.removeAttribute("title");
  code.classList.remove(styles.fileLink!);
}

function showSymbolLink(code: HTMLElement, targets: SymbolMatch[], cwd: string) {
  if (targets.length > 1) {
    code.classList.add(styles.fileLink!);
    choices.set(code, targets);
    return;
  }
  const { path, range } = targets[0]!;
  markPath(code, { path, line: range.start.line, col: range.start.col }, cwd, false);
}

/** Points a symbol link at where its definition is now. One the index no longer has keeps its last place. */
async function refreshSymbolLink(code: HTMLElement, cwd: string) {
  const find = symbolLinked.get(code);
  if (!find) return;
  const targets = await find();
  if (!targets.length || symbolLinked.get(code) !== find) return;
  clearSymbolLink(code);
  showSymbolLink(code, targets, cwd);
}

/** Links the reply's pending symbols to their definitions. */
async function linkSymbols(
  root: HTMLElement,
  pass: SymbolLinkPass,
  cwd: string,
  home: string | null,
  taskProjectRoot?: string | null,
  isolation?: AgentTask["isolation"],
  sessionKey?: string,
  entryIndex?: number,
) {
  const plan = buildLookupPlan(cwd, taskProjectRoot, isolation);
  const expectedPlanKey = planSignature(plan);
  const project = useProject.getState().project;
  const repoRoots = plan.remapTo || !plan.within ? [] : await lookupRepoRoots(project?.root ?? cwd);
  if (!pass.isCurrent()) return;
  const nestedRepos = nestedReposUnder(cwd, repoRoots);
  const entries = sessionKey ? useAgents.getState().entries.get(sessionKey) : undefined;
  const conversation = conversationContextTiers(entries, entryIndex, cwd, home);
  const mentioned = mentionedPaths(root, cwd, home, nestedRepos);
  const contextTiers = [...conversation.currentTurn, ...conversation.priorTurns];
  const spans = pass.spansForContext(JSON.stringify([expectedPlanKey, cwd, mentioned, conversation, repoRoots]));
  if (!spans.length) return;
  const lookupFolders = contextLookupRoots(plan, cwd, mentioned.contextPaths, conversation, repoRoots);
  if (!lookupFolders.length) return;
  const refs = spans.map((code) => symbolRefs.get(code)!);
  const answers = lookupSymbolsAcross(
    lookupFolders,
    refs.map((ref) => ref.name),
  );
  let wtLookup = plan.remapTo ? await lookupLinkedWorktrees(plan.sourceRoot) : { ok: true, worktrees: [] };
  if (plan.remapTo && !wtLookup.ok) wtLookup = await lookupLinkedWorktrees(plan.sourceRoot);
  const unverifiedMembers = wtLookup.ok ? [] : (useProject.getState().project?.workspace?.projects ?? []);
  const targetContext = {
    replyPaths: mentioned.contextPaths,
    tiers: contextTiers,
    repoRoots,
  };
  let needsRetry = false;
  await Promise.all(
    spans.map(async (code, at) => {
      if (await fileChecks.get(code)) {
        if (pass.isCurrent()) pass.didLookUp(code);
        return;
      }
      const ref = refs[at]!;
      const targetsIn = (symbols: SymbolMatch[]) => {
        const found = symbolsForTask(symbols, plan, wtLookup.worktrees, unverifiedMembers);
        return symbolTargets(ref, found, mentioned.files, cwd, targetContext);
      };
      const raw = await answers.get(ref.name)!;
      const targets = targetsIn(raw);
      if (
        !pass.isCurrent() ||
        !code.isConnected ||
        planSignature(buildLookupPlan(cwd, taskProjectRoot, isolation)) !== expectedPlanKey
      ) {
        return;
      }
      if (targets.length || wtLookup.ok || !raw.length) {
        pass.didLookUp(code);
      } else {
        needsRetry = true;
      }
      if (!targets.length) return;
      symbolLinked.set(code, async () =>
        targetsIn(await lookupSymbolsAcross(lookupFolders, [ref.name]).get(ref.name)!),
      );
      showSymbolLink(code, targets, cwd);
    }),
  );
  if (needsRetry && pass.isCurrent()) pass.retry();
}

const COPIED_MS = 2000;
const copiedTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function setCopyState(button: HTMLElement, copied: boolean) {
  const label = tx(copied ? "Copied" : "Copy Code");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.replaceChildren(iconNode(copied ? "check" : "copy", 14));
  button.toggleAttribute("data-copied", copied);
}

/** Shows a check on a code block's Copy button for a moment. */
function flashCopied(button: HTMLElement) {
  clearTimeout(copiedTimers.get(button));
  setCopyState(button, true);
  copiedTimers.set(
    button,
    setTimeout(() => setCopyState(button, false), COPIED_MS),
  );
}

const githubPills = new WeakMap<HTMLAnchorElement, { item: ParsedGithubItemUrl; pending: boolean }>();

function paintGithubPill(anchor: HTMLAnchorElement, item: ParsedGithubItemUrl, meta?: RemoteItemMeta | null) {
  const state = meta?.state ?? "open";
  if (anchor.dataset.ghState !== state) {
    anchor.dataset.ghState = state;
    setLeadingIcon(
      anchor,
      item.kind === "pr" ? prIcon(state as PullRequestAssetState) : issueIcon(state as IssueAssetState),
      13,
    );
  }
  if (meta?.title) anchor.title = `#${item.number} — ${meta.title}\n${anchor.getAttribute("href")}`;
}

/** Highlighting, Copy buttons and file links over freshly rendered `root`. */
function enhance(root: HTMLElement, repo: string, cwd: string, home: string | null, images: MessageImages): () => void {
  let alive = true;
  const disposeImages = loadImages(root, cwd, images);
  root.querySelectorAll<HTMLElement>("code").forEach((code) => {
    if (code.children.length > 0 || code.closest("pre, a, button")) return;
    const url = webUrl(code.textContent ?? "");
    if (!url) return;
    const anchor = code.ownerDocument.createElement("a");
    anchor.setAttribute("href", url);
    anchor.classList.add(styles.urlLink!);
    code.replaceWith(anchor);
    anchor.append(code);
  });
  root.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((anchor) => {
    const href = anchor.getAttribute("href")!;
    const link = fileHref(href, cwd, home);
    const location =
      link?.line === undefined ? "" : `:${link.line + 1}${link.col === undefined ? "" : `:${link.col + 1}`}`;
    const target = link ? `${link.path}${location}` : href;
    anchor.title = anchor.title && anchor.title !== target ? `${anchor.title}\n${target}` : target;
    if (link) {
      const isDir = link.path.endsWith("/") || link.path.endsWith("\\");
      const clean = link.path.replace(/[\\/]+$/, "");
      const rel = relativeDisplay(link.path, cwd);
      anchor.classList.add(styles.fileLink!);
      anchor.dataset.refPath = link.path;
      anchor.dataset.refRel = isDir && !rel.endsWith("/") ? `${rel}/` : rel;
      if (link.line !== undefined) anchor.dataset.refLines = String(link.line + 1);
      if (!anchor.querySelector("img")) {
        setLeadingIcon(anchor, isDir ? "folder" : fileIconName(basename(clean), clean), 13);
      }
      return;
    }
    const gh = parseGithubItemUrl(href);
    if (gh && !anchor.querySelector("img")) {
      anchor.classList.add(styles.entityLink!);
      anchor.dataset.ghKind = gh.kind;
      anchor.dataset.ghRepo = gh.ownerRepo;
      anchor.dataset.ghNumber = String(gh.number);
      githubPills.set(anchor, { item: gh, pending: false });
      paintGithubPill(anchor, gh, getResolvedMeta(gh.cacheKey));
    }
  });
  const copies: HTMLButtonElement[] = [];
  root.querySelectorAll<HTMLElement>("pre > code").forEach((code) => {
    const pre = code.parentElement!;
    const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice("language-".length) ?? null;
    const text = (code.textContent ?? "").replace(/\n+$/, "");
    code.textContent = text;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = styles.codeCopy!;
    setCopyState(copy, false);
    copy.dataset.copy = text;
    const block = pre.parentElement!;
    block.appendChild(copy);
    copies.push(copy);
    if (lang === "mermaid") {
      const pending = document.createElement("span");
      pending.className = styles.diagramPending!;
      pending.textContent = tx("Generating diagram…");
      block.append(pending);
    } else if (!block.hasAttribute("data-mermaid")) void highlightInto(code, text, lang);
  });
  root.querySelectorAll<HTMLElement>("code").forEach((code) => {
    if (code.parentElement?.tagName === "PRE" || code.closest("a")) return;
    const text = code.textContent ?? "";
    const ref = symbolRef(text);
    if (ref) symbolRefs.set(code, ref);
    const link = pathLink(text, cwd, home);
    if (link) {
      const exists = fileExists(link.path);
      if (ref) fileChecks.set(code, exists);
      void exists.then((found) => {
        if (alive && found) markPath(code, link, cwd, true);
      });
      return;
    }
    const sha = text.trim();
    if (!repo || !isCommitSha(sha)) return;
    const linkTo = (id: string) => {
      code.classList.add(styles.commitChip!);
      code.dataset.commitSha = id;
      code.dataset.commitRepo = repo;
      code.title = tx("Show Commit in Git Log");
      code.tabIndex = 0;
      code.setAttribute("role", "link");
      code.onkeydown = (event) => {
        if (event.key === "Enter") code.click();
      };
      setLeadingIcon(code, "commit", 12);
    };
    // The worktree may be gone. Resolve from the owning project, not the active editor.
    const known = knownCommits.get(`${repo}\0${sha}`);
    if (known) linkTo(known);
    else void findCommit(repo, sha).then((id) => alive && id && linkTo(id));
  });
  return () => {
    alive = false;
    copies.forEach((copy) => {
      clearTimeout(copiedTimers.get(copy));
      copy.remove();
    });
    disposeImages();
  };
}

interface PaintedBlock {
  source: string;
  nodes: ChildNode[];
  dispose: () => void;
}

/** Removes the painted blocks from `from` on. */
function clearBlocks(painted: PaintedBlock[], from: number) {
  for (const block of painted.splice(from)) {
    block.dispose();
    block.nodes.forEach((n) => n.remove());
  }
}

/** Link board citations only in prose, preserving code, links and user-authored markup. */
function linkPostNumbers(holder: HTMLElement, seq: number) {
  const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.data.includes("#") && !node.parentElement?.closest("a,code,pre,button")) nodes.push(node);
  }
  for (const node of nodes) {
    const parts = node.data.split(/(#\d+)/);
    if (parts.length === 1) continue;
    node.replaceWith(
      ...parts.map((part, index) => {
        if (index % 2 === 0 || Number(part.slice(1)) < 1 || Number(part.slice(1)) >= seq) return part;
        const link = document.createElement("a");
        link.href = "#post-" + part.slice(1);
        link.dataset.postSeq = part.slice(1);
        link.textContent = part;
        return link;
      }),
    );
  }
}

/**
 * Brings `root` to `sources`: blocks whose source is unchanged keep their nodes (and
 * whatever was drawn into them); the rest are rendered after them. The nodes go straight
 * into `root`, as a single rendering would put them, so styles and selections see one
 * message.
 */
function paintBlocks(
  root: HTMLElement,
  painted: PaintedBlock[],
  sources: string[],
  cwd: string,
  home: string | null,
  images: MessageImages,
  boardSeq: number,
  repo: string,
) {
  let same = 0;
  while (same < painted.length && same < sources.length && painted[same]!.source === sources[same]) same++;
  clearBlocks(painted, same);
  sources.slice(same).forEach((source, i, rest) => {
    const holder = document.createElement("div");
    // A streaming reply changes its last block on every frame: kept, those would push
    // the finished blocks of other messages out of the cache.
    holder.innerHTML = i === rest.length - 1 && !rendered.has(source) ? renderHtml(source) : markdownHtml(source);
    const dispose = enhance(holder, repo, cwd, home, images);
    if (boardSeq) linkPostNumbers(holder, boardSeq);
    const nodes = [...holder.childNodes];
    root.append(...nodes);
    painted.push({ source, nodes, dispose });
  });
}

const noTheme = () => "";
const noSubscription = () => () => {};

export function Markdown({
  text,
  streaming = false,
  cwd,
  projectRoot,
  isolation,
  sessionKey,
  entryIndex,
  onDiagramDrawn,
  boardPost,
}: {
  text: string;
  streaming?: boolean;
  boardPost?: { seq: number; onJump: (seq: number) => void };
  cwd: string;
  /** Owning project root recorded on the task (`task.projectRoot`), if any. */
  projectRoot?: string | null;
  /** Task isolation mode (`task.isolation`), so worktrees inside `projectRoot` remap to `cwd`. */
  isolation?: AgentTask["isolation"];
  /** Conversation entries key (`task.id` or `entriesKey(task.id, subagent.id)`) for turn/session context. */
  sessionKey?: string;
  /** Index of this entry inside the session's entries list, used to scope context to the current turn first. */
  entryIndex?: number;
  /** A diagram drew after the message rendered: the conversation may follow the end. */
  onDiagramDrawn?: () => void;
}) {
  const home = useAgentsHomeDir();
  const ref = useRef<HTMLDivElement>(null);
  const images = useRef<MessageImages>({ reads: new Map(), asked: new Set() });
  /** The blocks on screen, so a streamed chunk repaints only the blocks it changed. */
  const painted = useRef<PaintedBlock[]>([]);
  const boardSeq = boardPost?.seq ?? 0;
  const project = useProject((s) => s.project);
  const repo = projectRoot ?? attachedProjectOf(cwd)?.root ?? project?.root ?? cwd;
  const paintedScope = useRef(`${repo}\0${cwd}\0${home ?? ""}\0${boardSeq}\0${projectRoot ?? ""}\0${isolation ?? ""}`);
  /** The last drawing of each mermaid block, stood in while a changed one renders. */
  const diagrams = useRef<Node[]>([]);
  // Only diagrams need redrawing on theme changes. Reading computed styles while
  // mounting every reply in a long history forces repeated style recalculation.
  const mayHaveDiagram = /mermaid/i.test(text);
  const theme = useSyncExternalStore(
    mayHaveDiagram ? subscribeTheme : noSubscription,
    mayHaveDiagram ? themeKey : noTheme,
    noTheme,
  );
  useLayoutEffect(() => {
    images.current.onLoaded = onDiagramDrawn;
  }, [onDiagramDrawn]);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const scope = `${repo}\0${cwd}\0${home ?? ""}\0${boardSeq}\0${projectRoot ?? ""}\0${isolation ?? ""}`;
    if (paintedScope.current !== scope) {
      clearBlocks(painted.current, 0);
      paintedScope.current = scope;
    }
    const sources = markdownBlocks(
      text,
      painted.current.map((b) => b.source),
    );
    paintBlocks(root, painted.current, sources, cwd, home, images.current, boardSeq, repo);
  }, [text, cwd, home, boardSeq, projectRoot, isolation, repo]);
  useLayoutEffect(() => {
    const blocks = painted.current;
    return () => clearBlocks(blocks, 0);
  }, []);
  // Include pills in blocks reused across streamed chunks.
  useEffect(() => {
    const root = ref.current;
    if (!root || !isTauri()) return;
    for (const anchor of root.querySelectorAll<HTMLAnchorElement>("a[data-gh-kind]")) {
      const pill = githubPills.get(anchor);
      if (!pill || pill.pending) continue;
      const { item } = pill;
      const cached = getResolvedMeta(item.cacheKey);
      if (cached) paintGithubPill(anchor, item, cached);
      if (!isStaleMeta(item.cacheKey)) continue;
      pill.pending = true;
      void fetchGithubMeta(null, item.cacheKey, item.ownerRepo, item.kind, item.number).then((meta) => {
        pill.pending = false;
        if (meta && root.contains(anchor)) paintGithubPill(anchor, item, meta);
      });
    }
  });
  useEffect(() => (ref.current ? referenceHover(ref.current) : undefined), []);
  /** Symbol spans resolved using the last set of reply and session hints. */
  const looked = useRef(new WeakSet<Element>());
  const projectStructure = useProject((s) => s.settings?.projectStructure);
  const detectedRoots = useProjectRoots((s) => s.detected);
  const attachedRoots = useProjectRoots((s) => s.attached);
  const rootsProject = useProjectRoots((s) => s.root);
  const lastSymbolContext = useRef<string | null>(null);
  // Resolve symbols once the visible reply settles. A new paint cancels the previous pass,
  // including lookups for spans whose DOM was reused when a later paragraph changed the context.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    let current = true;
    let unobserve: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const timer = setTimeout(() => {
      const spans = [...root.querySelectorAll<HTMLElement>("code")].filter((code) => symbolRefs.has(code));
      if (!spans.length) return;
      const lookUp = () => {
        const pass: SymbolLinkPass = {
          isCurrent: () => current,
          spansForContext(key) {
            if (lastSymbolContext.current !== key) {
              lastSymbolContext.current = key;
              looked.current = new WeakSet<Element>();
              for (const code of spans) {
                if (symbolLinked.delete(code)) clearSymbolLink(code);
              }
            }
            return spans.filter((code) => !looked.current.has(code));
          },
          didLookUp: (span) => looked.current.add(span),
          retry() {
            if (retryTimer !== null || retryAttempt >= WORKTREE_RETRY_DELAYS_MS.length) return;
            const delay = WORKTREE_RETRY_DELAYS_MS[retryAttempt++]!;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (current && root.isConnected) lookUp();
            }, delay);
          },
        };
        void linkSymbols(root, pass, cwd, home, projectRoot, isolation, sessionKey, entryIndex);
      };
      if (typeof IntersectionObserver === "undefined") {
        lookUp();
        return;
      }
      unobserve = observeMarkdownSymbols(root, lookUp);
    }, SETTLE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
      if (retryTimer !== null) clearTimeout(retryTimer);
      unobserve?.();
    };
  }, [
    text,
    cwd,
    home,
    boardSeq,
    projectRoot,
    isolation,
    sessionKey,
    entryIndex,
    project,
    projectStructure,
    rootsProject,
    detectedRoots,
    attachedRoots,
  ]);
  // Mermaid diagrams: before paint, so cached ones don't flash their source. Only a
  // draw that lands after the render needs the follow — cached ones are in place by
  // the time the conversation's own render pass scrolls.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !hasMermaid(root)) return;
    const pass = renderMermaidIn(root, diagrams.current);
    let live = true;
    if (pass.async) void pass.done.then(() => live && onDiagramDrawn?.());
    return () => {
      live = false;
      pass.cancel();
    };
  }, [text, theme, onDiagramDrawn]);
  return (
    <div
      ref={ref}
      className={styles.markdown}
      data-streaming={streaming || undefined}
      onMouseOver={(e) => {
        const code = (e.target as HTMLElement).closest<HTMLElement>("code");
        if (code) void refreshSymbolLink(code, cwd);
      }}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        const copy = target.closest<HTMLElement>("button[data-copy]");
        if (copy) {
          void copyText(copy.dataset.copy ?? "").then(() => flashCopied(copy));
          return;
        }
        const code = target.closest<HTMLElement>("code");
        if (code && (choices.has(code) || code.dataset.path) && !window.getSelection()?.toString()) {
          if (symbolLinked.has(code)) void refreshSymbolLink(code, cwd).then(() => openCodeLink(code));
          else openCodeLink(code);
          return;
        }
        const commitEl = target.closest<HTMLElement>("code[data-commit-sha]");
        if (commitEl && !window.getSelection()?.toString()) {
          void executeAction("vcs.showCommit", { id: commitEl.dataset.commitSha, repo: commitEl.dataset.commitRepo });
          return;
        }
        const a = target.closest("a");
        if (!a) return;
        e.preventDefault();
        const sel = window.getSelection();
        if (e.detail > 0 && sel && !sel.isCollapsed && a.contains(sel.anchorNode) && a.contains(sel.focusNode)) return;
        const href = a.getAttribute("href") ?? "";
        if (boardPost && a.dataset.postSeq) {
          boardPost.onJump(Number(a.dataset.postSeq));
          return;
        }
        if (a.dataset.ghKind && a.dataset.ghNumber) {
          const kind = a.dataset.ghKind as "pr" | "issue";
          const number = Number(a.dataset.ghNumber);
          const ownerRepo = a.dataset.ghRepo ?? null;
          void currentGithubRepo(null).then((localRepo) =>
            openGithubItem({ kind, number, ownerRepo, url: href }, localRepo),
          );
          return;
        }
        if (/^https?:/i.test(href)) void openExternalUrl(href, { allowHandlers: true });
        else {
          const link = fileHref(href, cwd, home);
          if (link) openPathLink(link);
        }
      }}
    />
  );
}
