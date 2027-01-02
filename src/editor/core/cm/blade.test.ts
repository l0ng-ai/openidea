import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { EditorView } from "@codemirror/view";
import { findLanguageDescription, loadSupport } from "./languages";
import { commentLine } from "./comments";

async function tokens(source: string) {
  const desc = findLanguageDescription("Blade", "welcome.blade.php")!;
  const support = await loadSupport(desc);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  ensureSyntaxTree(state, source.length, 1000);
  const result: { text: string; style: string }[] = [];
  highlightTree(syntaxTree(state), classHighlighter, (from, to, style) =>
    result.push({ text: source.slice(from, to), style }),
  );
  return result;
}

const styleOf = (out: { text: string; style: string }[], text: string) => out.find((t) => t.text === text)?.style;

describe("Blade mode", () => {
  it("highlights HTML, echoes and the PHP inside them", async () => {
    const out = await tokens('<div class="x">{{ $user->name }} {!! format(1) !!}</div>\n{{-- note --}}');
    expect(styleOf(out, "div")).toBe("tok-typeName");
    expect(styleOf(out, "$user")).toContain("tok-variableName");
    expect(styleOf(out, "name")).toContain("tok-propertyName");
    expect(styleOf(out, "format")).toContain("tok-variableName");
    expect(styleOf(out, "1")).toBe("tok-number");
    expect(styleOf(out, "{{-- note --}}")).toBe("tok-comment");
    expect(out.filter((t) => ["{{", "}}", "{!!", "!!}"].includes(t.text))).toHaveLength(4);
  });

  it("highlights known directives and their arguments", async () => {
    const out = await tokens("@if ($a === ')' && count($b))\n<p>a@b.com @click</p>\n@endif @php $x = 1; @endphp");
    expect(styleOf(out, "@if")).toBe("tok-keyword");
    expect(styleOf(out, "')'")).toBe("tok-string");
    expect(styleOf(out, "$b")).toContain("tok-variableName");
    expect(styleOf(out, "@endif")).toBe("tok-keyword");
    expect(styleOf(out, "@php")).toBe("tok-keyword");
    expect(styleOf(out, "$x")).toContain("tok-variableName");
    // E-mails and Alpine attributes are not directives.
    expect(out.some((t) => t.text.includes("@b") || t.text === "@click")).toBe(false);
  });

  it.each([
    "bool",
    "context",
    "elsePush",
    "elsePushIf",
    "fonts",
    "hasStack",
    "includeIsolated",
    "unset",
    // Laravel looks directives up without regard to case.
    "endPushIf",
    "endForeach",
    "extendsFirst",
    "IF",
  ])("highlights @%s and its arguments", async (name) => {
    const out = await tokens(`<p>@${name}($a, 'b')</p>`);
    expect(styleOf(out, `@${name}`)).toBe("tok-keyword");
    expect(styleOf(out, "$a")).toContain("tok-variableName");
    expect(styleOf(out, "'b'")).toBe("tok-string");
    expect(out.filter((t) => t.text === "p")).toHaveLength(2);
  });

  it.each(["endcontext", "endlang", "endComponentFirst"])("highlights @%s", async (name) => {
    expect(styleOf(await tokens(`<p>x</p>\n@${name}`), `@${name}`)).toBe("tok-keyword");
  });

  it("leaves other @words to the HTML", async () => {
    const source =
      '<script type="application/ld+json">{"@context": "https://schema.org"}</script>\n' +
      "@string($a) @comments($a) @boolean($a) @elseenv($a) @@bool($a) x@bool($a) @Verbatim @LivewireStyles\n<b>{{ $c }}</b>";
    const out = await tokens(source);
    expect(out.filter((t) => t.style === "tok-keyword")).toEqual([]);
    expect(styleOf(out, "$a")).toBeUndefined();
    expect(styleOf(out, "$c")).toContain("tok-variableName");
  });

  it("keeps state across lines", async () => {
    const out = await tokens("@include('a', [\n  'b' => $c,\n]) <p>\n{{-- x\n<p> --}}");
    expect(styleOf(out, "$c")).toContain("tok-variableName");
    expect(styleOf(out, "'b'")).toBe("tok-string");
    expect(out.filter((t) => t.text === "p")).toHaveLength(1);
  });
});

describe("Blade comments", () => {
  async function editor(doc: string, caret: number) {
    const support = await loadSupport(findLanguageDescription("Blade", "welcome.blade.php")!);
    const view = new EditorView({
      state: EditorState.create({ doc, selection: { anchor: caret }, extensions: [support!] }),
      parent: document.body,
    });
    ensureSyntaxTree(view.state, doc.length, 1000);
    return view;
  }

  it("toggles the comment around a line with text", async () => {
    const view = await editor("<p>hi</p>", 2);
    commentLine(view);
    expect(view.state.doc.toString()).toBe("{{-- <p>hi</p> --}}");
    commentLine(view);
    expect(view.state.doc.toString()).toBe("<p>hi</p>");
    view.destroy();
  });
});
