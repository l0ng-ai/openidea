/**
 * Hover tooltip (500ms): diagnostics under the pointer + quick documentation,
 * plus the explicit actions code.quickDocumentation (F1, sticky popup with
 * history, `docs.ts`), code.externalDocumentation (Shift+F1) and
 * code.quickDefinition (⌥Space, definition source popup).
 */
import { EditorSelection, Text } from "@codemirror/state";
import { javascriptLanguage } from "@codemirror/lang-javascript";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  closeHoverTooltips,
  hasHoverTooltips,
  hoverTooltip,
  repositionTooltips,
  ViewPlugin,
  type EditorView,
  type TooltipView,
} from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import {
  commands,
  isTauri,
  nextRequestId,
  type Hover,
  type Location,
  type Markup,
  type Pos,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { documentationSettings } from "@/platform/documentationSettings";
import { externalDocsMappings } from "@/platform/externalDocsSettings";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { openExternalUrl } from "@/platform/openUrl";
import { pythonExternalDocUrl } from "./semantic/python/externalDocs";
import { pythonImportStatement } from "./semantic/python/importStatement";
import { diagnosticsAt, type PlacedDiagnostic, type EditorDiagnostic } from "./diagnostics";
import { isEmptyMarkup, languageForPath, renderMarkup } from "./markdown";
import { selectableText } from "@/ui/selectableText";
import { debounce, docOf, lspRequest, reportLspError } from "./lsp";
import { requestNavigation } from "./configurationNavigation";
import { offsetToPos, rangeToOffsets } from "./positions";
import { showHint } from "./hint";
import { caretAnchor, focusPopup, openPopup, useLspPopup, type DefinitionTarget, type DocEntry } from "./popupStore";
import { selectedLookupDoc, showLookupDocs } from "./completion";
import { readFileLines, targetLabel, withDocument } from "./files";
import {
  docWindowPinned,
  docWindowVisible,
  hoverDoc,
  moveDocPopupToWindow,
  showInDocWindow,
  useDocWindow,
} from "./docs";
import { currentGesture } from "./gesture";
import { appendHoverDocumentation } from "./hoverAppend";
import { mountHoverDoc } from "./DocView";
import { structure } from "@/editor/structure";
import { basename } from "@/platform/project";
import { iconNode } from "@/ui/iconNode";
import { applyCodeAction, quickFixesAt } from "./intentions";
import { editorPrefs } from "@/platform/editorSettings";
import {
  activeEditor,
  CONTRIBUTED_HOVER,
  contributedAtAll,
  contributedProblemsAt,
  editorsFor,
  onEditorEvent,
  type ContributedHover,
  type EditorEvent,
  type TextEditorHandle,
} from "@/editor/api";
import { navigationModifierHeld, onNavigationModifier, pointerTarget } from "@/platform/navigationModifier";
import { languageSemantics } from "./semantic";
import { cssVariableHover } from "./cssVariables";
import { tooltipBounds } from "@/editor/core/cm/setup";

let hoverRequest: RequestId | null = null;

const COMMENT_DOC_MAX_LINES = 20;
const COMMENT_DOC_MAX_CHARS = 8_192;
const COMMENT_DOC_LANGUAGES = new Set(["javascript", "typescript", "javascriptreact", "typescriptreact"]);
const COMMENT_DOC_COMPONENTS = new Set(["vue", "svelte", "astro"]);
const COMMENT_DOC_DECLARATIONS = new Set([
  "VariableDeclaration",
  "FunctionDeclaration",
  "ClassDeclaration",
  "InterfaceDeclaration",
  "TypeAliasDeclaration",
  "EnumDeclaration",
  "NamespaceDeclaration",
  "Property",
  "PropertyDeclaration",
  "MethodDeclaration",
  "PropertyType",
  "MethodType",
]);

function commentDeclaration(name: SyntaxNode): SyntaxNode | null {
  let declaration = name.parent;
  if (!declaration || !COMMENT_DOC_DECLARATIONS.has(declaration.name)) return null;
  switch (name.name) {
    case "VariableDefinition":
      if (declaration.getChild("VariableDefinition")?.from !== name.from) return null;
      break;
    case "TypeDefinition":
    case "PropertyDefinition":
    case "PrivatePropertyDefinition":
      break;
    case "String":
      if (declaration.name !== "Property" || declaration.firstChild?.from !== name.from) return null;
      break;
    default:
      return null;
  }
  while (declaration.parent?.name === "ExportDeclaration" || declaration.parent?.name === "AmbientDeclaration") {
    declaration = declaration.parent;
  }
  return declaration;
}

function leadingCommentDoc(doc: Text, declaration: SyntaxNode): string | null {
  const start = doc.lineAt(declaration.from);
  if (doc.sliceString(start.from, declaration.from).trim()) return null;
  const blocks: string[] = [];
  const earliest = doc.line(Math.max(1, start.number - COMMENT_DOC_MAX_LINES)).from;
  const limit = Math.max(earliest, declaration.from - COMMENT_DOC_MAX_CHARS);
  let next = start.number;
  for (let node = declaration.prevSibling; node && node.from >= limit; node = node.prevSibling) {
    if (node.name !== "LineComment" && node.name !== "BlockComment") break;
    const first = doc.lineAt(node.from);
    const last = doc.lineAt(node.to);
    if (last.number !== next - 1) break;
    if (first.from < limit || last.to - first.from > COMMENT_DOC_MAX_CHARS) break;
    if (doc.sliceString(first.from, node.from).trim() || doc.sliceString(node.to, last.to).trim()) break;
    const text = doc.sliceString(node.from, node.to);
    if (node.name === "BlockComment" && (text.startsWith("/**") || !text.endsWith("*/"))) break;
    blocks.push(
      node.name === "LineComment"
        ? text.slice(2).trim()
        : text
            .slice(2, -2)
            .split("\n")
            .map((line, index) => (index === 0 ? line.trim() : line.trim().replace(/^\*\s?/, "")))
            .join("\n")
            .trim(),
    );
    next = first.number;
  }
  return blocks.reverse().join("\n").trim() || null;
}

/** The leading comment of the declaration whose name is at `at` in a JavaScript / TypeScript tree. */
function declarationCommentAt(text: Text, tree: Tree, at: number, active = (_side: -1 | 1) => true): string | null {
  const find = (side: -1 | 1) => (active(side) ? commentDeclaration(tree.resolveInner(at, side)) : null);
  const declaration = find(1) ?? find(-1);
  return declaration && leadingCommentDoc(text, declaration);
}

/** Files whose declarations the comment fallback reads, by extension: the parser dialect. */
const COMMENT_DOC_FILES: ReadonlyArray<[RegExp, string]> = [
  [/\.[mc]?tsx$/i, "ts jsx"],
  [/\.[mc]?ts$/i, "ts"],
  [/\.[mc]?jsx$/i, "jsx"],
  [/\.[mc]?js$/i, ""],
];

/** Larger files aren't parsed for a hover. */
const COMMENT_DOC_MAX_FILE = 1 << 20;

/**
 * A use of the name (another file, or further down this one): the comment above the declaration
 * the server's definition names (#9066). The server's own JSDoc already came with the hover.
 */
async function definitionCommentDoc(view: EditorView, pos: number): Promise<string | null> {
  const found = await requestNavigation(view, pos, "definition").catch(() => null);
  if (!Array.isArray(found) || found.length !== 1) return null;
  const [target] = found as Location[];
  const own = docOf(view);
  if (target!.path === own?.path) {
    const state = view.state;
    const at = rangeToOffsets(state.doc, target!.range).from;
    return declarationCommentAt(state.doc, syntaxTree(state), at, (side) =>
      javascriptLanguage.isActiveAt(state, at, side),
    );
  }
  const dialect = COMMENT_DOC_FILES.find(([ext]) => ext.test(target!.path))?.[1];
  if (dialect === undefined) return null;
  const lines = await readFileLines(target!.path);
  if (!lines || lines.reduce((n, l) => n + l.length + 1, 0) > COMMENT_DOC_MAX_FILE) return null;
  const text = Text.of(lines);
  const tree = javascriptLanguage.parser.configure({ dialect }).parse(text.toString());
  return declarationCommentAt(text, tree, rangeToOffsets(text, target!.range).from);
}

async function addCommentDocs(view: EditorView, language: string, pos: number, hover: Hover): Promise<Hover> {
  if (!COMMENT_DOC_LANGUAGES.has(language) && !COMMENT_DOC_COMPONENTS.has(language)) return hover;
  if (hover.contents.kind !== "markdown") return hover;
  const markdown = hover.contents.value.trim();
  const signature = /^(`{3,}|~{3,})[\w+#.-]*[ \t]*\r?\n[\s\S]*?^\1[ \t]*$/m.exec(markdown);
  if (signature?.[0] !== markdown || signature.index !== 0) return hover;
  const state = view.state;
  const at = hover.range ? rangeToOffsets(state.doc, hover.range).from : pos;
  const local = (side: -1 | 1) =>
    javascriptLanguage.isActiveAt(state, at, side) && !!commentDeclaration(syntaxTree(state).resolveInner(at, side));
  const docs =
    local(1) || local(-1)
      ? declarationCommentAt(state.doc, syntaxTree(state), at, (side) => javascriptLanguage.isActiveAt(state, at, side))
      : javascriptLanguage.isActiveAt(state, at, 1) || javascriptLanguage.isActiveAt(state, at, -1)
        ? await definitionCommentDoc(view, at)
        : null;
  if (!docs || markdown.includes(docs) || view.state.doc !== state.doc) return hover;
  return { ...hover, contents: { kind: "markdown", value: `${hover.contents.value}\n\n---\n\n${docs}` } };
}

/** Documentation of a language construct (PHP's `empty`) at `pos`, via the language's registration. */
function constructAt(state: EditorView["state"], pos: number, language: string | null | undefined) {
  return languageSemantics(language)?.constructAt?.(state, pos) ?? null;
}

type NativeHoverSource = [revision: number, markup: Markup];

export async function requestHover(
  view: EditorView,
  pos: number,
  includeCommentDocs = false,
  onNativeSource?: (source: NativeHoverSource) => void,
): Promise<Hover | null> {
  for (const own of contributedAtAll<ContributedHover>(view.state, CONTRIBUTED_HOVER, pos)) {
    const h = own(view.state, pos);
    if (!h) continue;
    const range = { start: offsetToPos(view.state.doc, h.from), end: offsetToPos(view.state.doc, h.to) };
    return { contents: { kind: "markdown", value: h.markdown }, range };
  }
  const doc = docOf(view);
  if (!doc) return null;
  const construct = constructAt(view.state, pos, doc.language);
  if (construct)
    return {
      contents: { kind: "markdown", value: construct.markdown },
      range: { start: offsetToPos(view.state.doc, construct.from), end: offsetToPos(view.state.doc, construct.to) },
    };
  // The server would describe the property the `var(--x)` is the value of, from this file only.
  const variable = await cssVariableHover(view, pos);
  if (variable) return variable;
  if (hoverRequest !== null && isTauri()) void commands.cancelRequest(hoverRequest);
  const id = (hoverRequest = nextRequestId());
  try {
    const state = view.state;
    const at = offsetToPos(state.doc, pos);
    const wanted = () => hoverRequest === id;
    const h = onNativeSource
      ? await lspRequest(() => commands.lspMouseHover(id, doc.doc, at), wanted)
          .then(([hover, source]) => {
            if (source) onNativeSource(source);
            return hover;
          })
          .catch((error: unknown) => {
            // An older remote backend may not expose the mouse-only command.
            // That must not remove its ordinary quick documentation.
            if (
              !(error instanceof Error) ||
              !error.message.includes("command lsp_mouse_hover is not available remotely")
            ) {
              throw error;
            }
            return lspRequest(() => commands.lspHover(id, doc.doc, at), wanted);
          })
      : await lspRequest(() => commands.lspHover(id, doc.doc, at), wanted);
    if (!h || isEmptyMarkup(h.contents)) return null;
    return includeCommentDocs && view.state.doc === state.doc && docOf(view) === doc
      ? await addCommentDocs(view, doc.language, pos, h)
      : h;
  } finally {
    if (hoverRequest === id) hoverRequest = null;
  }
}

/** Hover documentation with the plain comments above the declaration when the server sent none. */
export function requestHoverWithCommentDocs(view: EditorView, pos: number): Promise<Hover | null> {
  return requestHover(view, pos, true);
}

function diagnosticAction(label: string, shortcut: string | undefined, run: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cm-lsp-link-button";
  const text = document.createElement("span");
  text.className = "cm-lsp-diag-action-label";
  text.textContent = label;
  button.appendChild(text);
  if (shortcut) {
    const keys = document.createElement("span");
    keys.className = "cm-lsp-diag-shortcut";
    keys.textContent = shortcut;
    keys.setAttribute("aria-hidden", "true");
    button.appendChild(keys);
  }
  button.addEventListener("mousedown", (e) => e.preventDefault());
  button.addEventListener("click", run);
  return button;
}

interface HoverProblem extends PlacedDiagnostic {
  contributed: boolean;
}

function renderDiagnostics(view: EditorView, diags: HoverProblem[]): HTMLElement {
  const box = document.createElement("div");
  box.className = "cm-lsp-hover-diagnostics";
  for (const { diagnostic: d, from, to, contributed } of diags) {
    const typo = d.markClass?.includes("cm-lsp-typo");
    const row = document.createElement("div");
    row.className = `cm-lsp-diag cm-lsp-diag-${d.severity}`;
    row.appendChild(
      iconNode(
        typo ? "typo" : d.severity === "error" ? "error" : d.severity === "warning" ? "warning" : "info",
        16,
        "cm-lsp-diag-icon",
      ),
    );
    const msg = document.createElement("div");
    msg.className = "cm-lsp-diag-message";
    msg.textContent = d.message;
    row.appendChild(msg);
    if (contributed) {
      box.appendChild(row);
      continue;
    }
    if (d.source && editorPrefs().codeEditing.showDiagnosticSourceOnHover) {
      const src = document.createElement("span");
      src.className = "cm-lsp-diag-source";
      src.textContent = d.source;
      row.appendChild(src);
    }
    const actions = document.createElement("div");
    actions.className = "cm-lsp-diag-actions";
    const more = diagnosticAction(tx("More actions…"), shortcutLabel("code.showIntentions"), () => {
      view.dispatch({ selection: EditorSelection.cursor(from) });
      view.focus();
      void executeAction("code.showIntentions");
    });
    actions.appendChild(more);
    if (d.severity !== "hint") offerQuickFix(view, more, from, to, d);
    row.appendChild(actions);
    box.appendChild(row);
  }
  return box;
}

/** IDEA's hover link to the problem's preferred quick fix, shown once the server named one. */
function offerQuickFix(view: EditorView, before: HTMLElement, from: number, to: number, diagnostic: EditorDiagnostic) {
  const doc = view.state.doc;
  void quickFixesAt(view, from, to, diagnostic.problem)
    .then(([action]) => {
      if (!action || view.state.doc !== doc || !before.isConnected) return;
      const link = diagnosticAction(action.title, shortcutLabel("code.applyQuickFix"), () => {
        view.dispatch({ effects: closeHoverTooltips });
        view.focus();
        void applyCodeAction(view, action);
      });
      before.before(link);
    })
    .catch(() => {});
}

/**
 * Whether the plain hover (problems + quick documentation) stays out: while
 * ⌘/Ctrl is held the ⌘-hover link and its brief info (`navigation.ts`) own the
 * pointer, as in IDEA. Inlay hints and folded code have their own tooltips.
 */
export function hoverYields(view: EditorView): boolean {
  // A diff can stay mounted after navigation. Its body-level tooltip would cover the new tab.
  if (!view.dom.isConnected || view.dom.closest("[hidden], [aria-hidden='true']")) return true;
  return navigationModifierHeld() || !!pointerTarget()?.closest?.(".cm-lsp-inlay, .cm-foldPlaceholder");
}

/** The editor's standard hover card: selectable content in a themed popup. */
export function hoverCard(children: HTMLElement[]): HTMLElement {
  const dom = document.createElement("div");
  dom.className = `cm-lsp-hover ${selectableText}`;
  for (const child of children) dom.appendChild(child);
  return dom;
}

/** Problems always; quick documentation per Settings › Editor › Code Editing. */
export async function hoverSource(view: EditorView, pos: number) {
  if (hoverYields(view)) return null;
  const diags: HoverProblem[] = [
    ...contributedProblemsAt(view.state, pos).map(({ from, to, severity, message }) => ({
      from,
      to,
      diagnostic: { from, to, severity, message },
      contributed: true,
    })),
    ...diagnosticsAt(view, pos).map((d) => ({ ...d, contributed: false })),
  ];
  const documentAtHover = view.state.doc;
  const contextAtHover = docOf(view);
  let source: NativeHoverSource | undefined;
  let hover: Hover | null = null;
  // A navigation started here while the server answers outdates the answer: in the same file the
  // popup would open where the pointer was, over the target.
  const gesture = currentGesture(view);
  if (editorPrefs().codeEditing.quickDocOnHover)
    try {
      hover = await requestHover(view, pos, true, (native) => {
        source = native;
      });
    } catch (e) {
      reportLspError(view, e, false);
    }
  // ⌘/Ctrl pressed while the server answered.
  if (
    currentGesture(view) !== gesture ||
    hoverYields(view) ||
    view.state.doc !== documentAtHover ||
    docOf(view) !== contextAtHover
  )
    return null;
  if (!diags.length && !hover) return null;
  let from = pos,
    to = pos;
  if (hover?.range) ({ from, to } = rangeToOffsets(view.state.doc, hover.range));
  else if (diags.length) ({ from, to } = diags[0]!);
  else {
    const word = view.state.wordAt(pos);
    if (word) ({ from, to } = word);
  }
  const entry = hover && docEntry(view, pos, hover);
  return {
    pos: from,
    end: to,
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = `cm-lsp-hover ${selectableText}`;
      const tooltip: TooltipView = { dom };
      if (diags.length) {
        dom.appendChild(renderDiagnostics(view, diags));
        const fit = ({ left, right }: { left: number; right: number }) => {
          const width = `${Math.max(0, Math.floor(right - left) - 2)}px`;
          if (dom.style.getPropertyValue("--cm-diagnostic-hover-width") === width) return false;
          dom.style.setProperty("--cm-diagnostic-hover-width", width);
          return true;
        };
        tooltip.mount = () => void fit(tooltipBounds(view));
        tooltip.positioned = (space) => {
          if (fit(space)) repositionTooltips(view);
        };
      }
      if (!entry) return tooltip;
      // The same documentation view as F1's popup: links open in place, ← / →, Edit Source.
      dom.classList.add("cm-lsp-hover-doc");
      const doc = hoverDoc(entry, () => view.dispatch({ effects: closeHoverTooltips }), view.themeClasses);
      const unmountDoc = mountHoverDoc(dom.appendChild(document.createElement("div")), doc, () =>
        repositionTooltips(view),
      );
      tooltip.destroy = unmountDoc;
      if (source && contextAtHover) {
        const native = source;
        const mount = tooltip.mount;
        let cleanup = () => {};
        tooltip.mount = (mountedView) => {
          mount?.(mountedView);
          const isCurrent = () => {
            const state = doc.getState();
            return (
              dom.isConnected &&
              view.state.doc === documentAtHover &&
              docOf(view) === contextAtHover &&
              state.entries[state.index] === entry
            );
          };
          const close = appendHoverDocumentation(contextAtHover.doc, native, isCurrent, (items) => {
            for (const markdown of items) {
              const section = renderMarkup(
                { kind: "markdown", value: markdown },
                entry.language,
                undefined,
                undefined,
                true,
              );
              section.classList.add("cm-lsp-hover-append");
              dom.append(section);
            }
            repositionTooltips(view);
          });
          const off = doc.subscribe((state) => {
            if (state.entries[state.index] === entry) return;
            close();
            const contributions = dom.querySelectorAll(".cm-lsp-hover-append");
            for (const section of contributions) section.remove();
            if (contributions.length) repositionTooltips(view);
          });
          cleanup = () => {
            close();
            off();
          };
        };
        tooltip.destroy = () => {
          cleanup();
          unmountDoc();
        };
      }
      return tooltip;
    },
  };
}

/**
 * Pressing ⌘/Ctrl closes the open hover popups (documentation, problems,
 * debugger values) so the ⌘-hover info replaces them instead of stacking;
 * a popup the pointer is in stays (selecting text in it and copying).
 */
const hoverYieldsToNavigation = ViewPlugin.fromClass(
  class {
    private off: () => void;
    constructor(view: EditorView) {
      this.off = onNavigationModifier((held) => {
        if (!held || !hasHoverTooltips(view.state)) return;
        if (pointerTarget()?.closest?.(".cm-tooltip")) return;
        view.dispatch({ effects: closeHoverTooltips });
      });
    }
    destroy() {
      this.off();
    }
  },
);

export function hoverExtension(): Extension {
  return [
    hoverTooltip(hoverSource, {
      hoverTime: Math.max(100, editorPrefs().codeEditing.quickDocDelay),
      hideOnChange: true,
    }),
    hoverYieldsToNavigation,
  ];
}

/** The documentation popup has the keyboard (F1 pressed twice, or clicked into). */
function docPopupFocused(): boolean {
  return !!(document.activeElement as HTMLElement | null)?.closest?.("[data-lsp-doc]");
}

/** Lazily resolved declaration of the element at `pos` (Edit Source). */
function definitionOf(doc: number, pos: Pos): () => Promise<Location | null> {
  let found: Promise<Location | null> | null = null;
  return () =>
    (found ??= lspRequest(() => commands.lspGoto(doc, pos, "definition", null)).then(
      (locs) => locs[0] ?? null,
      () => null,
    ));
}

/** The documentation `hover` shows for `pos`, with its declaration for Edit Source. */
function docEntry(view: EditorView, pos: number, hover: Hover): DocEntry {
  const state = view.state;
  const ctx = docOf(view);
  const { doc } = state;
  const construct = constructAt(state, pos, ctx?.language);
  const python = (ctx?.language ?? ctx?.uiMode)?.toLowerCase() === "python";
  const source = ctx && !construct ? definitionOf(ctx.doc, offsetToPos(doc, pos)) : undefined;
  let statement: Promise<string | null> | undefined;
  let externalUrl: string | undefined;
  let externalResolved = false;
  return {
    markup: hover.contents,
    image: hover.image,
    language: ctx?.uiMode ?? ctx?.language ?? null,
    file: ctx?.path,
    source,
    // Resolved on demand: a popup only reads the URL when its More Actions menu opens.
    get externalUrl() {
      if (!externalResolved) {
        externalResolved = true;
        externalUrl =
          construct?.externalUrl ?? (python ? pythonExternalDocUrl(state, pos, externalDocsMappings()) : undefined);
      }
      return externalUrl;
    },
    importStatement:
      ctx && python && source
        ? () => (statement ??= pythonImportStatement(ctx.path, doc, pos, source).catch(() => null))
        : undefined,
  };
}

/** Whether Quick Documentation uses the Documentation tool window rather than a popup. */
function docsInWindow(): boolean {
  return !documentationSettings().openInPopup && docWindowVisible() && !docWindowPinned();
}

function showDoc(view: EditorView, entry: DocEntry, at: number) {
  if (docsInWindow()) {
    showInDocWindow(entry, view.themeClasses);
    return;
  }
  openPopup({
    kind: "doc",
    anchor: caretAnchor(view, at),
    entries: [entry],
    index: 0,
    themeClasses: view.themeClasses,
  });
}

export function showPhpConstructDocumentation(view: EditorView, pos: number): boolean {
  const construct = constructAt(view.state, pos, docOf(view)?.language);
  if (!construct) return false;
  showDoc(
    view,
    { markup: { kind: "markdown", value: construct.markdown }, language: "PHP", externalUrl: construct.externalUrl },
    construct.from,
  );
  return true;
}

/**
 * F1: documentation for the symbol at the caret in a popup (or the
 * Documentation tool window while it is open); in an open lookup, for its
 * selected item. Again on an open popup: focuses it; once more: moves it to
 * the tool window.
 */
export async function quickDocumentation(view: EditorView) {
  if (useLspPopup.getState().popup?.kind === "doc") {
    if (docPopupFocused()) moveDocPopupToWindow();
    else focusPopup();
    return;
  }
  const pos = view.state.selection.main.head;
  // The Documentation tool window needs no anchor in the editor, so a tab left meanwhile still feeds it.
  const gone = () => !view.dom.isConnected && !docsInWindow();
  // Only the popup needs the caret offset inside the text; a save trimming lines above can leave it past the end.
  const stale = () => gone() || (pos > view.state.doc.length && !docsInWindow());
  const lookup = showLookupDocs(view);
  if (lookup === "shown") return;
  if (lookup === "showing") {
    // The item's documentation doesn't depend on the text typed while it loads.
    const doc = await selectedLookupDoc(view).catch(() => null);
    if (gone()) return;
    if (!doc) showHint(view, "No documentation found");
    else showDoc(view, { markup: doc.markup, language: doc.language }, Math.min(pos, view.state.doc.length));
    return;
  }
  try {
    const hover = await requestHoverWithCommentDocs(view, pos);
    if (stale()) return;
    if (!hover) {
      showHint(view, "No documentation found");
      return;
    }
    showDoc(view, docEntry(view, pos, hover), hover.range ? rangeToOffsets(view.state.doc, hover.range).from : pos);
  } catch (e) {
    if (!stale()) reportLspError(view, e, true);
  }
}

type DocAutoUpdateEvent = Extract<EditorEvent, { type: "caretMoved" | "activeEditorChanged" }>;

function editorForDocEvent(event: DocAutoUpdateEvent): TextEditorHandle | null {
  if (event.type === "activeEditorChanged" && event.path === null) return null;
  const active = activeEditor();
  const { doc } = event;
  if (active && (doc === null || active.ctx.doc === doc)) return active;
  const editors = event.path ? editorsFor(event.path) : [];
  return (doc === null ? (editors[0] ?? active) : editors.find((e) => e.ctx.doc === doc)) ?? null;
}

/**
 * How long a caret move waits before Auto-Update asks the language server, so
 * typing or holding an arrow key sends one request per pause instead of one
 * per animation frame.
 */
export const AUTO_UPDATE_DEBOUNCE_MS = 200;

/**
 * Auto-Update: refreshes the Documentation tool window as the caret or active
 * editor changes while the window is visible, Auto-Update is on and the content
 * is not pinned. Caret moves are debounced; an active-editor change requests at
 * once and drops any pending caret move. Late answers for a previous position,
 * a closed editor, a pin, a hidden window, a disabled toggle or explicit
 * navigation of the window are dropped, as F1 Quick Documentation does;
 * failures stay silent like any background request.
 */
export function installDocumentationAutoUpdate(): () => void {
  let seq = 0;
  let disposed = false;
  const pending = debounce((run: () => void) => run(), AUTO_UPDATE_DEBOUNCE_MS);

  const refresh = (event: DocAutoUpdateEvent) => {
    pending.cancel();
    const mine = ++seq;
    if (!documentationSettings().autoUpdate || docWindowPinned() || !docWindowVisible()) return;
    const view = editorForDocEvent(event)?.view;
    if (!view || !view.dom.isConnected) return;
    const pos = event.type === "caretMoved" ? event.offset : view.state.selection.main.head;
    if (pos < 0 || pos > view.state.doc.length) return;

    const request = () => {
      const live = () =>
        !disposed &&
        mine === seq &&
        view.dom.isConnected &&
        documentationSettings().autoUpdate &&
        !docWindowPinned() &&
        docWindowVisible() &&
        pos <= view.state.doc.length;
      if (!live()) return;
      // Explicit navigation (Back/Forward, a followed link, F1) replaces the window's state; drop this late answer.
      const shown = useDocWindow.getState();
      const stale = () => !live() || useDocWindow.getState() !== shown;
      void (async () => {
        try {
          const hover = await requestHoverWithCommentDocs(view, pos);
          if (stale() || !hover) return;
          showInDocWindow(docEntry(view, pos, hover), view.themeClasses);
        } catch (e) {
          if (!stale()) reportLspError(view, e, false);
        }
      })();
    };

    if (event.type === "caretMoved") pending(request);
    else request();
  };

  const off = onEditorEvent((event) => {
    if (event.type === "caretMoved" || event.type === "activeEditorChanged") refresh(event);
  });
  return () => {
    disposed = true;
    seq++;
    pending.cancel();
    off();
  };
}

/**
 * Shift+F1: opens the documentation URL of the symbol at the caret in the
 * browser — Python's standard library, mapped third-party packages and user
 * mappings, or a language construct's manual page (PHP).
 */
export async function externalDocumentation(view: EditorView) {
  const ctx = docOf(view);
  const pos = view.state.selection.main.head;
  const construct = constructAt(view.state, pos, ctx?.language);
  const language = ctx?.language ?? ctx?.uiMode;
  const url =
    construct?.externalUrl ??
    (language?.toLowerCase() === "python" ? pythonExternalDocUrl(view.state, pos, externalDocsMappings()) : undefined);
  if (!url) {
    showHint(view, "No external documentation found");
    return;
  }
  await openExternalUrl(url).catch(() => {});
}

const DEFINITION_CONTEXT_BEFORE = 1;
const DEFINITION_MAX_LINES = 30;
/** A declaration taller than this is cut (IDEA scrolls; we keep the popup light). */
const DECLARATION_MAX_LINES = 400;
const MAX_TARGETS = 20;

/** Line span to show for a definition: its whole declaration when the syntax tree knows it. */
export function definitionSpan(
  loc: Location,
  lineCount: number,
  declaration: Range | null,
): { first: number; last: number } {
  const start = loc.range.start.line;
  if (declaration && declaration.start.line <= start && start <= declaration.end.line) {
    const first = Math.max(0, declaration.start.line);
    return { first, last: Math.min(lineCount - 1, declaration.end.line, first + DECLARATION_MAX_LINES - 1) };
  }
  const first = Math.max(0, start - DEFINITION_CONTEXT_BEFORE);
  const spanEnd = Math.max(loc.range.end.line, start + 12);
  return { first, last: Math.min(lineCount - 1, Math.min(spanEnd, first + DEFINITION_MAX_LINES - 1)) };
}

async function declarationRange(loc: Location): Promise<Range | null> {
  try {
    return await withDocument(
      loc.path,
      async (doc) => (await structure.structuralRanges(doc, loc.range.start)).declaration?.range ?? null,
    );
  } catch {
    return null;
  }
}

async function definitionTarget(loc: Location, fallbackLanguage: string | null): Promise<DefinitionTarget | null> {
  const [lines, declaration] = await Promise.all([readFileLines(loc.path), declarationRange(loc)]);
  if (!lines) return null;
  const { first, last } = definitionSpan(loc, lines.length, declaration);
  const name = targetLabel(lines[loc.range.start.line] ?? "", loc.range.start.col) ?? basename(loc.path);
  return {
    location: loc,
    name,
    firstLine: first,
    text: lines.slice(first, last + 1).join("\n"),
    language: languageForPath(loc.path) ?? fallbackLanguage,
  };
}

/**
 * ⌥Space: the definition's source in a popup, without leaving the editor; ← / → switch between several.
 * View › Quick Type Definition: the same for the symbol's type (`typeDefinition`).
 */
export async function quickDefinition(view: EditorView, kind: "definition" | "typeDefinition" = "definition") {
  const doc = docOf(view);
  if (!doc) return;
  const pos = view.state.selection.main.head;
  const source = view.state.doc;
  const stale = () => !view.dom.isConnected || view.state.doc !== source || docOf(view) !== doc;
  if (kind === "definition" && showPhpConstructDocumentation(view, pos)) return;
  try {
    const found = await requestNavigation(view, pos, kind, true);
    if (stale()) return;
    const seen = new Set<string>();
    const locations = found.filter((l) => {
      const key = `${l.path}:${l.range.start.line}:${l.range.start.col}`;
      return !seen.has(key) && !!seen.add(key);
    });
    if (!locations.length) {
      showHint(view, kind === "typeDefinition" ? "No type definition found" : "No definition found");
      return;
    }
    const targets = (
      await Promise.all(locations.slice(0, MAX_TARGETS).map((l) => definitionTarget(l, doc.uiMode)))
    ).filter((t): t is DefinitionTarget => !!t);
    if (stale()) return;
    if (!targets.length) {
      showHint(view, "Cannot read the definition's file");
      return;
    }
    const { fontFamily, fontSize, fontWeight, lineHeight, tabSize } = getComputedStyle(view.contentDOM);
    openPopup({
      kind: "definition",
      anchor: caretAnchor(view, pos),
      targets,
      index: 0,
      themeClasses: view.themeClasses,
      codeStyle: { fontFamily, fontSize, fontWeight, lineHeight, tabSize },
    });
  } catch (e) {
    if (!stale()) reportLspError(view, e, true);
  }
}
