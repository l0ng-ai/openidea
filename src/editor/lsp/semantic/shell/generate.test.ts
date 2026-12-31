import { undo, history } from "@codemirror/commands";
import { nextSnippetField } from "@codemirror/autocomplete";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { nextLiveSnippetField } from "@/editor/core/cm/linkedSnippet";
import { shellGenerateEntries } from "./generate";

let view: EditorView;
afterEach(() => view.destroy());

/** An editor on `source`, `|` marking the caret or both ends of the selection. */
function open(source: string, readOnly = false) {
  const [before, selected, after] = source.split("|");
  const from = before!.length;
  view = new EditorView({
    state: EditorState.create({
      doc: before! + selected! + (after ?? ""),
      selection: after === undefined ? { anchor: from } : { anchor: from + selected!.length, head: from },
      extensions: [history(), indentUnit.of("  "), EditorState.readOnly.of(readOnly)],
    }),
  });
  return shellGenerateEntries(view);
}

function generate(label: string, source: string) {
  open(source)
    .find((entry) => entry.label === label)!
    .run();
  return shown();
}

/** The text with `|` at the caret or around the selection. */
function shown() {
  const { from, to, empty } = view.state.selection.main;
  const text = view.state.doc.toString();
  return `${text.slice(0, from)}|${empty ? "" : `${text.slice(from, to)}|`}${text.slice(to)}`;
}

const next = () => nextLiveSnippetField(view) || nextSnippetField(view);

describe("Generate in a shell script", () => {
  it("offers the three loops, none in a read-only file", () => {
    expect(open("|").map((entry) => entry.label)).toEqual(["For Loop", "While Loop", "Until Loop"]);
    view.destroy();
    expect(open("|", true)).toEqual([]);
  });

  it("uses the blank line at the caret and its indent", () => {
    expect(generate("While Loop", "f() {\n  |\n  ls\n}\n")).toBe("f() {\n  while [ | ]; do\n    \n  done\n  ls\n}\n");
    expect(next()).toBe(true);
    expect(shown()).toBe("f() {\n  while [  ]; do\n    |\n  done\n  ls\n}\n");
  });

  it("goes below a line with text, in one undo step", () => {
    const source = 'f() {\n  echo "a| b"\n  ls\n}';
    expect(generate("Until Loop", source)).toBe('f() {\n  echo "a b"\n  until [ | ]; do\n    \n  done\n  ls\n}');
    undo(view);
    expect(shown()).toBe(source);
  });

  it("goes inside the block the line opens", () => {
    for (const opener of ["if true; then", "while true; do", "else", "f() {", "x && (", "{"])
      expect(generate("While Loop", `  ${opener}|`)).toBe(`  ${opener}\n    while [ | ]; do\n      \n    done`);
    for (const line of ["echo ${x", "sudo", "{ ls; }", "f=done", "# things to do"])
      expect(generate("While Loop", `  ${line}|`)).toBe(`  ${line}\n  while [ | ]; do\n    \n  done`);
  });

  it("renames the loop variable in all three places", () => {
    expect(generate("For Loop", "|")).toBe("for (( |i| = 0; i < n; i++ )); do\n  \ndone");
    view.dispatch(view.state.replaceSelection("k"));
    expect(shown()).toBe("for (( k| = 0; k < n; k++ )); do\n  \ndone");
    next();
    expect(shown()).toBe("for (( k = |0|; k < n; k++ )); do\n  \ndone");
    next();
    expect(shown()).toBe("for (( k = 0; k < |n|; k++ )); do\n  \ndone");
    next();
    expect(shown()).toBe("for (( k = 0; k < n; k++ )); do\n  |\ndone");
  });

  it("keeps the selected text and goes below its last line", () => {
    expect(generate("While Loop", "ls|\npwd|\n")).toBe("ls\npwd\nwhile [ | ]; do\n  \ndone\n");
    expect(generate("While Loop", "if a; then\n|  ls\n|fi")).toBe(
      "if a; then\n  ls\n  while [ | ]; do\n    \n  done\nfi",
    );
    expect(generate("While Loop", "ls\n|\n|pwd")).toBe("ls\nwhile [ | ]; do\n  \ndone\npwd");
  });

  it("does not split a command that goes on in the next lines", () => {
    const below = (command: string) => {
      open("|");
      view.dispatch({ changes: { from: 0, insert: `${command}\npwd` }, selection: { anchor: 1 } });
      shellGenerateEntries(view)[1]!.run();
      expect(view.state.doc.toString()).toBe(`${command}\nwhile [  ]; do\n  \ndone\npwd`);
      view.destroy();
    };
    for (const command of [
      "docker run \\\n-it \\\nalpine",
      "ls | # all\n\n# ours\nwc -l",
      "make |&\ntee log",
      "a ||\nb",
      'echo "a\n\nb"',
      "echo \\\\",
      "# docker run \\",
    ])
      below(command);
  });

  it("writes a loop a POSIX shell can run", () => {
    for (const shebang of ["#!/bin/sh", "#!/usr/bin/env dash", "#!/bin/busybox ash"])
      expect(generate("For Loop", `${shebang}\n|`)).toBe(`${shebang}\nfor |i| in "$@"; do\n  \ndone`);
    for (const shebang of ["#!/bin/bash", "#!/usr/bin/env zsh", "# sh"])
      expect(generate("For Loop", `${shebang}\n|`)).toBe(`${shebang}\nfor (( |i| = 0; i < n; i++ )); do\n  \ndone`);
  });
});
