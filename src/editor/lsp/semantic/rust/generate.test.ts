import { indentUnit } from "@codemirror/language";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { CodeAction } from "@/bindings";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { completedSyntaxState } from "@/test/syntax";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { rustGenerateRange } from "./generate";
import { applyCodeAction } from "../../intentions";
import { chooseMembers } from "../../memberChooser";
import { lspDoc } from "../../lsp";

vi.mock("../../memberChooser", () => ({ chooseMembers: vi.fn() }));
const execute = vi.hoisted(() => vi.fn(async (_doc: number, _action: CodeAction) => false));
vi.mock("../../interactiveCommand", () => ({ runInteractiveCodeAction: execute }));
const query = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, lspCodeActions: query } };
});

const rust = await loadSupport(findLanguageDescription("Rust", "lib.rs")!);
const path = "/src/lib.rs";
const record = "pub struct Book { title: String, pages: u32, tags: Vec<String> }";
const getters = [
  "pub fn title(&self) -> &str { &self.title }",
  "pub fn pages(&self) -> u32 { self.pages }",
  "pub fn tags(&self) -> &[String] { &self.tags }",
];
let view: EditorView;

function open(source: string) {
  view = new EditorView({
    state: completedSyntaxState(
      EditorState.create({
        doc: source.replace("|", ""),
        selection: { anchor: source.indexOf("|") },
        extensions: [
          indentUnit.of("    "),
          rust!,
          lspDoc.of({ doc: 1, path, language: "rust", uiMode: null, readOnly: false }),
        ],
      }),
    ),
  });
}

function action(title: string, text: string, at = record.length, end = at): CodeAction {
  return {
    title,
    kind: "",
    data: null,
    command: null,
    server: 1,
    isPreferred: false,
    disabledReason: null,
    edit: {
      files: [{ kind: "edit", path, edits: [{ range: offsetsToRange(view.state.doc, at, end), new_text: text }] }],
    },
  };
}

async function run(action: CodeAction) {
  const target = rustGenerateRange(view.state)!;
  const actions = await target.prepare!(view, [action]);
  const chosen = actions.find((a) => a.title === action.title);
  if (chosen) await applyCodeAction(view, chosen);
}

function result() {
  const change = execute.mock.calls[0]![1].edit!.files[0]!;
  if (change.kind !== "edit") throw new Error("expected an edit");
  const edit = change.edits[0]!;
  return view.state
    .update({ changes: { ...rangeToOffsets(view.state.doc, edit.range), insert: edit.new_text } })
    .state.doc.toString();
}

afterEach(() => {
  view.destroy();
  vi.clearAllMocks();
});

describe("Rust field chooser", () => {
  it("selects all fields by default and keeps the server's types for non-adjacent choices", async () => {
    open(record.replace("pages", "pa|ges"));
    vi.mocked(chooseMembers).mockResolvedValueOnce(["title", "tags"]);
    await run(action("Generate a getter method", "\n\nimpl Book {\n    " + getters.join("\n\n    ") + "\n}"));
    expect(chooseMembers).toHaveBeenCalledWith(
      view,
      expect.objectContaining({
        members: ["title", "pages", "tags"].map((label) => expect.objectContaining({ label, checked: true })),
      }),
    );
    expect(result()).toBe(record + "\n\nimpl Book {\n    " + getters[0] + "\n\n    " + getters[2] + "\n}");
  });

  it.each(["Generate a mut getter method", "Generate a setter method"])("cancels %s without editing", async (title) => {
    open("|" + record);
    vi.mocked(chooseMembers).mockResolvedValueOnce(null);
    await run(action(title, "unused"));
    expect(chooseMembers).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("puts new in the second impl without a chooser or changing the first impl", async () => {
    const first = record + "\nimpl Book {}\n";
    open(first + "impl Book {\n|\n}");
    const ctor = "pub fn new(title: String, pages: u32, tags: Vec<String>) -> Self { Self { title, pages, tags } }";
    await run(action("Generate `new`", "\n    " + ctor + "\n", first.length - 2));
    expect(chooseMembers).not.toHaveBeenCalled();
    expect(result()).toBe(first + "impl Book {\n    " + ctor + "\n}");
  });

  it("skips existing methods in all inherent impls and writes the selected setter in the clicked one", async () => {
    const first = record + "\nimpl Book {}\n";
    const second = "impl Book {\n    #[inline] fn set_tags(&mut self, tags: Vec<String>) { self.tags = tags; }";
    open(first + second + "\n|}");
    vi.mocked(chooseMembers).mockResolvedValueOnce(["pages"]);
    const setters = ["title", "pages", "tags"].map((n) => "pub fn set_" + n + "(&mut self) {}");
    await run(action("Generate a setter method", "\n    " + setters.join("\n\n    ") + "\n", first.length - 2));
    expect(vi.mocked(chooseMembers).mock.calls[0]![1].members.map((m) => m.label)).toEqual(["title", "pages"]);
    expect(result()).toBe(first + second + "\n\n    " + setters[1] + "\n}");
  });

  it("accepts a whitespace replacement in the first impl and targets the clicked impl", async () => {
    const first = record + "\nimpl Book {\n\n}\n";
    open(first + "impl Book {|}");
    vi.mocked(chooseMembers).mockResolvedValueOnce(["pages"]);
    await run(
      action(
        "Generate a getter method",
        "\n    " + getters.join("\n\n    ") + "\n",
        first.indexOf("{\n") + 1,
        first.length - 2,
      ),
    );
    expect(result()).toBe(first + "impl Book {\n    " + getters[1] + "\n}");
  });

  it("recovers the missing batch action for both sides of an existing getter in the first impl", async () => {
    const first = record + "\nimpl Book { " + getters[1] + " }\n";
    open(first + "impl Book {|}");
    const title = "Generate a getter method";
    for (const getter of [getters[0], getters[2]]) {
      query.mockResolvedValueOnce({ status: "ok", data: [action(title, "\n\n    " + getter, first.length - 3)] });
    }
    vi.mocked(chooseMembers).mockResolvedValueOnce(["title", "tags"]);
    const actions = await rustGenerateRange(view.state)!.prepare!(view, []);
    await applyCodeAction(view, actions[0]!);
    expect(query).toHaveBeenCalledTimes(2);
    expect(result()).toBe(first + "impl Book {\n    " + getters[0] + "\n\n    " + getters[2] + "\n}");
  });

  it("never offers a second constructor when new is in a later impl", async () => {
    open(record + "\nimpl Book {|}\nimpl Book { fn new() -> Self { todo!() } }");
    await run(action("Generate `new`", "unused"));
    expect(execute).not.toHaveBeenCalled();
    expect(chooseMembers).not.toHaveBeenCalled();
  });

  it("does not use a stale selection after an edit", async () => {
    open("|" + record);
    vi.mocked(chooseMembers).mockImplementationOnce(async () => {
      view.dispatch({ changes: { from: 0, insert: "// edit\n" } });
      return ["title"];
    });
    await run(action("Generate a getter method", "unused"));
    expect(execute).not.toHaveBeenCalled();
  });
});
