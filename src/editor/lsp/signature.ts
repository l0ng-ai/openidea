/**
 * Parameter info (⌘P, and automatically after `(` / `,`): a tooltip above the
 * caret listing the signatures with the active parameter in bold. With
 * "Show full method signatures" a row shows the whole signature, name and
 * return type included; otherwise only the parameter list. While open it
 * follows the caret and closes when the server reports no signature;
 * ⇥ / ⇧⇥ move to the next / previous argument, and Next / Previous Method
 * Overload pick the signature, which stays picked until the call changes.
 */
import { hasLinkedSnippetField } from "@/editor/core/cm/linkedSnippet";
import {
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  type ChangeDesc,
  type Extension,
  type Text,
} from "@codemirror/state";
import { completionStatus, hasNextSnippetField, hasPrevSnippetField } from "@codemirror/autocomplete";
import {
  EditorView,
  ViewPlugin,
  keymap,
  repositionTooltips,
  showTooltip,
  type Tooltip,
  type ViewUpdate,
} from "@codemirror/view";
import { commands, type SignatureHelp } from "@/platform/ipc";
import { tooltipBounds } from "@/editor/core/cm/setup";
import { docOf, lspRequest, reportLspError, debounce } from "./lsp";
import { offsetToPos } from "./positions";
import { showHint } from "./hint";
import { renderMarkup, isEmptyMarkup } from "./markdown";
import { setContext } from "@/platform/context";
import { editorPrefs } from "@/platform/editorSettings";
import { inplaceRenameActive } from "./inplaceRename";
import { tx } from "@/platform/i18n";

interface SigState {
  pos: number;
  help: SignatureHelp;
  picked?: Picked;
}

/** The overload the user picked, and the call it was picked for: its `(` and the name before that. */
interface Picked {
  label: string;
  index: number;
  count: number;
  open: number;
  callee: string;
  /** The pick in a call around this one. */
  outer?: Picked;
}

/** Context key: the focused editor shows parameter info with more than one signature. */
export const SIGNATURE_OVERLOADS = "parameterInfoOverloads";

const mapPicked = (picked: Picked | undefined, changes: ChangeDesc): Picked | undefined => {
  if (!picked) return picked;
  const open = changes.mapPos(picked.open, 1);
  const outer = mapPicked(picked.outer, changes);
  return open === picked.open && outer === picked.outer ? picked : { ...picked, open, outer };
};

const setSignature = StateEffect.define<SigState | null>();

const signatureField = StateField.define<SigState | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSignature)) return e.value;
    if (value && tr.docChanged) {
      const pos = tr.changes.mapPos(value.pos);
      const picked = mapPicked(value.picked, tr.changes);
      if (pos !== value.pos || picked !== value.picked) return { ...value, pos, picked };
    }
    return value;
  },
  provide: (f) => showTooltip.from(f, (s) => (s ? signatureTooltip(s) : null)),
});

/** Splits a signature label around the active parameter's UTF-16 range. */
export function splitSignature(label: string, params: ReadonlyArray<[number, number]>, active: number) {
  const range = params[active];
  if (!range) return { before: label, param: "", after: "" };
  const [s, e] = range;
  return { before: label.slice(0, s), param: label.slice(s, e), after: label.slice(e) };
}

type Sig = { label: string; parameters: ReadonlyArray<[number, number]> };

const OPEN = "([{";
const CLOSE = ")]}";

/** The `(` before `at` that opens the list it is in, skipping nested brackets; -1 when there is none. */
function listOpen(label: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = label[i]!;
    if (CLOSE.includes(c)) depth++;
    else if (OPEN.includes(c) && depth-- === 0) return c === "(" ? i : -1;
  }
  return -1;
}

/** The `)` at or after `at` that closes the list it is in, skipping nested brackets; -1 when there is none. */
function listClose(label: string, at: number): number {
  let depth = 0;
  for (let i = at; i < label.length; i++) {
    const c = label[i]!;
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c) && depth-- === 0) return c === ")" ? i : -1;
  }
  return -1;
}

/**
 * What a row shows unless "Show full method signatures" is on: the parameter list
 * alone, without the name and return type, its ranges moved along; `<no parameters>`
 * for none. Shown whole when the parameters aren't in it.
 */
