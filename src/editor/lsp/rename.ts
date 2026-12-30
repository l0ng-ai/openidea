/**
 * Rename (⇧F6): `lsp_prepare_rename` → the name is edited in place with this
 * file's occurrences linked (`inplaceRename.ts`; ⇧F6 again opens the name
 * dialog) → `lsp_rename` → preview dialog when the edit spans several files
 * (or moves files) or may have missed usages, otherwise applied directly via
 * `apply_workspace_edit`.
 *
 * Dumb mode: when the server is not ready / failing, or answers nothing over
 * code with syntax errors, a *local* variable is renamed in place from the
 * syntax tree (definition + same-scope references, `{ x }` shorthands keep
 * their key). Anything else — members, types, top-level or cross-file
 * symbols — is left to the server. Ambiguous cases ask first.
 */
import type { EditorView } from "@codemirror/view";
import type { PythonMention } from "@/bindings";
import {
  commands,
  IpcError,
  isCancelled,
  isNoServer,
  nextRequestId,
  unavailableText,
  type Pos,
  type RequestId,
  type WorkspaceEdit,
} from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { whenAllSynced, whenSynced, type EditorDocContext } from "@/editor/api";
import { structure } from "@/editor/structure";
import { docOf, incompleteNote, isUnavailable, lspRequest, reportLspError } from "./lsp";
import { offsetToPos, rangeToOffsets } from "./positions";
import { showHint } from "./hint";
import {
  openPopup,
  updatePopup,
  useLspPopup,
  type LspPopup,
  type PreviewOccurrence,
  type RenameCheckErrorPreview,
} from "./popupStore";
import { needsPreview, summarizeWorkspaceEdit, withoutFiles } from "./workspaceEdit";
import { endInplaceRename, inplaceSession, startInplaceRename, type Span } from "./inplaceRename";
import { shortcutLabel } from "@/platform/keymap";
import {
  SYNTAX_NOTE,
  VALID_NAME,
  planLocalRename,
  renameChanges,
  renameRisks,
  type LocalRenamePlan,
} from "./syntaxFallback";
import { tx } from "@/platform/i18n";
import { synchronizeDocumentIndexes } from "@/workbench/contributions";
import { contributedRename, type ContributedRename } from "@/editor/refactorProviders";
import { searchInComments, searchInCommentsAvailable } from "./renameOptions";
import { TYPESCRIPT_LANGUAGES } from "./typescriptCommands";

async function applyEdit(view: EditorView, edit: WorkspaceEdit) {
  try {
    await whenAllSynced();
    await lspRequest(() => commands.applyWorkspaceEdit(edit));
  } catch (e) {
    reportLspError(view, e, true);
  }
}

async function prepareIndexes(view: EditorView, path: string): Promise<boolean> {
  const before = view.state.doc;
  try {
    await synchronizeDocumentIndexes(path, "refactor");
    return view.state.doc === before;
  } catch (e) {
    reportLspError(view, e, true);
    return false;
  }
}

async function hasSyntaxErrors(doc: number): Promise<boolean> {
  try {
    return (await structure.syntaxErrors(doc)).errors.length > 0;
  } catch {
    return false;
  }
}

// Older remote hosts do not expose rename policy. A current host enforces
// the same check in prepare-rename and before computing any workspace edit.
async function renamePolicy(doc: EditorDocContext, pos: Pos, name: string | null, wanted: () => boolean) {
  try {
    return await lspRequest(() => commands.lspRenamePolicy(doc.doc, pos, name), wanted);
  } catch (error) {
    if (isUnavailable(error) && name === null) return { applies: false, reason: null };
    throw error;
  }
}

const renamePreparations = new WeakMap<EditorView, object>();

