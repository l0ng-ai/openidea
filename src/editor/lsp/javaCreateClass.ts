/**
 * "Create class 'X'" quick fix dialog: lets the user choose the destination package and
 * source root before the class is created, and adds an import when the package differs.
 */
import type { EditorView } from "@codemirror/view";
import type { CodeAction, FileEdit, TextEdit, WorkspaceEdit } from "@/bindings";
import { currentRoots } from "@/platform/projectRoots";
import { useProject } from "@/platform/project";
import { call, commands } from "@/platform/ipc";
import type { RootFolder } from "@/platform/languageSettings";
import { basename, dirname, relativePath, samePath } from "@/platform/project";
import { whenAllSynced, type EditorDocContext } from "@/editor/api";
import { lspRequest } from "./lsp";
import { reportLspError } from "./lsp";
import { beginHistoryGroup, endHistoryGroup } from "./historyGroup";
import { packageRoots } from "./javaPackageNavigation";
import {
  chooseJavaCreateClass,
  type CreateTypeKind,
  type JavaCreateClassRoot,
  type JavaCreateClassResult,
} from "./javaCreateClassStore";
import { editorService } from "@/workbench/contributions";

const JVM_BUILD = /(^|\/)(Gradle|pom\.xml|build\.gradle(\.kts)?|\.classpath)$/;
const JAVA_PACKAGE = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
const IDENT_DIR = /^[A-Za-z_$][\w$]*$/;
const SKIP_DIRS = new Set(["target", "build", "out", "node_modules", ".git", ".idea", ".gradle"]);

const TITLE_KINDS: Record<string, CreateTypeKind> = {
  class: "class",
  interface: "interface",
  enum: "enum",
  record: "record",
  annotation: "annotation",
  类: "class",
  接口: "interface",
  枚举: "enum",
  记录: "record",
  注解: "annotation",
};

const ID_KINDS: Record<string, CreateTypeKind> = {
  create_class: "class",
  create_interface: "interface",
  create_enum: "enum",
  create_record: "record",
  create_annotation: "annotation",
};

export interface CreateTypeInfo {
  id: string;
  name: string;
  kind: CreateTypeKind;
  /** The package the reference names, as in `com.acme.Widget`; it needs no import. */
  packageName?: string;
}

export interface CreateTypeTarget extends JavaCreateClassResult {
  name: string;
  kind: CreateTypeKind;
  currentPath: string;
  currentText: string;
  currentPackage: string;
  /** The package the reference names itself. */
  qualifier?: string;
}