export function parameterList(sig: Sig): Sig {
  const ranges = sig.parameters;
  if (!ranges.length) return { label: tx("<no parameters>"), parameters: [] };
  const first = ranges[0]![0];
  const last = ranges[ranges.length - 1]![1];
  if (ranges.some(([s, e]) => e <= s || s < first || e > last)) return sig;
  const open = listOpen(sig.label, first);
  const close = open < 0 ? -1 : listClose(sig.label, last);
  const from = close < 0 ? first : open + 1;
  const to = close < 0 ? last : close;
  return { label: sig.label.slice(from, to), parameters: ranges.map(([s, e]) => [s - from, e - from]) };
}

/**
 * Where to ask for the signature: right after a `(` followed by blanks, past them. There jdtls
 * answers for the enclosing call (`outer(inner(⏎ args))` gave `outer`).
 */
export function signatureOffset(doc: Text, head: number): number {
  if (head === 0 || doc.sliceString(head - 1, head) !== "(") return head;
  return head + /^\s*/.exec(doc.sliceString(head, head + 1000))![0].length;
}

/**
 * The parameter that takes argument `index`: a variadic last one (`...`, `*args`, C# `params`)
 * takes all the rest. Roslyn counts arguments past it.
 */
export function parameterAt(sig: Sig, index: number) {
  const last = sig.parameters.length - 1;
  const range = sig.parameters[last];
  if (index <= last || !range) return index;
  const variadic = /\.\.\.|^\s*\*/.test(sig.label.slice(...range)) || /[([,]\s*params\s/.test(sig.label);
  return variadic ? last : index;
}

/** Whether an overload can take an argument at `index`. */
export const acceptsParameter = (sig: Sig, index: number) => parameterAt(sig, index) < sig.parameters.length;

function signatureTooltip(s: SigState): Tooltip {
  return {
    pos: s.pos,
    above: true,
    strictSide: false,
    create: (view) => {
      const { signatures, activeSignature, activeParameter } = s.help;
      const dom = document.createElement("div");
      dom.className = "cm-lsp-signature";
      dom.classList.toggle("cm-lsp-signature-overloads", signatures.length > 1);
      dom.setAttribute("role", "tooltip");
      const full = editorPrefs().completion.showFullMethodSignatures;
      let active: HTMLElement | null = null;
      signatures.forEach((sig, i) => {
        const row = document.createElement("div");
        row.className = "cm-lsp-signature-row";
        if (i === activeSignature) {
          row.classList.add("cm-lsp-signature-active");
          row.setAttribute("aria-current", "true");
          active = row;
        } else if (!acceptsParameter(sig, activeParameter)) row.classList.add("cm-lsp-signature-disabled");
        const shown = full ? sig : parameterList(sig);
        const parts = splitSignature(shown.label, shown.parameters, parameterAt(sig, activeParameter));
        row.append(parts.before);
        if (parts.param) {
          const b = document.createElement("b");
          b.textContent = parts.param;
          row.appendChild(b);
          if (i === activeSignature) active = b;
        }
        row.append(parts.after);
        dom.appendChild(row);
      });
      const doc = signatures[activeSignature]?.documentation;
      if (doc && !isEmptyMarkup(doc) && signatures.length === 1) {
        const context = docOf(view);
        const d = renderMarkup(doc, context?.uiMode ?? context?.language ?? null);
        d.classList.add("cm-lsp-signature-doc");
        dom.appendChild(d);
      }
      const fit = ({ left, right }: { left: number; right: number }) => {
        const width = `${Math.max(0, Math.floor(right - left))}px`;
        if (dom.style.getPropertyValue("--cm-signature-width") === width) return false;
        dom.style.setProperty("--cm-signature-width", width);
        return true;
      };
      // Reveal the current parameter after wrapping or a vertical clamp. Leave manual scrolling alone.
      let fittedWidth = 0;
      let fittedHeight = 0;
      return {
        dom,
        mount: () => void fit(tooltipBounds(view)),
        positioned: (space) => {
          if (fit(space)) {
            repositionTooltips(view);
            return;
          }
          if (!active || (fittedWidth === dom.clientWidth && fittedHeight === dom.clientHeight)) return;
          fittedWidth = dom.clientWidth;
          fittedHeight = dom.clientHeight;
          const top = dom.getBoundingClientRect().top + dom.clientTop;
          const parameter = active.getBoundingClientRect();
          const below = parameter.bottom - (top + fittedHeight);
          if (parameter.top < top || parameter.height >= fittedHeight) dom.scrollTop += parameter.top - top;
          else if (below > 0) dom.scrollTop += below;
        },
      };
    },
  };
}

/**
 * Servers choose the active signature on every request: the user's pick replaces it in the call it
 * was made for. In a call nested there it is kept aside, and past the call's `)` it is dropped.
 */
function keepPicked(view: EditorView, help: SignatureHelp, head: number): SigState {
  const { doc } = view.state;
  const value: SigState = { pos: Math.min(head, doc.length), help };
  let picked = view.state.field(signatureField, false)?.picked;
  let parens: number[] = [];
  for (; picked; picked = picked.outer) {
    parens = openParens(doc.sliceString(picked.open, head), slashComments(view));
    if (parens[0] === 0 && calleeAt(doc, picked.open) === picked.callee) break;
  }
  if (!picked) return value;
  value.picked = picked;
  const { label, index, count, open } = picked;
  if (parens.some((at) => at > 0 && opensCall(doc, open + at))) return value;
  const { signatures } = help;
  let activeSignature = signatures[index]?.label === label ? index : signatures.findIndex((sig) => sig.label === label);
  // TypeScript writes the inferred types into a generic signature, so its label changes with the arguments.
  // `g (x)` may be a call of another function: there only the label tells.
  if (activeSignature < 0 && signatures.length === count && parens.every((at) => !at || !calleeAt(doc, open + at)))
    activeSignature = index;
  if (activeSignature >= 0) value.help = { ...help, activeSignature };
  return value;
}

/** Whether `view` shows parameter info with another overload to switch to. */
export const hasOverloads = (view: EditorView): boolean =>
  (view.state.field(signatureField, false)?.help.signatures.length ?? 0) > 1;

/** Next (`dir` 1) / Previous (-1) Method Overload, wrapping around; false when there is no other one. */
export function switchOverload(view: EditorView, dir: 1 | -1): boolean {
  const current = view.state.field(signatureField, false);
  if (!current || !hasOverloads(view)) return false;
  const { signatures, activeSignature: from } = current.help;
  const activeSignature = (from + dir + signatures.length) % signatures.length;
  const { doc } = view.state;
  const open = callParen(view);
  const { label } = signatures[activeSignature]!;
  const before = current.picked;
  const outer = before?.open === open ? before?.outer : before;
  const value: SigState = {
    pos: current.pos,
    help: { ...current.help, activeSignature },
    picked:
      open === null
        ? undefined
        : { label, index: activeSignature, count: signatures.length, open, callee: calleeAt(doc, open), outer },
  };
  view.dispatch({ effects: setSignature.of(value) });
  // Still the newest reply's tooltip: an older reply on its way must not replace it.
  const shown = requests.get(view)?.shown;
  if (shown?.value === current) shown.value = value;
  return true;
}

/**
 * Per view: requests sent, the newest request sent before the user closed the tooltip,
 * and the tooltip value the newest shown reply set, with the document and caret it was asked at.
 */
const requests = new WeakMap<
  EditorView,
  { sent: number; dismissed?: number; shown?: { id: number; value: SigState; doc: Text; head: number } }
>();

async function fetchSignature(view: EditorView, explicit: boolean) {
  const doc = docOf(view);
  if (!doc) return;
  let order = requests.get(view);
  if (!order) requests.set(view, (order = { sent: 0 }));
  const id = ++order.sent;
  const state = view.state;
  const head = state.selection.main.head;
  // A late reply asked at another caret never overrides what a newer request still shows for this one.
  const superseded = () => {
    // The user closed the tooltip after this automatic request was sent: its reply must not reopen it.
    if (!explicit && id <= (order.dismissed ?? 0)) return true;
    const shown = order.shown;
    return (
      !!shown &&
      shown.id > id &&
      (shown.doc !== state.doc || shown.head !== head) &&
      shown.value === view.state.field(signatureField, false) &&
      shown.doc === view.state.doc &&
      shown.head === view.state.selection.main.head
    );
  };
  try {
    const help = await lspRequest(() =>
      commands.lspSignatureHelp(doc.doc, offsetToPos(state.doc, signatureOffset(state.doc, head))),
    );
    if (view.state.doc !== state.doc && !explicit) return;
    if (superseded()) return;
    const current = view.state.field(signatureField, false);
    if (!help || !help.signatures.length) {
      if (current) view.dispatch({ effects: setSignature.of(null) });
      if (explicit) showHint(view, "No parameters");
      return;
    }
    const value = keepPicked(view, help, head);
    view.dispatch({ effects: setSignature.of(value) });
    order.shown = { id, value, doc: state.doc, head };
  } catch (e) {
    if (superseded()) return;
    if (view.state.field(signatureField, false)) view.dispatch({ effects: setSignature.of(null) });
    reportLspError(view, e, explicit);
  }
}

/**
 * The caret was left inside the `()` of a completed call whose snippet doesn't
 * say whether it takes arguments (jdtls `new ArrayList<>()`): parameter info
 * when some signature has parameters, else the caret moves past `)`.
 */
export async function parameterInfoOrLeave(view: EditorView, inside: number) {
  const doc = docOf(view);
  const state = view.state;
  // An automatic request: Escape or leaving the editor before the reply drops it.
  let order = requests.get(view);
  if (!order) requests.set(view, (order = { sent: 0 }));
  const id = ++order.sent;
  let help: SignatureHelp | null = null;
  try {
    if (doc) help = await lspRequest(() => commands.lspSignatureHelp(doc.doc, offsetToPos(state.doc, inside)));
  } catch {
    // No signature help: treated as nothing to fill in.
  }
  if (id <= (order.dismissed ?? 0)) return;
  if (view.state.doc !== state.doc || view.state.selection.main.head !== inside) return;
  if (help?.signatures.some((sig) => sig.parameters.length))
    view.dispatch({ effects: setSignature.of(keepPicked(view, help, inside)) });
  else view.dispatch({ selection: EditorSelection.cursor(inside + 1) });
}

/** ⌘P or the completion command `editor.action.triggerParameterHints`. */
export function triggerSignatureHelp(view: EditorView, explicit = false) {
  void fetchSignature(view, explicit);
}

const signaturePlugin = ViewPlugin.fromClass(
  class {
    private refresh = debounce(() => void fetchSignature(this.view, false), 120);
    private popupTimer: ReturnType<typeof setTimeout> | undefined;
    private overloads = false;
    constructor(private view: EditorView) {}
    /** Code Completion › "Show the parameter info popup in N ms". */
    private autoPopup() {
      const p = editorPrefs().completion;
      if (!p.parameterInfo) return;
      clearTimeout(this.popupTimer);
      this.popupTimer = setTimeout(() => void fetchSignature(this.view, false), Math.max(0, p.parameterInfoDelay));
    }
    /** The user closed the tooltip: automatic requests already scheduled or sent don't reopen it. */
    dismiss() {
      clearTimeout(this.popupTimer);
      this.refresh.cancel();
      const order = requests.get(this.view);
      if (order) order.dismissed = order.sent;
    }
    update(u: ViewUpdate) {
      // Leaving the editor closes the tooltip like Escape does (`focusChangeEffect` below), and nothing pending opens it.
      if (u.focusChanged && !u.view.hasFocus) this.dismiss();
      const active = u.state.field(signatureField, false);
      const overloads = u.view.hasFocus && hasOverloads(u.view);
      if (overloads !== this.overloads) setContext(SIGNATURE_OVERLOADS, (this.overloads = overloads));
      let typedTrigger = false;
      if (
        u.docChanged &&
        u.transactions.some((tr) => tr.isUserEvent("input.type") || tr.isUserEvent("input.complete"))
      ) {
        // The character before the caret: `(` is followed by an auto-inserted `)`.
        const head = u.state.selection.main.head;
        const before = u.state.sliceDoc(Math.max(0, head - 1), head);
        typedTrigger = before === "(" || before === ",";
      }
      if (typedTrigger && !active) this.autoPopup();
      else if (typedTrigger || (active && (u.docChanged || u.selectionSet))) this.refresh();
    }
    destroy() {
      clearTimeout(this.popupTimer);
      this.refresh.cancel();
      if (this.overloads) setContext(SIGNATURE_OVERLOADS, false);
    }
  },
);

// ---------------------------------------------------------------------------
// ⇥ / ⇧⇥: next / previous argument while parameter info is shown

/** Skips a string literal starting at `i` (its quote); returns the index after it. */
function skipString(text: string, i: number): number {
  const q = text[i]!;
  let j = i + 1;
  while (j < text.length && text[j] !== q) {
    if (text[j] === "\\") j++;
    else if (text[j] === "\n" && q !== "`") break;
    j++;
  }
  return j + 1;
}

const isQuote = (c: string) => c === '"' || c === "'" || c === "`";

/** The `(` still open at `to`, outermost first, scanning `text[from..to)`; `text[from - 1]` is the char before the window. */
function openParens(text: string, slashes = true, from = 0, to = text.length): number[] {
  const stack: number[] = [];
  for (let i = from; i < to; i++) {
    const c = text[i]!;
    if (isQuote(c) && !(c === "'" && /\w/.test(text[i - 1] ?? ""))) {
      i = skipString(text, i) - 1;
    } else if (slashes && c === "/" && text[i + 1] === "/") {
      while (i < to && text[i] !== "\n") i++;
    } else if (OPEN.includes(c)) stack.push(i);
    else if (CLOSE.includes(c)) stack.pop();
  }
  return stack.filter((i) => text[i] === "(");
}

/** The last of `openParens`, offset by `base`. */
function enclosingParenInSlice(text: string, from: number, to: number, base: number): number | null {
  const open = openParens(text, true, from, to).pop();
  return open === undefined ? null : open + base;
}

/** The `(` of the innermost call around `pos`, scanning brackets outside strings and line comments. */
export function enclosingParen(text: string, pos: number, window = 4000): number | null {
  const start = Math.max(0, pos - window);
  return enclosingParenInSlice(text, start, pos, 0);
}

/** `enclosingParen` over a document, slicing only the last `window` characters. */
function enclosingParenInDoc(doc: Text, pos: number, window = 4000): number | null {
  const start = Math.max(0, pos - window);
  // Keep the char before the window so a `'` at its start still sees a word char before it.
  const base = start > 0 ? start - 1 : 0;
  const text = doc.sliceString(base, pos);
  return enclosingParenInSlice(text, start - base, text.length, base);
}

/** The name before the `(` at `open`; empty when there is none. */
const calleeAt = (doc: Text, open: number): string =>
  /[\p{L}\p{N}_$]*$/u.exec(doc.sliceString(Math.max(0, open - 200), open).trimEnd())![0];

/** Whether the `(` at `open` follows what it calls, unlike one that only groups (`f(a, (b + c))`, `await (x)`). */
const opensCall = (doc: Text, open: number): boolean =>
  /(?:[\p{L}\p{N}_$\])]|[\p{L}\p{N}_][!?]|\?\.|[^\s=-]>)$/u.test(doc.sliceString(Math.max(0, open - 2), open));