export async function startRename(view: EditorView) {
  const doc = docOf(view);
  if (!doc) return;
  const preparation = {};
  renamePreparations.set(view, preparation);
  const before = view.state.doc;
  const current = () =>
    renamePreparations.get(view) === preparation && view.state.doc === before && docOf(view) === doc;
  // ⇧F6 while renaming in place: the dialog with more options, keeping what was typed.
  const session = inplaceSession(view.state);
  if (session) {
    const typed = endInplaceRename(view, "restore");
    if (typed !== null) session.dialog(typed);
    return;
  }
  if (doc.readOnly) {
    showHint(view, "The file is read-only");
    return;
  }
  await whenSynced(view);
  if (!current()) return;
  const head = view.state.selection.main.head;
  const pos = offsetToPos(view.state.doc, head);
  // Names the server doesn't connect (pytest fixtures): their provider renames them.
  const own = await contributedRename(view, head);
  if (!current()) return;
  if (own) {
    if (own.refused) return showHint(view, own.refused);
    const oldName = view.state.sliceDoc(own.from, own.to);
    openPopup({
      kind: "symbolRename",
      title: tx`Rename '${oldName}'`,
      initial: oldName,
      themeClasses: view.themeClasses,
      onSubmit: (newName) => void finishContributedRename(view, own, oldName, newName),
    });
    return;
  }
  if (!(await prepareIndexes(view, doc.path)) || !current()) return;
  let policy: { applies: boolean; reason: string | null } = { applies: false, reason: null };
  try {
    policy = await renamePolicy(doc, pos, null, current);
    if (!current()) return;
    if (policy.reason) return showHint(view, policy.reason);
  } catch (e) {
    if (current()) reportLspError(view, e, true);
    return;
  }
  let range;
  try {
    range = await lspRequest(() => commands.lspPrepareRename(doc.doc, pos));
    if (!current()) return;
  } catch (e) {
    if (!current()) return;
    if (isCancelled(e)) return;
    if (e instanceof IpcError && (e.kind === "outOfSync" || e.kind === "invalidInput")) {
      reportLspError(view, e, true);
      return;
    }
    if (!policy.applies && (await startSyntaxRename(view, doc, pos, e, current))) return;
    // No server covers this file (a plain text file): Shift+F6 renames the file, like IDEA.
    if (!policy.applies && isNoServer(e) && (await executeAction("project.rename"))) return;
    reportLspError(view, e, true);
    return;
  }
  if (!range) {
    // A normal "can't rename" is respected; over broken code the server may just have given up.
    if (
      !policy.applies &&
      (await hasSyntaxErrors(doc.doc)) &&
      current() &&
      (await startSyntaxRename(view, doc, pos, undefined, current))
    )
      return;
    if (!current()) return;
    showHint(view, "This element can't be renamed");
    return;
  }
  const { from, to } = rangeToOffsets(view.state.doc, range);
  const oldName = view.state.sliceDoc(from, to);
  const dialog = (initial: string) =>
    openPopup({
      kind: "symbolRename",
      title: tx`Rename '${oldName}'`,
      initial,
      themeClasses: view.themeClasses,
      commentsOption: searchInCommentsAvailable(doc.path),
      validate: policy.applies
        ? async (newName) => {
            if (!current()) return tx("The file changed; rename cancelled");
            const result = await renamePolicy(doc, pos, newName, current);
            return current() ? result.reason : tx("The file changed; rename cancelled");
          }
        : undefined,
      onSubmit: (newName) => {
        if (policy.applies && !current())
          return showHint(view, "The file changed; rename cancelled", { tone: "warning" });
        void finishRename(view, doc, pos, oldName, newName);
      },
    });
  if (policy.applies || from === to) {
    dialog(oldName);
    return;
  }
  // IDEA renames in place by default: occurrences in this file follow live.
  const state = view.state;
  const others = await linkedOccurrences(view, doc.doc, pos, { from, to }, oldName);
  if (view.state.doc !== state.doc || !current()) return;
  const keys = shortcutLabel("refactor.rename");
  startInplaceRename(view, {
    primary: { from, to },
    others,
    hint: keys ? tx`Press ${keys} to show dialog with more options` : "Rename in place: ↵ to finish, Esc to cancel",
    commit: (newName) => void commitInplace(view, doc, pos, oldName, newName),
    dialog,
  });
}

