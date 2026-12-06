/**
 * Java Move (F6): java-analyzer's `moveInfo` / `move` when the server advertises them, else
 * jdtls' client-side refactoring command (`java.action.applyRefactoringCommand`). Either way
 * the UI picks the destination (a package, a class, or the field or parameter an instance
 * method moves to), the server checks the move and computes the edit, and the edit is applied
 * as one change after its problems are confirmed.
 */
import type { EditorView } from "@codemirror/view";
import type {
  MoveDestination,
  MoveInfo,
  MoveKind,
  Pos,
  RefactoringProblem,
  ServerRefactored,
  WorkspaceSymbol,
} from "@/bindings";
import { whenSynced } from "@/editor/api";
import { inFileSet } from "@/platform/projectRoots";
import { docOf, isUnavailable, lspRequest } from "@/editor/lsp/lsp";
import { offsetToPos } from "@/editor/lsp/positions";
import { showHint } from "@/editor/lsp/hint";
import { caretAnchor, openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { tx } from "@/platform/i18n";
import { commands, isCancelled, nextRequestId, unavailableText } from "@/platform/ipc";
import { cannotPerform } from "./catalog";
import { applyEdit, confirmProblems, startChangeSignature } from "./signature";

export const JAVA_REFACTORING_COMMAND = "java.action.applyRefactoringCommand";

type Json = Record<string, unknown>;
const record = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const text = (v: unknown): string => (typeof v === "string" ? v : "");
/** The file of the code action's parameters. */
const sourceOf = (params: unknown): string[] => {
  const uri = text(record(record(params).textDocument).uri);
  return uri ? [uri] : [];
};

/** What a Move request sends: the code action's parameters, its file and the destination. */
export interface MoveRequest {
  sourceUris: string[];
  params: unknown;
  destination?: unknown;
}

/** A package from `java/getMoveDestinations` (moveResource) as a chooser row. */
export function packageRow(p: Json): { label: string; detail: string; current: boolean } {
  return {
    label: text(p.displayName) || "(default package)",
    detail: text(p.path),
    current: !!p.isParentOfSelectedFile,
  };
}

/** The classes a member or type can move into: every source type but its own and itself, by name. */
export function targetTypes(types: readonly unknown[], exclude: ReadonlySet<string>): Json[] {
  return types
    .map(record)
    .filter((t) => {
      const name = text(t.name);
      const container = text(t.containerName);
      return name && !exclude.has(container ? `${container}.${name}` : name);
    })
    .sort((a, b) => text(a.name).localeCompare(text(b.name)));
}

const PACKAGE_LINE = /^\s*package\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;/m;

/** The package the file declares, empty for the default package. */
export function currentPackage(text: string): string {
  return text.match(PACKAGE_LINE)?.[1] ?? "";
}

interface ClassDestination {
  name: string;
  qualifiedName: string;
  container: string;
}

const TYPE_KINDS = new Set(["class", "interface", "struct"]);
/** A static member can move into an enum; a type cannot (the server rejects that). */
const STATIC_MEMBER_KINDS = new Set([...TYPE_KINDS, "enum"]);

/** The declaring class of a static member label (`app.Dog.bark()` → `app.Dog`). */
function declaringClass(label: string): string {
  const withoutParams = label.replace(/\([^)]*\)\s*$/, "");
  const dot = withoutParams.lastIndexOf(".");
  return dot < 0 ? withoutParams : withoutParams.slice(0, dot);
}

/**
 * Source classes from `workspace/symbol` that can receive a move. Library and JDK targets
 * (non-file URIs) and other languages' files are not valid destinations, and neither is the
 * moved type, its nested types, or the declaring class of a moved static member.
 */
