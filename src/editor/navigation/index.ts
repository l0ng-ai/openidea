/**
 * Navigate › Test / Test Subject (⇧⌘T), Super Method (⌘U), Related Symbol (⌃⌘↑), Header/Source
 * (F10, C-family files), Next /
 * Previous Method (⌃⇧↓ / ⌃⇧↑). Editor-side like editor/lsp (whose popups it uses);
 * the file templates are reached through the `templates.newFromTemplate` action.
 */
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { openCodeLocation, activeEditor, editorsFor, whenSynced, type EditorDocContext } from "@/editor/api";
import { alsoInDiff, docOf, lspRequest } from "@/editor/lsp/lsp";
import { offsetToPos, posToOffset } from "@/editor/lsp/positions";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { dedupeLocations, locationItems, navigateTo } from "@/editor/lsp/navigation";
import { showHint } from "@/editor/lsp/hint";
import { registerActions, executeAction, type Action } from "@/platform/actions";
import { call, commands, isCancelled, nextRequestId, type Location, type OutlineItem, type Pos } from "@/platform/ipc";
import { hostSupports } from "@/platform/hostCommands";
import { basename, relativePath, useProject } from "@/platform/project";
import { currentRoots } from "@/platform/projectRoots";
import { isVirtualUri } from "@/platform/virtualDocs";
import { editorService } from "@/workbench/contributions";
import { fileIconName } from "@/ui";
import { registerRelatedProvider, relatedItems } from "@/editor/relatedProviders";
import { createTestFor, gotoTestOrSubject, methodAtCaretInOutline, type TestNavDeps } from "./gotoTest";
import { componentFileItems } from "./componentFiles";
import { createPythonTest } from "./pythonCreateTest";
import { headerSourceItems, switchHeaderSource } from "./headerSource";
import { stubRelatedItems } from "./pythonStubs";
import { isPythonPath, projectPythonHierarchy, pythonSuperDeps } from "./pythonHierarchy";
import {
  baseName,
  memberAt,
  methodSignature,
  methodStop,
  placeItem,
  promptOutline,
  superMethods,
  topLevelTypeAt,
  withdrawnLevelsEmpty,
  type CaretMember,
  type SuperDeps,
} from "./structureNav";
import { documentedMember, phpInheritDocNavigation } from "./phpInheritDoc";
import { tx } from "@/platform/i18n";

const EDITOR_WHEN = "textEditorActive && (editorFocus || !toolWindowFocus) && !embeddedEditorFocus";

/** A backend document id for `path` while `fn` runs (open editors are reused). */
async function withDoc<T>(path: string, fn: (doc: number) => Promise<T>): Promise<T> {
  const open = editorsFor(path)[0];
  if (open) return fn(open.ctx.doc);
  const info = await call(isVirtualUri(path) ? commands.docOpenVirtual(path) : commands.docOpen(path));
  try {
    return await fn(info.id);
  } finally {
    void commands.docClose(info.id);
  }
}

const outlineOf = (doc: number) => lspRequest(() => commands.docOutline(doc));

async function caretOutline(
  view: EditorView,
  ctx: EditorDocContext,
): Promise<{ outline: OutlineItem[]; caret: Pos } | null> {
  await whenSynced(view);
  const caret = offsetToPos(view.state.doc, view.state.selection.main.head);
  try {
    return { outline: await outlineOf(ctx.doc), caret };
  } catch (e) {
    if (!isCancelled(e)) showHint(view, "No structure information for this file");
    return null;
  }
}

async function gotoMethod(view: EditorView, dir: 1 | -1) {
  const ctx = docOf(view);
  if (!ctx) return;
  const at = await caretOutline(view, ctx);
  if (!at) return;
  const target = methodStop(at.outline, at.caret, dir);
  if (!target) return;
  const pos = posToOffset(view.state.doc, target);
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select.navigate" });
}

/** Without a type hierarchy: languages whose servers answer "super" through another request. */
async function superFallback(ctx: EditorDocContext, pos: Pos): Promise<Location[]> {
  const kind = ctx.language === "go" ? "implementation" : ctx.language === "rust" ? "declaration" : null;
  if (!kind) return [];
  const locs = await lspRequest(() => commands.lspGoto(ctx.doc, pos, kind, true)).catch(() => [] as Location[]);
  return dedupeLocations(locs).filter((l) => !(l.path === ctx.path && l.range.start.line === pos.line));
}

