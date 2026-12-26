/**
 * Change Signature (⌘F6) for Java: jdtls reads the method at the caret, the dialog
 * (`ChangeSignatureDialog.tsx`) edits its visibility, return type, name and parameters, and
 * jdtls checks the new signature and computes the edit for the method, its overrides and
 * every call. Problems are confirmed like IDEA's "Problems Detected".
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { create } from "zustand";
import type {
  Location,
  MethodSignature,
  Pos,
  Renamed,
  ServerRefactored,
  SignatureParameter,
  WorkspaceEdit,
} from "@/bindings";
import { activeEditor, editorsFor, whenAllSynced, whenSynced, type EditorDocContext } from "@/editor/api";
import { docOf, isUnavailable, lspRequest, reportLspError } from "@/editor/lsp/lsp";
import { offsetToPos, rangeToOffsets } from "@/editor/lsp/positions";
import { KEYWORD_MODIFIERS } from "@/editor/lsp/semantic/java/missortedModifiers";
import { CLASS_BODIES } from "@/editor/lsp/semantic/java/reassigned";
import { showHint } from "@/editor/lsp/hint";
import { openPopup } from "@/editor/lsp/popupStore";
import { summarizeWorkspaceEdit } from "@/editor/lsp/workspaceEdit";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { IpcError, commands, isCancelled, nextRequestId, unavailableText } from "@/platform/ipc";
import { editorService } from "@/workbench/contributions";
import { ask } from "@/workbench/messages";
import { cannotPerform } from "./catalog";
import {
  goDeclarationAtCaret,
  goNewSignature,
  isGoIdentifier,
  parseGoDeclarationHeader,
  type GoDeclarationHeader,
} from "./goSignature";

/** Languages that change signatures through the dialog: Java through jdtls, Python through rope, Go through gopls. */
export const SIGNATURE_LANGUAGES = new Set(["go", "java", "python"]);

/** IDEA's visibility choices; jdtls spells package-private as the empty string. */
export const VISIBILITIES = ["public", "protected", "", "private"] as const;

/** A parameter row; `key` keeps React rows stable while they move. */
export interface ParameterRow extends SignatureParameter {
  key: number;
}

let rowKeys = 0;
export const parameterRow = (p: SignatureParameter): ParameterRow => ({
  ...p,
  key: ++rowKeys,
});
/** IDEA's new parameter: an empty type and name, `null` passed at existing calls. */
export const newParameter = (): ParameterRow =>
  parameterRow({ type: "", name: "", defaultValue: "", originalIndex: -1 });

/** Formats the declaration for the dialog's preview. */
export function signatureText(
  sig: {
    modifier: string;
    returnType: string;
    methodName: string;
    parameters: readonly SignatureParameter[];
    exceptions?: readonly { type: string }[];
    isConstructor?: boolean;
  },
  language = "java",
): string {
  if (language === "python") {
    // As written: annotations stay, and an annotated default gets spaces around `=`.
    const params = sig.parameters.map((p) => {
      const value = p.defaultValue.trim();
      const name = p.type ? `${p.name}: ${p.type}` : p.name;
      return value ? `${name}${p.type ? " = " : "="}${value}` : name;
    });
    const args = params.length > 2 ? `\n    ${params.join(",\n    ")}\n` : params.join(", ");
    return `def ${sig.methodName}(${args})${sig.returnType ? ` -> ${sig.returnType}` : ""}`;
  }
  if (language === "go") {
    const params = sig.parameters.map((p) => `${p.name} ${p.type}`.trim()).join(", ");
    return `func ${sig.methodName}(${params})${sig.returnType ? ` ${sig.returnType}` : ""}`;
  }
  return javaSignatureText(sig);
}

