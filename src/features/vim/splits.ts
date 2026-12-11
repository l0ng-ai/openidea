/**
 * Vim window / split commands (`<C-w>…`, `:split`, `:vsplit`, `:only`, `:close`, `:wincmd`).
 * Maps Vim window commands to OpenIDEA editor split actions without patching codemirror-vim.
 */
import { Vim } from "@replit/codemirror-vim";
import { executeAction } from "@/platform/actions";

const WINDOW_ACTION = "openideaWindowCommand";
/** Step size (in percent of the split) for `<C-w>+` / `-` / `>` / `<`. */
const RESIZE_STEP_PERCENT = 5;
const SHADOWED = "\u0000";

export type VimWindowCmd =
  | "h"
  | "j"
  | "k"
  | "l"
  | "w"
  | "W"
  | "p"
  | "t"
  | "b"
  | "v"
  | "s"
  | "c"
  | "q"
  | "o"
  | "="
  | "_"
  | "|"
  | "+"
  | "-"
  | ">"
  | "<"
  | "H"
  | "J"
  | "K"
  | "L"
  | "x"
  | "r"
  | "R";

const WINDOW_KEY_BINDINGS: ReadonlyArray<readonly [string, VimWindowCmd]> = [
  ["h", "h"],
  ["<Left>", "h"],
  ["<C-h>", "h"],
  ["j", "j"],
  ["<Down>", "j"],
  ["<C-j>", "j"],
  ["k", "k"],
  ["<Up>", "k"],
  ["<C-k>", "k"],
  ["l", "l"],
  ["<Right>", "l"],
  ["<C-l>", "l"],
  ["w", "w"],
  ["<C-w>", "w"],
  ["W", "W"],
  ["p", "p"],
  ["<C-p>", "p"],
  ["t", "t"],
  ["<C-t>", "t"],
  ["b", "b"],
  ["<C-b>", "b"],
  ["v", "v"],
  ["<C-v>", "v"],
  ["s", "s"],
  ["<C-s>", "s"],
  ["c", "c"],
  ["<C-c>", "c"],
  ["q", "q"],
  ["<C-q>", "q"],
  ["o", "o"],
  ["<C-o>", "o"],
  ["=", "="],
  ["_", "_"],
  ["|", "|"],
  ["+", "+"],
  ["-", "-"],
  [">", ">"],
  ["<", "<"],
  ["H", "H"],
  ["J", "J"],
  ["K", "K"],
  ["L", "L"],
  ["x", "x"],
  ["<C-x>", "x"],
  ["r", "r"],
  ["<C-r>", "r"],
  ["R", "R"],
];

const RHS_TO_CMD = new Map<string, VimWindowCmd>([
  ...WINDOW_KEY_BINDINGS.map(([key, cmd]): [string, VimWindowCmd] => [`<C-w>${key}`, cmd]),
  ["<C-w><lt>", "<"],
]);

const WINCMD_NAMES = new Map<string, VimWindowCmd>([
  ...WINDOW_KEY_BINDINGS.map(([key, cmd]): [string, VimWindowCmd] => [key, cmd]),
  ["<lt>", "<"],
]);

/** If `rhs` is one of our `<C-w>…` window commands, returns its canonical command key. */
export function windowCommandOfRhs(rhs: string): VimWindowCmd | null {
  return RHS_TO_CMD.get(rhs) ?? null;
}