/** `name` with `[at, at + length)` replaced. */
export function spliceName(name: string, at: number, length: number, replacement: string): string {
  return name.slice(0, at) + replacement + name.slice(at + length);
}

/**
 * Replaces `part` of a declared name (a misspelt word of `checkpointer_pol`)
 * through Rename, so every reference follows. Falls back to the syntax-based
 * local rename; when neither can rename the symbol, says so and changes nothing
 * (a lone text replacement would break the references).
 */
export async function renameNamePart(view: EditorView, part: Span, replacement: string) {
  const doc = docOf(view);
  if (!doc) return;
  if (doc.readOnly) {
    showHint(view, "The file is read-only");
    return;
  }
  const word = view.state.sliceDoc(part.from, part.to);
  await whenSynced(view);
  if (view.state.sliceDoc(part.from, part.to) !== word) return;
  const pos = offsetToPos(view.state.doc, part.from);
  const refuse = (why: string) =>
    showHint(view, `Cannot rename safely: ${why}. '${word}' was left unchanged`, { tone: "warning" });
  const viaSyntax = async (): Promise<boolean> => {
    const before = view.state.doc;
    const current = () => view.state.doc === before && docOf(view) === doc;
    try {
      const policy = await renamePolicy(doc, pos, null, current);
      if (!current()) return true;
      if (policy.applies) {
        refuse(policy.reason ?? tx("the plugin rename target cannot be resolved"));
        return true;
      }
    } catch (error) {
      if (current()) reportLspError(view, error, true);
      return true;
    }
    const plan = await syntaxPlan(view, doc, pos);
    if (!plan) return false;
    const at = plan.occurrences
      .map((o) => rangeToOffsets(view.state.doc, o.range))
      .find((o) => o.from <= part.from && part.to <= o.to);
    if (!at) return false;
    await commitSyntaxRename(
      view,
      doc,
      plan,
      spliceName(plan.symbol.name, part.from - at.from, word.length, replacement),
    );
    return true;
  };
  if (!(await prepareIndexes(view, doc.path))) return;
  let range;
  try {
    range = await lspRequest(() => commands.lspPrepareRename(doc.doc, pos));
  } catch (e) {
    if (isCancelled(e)) return;
    if (e instanceof IpcError && (e.kind === "outOfSync" || e.kind === "invalidInput")) {
      reportLspError(view, e, true);
      return;
    }
    if (!(await viaSyntax())) refuse("no language server can rename this symbol");
    return;
  }
  if (!range) {
    if (!(await viaSyntax())) refuse("this element can't be renamed");
    return;
  }
  const { from, to } = rangeToOffsets(view.state.doc, range);
  if (from > part.from || part.to > to) {
    refuse("the word is not part of a renamable name");
    return;
  }
  const oldName = view.state.sliceDoc(from, to);
  await finishRename(view, doc, pos, oldName, spliceName(oldName, part.from - from, word.length, replacement));
}

/** This file's other occurrences of the symbol (document highlights with the same text). */
async function linkedOccurrences(
  view: EditorView,
  doc: number,
  pos: Pos,
  primary: Span,
  name: string,
): Promise<Span[]> {
  let highlights;
  try {
    highlights = await lspRequest(() => commands.lspDocumentHighlights(doc, pos));
  } catch {
    return [];
  }
  const text = view.state.doc;
  return linkedSpans(
    highlights.map((h) => rangeToOffsets(text, h.range)),
    primary,
    (s) => text.sliceString(s.from, s.to) === name,
  );
}

/** Occurrence spans other than `primary`, sorted, without overlaps, that `accept` keeps. */
export function linkedSpans(spans: readonly Span[], primary: Span, accept: (s: Span) => boolean): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    if (s.to > primary.from && s.from < primary.to) continue;
    if (s.from >= s.to || !accept(s)) continue;
    const last = out[out.length - 1];
    if (last && s.from < last.to) continue;
    out.push(s);
  }
  return out;
}

