import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { FindPanel, searchAgain, seedFind, type FindTarget } from "@/editor/core/view/FindBar";
import { bindingsFor, normalizeBinding, registerKeyClaim, strokeOf } from "@/platform/keymap";

type Watcher = (u: { docChanged: boolean; selectionSet: boolean }) => void;

const FIND_ACTIONS = ["find.inFile", "find.replaceInFile", "find.next", "find.previous"];

function isStrokeOf(e: KeyboardEvent, actionId: string): boolean {
  const stroke = strokeOf(e.nativeEvent);
  return !!stroke && bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);
}

interface PaneBar {
  replace: boolean;
  seq: number;
}

/**
 * The editor's find bar (⌘F / ⌘R / ⌘G) over a viewer's panes, for viewers whose editors include
 * `findExtension()` (e.g. `baseExtensions`). Each pane has its own bar, query and options, as each
 * editor has in IDEA. Panes are numbered from 0; replace is offered in an editable pane only. Put
 * `keys(pane)` in each pane's extensions, `onKeyDown` on `root`, and render `panel(pane)` where the
 * pane's bar goes. The keys open `initial`'s bar until a pane had focus.
 */
export function usePaneFind(
  id: string,
  root: RefObject<HTMLElement | null>,
  view: (pane: number) => EditorView | null,
  initial = 0,
) {
  const [bars, setBars] = useState<Readonly<Record<number, PaneBar>>>({});
  const viewOf = useRef(view);
  useLayoutEffect(() => {
    viewOf.current = view;
  });
  const watchers = useRef(new Map<number, Set<Watcher>>());
  const focused = useRef(initial);
  const openPanes = useRef(new Set<number>());
  // They read only refs, so the first render's ones stay valid.
  const [targets] = useState(() => new Map<number, FindTarget>());
  const targetOf = (pane: number): FindTarget => {
    let target = targets.get(pane);
    if (!target) {
      target = {
        id: `${id}:${pane}`,
        view: () => viewOf.current(pane),
        watch(fn) {
          const set = watchers.current.get(pane) ?? new Set();
          watchers.current.set(pane, set);
          set.add(fn);
          return () => void set.delete(fn);
        },
        isOpen: () => openPanes.current.has(pane),
      };
      targets.set(pane, target);
    }
    return target;
  };
  const close = useCallback((pane: number) => {
    openPanes.current.delete(pane);
    setBars(({ [pane]: _, ...rest }) => rest);
    viewOf.current(pane)?.focus();
  }, []);
  /** Closes every bar, for a viewer that rebuilds its panes. */
  const reset = useCallback(() => {
    openPanes.current.clear();
    setBars({});
  }, []);
  const keys = useCallback(
    (pane: number): Extension => [
      EditorView.updateListener.of((u) => watchers.current.get(pane)?.forEach((fn) => fn(u))),
      EditorView.domEventHandlers({
        focus: () => {
          focused.current = pane;
        },
      }),
      // Esc closes the pane's bar before it collapses the selection (a found match).
      Prec.high(
        keymap.of([
          {
            key: "Escape",
            run: () => {
              if (!openPanes.current.has(pane)) return false;
              close(pane);
              return true;
            },
          },
        ]),
      ),
    ],
    [close],
  );
  const editable = (pane: number) => !(viewOf.current(pane)?.state.readOnly ?? true);
  const open = (replace: boolean) => {
    const pane = focused.current;
    if (!viewOf.current(pane)) return;
    openPanes.current.add(pane);
    const withReplace = replace && editable(pane);
    seedFind(targetOf(pane), withReplace);
    setBars((all) => ({ ...all, [pane]: { replace: withReplace, seq: (all[pane]?.seq ?? 0) + 1 } }));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (isStrokeOf(e, "find.inFile")) open(false);
    else if (isStrokeOf(e, "find.replaceInFile")) open(true);
    else if (isStrokeOf(e, "find.next") || isStrokeOf(e, "find.previous")) {
      if (!searchAgain(targetOf(focused.current), isStrokeOf(e, "find.next"))) open(false);
    } else if (e.key === "Escape" && openPanes.current.size)
      close(openPanes.current.has(focused.current) ? focused.current : [...openPanes.current].at(-1)!);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  // The IDE's Find would search the editor tab last active: keep the keys for these panes.
  useEffect(
    () =>
      registerKeyClaim((e, stroke) => {
        if (!(e.target instanceof Node) || !root.current?.contains(e.target)) return false;
        return FIND_ACTIONS.some((action) => bindingsFor(action).some((b) => normalizeBinding(b) === stroke));
      }),
    [root],
  );
  const panel = (pane = 0) => {
    const bar = bars[pane];
    return (
      bar && (
        <FindPanel
          target={targetOf(pane)}
          version={pane}
          replace={bar.replace}
          seq={bar.seq}
          // The keys act on the pane whose bar is typed in.
          onFocus={() => {
            focused.current = pane;
          }}
          onReplaceShown={
            editable(pane)
              ? (replace) => setBars((all) => (all[pane] ? { ...all, [pane]: { ...all[pane], replace } } : all))
              : undefined
          }
          onClose={() => close(pane)}
        />
      )
    );
  };
  return {
    isOpen: (pane = 0) => !!bars[pane],
    anyOpen: Object.keys(bars).length > 0,
    keys,
    onKeyDown,
    panel,
    open,
    reset,
  };
}

/** The editor mounted in `host`, for a single-pane viewer. */
export function editorIn(host: HTMLElement | null): EditorView | null {
  const element = host?.querySelector<HTMLElement>(".cm-editor");
  return element ? EditorView.findFromDOM(element) : null;
}
