/**
 * Proofreading › Typo: misspelt words of comments, strings and declared names
 * (the backend extracts and checks them off the UI thread), reported as
 * diagnostics of the `spelling` producer at the Typo level. Quick fixes:
 * "Change to…" (comments, literals, text: the word in place) or "Rename to…"
 * (a declared name: through Rename, so references follow), "Save 'word' to
 * project / application dictionary", and the inspection's options (→).
 */
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { isLibrarySource, onLibraryRootsChanged, whenSynced } from "@/editor/api";
import { call, commands, isCancelled, isTauri, nextRequestId, type RequestId } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import {
  inspectionOption,
  inspectionProfile,
  SPELLING_INSPECTION,
  SPELLING_OPTIONS,
  SPELLING_PRODUCER,
} from "@/platform/inspections";
import { intentionControls } from "@/platform/inspectionControls";
import type { Settings, SpellScope, TypoContext } from "@/bindings";
import type { MenuItem } from "@/ui";
import { holdFileDiagnostics, setFileDiagnostics } from "./diagnostics";
import { docOf } from "./lsp";
import { rangeToOffsets } from "./positions";
import { showHint } from "./hint";
import { caretAnchor, openPopup, type ListPopupItem } from "./popupStore";
import { renameNamePart } from "./rename";
import { tx } from "@/platform/i18n";

const CHECK_DELAY = 800;

interface PlacedTypo {
  from: number;
  to: number;
  word: string;
  context: TypoContext;
}

const setTypos = StateEffect.define<readonly PlacedTypo[]>();

/** A custom dictionary file changed on disk; the file is checked again. */
const dictionariesChanged = StateEffect.define<null>();

/** The last check's typos, mapped through later edits (for the quick fixes). */
const typosField = StateField.define<readonly PlacedTypo[]>({
  create: () => [],
  update(typos, tr) {
    for (const e of tr.effects) if (e.is(setTypos)) return e.value;
    if (!tr.docChanged || !typos.length) return typos;
    return typos
      .map((t) => ({ ...t, from: tr.changes.mapPos(t.from, 1), to: tr.changes.mapPos(t.to, -1) }))
      .filter((t) => t.to > t.from);
  },
});

const spellingEnabled = () => inspectionProfile()[SPELLING_INSPECTION]?.enabled !== false;

/** What the Typo inspection's options (profile in effect) have checked. */
export function spellScope(): SpellScope {
  const profile = inspectionProfile();
  const on = (key: string) => inspectionOption(profile, SPELLING_INSPECTION, key);
  return {
    code: on(SPELLING_OPTIONS.code),
    literals: on(SPELLING_OPTIONS.literals),
    comments: on(SPELLING_OPTIONS.comments),
  };
}

const spellingOf = (s: Settings | null) => s?.spelling;

/** Lowercased words of the project and application dictionaries. */
function dictionaryWords(level: "project" | "ide"): string[] {
  const sp = spellingOf(useProject.getState().settings);
  return [...((level === "project" ? sp?.projectWords : sp?.ideWords) ?? [])];
}

export async function saveToDictionary(word: string, level: "project" | "ide") {
  const w = word.toLowerCase();
  const list = dictionaryWords(level);
  if (list.includes(w)) return;
  const key = level === "project" ? "spelling.projectWords" : "spelling.ideWords";
  const scope = level === "project" ? "project" : "global";
  const settings = await call(commands.settingsSet(scope, key, JSON.stringify([...list, w].sort())));
  useProject.setState({ settings });
}

/** Configured custom dictionaries (`spelling.customDictionaries`), trimmed and in order. */
function customDictionaries(): string[] {
  return (spellingOf(useProject.getState().settings)?.customDictionaries ?? []).map((d) => d.trim()).filter(Boolean);
}

/**
 * Appends the word to a custom dictionary file (the backend resolves `~/…`
 * against the home folder, relative paths against the project root, and
 * creates the file when missing). The dictionary change re-checks the file
 * like the other saves; an error is reported at the caret.
 */
