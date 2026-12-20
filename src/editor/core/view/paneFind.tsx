import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { setFindOpen } from "@/editor/core/cm/find";
import { FindPanel, searchAgain, seedFind, type FindTarget } from "@/editor/core/view/FindBar";
import { bindingsFor, normalizeBinding, registerKeyClaim, strokeOf } from "@/platform/keymap";

type Watcher = (u: { docChanged: boolean; selectionSet: boolean }) => void;

const FIND_ACTIONS = ["find.inFile", "find.replaceInFile", "find.next", "find.previous"];

function isStrokeOf(e: KeyboardEvent, actionId: string): boolean {
  const stroke = strokeOf(e.nativeEvent);
  return !!stroke && bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);
}

/**
 * The editor's find bar (⌘F / ⌘R / ⌘G) over the focused one of a viewer's panes, for viewers whose
 * editors include `findExtension()` (e.g. `baseExtensions`). Panes are numbered from 0; replace is
 * offered in an editable pane only. Put `keys(pane)` in each pane's extensions, `onKeyDown` on
 * `root`, and render `panel()` where the bar goes.
 */
export function usePaneFind(
  id: string,
  root: RefObject<HTMLElement | null>,
  view: (pane: number) => EditorView | null,
) {
  const [find, setFind] = useState<{ pane: number; replace: boolean; seq: number } | null>(null);
  const viewOf = useRef(view);
  useLayoutEffect(() => {
    viewOf.current = view;
  });
  const watchers = useRef(new Map<number, Set<Watcher>>());
  const focused = useRef(0);
  /** The pane the bar searches (the last one, once closed: closing clears its highlights). */
  const findPane = useRef(0);
  const findOpen = useRef(false);
  const close = useCallback(() => {
    findOpen.current = false;
    setFind(null);
    viewOf.current(findPane.current)?.focus();
  }, []);
  // Reads only refs, so the first render's one stays valid.
  const [target] = useState<FindTarget>(() => ({
    id,
    view: () => viewOf.current(findPane.current),
    watch(fn) {
      const pane = findPane.current;
      const set = watchers.current.get(pane) ?? new Set();
      watchers.current.set(pane, set);
      set.add(fn);
      return () => void set.delete(fn);
    },
    isOpen: () => findOpen.current,
  }));
  const keys = useCallback(
    (pane: number): Extension => [
      EditorView.updateListener.of((u) => watchers.current.get(pane)?.forEach((fn) => fn(u))),
      EditorView.domEventHandlers({
        focus: () => {
          focused.current = pane;
        },
      }),
      // Esc closes the bar before it collapses the selection (a found match).
      Prec.high(
        keymap.of([
          {
            key: "Escape",
            run: () => {
              if (!findOpen.current) return false;
              close();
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
    if (findOpen.current && findPane.current !== pane)
      viewOf.current(findPane.current)?.dispatch({ effects: setFindOpen.of(false) });
    findPane.current = pane;
    findOpen.current = true;
    const withReplace = replace && editable(pane);
    seedFind(target, withReplace);
    setFind((f) => ({ pane, replace: withReplace, seq: (f?.seq ?? 0) + 1 }));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (isStrokeOf(e, "find.inFile")) open(false);
    else if (isStrokeOf(e, "find.replaceInFile")) open(true);
    else if (isStrokeOf(e, "find.next") || isStrokeOf(e, "find.previous")) {
      if (!findOpen.current) findPane.current = focused.current;
      if (!searchAgain(target, isStrokeOf(e, "find.next"))) open(false);
    } else if (e.key === "Escape" && findOpen.current) close();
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
  const panel = () =>
    find && (
      <FindPanel
        target={target}
        version={String(find.pane)}
        replace={find.replace}
        seq={find.seq}
        onReplaceShown={editable(find.pane) ? (replace) => setFind((f) => f && { ...f, replace }) : undefined}
        onClose={close}
      />
    );
  return { pane: find?.pane ?? null, keys, onKeyDown, panel, open };
}

/** The editor mounted in `host`, for a single-pane viewer. */
export function editorIn(host: HTMLElement | null): EditorView | null {
  const element = host?.querySelector<HTMLElement>(".cm-editor");
  return element ? EditorView.findFromDOM(element) : null;
}
