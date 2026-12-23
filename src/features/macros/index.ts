/**
 * Edit › Macros: Start / Stop Macro Recording, Play Back Last Macro, Play
 * Saved Macros… and Edit Macros…. Every saved macro is also an action
 * (`macros.play.<name>`), so it can get a shortcut in the keymap.
 */
import { closeCompletion } from "@codemirror/autocomplete";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { activeEditor, registerEditorContribution } from "@/editor/api";
import { inputRecorder } from "@/editor/core/cm/inputRecorder";
import { vimModeOf } from "@/features/vim/conflicts";
import { executeAction, onActionExecuted, registerActions, type Action } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { notifications, registerOverlay, registerStatusItem } from "@/workbench/contributions";
import { chooseItem, promptInput } from "@/workbench/inputDialogs";
import { ask } from "@/workbench/messages";
import { EDITOR_KEY_COMMANDS, editorKeyName } from "./editorKeys";
import { MacroStatus, MacrosDialogHost, showEditMacros } from "./MacrosDialog";
import {
  playSteps,
  recordStep,
  saveMacro,
  startRecording,
  stopRecording,
  storableArg,
  syncMacrosFromStorage,
  useMacros,
  type MacroStep,
} from "./model";
import { isImeKey } from "@/platform/ime";

/** Vim's Normal and Visual modes read typed text as commands. */
function typesText(view: EditorView): boolean {
  const mode = vimModeOf(view.dom);
  return mode === null || mode === "insert" || mode === "replace";
}

const isOneCharacter = (text: string) => [...text].length === 1;

/** Records typing and editor keys of every text editor while a macro records. */
const recorder = inputRecorder.of({
  text(view, text) {
    if (!useMacros.getState().recording || !typesText(view)) return null;
    return () => recordStep(isOneCharacter(text) ? { kind: "text", text } : { kind: "text", text, whole: true });
  },
  key(_view, e) {
    // Keys the IDE keymap ran as actions never get here: they were recorded as those actions.
    const key = isImeKey(e) ? null : editorKeyName(e);
    if (key) recordStep({ kind: "key", key });
  },
});

function typeText(text: string, whole?: boolean): boolean {
  const view = activeEditor()?.view;
  if (!view) return false;
  // One character at a time, as typed: brackets and quotes pair and step over only that way.
  for (const ch of whole ? [text] : text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert));
    if (!handled) view.dispatch(insert());
  }
  return true;
}

function pressKey(name: string): boolean {
  const view = activeEditor()?.view;
  const command = EDITOR_KEY_COMMANDS[name];
  if (!view || !command) return false;
  // A key an open lookup took is not recorded, so this one is for the editor.
  closeCompletion(view);
  const parts = name.split("+");
  const event = new KeyboardEvent("keydown", {
    key: parts.pop(),
    metaKey: parts.includes("Meta"),
    ctrlKey: parts.includes("Ctrl"),
    altKey: parts.includes("Alt"),
    shiftKey: parts.includes("Shift"),
  });
  // The editor's own bindings first: Backspace deletes a pair, Enter continues a comment.
  if (!runScopeHandlers(view, event, "editor")) command(view);
  return true;
}

export async function playMacro(steps: readonly MacroStep[], name?: string) {
  const ok = await playSteps(steps, { action: (id, arg) => executeAction(id, arg), text: typeText, key: pressKey });
  if (!ok)
    notifications().notify({
      level: "warning",
      title: name ? `Macro '${name}' stopped` : "Macro playback stopped",
      body: "A recorded step could not run here.",
      key: "macro.playback",
    });
}

async function stop() {
  const steps = stopRecording();
  if (!steps.length) {
    notifications().notify({ level: "info", title: "Nothing was recorded", key: "macro.recording" });
    return;
  }
  let initial = "";
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- the interactive prompt decides whether to save, ask again or stop; the loop cannot continue before it resolves.
    const name = await promptInput({
      title: "Enter Macro Name",
      label: "Name (leave empty to keep it only as the last macro):",
      initial,
      okLabel: "OK",
      validate: () => null,
    });
    if (!name) return;
    const existing = useMacros.getState().saved.find((macro) => macro.name === name);
    if (!existing) {
      saveMacro(name, steps);
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- the replace/rename decision determines the next prompt's initial value.
    const { button } = await ask({
      title: "Replace Macro?",
      body: tx`A macro named '${name}' already exists. Replace its recorded steps?`,
      icon: "warning",
      buttons: [
        { id: "rename", label: "Choose Another Name", primary: true },
        { id: "replace", label: "Replace" },
      ],
    });
    if (button === "cancel") return;
    if (button === "replace" && saveMacro(name, steps, existing)) return;
    initial = name;
  }
}

