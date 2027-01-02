/** Three-pane merge editor: Yours | Result | Theirs, after IntelliJ's merge tool. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { setDiagnostics } from "@codemirror/lint";
import { LanguageSupport } from "@codemirror/language";
import {
  Compartment,
  StateEffect,
  StateField,
  Transaction,
  type EditorState,
  type Extension,
  type Text,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, type ViewUpdate } from "@codemirror/view";
import { history, historyField, historyKeymap, undoDepth } from "@codemirror/commands";
import type { Diagnostic, MergeSides, MergeVersions } from "@/bindings";
import { embeddedEditorExtensions, scrollbarMarks, type ScrollbarMark } from "@/editor/api";
import { usePaneFind } from "@/editor/core/view/paneFind";
import { diagnosticMarks, diagnosticsExtension, toLintDiagnostics, type ProblemMark } from "@/editor/lsp/diagnostics";
import { formatAsFile, snapshotImports } from "@/editor/lsp/format";
import { hoverExtension } from "@/editor/lsp/hover";
import { lspTheme } from "@/editor/lsp/theme";
import { javaUnresolvedTypeClass } from "@/editor/lsp/unresolvedTypes";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx, useTxTemplate } from "@/platform/i18n";
import { applyProfileMixed, inspectionProfile, subscribeInspectionProfile } from "@/platform/inspections";
import { call, commands, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { hasInvokeRoute } from "@/platform/tauriCore";
import { copyText } from "@/ui/selectableText";
import { Button, Spinner, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { confirmDiscardMergeResult } from "@/workbench/mergeResult";
import { blameSlot, toggleAnnotations } from "./blame";
import { diffAppearance, diffBreadcrumbs, documentTooltips, firstLineOf, languageFor, viewerBase } from "./cm";
import {
  applyDiffFontZoom,
  currentDiffSurfaceFontZoom,
  DiffFontZoomIndicator,
  useDiffFontZoomSurface,
} from "./diffFontZoom";
import { loadDiffOptions, saveDiffOptions } from "./diffOptions";
import { codeSoftWraps, softWrapActive } from "@/editor/core/cm/prefs";
import { editorPrefs } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { registerSoftWrapSurface } from "@/workbench/softWrap";
import { confirmDialog } from "./dialogs";
import { focusedDiffNavigator, setFocusedDiffNavigator, type DiffNavigator } from "./diffNavigator";
import { bindDividerWheel } from "./diffScroll";
import { mergeFolds } from "./mergeFolding";
import { loadMergeOptions, saveMergeOptions, type MergeOptions } from "./mergeOptions";
import { mergeDividers } from "./mergeDividers";
import { MergeNavigation, syncMergeScroll } from "./mergeScroll";
import { mergeTitles } from "./conflicts";
import { acceptConflictSide, showRemainingConflicts } from "./conflictsUi";
import {
  mergeChanged,
  mergeStripe,
  mergeTheme,
  mergeWords,
  resultControls,
  resultMarks,
  setMergeWords,
  sideControls,
  sideMarks,
  syncSide,
  type MergeControls,
} from "./mergeGutters";
import { COMPARISONS, showCompareMenu, showResultMenu, showSettingsMenu, showSideMenu } from "./mergeMenus";
import { mergeImports, resolveImportConflicts } from "./mergeJavaImports";
import { openDiffOverEditor } from "./diffInput";
import {
  clearFocusedMergeEditor,
  refreshMergeActions,
  setFocusedMergeEditor,
  type MergeActionHost,
  type MergeCommand,
} from "./mergeActions";
import {
  applyNonConflicting,
  applyTo,
  canApply,
  changesSide,
  changesIn,
  changesInSide,
  resolveSimple,
  revertResolved,
  mergeField,
  mergeHistory,
  startMerge,
  summarize,
  unresolved,
  type MergeChange,
  type MergeAction,
  type MergeSide,
  type MergeSummary,
} from "./mergeModel";
import { MergeFooter, MergeToolbar } from "./MergeToolbar";
import {
  conflictStateInVcs,
  mergeDraft,
  setMergeDraft,
  trackMountedMergeEditor,
  type LoadedMergeState,
} from "./mergeSync";
import { baseName } from "./model";
import { errorMessage, runOp, writeFileText } from "./ops";
import { markConflictsResolved, repoOf, useVcs, vcsKindOf, type VcsState } from "./store";
import styles from "./MergeEditor.module.css";

import type { MergeData } from "./mergeKind";
import { readClipboardPlainText } from "@/platform/clipboard";
export { MERGE_KIND, mergeInput, type MergeData } from "./mergeKind";

/** Until the result is built: nothing to step through, and no "all processed" notice yet. */
const NOTHING_LEFT: MergeSummary = {
  pending: 0,
  conflicts: 0,
  left: false,
  all: false,
  right: false,
  simple: false,
  revert: false,
};

// IntelliJ's "Automatically apply non-conflicting changes" (Tools | Diff & Merge); off by default.
const AUTO_APPLY_KEY = "openidea.merge.autoApplyNonConflicting";
const readAutoApply = () => {
  try {
    return localStorage.getItem(AUTO_APPLY_KEY) === "true";
  } catch {
    return false;
  }
};
const writeAutoApply = (on: boolean) => {
  try {
    localStorage.setItem(AUTO_APPLY_KEY, String(on));
  } catch {
    // The choice then lasts only until the editor closes.
  }
};

// IntelliJ's "Resolve Conflicts in Import Statements" (Tools | Diff & Merge); off by default.
const RESOLVE_IMPORTS_KEY = "openidea.merge.resolveImportConflicts";
const readResolveImports = () => {
  try {
    return localStorage.getItem(RESOLVE_IMPORTS_KEY) === "true";
  } catch {
    return false;
  }
};
const writeResolveImports = (on: boolean) => {
  try {
    localStorage.setItem(RESOLVE_IMPORTS_KEY, String(on));
  } catch {
    // The choice then lasts only until the editor closes.
  }
};

/** A file without a language; one value, so finding none again doesn't rebuild the panes. */
const NO_LANGUAGE: Extension = [];

type MergePane = MergeSide | "result";
type ExternalResolution = "closed" | "dirty" | "changed" | null;

function isBinaryConflict(v: MergeVersions): boolean {
  return !!v.binary || [v.base, v.ours, v.theirs].some((text) => text?.includes("\0"));
}

