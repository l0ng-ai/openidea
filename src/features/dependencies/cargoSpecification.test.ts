import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions, editorContributions } from "@/editor/api";
import { activate } from "./index";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));

/** An editor on `source`, where `|` is the caret. */
function editor(source: string, path = "/p/Cargo.toml", readOnly = false) {
  const off = activate();
  const ctx = { doc: 7, path, language: "toml", uiMode: "TOML", readOnly };
  const contribution = editorContributions().find((c) => c.id === "dependency-versions")!;
  const view = new EditorView({
    state: EditorState.create({
      doc: source.replace("|", ""),
      selection: { anchor: source.indexOf("|") },
      extensions: [history(), EditorState.readOnly.of(readOnly), contribution.extensions(ctx)],
    }),
  });
  cleanup.push(() => {
    view.destroy();
    off();
  });
  return view;
}
const labels = (view: EditorView) => contributedIntentions(view).map((i) => i.label);
function shown(view: EditorView): string {
  const text = view.state.doc.toString();
  const { head } = view.state.selection.main;
  return `${text.slice(0, head)}|${text.slice(head)}`;
}
async function apply(source: string, label: string): Promise<string> {
  const view = editor(source);
  await contributedIntentions(view)
    .find((i) => i.label === label)!
    .run();
  return shown(view);
}
const EXPAND = "Expand dependency specification";
const SIMPLIFY = "Simplify dependency specification";

describe("Expand dependency specification", () => {
  it.each([
    ["the name", '|foo = "0.1.0"', 'foo = { version = "0.1.0" }|'],
    ["the end of the version", 'foo = "0.1.0"|', 'foo = { version = "0.1.0" }|'],
    ["a line with alignment and a comment", '  foo   = "1|" # why', '  foo   = { version = "1" }| # why'],
    ["a quoted name and a literal string", "\"foo\" = '=1.|0'", "\"foo\" = { version = '=1.0' }|"],
  ])("works from %s", async (_, before, after) => {
    expect(await apply(`[dependencies]\n${before}\nbar = "2"\n`, EXPAND)).toBe(`[dependencies]\n${after}\nbar = "2"\n`);
  });

  it.each([
    "[dev-dependencies]",
    "[build-dependencies] # tools",
    "[workspace.dependencies]",
    "[target.'cfg(unix)'.dependencies]",
    '[ target . "cfg(target_os = \\"linux\\")" . dev-dependencies ]',
    "[target.x86_64-pc-windows-msvc.build-dependencies]",
  ])("is offered in %s", (header) => {
    expect(labels(editor(`[package]\nname = "x"\n\n${header}\na = "1"\n\n# b\nfoo| = "1"`))).toEqual([EXPAND]);
  });

  it.each([
    ["another table", '[package]\nversion = "1|"'],
    ["a table after the dependencies", '[dependencies]\na = "1"\n[features]\nfoo = "1|"'],
    ["an array of tables after them", '[dependencies]\na = "1"\n[[bin]]\nname = "x|"'],
    ["the table of one dependency", '[dependencies.foo]\nversion = "1|"'],
    ["another tool's dependencies", '[package.metadata.deb.dependencies]\nfoo = "1|"'],
    ["no table", 'foo = "1|"'],
    ["a table over several lines", '[dependencies]\nfoo = {\n  features = ["a"],\n  version = "1|"\n}'],
    ["a dotted key", '[dependencies]\nfoo.version = "1|"'],
    ["a value that is not a string", "[dependencies]\nfoo = tr|ue"],
    ["an unfinished string", '[dependencies]\nfoo = "1|'],
    ["a multi-line string", '[dependencies]\nfoo = """1|"""'],
    ["a comment", '[dependencies]\nfoo = "1" # wh|y'],
    ["a commented dependency", '[dependencies]\n# foo = "1|"'],
    ["the indentation", '[dependencies]\n | foo = "1"'],
  ])("is not offered in %s", (_, source) => {
    expect(labels(editor(source))).toEqual([]);
  });

  it("is offered below a table over several lines, and below brackets in strings and comments", () => {
    const above = 'a = {\n  version = "1",\n  features = ["b"]\n}\nc = { path = "[{" } # {';
    expect(labels(editor(`[dependencies]\n${above}\nfoo| = "1"`))).toEqual([EXPAND]);
  });

  it("is not offered in other files or when read-only", () => {
    const source = '[dependencies]\nfoo = "1|"';
    expect(labels(editor(source, "/p/other.toml"))).toEqual([]);
    expect(labels(editor(source, "/p/Cargo.toml", true))).toEqual([]);
  });
});

describe("Simplify dependency specification", () => {
  it.each([
    ["the name", '|foo = { version = "0.1.0" }', 'foo = "0.1.0"|'],
    ["inside the table", 'foo = { vers|ion = "0.1.0" }', 'foo = "0.1.0"|'],
    ["a table without spaces and a comment", "foo={version='1'|} # why", "foo='1'| # why"],
  ])("works from %s", async (_, before, after) => {
    expect(await apply(`[dependencies]\n${before}\n`, SIMPLIFY)).toBe(`[dependencies]\n${after}\n`);
  });

  it.each([
    ["other keys", '[dependencies]\nfoo = { version = "1|", features = [] }'],
    ["no version", '[dependencies]\nfoo = { path = "|x" }'],
    ["an inherited dependency", "[dependencies]\nfoo = { workspace = tr|ue }"],
    ["another table", '[foo]\nbar = { version = "1|" }'],
  ])("is not offered with %s", (_, source) => {
    expect(labels(editor(source))).toEqual([]);
  });
});

it("undoes in one step and ignores a run after the text changed", async () => {
  const view = editor('[dependencies]\nfoo = "1|"');
  const [stale] = contributedIntentions(view);
  view.dispatch({ changes: { from: view.state.doc.length - 1, insert: ".0" } });
  await stale!.run();
  expect(view.state.doc.toString()).toBe('[dependencies]\nfoo = "1.0"');
  await contributedIntentions(view)[0]!.run();
  expect(view.state.doc.toString()).toBe('[dependencies]\nfoo = { version = "1.0" }');
  undo(view);
  expect(view.state.doc.toString()).toBe('[dependencies]\nfoo = "1.0"');
});