async function commitInplace(view: EditorView, doc: EditorDocContext, pos: Pos, oldName: string, newName: string) {
  if (!newName.trim() || newName === oldName) return;
  // The server renames from the original text, which the session just restored.
  await whenSynced(view);
  await finishRename(view, doc, pos, oldName, newName);
}

/** The rename waiting for the server's edit: a newer one replaces it. */
let renameRequest: RequestId | null = null;

async function finishRename(view: EditorView, doc: EditorDocContext, pos: Pos, oldName: string, newName: string) {
  if (!newName || newName === oldName) return;
  if (renameRequest !== null) void commands.cancelRequest(renameRequest).catch(() => {});
  const request = nextRequestId();
  renameRequest = request;
  let renamed;
  let edit: WorkspaceEdit;
  let preview;
  let mentions: PythonMention[] = [];
  const before = view.state.doc;
  try {
    await synchronizeDocumentIndexes(doc.path, "refactor");
    if (renameRequest !== request || view.state.doc !== before) return;
    renamed = await lspRequest(() => commands.lspRename(request, doc.doc, pos, newName));
    if (renameRequest !== request) return;
    ({ edit } = renamed);
    preview = !!renamed.preview;
    if (searchInCommentsAvailable(doc.path) && edit.files.length) {
      // A language server never renames a notebook's cells, so their identifiers are renamed here.
      edit = await lspRequest(() => commands.refactorPythonNotebookRename(request, oldName, newName, edit));
      if (renameRequest !== request) return;
      if (view.state.doc !== before) {
        showHint(view, "The file changed; rename cancelled", { tone: "warning" });
        return;
      }
    }
    if (searchInCommentsAvailable(doc.path) && searchInComments() && edit.files.length) {
      const server = edit;
      ({ edit, mentions } = await lspRequest(() =>
        commands.refactorPythonMentionEdits(request, oldName, newName, server),
      ));
      if (renameRequest !== request) return;
      if (view.state.doc !== before) {
        showHint(view, "The file changed; rename cancelled", { tone: "warning" });
        return;
      }
      // Text matches are guesses: never applied unseen.
      preview ||= mentions.length > 0;
    }
  } catch (e) {
    if (renameRequest !== request) return;
    reportLspError(view, e, true);
    return;
  } finally {
    if (renameRequest === request) renameRequest = null;
  }
  const { incomplete } = renamed;
  const note = incomplete && incompleteNote(incomplete, oldName);
  await presentRename(
    view,
    edit,
    oldName,
    newName,
    note || null,
    preview,
    async () => {
      if (!(await hasSyntaxErrors(doc.doc))) return false;
      const plan = await syntaxPlan(view, doc, pos);
      if (!plan || plan.symbol.name !== oldName) return false;
      await commitSyntaxRename(view, doc, plan, newName);
      return true;
    },
    mentions,
  );
}

async function finishContributedRename(view: EditorView, own: ContributedRename, oldName: string, newName: string) {
  if (!newName || newName === oldName) return;
  if (renameRequest !== null) void commands.cancelRequest(renameRequest).catch(() => {});
  const request = nextRequestId();
  renameRequest = request;
  let renamed;
  try {
    await whenAllSynced();
    renamed = await own.edit(newName, request);
    if (renameRequest !== request) return;
  } catch (e) {
    if (renameRequest !== request || isCancelled(e)) return;
    reportLspError(view, e, true);
    return;
  } finally {
    if (renameRequest === request) renameRequest = null;
  }
  await presentRename(view, renamed.edit, oldName, newName, renamed.note ?? null, false, async () => false);
}

/**
 * Applies a rename's edit, after a preview when it spans several files or may have missed
 * usages; `fallback` gets a chance when the edit changes nothing.
 */