function javaSignatureText(sig: {
  modifier: string;
  returnType: string;
  methodName: string;
  parameters: readonly SignatureParameter[];
  exceptions?: readonly { type: string }[];
  isConstructor?: boolean;
}): string {
  const params = sig.parameters.map((p) => `${p.type} ${p.name}`.trim());
  const args = params.length > 1 ? `\n    ${params.join(",\n    ")}\n` : (params[0] ?? "");
  const ret = sig.isConstructor ? "" : sig.returnType;
  const head = [sig.modifier, ret, `${sig.methodName}(${args})`].filter(Boolean).join(" ");
  const throws = sig.exceptions?.length ? ` throws ${sig.exceptions.map((e) => e.type).join(", ")}` : "";
  return head + throws;
}

const JAVA_METHODS = new Set(["MethodDeclaration", "ConstructorDeclaration"]);

/**
 * The modifier keywords, in source order, of the Java method or constructor containing `pos`; null when
 * there is none or it isn't the one the language server described in `info`.
 */
export function javaModifiers(
  state: EditorState,
  pos: number,
  info: Pick<MethodSignature, "methodName" | "modifier">,
): string[] | null {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 4000), 50) ?? syntaxTree(state);
  let node: SyntaxNode | null = tree.resolveInner(pos, 1);
  // Between two members the caret is in neither, nor in a method around their class.
  while (node && !JAVA_METHODS.has(node.name)) node = CLASS_BODIES.has(node.name) ? null : node.parent;
  const name = node?.getChild("Definition");
  if (!node || !name || state.sliceDoc(name.from, name.to) !== info.methodName) return null;
  const keywords: string[] = [];
  for (let child = node.getChild("Modifiers")?.firstChild; child; child = child.nextSibling)
    if (KEYWORD_MODIFIERS.has(child.name)) keywords.push(child.name);
  const visibility = VISIBILITIES.find((v) => v && keywords.includes(v)) ?? "";
  const implicit = !visibility && info.modifier === "public" && node.parent?.name === "InterfaceBody";
  return visibility === info.modifier || implicit ? keywords : null;
}

/**
 * `keywords` with the visibility `from` changed to `to`. IDEA's preview leaves the new visibility out
 * when an interface method is public without the keyword; this shows it, as the edit writes it.
 */
export function modifiersText(keywords: readonly string[], from: string, to: string): string {
  if (from === to) return keywords.join(" ");
  const changed = keywords.includes(from) ? keywords.map((k) => (k === from ? to : k)) : [to, ...keywords];
  return changed.filter(Boolean).join(" ");
}

/** A Java identifier: letters of any script, `$` and `_`, then digits and combining marks too. */
export const JAVA_NAME = /^[\p{L}\p{Nl}\p{Sc}\p{Pc}][\p{L}\p{Nl}\p{Sc}\p{Pc}\p{Nd}\p{Mn}\p{Mc}]*$/u;

/** A Python name: letters, digits and `_`, not starting with a digit, and not a keyword. */
const PYTHON_NAME = /^[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Nd}\p{Mn}\p{Mc}\p{Pc}]*$/u;
export const PYTHON_KEYWORDS = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
    " ",
  ),
);
const pythonName = (name: string) => PYTHON_NAME.test(name) && !PYTHON_KEYWORDS.has(name);

/** Python's own checks; rope refuses the rest (a parameter order Python rejects, for one). */
function pythonSignatureProblem(sig: MethodSignature): string | null {
  if (!pythonName(sig.methodName)) return "Function name is not a valid identifier";
  const seen = new Set<string>();
  for (const p of sig.parameters) {
    if (p.name === "*" || p.name === "/") continue;
    const bare = p.name.replace(/^\*{1,2}/, "");
    if (!pythonName(bare)) return "Parameter name is not a valid identifier";
    if (seen.has(bare)) return "Duplicate parameter name";
    seen.add(bare);
    const star = p.name.startsWith("*");
    if (p.originalIndex < 0 && !star && !p.defaultValue.trim())
      return "Default value is not specified for a new parameter";
  }
  return null;
}