function hasNoConflictStages(v: MergeVersions, binaryContent: boolean): boolean {
  return !binaryContent && v.base === null && v.ours === null && v.theirs === null;
}

function sameMergeSides(a: MergeSides, b: MergeSides): boolean {
  return (
    a.operation === b.operation &&
    a.reversed === b.reversed &&
    a.branch === b.branch &&
    a.commit === b.commit &&
    a.otherBranch === b.otherBranch
  );
}

function sameConflictVersions(loaded: LoadedMergeState | null, v: MergeVersions, binaryContent: boolean): boolean {
  return (
    !binaryContent &&
    loaded !== null &&
    loaded.base === v.base &&
    loaded.ours === (v.ours ?? "") &&
    loaded.theirs === (v.theirs ?? "") &&
    sameMergeSides(loaded.sides, v.sides)
  );
}

/** The panes as the find bars number them. */
const FIND_PANES: readonly MergePane[] = ["left", "result", "right"];
const RESULT_DIAGNOSTICS_DELAY = 400;

const setResultDiagMarks = StateEffect.define<readonly ProblemMark[]>();

const resultDiagMarksField = StateField.define<readonly ProblemMark[]>({
  create: () => [],
  update(marks, tr) {
    for (const e of tr.effects) if (e.is(setResultDiagMarks)) return e.value;
    if (!tr.docChanged || !marks.length) return marks;
    return marks.map((m) => {
      const from = tr.changes.mapPos(m.from);
      return { ...m, from, to: Math.max(from, tr.changes.mapPos(m.to)) };
    });
  },
  provide: (f) => scrollbarMarks.from(f, (marks): readonly ScrollbarMark[] => marks),
});

/**
 * Pulls LSP diagnostics for the merge result's unsaved text snapshot (debounced, cancellable)
 * without publishing to Problems or modifying the open document.
 */
