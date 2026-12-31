import { afterEach, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { EDITOR_KEY_COMMANDS } from "./editorKeys";

const initial = useProject.getState().settings;
afterEach(() => useProject.setState({ settings: initial }));

it.each([
  ["whole words by default", {}, 6],
  ["Always jump to the word start", { general: { wordMoveStops: "start" } }, 7],
  ['Use "CamelHumps" words', { smartKeys: { camelHumps: true } }, 3],
])("replays a recorded word move with the current settings: %s", (_, editor, head) => {
  useProject.setState({ settings: { ...initial, editor } as never });
  for (const key of ["Alt+ArrowRight", "Ctrl+ArrowRight", "Alt+Shift+ArrowRight"]) {
    const view = new EditorView({ doc: "fooBar baz" });
    EDITOR_KEY_COMMANDS[key]!(view);
    expect(view.state.selection.main.head).toBe(head);
    expect(view.state.selection.main.anchor).toBe(key.includes("Shift") ? 0 : head);
    view.destroy();
  }
});
