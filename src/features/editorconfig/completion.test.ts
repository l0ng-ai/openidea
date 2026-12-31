import { acceptCompletion, CompletionContext, completionStatus, currentCompletions } from "@codemirror/autocomplete";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { completionExtension, explicitCompletion } from "@/editor/lsp/completion";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { editorConfigCompletion, editorConfigCompletionExtension } from "./completion";

const PATH = "/dev/acme-api/.editorconfig";

/** The labels offered at `|`, or null. */
function offered(marked: string, explicit = true): string[] | null {
  const pos = marked.indexOf("|");
  const state = EditorState.create({ doc: marked.replace("|", "") });
  return editorConfigCompletion(new CompletionContext(state, pos, explicit))?.options.map((o) => o.label) ?? null;
}

describe("names", () => {
  it("offers the properties inside a section and only root above the first one", () => {
    expect(offered("[*]\n|")).toEqual([
      "indent_style",
      "indent_size",
      "tab_width",
      "end_of_line",
      "charset",
      "trim_trailing_whitespace",
      "insert_final_newline",
      "max_line_length",
    ]);
    expect(offered("|\n\n[*]\nindent_size = 2")).toEqual(["root"]);
    expect(offered("# comment\nro|")).toEqual(["root"]);
  });

  it("leaves out what the section already sets, above or below, in any case", () => {
    const names = offered("[*]\nIndent_Style = tab\nch|\ntab_width: 4\n\n[*.md]\nend_of_line = lf")!;
    expect(names).not.toContain("indent_style");
    expect(names).not.toContain("tab_width");
    expect(names).toContain("end_of_line");
    expect(offered("root = true\n|\n[*]")).toBeNull();
  });

  it("counts neither a commented-out property nor the line being edited", () => {
    expect(offered("[*]\n# charset = utf-8\n; tab_width = 4\n|")).toEqual(
      expect.arrayContaining(["charset", "tab_width"]),
    );
    expect(offered("[*]\nchar|set = utf-8")).toContain("charset");
  });

  it("waits for a letter unless asked", () => {
    expect(offered("[*]\n|", false)).toBeNull();
    expect(offered("[*]\ni|", false)).toContain("indent_style");
  });

  it.each(["[*|]", "[*.{js,ts}|", "[*]\n# ind|", "[*]\n; ind|", "[*]\nindent style|"])("offers nothing in %j", (text) =>
    expect(offered(text)).toBeNull(),
  );
});

describe("values", () => {
  it.each([
    ["indent_style = |", ["space", "tab", "unset"]],
    ["indent_size=|", ["2", "4", "8", "tab", "unset"]],
    ["tab_width : 4|", ["2", "4", "8", "unset"]],
    ["  END_OF_LINE = cr|", ["lf", "crlf", "cr", "unset"]],
    ["insert_final_newline = t|", ["true", "false", "unset"]],
    ["max_line_length = |", ["off", "unset"]],
  ])("offers the values of %j", (line, values) => expect(offered(`[*]\n${line}`)).toEqual(values));

  it("offers the charsets the IDE reads", () => {
    const charsets = offered("[*]\ncharset = |")!;
    expect(charsets.slice(0, 3)).toEqual(["utf-8", "utf-8-bom", "latin1"]);
    expect(charsets).toEqual(expect.arrayContaining(["utf-16le", "gbk", "iso-8859-15", "unset"]));
    expect(new Set(charsets).size).toBe(charsets.length);
  });

  it("offers root's values only above the first section, and properties' only in one", () => {
    expect(offered("root = |\n[*]")).toEqual(["true", "false"]);
    expect(offered("[*]\nroot = |")).toBeNull();
    expect(offered("indent_style = |\n[*]")).toBeNull();
  });

  it("waits for part of a value unless asked", () => {
    expect(offered("[*]\nindent_style = |", false)).toBeNull();
    expect(offered("[*]\nindent_style = t|", false)).toEqual(["space", "tab", "unset"]);
    expect(offered("[*]\nindent_size = 2|", false)).toBeNull();
    expect(offered("[*]\nindent_size = unset|", false)).toBeNull();
    expect(offered("[*]\ncharset = UTF-8|", false)).toBeNull();
    expect(offered("[*]\ncharset = utf-8-|", false)).toContain("utf-8-bom");
  });

  it.each(["dotnet_sort_system_directives_first = |", "constructor = |", "indent_style = tab |", "# charset = |"])(
    "offers nothing after %j",
    (line) => expect(offered(`[*]\n${line}`)).toBeNull(),
  );
});

