/** View › Show Bytecode: `javap -c -p -v` of the compiled class of the Java type at the caret. */
import type { OutlineItem, Pos, SymbolKind } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { jvmModuleDir } from "@/platform/javaLaunch";
import { relativePath, useProject } from "@/platform/project";
import { bytecodeUri, invalidateVirtualDocument } from "@/platform/virtualDocs";
import { editorService, notifications } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { caretContext, caretSynced, hint, reportError } from "./ipc";

const TYPES = new Set<SymbolKind>(["class", "interface", "struct", "enum"]);
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

const contains = (item: OutlineItem, pos: Pos) =>
  (item.range.start.line < pos.line || (item.range.start.line === pos.line && item.range.start.col <= pos.col)) &&
  (pos.line < item.range.end.line || (pos.line === item.range.end.line && pos.col <= item.range.end.col));

/**
 * The types around `pos`, outermost first, as javac names their class files. A local or anonymous
 * class (inside a method, compiled to `Outer$1Local`) shows its enclosing type instead.
 */
export function enclosingTypes(outline: readonly OutlineItem[], pos: Pos): string[] {
  const names: string[] = [];
  let items = outline;
  for (;;) {
    const item = items.find((i) => contains(i, pos));
    if (!item || !TYPES.has(item.kind)) return names;
    // jdtls may name a generic type with its parameters (`Box<T>`).
    const name = item.name.replace(/<.*$/, "").trim();
    if (!IDENTIFIER.test(name)) return names;
    names.push(name);
    items = item.children;
  }
}

/** `pkg.Outer$Inner`: the package declared in `text` and the type chain. */
export function binaryName(text: string, types: readonly string[]): string {
  const pkg = /^\s*package\s+([\p{L}\p{N}_$.]+)\s*;/mu.exec(text)?.[1];
  const nested = types.join("$");
  return pkg ? `${pkg}.${nested}` : nested;
}

function offerBuild(title: string, path: string) {
  notifications().notify({
    level: "warning",
    title,
    key: "code-insight.showBytecode",
    userInitiated: true,
    actions: [
      {
        label: "Build Module",
        run: async () => {
          await executeAction("build.buildModule", { target: path, wait: true });
          await showBytecode();
        },
      },
    ],
  });
}

export async function showBytecode() {
  const c = caretContext();
  if (!c || !/\.java$/i.test(c.path)) {
    hint("Show Bytecode works on a Java source file");
    return;
  }
  try {
    await caretSynced(c);
    const outline = await call(commands.docOutline(c.doc));
    const types = enclosingTypes(outline, { line: c.line, col: c.col });
    if (!types.length) {
      hint("No class at the caret to show the bytecode of");
      return;
    }
    const text = c.view?.state.doc.toString() ?? (await call(commands.fsReadText(c.path)));
    const root = useProject.getState().project?.root;
    const relPath = root ? relativePath(root, c.path) : c.path;
    const module = jvmModuleDir(relPath, await call(commands.runConfigs(null)));
    const test = /(^|\/)src\/test\//.test(relPath);
    const binary = binaryName(text, types);
    const found = await call(commands.javaClassFile(module, test, c.path, binary, nextRequestId()));
    const name = types.join("$");
    if (found.kind === "missing") {
      offerBuild(tx`${name} is not compiled yet`, c.path);
      return;
    }
    if (found.stale) {
      offerBuild(tx`${name} changed since it was compiled`, c.path);
      return;
    }
    const uri = bytecodeUri(module, found.path, binary);
    // Built again since the tab was opened: show the new class file.
    invalidateVirtualDocument(uri);
    await editorService().closePath?.(uri);
    await editorService().openFile(uri, { focus: true });
  } catch (e) {
    reportError(e);
  }
}
