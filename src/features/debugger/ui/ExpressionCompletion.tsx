/**
 * Completion in the debugger's expression fields (Evaluate, Variables, Debug console): the
 * adapter's DAP `completions` for the selected frame, as you type an identifier or after `.`,
 * or on ⌃Space. ↑/↓ move, Enter or Tab inserts, Escape closes. Breakpoint conditions pass their
 * own `source` (the language server at the breakpoint's line), which needs no debug session.
 */
import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { isolateHistory } from "@codemirror/commands";
import { fieldEcho, type TextFieldHandle } from "@/editor/TextField";
import { minimalChanges } from "@/editor/core/sync/diff";
import clsx from "clsx";
import type { DebugCompletion } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { call, commands } from "@/platform/ipc";
import { registerKeyClaim } from "@/platform/keymap";
import { badgeKind, pointerRests, Popup, SymbolBadge } from "@/ui";
import { isLive, type DebugSession } from "../state";
import { importingCompletion, qualifyIn } from "../classImports";
import { JAVA_ADAPTER } from "../java";
import styles from "./ExpressionCompletion.module.css";

type Field = HTMLInputElement | HTMLTextAreaElement | TextFieldHandle;

const textOf = (el: Field) => ("view" in el ? (el.view()?.state.doc.toString() ?? "") : el.value);
const caretOf = (el: Field) =>
  "view" in el ? (el.view()?.state.selection.main.head ?? 0) : (el.selectionStart ?? el.value.length);
const domOf = (el: Field | null) => (el && "view" in el ? (el.view()?.contentDOM ?? null) : el);
/** The visible box: an editor's content element is as tall as its whole, scrolled text. */
const anchorOf = (el: Field | null) => (el && "view" in el ? (el.view()?.dom ?? null) : el);

function placeCaret(el: HTMLInputElement | HTMLTextAreaElement, at: number) {
  el.focus();
  el.setSelectionRange(at, at);
}

/** A completion; `caret` is where the caret goes within the inserted text (default: its end). */
export type ExpressionCompletionItem = DebugCompletion & { caret?: number };

/** Completions for the field's text before the caret. */
export type CompletionSource = (before: string) => Promise<ExpressionCompletionItem[]>;

const WORD = /[\p{L}\p{N}_$]+$/u;
const DELAY = 120;
const MAX_ITEMS = 200;
/** A debugger may cut a long list without saying so: only a shorter one is taken as whole. */
const MAX_WHOLE = 50;

/** The identifier being typed before `caret`. */
export function completionPrefix(text: string, caret: number): string {
  return WORD.exec(text.slice(0, caret))?.[0] ?? "";
}

/**
 * The adapter's items that still match `prefix` (they narrow as more is typed), by the adapter's
 * sort text, without repeats; exact-case matches first, private `_names` last unless the prefix asks for them.
 */
