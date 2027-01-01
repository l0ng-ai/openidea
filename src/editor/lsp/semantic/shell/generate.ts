/** Generate (⌘N) in a shell script: For, While and Until Loop, as in IDEA. */
import type { EditorView } from "@codemirror/view";
import { applySnippet } from "@/editor/core/cm/linkedSnippet";
import type { GenerateEntry } from "../languages";
import { commandsOf } from "./explain";

/** A line, not a comment, that ends by opening a block: `if …; then`, `do`, `else`, `f() {`, `(`. */
const OPENS_BLOCK = /^(?!\s*#)(?:.*[\s;&|)])?(?:then|do|else|\{|\()\s*$/;

/** `#!/bin/sh` and its like: `for ((…))` is a syntax error in dash and BusyBox. */
const POSIX_SHEBANG = /^#!.*\b(?:sh|dash|ash)\b/;

/** Puts the loop on the blank line at the caret, else on a new line below the caret's command. */
function insertLoop(view: EditorView, head: string): void {
  const { doc, selection } = view.state;
  const { empty, to } = selection.main;
  let line = doc.lineAt(to);
  // Whole lines are selected up to the start of the next one.
  if (!empty && to === line.from) line = doc.lineAt(to - 1);
  const end = line.to;
  const command = commandsOf(doc).find((c) => c.from <= end && end < c.to);
  if (command) line = doc.lineAt(command.to);
  const blank = !line.text.trim();
  const indent = !blank && OPENS_BLOCK.test(line.text) ? "\t" : "";
  const loop = [head, "\t${0}", "done"].map((text) => indent + text).join("\n");
  // The snippet would replace a selection that starts where it goes.
  if (!empty) view.dispatch({ selection: { anchor: line.to } });
  applySnippet(view, [{ from: line.to, to: line.to, snippet: blank ? loop : `\n${loop}` }]);
}

export function shellGenerateEntries(view: EditorView): GenerateEntry[] {
  if (view.state.readOnly) return [];
  const loop = (id: string, label: string, head: string): GenerateEntry => ({
    id: `shell.${id}`,
    label,
    icon: "snippet",
    run: () => insertLoop(view, head),
  });
  const forHead = POSIX_SHEBANG.test(view.state.doc.line(1).text)
    ? 'for ${1:i} in ${2:"$@"}; do'
    : "for (( ${1:i} = ${2:0}; ${1:i} < ${3:n}; ${1:i}++ )); do";
  return [
    loop("forLoop", "For Loop", forHead),
    loop("whileLoop", "While Loop", "while [ ${1} ]; do"),
    loop("untilLoop", "Until Loop", "until [ ${1} ]; do"),
  ];
}