/** Go's own checks; gopls refuses the rest (adding parameters or changing types, for one). */
function goSignatureProblem(sig: MethodSignature): string | null {
  if (!isGoIdentifier(sig.methodName)) return "Function name is not a valid identifier";
  const seen = new Set<string>();
  for (const p of sig.parameters) {
    if (!p.type.trim()) return "Parameter type is not specified";
    if (!isGoIdentifier(p.name)) return "Parameter name is not a valid identifier";
    if (seen.has(p.name)) return "Duplicate parameter name";
    seen.add(p.name);
    if (p.originalIndex < 0) return "Adding parameters is not supported for Go";
  }
  return null;
}

/** Why the edited signature can't be submitted yet, or null. */
export function signatureProblem(sig: MethodSignature, language = "java"): string | null {
  if (language === "python") return pythonSignatureProblem(sig);
  if (language === "go") return goSignatureProblem(sig);
  if (!JAVA_NAME.test(sig.methodName)) return "Method name is not a valid identifier";
  if (!sig.isConstructor && !sig.returnType.trim()) return "Return type is not specified";
  const seen = new Set<string>();
  for (const p of sig.parameters) {
    if (!p.type.trim()) return "Parameter type is not specified";
    if (!JAVA_NAME.test(p.name)) return "Parameter name is not a valid identifier";
    if (seen.has(p.name)) return "Duplicate parameter name";
    seen.add(p.name);
    if (p.originalIndex < 0 && !p.defaultValue.trim()) return "Default value is not specified for a new parameter";
  }
  return null;
}

/** Whether `sig` differs from the method's current signature. */
export function signatureChanged(original: MethodSignature, sig: MethodSignature): boolean {
  const same = (a: SignatureParameter, b: SignatureParameter) =>
    a.type === b.type && a.name === b.name && a.originalIndex === b.originalIndex && a.defaultValue === b.defaultValue;
  return (
    original.modifier !== sig.modifier ||
    original.returnType !== sig.returnType ||
    original.methodName !== sig.methodName ||
    original.parameters.length !== sig.parameters.length ||
    original.parameters.some((p, i) => !same(p, sig.parameters[i]!))
  );
}

export interface SignatureRequest {
  seq: number;
  language: string;
  view: EditorView;
  doc: number;
  pos: Pos;
  /** The document `pos` refers to. */
  text: Text;
  info: MethodSignature;
  /** The declaration's modifier keywords; the language server reports only its visibility. */
  modifiers: readonly string[];
}

export const useSignatureDialog = create<{ request: SignatureRequest | null }>(() => ({ request: null }));
let seq = 0;
let running: AbortController | null = null;

function errorText(e: unknown): string {
  if (isUnavailable(e)) return unavailableText(e, "No language server available");
  return e instanceof Error ? e.message : String(e);
}

interface GoSignatureTarget {
  view: EditorView;
  ctx: EditorDocContext;
  text: Text;
  /** Position of the `func` keyword, where gopls expects the signature rename. */
  funcPos: Pos;
  header: GoDeclarationHeader;
}

async function editorAtPath(
  path: string,
  signal: AbortSignal,
  deadline = Date.now() + 3000,
): Promise<EditorView | null> {
  if (signal.aborted) return null;
  const active = activeEditor();
  if (active?.ctx.path === path && docOf(active.view)) return active.view;
  const found = editorsFor(path).find((e) => docOf(e.view));
  if (found) return found.view;
  if (Date.now() > deadline) return null;
  await new Promise((r) => setTimeout(r, 50));
  return editorAtPath(path, signal, deadline);
}

