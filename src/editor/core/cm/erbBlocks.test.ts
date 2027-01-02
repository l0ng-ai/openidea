import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { viewerBase } from "@/features/vcs/cm";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { applySnippet, nextLiveSnippetField } from "./linkedSnippet";
import { baseExtensions, type SetupOptions } from "./setup";

let open: EditorView | undefined;
afterEach(() => {
  open?.destroy();
  open = undefined;
  useProject.setState({ settings: null });
});

/** An editor tab on the ERB file `path` with the text `marked`, its caret at `‸`. */
async function editor(marked: string, extra: Extension = [], path = "app/views/show.html.erb"): Promise<EditorView> {
  const at = marked.indexOf("‸");
  const doc = marked.replace("‸", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path, language: "erb", uiMode: null, readOnly: false },
          settings: useProject.getState().settings?.editor,
          info: { id: "erb" } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: await loadSupport(findLanguageDescription("ERB", "")!),
          docLength: doc.length,
          contributions: [],
        }),
        extra,
      ],
    }),
  );
  open?.destroy();
  return (open = new EditorView({ state }));
}

/** The document with `‸` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.doc.sliceString(0, head)}‸${v.state.doc.sliceString(head)}`;
}

/** Types `text` key by key, `\n` as Enter, through the keymap and the input handlers. */
function type(v: EditorView, text: string): string {
  for (const key of text) {
    if (key == "\n") {
      runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      continue;
    }
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(key), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, key, insert))) v.dispatch(insert());
  }
  return shown(v);
}

const typed = async (marked: string, text: string, extra?: Extension, path?: string) =>
  type(await editor(marked, extra, path), text);

/** What finishing the tag `code` leaves after it. */
const after = async (code: string) => (await typed(`${code} %‸`, ">")).slice(`${code} %>‸`.length);