/** `//` divides in Python. */
const slashComments = (view: EditorView): boolean => docOf(view)?.language !== "python";

/** The `(` of the innermost call around the caret; one that seems to group when there is no other. */
function callParen(view: EditorView): number | null {
  const { doc, selection } = view.state;
  const { head } = selection.main;
  let grouping: number | null = null;
  for (const window of [4000, 100_000]) {
    const base = Math.max(0, head - window);
    const parens = openParens(doc.sliceString(base, head), slashComments(view)).map((at) => at + base);
    const call = parens.findLast((open) => opensCall(doc, open));
    if (call !== undefined) return call;
    grouping ??= parens.at(-1) ?? null;
  }
  return grouping;
}

/** Argument spans (trimmed; empty ones collapse to where they would start) of the call opened at `open`. */
export function argumentSpans(text: string, open: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  let depth = 0;
  let argStart = open + 1;
  const push = (end: number) => {
    let from = argStart;
    let to = end;
    while (from < to && /\s/.test(text[from]!)) from++;
    while (to > from && /\s/.test(text[to - 1]!)) to--;
    out.push({ from, to });
  };
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i]!;
    if (isQuote(c) && !(c === "'" && /\w/.test(text[i - 1] ?? ""))) i = skipString(text, i) - 1;
    else if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      if (depth === 0) {
        push(i);
        return out.length === 1 && out[0]!.from === out[0]!.to ? [] : out;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      push(i);
      argStart = i + 1;
    }
  }
  return out;
}