describe("in the editor", () => {
  const views: EditorView[] = [];
  const ctx = (over: Partial<EditorDocContext> = {}) => ({ path: PATH, language: "ini", ...over }) as EditorDocContext;

  function open(marked: string) {
    const pos = marked.indexOf("|");
    const view = new EditorView({
      state: EditorState.create({
        doc: marked.replace("|", ""),
        selection: { anchor: pos },
        extensions: [
          EditorState.allowMultipleSelections.of(true),
          completionExtension(),
          editorConfigCompletionExtension(ctx()),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }

  /** Types as the DOM does: input handlers first, then the plain insertion. */
  function type(view: EditorView, text: string) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert)))
      view.dispatch(insert());
  }

  const active = (view: EditorView) => vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
  const labels = (view: EditorView) => currentCompletions(view.state).map((c) => c.label);
  /** Past the interaction delay, during which CodeMirror declines to accept. */
  const accept = (view: EditorView) => vi.waitFor(() => expect(acceptCompletion(view)).toBe(true));

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    useProject.setState({ settings: null });
  });

  it("writes the separator after a picked name and lists the values, the usual ones first", async () => {
    const view = open("[*]\n|");
    type(view, "end");
    await active(view);
    await accept(view);
    expect(view.state.doc.toString()).toBe("[*]\nend_of_line = ");
    await active(view);
    expect(labels(view)).toEqual(["lf", "crlf", "cr", "unset"]);
    await accept(view);
    expect(view.state.doc.toString()).toBe("[*]\nend_of_line = lf");
  });

  it("takes over a separator typed after the inserted one", async () => {
    const view = open("[*]\nchar|");
    type(view, "s");
    await active(view);
    await accept(view);
    for (const ch of "=: ") type(view, ch);
    expect(view.state.doc.toString()).toBe("[*]\ncharset = ");
    type(view, "g");
    expect(view.state.doc.toString()).toBe("[*]\ncharset = g");
  });

  it("types a separator by hand as usual", () => {
    const view = open("[*]\ncharset|");
    for (const ch of " = utf-8") type(view, ch);
    expect(view.state.doc.toString()).toBe("[*]\ncharset = utf-8");
  });

  it("replaces the whole name or value at the caret", async () => {
    const name = open("[*]\nchar|set = utf-8");
    explicitCompletion(name);
    await active(name);
    await accept(name);
    expect(name.state.doc.toString()).toBe("[*]\ncharset = utf-8");
    const value = open("[*]\nindent_style = |tab");
    explicitCompletion(value);
    await active(value);
    await accept(value);
    expect(value.state.doc.toString()).toBe("[*]\nindent_style = space");
  });

  it("adds the separator only at the carets that need it", async () => {
    const view = open("[*]\nindent_s| = tab\n[*.md]\nindent_s");
    const end = view.state.doc.length;
    view.dispatch({ selection: EditorSelection.create([view.state.selection.main, EditorSelection.cursor(end)]) });
    type(view, "t");
    await active(view);
    await accept(view);
    expect(view.state.doc.toString()).toBe("[*]\nindent_style = tab\n[*.md]\nindent_style = ");
  });

  it("opens no list for a value typed in full, so Enter adds a line", async () => {
    const view = open("[*]\nend_of_line = |");
    type(view, "l");
    await active(view);
    type(view, "f");
    await vi.waitFor(() => expect(completionStatus(view.state)).toBeNull());
    expect(acceptCompletion(view)).toBe(false);
  });

  it("keeps the value of a name completed in front of it", async () => {
    const view = open("[*]\nindent_s| = tab");
    type(view, "t");
    await active(view);
    await accept(view);
    expect(view.state.doc.toString()).toBe("[*]\nindent_style = tab");
  });

  it("doesn't open the values with Show suggestions as you type off", async () => {
    useProject.setState({ settings: { editor: { completion: { autoPopup: false } } } as unknown as Settings });
    const view = open("[*]\nend|");
    // Basic completion inserts a sole suggestion itself.
    explicitCompletion(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("[*]\nend_of_line = "));
    await new Promise((r) => setTimeout(r, 50));
    expect(completionStatus(view.state)).toBeNull();
  });

  it("applies to .editorconfig files that can be edited", () => {
    const applies = (over: Partial<EditorDocContext>) =>
      ![editorConfigCompletionExtension(ctx(over))].flat().every((e) => Array.isArray(e) && !e.length);
    expect(applies({})).toBe(true);
    expect(applies({ path: "C:\\dev\\acme\\.editorconfig" })).toBe(true);
    expect(applies({ path: "/dev/acme-api/setup.cfg" })).toBe(false);
    expect(applies({ readOnly: true })).toBe(false);
  });
});