async function resolveGoFunction(view: EditorView, run: AbortController): Promise<GoSignatureTarget | null> {
  const ctx = docOf(view);
  if (!ctx) return null;
  const doc = view.state.doc;
  const head = view.state.selection.main.head;
  let declView = view;
  let declCtx = ctx;
  let declText = doc;
  const failCaret = () =>
    showHint(
      declView,
      cannotPerform(tx("Caret should be positioned at the name of the function or method to be refactored")),
    );
  let funcOffset = goDeclarationAtCaret(doc.toString(), head);
  if (funcOffset === null) {
    const pos = offsetToPos(doc, head);
    let locations: Location[];
    try {
      locations = await lspRequest(() => commands.lspGoto(ctx.doc, pos, "definition", true));
    } catch (e) {
      if (isCancelled(e) || run.signal.aborted) return null;
      showHint(view, cannotPerform(errorText(e)));
      return null;
    }
    if (run.signal.aborted) return null;
    const loc =
      locations.find((l) => l.uri == null && l.path.toLowerCase().endsWith(".go")) ??
      locations.find((l) => l.uri == null);
    if (!loc) {
      failCaret();
      return null;
    }
    if (loc.path === ctx.path) {
      funcOffset = goDeclarationAtCaret(doc.toString(), rangeToOffsets(doc, loc.range).from);
    } else {
      try {
        await editorService().openFile(loc.path, {
          selection: { line: loc.range.start.line, col: loc.range.start.col },
          focus: true,
        });
      } catch (e) {
        showHint(view, cannotPerform(e instanceof Error ? e.message : String(e)));
        return null;
      }
      if (run.signal.aborted) return null;
      const opened = await editorAtPath(loc.path, run.signal);
      const openedCtx = opened ? docOf(opened) : null;
      if (!opened || !openedCtx) {
        showHint(view, cannotPerform(tx("The file could not be opened for navigation")));
        return null;
      }
      declView = opened;
      declCtx = openedCtx;
      declText = opened.state.doc;
      funcOffset = goDeclarationAtCaret(declText.toString(), rangeToOffsets(declText, loc.range).from);
    }
  }
  if (funcOffset === null) {
    failCaret();
    return null;
  }
  const header = parseGoDeclarationHeader(declText.toString(), funcOffset);
  if (!header) {
    failCaret();
    return null;
  }
  const funcPos = offsetToPos(declText, funcOffset);
  let prepared: { start: Pos; end: Pos } | null;
  try {
    prepared = await lspRequest(() => commands.lspPrepareRename(declCtx.doc, funcPos));
  } catch (e) {
    if (isCancelled(e) || run.signal.aborted) return null;
    const message = errorText(e);
    if (isUnavailable(e)) {
      showHint(view, cannotPerform(message));
      return null;
    }
    if (/identifier|rename/i.test(message)) {
      showHint(declView, cannotPerform(tx("Change Signature for Go requires gopls 0.17 or later")));
    } else {
      showHint(declView, cannotPerform(message));
    }
    return null;
  }
  if (run.signal.aborted) return null;
  const preparedRange = prepared ? rangeToOffsets(declText, prepared) : null;
  if (!preparedRange || declText.sliceString(preparedRange.from, preparedRange.to) !== "func") {
    showHint(declView, cannotPerform(tx("Change Signature for Go requires gopls 0.17 or later")));
    return null;
  }
  if (declView.state.doc !== declText) return null;
  return { view: declView, ctx: declCtx, text: declText, funcPos, header };
}

/** Change Signature for Go: gopls rewrites the declaration and calls from a rename on `func`. */
async function startGoChangeSignature(view: EditorView, run: AbortController): Promise<void> {
  try {
    await whenSynced(view);
    if (run.signal.aborted) return;
    const target = await resolveGoFunction(view, run);
    if (!target || run.signal.aborted) return;
    useSignatureDialog.setState({
      request: {
        seq: ++seq,
        language: "go",
        view: target.view,
        doc: target.ctx.doc,
        pos: target.funcPos,
        text: target.text,
        info: {
          methodIdentifier: "",
          modifier: "",
          returnType: target.header.returnType,
          methodName: target.header.name,
          parameters: target.header.parameters,
          exceptions: [],
          isConstructor: false,
          delegateSupported: false,
        },
        modifiers: [],
      },
    });
  } catch (e) {
    if (isCancelled(e) || run.signal.aborted) return;
    showHint(view, cannotPerform(errorText(e)));
  }
}