/** Super Method deps: Python answers them from the IDE's inheritance graph (its servers have no type hierarchy). */
async function superDeps(ctx: EditorDocContext): Promise<SuperDeps> {
  const outline = (path: string) =>
    ctx.language === "python" && path !== ctx.path && isPythonPath(path) && !editorsFor(path).length
      ? lspRequest(() => commands.docPythonOutlineAt(path))
      : withDoc(path, outlineOf);
  if (ctx.language === "python") {
    const hierarchy = await projectPythonHierarchy().catch(() => null);
    if (hierarchy) return pythonSuperDeps(hierarchy, outline);
  }
  return {
    supertypes: (path: string, pos: Pos) =>
      withDoc(path, (doc) => lspRequest(() => commands.lspTypeHierarchy(nextRequestId(), doc, pos, "incoming"))),
    outline,
  };
}

async function superMethod(view: EditorView) {
  const ctx = docOf(view);
  const at = ctx && (await caretOutline(view, ctx));
  if (at) await openSuper(view, ctx, memberAt(at.outline, at.caret));
}

/** The super method whose comment `{@inheritDoc}` in the comment that ends at `commentEnd` inherits. */
async function inheritedDoc(view: EditorView, commentEnd: number, superseded?: () => boolean) {
  const ctx = docOf(view);
  const at = ctx && (await caretOutline(view, ctx));
  if (!at || superseded?.()) return;
  const member = documentedMember(at.outline, offsetToPos(view.state.doc, commentEnd));
  await openSuper(view, ctx, member ?? { method: null, type: null }, superseded);
}

async function openSuper(
  view: EditorView,
  ctx: EditorDocContext,
  { method, type }: CaretMember,
  superseded?: () => boolean,
) {
  const deps = await superDeps(ctx);
  let locs: Location[] = [];
  if (method && type)
    locs = await superMethods(
      ctx.path,
      type.selection_range.start,
      methodSignature(method.name, method.detail),
      withdrawnLevelsEmpty(deps),
    );
  else if (type) {
    const supers = await deps.supertypes(ctx.path, type.selection_range.start).catch(() => []);
    const placed = await Promise.all(
      supers.map((s) => placeItem(s, (path) => withDoc(path, (doc) => promptOutline(outlineOf(doc))))),
    );
    locs = placed.map((s) => ({ path: s.path, range: s.selectionRange, uri: s.uri ?? null }));
  }
  if (!locs.length && method) locs = await superFallback(ctx, method.selection_range.start);
  if (superseded?.()) return;
  locs = dedupeLocations(locs);
  const head = view.state.selection.main.head;
  if (!locs.length) {
    showHint(view, method ? "No super method found" : "No super class found");
    return;
  }
  if (locs.length === 1) {
    await navigateTo(locs[0]!);
    return;
  }
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, head),
    targetKind: method ? "superMethod" : "superClass",
    title: method
      ? tx`Choose Super Method of ${baseName(method.name)} (${locs.length} found)`
      : tx`Choose Super Class or Interface (${locs.length} found)`,
    items: await locationItems(locs),
  });
}

const RUST_TEST_MODULE =
  "\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn it_works() {\n        \n    }\n}\n";