type DocArgSpan = { from: number; to: number; lastComma: number };

/**
 * `argumentSpans` over a document, scanning it chunk by chunk without copying it.
 * Each span also records the comma before it (itself for an empty argument ended by a comma),
 * matching `lastIndexOf(",", from)` for every span after the first, which `argumentStop` uses.
 */
function argumentSpansInDoc(doc: Text, open: number): DocArgSpan[] {
  const out: DocArgSpan[] = [];
  let depth = 0;
  let argDelim = -1;
  let firstNonWs: number | null = null;
  let lastNonWs: number | null = null;
  let prevChar = doc.sliceString(open, open + 1);
  let quote: string | null = null;
  let escaped = false;
  const track = (c: string, at: number) => {
    if (/\s/.test(c)) return;
    if (firstNonWs === null) firstNonWs = at;
    lastNonWs = at;
  };
  const push = (end: number, terminatorIsComma: boolean) => {
    const from = firstNonWs ?? end;
    const to = lastNonWs === null ? end : lastNonWs + 1;
    out.push({ from, to, lastComma: from === end && terminatorIsComma ? end : argDelim });
  };
  let pos = open + 1;
  const iter = doc.iterRange(open + 1);
  for (let next = iter.next(); !next.done; next = iter.next()) {
    const chunk = next.value;
    for (let k = 0; k < chunk.length; k++, pos++) {
      const c = chunk[k]!;
      if (quote !== null) {
        track(c, pos);
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === quote || (c === "\n" && quote !== "`")) quote = null;
        prevChar = c;
        continue;
      }
      if (CLOSE.includes(c) && depth === 0) {
        push(pos, false);
        return out.length === 1 && out[0]!.from === out[0]!.to ? [] : out;
      }
      if (c === "," && depth === 0) {
        push(pos, true);
        argDelim = pos;
        firstNonWs = null;
        lastNonWs = null;
        prevChar = c;
        continue;
      }
      track(c, pos);
      if (isQuote(c) && !(c === "'" && /\w/.test(prevChar))) quote = c;
      else if (OPEN.includes(c)) depth++;
      else if (CLOSE.includes(c)) depth--;
      prevChar = c;
    }
  }
  return out;
}