/** Change Signature…: reads the method at the caret, then opens the dialog. */
export async function startChangeSignature(view: EditorView): Promise<void> {
  const ctx = docOf(view);
  if (!ctx) return;
  if (ctx.readOnly) {
    showHint(view, cannotPerform("The file is read-only"));
    return;
  }
  running?.abort();
  const run = (running = new AbortController());
  if (ctx.language === "go") {
    try {
      await startGoChangeSignature(view, run);
    } finally {
      if (running === run) running = null;
    }
    return;
  }
  await whenSynced(view);
  const state = view.state;
  const pos = offsetToPos(state.doc, state.selection.main.head);
  const request = nextRequestId();
  const abort = () => void commands.cancelRequest(request);
  run.signal.addEventListener("abort", abort);
  try {
    const info = await lspRequest(() => commands.lspSignatureInfo(request, ctx.doc, pos));
    if (run.signal.aborted || view.state.doc !== state.doc) return;
    useSignatureDialog.setState({
      request: {
        seq: ++seq,
        language: ctx.language,
        view,
        doc: ctx.doc,
        pos,
        text: state.doc,
        info,
        modifiers:
          (ctx.language === "java" ? javaModifiers(state, state.selection.main.head, info) : null) ??
          [info.modifier].filter(Boolean),
      },
    });
  } catch (e) {
    if (isCancelled(e) || run.signal.aborted) return;
    // Python needs rope, which the pylsp-rope environment has: offer to install it.
    if (e instanceof IpcError && e.data?.type === "tool" && e.data.missing) {
      void executeAction("tools.promptInstall", { name: e.data.tool, refactoring: "Change Signature" });
    }
    showHint(view, cannotPerform(errorText(e)));
  } finally {
    run.signal.removeEventListener("abort", abort);
    if (running === run) running = null;
  }
}

export async function applyEdit(view: EditorView, edit: WorkspaceEdit, signal?: AbortSignal) {
  try {
    await whenAllSynced();
    // The dialog closed while the editors were syncing: nothing is applied.
    if (signal?.aborted) return;
    await lspRequest(
      () => commands.applyWorkspaceEdit(edit),
      () => !signal?.aborted,
    );
  } catch (e) {
    reportLspError(view, e, true);
  }
}

/**
 * Sends `send(id, wanted)` with a fresh request id that `signal` cancels. `wanted` goes to
 * `lspRequest`, which syncs editors first: a dialog closed meanwhile never sends the request.
 */