/** Parses `:wincmd [count] <arg>` (with optional line-prefix count from Ex params). */
export function parseWincmd(
  argString: string | undefined,
  lineCount?: number,
): { cmd: VimWindowCmd; repeat: number } | null {
  const tokens = (argString ?? "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  let repeat = lineCount && lineCount > 0 ? lineCount : 1;
  let raw = tokens[0]!;
  if (tokens.length >= 2 && /^\d+$/.test(raw)) {
    repeat = Math.max(1, Number(raw));
    raw = tokens[1]!;
  } else {
    const prefixed = /^(\d+)(.+)$/.exec(raw);
    if (prefixed) {
      repeat = Math.max(1, Number(prefixed[1]));
      raw = prefixed[2]!;
    }
  }
  const cmd = WINCMD_NAMES.get(raw);
  return cmd ? { cmd, repeat } : null;
}

/** Resolves a Vim window command into the OpenIDEA action id and optional argument. */
export function actionForWindowCommand(cmd: VimWindowCmd, repeat = 1): { id: string; arg?: unknown } {
  const count = Math.max(1, Math.floor(repeat) || 1);
  switch (cmd) {
    case "h":
      return { id: "editor.focusLeftSplitter", arg: count };
    case "j":
      return { id: "editor.focusLowerSplitter", arg: count };
    case "k":
      return { id: "editor.focusUpperSplitter", arg: count };
    case "l":
      return { id: "editor.focusRightSplitter", arg: count };
    case "w":
      return { id: "editor.nextSplitter", arg: count };
    case "W":
      return { id: "editor.prevSplitter", arg: count };
    case "p":
      return { id: "editor.focusPreviousSplitter" };
    case "t":
      return { id: "editor.focusFirstSplitter" };
    case "b":
      return { id: "editor.focusLastSplitter" };
    case "v":
      return { id: "editor.splitRight" };
    case "s":
      return { id: "editor.splitDown" };
    case "c":
      return { id: "editor.unsplit" };
    case "q":
      return { id: "editor.closeTab" };
    case "o":
      return { id: "editor.unsplitAll" };
    case "=":
      return { id: "editor.equalizeSplits" };
    case "_":
      return { id: "editor.maximizeSplitHeight" };
    case "|":
      return { id: "editor.maximizeSplitWidth" };
    case "+":
      return { id: "editor.resizeSplit", arg: { axis: "column", delta: RESIZE_STEP_PERCENT * count } };
    case "-":
      return { id: "editor.resizeSplit", arg: { axis: "column", delta: -RESIZE_STEP_PERCENT * count } };
    case ">":
      return { id: "editor.resizeSplit", arg: { axis: "row", delta: RESIZE_STEP_PERCENT * count } };
    case "<":
      return { id: "editor.resizeSplit", arg: { axis: "row", delta: -RESIZE_STEP_PERCENT * count } };
    case "H":
      return { id: "editor.moveSplitterLeft" };
    case "J":
      return { id: "editor.moveSplitterBottom" };
    case "K":
      return { id: "editor.moveSplitterTop" };
    case "L":
      return { id: "editor.moveSplitterRight" };
    case "x":
      return { id: "editor.swapSplitter" };
    case "r":
      return { id: "editor.rotateSplitsForward" };
    case "R":
      return { id: "editor.rotateSplitsBackward" };
  }
}

export function runWindowCommand(
  cmd: VimWindowCmd,
  repeat = 1,
  schedule: (fn: () => void) => void = (fn) => setTimeout(fn, 0),
) {
  const { id, arg } = actionForWindowCommand(cmd, repeat);
  schedule(() => void executeAction(id, arg));
}

let actionDefined = false;
let ctrlWUnmapped = false;

/**
 * Defines `openideaWindowCommand` and removes codemirror-vim's normal-mode `<C-w>` idle stub
 * (keeping `defaultKeymapLength` intact with a NUL stand-in so `mapclear` stays aligned).
 */
export function defineWindowCommands(schedule: (fn: () => void) => void) {
  if (!actionDefined) {
    actionDefined = true;
    Vim.defineAction(WINDOW_ACTION, ((_cm: unknown, args?: { cmd?: VimWindowCmd; repeat?: number }) => {
      if (args?.cmd) runWindowCommand(args.cmd, args.repeat ?? 1, schedule);
    }) as never);
  }
  if (!ctrlWUnmapped && Vim.unmap("<C-w>", "normal")) {
    ctrlWUnmapped = true;
    Vim._mapCommand({ keys: SHADOWED, type: "idle", context: "normal" } as never);
  }
}

/** Installs all `<C-w>…` window commands into the active Vim keymap (call after `Vim.mapclear()`). */
export function installWindowKeymaps() {
  for (const [key, cmd] of WINDOW_KEY_BINDINGS) {
    Vim._mapCommand({
      keys: `<C-w>${key}`,
      type: "action",
      action: WINDOW_ACTION,
      actionArgs: { cmd },
    } as never);
  }
}

/** Binds a user `noremap` targeting a `<C-w>…` window command directly to `openideaWindowCommand`. */
export function mapNoremapWindowCommand(lhs: string, cmd: VimWindowCmd, mode?: string) {
  const mapping: Record<string, unknown> = {
    keys: lhs,
    type: "action",
    action: WINDOW_ACTION,
    actionArgs: { cmd },
  };
  if (mode) mapping.context = mode;
  Vim._mapCommand(mapping as never);
}
