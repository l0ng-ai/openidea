import { afterEach, describe, expect, it } from "vitest";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { LanguageSupport, StreamLanguage } from "@codemirror/language";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { validateEditorExtras } from "@/platform/editorSettings";
import { prefsExtension } from "./prefs";
import { insertTab } from "./smartKeys";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

interface Options {
  on?: boolean;
  language?: string;
  readOnly?: boolean;
  pairBrackets?: boolean;
}

/** An editor on `marked`, with a caret at each `|`. */
function open(
  marked: string,
  { on = true, language = "ruby", readOnly = false, pairBrackets = true }: Options = {},
): EditorView {
  const parts = marked.split("|");
  const carets = parts.slice(0, -1).map((_, i) => EditorSelection.cursor(parts.slice(0, i + 1).join("").length));
  const prefs = validateEditorExtras({ smartKeys: { rubyInterpolationOnHash: on, pairBrackets } });
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets),
      extensions: [
        history(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
        new LanguageSupport(StreamLanguage.define(ruby)),
        prefsExtension({ prefs, path: "/a.rb", language, readOnly, hardWrapAt: 120 } as never),
        closeBrackets(),
        keymap.of(closeBracketsKeymap),
      ],
    }),
  });
  views.push(view);
  return view;
}

function press(v: EditorView, text: string): void {
  const { from, to } = v.state.selection.main;
  if (v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, text, () => v.state.update({})))) return;
  if (!v.state.readOnly) v.dispatch(v.state.replaceSelection(text), { userEvent: "input.type" });
}

function shown(v: EditorView): string {
  let text = v.state.sliceDoc();
  for (const r of [...v.state.selection.ranges].reverse()) text = `${text.slice(0, r.head)}|${text.slice(r.head)}`;
  return text;
}

function typed(marked: string, options?: Options): string {
  const v = open(marked, options);
  press(v, "#");
  return shown(v);
}

/** `#` typed at the caret starts an interpolation, or stays a plain `#`. */
const starts = (marked: string) => expect(typed(marked), marked).toBe(marked.replace("|", "#{|}"));
const plain = (marked: string) => expect(typed(marked), marked).toBe(marked.replace("|", "#|"));