describe("<% end %> of a Ruby block", () => {
  it.each([
    "<% if a",
    "<% unless a.nil?",
    "<% case a",
    "<% while a",
    "<% until a",
    "<% for a in b",
    "<% begin",
    "<% items.each do |item|",
    "<%= form_with(model: @a) do |f|",
    "<%== tag.div do",
    "<% x = if a",
    "<% else if a",
    "<% end; if a",
    "<% a do |x| next if x",
  ])("is added when %s is finished", async (code) => {
    expect(await after(code)).toBe("<% end %>");
  });

  it("is added while typing the whole tag", async () => {
    expect(await typed("<ul>‸</ul>", "<% @items.each do |item| %>")).toBe(
      "<ul><% @items.each do |item| %>‸<% end %></ul>",
    );
    expect(await typed("‸", '<% if a == "b" && c[:d] %>')).toBe('<% if a == "b" && c[:d] %>‸<% end %>');
  });

  it("is written as the start of the block is", async () => {
    expect(await typed("<%if a%‸", ">")).toBe("<%if a%>‸<%end%>");
    expect(await typed("<%- if a -%‸", ">")).toBe("<%- if a -%>‸<%- end -%>");
    expect(await typed("<% if a -%‸", ">")).toBe("<% if a -%>‸<% end -%>");
    expect(await typed("<%\n  if a\n%‸", ">")).toBe("<%\n  if a\n%>‸<% end %>");
  });

  it.each([
    "<%= a",
    "<% end",
    "<% else",
    "<% elsif a",
    "<% when 1",
    // Modifiers.
    "<%= a if b",
    '<%= "a" unless b',
    "<% next if a",
    "<% a = b[0] if c",
    "<% a() while b",
    "<%= a? if b",
    "<%= yield :if if a",
    "<% a = b rescue c",
    // The block ends in its own tag.
    "<% if a then b end",
    "<% a.each do |x| x end",
    "<% while a do b end",
    // Names, symbols, labels, strings and comments.
    "<%= a.if",
    "<%= a&.begin",
    "<%= t :if",
    "<%= a.inject :+ if b",
    "<%= a.map(&:-@) unless b",
    '<%= t :"if a"',
    "<%= link_to a, if: b",
    "<% @if",
    "<% iffy",
    "<% ifé",
    "<% do_it",
    '<%= "a" "if b do"',
    "<%= 'if b do'",
    '<%= "a #{b("c")} do"',
    "<%= %w[if do]",
    "<%= %(a (if) do)",
    "<%= a.split /if/",
    "<%= a.match?(/ do/)",
    "<% # if a",
    "<%# if a",
    "<%#= if a",
    "<%%= form do |f|",
    // It ends with a brace.
    "<% a.each { |x|",
    // Two blocks.
    "<% if a; b.each do |x|",
  ])("is not added to %s", async (code) => {
    expect(await after(code)).toBe("");
  });

  it("is added past a division, a remainder and a ternary", async () => {
    expect(await after("<% if a / 2 > b / 3")).toBe("<% end %>");
    expect(await after("<% if a % 2 == 0")).toBe("<% end %>");
    expect(await after("<% if a ? b : c")).toBe("<% end %>");
    expect(await after("<% if a =~ /'/")).toBe("<% end %>");
    expect(await after('<% if a["\\""] == %q(\')')).toBe("<% end %>");
  });

  it("is added past characters, globals and heredocs", async () => {
    expect(await after("<% a.split($/).each do |x|")).toBe("<% end %>");
    expect(await after("<% a.inject(:/).times do |x|")).toBe("<% end %>");
    expect(await after("<% [?', 1].each do |x|")).toBe("<% end %>");
    expect(await after(`<% if a ?"b":'c'`)).toBe("<% end %>");
    expect(await after("<% x = <<~A + <<-'B'\n it's\n A\n if b do\nB\n if a")).toBe("<% end %>");
    expect(await after("<% x = <<~A\n if b do\nA\n")).toBe("");
    expect(await after("<% x = <<A\n if it's b do\nA\n")).toBe("");
    expect(await after("<% x = <<'A'\n it's\nA\n if a")).toBe("<% end %>");
    expect(await after("<% a <<B\n if a")).toBe("<% end %>");
  });

  it("is added to a method, but not to a one-line one", async () => {
    expect(await after("<% def a(b = 1)")).toBe("<% end %>");
    expect(await after("<% def a=(b)")).toBe("<% end %>");
    expect(await after("<% def self.a? b = 1")).toBe("<% end %>");
    expect(await after("<% def a = 1")).toBe("");
    expect(await after("<% def a? = b")).toBe("");
    expect(await after("<% def self.a(b = c(d(1))) = b")).toBe("");
  });

  it("is added after a condition that goes on to the next line", async () => {
    expect(await after("<% if a &&\n  b")).toBe("<% end %>");
    expect(await after("<% a = 1\n   if a")).toBe("<% end %>");
    expect(await after("<% a = 1 \n  \n if a")).toBe("<% end %>");
    expect(await after("<% a \\\n   if b")).toBe("");
  });

  it("is not added when the block has one", async () => {
    expect(await typed("<% if a %‸\nx\n<% end %>", ">")).toBe("<% if a %>‸\nx\n<% end %>");
    expect(await typed("<% if a %‸<% b.each do |x| %><% end %><% else %><% end %>", ">")).toBe(
      "<% if a %>‸<% b.each do |x| %><% end %><% else %><% end %>",
    );
    expect(await typed("<% case a %‸\n<% when 1 %>x<% else %>y<% end %>", ">")).toBe(
      "<% case a %>‸\n<% when 1 %>x<% else %>y<% end %>",
    );
    expect(await typed("<%= a(b do %‸x<% end) %>", ">")).toBe("<%= a(b do %>‸x<% end) %>");
  });

  it("is not added to a block that goes on with an else", async () => {
    expect(await typed("<% if a %‸x<% else %>y", ">")).toBe("<% if a %>‸x<% else %>y");
    // This else is the outer block's.
    expect(await typed("<% if a %><% b.each do |x| %‸<% elsif c %>y<% end %>", ">")).toBe(
      "<% if a %><% b.each do |x| %>‸<% end %><% elsif c %>y<% end %>",
    );
  });

  it("is added when the ends after it belong to the blocks around it", async () => {
    expect(await typed("<% a.each do |x| %>\n  ‸\n<% end %>", "<% if x %>")).toBe(
      "<% a.each do |x| %>\n  <% if x %>‸<% end %>\n<% end %>",
    );
    expect(await typed("<% a.each { |x| %>‸<% } %>", "<% if x %>")).toBe(
      "<% a.each { |x| %><% if x %>‸<% end %><% } %>",
    );
    // The end before it closed nothing.
    expect(await typed("<% end %>‸", "<% if a %>")).toBe("<% end %><% if a %>‸<% end %>");
  });

  it("does not count comments, literal tags and unfinished ones", async () => {
    expect(await typed("‸<%# <% end %>", "<% if a %>")).toBe("<% if a %>‸<% end %><%# <% end %>");
    expect(await typed("‸<%% end %>", "<% if a %>")).toBe("<% if a %>‸<% end %><%% end %>");
    expect(await typed("<% end\n‸", "<% if a %>")).toBe("<% end\n<% if a %>‸<% end %>");
  });

  it("is added in attributes and scripts, where Ruby runs too", async () => {
    expect(await typed('<a class="‸">', "<% if a %>")).toBe('<a class="<% if a %>‸<% end %>">');
    expect(await typed("<script>‸</script>", "<% if a %>")).toBe("<script><% if a %>‸<% end %></script>");
  });

  it("is replaced by the end typed right before it", async () => {
    expect(await typed("‸", "<% if a %>x<% else %>y<% end %>")).toBe("<% if a %>x<% else %>y<% end %>‸");
    expect(await typed("<% a.each do |x| %>‸\n<% end %>", "<% if a %>x<% end %>")).toBe(
      "<% a.each do |x| %><% if a %>x<% end %>‸\n<% end %>",
    );
    // Not one the user wrote.
    expect(await typed("<% if a %><% if b %><% end %‸<% end %>", ">")).toBe("<% if a %><% if b %><% end %>‸<% end %>");
  });

  it("goes in with the bracket in one edit, which undo takes back", async () => {
    const v = await editor("<% if a %‸");
    type(v, ">");
    undo(v);
    expect(shown(v)).toBe("<% if a %‸");
  });

  it("leaves read-only text and several carets alone", async () => {
    expect(await typed("<% if a %‸", ">", EditorState.readOnly.of(true))).not.toContain("end");
    const v = await editor("<% if a %‸\n<% if b %", EditorState.allowMultipleSelections.of(true));
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(9), EditorSelection.cursor(19)]) });
    type(v, ">");
    expect(v.state.doc.toString()).toBe("<% if a %>\n<% if b %>");
  });
});