export function classDestinations(
  symbols: readonly WorkspaceSymbol[],
  info: MoveInfo,
  inProject: (path: string) => boolean = () => true,
): ClassDestination[] {
  const parent = declaringClass(info.label);
  const excluded =
    info.kind === "type"
      ? (name: string) => name === info.label || name === parent || name.startsWith(`${info.label}.`)
      : info.kind === "staticMember"
        ? (name: string) => name === parent
        : () => false;
  const seen = new Set<string>();
  const kinds = info.kind === "staticMember" ? STATIC_MEMBER_KINDS : TYPE_KINDS;
  const candidates: ClassDestination[] = [];
  for (const symbol of symbols) {
    if (
      !kinds.has(symbol.kind) ||
      symbol.location.uri ||
      !symbol.location.path.endsWith(".java") ||
      !inProject(symbol.location.path)
    )
      continue;
    const container = symbol.container ?? "";
    const candidate = {
      name: symbol.name,
      qualifiedName: container ? `${container}.${symbol.name}` : symbol.name,
      container,
    };
    if (excluded(candidate.qualifiedName) || seen.has(candidate.qualifiedName)) continue;
    seen.add(candidate.qualifiedName);
    candidates.push(candidate);
  }
  return candidates.sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
}

/** The problem that stops a move: a fatal one. Errors and warnings are conflicts the user may accept. */
export function stoppingProblem(problems: readonly RefactoringProblem[]): RefactoringProblem | undefined {
  return problems.find((p) => p.severity === "fatal");
}

/** A problem's message with its location appended, for the confirmation dialog. */
export function problemText(problem: RefactoringProblem): string {
  const location = problem.location;
  if (!location) return problem.message;
  const path = String(location.path || location.uri || "");
  const start = location.range?.start;
  if (!path || !start) return problem.message;
  return `${problem.message} (${path}:${start.line + 1}:${start.col + 1})`;
}

function errorText(e: unknown): string {
  if (isUnavailable(e)) return unavailableText(e, "No language server available");
  return e instanceof Error ? e.message : String(e);
}

function choose(view: EditorView, title: string, items: ListPopupItem[]) {
  openPopup({ kind: "list", anchor: caretAnchor(view, view.state.selection.main.head), title, items });
}

/** Asks jdtls to move, confirming its warnings, and applies the edit. */
async function move(view: EditorView, kind: string, request: MoveRequest) {
  const ctx = docOf(view);
  if (!ctx) return;
  let confirmation: string | null = null;
  let moved: ServerRefactored;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- sync before each confirmation round
      await whenSynced(view);
      const token: string | null = confirmation;
      // oxlint-disable-next-line no-await-in-loop -- request carries the previous confirmation
      moved = await lspRequest(() =>
        commands.lspJavaMove(nextRequestId(), ctx.doc, kind, JSON.stringify(request), token),
      );
      const fatal = stoppingProblem(moved.problems);
      if (fatal || (!moved.edit && !moved.confirmation)) {
        showHint(view, cannotPerform(fatal?.message ?? moved.problems[0]?.message ?? "Nothing to change"));
        return;
      }
      if (!moved.confirmation) break;
      // oxlint-disable-next-line no-await-in-loop -- the confirmation gates the next request
      if (!(await confirmProblems(moved.problems.map(problemText)))) return;
      confirmation = moved.confirmation;
    }
  } catch (e) {
    if (!isCancelled(e)) showHint(view, cannotPerform(errorText(e)));
    return;
  }
  await applyEdit(view, moved.edit!);
}

async function destinations(view: EditorView, kind: string, request: MoveRequest): Promise<Json[] | null> {
  const ctx = docOf(view);
  if (!ctx) return null;
  try {
    const found = await lspRequest(() =>
      commands.lspJavaMoveDestinations(nextRequestId(), ctx.doc, kind, JSON.stringify(request)),
    );
    return found.map((d) => record(JSON.parse(d)));
  } catch (e) {
    if (!isCancelled(e)) showHint(view, cannotPerform(errorText(e)));
    return null;
  }
}

