/**
 * AI inline prompting, as in IntelliJ: the trigger opens a prompt bar above the
 * caret line; Enter sends the prompt with the surrounding code to a model, and
 * the reply is inserted at the caret (or over the selection) as a highlighted
 * preview. Enter accepts it, Escape restores what was there. The bar closes on
 * Escape, on an edit in the editor, or when the editor loses focus.
 */
import { EditorSelection, StateEffect, StateField, type ChangeSet, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, showTooltip, type ViewUpdate } from "@codemirror/view";
import { executeAction, registerActions, type Action } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { editorPrefs } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { iconNode, spinnerNode } from "@/ui/iconNode";
import { activeEditor, focusedCellEditor } from "@/editor/api";
import { docOf } from "./lsp";
import { hideHint, showHint } from "./hint";
import { buildInlinePrompt, contextWindow, extractGeneratedCode, resolveInlinePromptModel } from "./inlinePromptModel";

export const PREVIEW_CONTEXT_KEY = "inlinePromptPreviewVisible";

/** The prompt bar above the caret line. */
export interface PromptSession {
  /** Range the generated code will replace (empty at the caret). */
  from: number;
  to: number;
  /** Start of the line the bar is anchored above. */
  anchor: number;
  phase: "editing" | "generating";
  /** Identifies this session; a late reply for a superseded session is ignored. */
  id: number;
}

/** Generated code already in the document, awaiting accept or reject. */
export interface Preview {
  from: number;
  to: number;
  /** What was in `[from, to)` before the preview was inserted. */
  original: string;
}

const openPrompt = StateEffect.define<PromptSession>();
const setPromptPhase = StateEffect.define<"generating">();
const closePrompt = StateEffect.define<null>();
const showPreview = StateEffect.define<Preview>();
const clearPreview = StateEffect.define<null>();

let nextSessionId = 0;

function enabledFor(language: string): boolean {
  const p = editorPrefs().inlinePrompt;
  return p.enabled && !p.disabledLanguages.includes(language);
}

export const promptField = StateField.define<PromptSession | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(openPrompt)) return e.value;
      if (e.is(closePrompt)) return null;
      if (e.is(setPromptPhase) && value) return { ...value, phase: "generating" };
    }
    // An edit or a caret move abandons the prompt; the bar belongs to the selection it opened at.
    if (value && (tr.docChanged || tr.selection)) return null;
    return value;
  },
});

const previewMark = Decoration.mark({ class: "cm-inline-prompt-preview" });

function mapRange(r: Preview, changes: ChangeSet): Preview {
  // `to` maps with assoc -1: text typed at the preview's end stays outside it,
  // so rejecting the preview does not delete what the user typed there.
  return { ...r, from: changes.mapPos(r.from, -1), to: Math.max(changes.mapPos(r.to, -1), changes.mapPos(r.from, -1)) };
}

/** The edit overlaps the preview's interior (an insertion at either edge is outside it). */
function editsInside(r: Preview, changes: ChangeSet): boolean {
  let inside = false;
  changes.iterChanges((fromA, toA) => {
    if (!inside && fromA < r.to && toA > r.from) inside = true;
  });
  return inside;
}

export const previewField = StateField.define<Preview | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(showPreview)) return e.value;
      if (e.is(clearPreview)) return null;
    }
    if (!value || !tr.docChanged) return value;
    // Editing inside the preview accepts it: the user is taking over the
    // generated text, so it is no longer a proposal to reject.
    if (editsInside(value, tr.changes)) return null;
    return mapRange(value, tr.changes);
  },
  provide: (f) => [
    EditorView.decorations.from(f, (p) =>
      p && p.from < p.to ? Decoration.set([previewMark.range(p.from, p.to)]) : Decoration.none,
    ),
  ],
});