async function presentRename(
  view: EditorView,
  edit: WorkspaceEdit,
  oldName: string,
  newName: string,
  note: string | null,
  preview: boolean,
  fallback: () => Promise<boolean>,
  mentions: PythonMention[] = [],
) {
  const summary = summarizeWorkspaceEdit(edit);
  if (!summary.files) {
    if (await fallback()) return;
    if (note) showHint(view, note, { tone: "warning" });
    else showHint(view, "Nothing to rename");
    return;
  }
  // An edit that may leave usages behind is never applied unseen.
  if (!preview && !note && !needsPreview(summary)) {
    await applyEdit(view, edit);
    return;
  }
  const context = docOf(view);
  const typescript = !!context && TYPESCRIPT_LANGUAGES.includes(context.language);
  const opened: RenamePreviewPopup = {
    kind: "preview",
    title: tx`Rename '${oldName}' to '${newName}'`,
    summary,
    renameThemeClasses: view.themeClasses,
    ...(note ? { warnings: [note] } : {}),
    confirmLabel: note ? "Rename Anyway" : "Do Refactor",
    ...(typescript ? { renameCheckPending: true } : {}),
    ...(mentions.length
      ? {
          textMatches: mentions.map((m) => ({
            path: m.path,
            line: m.range.start.line,
            text: m.line,
            from: m.range.start.col,
            to: m.range.end.col,
          })),
        }
      : {}),
    onConfirm: (excluded, excludedFiles) => {
      let chosen = edit;
      if (excludedFiles?.size) {
        // The file being renamed keeps its edit: excluding it would leave the declaration behind.
        const here = docOf(view)?.path;
        const dropped = new Set([...excludedFiles].filter((p) => p !== here));
        chosen = withoutFiles(chosen, dropped);
      }
      if (excluded?.size)
        chosen = withoutMatches(
          chosen,
          mentions.filter((_, i) => excluded.has(i)),
        );
      void applyEdit(view, chosen);
    },
  };
  openPopup(opened);
  if (context && typescript) checkRenameErrors(context, edit, opened);
}

type RenamePreviewPopup = Extract<LspPopup, { kind: "preview" }>;

/** Longest the preview waits for the TypeScript rename check. */
const RENAME_CHECK_TIMEOUT_MS = 3000;

/**
 * Checks whether a TypeScript rename would add errors, in tsserver's memory,
 * while the preview is open. The confirm button waits for the result, at most
 * three seconds; a failed or timed-out check still allows applying the rename.
 */
function checkRenameErrors(doc: EditorDocContext, edit: WorkspaceEdit, opened: RenamePreviewPopup) {
  const request = nextRequestId();
  let cancelled = false;
  let settled = false;
  const settle = (errors: RenameCheckErrorPreview[] | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (cancelled || useLspPopup.getState().popup !== opened) return;
    updatePopup(
      "preview",
      errors === null
        ? { renameCheckPending: false, renameCheckFailed: true }
        : errors.length
          ? {
              renameCheckPending: false,
              renameCheckFailed: false,
              renameErrors: errors,
              confirmLabel: "Rename Anyway",
            }
          : { renameCheckPending: false, renameCheckFailed: false, renameErrors: [] },
    );
  };
  opened.onClose = () => {
    if (settled) return;
    cancelled = true;
    settled = true;
    clearTimeout(timer);
    void commands.cancelRequest(request).catch(() => {});
  };
  const timer = setTimeout(() => {
    settle(null);
    void commands.cancelRequest(request).catch(() => {});
  }, RENAME_CHECK_TIMEOUT_MS);
  void lspRequest(
    () => commands.lspRenameCheck(request, doc.doc, edit),
    () => !cancelled && !settled,
  )
    .then((check) => settle(check.errors))
    .catch(() => settle(null));
}

/** `edit` without the replacements at `dropped`; its preconditions stay. */
function withoutMatches(edit: WorkspaceEdit, dropped: PythonMention[]): WorkspaceEdit {
  const key = (path: string, at: Pos) => `${path}:${at.line}:${at.col}`;
  const keys = new Set(dropped.map((m) => key(m.path, m.range.start)));
  const files = edit.files.flatMap<WorkspaceEdit["files"][number]>((f) => {
    if (f.kind !== "edit") return [f];
    const edits = f.edits.filter((e) => !keys.has(key(f.path, e.range.start)));
    return edits.length ? [{ ...f, edits }] : [];
  });
  return { ...edit, files };
}