async function chooseClass(view: EditorView, title: string, info: Json, exclude: Set<string>, run: (t: Json) => void) {
  const ctx = docOf(view);
  if (!ctx) return;
  let types: unknown[];
  try {
    const project = text(info.projectName) || null;
    const found = await lspRequest(() => commands.lspJavaSourceTypes(nextRequestId(), ctx.doc, project));
    types = found.map((t) => JSON.parse(t) as unknown);
  } catch (e) {
    if (!isCancelled(e)) showHint(view, cannotPerform(errorText(e)));
    return;
  }
  const targets = targetTypes(types, exclude);
  if (!targets.length) {
    showHint(view, cannotPerform("No classes to move to"));
    return;
  }
  choose(
    view,
    title,
    targets.map((t, i) => ({
      id: `${i}`,
      label: text(t.name),
      detail: text(t.containerName),
      symbol: "class",
      run: () => run(t),
    })),
  );
}

async function moveFile(view: EditorView, info: Json) {
  const uri = text(info.uri);
  if (!uri) return;
  const request: MoveRequest = { sourceUris: [uri], params: null };
  const packages = await destinations(view, "moveResource", request);
  if (!packages) return;
  if (!packages.length) {
    showHint(view, cannotPerform("No packages to move the file to"));
    return;
  }
  const name = decodeURIComponent(uri.slice(uri.lastIndexOf("/") + 1));
  choose(
    view,
    tx`Move ${name} to Package`,
    packages.map((p, i) => {
      const row = packageRow(p);
      return {
        id: `${i}`,
        label: row.label,
        detail: row.detail,
        icon: "package",
        disabled: row.current ? tx("Current package") : null,
        run: () => void move(view, "moveResource", { ...request, destination: p }),
      };
    }),
  );
}

async function moveInstanceMethod(view: EditorView, params: unknown, info: Json) {
  const request: MoveRequest = { sourceUris: sourceOf(params), params };
  const targets = await destinations(view, "moveInstanceMethod", request);
  if (!targets) return;
  if (!targets.length) {
    showHint(view, cannotPerform("No fields or parameters to move the method to"));
    return;
  }
  choose(
    view,
    tx`Move Instance Method ${text(info.displayName)}`,
    targets.map((d, i) => ({
      id: `${i}`,
      label: `${text(d.type)} ${text(d.name)}`,
      detail: d.isField ? tx("Field") : tx("Parameter"),
      run: () => void move(view, "moveInstanceMethod", { ...request, destination: d }),
    })),
  );
}

function excluded(info: Json, nestedType: boolean): Set<string> {
  const exclude = new Set<string>();
  const enclosing = text(info.enclosingTypeName);
  if (enclosing) {
    exclude.add(enclosing);
    if (nestedType) exclude.add(`${enclosing}.${text(info.displayName)}`);
  }
  return exclude;
}

async function moveStaticMember(view: EditorView, params: unknown, info: Json) {
  // 55, 71, 81: a class, enum or annotation type (JDT element kinds).
  const nested = [55, 71, 81].includes(Number(info.memberType));
  await chooseClass(
    view,
    tx`Move ${text(info.displayName)} to Class`,
    info,
    excluded(info, nested),
    (t) => void move(view, "moveStaticMember", { sourceUris: sourceOf(params), params, destination: t }),
  );
}

async function moveType(view: EditorView, params: unknown, info: Json) {
  const name = text(info.displayName);
  const kinds = Array.isArray(info.supportedDestinationKinds) ? info.supportedDestinationKinds.map(text) : [];
  const request: MoveRequest = { sourceUris: sourceOf(params), params };
  const toClass = () =>
    chooseClass(
      view,
      tx`Move ${name} to Class`,
      info,
      excluded(info, true),
      (t) => void move(view, "moveTypeToClass", { ...request, destination: t }),
    );
  const items: ListPopupItem[] = [];
  if (kinds.includes("newFile"))
    items.push({
      id: "file",
      label: tx`Move ${name} to a new file`,
      run: () => void move(view, "moveTypeToNewFile", request),
    });
  if (kinds.includes("class"))
    items.push({ id: "class", label: tx`Move ${name} to another class`, run: () => void toClass() });
  if (items.length === 1) return void items[0]!.run();
  if (items.length) choose(view, tx("Move"), items);
}