function nameFromTitle(title: string): string | null {
  const quoted = /[`'"]([A-Za-z_$][\w$]*)[`'"]/.exec(title);
  if (quoted) return quoted[1]!;
  const after = title.replace(/^.*?(?:class|interface|enum|record|annotation|类|接口|枚举|记录|注解)\s*/i, "");
  return /^([A-Za-z_$][\w$]*)/.exec(after)?.[1] ?? null;
}

function parseActionData(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The type kind and name of a Create class/interface/enum/record/annotation quick fix. */
export function createTypeInfo(action: CodeAction): CreateTypeInfo | null {
  const data = parseActionData(action.data);
  if (data && typeof data === "object" && "id" in data) {
    const id = String(data.id);
    const kind = ID_KINDS[id];
    const name = nameFromTitle(action.title);
    if (kind && name) return { id, name, kind };
  }
  // Not `Create class 'A' in type 'B'`, `Create member class 'A'` or `Create enum constant 'A' in 'B'`.
  const match =
    /^Create\s+(class|interface|enum|record|annotation)\s+[`'"]([\w$]+)[`'"](?:\s+in package\s+[`'"]([\w.$]+)[`'"])?$/i.exec(
      action.title,
    ) ?? /^新建\s*(类|接口|枚举|记录|注解)\s*[`'"]([\w$]+)[`'"]$/.exec(action.title);
  if (!match) return null;
  const kind = TITLE_KINDS[match[1]!.toLowerCase()]!;
  return { id: `create_${kind}`, name: match[2]!, kind, ...(match[3] ? { packageName: match[3] } : {}) };
}

/** The Java package declared by a file, or "". */
export function javaPackageOf(text: string): string {
  return /^\s*package\s+([\w.$]+)\s*;/m.exec(text)?.[1] ?? "";
}

/** Why a package name can't be used, or null. The default package is allowed. */
export function javaPackageProblem(packageName: string): string | null {
  const trimmed = packageName.trim();
  return trimmed && !JAVA_PACKAGE.test(trimmed) ? "Package name is not valid" : null;
}

/** JVM source/test roots of the project, as absolute paths. */
export function javaSourceRoots(
  base: string | null = useProject.getState().project?.root ?? null,
  roots: readonly RootFolder[] = currentRoots(),
): string[] {
  if (!base) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots) {
    if (root.kind !== "source" && root.kind !== "test") continue;
    if (root.detectedFrom && !JVM_BUILD.test(root.detectedFrom)) continue;
    const path = /^(?:[A-Za-z]:)?\//.test(root.path) ? root.path : root.path ? `${base}/${root.path}` : base;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** The source root that contains the current file, else the root its package line implies. */
export function defaultSourceRoot(path: string, text: string, roots: readonly string[]): string {
  const containing = roots
    .filter((root) => path === root || path.startsWith(`${root}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (containing) return containing;
  const own = packageRoots(path, text)[0];
  if (own) return own;
  return roots[0] ?? dirname(path);
}

function rootLabel(base: string | null, path: string): string {
  const relative = base ? relativePath(base, path) : path;
  return relative || "/";
}

/** The new Java file path for `packageName` below `root`. */
export function targetJavaFile(root: string, packageName: string, fileName: string): string {
  const dir = packageName.trim()
    ? `${root.replace(/\/+$/, "")}/${packageName.trim().replace(/\./g, "/")}`
    : root.replace(/\/+$/, "");
  return `${dir}/${fileName}`;
}

/** The class file text with its `package` line rewritten for `packageName`. */
export function rewritePackage(text: string, packageName: string): string {
  const pkg = packageName.trim();
  const match = /^[ \t]*package[ \t]+[\w.$]+[ \t]*;[ \t]*\r?\n?/.exec(text);
  if (match) {
    const rest = text.slice(match[0].length).replace(/^\r?\n/, "");
    return pkg ? `package ${pkg};\n\n${rest}` : rest;
  }
  return pkg ? `package ${pkg};\n\n${text}` : text;
}

function defaultTypeText(packageName: string, name: string, kind: CreateTypeKind): string {
  const header =
    kind === "annotation"
      ? `public @interface ${name}`
      : kind === "record"
        ? `public record ${name}()`
        : `public ${kind} ${name}`;
  return `${packageName ? `package ${packageName};\n\n` : ""}${header} {\n}\n`;
}

const DECLARATION = /^\s*(?:@|(?:public|final|abstract|strictfp|sealed|non-sealed|class|interface|enum|record)\b)/;

/** Adds an import of `name` after the ordinary imports, or in a paragraph of its own below the package line. */
export function importEdit(text: string, name: string): TextEdit {
  const lines = text.split(/\r?\n/);
  let line = 0;
  let after: "nothing" | "package" | "import" = "nothing";
  for (let i = 0; i < lines.length && !DECLARATION.test(lines[i]!); i++) {
    if (/^\s*package\s+[\w.$]+\s*;/.test(lines[i]!)) after = "package";
    else if (/^\s*import\s+(?!static\b)/.test(lines[i]!)) after = "import";
    else continue;
    line = i + 1;
  }
  const at = { line, col: 0 };
  const above = after === "package" ? "\n" : "";
  const below = after !== "import" && lines[line]?.trim() ? "\n" : "";
  return { range: { start: at, end: at }, new_text: `${above}import ${name};\n${below}` };
}

function alreadyImports(text: string, packageName: string, name: string): boolean {
  const escaped = `${packageName}.${name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*import\\s+${escaped}\\s*;`, "m").test(text);
}

function rewriteCreatedEdits(edits: readonly TextEdit[], packageName: string): TextEdit[] {
  if (edits.length !== 1) return [...edits];
  const edit = edits[0]!;
  const atStart = edit.range.start.line === 0 && edit.range.start.col === 0;
  const atEnd = edit.range.end.line === 0 && edit.range.end.col === 0;
  if (!atStart || !atEnd) return [...edits];
  return [{ ...edit, new_text: rewritePackage(edit.new_text, packageName) }];
}

/** Relocates a server-created class to the dialog's target and adds the reference file's import. */
export function adaptCreateTypeEdit(edit: WorkspaceEdit, target: CreateTypeTarget): WorkspaceEdit {
  const oldCreate = edit.files.find((file) => file.kind === "create");
  const fileName = oldCreate ? basename(oldCreate.path) : `${target.name}.java`;
  const oldPath = oldCreate?.path ?? `${dirname(target.currentPath)}/${fileName}`;
  const newPath = targetJavaFile(target.root, target.packageName, fileName);
  const files: FileEdit[] = [];
  let hasCreate = false;
  let hasText = false;
  for (const file of edit.files) {
    if (file.kind === "create" && samePath(file.path, oldPath)) {
      hasCreate = true;
      files.push({ ...file, path: newPath });
      continue;
    }
    if (file.kind === "edit" && samePath(file.path, oldPath)) {
      hasText = true;
      files.push({
        ...file,
        path: newPath,
        edits: rewriteCreatedEdits(file.edits, target.packageName),
      });
      continue;
    }
    files.push(file);
  }
  if (!hasCreate) files.unshift({ kind: "create", path: newPath, overwrite: false });
  if (!hasText) {
    files.push({
      kind: "edit",
      path: newPath,
      edits: [
        {
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          new_text: defaultTypeText(target.packageName, target.name, target.kind),
        },
      ],
    });
  }
  const packageName = target.packageName.trim();
  if (
    packageName &&
    packageName !== target.currentPackage &&
    packageName !== target.qualifier &&
    target.name &&
    !alreadyImports(target.currentText, packageName, target.name)
  ) {
    const added = importEdit(target.currentText, `${packageName}.${target.name}`);
    const existing = files.findIndex((file) => file.kind === "edit" && samePath(file.path, target.currentPath));
    if (existing >= 0) {
      const file = files[existing]!;
      if (file.kind === "edit") files[existing] = { ...file, edits: [...file.edits, added] };
    } else {
      files.push({ kind: "edit", path: target.currentPath, edits: [added] });
    }
  }
  return { ...edit, files };
}

/** A serverless fallback: a plain public type in the chosen package. */
export function synthesizeCreateTypeEdit(target: CreateTypeTarget): WorkspaceEdit {
  const oldPath = `${dirname(target.currentPath)}/${target.name}.java`;
  return adaptCreateTypeEdit(
    {
      files: [
        { kind: "create", path: oldPath, overwrite: false },
        {
          kind: "edit",
          path: oldPath,
          edits: [
            {
              range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
              new_text: defaultTypeText(target.currentPackage, target.name, target.kind),
            },
          ],
        },
      ],
    },
    target,
  );
}

/** Package names found under `roots`: folders that contain Java files. */
export async function collectJavaPackages(roots: readonly string[], limit = 400): Promise<string[]> {
  const packages = new Set<string>();
  let budget = limit;
  const walk = async (dir: string, packageName: string): Promise<void> => {
    if (budget-- <= 0) return;
    const entries = await call(commands.fsReadDir(dir)).catch(() => []);
    if (entries.some((entry) => entry.kind !== "dir" && entry.name.endsWith(".java"))) {
      if (packageName) packages.add(packageName);
    }
    const dirs = entries.filter(
      (entry) => entry.kind === "dir" && IDENT_DIR.test(entry.name) && !SKIP_DIRS.has(entry.name),
    );
    await Promise.all(
      dirs.map((entry) => walk(`${dir}/${entry.name}`, packageName ? `${packageName}.${entry.name}` : entry.name)),
    );
  };
  await Promise.all(roots.map((root) => walk(root, "")));
  return [...packages].sort();
}

/**
 * Runs the Create Class dialog for a Java create-type quick fix. Returns false when `action`
 * is not such a quick fix (the caller then applies it as usual).
 */
export async function applyCreateTypeQuickFix(
  view: EditorView,
  doc: EditorDocContext,
  action: CodeAction,
): Promise<boolean> {
  if (doc.language !== "java") return false;
  const info = createTypeInfo(action);
  if (!info) return false;
  const text = view.state.doc.toString();
  const currentPackage = javaPackageOf(text);
  const base = useProject.getState().project?.root ?? null;
  const detected = javaSourceRoots(base, currentRoots());
  const rootPaths = detected.length ? detected : [dirname(doc.path)];
  const defaultRoot = defaultSourceRoot(doc.path, text, rootPaths);
  if (!rootPaths.includes(defaultRoot)) rootPaths.unshift(defaultRoot);
  const roots: JavaCreateClassRoot[] = rootPaths.map((path) => ({ path, label: rootLabel(base, path) }));
  const chosen = await chooseJavaCreateClass(view, {
    name: info.name,
    kind: info.kind,
    currentPackage: info.packageName ?? currentPackage,
    roots,
    defaultRoot,
    loadPackages: () => collectJavaPackages(rootPaths),
  });
  // Cancel: create nothing.
  if (!chosen) return true;
  const target: CreateTypeTarget = {
    ...info,
    ...chosen,
    qualifier: info.packageName,
    currentPath: doc.path,
    currentText: text,
    currentPackage,
  };
  let edit: WorkspaceEdit | null = action.edit ?? null;
  if (!edit) {
    try {
      const resolved = await lspRequest(() => commands.lspResolveCodeAction(doc.doc, action));
      edit = resolved.edit ?? null;
    } catch (e) {
      reportLspError(view, e, true);
      return true;
    }
  }
  const adapted = edit ? adaptCreateTypeEdit(edit, target) : synthesizeCreateTypeEdit(target);
  const grouped = beginHistoryGroup(view);
  try {
    await whenAllSynced();
    await lspRequest(() => commands.applyWorkspaceEdit(adapted));
  } catch (e) {
    reportLspError(view, e, true);
    return true;
  } finally {
    if (grouped) endHistoryGroup(view, "quickfix");
  }
  const created = adapted.files.find((file) => file.kind === "create")?.path;
  if (created)
    await editorService()
      .openFile(created, { focus: true })
      .catch(() => {});
  return true;
}