export function matchingCompletions<T extends DebugCompletion>(items: readonly T[], prefix: string): T[] {
  const p = prefix.toLowerCase();
  const hidden = (i: DebugCompletion) =>
    (!p.startsWith("_") && i.label.startsWith("_") ? 2 : 0) + ((i.text ?? i.label).startsWith(prefix) ? 0 : 1);
  const key = (i: DebugCompletion) => i.sortText ?? i.label;
  const seen = new Set<string>();
  return items
    .filter((i) => !p || (i.text ?? i.label).toLowerCase().startsWith(p) || i.label.toLowerCase().startsWith(p))
    .filter((i) => {
      const id = `${i.label}\u0000${i.text ?? ""}`;
      return !seen.has(id) && !!seen.add(id);
    })
    .map((item, order) => ({ item, order }))
    .sort((a, b) => hidden(a.item) - hidden(b.item) || compare(key(a.item), key(b.item)) || a.order - b.order)
    .slice(0, MAX_ITEMS)
    .map((x) => x.item);
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `text` with `item` replacing the identifier before `caret`, and the caret after it. */
export function applyCompletion(
  text: string,
  caret: number,
  item: ExpressionCompletionItem,
): { text: string; caret: number } {
  const start = caret - completionPrefix(text, caret).length;
  const insert = item.text ?? item.label;
  return { text: text.slice(0, start) + insert + text.slice(caret), caret: start + (item.caret ?? insert.length) };
}

/** 0-based line and UTF-16 column of `caret`. */
function position(text: string, caret: number): { line: number; column: number } {
  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { line: before.split("\n").length - 1, column: caret - lineStart };
}

export function useExpressionCompletion(
  field: RefObject<Field | null>,
  value: string,
  setValue: (text: string) => void,
  session: DebugSession | null | undefined,
  source?: CompletionSource,
) {
  const tx = useTx();
  const [items, setItems] = useState<ExpressionCompletionItem[] | null>(null);
  const [index, setIndex] = useState(0);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const list = useRef<HTMLDivElement | null>(null);
  /** The query whose result is in `items`; a longer prefix with the same head narrows it locally. */
  const query = useRef<{ head: string; prefix: string } | null>(null);
  const caret = field.current ? caretOf(field.current) : value.length;
  const shown = items ? matchingCompletions(items, completionPrefix(value, caret)) : [];
  const open = shown.length > 0;

  const close = () => {
    seq.current++;
    clearTimeout(timer.current);
    query.current = null;
    setItems(null);
  };
  // What the former source, stop or frame offers, or is still about to, isn't for the next one.
  const onSourceGone = useEffectEvent(close);
  useEffect(() => () => onSourceGone(), [source, session?.id, session?.stops, session?.selectedFrame]);
  // ⌃Space in the field asks for completions here, not for the editor's behind a non-modal popup.
  useEffect(
    () => registerKeyClaim((e, stroke) => stroke === "Ctrl+Space" && e.target === domOf(field.current)),
    [field],
  );

  const request = (explicit: boolean) => {
    const el = field.current;
    if (!el || (!source && (!session || !isLive(session) || session.status !== "paused"))) return;
    const text = textOf(el);
    const at = caretOf(el);
    const prefix = completionPrefix(text, at);
    if (!explicit && !prefix && text[at - 1] !== ".") {
      close();
      return;
    }
    const head = text.slice(0, at - prefix.length);
    const last = query.current;
    if (
      !explicit &&
      items &&
      items.length > 0 &&
      last &&
      last.head === head &&
      prefix.startsWith(last.prefix) &&
      matchingCompletions(items, prefix).length > 0
    ) {
      // The current items are a superset of what this prefix needs; the render filters them locally.
      // Any response still on its way was for another query.
      seq.current++;
      return;
    }
    const mine = ++seq.current;
    const done = (result: ExpressionCompletionItem[]) => {
      if (mine !== seq.current) return;
      // A language server's answer (`source`) may be partial, and without a prefix some leave out types.
      const whole = !source && result.length < MAX_WHOLE && (!!prefix || head.endsWith("."));
      query.current = result.length && whole ? { head, prefix } : null;
      setItems(result.length ? result : null);
      setIndex(0);
    };
    const failed = () => {
      if (mine !== seq.current) return;
      query.current = null;
      setItems(null);
    };
    if (source || !session) {
      source?.(text.slice(0, at)).then(done, failed);
      return;
    }
    // The adapter resolves names against the frame's file: imported classes before the word
    // being typed go qualified (the word itself is what it completes).
    const before = (session.adapter === JAVA_ADAPTER ? qualifyIn(session.id, head) : head) + prefix;
    const { line, column } = position(before, before.length);
    call(commands.debugCompletions(session.id, session.selectedFrame, before + text.slice(at), line, column)).then(
      done,
      failed,
    );
  };

  const accept = (item: ExpressionCompletionItem) => {
    const el = field.current;
    if (!el) return;
    const chosen = !source && session?.adapter === JAVA_ADAPTER ? importingCompletion(session.id, item) : item;
    const next = applyCompletion(textOf(el), caretOf(el), chosen);
    close();
    if ("view" in el) {
      const view = el.view();
      if (!view) return;
      // One transaction with only the inserted text, as typing it would be (Vim's `.`, undo).
      const text = view.state.toText(next.text).toString();
      view.dispatch({
        changes: minimalChanges(view.state.doc.toString(), text),
        selection: { anchor: view.state.toText(next.text.slice(0, next.caret)).length },
        annotations: [fieldEcho.of(true), isolateHistory.of("full")],
      });
      view.focus();
      setValue(text);
      return;
    }
    setValue(next.text);
    requestAnimationFrame(() => placeCaret(el, next.caret));
  };

  useEffect(() => {
    list.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index, open]);

  return {
    /** Call after the field's value changed by typing. */
    onInput: () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => request(false), DELAY);
    },
    /** Handles the popup's keys first; true when the key was consumed. */
    onKeyDown: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement> | globalThis.KeyboardEvent): boolean => {
      if (isImeKey("nativeEvent" in e ? e.nativeEvent : e)) return false;
      if (e.key === " " && e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        request(true);
        return true;
      }
      if (!open) return false;
      const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && plain) {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setIndex((i) => (i + step + shown.length) % shown.length);
        return true;
      }
      if ((e.key === "Enter" || e.key === "Tab") && plain) {
        e.preventDefault();
        accept(shown[Math.min(index, shown.length - 1)]!);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        return true;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") close();
      return false;
    },
    close,
    popup:
      open && anchorOf(field.current) ? (
        <Popup
          open
          anchor={anchorOf(field.current)!}
          placement="bottom-start"
          autoFocus={false}
          restoreFocus={false}
          onClose={close}
          className={styles.popup}
        >
          <div ref={list} className={styles.list} role="listbox" aria-label={tx("Completions")}>
            {shown.map((item, i) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- completions can repeat; position is the identity
                key={i}
                data-index={i}
                role="option"
                aria-selected={i === index}
                className={clsx(styles.item, i === Math.min(index, shown.length - 1) && styles.active)}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={(e) => i !== index && !pointerRests(e) && setIndex(i)}
                onClick={() => accept(item)}
              >
                <SymbolBadge kind={badgeKind(item.kind ?? "variable")} />
                <span className={styles.label}>{item.label}</span>
                {item.detail && <span className={styles.detail}>{item.detail}</span>}
              </div>
            ))}
          </div>
        </Popup>
      ) : null,
  };
}