export async function cancellable<T>(
  signal: AbortSignal | undefined,
  send: (id: number, wanted: () => boolean) => Promise<T>,
): Promise<T> {
  // Closed before the request went out: it never does (a cancel can't reach an unsent request).
  if (signal?.aborted) throw new IpcError({ kind: "cancelled", message: "Cancelled" });
  const id = nextRequestId();
  const abort = () => void commands.cancelRequest(id);
  signal?.addEventListener("abort", abort);
  try {
    return await send(id, () => !signal?.aborted);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export async function confirmProblems(messages: readonly string[]): Promise<boolean> {
  const { button } = await ask({
    title: "Problems Detected",
    icon: "warning",
    body: messages.join("\n"),
    buttons: [
      { id: "continue", label: "Continue", primary: true },
      { id: "cancel", label: "Cancel" },
    ],
  });
  return button === "continue";
}

export type SignatureOutcome = { status: "done" } | { status: "stay"; error?: string };

async function changeGoSignature(
  request: SignatureRequest,
  signature: MethodSignature,
  preview: boolean,
  signal?: AbortSignal,
): Promise<SignatureOutcome> {
  const { view } = request;
  if (view.state.doc !== request.text) return { status: "stay", error: "The file changed; open the dialog again" };
  const newSignature = goNewSignature(signature.parameters, signature.returnType);
  let renamed: Renamed;
  try {
    await whenSynced(view);
    if (signal?.aborted) return { status: "stay" };
    renamed = await cancellable(signal, (id, wanted) =>
      lspRequest(() => commands.lspRename(id, request.doc, request.pos, newSignature), wanted),
    );
  } catch (e) {
    if (isCancelled(e) || signal?.aborted) return { status: "stay" };
    return { status: "stay", error: errorText(e) };
  }
  if (signal?.aborted) return { status: "stay" };
  const edit = renamed.edit;
  const summary = summarizeWorkspaceEdit(edit);
  if (!summary.files) return { status: "stay", error: "Nothing to change" };
  if (preview) {
    openPopup({
      kind: "preview",
      title: tx`Change Signature of '${request.info.methodName}'`,
      summary,
      confirmLabel: "Do Refactor",
      onConfirm: () => void applyEdit(view, edit),
    });
  } else {
    await applyEdit(view, edit, signal);
  }
  return { status: "done" };
}

/** Checks the new signature, confirms its problems and applies the edit, or previews it with `preview`. */
export async function changeSignature(
  request: SignatureRequest,
  signature: MethodSignature,
  delegate: boolean,
  preview: boolean,
  /** The dialog closed: nothing is confirmed, previewed or applied any more. */
  signal?: AbortSignal,
): Promise<SignatureOutcome> {
  if (request.language === "go") return changeGoSignature(request, signature, preview, signal);
  const { view } = request;
  if (view.state.doc !== request.text) return { status: "stay", error: "The file changed; open the dialog again" };
  let confirmation: string | null = null;
  let changed: ServerRefactored;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- sync before each confirmation round
      await whenSynced(view);
      const token: string | null = confirmation;
      // oxlint-disable-next-line no-await-in-loop -- request carries the previous confirmation
      changed = await cancellable(signal, (id, wanted) =>
        lspRequest(() => commands.lspChangeSignature(id, request.doc, request.pos, signature, delegate, token), wanted),
      );
      if (signal?.aborted) return { status: "stay" };
      const fatal = changed.problems.find(
        (p) => p.severity === "fatal" || (p.severity === "error" && !changed.confirmation),
      );
      if (fatal || (!changed.edit && !changed.confirmation))
        return { status: "stay", error: fatal?.message ?? "Nothing to change" };
      if (changed.confirmation) {
        // oxlint-disable-next-line no-await-in-loop -- the confirmation gates the next request
        if (!(await confirmProblems(changed.problems.map((p) => p.message))) || signal?.aborted)
          return { status: "stay" };
        confirmation = changed.confirmation;
        continue;
      }
      // java-analyzer returns warnings together with the edit: confirm once, then apply it.
      if (changed.problems.some((p) => p.severity === "warning")) {
        // oxlint-disable-next-line no-await-in-loop -- the confirmation gates applying the edit
        if (!(await confirmProblems(changed.problems.map((p) => p.message))) || signal?.aborted)
          return { status: "stay" };
      }
      break;
    }
  } catch (e) {
    if (isCancelled(e) || signal?.aborted) return { status: "stay" };
    return { status: "stay", error: errorText(e) };
  }
  const edit = changed.edit!;
  const summary = summarizeWorkspaceEdit(edit);
  if (!summary.files) return { status: "stay", error: "Nothing to change" };
  if (preview) {
    openPopup({
      kind: "preview",
      title: tx`Change Signature of '${request.info.methodName}'`,
      summary,
      confirmLabel: "Do Refactor",
      onConfirm: () => void applyEdit(view, edit),
    });
  } else {
    await applyEdit(view, edit, signal);
  }
  return { status: "done" };
}