export function mergeResultDiagnostics(path: string, isJava: boolean, delay = RESULT_DIAGNOSTICS_DELAY): Extension {
  return [
    diagnosticsExtension(),
    resultDiagMarksField,
    hoverExtension(),
    lspTheme,
    documentTooltips,
    ViewPlugin.define((view) => {
      if (!isTauri() && !hasInvokeRoute()) return {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      let inFlight: ReturnType<typeof nextRequestId> | null = null;
      let seq = 0;
      let destroyed = false;
      let lastItems: Diagnostic[] = [];
      let lastDoc: Text | null = null;

      const cancelInFlight = () => {
        if (inFlight === null) return;
        const id = inFlight;
        inFlight = null;
        void commands.cancelRequest(id).catch(() => {});
      };

      const applyItems = (items: Diagnostic[], doc: Text) => {
        if (destroyed || view.state.doc !== doc) return;
        const filtered = applyProfileMixed(inspectionProfile(), items);
        const lint = toLintDiagnostics(doc, filtered, undefined, isJava ? javaUnresolvedTypeClass : undefined);
        const tr = setDiagnostics(view.state, lint);
        view.dispatch({
          ...tr,
          effects: [...[tr.effects ?? []].flat(), setResultDiagMarks.of(diagnosticMarks(lint))],
        });
      };

      const run = async () => {
        const mine = ++seq;
        const doc = view.state.doc;
        cancelInFlight();
        const request = (inFlight = nextRequestId());
        try {
          const items = await call(commands.lspSnapshotDiagnostics(path, doc.toString(), request));
          if (inFlight === request) inFlight = null;
          if (destroyed || mine !== seq || view.state.doc !== doc) return;
          lastItems = items;
          lastDoc = doc;
          applyItems(items, doc);
        } catch {
          if (inFlight === request) inFlight = null;
          // Background diagnostics fail silently (cancelled or no language server).
        }
      };

      const schedule = () => {
        clearTimeout(timer);
        cancelInFlight();
        seq++;
        timer = setTimeout(() => void run(), delay);
      };

      schedule();
      const offServer = onIdeEvent("languageServer", (e) => {
        if (e.status === "ready") schedule();
      });
      const offProfile = subscribeInspectionProfile(() => {
        if (lastDoc) applyItems(lastItems, lastDoc);
      });

      return {
        update(u: ViewUpdate) {
          if (u.docChanged) schedule();
        },
        destroy() {
          destroyed = true;
          clearTimeout(timer);
          cancelInFlight();
          seq++;
          offServer();
          offProfile();
        },
      };
    }),
  ];
}

export function MergeEditor({ input }: { input: EditorInput }) {
  const { path } = input.data as MergeData;
  const [draft] = useState(() => mergeDraft(input.key));
  const [state, setState] = useState<LoadedMergeState | null>(draft?.versions ?? null);
  const stateRef = useRef<LoadedMergeState | null>(state);
  const [binary, setBinary] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lang, setLang] = useState<Extension | null>(null);
  const [summary, setSummary] = useState<MergeSummary>(NOTHING_LEFT);
  const [options, setOptions] = useState(() =>
    draft ? { ...loadMergeOptions(), ignore: draft.ignore } : loadMergeOptions(),
  );
  const [appearanceSlot] = useState(() => new Compartment());
  const [foldSlot] = useState(() => new Compartment());
  const [autoApply, setAutoApply] = useState(readAutoApply);
  const [resolveImports, setResolveImports] = useState(() => draft?.resolveImports ?? readResolveImports());
  const [resolved, setResolved] = useState(false);
  const [externalResolution, setExternalResolution] = useState<ExternalResolution>(draft ? "changed" : null);
  const externalResolutionRef = useRef<ExternalResolution>(externalResolution);
  const setLoadedState = useCallback((next: LoadedMergeState | null) => {
    stateRef.current = next;
    setState(next);
  }, []);
  const setExternalState = useCallback((next: ExternalResolution) => {
    externalResolutionRef.current = next;
    setExternalResolution(next);
  }, []);
  const stale = externalResolution !== null;
  const accepting = useRef(false);
  const resolving = useRef(false);
  const resolvedRef = useRef(false);
  const loadSeq = useRef(0);
  const paneId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const {
    surfaceKey: fontZoomKey,
    fontZoom,
    indicator: zoomIndicator,
  } = useDiffFontZoomSurface(rootRef, {
    enabled: !binary,
  });
  const paneRef = useRef<MergePane>("result");
  const [actionHost] = useState<MergeActionHost>(() => ({
    enabled: () => false,
    run: () => {},
    options: () => options,
    autoApply: () => false,
    resolveImportConflicts: () => false,
  }));
  const oursRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const theirsRef = useRef<HTMLDivElement>(null);
  const leftDividerRef = useRef<HTMLDivElement>(null);
  const rightDividerRef = useRef<HTMLDivElement>(null);
  const leftHandleRef = useRef<HTMLDivElement>(null);
  const rightHandleRef = useRef<HTMLDivElement>(null);
  const resultView = useRef<EditorView | null>(null);
  const [navigation] = useState(() => new MergeNavigation());
  const oursView = useRef<EditorView | null>(null);
  const theirsView = useRef<EditorView | null>(null);
  const paneView = useCallback(
    (pane: MergePane) => (pane === "left" ? oursView : pane === "right" ? theirsView : resultView).current,
    [],
  );

  // Find (⌘F / ⌘R / ⌘G): the editor's find bar over each pane, as in IDEA's merge dialog.
  const find = usePaneFind(`merge:${paneId}`, rootRef, (pane) => paneView(FIND_PANES[pane]!), 1);
  const { keys: findPaneKeys, reset: resetFind } = find;
  // Shared with the diff viewer's soft-wrap mode; follow-editor uses the editor's file patterns.
  const editorSoftWrap = useProject((s) => softWrapActive(s.settings?.editor?.softWrap, editorPrefs(s.settings), path));
  const softWrapIndent = useProject((s) => editorPrefs(s.settings).general.softWrapIndent);
  const [savedSoftWrap, setSavedSoftWrap] = useState(() => loadDiffOptions().softWrap);
  const softWrap = savedSoftWrap === "follow-editor" ? editorSoftWrap : savedSoftWrap === "wrap";
  const wrapRef = useRef({ on: softWrap, indent: softWrapIndent });
  useEffect(() => {
    wrapRef.current = { on: softWrap, indent: softWrapIndent };
  }, [softWrap, softWrapIndent]);
  const [wrapSlot] = useState(() => new Compartment());
  const toggleSoftWrap = useCallback(() => {
    const next = wrapRef.current.on ? "no-wrap" : "wrap";
    saveDiffOptions({ ...loadDiffOptions(), softWrap: next });
    setSavedSoftWrap(next);
  }, []);
  const autoApplyRef = useRef(autoApply);
  useEffect(() => {
    autoApplyRef.current = autoApply;
  }, [autoApply]);
  const java = lang instanceof LanguageSupport && lang.language.name === "java";
  const kotlin = /\.kts?$/i.test(path);
  const supportsImportResolve = java || kotlin;
  const txt = useTxTemplate();
  const titles = mergeTitles(state?.sides);

  const load = useCallback(
    async (cancelled?: () => boolean) => {
      const seq = ++loadSeq.current;
      try {
        const v = await call(commands.vcsConflictVersions(path));
        if (seq !== loadSeq.current || cancelled?.()) return;
        const binaryContent = isBinaryConflict(v);
        if (hasNoConflictStages(v, binaryContent)) {
          setError(null);
          if (mergeDraft(input.key)) {
            setExternalState("dirty");
          } else {
            setBinary(false);
            setLoadedState(null);
            setExternalState("closed");
            void editorService().closeInput?.(input.key);
          }
          return;
        }
        setMergeDraft(input.key, null);
        setExternalState(null);
        setBinary(binaryContent);
        setError(null);
        if (binaryContent) {
          setLoadedState(null);
          return;
        }
        setLoadedState({
          ours: v.ours ?? "",
          theirs: v.theirs ?? "",
          base: v.base,
          sides: v.sides,
        });
      } catch (e) {
        if (seq !== loadSeq.current || cancelled?.()) return;
        setBinary(false);
        setError(errorMessage(e));
      }
    },
    [input.key, path, setExternalState, setLoadedState],
  );

  useEffect(() => trackMountedMergeEditor(input.key), [input.key]);

  useEffect(() => {
    let alive = true;
    const recheck = async () => {
      const seq = ++loadSeq.current;
      try {
        const v = await call(commands.vcsConflictVersions(path));
        if (!alive || seq !== loadSeq.current) return;
        const binaryContent = isBinaryConflict(v);
        if (hasNoConflictStages(v, binaryContent)) {
          if (mergeDraft(input.key)) {
            setExternalState("dirty");
          } else {
            setBinary(false);
            setLoadedState(null);
            setExternalState("closed");
            void editorService().closeInput?.(input.key);
          }
          return;
        }
        if (sameConflictVersions(stateRef.current, v, binaryContent)) {
          setExternalState(null);
          return;
        }
        if (mergeDraft(input.key)) {
          setExternalState("changed");
        } else {
          setExternalState(null);
          setError(null);
          setBinary(binaryContent);
          setLoadedState(
            binaryContent
              ? null
              : {
                  ours: v.ours ?? "",
                  theirs: v.theirs ?? "",
                  base: v.base,
                  sides: v.sides,
                },
          );
        }
      } catch {
        if (!alive || seq !== loadSeq.current) return;
        setExternalState("changed");
      }
    };
    const sync = (vcs: VcsState) => {
      if (!alive) return;
      const conflict = conflictStateInVcs(vcs, path);
      if (conflict === "unknown") return;
      if (conflict === "conflicted") {
        if (externalResolutionRef.current === "dirty") void recheck();
        return;
      }
      if (resolvedRef.current || resolving.current || accepting.current) return;
      loadSeq.current++;
      if (mergeDraft(input.key)) {
        setExternalState("dirty");
      } else {
        setExternalState("closed");
        void editorService().closeInput?.(input.key);
      }
    };
    const off = useVcs.subscribe((next, prev) => {
      if (
        next.byPath !== prev.byPath ||
        next.roots !== prev.roots ||
        next.statusLoaded !== prev.statusLoaded ||
        next.available !== prev.available
      ) {
        sync(next);
      }
    });
    // A remounted draft can only be applied if the same versions are still conflicted.
    void Promise.resolve().then(() => {
      if (alive) return draft ? recheck() : load(() => !alive);
    });
    if (conflictStateInVcs(useVcs.getState(), path) === "resolved") {
      void Promise.resolve().then(() => sync(useVcs.getState()));
    }
    return () => {
      alive = false;
      off();
    };
  }, [input.key, path, setExternalState, setLoadedState, draft, load]);
  // From a side's first line (hashbang-only scripts): the file on disk may start with a conflict marker.
  const firstLine = state ? firstLineOf(state.ours || state.theirs) : undefined;
  useEffect(() => {
    if (firstLine === undefined) return;
    let alive = true;
    void languageFor(path, firstLine).then((l) => alive && setLang(() => l ?? NO_LANGUAGE));
    return () => {
      alive = false;
    };
  }, [path, firstLine]);

  const start = useMemo(
    () => state && startMerge(state.ours, state.base ?? "", state.theirs, options.ignore),
    [state, options.ignore],
  );
  useEffect(() => {
    if (!state || !start || lang === null || !oursRef.current || !resultRef.current || !theirsRef.current) return;
    const change = (index: number, action: MergeAction) => {
      setFocusedMergeEditor(actionHost);
      void executeAction("merge.change", { indexes: [index], action });
    };
    const controls: MergeControls = {
      accept: (index, side, resolve) => change(index, { type: "accept", side, resolve }),
      ignore: (index, side, resolve) => change(index, { type: "ignore", side: resolve ? null : side }),
      resolveAutomatically: (index) => change(index, { type: "auto", side: "base" }),
    };
    const wrap = () => wrapSlot.of(codeSoftWraps(wrapRef.current.on, wrapRef.current.indent));
    const findKeys = (pane: MergePane) => findPaneKeys(FIND_PANES.indexOf(pane));
    const side = (which: MergeSide): Extension[] => [
      // The left pane's gutter is on its right, by the divider, as in the side-by-side diff.
      viewerBase({
        readOnly: true,
        path,
        fontZoom: currentDiffSurfaceFontZoom(fontZoomKey),
        lineNumbers: which === "left" ? "after" : true,
        findBar: true,
      }),
      findKeys(which),
      wrap(),
      lang,
      blameSlot(),
      EditorView.updateListener.of((u) => {
        if (u.selectionSet) refreshMergeActions(actionHost);
      }),
      sideMarks(which, null),
      foldSlot.of([]),
      appearanceSlot.of([]),
      sideControls(which, controls),
      mergeStripe(which),
      mergeTheme,
    ];
    const ours = new EditorView({ doc: state.ours, parent: oursRef.current, extensions: side("left") });
    const theirs = new EditorView({ doc: state.theirs, parent: theirsRef.current, extensions: side("right") });
    const saved = mergeDraft(input.key);
    const previous = saved?.versions === state ? saved.result : null;
    const result: EditorView = new EditorView({
      doc: previous?.doc ?? start.text,
      selection: previous?.selection,
      parent: resultRef.current,
      extensions: [
        viewerBase({ readOnly: false, path, fontZoom: currentDiffSurfaceFontZoom(fontZoomKey), findBar: true }),
        findKeys("result"),
        wrap(),
        history(),
        keymap.of(historyKeymap),
        previous ? historyField.init(() => previous.field(historyField)) : [],
        mergeField.init(() => previous?.field(mergeField) ?? start.changes),
        mergeHistory,
        embeddedEditorExtensions(path),
        formatAsFile.of(path),
        mergeResultDiagnostics(path, java),
        snapshotImports.of(mergeImports(java)),
        lang,
        resultMarks(null),
        foldSlot.of([]),
        appearanceSlot.of([]),
        mergeStripe("result"),
        resultControls(controls),
        mergeTheme,
        EditorView.updateListener.of((u) => {
          if (u.selectionSet || mergeChanged(u)) refreshMergeActions(actionHost);
          if (!mergeChanged(u)) return;
          setMergeDraft(
            input.key,
            undoDepth(u.state) ? { versions: state, ignore: options.ignore, resolveImports, result: u.state } : null,
          );
          const changes = u.state.field(mergeField);
          ours.dispatch({ effects: syncSide.of(changes) });
          theirs.dispatch({ effects: syncSide.of(changes) });
          setSummary(summarize(u.state));
        }),
      ],
    });
    resultView.current = result;
    oursView.current = ours;
    theirsView.current = theirs;
    ours.dispatch({ effects: syncSide.of(result.state.field(mergeField)) });
    theirs.dispatch({ effects: syncSide.of(result.state.field(mergeField)) });
    setSummary(summarize(result.state));
    if (!previous && autoApplyRef.current) {
      const spec = applyNonConflicting(result.state, "base");
      // The starting point, not a step to undo.
      if (spec) result.dispatch({ ...spec, annotations: Transaction.addToHistory.of(false) });
    }
    if (!previous && supportsImportResolve && resolveImports) {
      const spec = resolveImportConflicts(result.state, state.ours, state.theirs, kotlin);
      if (spec) result.dispatch({ ...spec, annotations: Transaction.addToHistory.of(false) });
    }
    const stopWheel = [leftHandleRef.current, rightHandleRef.current].map((handle) =>
      handle ? bindDividerWheel(handle, result) : undefined,
    );
    const left = leftDividerRef.current;
    const right = rightDividerRef.current;
    const stopDividers = left && right ? mergeDividers({ ours, result, theirs }, { left, right }) : () => {};
    return () => {
      navigation.interrupt();
      stopWheel.forEach((stop) => stop?.());
      stopDividers();
      const current = mergeDraft(input.key);
      if (current?.versions === state) {
        // Keep undo history and the conflict decisions without retaining the old views.
        const snapshot = result.state.update({ effects: StateEffect.reconfigure.of([mergeField, historyField]) }).state;
        setMergeDraft(input.key, { ...current, result: snapshot });
      }
      ours.destroy();
      theirs.destroy();
      result.destroy();
      // The bars searched the views just destroyed.
      resetFind();
      resultView.current = null;
      oursView.current = null;
      theirsView.current = null;
    };
  }, [
    input.key,
    options.ignore,
    state,
    lang,
    path,
    actionHost,
    supportsImportResolve,
    resolveImports,
    java,
    kotlin,
    start,
    foldSlot,
    appearanceSlot,
    fontZoomKey,
    wrapSlot,
    findPaneKeys,
    resetFind,
    navigation,
  ]);

  const { showWhitespaces, showLineNumbers, showIndentGuides, breadcrumbs } = options;
  useEffect(() => {
    const appearance = diffAppearance({ showWhitespaces, showLineNumbers, showIndentGuides });
    for (const view of [oursView.current, resultView.current, theirsView.current]) {
      view?.dispatch({ effects: appearanceSlot.reconfigure([appearance, diffBreadcrumbs(path, breadcrumbs)]) });
    }
  }, [
    start,
    lang,
    resolveImports,
    path,
    showWhitespaces,
    showLineNumbers,
    showIndentGuides,
    breadcrumbs,
    appearanceSlot,
  ]);

  // View-only settings must not recreate Result or reset its history.
  useEffect(() => {
    const [ours, result, theirs] = [oursView.current, resultView.current, theirsView.current];
    if (options.syncScroll && ours && result && theirs) return syncMergeScroll({ ours, result, theirs }, navigation);
  }, [start, lang, resolveImports, options.syncScroll, navigation]);

  useEffect(() => {
    const [ours, result, theirs] = [oursView.current, resultView.current, theirsView.current];
    if (!start || !ours || !result || !theirs) return;
    const views = [ours, result, theirs] as const;
    const folds = options.collapse ? mergeFolds(views, start.text, start.changes) : [];
    views.forEach((view, i) => view.dispatch({ effects: foldSlot.reconfigure(folds[i] ?? []) }));
  }, [start, lang, resolveImports, options.collapse, foldSlot, txt]);

  useEffect(() => {
    if (!state || !resultView.current) return;
    const words =
      options.highlight === "lines" || state.base === null
        ? null
        : mergeWords(state.base, state.ours, state.theirs, options.ignore);
    for (const view of [oursView.current, resultView.current, theirsView.current]) {
      view?.dispatch({ effects: setMergeWords.of(words) });
    }
  }, [state, lang, resolveImports, options.ignore, options.highlight]);

  useEffect(() => {
    for (const view of [oursView.current, resultView.current, theirsView.current]) {
      view?.dispatch({ effects: wrapSlot.reconfigure(codeSoftWraps(softWrap, softWrapIndent)) });
    }
  }, [softWrap, softWrapIndent, wrapSlot]);

  // View › Soft-Wrap (and the panes' context menus) toggle the merge tool's soft wraps.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !state) return;
    return registerSoftWrapSurface(root, { enabled: () => wrapRef.current.on, toggle: toggleSoftWrap });
  }, [state, toggleSoftWrap]);

  useEffect(() => {
    applyDiffFontZoom([oursView.current, resultView.current, theirsView.current], fontZoom);
  }, [fontZoom]);

  /**
   * Puts the caret at a change, brings it into view and focuses the pane: CodeMirror draws the
   * caret only in a focused editor, so a move made by a toolbar button would be invisible.
   */
  const moveTo = (view: EditorView, at: number) => {
    view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    view.focus();
  };

  const goto = (dir: 1 | -1) => {
    const result = resultView.current;
    const side = paneRef.current;
    const active = paneView(side);
    if (!result || !active) return;
    const open = unresolved(result.state).filter((c) => side === "result" || changesSide(c, side));
    if (!open.length) return;
    const head = active.state.selection.main.head;
    const offset = (c: MergeChange) =>
      side === "result" ? c.from : side === "left" ? c.leftRange[0] : c.rightRange[0];
    if (dir === -1) open.reverse();
    const target = open.find((c) => (offset(c) - head) * dir > 0) ?? open[0]!;
    navigation.lead(side === "result" ? "result" : side === "left" ? "ours" : "theirs");
    // Explicit navigation reveals the matching location even with scrolling unlinked.
    for (const [pane, at] of [
      ["left", target.leftRange[0]],
      ["result", target.from],
      ["right", target.rightRange[0]],
    ] as const) {
      if (pane !== side)
        paneView(pane)?.dispatch({
          selection: { anchor: at },
          effects: EditorView.scrollIntoView(at, { y: "center" }),
        });
    }
    moveTo(active, offset(target));
  };

  /** Runs a command on the result; `reveal` then moves to what is left to decide. */
  const command = (make: (s: EditorState) => TransactionSpec | null, reveal = false) => {
    const v = resultView.current;
    const spec = v && make(v.state);
    if (!v || !spec) return;
    // Map the viewport through a single edit so a growing result doesn't pull it down to the new bottom.
    if (reveal) v.dispatch(spec);
    else v.dispatch({ effects: v.scrollSnapshot() }, spec);
    const first = reveal ? unresolved(v.state)[0] : undefined;
    if (first) moveTo(v, first.from);
  };

  const closeResolved = async () => {
    setMergeDraft(input.key, null);
    resolvedRef.current = true;
    setResolved(true);
    await editorService().closeInput?.(input.key);
    showRemainingConflicts(path);
  };

  /** Saves the edited merge result as text and marks the conflict resolved (`git add`, `svn resolve`). */
  const writeResolved = async (text: string) => {
    resolving.current = true;
    try {
      const ok = await runOp(
        tx`Resolve ${baseName(path)}`,
        async () => {
          await writeFileText(path, text, { save: true, exact: true });
          // Git stages the result; another system marks the file resolved (`svn resolve`).
          await call(vcsKindOf(repoOf(path)) === "git" ? commands.vcsStage([path]) : commands.vcsMarkResolved([path]));
          markConflictsResolved([path]);
          return true;
        },
        { success: tx`${baseName(path)}: conflicts resolved` },
      );
      if (ok) await closeResolved();
    } finally {
      resolving.current = false;
    }
  };

  const apply = async () => {
    const v = resultView.current;
    if (!v || stale) return;
    const remaining = unresolved(v.state).length;
    if (
      remaining > 0 &&
      !(await confirmDialog({
        title: "Unresolved Changes",
        message:
          remaining === 1
            ? tx`${remaining} change is unresolved and keeps the base text. Save and mark the file as resolved anyway?`
            : tx`${remaining} changes are unresolved and keep the base text. Save and mark the file as resolved anyway?`,
        okLabel: "Mark Resolved",
      }))
    )
      return;
    const separator = (state?.base ?? state?.ours ?? state?.theirs ?? "").includes("\r\n") ? "\r\n" : "\n";
    await writeResolved(v.state.doc.sliceString(0, undefined, separator));
  };

  /** Whether the user decided or edited anything: what Accept and Cancel ask about. */
  const modified = () => {
    const v = resultView.current;
    return !!v && undoDepth(v.state) > 0;
  };

  /** Accept Yours / Accept Theirs: that version as it is, whatever was done in the result. */
  const acceptSide = async (side: MergeSide) => {
    if ((!state && !binary) || accepting.current || stale) return;
    accepting.current = true;
    try {
      if (
        modified() &&
        !(await confirmDialog({
          title: side === "left" ? "Accept Yours" : "Accept Theirs",
          message: "The result was changed. Discard the changes and take this version as it is?",
          okLabel: "Discard Changes",
          danger: true,
        }))
      )
        return;
      if (await acceptConflictSide([path], side === "left" ? "ours" : "theirs")) await closeResolved();
    } finally {
      accepting.current = false;
    }
  };

  const cancel = async (discard = false) => {
    if (!discard && modified() && !(await confirmDiscardMergeResult())) return;
    // The user has already confirmed, so the tab close guard need not ask again.
    const pending = mergeDraft(input.key);
    setMergeDraft(input.key, null);
    if (!(await editorService().closeInput?.(input.key)) && pending) setMergeDraft(input.key, pending);
  };

  // Next / Previous Difference (F7 / Shift+F7 by default) jump between changes through
  // the keymap, as in the diff viewer.
  // Navigation reads live pane refs.
  const [nav] = useState<DiffNavigator>(() => ({
    next: () => goto(1),
    prev: () => goto(-1),
    jumpToSource: () => void editorService().openFile(path, { focus: true }),
    applyChange: (source) => {
      const id = source === "a" ? "acceptLeft" : "acceptRight";
      if (!actionHost.enabled(id)) return false;
      void actionHost.run(id);
      return true;
    },
    file: () => {},
    showSettings: () => void actionHost.run("settings"),
    focusOpposite: () => false,
    close: () => false,
    swapSides: () => false,
    showInExternalTool: () => false,
  }));
  useEffect(
    () => () => {
      if (focusedDiffNavigator() === nav) {
        setFocusedDiffNavigator(null);
        setContext("diffEditorFocus", false);
      }
    },
    [nav],
  );

  const setAutoApplyNonConflicting = (on: boolean) => {
    setAutoApply(on);
    writeAutoApply(on);
    if (on) command((s) => applyNonConflicting(s, "base"), true);
  };

  const confirmRestart = async () => {
    if (stale) return false;
    if (!modified()) return true;
    const view = resultView.current;
    return (
      (await confirmDialog({
        title: "Restart Merge",
        message: "Changing this setting requires restarting the merge. Discard the changes made in Result?",
        okLabel: "Discard Changes and Restart Merge",
        danger: true,
      })) &&
      view === resultView.current &&
      !externalResolutionRef.current
    );
  };

  const updateOptions = async (patch: Partial<MergeOptions>) => {
    const next = { ...options, ...patch };
    if (next.ignore !== options.ignore) {
      if (!(await confirmRestart())) return;
      setMergeDraft(input.key, null);
    }
    setOptions(next);
    saveMergeOptions(next);
  };

  const activePane = () => {
    const which = paneRef.current;
    return (which === "left" ? oursView : which === "right" ? theirsView : resultView).current;
  };

  const selectionDecision = (id: MergeCommand) => {
    const view = activePane();
    const result = resultView.current;
    if (!view || !result) return null;
    const { from, to } = view.state.selection.main;
    const side = paneRef.current;
    const indexes =
      side === "result"
        ? changesIn(result.state, from, to)
        : changesInSide(result.state, side, view.state.doc, from, to);
    let action: MergeAction;
    if (id === "resolveAutomatically") action = { type: "auto", side: "base" };
    else if (id === "ignore") action = { type: "ignore", side: side === "result" ? null : side };
    else if (id === "resolveUsingYours" || id === "resolveUsingTheirs")
      action = { type: "accept", side: id === "resolveUsingYours" ? "left" : "right", resolve: true };
    else if (id === "acceptLeft" || id === "acceptRight") {
      const source = id === "acceptLeft" ? "left" : "right";
      if (side !== "result" && side !== source) return null;
      action = { type: "accept", side: source, resolve: false };
    } else if (id === "accept" && side !== "result") action = { type: "accept", side, resolve: false };
    else return null;
    return { indexes, action };
  };

  const enabled = (id: MergeCommand) => {
    if (id === "cancel") return !resolved;
    if (id === "reload") return !resolved && externalResolution !== "dirty" && externalResolution !== "closed";
    if (resolved) return false;
    if (stale && (id === "apply" || id === "acceptYours" || id === "acceptTheirs")) return false;
    if (binary) return id === "acceptYours" || id === "acceptTheirs";
    const v = resultView.current;
    if (!v || error) return false;
    switch (id) {
      case "applyLeft":
        return summary.left;
      case "applyAll":
        return summary.all;
      case "applyRight":
        return summary.right;
      case "resolveSimple":
        return summary.simple;
      case "revert":
        return summary.revert;
      case "acceptLeft":
      case "acceptRight":
      case "accept":
      case "resolveUsingYours":
      case "resolveUsingTheirs":
      case "ignore":
      case "resolveAutomatically": {
        const decision = selectionDecision(id);
        return !!decision?.indexes.some((i) => canApply(v.state.doc, v.state.field(mergeField)[i]!, decision.action));
      }
      case "annotate":
        return paneRef.current !== "result";
      case "cut":
        return paneRef.current === "result" && !v.state.selection.main.empty;
      case "copy":
        return !!activePane() && !activePane()!.state.selection.main.empty;
      case "paste":
        return paneRef.current === "result";
      case "resolveImportConflicts":
        return supportsImportResolve;
      default:
        return true;
    }
  };

  const menuPosition = (name: "compare" | "settings") => {
    const button = rootRef.current?.querySelector(`[data-merge-menu="${name}"]`);
    // WebKit can open a toolbar menu before its editor has ever received focus.
    if (button instanceof HTMLButtonElement) button.focus({ preventScroll: true });
    const rect = (button ?? rootRef.current)?.getBoundingClientRect();
    return { clientX: rect?.left ?? 0, clientY: rect?.bottom ?? 0 };
  };

  const runAction = async (id: MergeCommand, arg?: unknown) => {
    switch (id) {
      case "applyLeft":
        return command((s) => applyNonConflicting(s, "left"), true);
      case "applyAll":
        return command((s) => applyNonConflicting(s, "base"), true);
      case "applyRight":
        return command((s) => applyNonConflicting(s, "right"), true);
      case "resolveSimple":
        return command(resolveSimple, true);
      case "revert": {
        const view = resultView.current;
        if (
          view &&
          (await confirmDialog({
            title: "Confirm Revert",
            message: "Revert all resolved changes to the base version? Unresolved changes will be kept.",
            okLabel: "Revert",
          })) &&
          view === resultView.current
        )
          command(revertResolved, true);
        return;
      }
      case "acceptYours":
        return acceptSide("left");
      case "acceptTheirs":
        return acceptSide("right");
      case "apply":
        return apply();
      case "cancel":
        return cancel();
      case "reload":
        if (
          modified() &&
          !(await confirmDialog({
            title: "Reload from Disk",
            message: "Discard changes made in Result and reload the conflict from disk?",
            okLabel: "Discard Changes and Reload",
            danger: true,
          }))
        )
          return;
        return load();
      case "compare":
        return showCompareMenu(menuPosition("compare"));
      case "settings":
        return showSettingsMenu(menuPosition("settings"), { softWrap, toggleSoftWrap });
      case "autoApply":
        return setAutoApplyNonConflicting(!autoApply);
      case "resolveImportConflicts":
        if (supportsImportResolve && (await confirmRestart())) {
          setMergeDraft(input.key, null);
          setResolveImports(!resolveImports);
          writeResolveImports(!resolveImports);
        }
        return;
      case "showWhitespaces":
      case "showLineNumbers":
      case "showIndentGuides":
        return updateOptions({ [id]: !options[id] });
      case "breadcrumbsTop":
        return updateOptions({ breadcrumbs: "top" });
      case "breadcrumbsBottom":
        return updateOptions({ breadcrumbs: "bottom" });
      case "breadcrumbsHidden":
        return updateOptions({ breadcrumbs: "hidden" });
      case "collapse":
        return updateOptions({ collapse: !options.collapse });
      case "syncScroll":
        return updateOptions({ syncScroll: !options.syncScroll });
      case "ignoreNone":
        return updateOptions({ ignore: "none" });
      case "ignoreTrim":
        return updateOptions({ ignore: "trim" });
      case "ignoreWhitespace":
        return updateOptions({ ignore: "whitespace" });
      case "highlightLines":
        return updateOptions({ highlight: "lines" });
      case "highlightWords":
        return updateOptions({ highlight: "words" });
      case "acceptLeft":
      case "acceptRight":
      case "accept":
      case "resolveUsingYours":
      case "resolveUsingTheirs":
      case "ignore":
      case "resolveAutomatically": {
        const decision = selectionDecision(id);
        if (decision) command((s) => applyTo(s, decision.indexes, decision.action));
        return;
      }
      case "change": {
        const change = arg as { indexes: number[]; action: MergeAction } | undefined;
        if (change) command((s) => applyTo(s, change.indexes, change.action));
        return;
      }
      case "annotate": {
        const which = paneRef.current;
        const view = activePane();
        if (!state || !view || which === "result") return;
        const isHead = which === "left" ? !state.sides.reversed : state.sides.reversed;
        await toggleAnnotations(
          view,
          path,
          which === "left" ? state.ours : state.theirs,
          isHead ? "HEAD" : (state.sides.commit ?? "HEAD"),
        );
        return;
      }
      case "cut":
      case "copy":
      case "paste":
      case "selectAll": {
        const view = activePane();
        if (!view) return;
        const { from, to } = view.state.selection.main;
        if (id === "selectAll") view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
        else if (id === "paste") {
          const text = await readClipboardPlainText().catch(() => undefined);
          if (text !== undefined) view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.paste" });
        } else {
          await copyText(view.state.sliceDoc(from, to));
          if (id === "cut") view.dispatch({ changes: { from, to }, userEvent: "delete.cut" });
        }
        return;
      }
      default: {
        const v = resultView.current;
        if (!state || !v || !(id in COMPARISONS)) return;
        const versions = {
          yours: { text: state.ours, label: txt(titles.yours) },
          base: { text: state.base ?? "", label: tx("Base") },
          result: { text: v.state.doc.toString(), label: tx("Result") },
          theirs: { text: state.theirs, label: txt(titles.theirs) },
        };
        const [a, b] = COMPARISONS[id as keyof typeof COMPARISONS];
        // Over the merge tool, as IntelliJ IDEA opens them: a diff tab would replace this one and
        // reopening it would start again from the conflicted file, losing what was resolved.
        await openDiffOverEditor({
          path,
          left: { type: "text", ...versions[a] },
          right: { type: "text", ...versions[b] },
        });
      }
    }
  };

  useEffect(() => {
    Object.assign(actionHost, {
      enabled,
      run: runAction,
      options: () => options,
      autoApply: () => autoApply,
      resolveImportConflicts: () => resolveImports,
    });
    refreshMergeActions(actionHost);
  });

  useEffect(() => {
    // Popup focus belongs to the editor that opened it; a real focus change releases it.
    const onFocus = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (!rootRef.current?.contains(target) && !target?.closest("[data-popup], [role=dialog]"))
        clearFocusedMergeEditor(actionHost);
    };
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocus);
      clearFocusedMergeEditor(actionHost);
    };
  }, [actionHost]);

  const findBar = (pane: MergePane) => {
    const index = FIND_PANES.indexOf(pane);
    return find.isOpen(index) && <div className={styles.findRow}>{find.panel(index)}</div>;
  };

  const focusProps = {
    // WebKit doesn't focus a clicked button: focus then moves to the nearest focusable
    // ancestor, which must be this editor for the footer and toolbar buttons to keep it the
    // focused merge editor their actions run in.
    tabIndex: -1,
    onFocusCapture: (e: React.FocusEvent<HTMLDivElement>) => {
      const target = e.target as Node;
      if (oursRef.current?.contains(target)) paneRef.current = "left";
      else if (theirsRef.current?.contains(target)) paneRef.current = "right";
      else if (resultRef.current?.contains(target)) paneRef.current = "result";
      setFocusedMergeEditor(actionHost);
      setFocusedDiffNavigator(nav);
      setContext("diffEditorFocus", true);
    },
    onBlurCapture: (e: React.FocusEvent<HTMLDivElement>) => {
      const target = e.relatedTarget as Element | null;
      if (e.currentTarget.contains(target) || target?.closest("[data-popup], [role=dialog]")) return;
      clearFocusedMergeEditor(actionHost);
      if (focusedDiffNavigator() === nav) {
        setFocusedDiffNavigator(null);
        setContext("diffEditorFocus", false);
      }
    },
  };

  if (resolved)
    return (
      <div className={styles.message}>
        {tx`${baseName(path)} has been resolved and staged.`}
        <Button onClick={() => void editorService().openFile(path, { focus: true })}>
          <T>Open File</T>
        </Button>
      </div>
    );
  if (externalResolution === "closed")
    return (
      <div className={styles.message}>
        {tx`${baseName(path)} has no merge conflicts.`}
        <Button onClick={() => void editorService().openFile(path, { focus: true })}>
          <T>Open File</T>
        </Button>
      </div>
    );
  if (error)
    return (
      <div ref={rootRef} className={styles.message} {...focusProps}>
        {error}
        <Button onClick={() => void executeAction("merge.reload")}>
          <T>Retry</T>
        </Button>
      </div>
    );
  if (binary)
    return (
      <div ref={rootRef} className={styles.message} {...focusProps}>
        <T>Binary file. Choose which version to keep.</T>
        <div className={styles.binaryActions}>
          <Button onClick={() => void runAction("acceptYours")}>
            <T>Accept Yours</T>
          </Button>
          <Button onClick={() => void runAction("acceptTheirs")}>
            <T>Accept Theirs</T>
          </Button>
          <Button onClick={() => void runAction("cancel")}>
            <T>Cancel</T>
          </Button>
        </div>
      </div>
    );

  const yourTitle = txt(titles.yours);
  const resultTitle = tx("Result");
  const theirTitle = txt(titles.theirs);
  return (
    <div
      ref={rootRef}
      className={styles.root}
      {...focusProps}
      onWheelCapture={navigation.interrupt}
      onPointerDownCapture={navigation.interrupt}
      onKeyDownCapture={navigation.interrupt}
      onKeyDown={find.onKeyDown}
    >
      <MergeToolbar
        summary={summary}
        collapsed={options.collapse}
        step={goto}
        run={(c) => void runAction(c)}
        stale={externalResolution === "changed" ? "changed" : stale ? "resolved" : undefined}
      />
      {(externalResolution === "dirty" || externalResolution === "changed") && (
        <div className={styles.stale} role="status">
          <span className={styles.processedText}>
            {externalResolution === "changed" ? (
              <T>Merge conflicts changed on disk.</T>
            ) : (
              <T>This file no longer has merge conflicts.</T>
            )}
          </span>
          <div className={styles.staleActions}>
            {externalResolution === "changed" && (
              <button type="button" className={styles.processedLink} onClick={() => void load()}>
                <T>Discard and Reload</T>
              </button>
            )}
            <button
              type="button"
              className={styles.processedLink}
              onClick={() => void editorService().openFile(path, { focus: true })}
            >
              <T>Open File</T>
            </button>
            <button type="button" className={styles.processedLink} onClick={() => void cancel(true)}>
              <T>Discard and Close</T>
            </button>
          </div>
        </div>
      )}
      {!stale && state && lang !== null && summary !== NOTHING_LEFT && !summary.pending && (
        <div className={styles.processed} role="status">
          <span className={styles.processedText}>
            <T>All changes have been processed.</T>
          </span>
          <button type="button" className={styles.processedLink} onClick={() => void runAction("apply")}>
            <T>Save changes and finish merging</T>
          </button>
        </div>
      )}
      {!state || lang === null ? (
        <div className={styles.message}>
          <Spinner size={14} />
        </div>
      ) : null}
      <div className={styles.panes} hidden={!state || lang === null}>
        <SplitGroup className={styles.paneGroup} orientation="horizontal">
          <SplitPanel
            id={`${paneId}-yours`}
            role="region"
            aria-label={tx("Your version")}
            className={styles.sideColumn}
            minSize="18%"
            defaultSize="30%"
          >
            <div className={styles.paneTitle} title={yourTitle}>
              <span className={styles.branchTitle}>{yourTitle}</span>
              <span className={styles.sideTitle}>{tx("Your version")}</span>
            </div>
            {findBar("left")}
            <div
              ref={oursRef}
              className={styles.pane}
              onContextMenu={(e) => oursView.current && showSideMenu(e, oursView.current, "left")}
            />
          </SplitPanel>
          <SplitHandle elementRef={leftHandleRef} className={styles.divider} aria-label={tx("Resize left merge pane")}>
            <div ref={leftDividerRef} className={styles.band} aria-hidden />
          </SplitHandle>
          <SplitPanel id={`${paneId}-result`} role="region" aria-label={resultTitle} minSize="24%" defaultSize="40%">
            <div className={styles.resultTitle}>{resultTitle}</div>
            {findBar("result")}
            <div
              ref={resultRef}
              className={styles.pane}
              onContextMenu={(e) => resultView.current && showResultMenu(e, resultView.current)}
            />
          </SplitPanel>
          <SplitHandle
            elementRef={rightHandleRef}
            className={styles.divider}
            aria-label={tx("Resize right merge pane")}
          >
            <div ref={rightDividerRef} className={styles.band} aria-hidden />
          </SplitHandle>
          <SplitPanel
            id={`${paneId}-theirs`}
            role="region"
            aria-label={tx("Their version")}
            className={styles.sideColumn}
            minSize="18%"
            defaultSize="30%"
          >
            <div className={styles.paneTitle} title={theirTitle}>
              <span className={styles.branchTitle}>{theirTitle}</span>
              <span className={styles.sideTitle}>{tx("Their version")}</span>
            </div>
            {findBar("right")}
            <div
              ref={theirsRef}
              className={styles.pane}
              onContextMenu={(e) => theirsView.current && showSideMenu(e, theirsView.current, "right")}
            />
          </SplitPanel>
        </SplitGroup>
      </div>
      <MergeFooter run={(c) => void runAction(c)} disabled={stale} />
      <DiffFontZoomIndicator indicator={zoomIndicator} />
    </div>
  );
}