async function saveToCustomDictionary(view: EditorView, dictionary: string, word: string) {
  try {
    await call(commands.spellSaveToDictionary(dictionary, word));
    view.dispatch({ effects: dictionariesChanged.of(null) });
  } catch (e) {
    if (!isCancelled(e)) showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  }
}

/**
 * The dictionary "Save '…' to dictionary" writes to: the Default dictionary
 * setting (`project`, `application`, or a custom dictionary's configured
 * path); without one, project when a project is open, application otherwise.
 * A default naming a removed dictionary, or a project's file with no project
 * open, falls back — the row always works.
 */
function defaultSaveTarget(view: EditorView, word: string): () => void {
  const hasProject = !!useProject.getState().project;
  const setting = spellingOf(useProject.getState().settings)?.defaultDictionary;
  if (
    hasProject &&
    setting &&
    setting !== "project" &&
    setting !== "application" &&
    customDictionaries().includes(setting)
  ) {
    return () => saveToCustomDictionary(view, setting, word);
  }
  return () => saveToDictionary(word, hasProject && setting !== "application" ? "project" : "ide");
}

function typoAt(state: EditorState, pos: number): PlacedTypo | undefined {
  return state
    .field(typosField, false)
    ?.find((t) => t.from <= pos && pos <= t.to && state.sliceDoc(t.from, t.to) === t.word);
}

function replaceWord(view: EditorView, typo: PlacedTypo, replacement: string) {
  if (view.state.sliceDoc(typo.from, typo.to) !== typo.word) return;
  view.dispatch({
    changes: { from: typo.from, to: typo.to, insert: replacement },
    selection: { anchor: typo.from + replacement.length },
    userEvent: "input.spelling",
  });
}

/**
 * The correction: a declared name is renamed with its references (IDEA's
 * "Typo: Rename to"); words of comments, literals and text change in place.
 */
export function applyCorrection(view: EditorView, typo: PlacedTypo, replacement: string): void | Promise<void> {
  if (typo.context === "code") return renameNamePart(view, typo, replacement);
  replaceWord(view, typo, replacement);
}

/** Letters and digits only: what can replace one word of an identifier. */
export function isNamePart(word: string): boolean {
  return /^[\p{L}\p{N}]+$/u.test(word);
}

async function changeTo(view: EditorView, typo: PlacedTypo) {
  let suggestions: string[];
  try {
    suggestions = await call(commands.spellSuggest(typo.word));
  } catch {
    suggestions = [];
  }
  const rename = typo.context === "code";
  // A name part can only become another name part: "me sage" or "me-sage" would break the code.
  if (rename) suggestions = suggestions.filter(isNamePart);
  if (!suggestions.length) {
    showHint(view, `No suggestions for '${typo.word}'`);
    return;
  }
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, typo.from),
    title: rename ? tx`Rename '${typo.word}' to` : tx`Change '${typo.word}' to`,
    items: suggestions.map((s, i) => ({ id: `${i}`, label: s, run: () => applyCorrection(view, typo, s) })),
  });
}

/**
 * Typo quick fixes at the caret (⌥↵), or none. Dictionary saves write
 * settings, so they are offered in read-only project files too.
 */