function testDeps(view: EditorView, ctx: EditorDocContext): TestNavDeps {
  return {
    projectRoot: () => useProject.getState().project?.root ?? null,
    roots: () => currentRoots(),
    // Older remote servers only have the fuzzy search.
    findByName: async (name) =>
      hostSupports("find_files_named")
        ? findFilesNamed(name)
        : (await call(commands.findFiles(name, 50))).filter((m) => basename(m.path) === name).map((m) => m.path),
    open: async (path, target) => {
      const selection =
        typeof target === "number" ? (path === ctx.path ? offsetToPos(view.state.doc, target) : undefined) : target;
      await editorService().openFile(path, { selection, focus: true });
    },
    choose: (title, items) =>
      openPopup({
        kind: "list",
        anchor: caretAnchor(view, view.state.selection.main.head),
        title,
        targetKind: items.some((item) => item.kind === "create") ? "test" : "testSubject",
        items: items.map((it, i) => ({
          id: `${i}`,
          label: it.label,
          ...(it.kind === "create"
            ? { icon: "plus", section: { id: "create-test" } }
            : { icon: fileIconName(it.label), target: { container: null, path: it.detail } }),
          run: it.run,
        })),
      }),
    hint: (text) => showHint(view, text),
    classAtCaret: async () => {
      const outline = await call(commands.docOutline(ctx.doc));
      return topLevelTypeAt(outline, offsetToPos(view.state.doc, view.state.selection.main.head))?.name ?? null;
    },
    methodAtCaret: async () => {
      await whenSynced(view);
      const outline = await outlineOf(ctx.doc);
      const method = methodAtCaretInOutline(outline, offsetToPos(view.state.doc, view.state.selection.main.head));
      return method;
    },
    outline: (path) => withDoc(path, outlineOf),
    createPythonTest: (req) =>
      void createPythonTest(view, ctx, req).catch((e) => showHint(view, String(e), { tone: "error" })),
    createTest: ({ directory, name, extension }) =>
      void executeAction("templates.newFromTemplate", { directory, name, extension, kindId: "test" }),
    createRustTestModule: () => {
      if (view.state.readOnly) return;
      const end = view.state.doc.length;
      const insert = (view.state.doc.sliceString(end - 1) === "\n" ? "" : "\n") + RUST_TEST_MODULE;
      const caret = end + insert.indexOf("fn it_works() {\n") + "fn it_works() {\n        ".length;
      view.dispatch({
        changes: { from: end, insert },
        selection: EditorSelection.cursor(caret),
        scrollIntoView: true,
        userEvent: "input",
      });
      view.focus();
    },
  };
}

async function createTest(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx || isVirtualUri(ctx.path)) return;
  try {
    await createTestFor(ctx.path, testDeps(view, ctx));
  } catch (e) {
    if (!isCancelled(e)) showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  }
}

async function gotoTest(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx || isVirtualUri(ctx.path)) return;
  try {
    await gotoTestOrSubject(ctx.path, view.state.doc.toString(), testDeps(view, ctx));
  } catch (e) {
    if (!isCancelled(e)) showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  }
}

function editorAction(
  id: string,
  title: string,
  run: (view: EditorView) => unknown,
  extra: Partial<Action> = {},
): Action {
  return {
    id,
    title,
    category: "Navigate",
    when: EDITOR_WHEN,
    run: () => {
      const ed = activeEditor();
      if (ed) void run(ed.view);
    },
    ...extra,
  };
}

/** Navigate › Related Symbol: one target opens, several open a chooser. */
async function gotoRelated(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx || isVirtualUri(ctx.path)) return;
  const head = view.state.selection.main.head;
  const items = await relatedItems({
    path: ctx.path,
    language: ctx.language,
    text: view.state.doc.toString(),
    offset: head,
  });
  if (!items.length) {
    showHint(view, tx("No related symbols"), { tone: "error" });
    return;
  }
  const open = (item: (typeof items)[number]) =>
    openCodeLocation(item.path, item.line === undefined ? undefined : { line: item.line, col: item.col ?? 0 });
  if (items.length === 1) {
    await open(items[0]!);
    return;
  }
  const root = useProject.getState().project?.root ?? "";
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, head),
    title: tx("Choose Target"),
    items: items.map((item, i) => {
      const where = relativePath(root, item.path) + (item.line === undefined ? "" : `:${item.line + 1}`);
      return {
        id: `${i}`,
        label: item.label ?? basename(item.path),
        detail: `${item.group} · ${where}`,
        icon: fileIconName(basename(item.path), item.path),
        location: { path: item.path, line: item.line ?? 0 },
        run: () => open(item),
      };
    }),
  });
}

const findFilesNamed = async (name: string) => call(commands.findFilesNamed(name));

const listFiles = async (dir: string) => {
  try {
    return (await call(commands.fsReadDir(dir))).filter((e) => e.kind !== "dir").map((e) => e.name);
  } catch {
    return null;
  }
};

