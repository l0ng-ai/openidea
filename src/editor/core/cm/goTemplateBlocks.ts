/** The `{{ end }}` of block actions in Go templates: `.gohtml`, `.tmpl` and Helm files. */
import type { Extension } from "@codemirror/state";
import { blockEnds, blockEnter, type BlockSyntax, type BlockTag } from "./templateBlockEnds";

interface Action extends BlockTag {
  /** The first word: `if`, `end`, `template`, or `else if` and `else with`; empty for a value. */
  word: string;
}

const BLOCKS = new Set(["if", "range", "with", "define", "block"]);
const WITH_ELSE = new Set(["if", "range", "with"]);

/** The finished actions of `text`, comments left out. */
function templateActions(text: string): Action[] {
  const actions: Action[] = [];
  // `{{-` trims only with a space after it.
  const head = /\{\{(?:-(?=\s))?\s*(\/\*|else\s+(?:if|with)(?![\p{L}\p{N}_])|[\p{L}_][\p{L}\p{N}_]*)?/gu;
  // Quoted strings end with their line, raw ones don't.
  const part = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`[^`]*`|\}\}|\{\{/g;
  for (let start; (start = head.exec(text));) {
    if (start[1] == "/*") {
      const end = text.indexOf("*/", head.lastIndex);
      if (end < 0) break;
      head.lastIndex = end + 2;
      continue;
    }
    part.lastIndex = head.lastIndex;
    let m = part.exec(text);
    while (m && m[0] != "}}" && m[0] != "{{") m = part.exec(text);
    if (!m) break;
    // An action can't hold a `{{`: this one is unfinished, and the next starts there.
    if (m[0] == "{{") head.lastIndex = m.index;
    else {
      const word = (start[1] ?? "").replace(/\s+/, " ");
      actions.push({ from: start.index, to: part.lastIndex, word });
      head.lastIndex = part.lastIndex;
    }
  }
  return actions;
}

/** How many of `actions` Go would reject: blocks with no `end`, and an `end` or `else` with no block. */
function countErrors(actions: Action[]): number {
  let errors = 0;
  /** The open blocks; one that had its `else` takes no other. */
  let open: string[] = [];
  for (const { word } of actions) {
    if (word == "define") {
      // Never inside another block.
      errors += open.length;
      open = [];
    }
    if (BLOCKS.has(word)) open.push(word);
    else if (word == "end") {
      if (!open.pop()) errors++;
    } else if (word == "else") {
      if (WITH_ELSE.has(open.at(-1) ?? "")) open[open.length - 1] = word;
      else errors++;
    } else if (word == "else if" || word == "else with") {
      if (word != `else ${open.at(-1)}`) errors++;
    }
  }
  return errors + open.length;
}

/** The start of the block that the `end` at `actions[index]` closes. */
function startOf(actions: Action[], index: number): Action | undefined {
  const open: Action[] = [];
  for (const action of actions.slice(0, index)) {
    if (action.word == "define") open.length = 0;
    if (BLOCKS.has(action.word)) open.push(action);
    else if (action.word == "end") open.pop();
  }
  return open.at(-1);
}

const goTemplate: BlockSyntax<Action> = {
  close: "}}",
  tags: templateActions,
  isStart: ({ word }) => BLOCKS.has(word),
  isEnd: ({ word }) => word == "end",
  startOf,
  lacksEnd(actions, index) {
    // `end` has no name: the block lacks one when the file is closer to valid with it.
    const { to } = actions[index]!;
    const closed = [...actions.slice(0, index + 1), { from: to, to, word: "end" }, ...actions.slice(index + 1)];
    return countErrors(closed) < countErrors(actions);
  },
  endFor(start) {
    // `{{if` or `{{ if`, and `{{-` that trims the text before it.
    const [open] = /^\{\{(?:-\s)?\s?/.exec(start)!;
    return `${open.trimEnd()}${/\s$/.test(open) ? " end }}" : "end}}"}`;
  },
};

/** Before the handler that steps over a closing bracket. */
export const goTemplateBlocks: Extension = blockEnds(goTemplate);

/** For the modes with no syntax tree to open the lines between a block's start and end. */
export const goTemplateBlockEnter: Extension = blockEnter(goTemplate);