/** One chooser row for a java-analyzer Move destination. */
export interface MoveDestinationRow {
  destination: MoveDestination;
  label: string;
  detail?: string;
  disabled?: string;
}

export function moveDestinationRows(info: MoveInfo): MoveDestinationRow[] {
  const rows: MoveDestinationRow[] = [];
  for (const destination of info.destinations) {
    if (destination.kind === "newFile") {
      rows.push({ destination, label: tx("Move to a New File…") });
    } else if (destination.kind === "field" || destination.kind === "parameter") {
      rows.push({
        destination,
        label: `${destination.targetType} ${destination.name}`,
        detail: destination.isField ? tx("Field") : tx("Parameter"),
      });
    }
  }
  return rows;
}

/** The package the file is in, as the default value of the package prompt. */
function promptPackage(view: EditorView, doc: number, pos: Pos, head: number, info: MoveInfo) {
  const name = info.label;
  openPopup({
    kind: "rename",
    anchor: caretAnchor(view, head),
    title: tx`Move ${name} to Package`,
    initial: currentPackage(view.state.doc.toString()),
    hint: tx("Package name"),
    onSubmit: (pkg) => {
      // An empty name is the default package; only a cancelled prompt is ignored.
      void runJavaMove(view, doc, pos, info.kind, { kind: "package", id: pkg, name: "" });
    },
  });
}

/** Finds the class by name, then runs the move directly or lets the user pick among matches. */
function promptClass(view: EditorView, doc: number, pos: Pos, head: number, info: MoveInfo) {
  const name = info.label;
  openPopup({
    kind: "rename",
    anchor: caretAnchor(view, head),
    title: tx`Move ${name} to Class`,
    initial: "",
    hint: tx("Class name"),
    onSubmit: (query) => {
      if (!query) return;
      void (async () => {
        const state = view.state;
        let symbols: WorkspaceSymbol[];
        try {
          symbols = await lspRequest(() => commands.lspWorkspaceSymbols(nextRequestId(), query));
        } catch (e) {
          if (!isCancelled(e)) showHint(view, cannotPerform(errorText(e)));
          return;
        }
        if (view.state.doc !== state.doc || view.state.selection.main.head !== head) return;
        const candidates = classDestinations(symbols, info, (path) => inFileSet("all", path));
        if (!candidates.length) {
          showHint(view, cannotPerform(tx("No classes found")));
          return;
        }
        const run = (candidate: ClassDestination) =>
          void runJavaMove(view, doc, pos, info.kind, {
            kind: "class",
            id: candidate.qualifiedName,
            name: "",
          });
        if (candidates.length === 1) return run(candidates[0]!);
        choose(
          view,
          tx`Move ${name} to Class`,
          candidates.map((candidate, i) => ({
            id: `${i}`,
            label: candidate.name,
            detail: candidate.container,
            icon: "class",
            run: () => run(candidate),
          })),
        );
      })();
    },
  });
}

/** Asks for the file name behind the server's suggested `newFile` destination. */
function promptNewFile(view: EditorView, doc: number, pos: Pos, head: number, info: MoveInfo, initial: string) {
  const name = info.label;
  openPopup({
    kind: "rename",
    anchor: caretAnchor(view, head),
    title: tx`Move ${name} to a new file`,
    initial,
    hint: tx("New file name"),
    onSubmit: (fileName) => {
      const base = fileName.replace(/\.java$/, "");
      if (base) void runJavaMove(view, doc, pos, info.kind, { kind: "newFile", id: "newFile", name: base });
    },
  });
}