describe("Start Ruby interpolation in strings on '#'", () => {
  it("starts one in every literal that interpolates", () => {
    for (const code of [
      'puts "a |"',
      'puts "|b"',
      "puts `ls |`",
      'x = :"a|"',
      "x = /a|b/",
      "x = y if name =~ /|/i",
      "split /,|/",
      "puts %(a (b) |c)",
      "puts %Q[a|]",
      "x = %W[a |]",
      "x = %I[a|]",
      "x = %x(ls |)",
      "x = %r{a/|}",
      'x = "a\n  |\n"',
      "x = <<EOS\na |\nEOS\n",
      "run <<~SQL, 1\n  a |\n  SQL\n",
      'x = <<-"END OF"\na |\n END OF\n',
      "run(<<~A, <<~'B')\n  |\n  A\n  b\n  B\n",
      'x = "é😀 |"',
    ])
      starts(code);
  });

  it("stays a plain '#' in literals that don't, in comments and in code", () => {
    for (const code of [
      "|",
      "x = 1 |",
      '# it\'s "a |"',
      "x = 'a |'",
      "x = :'a|'",
      "x = %q(a |)",
      "x = %w[a |]",
      "x = %i[a |]",
      "x = %s(a |)",
      "x = <<~'EOS'\n  a |\n  EOS\n",
      "run(<<~A, <<~'B')\n  a\n  A\n  |\n  B\n",
      "x = <<~EOS\n  a\n  EOS\n|",
      "x = <<~EOS\n  a\n  |EOS\n",
      '=begin\n"a |"\n=end\n',
      'x = 1\n__END__\n"a |"\n',
      '"a"|',
      '|"a"',
    ])
      plain(code);
  });

  it("goes by the innermost literal", () => {
    starts('"a #{b "|"} c"');
    starts('"a #{b} |"');
    starts('"a #{h.map { |x| { a: 1 } }} |"'.replace("|x|", "(x)"));
    plain('"a #{b |} c"');
    plain("\"a #{b['|']} c\"");
  });

  it("isn't misled by quotes and slashes that open nothing", () => {
    starts('x = ?"\ny = "|"');
    starts('x = $\'\ny = "|"');
    starts('x = a / b\ny = "|" / 2');
    starts('x = total /count\ny = "|"');
    starts('def /(other)\n  "|"\nend');
    starts('def `(command)\n  "|"\nend');
    starts('x = a % (b)\ny = "|"');
    starts('x = nums.reduce(:/)\ny = "|"');
    starts('alias_method :%, :at\ny = "|"');
    starts('x = 7./(2)\ny = "|"');
    starts('x = n %-3\ny = "|"');
    starts('puts ?"\ny = "|"');
    plain("x = nums.reduce(:/)\ny = 1 |");
    plain('x = s.include? ?"\ny = 1 |');
    starts('list <<ITEM\ny = "|"');
    starts('class << self\n  "|"\nend');
    starts('# don\'t\ny = "|"');
    starts('x = "a \\" |"');
    plain("x = a.empty? ? 'b' : 'c|'");
  });

  it("leaves an escaped '#' and braces that are already there", () => {
    plain('"a \\|"');
    starts('"a \\\\|"');
    plain('"a |{name}"');
  });

  it("works at every caret, or types '#' at all of them", () => {
    expect(typed('a = "|"\nb = "|"')).toBe('a = "#{|}"\nb = "#{|}"');
    expect(typed("a = \"|\"\nb = '|'")).toBe("a = \"#|\"\nb = '#|'");
  });

  it("replaces a selection with a plain '#'", () => {
    const v = open('"abc|"');
    v.dispatch({ selection: { anchor: 1, head: 4 } });
    press(v, "#");
    expect(shown(v)).toBe('"#|"');
  });

  it("keeps the '#' on one undo", () => {
    const v = open('"issue |"');
    press(v, "#");
    undo(v);
    expect(shown(v)).toBe('"issue #|"');
  });

  it("closes like a typed pair: '}' and Tab step over, Backspace removes both braces", () => {
    const v = open('"|"');
    press(v, "#");
    press(v, "a");
    press(v, "}");
    expect(shown(v)).toBe('"#{a}|"');
    const tab = open('"|"');
    press(tab, "#");
    press(tab, "a");
    insertTab(tab);
    expect(shown(tab)).toBe('"#{a}|"');
    const back = open('"|"');
    press(back, "#");
    runScopeHandlers(back, new KeyboardEvent("keydown", { key: "Backspace" }), "editor");
    expect(shown(back)).toBe('"#|"');
  });

  it("steps over the closing brace whatever else the line has open", () => {
    for (const code of ['h = { a: "|",\n  b: 1 }', 'f({ a: "|"\n})', "x = %{a |\n}", "x = <<~A\n  { |\n  }\n  A\n"]) {
      const v = open(code);
      for (const ch of "#ab}") press(v, ch);
      expect(shown(v)).toBe(code.replace("|", "#{ab}|"));
    }
    const bare = open('"|"', { pairBrackets: false });
    for (const ch of "#a}") press(bare, ch);
    expect(shown(bare)).toBe('"#{a}|"');
  });

  it("leaves a replacement the browser reports elsewhere to the editor", () => {
    const v = open('"x|"');
    expect(v.state.facet(EditorView.inputHandler).some((h) => h(v, 1, 2, "#", () => v.state.update({})))).toBe(false);
  });

  it("is off by default, and does nothing in other languages or read-only files", () => {
    expect(validateEditorExtras({}).smartKeys.rubyInterpolationOnHash).toBe(false);
    expect(typed('"|"', { on: false })).toBe('"#|"');
    expect(typed('"|"', { language: "elixir" })).toBe('"#|"');
    expect(typed('"|"', { readOnly: true })).toBe('"|"');
  });
});