function promptDom(view: EditorView, s: PromptSession): { dom: HTMLElement } {
  const dom = document.createElement("div");
  dom.className = "cm-inline-prompt";
  if (s.phase === "generating") {
    dom.append(spinnerNode(14, "cm-inline-prompt-spinner"));
    const label = document.createElement("span");
    label.textContent = tx("Generating…");
    dom.append(label);
    return { dom };
  }
  dom.append(iconNode("diff-magic", 14));
  const input = document.createElement("textarea");
  input.className = "cm-inline-prompt-input";
  input.rows = 1;
  input.placeholder = s.to > s.from ? tx("Rewrite the selection with AI…") : tx("Ask AI to write code…");
  input.setAttribute("aria-label", tx("Inline prompt"));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancelPrompt(view);
    } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      const text = input.value.trim();
      if (text) void submitPrompt(view, s, text);
    }
  });
  input.addEventListener("input", () => {
    input.rows = Math.min(5, Math.max(1, input.value.split("\n").length));
  });
  const hint = document.createElement("span");
  hint.className = "cm-inline-prompt-hint";
  hint.textContent = tx("Enter to generate · Esc to cancel");
  dom.append(input, hint);
  queueMicrotask(() => input.focus());
  return { dom };
}

function previewDom(view: EditorView): { dom: HTMLElement } {
  const dom = document.createElement("div");
  dom.className = "cm-inline-prompt-toolbar";
  dom.setAttribute("role", "toolbar");
  dom.setAttribute("aria-label", tx("Inline prompting result"));
  const accept = document.createElement("button");
  accept.type = "button";
  accept.className = "cm-inline-prompt-accept";
  accept.textContent = tx("Accept");
  accept.setAttribute("aria-label", tx("Accept inline prompting result (Enter)"));
  accept.addEventListener("click", () => acceptPreview(view));
  const reject = document.createElement("button");
  reject.type = "button";
  reject.className = "cm-inline-prompt-reject";
  reject.textContent = tx("Reject");
  reject.setAttribute("aria-label", tx("Reject inline prompting result (Esc)"));
  reject.addEventListener("click", () => rejectPreview(view));
  dom.append(accept, reject);
  return { dom };
}

// `showTooltip.from` is typed over `Tooltip`; build the providers separately so
// the prompt bar and the preview toolbar share one field each.
const promptTooltip = showTooltip.from(promptField, (s) =>
  s
    ? {
        pos: s.anchor,
        above: true,
        strictSide: false,
        create: (view) => promptDom(view, s),
      }
    : null,
);

const previewTooltip = showTooltip.from(previewField, (p) =>
  p
    ? {
        pos: p.from,
        above: true,
        strictSide: false,
        create: (view) => previewDom(view),
      }
    : null,
);

const inlinePromptPlugin = ViewPlugin.fromClass(
  class {
    constructor(private view: EditorView) {}
    update(u: ViewUpdate) {
      // Dispatching from inside update crashes CodeMirror; defer like inlineCompletion.
      if (u.focusChanged && !u.view.hasFocus && u.state.field(promptField))
        queueMicrotask(() => {
          if (this.view.dom.isConnected && !this.view.hasFocus) cancelPrompt(this.view);
        });
      if (u.focusChanged || u.docChanged || u.startState.field(previewField) !== u.state.field(previewField))
        setContext(PREVIEW_CONTEXT_KEY, u.view.hasFocus && !!u.state.field(previewField));
    }
    destroy() {
      if (this.view.hasFocus) setContext(PREVIEW_CONTEXT_KEY, false);
    }
  },
);

export function inlinePromptExtension(): Extension {
  return [promptField, previewField, promptTooltip, previewTooltip, inlinePromptPlugin];
}

/** Opens the prompt bar at the selection, or focuses it when it is already open. */
export function openInlinePrompt(view: EditorView): boolean {
  const doc = docOf(view);
  if (!doc || view.state.readOnly) return false;
  if (!enabledFor(doc.language)) {
    showHint(view, "Inline prompting is off for this language");
    return false;
  }
  if (!isTauri()) {
    showHint(view, "Inline prompting needs the desktop app");
    return false;
  }
  const open = view.state.field(promptField, false);
  if (open) {
    view.dom.querySelector<HTMLTextAreaElement>(".cm-inline-prompt-input")?.focus();
    return true;
  }
  if (view.state.field(previewField, false)) acceptPreview(view);
  const sel = view.state.selection.main;
  const anchor = view.state.doc.lineAt(sel.from).from;
  view.dispatch({
    effects: openPrompt.of({ from: sel.from, to: sel.to, anchor, phase: "editing", id: ++nextSessionId }),
  });
  return true;
}

/** Closes the prompt bar without sending it; focus returns to the editor. */
export function cancelPrompt(view: EditorView): boolean {
  if (!view.state.field(promptField, false)) return false;
  view.dispatch({ effects: closePrompt.of(null) });
  view.focus();
  return true;
}