describe("Enter between a block's start and its <% end %>", () => {
  it("opens an indented line in the block", async () => {
    expect(await typed("<ul>\n  ‸\n</ul>", "<% a.each do |x| %>\ny")).toBe(
      "<ul>\n  <% a.each do |x| %>\n    y‸\n  <% end %>\n</ul>",
    );
  });

  it.each(["show.erb", "views/show.html+phone.erb", "a.turbo_stream.erb", "a.js.erb", "a.rhtml"])(
    "indents the body in %s",
    async (path) => {
      expect(await typed("‸", "<% if a %>\nx", [], path)).toBe("<% if a %>\n  x‸\n<% end %>");
    },
  );

  it.each(["config/database.yml.erb", "mailer/welcome.text.erb", "nginx.conf.erb"])(
    "keeps the indentation in %s, where it is part of the output",
    async (path) => {
      expect(await typed("  ‸", "<% if a %>\nx", [], path)).toBe("  <% if a %>\n  x‸\n  <% end %>");
    },
  );

  it("indents the block as the first line of its tag", async () => {
    expect(await typed("  <%= form_with model: @a,\n                class: 'b' do |f| %>‸<% end %>", "\nx")).toBe(
      "  <%= form_with model: @a,\n                class: 'b' do |f| %>\n    x‸\n  <% end %>",
    );
  });

  it("goes to the next field of a live template", async () => {
    const v = await editor("‸", Prec.low(keymap.of([{ key: "Enter", run: nextLiveSnippetField }])));
    applySnippet(v, [{ from: 0, to: 0, snippet: "<% if ${1:a} %>${2}<% end %> ${1:a} ${3:z}" }]);
    nextLiveSnippetField(v);
    type(v, "\n");
    const { from, to } = v.state.selection.main;
    expect(v.state.sliceDoc(from, to)).toBe("z");
  });

  it("indents in a diff as in the editor", async () => {
    const pane = async (path: string) => {
      open?.destroy();
      open = new EditorView({
        doc: "<% if a %><% end %>",
        selection: { anchor: 10 },
        extensions: [viewerBase({ readOnly: false, path }), await loadSupport(findLanguageDescription("ERB", "")!)].map(
          (extension) => extension ?? [],
        ),
      });
      return type(open, "\nx");
    };
    expect(await pane("a.html.erb")).toBe("<% if a %>\n    x‸\n<% end %>");
    expect(await pane("a.yml.erb")).toBe("<% if a %>\nx‸\n<% end %>");
  });

  it("is a plain Enter elsewhere", async () => {
    expect(await typed("<%= a %>‸<% end %>", "\n")).toBe("<%= a %>\n‸<% end %>");
    expect(await typed("<% if a %>x‸<% end %>", "\n")).toBe("<% if a %>x\n‸<% end %>");
    expect(await typed("<% if a %>‸<% else %><% end %>", "\n")).toBe("<% if a %>\n‸<% else %><% end %>");
  });

  it("is a plain Enter with smart indent off", async () => {
    useProject.setState({ settings: { editor: { smartKeys: { smartIndent: false } } } as never });
    expect(await typed("  ‸", "<% if a %>\n")).toBe("  <% if a %>\n  ‸<% end %>");
  });
});