/** Navigate › Stub / Implementation: the `.pyi` declaration of a Python one, or the reverse. */
async function gotoStub(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx || isVirtualUri(ctx.path)) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const [item] = await stubRelatedItems(ctx.doc, ctx.path, line).catch(() => []);
  if (!item) {
    showHint(view, tx("No stub or implementation found"), { tone: "error" });
    return;
  }
  await openCodeLocation(item.path, item.line === undefined ? undefined : { line: item.line, col: item.col ?? 0 });
}

const C_FAMILY = ["c", "cpp", "objective-c", "objective-cpp"].map((id) => `editorLangId == ${id}`).join(" || ");

/** Navigate › Header/Source: clangd's counterpart, else a file of the same name. */
async function gotoHeaderSource(view: EditorView) {
  const ctx = docOf(view);
  if (!ctx || isVirtualUri(ctx.path)) return;
  const target = await switchHeaderSource(
    ctx.path,
    () => lspRequest(() => commands.lspSwitchSourceHeader(nextRequestId(), ctx.doc)),
    findFilesNamed,
  );
  if (target) await openCodeLocation(target);
  else showHint(view, tx("No header or source file found"), { tone: "error" });
}

export function registerNavigationActions(): () => void {
  const unregisterHeaders = registerRelatedProvider((ctx) => headerSourceItems(ctx.path, findFilesNamed));
  const unregisterComponents = registerRelatedProvider((ctx) => componentFileItems(ctx.path, ctx.text, listFiles));
  const unregisterStubs = registerRelatedProvider(async (ctx) => {
    const ed = editorsFor(ctx.path)[0];
    if (!ed || ctx.language !== "python") return [];
    return stubRelatedItems(ed.ctx.doc, ctx.path, ed.view.state.doc.lineAt(ctx.offset).number - 1);
  });
  const unregister = registerActions([
    editorAction("navigate.gotoTest", "Test", gotoTest, { keywords: ["go to test", "test subject", "create test"] }),
    editorAction("navigate.createTest", "Create Test…", createTest, {
      keywords: ["new test", "generate test", "pytest", "unittest"],
    }),
    alsoInDiff(
      editorAction("navigate.superMethod", "Super Method", superMethod, {
        keywords: ["go to super", "overridden", "parent"],
      }),
      superMethod,
    ),
    editorAction("navigate.nextMethod", "Next Method", (v) => gotoMethod(v, 1)),
    editorAction("navigate.previousMethod", "Previous Method", (v) => gotoMethod(v, -1)),
    editorAction("navigate.relatedSymbol", "Related Symbol…", gotoRelated, {
      keywords: [
        "go to related",
        "header",
        "source",
        "switch header source",
        "view",
        "controller",
        "template",
        "styles",
        "stories",
      ],
    }),
    editorAction("navigate.headerSource", "Switch Header/Source", gotoHeaderSource, {
      when: `${EDITOR_WHEN} && (${C_FAMILY})`,
      keyWhen: C_FAMILY,
      keywords: ["header", "source", "counterpart", "clangd"],
    }),
    editorAction("navigate.pythonStub", "Stub / Implementation", gotoStub, {
      when: `${EDITOR_WHEN} && editorLangId == python`,
      keywords: ["go to stub", "go to implementation", "pyi", "type stub"],
    }),
  ]);
  return () => {
    unregister();
    unregisterHeaders();
    unregisterComponents();
    unregisterStubs();
  };
}

/** Go to Declaration on PHPDoc's `{@inheritDoc}`. */
export const phpInheritDoc = (ctx: EditorDocContext) => phpInheritDocNavigation(ctx, inheritedDoc);

export { implementationGutter } from "./implementationGutter";
export { springAopGutter } from "./springAopGutter";
export { springEventGutter } from "./springEventGutter";
export { recursionGutter } from "./recursionGutter";
export { lambdaGutter } from "./lambdaGutter";
export { springBeanGutter } from "./springBeanGutter";
export { pythonStubGutter } from "./pythonStubs";
export { PYTHON_CREATE_TEST_DIALOG_ID } from "./pythonTestDialogStore";