/** Caret target of ⇥ (`dir` 1) / ⇧⇥ (-1) in the call around `pos`; null at the ends (the key then does its usual thing). */
export function argumentStop(text: string, pos: number, dir: 1 | -1): number | null {
  const open = enclosingParen(text, pos);
  if (open === null) return null;
  const args = argumentSpans(text, open);
  if (!args.length) return null;
  // The argument the caret is in: past an argument's separating comma it is that argument.
  let current = 0;
  for (let i = 1; i < args.length; i++) if (pos > text.lastIndexOf(",", args[i]!.from)) current = i;
  const target = args[current + dir];
  return target ? target.from : null;
}

/** `argumentStop` over a document, without copying the whole document to a string. */
export function argumentStopInDoc(doc: Text, pos: number, dir: 1 | -1): number | null {
  const open = enclosingParenInDoc(doc, pos);
  if (open === null) return null;
  const args = argumentSpansInDoc(doc, open);
  if (!args.length) return null;
  let current = 0;
  for (let i = 1; i < args.length; i++) if (pos > args[i]!.lastComma) current = i;
  const target = args[current + dir];
  return target ? target.from : null;
}

function moveToArgument(view: EditorView, dir: 1 | -1): boolean {
  const state = view.state;
  if (!state.field(signatureField, false) || state.readOnly) return false;
  if (state.selection.ranges.length > 1 || completionStatus(state) === "active") return false;
  // Snippet / template fields and the in-place rename own ⇥.
  if (hasLinkedSnippetField(state, dir) || (dir > 0 ? hasNextSnippetField(state) : hasPrevSnippetField(state)))
    return false;
  if (inplaceRenameActive(state)) return false;
  const head = state.selection.main.head;
  const to = argumentStopInDoc(state.doc, head, dir);
  if (to === null || to === head) return false;
  view.dispatch({ selection: EditorSelection.cursor(to), scrollIntoView: true, userEvent: "select" });
  return true;
}

/**
 * Next / Previous Parameter keys. Registered after the template contributions
 * (see `index.ts`) so live template / postfix expansion keeps ⇥ first; the
 * lookup, snippet fields and the in-place rename are checked explicitly.
 */
export const parameterTabKeys: Extension = Prec.high(
  keymap.of([
    { key: "Tab", run: (v) => moveToArgument(v, 1) },
    { key: "Shift-Tab", run: (v) => moveToArgument(v, -1) },
  ]),
);

export function signatureExtension(): Extension {
  return [
    signatureField,
    signaturePlugin,
    // Highest: Escape closes parameter info before it leaves a snippet.
    Prec.highest(
      keymap.of([
        {
          key: "Escape",
          run: (view) => {
            // Also before the popup shows: an automatic one on its way stays away, and Escape goes on.
            view.plugin(signaturePlugin)?.dismiss();
            if (!view.state.field(signatureField, false)) return false;
            view.dispatch({ effects: setSignature.of(null) });
            return true;
          },
        },
      ]),
    ),
    EditorView.focusChangeEffect.of((state, focusing) =>
      !focusing && state.field(signatureField, false) ? setSignature.of(null) : null,
    ),
  ];
}
