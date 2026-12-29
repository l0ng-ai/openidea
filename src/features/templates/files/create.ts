/** Creates a file from a template and fills it through the editor. */
import { toBase64 } from "@/platform/base64";
import { tx } from "@/platform/i18n";
import { notifyFileOperation } from "@/platform/fileOps";
import { EditorSelection, Text } from "@codemirror/state";
import { executeAction } from "@/platform/actions";
import { call, commands, isErrorKind, isTauri, type FileEdit } from "@/platform/ipc";
import { isArchivePath } from "@/platform/paths";
import { basename, dirname, projectFolder, useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { currentRoots } from "@/platform/projectRoots";
import {
  activeEditor,
  editorsFor,
  isLibraryPath,
  offsetsToRange,
  whenAllSynced,
  whenSynced,
  type TextEditorHandle,
} from "@/editor/api";
import { chooseItem } from "@/workbench/inputDialogs";
import { editorService, maybeEditorService, notifications, resolveFileEditor } from "@/workbench/contributions";
import {
  blockScopedNamespace,
  caretAfterReformat,
  composerPsr4,
  csprojFileScoped,
  csprojRootNamespace,
  goPackageClause,
  inferCsharpNamespace,
  inferGoPackage,
  inferJvmPackage,
  inferPhpNamespace,
  planFile,
  reformatsOnCreate,
  renderFileTemplate,
  withKind,
  type FileTemplate,
  type FileTemplateKind,
  type PlannedFile,
} from "./model";
import { BUILTIN_FILE_TEMPLATES } from "./builtins";
import { templateIncludes } from "./store";
import { loadUserName } from "../userName";

async function rustFile(path: string) {
  try {
    return (await call(commands.fsEntryKind(path))) === "file";
  } catch (e) {
    if (!isErrorKind(e, "notFound")) throw e;
    return false;
  }
}

/** No parent keeps ordinary file creation. Cancelling a choice cancels the whole operation. */
async function rustParent(dir: string, plan: PlannedFile): Promise<string | null | undefined> {
  const root = projectFolder(useProject.getState().project, dir)?.root;
  const crate = basename(dir) === "src" || dir === root;
  const paths = crate ? [`${dir}/lib.rs`, `${dir}/main.rs`] : [`${dir}/mod.rs`, `${dir}.rs`];
  if (paths.includes(plan.path) || plan.path === `${dir}/mod.rs`) return undefined;
  const stem = `${dir}/${plan.name}`;
  const other = plan.directory === dir ? `${stem}/mod.rs` : `${stem}.rs`;
  const [conflict, ...found] = await Promise.all([other, ...paths].map(rustFile));
  if (conflict) throw new Error(tx`Rust module already exists at ${other}`);
  const parents = paths.filter((_, i) => found[i]);
  if (!parents.length) return undefined;
  if (!/^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(plan.name) || /^(?:_|crate|self|super)$/.test(plan.name))
    throw new Error(tx("Invalid name"));
  if (parents.length === 1) return parents[0];
  const picked = await chooseItem({ title: "Choose Parent Module", items: parents.map(basename) });
  return picked === null ? null : parents.find((p) => basename(p) === picked);
}

// Rust keywords can name external modules through raw identifiers.
const RUST_KEYWORDS = new Set(
  `as async await break const continue dyn else enum extern false fn for if impl in let loop match mod move mut
   pub ref return static struct trait true type unsafe use where while abstract become box do final gen
   macro override priv try typeof unsized virtual yield`.split(/\s+/),
);

async function createRustModule(parent: string, plan: PlannedFile, text: string, cancelled?: () => boolean) {
  await whenAllSynced();
  const doc = await call(commands.docOpen(parent));
  try {
    if (doc.large || doc.tooLarge) throw new Error(tx("File too large"));
    const outline = await call(commands.docOutline(doc.id));
    if (cancelled?.()) return false;
    // Include the template body in the same undo record as the declaration.
    const start = { line: 0, col: 0 };
    const files: FileEdit[] = [
      { kind: "create", path: plan.path, overwrite: false },
      { kind: "edit", path: plan.path, edits: [{ range: { start, end: start }, new_text: text }] },
    ];
    if (!outline.some((item) => item.kind === "module" && item.name.replace(/^r#/, "") === plan.name)) {
      const name = RUST_KEYWORDS.has(plan.name) ? `r#${plan.name}` : plan.name;
      const lines = Text.of(doc.text.split("\n"));
      const range = offsetsToRange(lines, lines.length, lines.length);
      const newline = doc.text && !doc.text.endsWith("\n") ? "\n" : "";
      const edits = [{ range, new_text: `${newline}mod ${name};\n` }];
      files.push({ kind: "edit", path: parent, version: doc.version, edits });
    }
    await call(commands.applyWorkspaceEdit({ files }));
    return true;
  } finally {
    void commands.docClose(doc.id);
  }
}

/**
 * The package clause that speaks for the Go files of `directory`. A file with a build constraint may be a script
 * (`//go:build ignore`, `package main`) or a tools list, so the file least likely left out of the build decides.
 */
async function siblingGoClause(directory: string): Promise<ReturnType<typeof goPackageClause>> {
  if (!isTauri()) return null;
  try {
    const entries = await call(commands.fsReadDir(directory));
    const isTest = (name: string) => name.endsWith("_test.go");
    const files = entries
      .filter((e) => e.kind === "file" && e.name.endsWith(".go"))
      .sort((a, b) => Number(isTest(a.name)) - Number(isTest(b.name)));
    let best: ReturnType<typeof goPackageClause> = null;
    for (const file of files) {
      // oxlint-disable-next-line no-await-in-loop -- the first file without a constraint wins; usually the first one read
      const clause = goPackageClause(await call(commands.fsReadText(file.path)).catch(() => ""));
      if (clause && (!best || clause.excluded < best.excluded)) best = clause;
      if (best?.excluded === 0) break;
    }
    return best;
  } catch {
    return null;
  }
}

/** Whether a folder between `directory` and the `cmd` folder above it holds a command (`package main`). */
async function insideGoCommand(directory: string, root: string | null): Promise<boolean> {
  if (!root) return false;
  const top = `${root.replace(/\/+$/, "")}/`;
  const parents: string[] = [];
  let dir = dirname(directory);
  for (; basename(dir) !== "cmd"; dir = dirname(dir)) {
    if (dir.length <= top.length || !dir.startsWith(top)) return false;
    parents.push(dir);
  }
  if (!dir.startsWith(top)) return false;
  const clauses = await Promise.all(parents.map(siblingGoClause));
  // A script the build ignores (`go run gen.go`) doesn't make its folder a command.
  return clauses.some((clause) => clause?.name === "main" && clause.excluded < 2);
}

/** The text of the go.mod in `directory`, "" when it has none. */
async function goModOf(directory: string): Promise<string> {
  if (!isTauri()) return "";
  return call(commands.fsReadText(`${directory}/go.mod`)).catch(() => "");
}

// `Gradle` / `<module>/Gradle` marks the source sets a Gradle sync reported (ide-host `with_gradle_roots`).
const JVM_BUILD = /(^|\/)(Gradle|pom\.xml|build\.gradle(\.kts)?|\.classpath)$/;

/** JVM source and test roots (project-relative) that packages are counted from. */
function packageRoots(): string[] {
  return currentRoots()
    .filter((r) => (r.kind === "source" || r.kind === "test") && (!r.detectedFrom || JVM_BUILD.test(r.detectedFrom)))
    .map((r) => r.path);
}

/** `C:/` too: a walk up from a folder below it ends at the root it was given. */
const trimSlash = (dir: string) => dir.replace(/\/+$/, "");

/** The namespace from the nearest composer.json between `directory` and the project root (PSR-4). */
async function composerNamespace(directory: string, root: string | null): Promise<string> {
  if (!isTauri()) return "";
  let dir = trimSlash(directory);
  const top = root === null ? null : trimSlash(root);
  for (;;) {
    let text: string | null = null;
    try {
      // oxlint-disable-next-line no-await-in-loop -- nearest composer.json wins; ancestors are read in order and stop at the first
      text = await call(commands.fsReadText(`${dir}/composer.json`));
    } catch {
      /* no composer.json here */
    }
    if (text !== null) return inferPhpNamespace(directory.slice(dir.length), composerPsr4(text));
    if (!top || dir === top || !dir.startsWith(`${top}/`)) return "";
    dir = trimSlash(dirname(dir));
  }
}

/** C# namespace from the nearest .csproj between `directory` and the project root. */
async function csharpNamespace(directory: string, root: string | null): Promise<{ name: string; fileScoped: boolean }> {
  const none = { name: "", fileScoped: true };
  if (!isTauri()) return none;
  const start = trimSlash(directory);
  const top = root === null ? null : trimSlash(root);
  for (let dir = start; ; dir = trimSlash(dirname(dir))) {
    // oxlint-disable-next-line no-await-in-loop -- nearest .csproj wins; ancestors are listed in order and stop at the first
    const csproj = await call(commands.fsReadDir(dir)).then(
      (entries) => entries.find((e) => e.kind === "file" && /\.csproj$/i.test(e.name)),
      () => undefined,
    );
    if (csproj) {
      // oxlint-disable-next-line no-await-in-loop -- the nearest .csproj's text is read before returning its namespace
      const text = await call(commands.fsReadText(csproj.path)).catch(() => "");
      const rootNamespace = csprojRootNamespace(text, csproj.name);
      return { name: inferCsharpNamespace(start.slice(dir.length), rootNamespace), fileScoped: csprojFileScoped(text) };
    }
    if (!top || dir === top || !dir.startsWith(`${top}/`)) return none;
  }
}

export function packageStyleFor(t: FileTemplate): FileTemplate["packageStyle"] {
  const dot = t.fileName?.lastIndexOf(".") ?? -1;
  const extension = t.fileName === undefined ? t.extension : dot > 0 ? t.fileName.slice(dot + 1) : "";
  return (
    t.packageStyle ??
    (t.inferPackage
      ? BUILTIN_FILE_TEMPLATES.find((b) => b.packageStyle && b.extension.toLowerCase() === extension.toLowerCase())
          ?.packageStyle
      : undefined)
  );
}

export async function packageFor(t: FileTemplate, directory: string): Promise<string> {
  const root = useProject.getState().project?.root ?? null;
  const style = packageStyleFor(t);
  if (style === "jvm") return inferJvmPackage(directory, root, packageRoots());
  if (style === "go") {
    const sibling = (await siblingGoClause(directory))?.name;
    if (sibling) return sibling;
    return inferGoPackage(directory, root, null, await goModOf(directory), await insideGoCommand(directory, root));
  }
  if (style === "php") return composerNamespace(directory, root);
  if (style === "csharp") return (await csharpNamespace(directory, root)).name;
  return "";
}

function waitForEditor(path: string, timeoutMs = 4000): Promise<TextEditorHandle | null> {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const h = editorsFor(path)[0] ?? (activeEditor()?.ctx.path === path ? activeEditor() : null);
      if (h) resolve(h);
      else if (Date.now() - started > timeoutMs) resolve(null);
      else setTimeout(tick, 30);
    };
    tick();
  });
}