async function runJavaMove(
  view: EditorView,
  doc: number,
  pos: Pos,
  kind: MoveKind,
  destination: MoveDestination,
): Promise<void> {
  // The caret may have moved while the chooser was open; the position the
  // destinations were computed for is the one that counts.
  const now = offsetToPos(view.state.doc, view.state.selection.main.head);
  if (now.line !== pos.line || now.col !== pos.col) return;
  let moved: ServerRefactored;
  try {
    await whenSynced(view);
    moved = await lspRequest(() =>
      commands.lspMoveEdit(nextRequestId(), doc, pos, kind, {
        kind: destination.kind,
        id: destination.id,
        name: destination.name ?? "",
      }),
    );
  } catch (e) {
    if (!isCancelled(e)) showHint(view, cannotPerform(errorText(e)));
    return;
  }
  const blocking = stoppingProblem(moved.problems);
  if (blocking || !moved.edit) {
    showHint(view, cannotPerform(blocking?.message ?? moved.problems[0]?.message ?? "Nothing to change"));
    return;
  }
  const conflicts = moved.problems.filter((p) => p.severity === "warning" || p.severity === "error");
  if (conflicts.length && !(await confirmProblems(conflicts.map(problemText)))) return;
  await applyEdit(view, moved.edit);
}

/**
 * Move… through java-analyzer when it advertises the pair; false when the caller should fall
 * back to the generic (jdtls code action) flow.
 */
let moveBusy = false;

export async function startJavaMove(view: EditorView): Promise<boolean> {
  const ctx = docOf(view);
  if (!ctx || ctx.language !== "java") return false;
  if (moveBusy) return true;
  moveBusy = true;
  try {
    await whenSynced(view);
    const state = view.state;
    const head = state.selection.main.head;
    const pos = offsetToPos(state.doc, head);
    let info: MoveInfo;
    try {
      info = await lspRequest(() => commands.lspMoveInfo(nextRequestId(), ctx.doc, pos));
    } catch (e) {
      if (isCancelled(e)) return true;
      if (isUnavailable(e)) return false;
      showHint(view, cannotPerform(errorText(e)));
      return true;
    }
    if (view.state.doc !== state.doc || view.state.selection.main.head !== head) return true;
    const items: ListPopupItem[] = [];
    if (info.kind === "type" && info.topLevel) {
      items.push({
        id: "package",
        label: tx("Move to Package…"),
        icon: "package",
        run: () => promptPackage(view, ctx.doc, pos, head, info),
      });
    }
    for (const row of moveDestinationRows(info)) {
      items.push({
        id: `${row.destination.kind}:${row.destination.id}`,
        label: row.label,
        detail: row.detail,
        disabled: row.disabled ?? null,
        run: () =>
          row.destination.kind === "newFile"
            ? promptNewFile(view, ctx.doc, pos, head, info, row.destination.name)
            : void runJavaMove(view, ctx.doc, pos, info.kind, row.destination),
      });
    }
    if (info.kind === "type" || info.kind === "staticMember") {
      items.push({
        id: "class",
        label: tx("Move to Class…"),
        icon: "class",
        run: () => promptClass(view, ctx.doc, pos, head, info),
      });
    }
    if (!items.length) {
      showHint(view, cannotPerform(tx("Nothing to move here")));
      return true;
    }
    choose(view, tx`Move ${info.label}`, items);
    return true;
  } finally {
    moveBusy = false;
  }
}

/** `java.action.applyRefactoringCommand`: the refactorings jdtls leaves to the client. */
export async function runJavaRefactoringCommand(view: EditorView, args: readonly unknown[]): Promise<boolean> {
  const [command, params, info] = [text(args[0]), args[1], record(args[2])];
  switch (command) {
    case "changeSignature":
      await startChangeSignature(view);
      return true;
    case "moveFile":
      await moveFile(view, info);
      return true;
    case "moveInstanceMethod":
      await moveInstanceMethod(view, params, info);
      return true;
    case "moveStaticMember":
      await moveStaticMember(view, params, info);
      return true;
    case "moveType":
      await moveType(view, params, info);
      return true;
    default:
      return false;
  }
}
