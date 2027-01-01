import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Transaction, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  forceParsing,
  getIndentation,
  indentOnInput,
  indentUnit,
  StreamLanguage,
  syntaxTree,
} from "@codemirror/language";
import { history, undo } from "@codemirror/commands";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { languages as cmLanguages } from "@codemirror/language-data";
import { csharp, kotlin } from "@codemirror/legacy-modes/mode/clike";
import { blockRangeFormatter } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import { interpolationParser } from "./interpolation";
import { commentTokens, findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";
import { findClosingBlock, joinBraceReformat } from "./reformatOnBrace";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ project: null, settings: null });
});

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function make(
  textWithCaret: string,
  opts: {
    language?: string;
    path?: string;
    support?: Extension;
    unit?: string;
    tabSize?: number;
    readOnly?: boolean;
    prefs?: Record<string, unknown>;
    extra?: Extension;
  } = {},
) {
  const caret = textWithCaret.indexOf("|");
  const doc = caret < 0 ? textWithCaret : textWithCaret.slice(0, caret) + textWithCaret.slice(caret + 1);
  const unit = opts.unit ?? "    ";
  const tabSize = opts.tabSize ?? (unit === "\t" ? 4 : unit.length);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(caret < 0 ? doc.length : caret),
      extensions: [
        history({ joinToEvent: joinBraceReformat }),
        indentOnInput(),
        EditorState.tabSize.of(tabSize),
        indentUnit.of(unit),
        ...(opts.readOnly ? [EditorState.readOnly.of(true)] : []),
        opts.support ?? [],
        prefsExtension({
          prefs: validateEditorExtras(opts.prefs ?? {}),
          path: opts.path ?? "/p/Main.java",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: opts.readOnly ?? false,
          language: opts.language ?? "java",
        }),
        opts.extra ?? [],
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function type(view: EditorView, text: string) {
  view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" }));
}

describe("Smart Keys: Reformat block on typing '}'", () => {
  it("re-indents a Java block body and aligns the closing brace when '}' is retyped", async () => {
    const view = make("if (ok) {\ndoIt();\n|", { support: java(), language: "java" });
    type(view, "}");
    await flush();
    expect(show(view)).toBe("if (ok) {\n    doIt();\n}|");
  });

  it("aligns a mis-indented closing brace and nested body inside a class and method", async () => {
    const view = make("class A {\n    void m() {\n        if (ok) {\ndoIt();\n                |\n    }\n}", {
      support: java(),
      language: "java",
    });
    type(view, "}");
    await flush();
    expect(show(view)).toBe("class A {\n    void m() {\n        if (ok) {\n            doIt();\n        }|\n    }\n}");
  });

  it("undoes both typing '}' and block re-indentation in a single undo step", async () => {
    const view = make("if (ok) {\ndoIt();\n|", { support: java(), language: "java" });
    type(view, "}");
    await flush();
    expect(show(view)).toBe("if (ok) {\n    doIt();\n}|");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("if (ok) {\ndoIt();\n");
  });

  it("respects spaces vs tabs and configured indent size", async () => {
    const twoSpaces = make("function f() {\nfoo();\n|", {
      support: javascript({ typescript: true }),
      language: "typescript",
      path: "/p/a.ts",
      unit: "  ",
    });
    type(twoSpaces, "}");
    await flush();
    expect(show(twoSpaces)).toBe("function f() {\n  foo();\n}|");

    const tabs = make("function f() {\nfoo();\n|", {
      support: javascript({ typescript: true }),
      language: "typescript",
      path: "/p/a.ts",
      unit: "\t",
      tabSize: 4,
    });
    type(tabs, "}");
    await flush();
    expect(show(tabs)).toBe("function f() {\n\tfoo();\n}|");
  });

  it("handles Allman braces, trailing '} else {', and brace typed after a statement", async () => {
    const allman = make("class A {\n    void M()\n    {\nDoIt();\n    |\n}", {
      support: StreamLanguage.define(csharp),
      language: "csharp",
      path: "/p/A.cs",
    });
    type(allman, "}");
    await flush();
    expect(show(allman)).toBe("class A {\n    void M()\n    {\n        DoIt();\n    }|\n}");

    const trailingElse = make("if (ok) {\ndoIt();\n| else {\nother();\n}", {
      support: java(),
      language: "java",
    });
    type(trailingElse, "}");
    await flush();
    expect(show(trailingElse)).toBe("if (ok) {\n    doIt();\n}| else {\nother();\n}");

    const sameLine = make("if (ok) {\ndoIt();|", {
      support: java(),
      language: "java",
    });
    type(sameLine, "}");
    await flush();
    expect(show(sameLine)).toBe("if (ok) {\n    doIt();}|");
  });

  it("works across Rust, Go, CSS, Kotlin, and fallback-indented languages", async () => {
    const rustSupport = await cmLanguages.find((l) => l.name === "Rust")!.load();
    const rustView = make("fn main() {\nlet x = 1;\nif true {\nbar();\n}\n|", {
      support: rustSupport,
      language: "rust",
      path: "/p/main.rs",
    });
    type(rustView, "}");
    await flush();
    expect(show(rustView)).toBe("fn main() {\n    let x = 1;\n    if true {\n        bar();\n    }\n}|");

    const cssView = make(".box {\ncolor: red;\n|", {
      support: css(),
      language: "css",
      path: "/p/a.css",
      unit: "  ",
    });
    type(cssView, "}");
    await flush();
    expect(show(cssView)).toBe(".box {\n  color: red;\n}|");

    const kotlinView = make("fun main() {\nprintln(1)\n|", {
      support: StreamLanguage.define(kotlin),
      language: "kotlin",
      path: "/p/Main.kt",
    });
    type(kotlinView, "}");
    await flush();
    expect(show(kotlinView)).toBe("fun main() {\n    println(1)\n}|");

    const zigView = make("pub fn main() void {\n    if (ok) {\nconst x = 1;\nconst y = 2;\n    |\n}", {
      support: commentTokens(undefined, "zig", "/p/main.zig"),
      language: "zig",
      path: "/p/main.zig",
    });
    type(zigView, "}");
    await flush();
    expect(show(zigView)).toBe(
      "pub fn main() void {\n    if (ok) {\n        const x = 1;\n        const y = 2;\n    }|\n}",
    );
  });

  it("preserves continuation lines inside multi-line string literals across real OpenIDEA modes", async () => {
    const javaSupport = (await loadSupport(findLanguageDescription("Java", "/p/R.java")!))!;
    // Imported @Query activates real parseMixed SQL/JPQL injection inside the text block.
    const javaView = make(
      'import org.springframework.data.jpa.repository.Query;\ninterface R {\n    @Query("""\n  SELECT u\n    FROM User u\n""")\nvoid find();\n|',
      { support: javaSupport, language: "java", path: "/p/R.java" },
    );
    type(javaView, "}");
    await flush();
    expect(show(javaView)).toBe(
      'import org.springframework.data.jpa.repository.Query;\ninterface R {\n    @Query("""\n  SELECT u\n    FROM User u\n""")\n    void find();\n}|',
    );

    const ktSupport = StreamLanguage.define(interpolationParser(kotlin, "Kotlin"));
    const ktView = make('fun main() {\nval s = """\n  keep me\n    and me\n"""\n|', {
      support: ktSupport,
      language: "kotlin",
      path: "/p/Main.kt",
    });
    type(ktView, "}");
    await flush();
    expect(show(ktView)).toBe('fun main() {\n    val s = """\n  keep me\n    and me\n"""\n}|');

    // Closing `${ ... }` inside a Kotlin/C# interpolated string is a templateDelimiter, not a code block.
    const ktInterpDoc = 'fun main() {\n    val s = """\n      line 1 ${\nfoo()\n      }\n    """\n}';
    const ktInterpState = EditorState.create({ doc: ktInterpDoc, extensions: [ktSupport] });
    expect(findClosingBlock(ktInterpState, ktInterpDoc.indexOf("}") + 1, "kotlin")).toBeNull();

    // Enter indentation inside interpolated code blocks stays intact (no regression on interpolation.ts).
    const ktEnterDoc = 'fun f() {\n    val s = "hi ${\n        if (ok) {\n';
    const ktEnterState = EditorState.create({
      doc: ktEnterDoc,
      extensions: [ktSupport, EditorState.tabSize.of(4), indentUnit.of("    ")],
    });
    expect(getIndentation(ktEnterState, ktEnterDoc.length)).toBe(12);

    const csSupport = StreamLanguage.define(interpolationParser(csharp, "C#"));
    const csView = make('class A {\n    void M() {\nvar s = $@"\n  keep me\n    and me\n";\n|\n}', {
      support: csSupport,
      language: "csharp",
      path: "/p/A.cs",
    });
    type(csView, "}");
    await flush();
    expect(show(csView)).toBe('class A {\n    void M() {\n        var s = $@"\n  keep me\n    and me\n";\n    }|\n}');

    // Multi-line interpolations inside single-line Kotlin / C# strings must not collapse to column 0.
    const ktSingleInterp = make(
      'fun f() {\n    val s = "hi ${\n        if (ok) {\n            doIt()\n        }\n    }"\n|',
      {
        support: ktSupport,
        language: "kotlin",
        path: "/p/Main.kt",
      },
    );
    type(ktSingleInterp, "}");
    await flush();
    expect(ktSingleInterp.state.doc.toString()).toBe(
      'fun f() {\n    val s = "hi ${\n        if (ok) {\n            doIt()\n        }\n    }"\n}',
    );

    const csSingleInterp = make(
      'class A {\n    void M() {\n        var s = $"hi {\n            x +\n            y\n        }";\n|\n}',
      {
        support: csSupport,
        language: "csharp",
        path: "/p/A.cs",
      },
    );
    type(csSingleInterp, "}");
    await flush();
    expect(csSingleInterp.state.doc.toString()).toBe(
      'class A {\n    void M() {\n        var s = $"hi {\n            x +\n            y\n        }";\n    }\n}',
    );

    const csInterpDoc =
      'class A {\n    void M() {\n        var s = $@"\n      line 1 {\nFoo()\n      }\n    ";\n    }\n}';
    const csInterpState = EditorState.create({ doc: csInterpDoc, extensions: [csSupport] });
    expect(findClosingBlock(csInterpState, csInterpDoc.indexOf("}") + 1, "csharp")).toBeNull();

    // StreamLanguage modes outside interpolationParser (Swift, R, Haxe) preserve multi-line strings too.
    const swiftSupport = (await loadSupport(findLanguageDescription("Swift", "/p/a.swift")!))!;
    const swiftView = make('func f() {\nlet s = """\n  keep\n    and me\n"""\n|', {
      support: swiftSupport,
      language: "swift",
      path: "/p/a.swift",
    });
    type(swiftView, "}");
    await flush();
    expect(show(swiftView)).toBe('func f() {\n    let s = """\n  keep\n    and me\n"""\n}|');

    const rSupport = (await loadSupport(findLanguageDescription("R", "/p/a.r")!))!;
    const rView = make('f <- function() {\ns <- "hello\n  keep\n    and me"\n|', {
      support: rSupport,
      language: "r",
      path: "/p/a.r",
    });
    type(rView, "}");
    await flush();
    expect(show(rView)).toBe('f <- function() {\n    s <- "hello\n  keep\n    and me"\n}|');

    const haxeSupport = (await loadSupport(findLanguageDescription("Haxe", "/p/A.hx")!))!;
    const haxeView = make('function f() {\nvar s = "hello\n  keep\n    and me";\n|', {
      support: haxeSupport,
      language: "haxe",
      path: "/p/A.hx",
    });
    type(haxeView, "}");
    await flush();
    expect(show(haxeView)).toBe('function f() {\n    var s = "hello\n  keep\n    and me";\n}|');

    const phpSupport = (await loadSupport(findLanguageDescription("PHP", "/p/a.php")!))!;
    const phpView = make("<?php\nfunction f() {\n$s = <<<EOT\n  keep\n    and me\nEOT;\n|", {
      support: phpSupport,
      language: "php",
      path: "/p/a.php",
    });
    type(phpView, "}");
    await flush();
    expect(show(phpView)).toBe("<?php\nfunction f() {\n    $s = <<<EOT\n  keep\n    and me\nEOT;\n}|");

    const phpInsideHeredoc = make("<?php\nfunction f() {\n    $s = <<<EOT\n    {\nfoo\n    |\nEOT;\n}", {
      support: phpSupport,
      language: "php",
      path: "/p/a.php",
    });
    type(phpInsideHeredoc, "}");
    await flush();
    expect(findClosingBlock(phpInsideHeredoc.state, phpInsideHeredoc.state.selection.main.head, "php")).toBeNull();
    expect(phpInsideHeredoc.state.doc.toString()).toContain("\n    {\nfoo\n");

    const cppSupport = (await loadSupport(findLanguageDescription("C++", "/p/a.cpp")!))!;
    const cppView = make('void f() {\nconst char* s = "hello \\\n  world";\n|', {
      support: cppSupport,
      language: "cpp",
      path: "/p/a.cpp",
    });
    type(cppView, "}");
    await flush();
    expect(show(cppView)).toBe('void f() {\n    const char* s = "hello \\\n  world";\n}|');

    const rustSupport = await cmLanguages.find((l) => l.name === "Rust")!.load();
    const rustView = make('fn main() {\nlet s = r#"\n  keep me\n"#;\n|', {
      support: rustSupport,
      language: "rust",
      path: "/p/main.rs",
    });
    type(rustView, "}");
    await flush();
    expect(show(rustView)).toBe('fn main() {\n    let s = r#"\n  keep me\n"#;\n}|');

    const goSupport = await cmLanguages.find((l) => l.name === "Go")!.load();
    const goView = make("package main\nfunc main() {\ns := `\n  keep\n`\n|", {
      support: goSupport,
      language: "go",
      path: "/p/main.go",
      unit: "\t",
    });
    type(goView, "}");
    await flush();
    expect(show(goView)).toBe("package main\nfunc main() {\n\ts := `\n  keep\n`\n}|");

    // Preload CSS so parseMixed actually builds a nested CSS tree inside css`…`.
    await loadSupport(findLanguageDescription("CSS", "/p/a.css")!);
    const tsSupport = (await loadSupport(findLanguageDescription("TypeScript", "/p/a.ts")!))!;
    const tsInjectedCss = make("function f() {\nconst styles = css`\n  .box {\n  color: red;\n  |\n`;\n}", {
      support: tsSupport,
      language: "typescript",
      path: "/p/a.ts",
      unit: "  ",
    });
    type(tsInjectedCss, "}");
    await flush();
    expect(show(tsInjectedCss)).toBe("function f() {\nconst styles = css`\n  .box {\n  color: red;\n  }|\n`;\n}");

    const tsOuterAroundCss = make("function f() {\nconst styles = css`\n  .box {\n    color: red;\n  }\n`;\n|", {
      support: tsSupport,
      language: "typescript",
      path: "/p/a.ts",
      unit: "  ",
    });
    type(tsOuterAroundCss, "}");
    await flush();
    expect(show(tsOuterAroundCss)).toBe(
      "function f() {\n  const styles = css`\n  .box {\n    color: red;\n  }\n`;\n}|",
    );

    const tsView = make("function f() {\nconst s = `hi ${\nfoo()\n} bar\n  keep`;\n|", {
      support: tsSupport,
      language: "typescript",
      path: "/p/a.ts",
      unit: "  ",
    });
    type(tsView, "}");
    await flush();
    expect(show(tsView)).toBe("function f() {\n  const s = `hi ${\n    foo()\n  } bar\n  keep`;\n}|");
  });

  it("commits syntax tree past the initial parse window before matching brackets and re-indenting", async () => {
    const padding = "class Pad { void f() { int x = 1; } }\n".repeat(120);
    const view = make(`${padding}class A {\n    void m() {\n        if (ok) { // }\ndoIt();\n        |\n    }\n}`, {
      support: java(),
      language: "java",
    });
    type(view, "}");
    await flush();
    expect(view.state.doc.toString().slice(padding.length)).toBe(
      "class A {\n    void m() {\n        if (ok) { // }\n            doIt();\n        }\n    }\n}",
    );
  });

  it("resumes StreamLanguage string detection from tree checkpoints on large files", async () => {
    const ktSupport = StreamLanguage.define(interpolationParser(kotlin, "Kotlin"));
    // >10,000 chars (MAX_STREAM_SCAN) so skipping stateAfter checkpoints returns null and fails.
    const padding = "fun pad() { val x = 1 }\n".repeat(600);
    const view = make(`${padding}fun tail() {\nval s = """\n  keep\n    and me\n"""\n|`, {
      support: ktSupport,
      language: "kotlin",
      path: "/p/Large.kt",
    });
    // Populate tree checkpoints as CodeMirror's background parser does before the user types at the tail.
    expect(forceParsing(view, view.state.doc.length, 5_000)).toBe(true);
    expect(syntaxTree(view.state).length).toBe(view.state.doc.length);
    type(view, "}");
    await flush();
    expect(view.state.doc.toString().slice(padding.length)).toBe(
      'fun tail() {\n    val s = """\n  keep\n    and me\n"""\n}',
    );
  });

  it("bails cleanly on large unparsed files rather than scanning comments as code", () => {
    const padding = "class Pad { void f() { int x = 1; } }\n".repeat(15_000);
    const doc = `${padding}/*\n{\ncomment body\n}\n*/`;
    const braceEnd = doc.lastIndexOf("}") + 1;
    const state = EditorState.create({ doc, extensions: [java()] });
    expect(findClosingBlock(state, braceEnd, "java")).toBeNull();
  });

  it("does not fire on single-line blocks, strings, comments, paste, read-only, or when disabled", async () => {
    const single = make("if (ok) { doIt(); |", { support: java(), language: "java" });
    type(single, "}");
    await flush();
    expect(show(single)).toBe("if (ok) { doIt(); }|");

    const inString = make("const s = `{\nfoo\n|`;", {
      support: javascript({ typescript: true }),
      language: "typescript",
      path: "/p/a.ts",
    });
    type(inString, "}");
    await flush();
    expect(show(inString)).toBe("const s = `{\nfoo\n}|`;");

    const inComment = make("if (ok) {\ndoIt();\n// |\n", { support: java(), language: "java" });
    type(inComment, "}");
    await flush();
    expect(show(inComment)).toBe("if (ok) {\ndoIt();\n// }|\n");

    const pasted = make("if (ok) {\ndoIt();\n|", { support: java(), language: "java" });
    pasted.dispatch(pasted.state.update(pasted.state.replaceSelection("}"), { userEvent: "input.paste" }));
    await flush();
    expect(pasted.state.doc.toString()).toBe("if (ok) {\ndoIt();\n}");

    const disabled = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      prefs: { smartKeys: { reformatBlockOnTypingBrace: false } },
    });
    type(disabled, "}");
    await flush();
    expect(show(disabled)).toBe("if (ok) {\ndoIt();\n}|");

    const mdProse = make("Some prose {\nnot code\n|", {
      support: markdown({ codeLanguages: cmLanguages }),
      language: "markdown",
      path: "/p/README.md",
    });
    type(mdProse, "}");
    await flush();
    expect(show(mdProse)).toBe("Some prose {\nnot code\n}|");
  });

  it("honors Code Style Do not format and @formatter:off markers", async () => {
    useProject.setState({ project: { name: "demo", root: "/p" } as never });
    const excluded = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      path: "/p/gen/A.java",
      prefs: { codeStyle: { doNotFormat: ["gen/**"] } },
    });
    type(excluded, "}");
    await flush();
    expect(show(excluded)).toBe("if (ok) {\ndoIt();\n}|");

    const guarded = make("if (ok) {\n// @formatter:off\nkeep();\n// @formatter:on\nindentMe();\n|", {
      support: java(),
      language: "java",
      prefs: { codeStyle: { formatterTagsEnabled: true } },
    });
    type(guarded, "}");
    await flush();
    expect(show(guarded)).toBe("if (ok) {\n// @formatter:off\nkeep();\n// @formatter:on\n    indentMe();\n}|");
  });

  it("prefers contributed blockRangeFormatter and falls back to syntax-tree when it returns false", async () => {
    const handled = vi.fn(async () => true);
    const lspView = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      extra: blockRangeFormatter.of(handled),
    });
    type(lspView, "}");
    await flush();
    expect(handled).toHaveBeenCalledOnce();
    expect(handled).toHaveBeenCalledWith(lspView, expect.objectContaining({ from: 0, to: lspView.state.doc.length }));
    // Because the range formatter handled it (no-op), syntax-tree fallback must not overwrite it.
    expect(lspView.state.doc.toString()).toBe("if (ok) {\ndoIt();\n}");

    const declined = vi.fn(async () => false);
    const fallbackView = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      extra: blockRangeFormatter.of(declined),
    });
    type(fallbackView, "}");
    await flush();
    expect(declined).toHaveBeenCalledOnce();
    expect(show(fallbackView)).toBe("if (ok) {\n    doIt();\n}|");
  });

  it("merges async fallback into the typing undo step even after >500ms delay, and bails if selection moves", async () => {
    let finish!: (v: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const slowView = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      extra: blockRangeFormatter.of(() => pending),
    });
    slowView.dispatch(
      slowView.state.update(slowView.state.replaceSelection("}"), {
        userEvent: "input.type",
        annotations: Transaction.time.of(1000),
      }),
    );
    await Promise.resolve();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(2500);
    try {
      finish(false);
      await flush();
      expect(show(slowView)).toBe("if (ok) {\n    doIt();\n}|");
      expect(undo(slowView)).toBe(true);
      expect(slowView.state.doc.toString()).toBe("if (ok) {\ndoIt();\n");
    } finally {
      nowSpy.mockRestore();
    }

    let finishMove!: (v: boolean) => void;
    const movePending = new Promise<boolean>((resolve) => {
      finishMove = resolve;
    });
    const movedView = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      extra: blockRangeFormatter.of(() => movePending),
    });
    type(movedView, "}");
    await Promise.resolve();
    // User moves caret away while formatting is in flight: fallback must not clobber selection.
    movedView.dispatch({ selection: EditorSelection.cursor(0) });
    finishMove(false);
    await flush();
    expect(movedView.state.doc.toString()).toBe("if (ok) {\ndoIt();\n}");
    expect(movedView.state.selection.main.head).toBe(0);
  });

  it("discards stale fallback when the document changes while blockRangeFormatter is in flight", async () => {
    let finish!: (v: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const view = make("if (ok) {\ndoIt();\n|", {
      support: java(),
      language: "java",
      extra: blockRangeFormatter.of(() => pending),
    });
    type(view, "}");
    await Promise.resolve();
    // User keeps typing before the formatter answers.
    type(view, "\nnext();");
    finish(false);
    await flush();
    expect(view.state.doc.toString()).toBe("if (ok) {\ndoIt();\n}\nnext();");
  });

  describe("templates that mix code and markup", () => {
    const load = async (mode: string) => (await loadSupport(findLanguageDescription(mode, "")!))!;

    it.each([
      ["php", "PHP", "<ul>\n  <?php if ($a) { ?>\n    <li>x</li>\n    <pre>\n  a\n     b</pre>\n  <?php | ?>\n</ul>"],
      ["php", "PHP", "<?php if ($a) { ?>\n  <p>x</p>\n<?php } else { ?>\n    <p>\n y</p>\n<?php | ?>"],
      ["php", "PHP", "<?php\nfunction render() {\n  $b = 1;\n  ?>\n  <pre>\n a</pre>\n  <?php\n|"],
      ["jsp", "JSP", "<ul>\n  <% if (a) { %>\n    <li>x</li>\n    <pre>\n  a\n     b</pre>\n  <% | %>\n</ul>"],
      ["ejs", "EJS", "<ul>\n  <% if (a) { %>\n    <li>x</li>\n    <pre>\n  a\n     b</pre>\n  <% | %>\n</ul>"],
      ["gsp", "GSP", "<ul>\n  <% if (a) { %>\n    <li>x</li>\n    <pre>\n  a\n     b</pre>\n  <% | %>\n</ul>"],
      ["gsp", "GSP", "<div>{ ${a}\n<pre>\n  a\n     b</pre>\n|</div>"],
    ])("leaves the markup between the tags alone in %s (%#)", async (language, mode, doc) => {
      const view = make(doc, { support: await load(mode), language, path: `/p/a.${language}` });
      type(view, "}");
      await flush();
      expect(show(view)).toBe(doc.replace("|", "}|"));
    });

    it.each([
      [
        "php",
        "PHP",
        "<ul>\n    <?php if ($a) {\n  foo();\n       bar();\n  | ?>\n</ul>",
        "<ul>\n    <?php if ($a) {\n        foo();\n        bar();\n    }| ?>\n</ul>",
      ],
      [
        "php",
        "PHP",
        "<p>\n x</p>\n<?php if ($a) {\n  foo(); ?><b>x</b><?php bar();\n       baz();\n|",
        "<p>\n x</p>\n<?php if ($a) {\n    foo(); ?><b>x</b><?php bar();\n    baz();\n}|",
      ],
      [
        "jsp",
        "JSP",
        "<%\n    if (a) {\n  x();\n       y();\n  |\n%>",
        "<%\n    if (a) {\n        x();\n        y();\n    }|\n%>",
      ],
      [
        "ejs",
        "EJS",
        "<%\n    if (a) {\n  x();\n       y();\n  |\n%>",
        "<%\n    if (a) {\n        x();\n        y();\n    }|\n%>",
      ],
      [
        "jsp",
        "JSP",
        "<script>\n    if (a) {\n  x(<%= b %>);\n       y();\n  |\n</script>",
        "<script>\n    if (a) {\n        x(<%= b %>);\n        y();\n    }|\n</script>",
      ],
      [
        "php",
        "PHP",
        "<?php $x = 1; ?>\n<script>\n    if (a) {\n  x();\n       y();\n  |\n</script>",
        "<?php $x = 1; ?>\n<script>\n    if (a) {\n        x();\n        y();\n    }|\n</script>",
      ],
      [
        "php",
        "PHP",
        "<p>\n x</p>\n<script>\n    if (a) {\n  x(<?= $b ?>);\n       y();\n  |\n</script>\n<?php f(); ?>",
        "<p>\n x</p>\n<script>\n    if (a) {\n        x(<?= $b ?>);\n        y();\n    }|\n</script>\n<?php f(); ?>",
      ],
    ])("still reformats a block of code in %s (%#)", async (language, mode, doc, expected) => {
      const view = make(doc, { support: await load(mode), language, path: `/p/a.${language}` });
      type(view, "}");
      await flush();
      expect(show(view)).toBe(expected);
    });
  });
});