/** The no-model hint, with a link that opens the Inline Prompting settings page. */
function noModelHint(view: EditorView): HTMLElement {
  const dom = document.createElement("span");
  dom.append(tx("Set up a model for Inline Prompting in Settings › Editor › General › Inline Prompt"), " ");
  const link = document.createElement("button");
  link.type = "button";
  link.className = "cm-lsp-hint-link";
  link.textContent = tx("Open Settings");
  link.addEventListener("click", () => {
    hideHint(view);
    void executeAction("file.settings", "editor.general.inlinePrompt");
  });
  dom.append(link);
  return dom;
}

/** Whether `session` is still the open one; ends it (and refocuses) when it is. */
function endSession(view: EditorView, session: PromptSession): boolean {
  const current = view.state.field(promptField, false);
  if (!current || current.id !== session.id) return false;
  view.dispatch({ effects: closePrompt.of(null) });
  view.focus();
  return true;
}

async function submitPrompt(view: EditorView, session: PromptSession, text: string): Promise<void> {
  view.dispatch({ effects: setPromptPhase.of("generating") });
  const doc = docOf(view);
  try {
    if (!doc) throw new Error("No document is open");
    const catalog = await call(commands.agentModelServices());
    const target = resolveInlinePromptModel(catalog);
    if (!target) {
      if (endSession(view, session)) showHint(view, () => noModelHint(view), { tone: "warning" });
      return;
    }
    const state = view.state;
    const { before, after } = contextWindow(state.doc.toString(), session.from, session.to);
    const prompt = buildInlinePrompt(text, {
      fileName: doc.path.split(/[\\/]/).pop() ?? doc.path,
      language: doc.language,
      before,
      after,
      selection: session.to > session.from ? state.doc.sliceString(session.from, session.to) : null,
    });
    const reply = await call(commands.agentCompletePrompt(target.serviceId, target.modelId, target.protocol, prompt));
    // The user cancelled or opened a new prompt while the model was working.
    const current = view.state.field(promptField, false);
    if (!current || current.id !== session.id || current.phase !== "generating") return;
    const code = extractGeneratedCode(reply);
    if (!code) {
      if (endSession(view, session)) showHint(view, "The model did not reply with code", { tone: "warning" });
      return;
    }
    const original = state.doc.sliceString(session.from, session.to);
    view.dispatch({
      changes: { from: session.from, to: session.to, insert: code },
      selection: EditorSelection.cursor(session.from + code.length),
      effects: [closePrompt.of(null), showPreview.of({ from: session.from, to: session.from + code.length, original })],
      userEvent: "input.complete",
      scrollIntoView: true,
    });
  } catch (e) {
    if (endSession(view, session)) showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  }
}

/** Keeps the generated code and dismisses the preview. */
export function acceptPreview(view: EditorView): boolean {
  if (!view.state.field(previewField, false)) return false;
  view.dispatch({ effects: clearPreview.of(null) });
  view.focus();
  return true;
}

/** Restores what the preview replaced and dismisses it. */
export function rejectPreview(view: EditorView): boolean {
  const p = view.state.field(previewField, false);
  if (!p) return false;
  view.dispatch({
    changes: { from: p.from, to: p.to, insert: p.original },
    selection: EditorSelection.cursor(p.from),
    effects: clearPreview.of(null),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

function onView(run: (view: EditorView) => unknown): Action["run"] {
  return () => {
    const view = focusedCellEditor() ?? activeEditor()?.view;
    if (view) void run(view);
  };
}

export function registerInlinePromptActions(): () => void {
  return registerActions([
    {
      id: "editor.inlinePrompt.open",
      title: "AI Inline Prompting",
      category: "Code",
      when: "editorTextFocus",
      keywords: ["ai", "prompt", "inline", "generate", "rewrite"],
      run: onView(openInlinePrompt),
    },
    {
      id: "editor.inlinePrompt.accept",
      title: "Accept Inline Prompting Result",
      category: "Code",
      when: `editorTextFocus && ${PREVIEW_CONTEXT_KEY}`,
      run: onView(acceptPreview),
    },
    {
      id: "editor.inlinePrompt.reject",
      title: "Reject Inline Prompting Result",
      category: "Code",
      when: `editorTextFocus && ${PREVIEW_CONTEXT_KEY}`,
      run: onView(rejectPreview),
    },
  ]);
}