const playActionId = (name: string) => `macros.play.${name}`;

/** One action per saved macro, kept in step with the saved list. */
function registerSavedMacroActions(): () => void {
  let dispose = () => {};
  let names = "";
  const sync = () => {
    const saved = useMacros.getState().saved;
    const key = saved.map((m) => m.name).join("\n");
    if (key === names) return;
    names = key;
    dispose();
    dispose = registerActions(
      saved.map((m): Action => ({
        id: playActionId(m.name),
        title: m.name,
        category: "Macros",
        keywords: ["macro", "play"],
        when: "!macroRecording",
        run: () => {
          const macro = useMacros.getState().saved.find((x) => x.name === m.name);
          if (macro) return playMacro(macro.steps, macro.name);
        },
      })),
    );
  };
  sync();
  const unsub = useMacros.subscribe(sync);
  return () => {
    unsub();
    dispose();
  };
}

export function activate(): () => void {
  const publish = () => {
    const s = useMacros.getState();
    setContext("macroRecording", s.recording !== null);
    setContext("macroLastAvailable", !!s.last?.length);
    setContext("macrosSaved", s.saved.length > 0);
  };
  publish();
  const disposers = [
    syncMacrosFromStorage(),
    useMacros.subscribe(publish),
    onActionExecuted((id, arg) => {
      const s = useMacros.getState();
      if (!s.recording || s.playing || id.startsWith("macro.") || id.startsWith("macros.")) return;
      const stored = storableArg(arg);
      // Actions run with an argument that cannot be stored (a menu's context) are left out.
      if (stored === null) return;
      recordStep(stored === undefined ? { kind: "action", id } : { kind: "action", id, arg: stored });
    }),
    registerEditorContribution({ id: "macros.recorder", order: 0, extensions: () => recorder }),
    registerOverlay({ id: "macros.dialogs", component: MacrosDialogHost }),
    registerStatusItem({ id: "macros.recording", align: "left", priority: 4, component: MacroStatus }),
    registerSavedMacroActions(),
    registerActions([
      {
        id: "macro.startRecording",
        title: "Start Macro Recording",
        category: "Edit",
        keywords: ["macro", "record"],
        when: "!macroRecording",
        run: startRecording,
      },
      {
        id: "macro.stopRecording",
        title: "Stop Macro Recording",
        category: "Edit",
        icon: "stop",
        keywords: ["macro", "record"],
        when: "macroRecording",
        run: stop,
      },
      {
        id: "macro.playBack",
        title: "Play Back Last Macro",
        category: "Edit",
        keywords: ["macro", "replay"],
        when: "!macroRecording && macroLastAvailable",
        run: () => {
          const last = useMacros.getState().last;
          if (last) return playMacro(last);
        },
      },
      {
        id: "macro.playSaved",
        title: "Play Saved Macros…",
        category: "Edit",
        keywords: ["macro", "replay"],
        when: "!macroRecording && macrosSaved",
        run: async () => {
          const name = await chooseItem({
            title: "Play Saved Macro",
            items: useMacros.getState().saved.map((m) => m.name),
          });
          const macro = useMacros.getState().saved.find((m) => m.name === name);
          if (macro) await playMacro(macro.steps, macro.name);
        },
      },
      {
        id: "macro.edit",
        title: "Edit Macros…",
        category: "Edit",
        keywords: ["macro", "rename", "delete"],
        when: "!macroRecording && macrosSaved",
        run: showEditMacros,
      },
    ]),
  ];
  return () => {
    if (useMacros.getState().recording) stopRecording();
    disposers.reverse().forEach((d) => d());
  };
}