export function spellingIntentions(view: EditorView): ListPopupItem[] {
  const doc = docOf(view);
  const sel = view.state.selection.main;
  if (!doc || !sel.empty || !spellingEnabled()) return [];
  const typo = typoAt(view.state, sel.head);
  if (!typo || isLibrarySource(doc)) return [];
  const hasProject = !!useProject.getState().project;
  const dictionaries = hasProject ? customDictionaries() : [];
  // The submenu offers each available dictionary and the inspection controls.
  const saveSubmenu: MenuItem[] = [
    ...(hasProject
      ? [
          {
            id: "spelling.saveProject",
            label: "Save to project-level dictionary",
            run: () => void saveToDictionary(typo.word, "project"),
          },
        ]
      : []),
    {
      id: "spelling.saveIde",
      label: "Save to application-level dictionary",
      run: () => void saveToDictionary(typo.word, "ide"),
    },
    ...dictionaries.map((d) => ({
      id: `spelling.saveCustom.${d}`,
      label: tx`Save to '${d}'`,
      run: () => void saveToCustomDictionary(view, d, typo.word),
    })),
    ...(dictionaries.length
      ? []
      : [
          {
            id: "spelling.addCustom",
            label: "Add custom dictionary…",
            run: () => void executeAction("file.settings", "editor.naturalLanguages.spelling"),
          },
        ]),
    { kind: "separator" },
    ...intentionControls({ id: SPELLING_INSPECTION, name: "Typo" }),
  ];
  const change: ListPopupItem[] = doc.readOnly
    ? []
    : [
        {
          id: "spelling.change",
          label: typo.context === "code" ? "Typo: Rename to…" : "Typo: Change to…",
          icon: "bulb",
          quickFix: true,
          errorFix: false,
          emphasis: true,
          run: () => changeTo(view, typo),
          submenu: saveSubmenu,
        },
      ];
  return [
    ...change,
    {
      id: "spelling.save",
      label: tx`Save '${typo.word}' to dictionary`,
      icon: "bulb",
      quickFix: true,
      errorFix: false,
      run: defaultSaveTarget(view, typo.word),
      submenu: saveSubmenu,
    },
  ];
}

/** Checks the file after edits (debounced), dictionary and profile changes. */
export function spellingExtension(): Extension {
  const plugin = ViewPlugin.define((view: EditorView) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || !isTauri()) return {};
    const release = holdFileDiagnostics(doc.path, SPELLING_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: RequestId | null = null;
    let seq = 0;
    const cancel = () => {
      if (request !== null) void commands.cancelRequest(request);
      request = null;
    };
    const clear = () => {
      setFileDiagnostics(doc.path, SPELLING_PRODUCER, []);
      if (view.state.field(typosField).length) view.dispatch({ effects: setTypos.of([]) });
    };
    const run = async () => {
      const mine = ++seq;
      cancel();
      if (!spellingEnabled() || isLibrarySource(doc)) {
        clear();
        return;
      }
      const id = nextRequestId();
      request = id;
      try {
        await whenSynced(view);
        if (mine !== seq) return;
        const typos = await call(commands.spellCheck(doc.doc, spellScope(), id));
        if (mine !== seq) return;
        const text = view.state.doc;
        setFileDiagnostics(
          doc.path,
          SPELLING_PRODUCER,
          typos.map((t) => ({
            range: t.range,
            severity: "info",
            message: tx`Typo: In word '${t.word}'`,
            source: "Spelling",
            code: null,
          })),
        );
        const placed = typos.map((t) => ({ ...rangeToOffsets(text, t.range), word: t.word, context: t.context }));
        view.dispatch({ effects: setTypos.of(placed) });
      } catch (e) {
        if (!isCancelled(e)) console.debug("[spelling]", e);
      } finally {
        if (request === id) request = null;
      }
    };
    const schedule = (delay = CHECK_DELAY) => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), delay);
    };
    schedule(200);
    // Project and SDK roots can arrive after the editor, even during a check.
    const config = () =>
      isLibrarySource(doc) || !spellingEnabled()
        ? null
        : JSON.stringify([spellingOf(useProject.getState().settings), spellScope()]);
    let lastConfig = config();
    const refresh = () => {
      const next = config();
      if (next === lastConfig) return;
      lastConfig = next;
      seq++;
      cancel();
      schedule(0);
    };
    const offSettings = useProject.subscribe((s, prev) => {
      if (s.settings !== prev.settings || s.project !== prev.project) refresh();
    });
    const offRoots = useProjectRoots.subscribe(refresh);
    const offLibraries = onLibraryRootsChanged(refresh);
    return {
      update: (u) => {
        if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(dictionariesChanged)))) schedule();
      },
      destroy: () => {
        clearTimeout(timer);
        offSettings();
        offRoots();
        offLibraries();
        seq++;
        cancel();
        release();
      },
    };
  });
  return [typosField, plugin];
}
