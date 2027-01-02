/**
 * Move… (F6) for the requests of a `.http` file, as IDEA's Move HTTP Requests: the dialog
 * (`MoveRequestsDialog.tsx`) picks the requests and the destination file, which may not exist yet.
 */
import type { Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";
import {
  activeEditor,
  intentionProviders,
  whenAllSynced,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import type { TextEdit, WorkspaceEdit } from "@/bindings";
import { call, commands, IpcError, type HttpRequestBlock } from "@/platform/ipc";
import { isAbsolutePath } from "@/platform/paths";
import { basename, dirname, projectFolder, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import { HTTP_LANGUAGE, isImportDirectiveLine, requestBlockAtLine } from "./editor";
import { runTarget } from "./fileNavigation";
import { INLINE_SCRIPT, scriptEnd } from "./scriptScan";
import { parseRequests } from "./store";

const SEPARATOR = /^\s*###/;
const COMMENT = /^\s*(?:#|\/\/)/;
const FILE_VARIABLE = /^\s*@\s*([\p{L}\p{N}_.-]+)\s*=(.*)$/u;
const VARIABLE = /\{\{\s*([^{}\s]+)\s*\}\}/g;
/** `< file`, `<@ file`, `> file`, `>> file` and `>>! file`. A `<> file` is not relative to the request file. */
const FILE_LINE = /^(\s*(?:>>!?|<@?|>)\s+)(\S(?:.*\S)?)(\s*)$/;

/** A `###` block with a request or `run` lines: what the dialog lists and moves. */
export interface MovableRequest {
  /** 0-based line of its `###`, or of the start of the file for a first block without one. */
  first: number;
  /** The line after its last one. */
  end: number;
  hasSeparator: boolean;
  /** Its name, else its request or `run` line. */
  written: string;
  /** What `run #name` finds it by. */
  name: string | null;
  /** The targets of its `run` lines, `#name` or a path. */
  runs: string[];
  /** Lines that belong to the file and stay: `@name = value` and `import`, with the comments above them. */
  stays: ReadonlySet<number>;
  /** Lines inside a `{% … %}` script. */
  script: ReadonlySet<number>;
  /** Lines holding a `run`. */
  runLines: ReadonlySet<number>;
}

/** The movable blocks of `lines`, whose entries the backend parsed into `parsed`. */
export function movableRequests(lines: readonly string[], parsed: readonly HttpRequestBlock[]): MovableRequest[] {
  const starts = lines.flatMap((line, i) => (SEPARATOR.test(line) ? [i] : []));
  if (starts[0] !== 0) starts.unshift(0);
  return starts.flatMap((first, i) => {
    const end = starts[i + 1] ?? lines.length;
    const entries = parsed.filter((b) => b.line >= first && b.line < end);
    if (!entries.length) return [];
    const request = entries.find((b) => b.kind === "request");
    const runs = entries.filter((b) => b.kind === "run");
    const script = scriptLines(lines, first, end);
    return [
      {
        first,
        end,
        hasSeparator: SEPARATOR.test(lines[first]!),
        written: request ? (request.name ?? `${request.method} ${request.url}`) : `run ${runs[0]!.url}`,
        name: request?.name ?? null,
        runs: runs.map((b) => runTarget(b.url)),
        stays: fileLines(lines, first, request?.line ?? end, script),
        script,
        runLines: new Set(runs.map((b) => b.line)),
      },
    ];
  });
}

function scriptLines(lines: readonly string[], first: number, end: number): Set<number> {
  const out = new Set<number>();
  let open = false;
  for (let n = first; n < end; n++) {
    let rest = lines[n]!;
    if (!open) {
      const start = INLINE_SCRIPT.exec(rest);
      if (!start) continue;
      open = true;
      rest = rest.slice(start[0].length);
    }
    out.add(n);
    if (scriptEnd(rest) >= 0) open = false;
  }
  return out;
}

const isFileLine = (line: string) => FILE_VARIABLE.test(line) || isImportDirectiveLine(line);

/** The lines above the request line (`until`) that apply to the whole file. */
function fileLines(
  lines: readonly string[],
  first: number,
  until: number,
  script: ReadonlySet<number>,
): ReadonlySet<number> {
  const out = new Set<number>();
  for (let n = first; n < until; n++) {
    if (script.has(n) || !isFileLine(lines[n]!)) continue;
    out.add(n);
    // `# @name` and other tags are the request's.
    for (let up = n - 1; up >= first && COMMENT.test(lines[up]!) && !SEPARATOR.test(lines[up]!); up--) {
      if (/^\s*(?:#|\/\/)\s*@/.test(lines[up]!)) break;
      out.add(up);
    }
    // One blank line keeps them apart from what follows.
    if (n + 1 < until && !lines[n + 1]!.trim()) out.add(n + 1);
  }
  return out;
}

/** `@name = value` lines read by the file's requests, by name; a later one wins. */
function fileVariables(lines: readonly string[], parsed: readonly HttpRequestBlock[]) {
  const found = new Map<string, { line: number; value: string }>();
  let first = 0;
  while (first < lines.length) {
    let end = first + 1;
    while (end < lines.length && !SEPARATOR.test(lines[end]!)) end++;
    const from = first;
    const until = parsed.find((b) => b.kind === "request" && b.line >= from && b.line < end)?.line ?? end;
    const script = scriptLines(lines, first, end);
    for (let n = first; n < until; n++) {
      const m = script.has(n) ? null : FILE_VARIABLE.exec(lines[n]!);
      if (m) found.set(m[1]!, { line: n, value: m[2]!.trim() });
    }
    first = end;
  }
  return found;
}

const variablesIn = (text: string) => [...text.matchAll(VARIABLE)].map((m) => m[1]!);

function trimBlankLines(lines: string[]): string[] {
  let from = 0;
  let to = lines.length;
  while (from < to && !lines[from]!.trim()) from++;
  while (to > from && !lines[to - 1]!.trim()) to--;
  return lines.slice(from, to);
}

function normalize(path: string): string[] {
  const out: string[] = [];
  // `//server/share` starts with two empty parts.
  const leading = path.startsWith("//") ? 2 : 1;
  for (const part of path.split("/")) {
    if (part === ".." && out.length > leading) out.pop();
    else if (part !== "." && part !== ".." && (part || out.length < leading)) out.push(part);
  }
  return out;
}

/** `written`, relative to folder `from`, as the same file is written relative to folder `to`. */
export function rebasePath(written: string, from: string, to: string): string {
  if (isAbsolutePath(written) || /^(?:\\|\{\{)/.test(written)) return written;
  const target = normalize(`${from}/${written.replace(/\\/g, "/")}`);
  const base = normalize(to);
  let same = 0;
  while (same < base.length && same < target.length - 1 && base[same] === target[same]) same++;
  // Another Windows drive.
  if (!same) return target.join("/");
  const up = "../".repeat(base.length - same);
  return `${up || "./"}${target.slice(same).join("/")}`;
}

/**
 * The block as the destination holds it: with a `###`, without the file's own lines, paths rewritten.
 * `variablePaths` receives the paths that start with a variable, which are left as written.
 */
function movedText(
  lines: readonly string[],
  block: MovableRequest,
  from: string,
  to: string,
  variablePaths: Set<string>,
): string {
  const body: string[] = [];
  for (let n = block.first + (block.hasSeparator ? 1 : 0); n < block.end; n++) {
    if (block.stays.has(n)) continue;
    let line = lines[n]!;
    if (from !== to && !block.script.has(n)) {
      if (block.runLines.has(n)) {
        const m = /^(\s*run\s+)(.*)$/.exec(line)!;
        const target = runTarget(m[2]!.trimEnd());
        if (!target.startsWith("#")) line = m[1]! + rebasePath(target, from, to) + m[2]!.slice(target.length);
      } else {
        const m = FILE_LINE.exec(line);
        if (m?.[2]!.startsWith("{{")) variablePaths.add(m[2]!);
        else if (m) line = m[1]! + rebasePath(m[2]!, from, to) + m[3]!;
      }
    }
    body.push(line);
  }
  return [block.hasSeparator ? lines[block.first]! : "###", ...trimBlankLines(body)].join("\n");
}

export interface HttpFileText {
  path: string;
  text: string;
  parsed: readonly HttpRequestBlock[];
}

export interface RequestMove {
  edits: { source: TextEdit[]; target: TextEdit[] };
  /** What the move changes for other requests, to confirm first. */
  problems: string[];
}

/** The files whose variables the requests read: `<@ file`, unless the path has variables itself. */
export function templateFiles(source: string, lines: readonly string[], blocks: readonly MovableRequest[]): string[] {
  const paths = new Set<string>();
  for (const { first, end, script } of blocks)
    for (let n = first; n < end; n++) {
      const written = script.has(n)
        ? undefined
        : /^\s*<@\s+(\S(?:.*\S)?)\s*$/.exec(lines[n]!)?.[1]!.replace(/\\/g, "/");
      if (!written || written.includes("{{")) continue;
      paths.add(normalize(isAbsolutePath(written) ? written : `${dirname(source)}/${written}`).join("/"));
    }
  return [...paths];
}

/** The edit that moves `blocks` of `source`, which read `templates`, to the end of `target`. */
export function planMove(
  source: HttpFileText,
  blocks: readonly MovableRequest[],
  target: HttpFileText,
  templates: readonly string[] = [],
): RequestMove {
  const lines = source.text.split("\n");
  const targetLines = target.text.split("\n");
  const [from, to] = [dirname(source.path), dirname(target.path)];
  const variablePaths = new Set<string>();
  const moved = blocks.map((b) => movedText(lines, b, from, to, variablePaths));
  const problems: string[] = [];
  const file = basename(target.path);
  const here = basename(source.path);

  // The `@name = value` lines the moved requests read, and those that these read.
  const defined = fileVariables(lines, source.parsed);
  const present = fileVariables(targetLines, target.parsed);
  const usedInTarget = new Set(variablesIn(target.text));
  const needed = new Set<string>();
  const undefinedHere = new Set<string>();
  const visit = (text: string) => {
    for (const name of variablesIn(text)) {
      const variable = defined.get(name);
      if (!variable) undefinedHere.add(name);
      if (!variable || needed.has(name)) continue;
      needed.add(name);
      visit(variable.value);
    }
  };
  [...moved, ...templates].forEach(visit);
  const copied: { line: number; name: string }[] = [];
  for (const name of needed) {
    const { line, value } = defined.get(name)!;
    const there = present.get(name);
    if (!there) copied.push({ line, name });
    else if (there.value !== value)
      problems.push(tx`@${name} has another value in ${file}: the moved requests will use that one`);
  }
  // A file variable hides the values scripts set, and the environment's when none is selected.
  for (const name of undefinedHere)
    if (present.has(name)) problems.push(tx`The moved requests read ${name}, which ${file} defines as @${name}`);
  for (const path of variablePaths) {
    const value = defined.get(/^\{\{\s*([^{}\s]+)\s*\}\}/.exec(path)?.[1] ?? "")?.value;
    if (!value || !isAbsolutePath(value)) problems.push(tx`${path} is not rewritten for the folder of ${file}`);
  }
  copied.sort((a, b) => a.line - b.line);
  for (const { name } of copied)
    if (usedInTarget.has(name))
      problems.push(tx`Requests in ${file} already use the variable ${name} and will read the added @${name}`);

  // `run #name` looks in its own file and in the files that one imports.
  const all = movableRequests(lines, source.parsed);
  const movedStarts = new Set(blocks.map((b) => b.first));
  const kept = all.filter((b) => !movedStarts.has(b.first));
  const there = movableRequests(targetLines, target.parsed);
  const names = (list: readonly MovableRequest[]) => new Set(list.flatMap((b) => (b.name ? [`#${b.name}`] : [])));
  const [movedNames, keptNames, targetNames] = [names(blocks), names(kept), names(there)];
  const imports = (list: readonly string[], dir: string, path: string) =>
    list.some((line) => {
      const written = isImportDirectiveLine(line) && /^\s*import\s+(\S+)/.exec(line)![1]!;
      return written && normalize(`${dir}/${written}`).join("/") === path;
    });
  if (!imports(lines, from, target.path))
    for (const run of new Set(kept.flatMap((b) => b.runs)))
      if (movedNames.has(run) && !keptNames.has(run))
        problems.push(tx`run ${run} stays in ${here} and will not find the moved request`);
  const importsSource = imports(targetLines, to, source.path);
  for (const run of new Set(blocks.flatMap((b) => b.runs))) {
    if (!run.startsWith("#")) {
      if (normalize(`${from}/${run}`).join("/") === target.path)
        problems.push(tx`run ${run} is moved into the file it runs`);
    } else if (movedNames.has(run)) continue;
    else if (targetNames.has(run)) problems.push(tx`run ${run} is moved and will find the request of ${file} instead`);
    else if (!importsSource) problems.push(tx`run ${run} is moved and will not find its request in ${file}`);
  }
  for (const { name } of blocks)
    if (name && targetNames.has(`#${name}`)) problems.push(tx`${file} already has a request named ${name}`);

  return {
    edits: {
      source: removal(lines, blocks),
      target: insertion(
        targetLines,
        moved,
        copied.map(({ line }) => lines[line]!.trim()),
        present,
      ),
    },
    problems,
  };
}

const at = (line: number, col = 0) => ({ line, col });

function removal(lines: readonly string[], blocks: readonly MovableRequest[]): TextEdit[] {
  const gone = new Set<number>();
  const edits: TextEdit[] = [];
  for (const block of blocks) {
    // Without a `###` above them, the lines that stay would join the request before.
    const keepsSeparator = block.hasSeparator && block.stays.size > 0;
    for (let n = block.first; n < block.end; n++) if (!block.stays.has(n)) gone.add(n);
    if (keepsSeparator) {
      gone.delete(block.first);
      const line = lines[block.first]!;
      if (line.trim() !== "###")
        edits.push({ range: { start: at(block.first), end: at(block.first, line.length) }, new_text: "###" });
    }
  }
  // Nothing after the moved requests: the blank lines above them go too.
  if (gone.has(lines.length - 1))
    for (let n = lines.length - 1; n >= 0 && (gone.has(n) || !lines[n]!.trim()); n--) gone.add(n);
  for (let n = 0; n < lines.length; n++) {
    if (!gone.has(n)) continue;
    const start = n;
    while (gone.has(n + 1)) n++;
    const end = n + 1 < lines.length ? at(n + 1) : at(n, lines[n]!.length);
    edits.push({ range: { start: at(start), end }, new_text: "" });
  }
  return edits;
}

function insertion(
  lines: readonly string[],
  moved: readonly string[],
  variables: readonly string[],
  present: ReadonlyMap<string, { line: number }>,
): TextEdit[] {
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  // A new request file ends in a bare `###`: the moved requests bring their own.
  if (end > 0 && lines[end - 1]!.trim() === "###") {
    end--;
    while (end > 0 && !lines[end - 1]!.trim()) end--;
  }
  const text = `${moved.join("\n\n")}\n`;
  const last = lines.length - 1;
  if (!end) {
    const above = variables.length ? `${variables.join("\n")}\n\n` : "";
    return [{ range: { start: at(0), end: at(last, lines[last]!.length) }, new_text: above + text }];
  }
  const edits: TextEdit[] = [
    {
      range: { start: at(end - 1, lines[end - 1]!.length), end: at(last, lines[last]!.length) },
      new_text: `\n\n${text}`,
    },
  ];
  if (variables.length) {
    // Next to the file's own variables, when those come before its first `###`.
    const separator = lines.findIndex((line) => SEPARATOR.test(line));
    const own = [...present.values()].map((v) => v.line).filter((line) => separator < 0 || line < separator);
    const block = variables.join("\n");
    edits.unshift(
      own.length
        ? { range: { start: at(Math.max(...own)), end: at(Math.max(...own)) }, new_text: `${block}\n` }
        : { range: { start: at(0), end: at(0) }, new_text: `${block}\n${lines[0]!.trim() ? "\n" : ""}` },
    );
  }
  return edits;
}

export interface MoveRequestsRequest {
  seq: number;
  view: EditorView;
  doc: number;
  /** The document the requests were read from. */
  text: Text;
  path: string;
  parsed: readonly HttpRequestBlock[];
  requests: MovableRequest[];
  /** First lines of the requests under the caret or selection. */
  selected: ReadonlySet<number>;
}

export const useMoveRequestsDialog = create<{ request: MoveRequestsRequest | null }>(() => ({ request: null }));
let seq = 0;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function cannotMove(body: string) {
  notifications().notify({ level: "error", title: "Cannot move HTTP requests", body, key: "http-move" });
}

/** Move…: lists the requests of the file, then opens the dialog. */
export async function startMoveRequests(): Promise<void> {
  const view = activeEditor()?.view;
  const ctx = view && docOf(view);
  if (!ctx || ctx.language !== HTTP_LANGUAGE) return;
  if (ctx.virtual || ctx.readOnly) return cannotMove(tx("The file is read-only"));
  const { doc, selection } = view.state;
  const parsed = await parseRequests(doc.toString()).catch((e: unknown) => cannotMove(errorText(e)));
  if (!parsed || view.state.doc !== doc) return;
  const requests = movableRequests(doc.toString().split("\n"), parsed);
  if (!requests.length) return cannotMove(tx("The file has no requests"));
  const first = doc.lineAt(selection.main.from).number - 1;
  // Whole selected lines end at the start of the next one.
  const end = doc.lineAt(selection.main.to);
  const last = end.number - 1 - (!selection.main.empty && selection.main.to === end.from ? 1 : 0);
  useMoveRequestsDialog.setState({
    request: {
      seq: ++seq,
      view,
      doc: ctx.doc,
      text: doc,
      path: ctx.path,
      parsed,
      requests,
      selected: new Set(requests.filter((r) => r.first <= last && first < r.end).map((r) => r.first)),
    },
  });
}

export const MOVE_REQUESTS = "http.moveRequests";

/** ⌥↵ on a request: Move HTTP Requests…. */
export function moveRequestsExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== HTTP_LANGUAGE || ctx.virtual || ctx.readOnly) return [];
  return intentionProviders.of((view): ContributedIntention[] => {
    const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
    if (!requestBlockAtLine(view.state, line)) return [];
    return [{ id: MOVE_REQUESTS, label: "Move HTTP Requests…", icon: "file-http", run: startMoveRequests }];
  });
}

/** The folder the dialog's paths are relative to: the project of the request file. */
function rootFor(source: string): string {
  const project = useProject.getState().project;
  return projectFolder(project, source)?.root ?? project?.root ?? dirname(source);
}

/** The absolute path of the destination the user typed: relative to the project, or absolute. */
export function destinationPath(source: string, typed: string): string {
  const written = typed.trim().replace(/\\/g, "/");
  return normalize(isAbsolutePath(written) ? written : `${rootFor(source)}/${written}`).join("/");
}

/** `path` as the dialog for `source` shows it; `destinationPath` reads it back. */
export function shownPath(source: string, path: string): string {
  const root = rootFor(source);
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** Why the move can't be submitted yet, or null. */
export function moveProblem(source: string, typed: string, count: number): string | null {
  if (!count) return "Select the requests to move";
  if (!/[^\\/]\.(?:http|rest)$/i.test(typed.trim())) return "The destination must be a .http or .rest file";
  if (destinationPath(source, typed) === source) return "The destination is the file itself";
  return null;
}

/** The project's request files other than `source`, as the dialog shows them. */
export async function otherRequestFiles(source: string): Promise<string[]> {
  const found = await Promise.all([".http", ".rest"].map((q) => call(commands.findFiles(q, 10_000))));
  const paths = new Set(found.flat().map((m) => m.path));
  return [...paths]
    .filter((p) => /\.(?:http|rest)$/i.test(p) && p !== source)
    .map((p) => shownPath(source, p))
    .sort((a, b) => a.localeCompare(b));
}

/** The text of `path` as its editor or the disk has it; null when there is no such file. */
async function readTarget(path: string) {
  try {
    const info = await call(commands.docOpen(path));
    void call(commands.docClose(info.id)).catch(() => {});
    return info;
  } catch (e) {
    if (e instanceof IpcError && e.kind === "notFound") return null;
    throw e;
  }
}

export type MoveOutcome = { status: "done" } | { status: "stay"; error?: string };

const CHANGED = "The file changed; open the dialog again";

/** Confirms what the move breaks and applies it, as one undo step. */
export async function moveRequests(
  request: MoveRequestsRequest,
  blocks: readonly MovableRequest[],
  typed: string,
  /** The dialog closed: nothing is confirmed or applied any more. */
  signal: AbortSignal,
): Promise<MoveOutcome> {
  const { view, path, text } = request;
  const target = destinationPath(path, typed);
  try {
    if (view.state.doc !== text) return { status: "stay", error: CHANGED };
    await whenAllSynced();
    const found = await readTarget(target);
    if (found?.id === request.doc) return { status: "stay", error: "The destination is the file itself" };
    if (found?.readOnly) return { status: "stay", error: "The destination file is read-only" };
    const targetText = found?.text ?? "";
    let unreadable: string | null = null;
    const targetParsed = await parseRequests(targetText).catch((e: unknown) => {
      unreadable = errorText(e);
      return [];
    });
    const sourceText = text.toString();
    const included = templateFiles(path, sourceText.split("\n"), blocks);
    const templates = included.length ? await call(commands.fsReadTexts(included)) : [];
    const plan = planMove(
      { path, text: sourceText, parsed: request.parsed },
      blocks,
      { path: target, text: targetText, parsed: targetParsed },
      templates.filter((template) => template !== null),
    );
    if (unreadable) {
      const file = basename(target);
      plan.problems.unshift(tx`${file} has an error, so its requests cannot run: ${unreadable}`);
    }
    if (signal.aborted) return { status: "stay" };
    if (plan.problems.length) {
      const { button } = await ask({
        title: "Problems Detected",
        icon: "warning",
        body: plan.problems.join("\n"),
        signal,
        buttons: [
          { id: "continue", label: "Continue", primary: true },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (button !== "continue") return { status: "stay" };
    }
    await whenAllSynced();
    const now = await readTarget(target);
    if (signal.aborted) return { status: "stay" };
    if (view.state.doc !== text || now?.text !== found?.text) return { status: "stay", error: CHANGED };
    const edit: WorkspaceEdit = {
      files: [
        ...(found ? [] : [{ kind: "create" as const, path: target, overwrite: false }]),
        { kind: "edit", path: target, edits: plan.edits.target },
        { kind: "edit", path, edits: plan.edits.source },
      ],
    };
    await call(commands.applyWorkspaceEdit(edit));
    return { status: "done" };
  } catch (e) {
    return { status: "stay", error: errorText(e) };
  }
}