/** Default target directory: the active file's folder, else the project root. */
export function defaultDirectory(): string | null {
  const path = maybeEditorService()?.activePath();
  if (path && !isVirtualUri(path) && !isLibraryPath(path) && !isArchivePath(path)) return dirname(path);
  return useProject.getState().project?.root ?? null;
}

/** Whether a non-text editor opens `path`; the probe's acquisitions are released. */
async function providedEditor(path: string): Promise<boolean> {
  const resolution = await resolveFileEditor(path).catch(() => null);
  if (!resolution) return false;
  try {
    await resolution.rollback();
  } catch {
    // Released on a best-effort basis; opening resolves the editor again.
  }
  return true;
}

/**
 * Creates `input` (a name, possibly with sub-directories) in `directory`
 * from `kind`, opens it and inserts the rendered body with the caret at
 * `$END$` (a file a non-text editor opens, like a notebook, gets the body on
 * disk instead). Throws with a user-facing message on failure.
 */
export async function createFromTemplate(
  t: FileTemplate,
  kind: FileTemplateKind,
  directory: string,
  input: string,
  /** Called once the file exists (e.g. to close the dialog before the editor takes focus). */
  onCreated?: () => void,
  variables?: Readonly<Record<string, string>>,
  cancelled?: () => boolean,
): Promise<string> {
  const plan = planFile(withKind(t, kind), directory, input, kind.id);
  if (!plan) throw new Error(tx("Invalid file name"));
  const project = useProject.getState().project;
  let body = kind.body;
  let packageName: string;
  if (packageStyleFor(withKind(t, kind)) === "csharp") {
    const ns = await csharpNamespace(plan.directory, project?.root ?? null);
    packageName = ns.name;
    if (ns.name && !ns.fileScoped) body = blockScopedNamespace(body);
  } else packageName = await packageFor(withKind(t, kind), plan.directory);
  const { text, caret } = renderFileTemplate(
    body,
    {
      variables,
      name: plan.name,
      fileName: plan.fileName,
      packageName,
      projectName: project?.name,
      user: await loadUserName(),
    },
    templateIncludes(),
  );
  if (cancelled?.()) return plan.path;
  // A provided editor (a notebook shows cells, not text) reads the file from
  // disk and has no view to insert into, so its body is written on create.
  const provided = await providedEditor(plan.path);
  const parent = plan.rustParentDir ? await rustParent(plan.rustParentDir, plan) : undefined;
  if (parent === null || cancelled?.()) return plan.path;
  if (parent) {
    if (!(await createRustModule(parent, plan, text, cancelled))) return plan.path;
  } else if (provided && text)
    await call(commands.fsCreateFileBytes(plan.path, toBase64(new TextEncoder().encode(text))));
  else await call(commands.fsCreateFile(plan.path));
  notifyFileOperation({ kind: "created", paths: [plan.path] });
  onCreated?.();
  await new Promise((r) => setTimeout(r, 0));
  await editorService().openFile(plan.path, { focus: true });
  if (provided) return plan.path;
  const handle = await waitForEditor(plan.path);
  if (!handle) {
    notifications().notify({
      level: "warning",
      title: `Created ${plan.fileName}`,
      body: "The template content could not be inserted.",
    });
    return plan.path;
  }
  const { view } = handle;
  if (text && (parent ? view.state.doc.toString() === text : view.state.doc.length === 0)) {
    view.dispatch({
      changes: parent ? undefined : { from: 0, insert: text },
      selection: EditorSelection.cursor(Math.min(caret, text.length)),
      scrollIntoView: true,
      userEvent: "input",
    });
    view.focus();
    if (reformatsOnCreate(t)) {
      // Keep the caret at `$END$` whatever edits the formatter made.
      const before = view.state.doc.toString();
      const at = view.state.selection.main.head;
      const applied = await editorService().reformat?.(plan.path);
      const after = view.state.doc.toString();
      if (applied && after !== before)
        view.dispatch({
          selection: EditorSelection.cursor(caretAfterReformat(before, at, after)),
          scrollIntoView: true,
        });
    }
    if (!parent) await executeAction("file.save");
    else if (view.state.doc.toString() !== text) {
      await whenSynced(view);
      await call(commands.docSave(handle.ctx.doc));
    }
  }
  return plan.path;
}