// ---------------------------------------------------------------------------
// Syntax-based local rename

/** The local rename plan at `pos`, or null when the element is not a local the fallback may rename. */
async function syntaxPlan(view: EditorView, doc: EditorDocContext, pos: Pos): Promise<LocalRenamePlan | null> {
  try {
    await whenSynced(view);
    const result = await planLocalRename(doc, pos);
    return result.kind === "plan" ? result.plan : null;
  } catch (e) {
    if (!isCancelled(e)) console.debug("[syntax] rename fallback", e);
    return null;
  }
}

/** Opens the rename popup for a syntax-based local rename. False when the fallback can't help. */
async function startSyntaxRename(
  view: EditorView,
  doc: EditorDocContext,
  pos: Pos,
  cause: unknown,
  current: () => boolean,
): Promise<boolean> {
  let result;
  try {
    await whenSynced(view);
    result = await planLocalRename(doc, pos);
  } catch (e) {
    if (!current()) return true;
    if (!isCancelled(e)) console.debug("[syntax] rename fallback", e);
    return false;
  }
  if (!current()) return true;
  if (result.kind === "unsupported") return false;
  if (result.kind === "refused") {
    const reason = isUnavailable(cause) ? unavailableText(cause) : cause instanceof Error ? cause.message : null;
    showHint(view, reason ? `${reason}. ${result.message}` : result.message);
    return true;
  }
  const { plan } = result;
  openPopup({
    kind: "symbolRename",
    title: tx`Rename '${plan.symbol.name}'`,
    initial: plan.symbol.name,
    note: `${SYNTAX_NOTE}: local occurrences only`,
    themeClasses: view.themeClasses,
    onSubmit: (newName) => void commitSyntaxRename(view, doc, plan, newName),
  });
  return true;
}

/** Applies a local rename in place, asking first when the syntax answer is not certain. */
export async function commitSyntaxRename(
  view: EditorView,
  doc: EditorDocContext,
  plan: LocalRenamePlan,
  newName: string,
) {
  const oldName = plan.symbol.name;
  if (!newName || newName === oldName) return;
  if (VALID_NAME.test(oldName) && !VALID_NAME.test(newName)) {
    showHint(view, `'${newName}' is not a valid identifier`, { tone: "error" });
    return;
  }
  const state = view.state;
  let risks: string[];
  try {
    risks = await renameRisks(doc.doc, plan, newName);
  } catch (e) {
    if (isCancelled(e)) return;
    risks = ["The name could not be checked for clashes."];
  }
  const apply = () => {
    if (view.state.doc !== state.doc) {
      showHint(view, "The file changed; rename cancelled", { tone: "warning" });
      return;
    }
    const changes = renameChanges(view.state.doc, plan, newName);
    if (!changes) {
      showHint(view, "The file changed; rename cancelled", { tone: "warning" });
      return;
    }
    view.dispatch({ changes, userEvent: "rename", scrollIntoView: true });
    showHint(view, `${SYNTAX_NOTE}: renamed ${changes.length} ${changes.length === 1 ? "occurrence" : "occurrences"}`, {
      timeout: 2500,
    });
  };
  if (!risks.length) {
    apply();
    return;
  }
  const occurrences: PreviewOccurrence[] = plan.occurrences.map((o) => {
    const { from, to } = rangeToOffsets(state.doc, o.range);
    const line = state.doc.lineAt(from);
    return { line: line.number - 1, text: line.text, from: from - line.from, to: Math.min(to, line.to) - line.from };
  });
  openPopup({
    kind: "preview",
    title: tx`Rename '${oldName}' to '${newName}'`,
    summary: {
      files: 1,
      occurrences: occurrences.length,
      hasFileOperations: false,
      entries: [{ path: doc.path, edits: occurrences.length }],
    },
    warnings: [...risks, `${SYNTAX_NOTE}. Only the occurrences below will be renamed.`],
    occurrences,
    renameThemeClasses: view.themeClasses,
    confirmLabel: "Rename Anyway",
    onConfirm: apply,
  });
}
