import { useLayoutEffect, useRef, useState, type ChangeEvent, type CompositionEvent } from "react";

/** Rewrites typed or pasted text while preserving the caret and the IME's marked range. */
export function useSanitizedField(value: string, setValue: (next: string) => void, sanitize?: (raw: string) => string) {
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);
  const [draft, setDraft] = useState<string>();
  const composing = draft !== undefined;

  const place = () => {
    if (caret.current === null) return;
    ref.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  };
  // A controlled input whose text was rewritten loses its caret on re-render.
  useLayoutEffect(place);

  const commit = (field: HTMLInputElement) => {
    const raw = field.value;
    const next = sanitize ? sanitize(raw) : raw;
    if (sanitize && next !== raw) {
      const at = field.selectionStart ?? raw.length;
      caret.current = sanitize(raw.slice(0, at)).length;
      // Nothing re-renders when the rewrite equals the current state (a dropped character), and
      // React then puts the caret at the end once this handler returns: a microtask runs after that.
      queueMicrotask(place);
    }
    setValue(next);
  };

  // Rewriting Pinyin syllable spaces mid-composition leaves the raw letters beside the candidate.
  const onCompositionStart = (e: CompositionEvent<HTMLInputElement>) => {
    if (sanitize) setDraft(e.currentTarget.value);
  };
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (sanitize && (composing || (e.nativeEvent as InputEvent).isComposing)) setDraft(e.currentTarget.value);
    else commit(e.currentTarget);
  };
  const onCompositionEnd = (e: CompositionEvent<HTMLInputElement>) => {
    if (!sanitize) return;
    setDraft(undefined);
    if (e.currentTarget.value !== value) commit(e.currentTarget);
  };

  return { composing, input: { ref, value: draft ?? value, onChange, onCompositionStart, onCompositionEnd } };
}
