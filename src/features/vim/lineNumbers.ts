/**
 * `number` (`nu`) and `relativenumber` (`rnu`): as in IdeaVim they set every editor's
 * line numbers over Settings › Editor › General › Appearance › Show line numbers, and
 * one the rc file leaves alone reads and follows that setting. Both on is hybrid
 * (the caret line keeps its own number), `relativenumber` alone shows 0 there.
 */
import { Vim } from "@replit/codemirror-vim";
import { lineNumberOption, setLineNumberOptions, type LineNumberOptions } from "@/editor/api";
import { editorPrefs } from "@/platform/editorSettings";

let options: LineNumberOptions = {};
let active = false;

const publish = () => setLineNumberOptions(active ? options : null);

for (const [name, alias] of [
  ["number", "nu"],
  ["relativenumber", "rnu"],
] as const) {
  // A callback option: called with a value to set it, without one to read it.
  Vim.defineOption(name, undefined, "boolean", [alias], ((value?: boolean) => {
    if (value === undefined) return lineNumberOption(name, editorPrefs().appearance);
    options = { ...options, [name]: value };
    publish();
    return undefined;
  }) as never);
}

/** Forgets what the previous rc file set, before it is applied again. */
export function resetLineNumberOptions() {
  options = {};
  publish();
}

/** Vim mode on: its options apply; off: Settings alone. */
export function setLineNumberOptionsActive(on: boolean) {
  active = on;
  publish();
}
