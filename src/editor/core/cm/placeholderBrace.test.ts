import { closeBrackets, deleteBracketPair } from "@codemirror/autocomplete";
import { StreamLanguage } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { csharp } from "@codemirror/legacy-modes/mode/clike";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { editorPrefs } from "@/platform/editorSettings";
import { interpolationParser } from "./interpolation";
import { imeBrackets } from "./imeBrackets";
import { pairingExtension } from "./prefs";
import { skipClosingBracket } from "./smartKeys";

const load = (name: string) => languages.find((l) => l.name === name)!.load();
const SYNTAX: Record<string, Extension> = {
  rust: await load("Rust"),
  python: await load("Python"),
  csharp: StreamLanguage.define(interpolationParser(csharp, "C#")),
};

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `text`, with the caret at `|`. */
function open(language: string, text: string, pairBrackets = true): EditorView {
  const prefs = editorPrefs(null);
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(text.indexOf("|")),
      extensions: [
        SYNTAX[language]!,
        skipClosingBracket,
        pairingExtension({
          prefs: { ...prefs, smartKeys: { ...prefs.smartKeys, pairBrackets } },
          language,
          readOnly: false,
        }),
        closeBrackets(),
        imeBrackets,
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert))) view.dispatch(insert());
  }
}

const show = ({ state }: EditorView) => {
  const { head } = state.selection.main;
  return `${state.sliceDoc(0, head)}|${state.sliceDoc(head)}`;
};

const typed = (language: string, text: string, keys = "{") => {
  const view = open(language, text);
  type(view, keys);
  return show(view);
};

describe("a brace typed before the end of a format string", () => {
  it("pairs in the strings of a Rust macro", () => {
    expect(typed("rust", 'fn main() { println!("|"); }')).toBe('fn main() { println!("{|}"); }');
    expect(typed("rust", 'fn main() { write!(f, "a = |", a); }')).toBe('fn main() { write!(f, "a = {|}", a); }');
    expect(typed("rust", 'fn main() { println!(r#"|"#); }')).toBe('fn main() { println!(r#"{|}"#); }');
  });

  it("pairs in an f-string and in a C# interpolated string", () => {
    expect(typed("python", 'print(f"a |")')).toBe('print(f"a {|}")');
    expect(typed("python", "print(f'|')")).toBe("print(f'{|}')");
    expect(typed("csharp", 'class A { string s = $"|"; }')).toBe('class A { string s = $"{|}"; }');
  });

  it("steps over the closing brace, doubles as an escape and deletes as a pair", () => {
    expect(typed("rust", 'fn main() { println!("|"); }', "{}")).toBe('fn main() { println!("{}|"); }');
    expect(typed("rust", 'fn main() { println!("|"); }', "{{")).toBe('fn main() { println!("{{|}}"); }');
    const view = open("rust", 'fn main() { println!("|"); }');
    type(view, "{");
    deleteBracketPair(view);
    expect(show(view)).toBe('fn main() { println!("|"); }');
  });

  it("stays single in plain strings, at the start of a string and with pairing off", () => {
    expect(typed("rust", 'fn main() { let a = "|"; }')).toBe('fn main() { let a = "{|"; }');
    expect(typed("rust", 'fn main() { println!(|"a"); }')).toBe('fn main() { println!({|"a"); }');
    expect(typed("python", 'print("|")')).toBe('print("{|")');
    expect(typed("csharp", 'class A { string s = "|"; }')).toBe('class A { string s = "{|"; }');
    const view = open("rust", 'fn main() { println!("|"); }', false);
    type(view, "{");
    expect(show(view)).toBe('fn main() { println!("{|"); }');
  });

  it("pairs a brace an input method commits", async () => {
    const view = open("rust", 'fn main() { println!("|"); }');
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
    view.dispatch(view.state.update(view.state.replaceSelection("{"), { userEvent: "input.type.compose" }));
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { data: "{", bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(show(view)).toBe('fn main() { println!("{|}"); }');
  });
});
