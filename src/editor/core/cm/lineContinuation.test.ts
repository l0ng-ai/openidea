import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { joinLines } from "./editing";
import { findLanguageDescription, loadSupport } from "./languages";
import { documentLanguage } from "./renderedDocs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const FILES: Record<string, string> = {
  shellscript: "a.sh",
  dockerfile: "Dockerfile",
  c: "a.c",
  cpp: "a.cpp",
  python: "a.py",
  properties: "a.properties",
  javascript: "a.js",
};

/** Join Lines in `text`: with the caret at `at`, which comes back as `|`, or with all of it selected (`true`). */
async function join(id: string, text: string, at: number | true = 0): Promise<string> {
  const support = (await loadSupport(findLanguageDescription(null, FILES[id]!)!))!;
  const state = EditorState.create({
    doc: text,
    selection: at === true ? EditorSelection.range(0, text.length) : EditorSelection.cursor(at),
    extensions: [support, documentLanguage.of(id)],
  });
  ensureSyntaxTree(state, text.length, 5000);
  const view = new EditorView({ state });
  views.push(view);
  joinLines(view);
  const doc = view.state.doc.toString();
  if (at === true) return doc;
  const { head } = view.state.selection.main;
  return `${doc.slice(0, head)}|${doc.slice(head)}`;
}

describe("Join Lines after a line-continuation backslash", () => {
  it.each([
    ["shellscript", "docker run \\\n  -it alpine", "docker run| -it alpine"],
    ["shellscript", "  ls \\\n  -l", "  ls| -l"],
    ["shellscript", "docker build \\\n  .", "docker build| ."],
    ["shellscript", "[ \\\n  -f a ]", "[| -f a ]"],
    ["shellscript", "echo foo\\\nbar", "echo foo|bar"],
    ["shellscript", "echo foo\\\n  bar", "echo foo| bar"],
    ["shellscript", "ls \\\n", "ls|"],
    ["dockerfile", "RUN apk add \\\n    curl", "RUN apk add| curl"],
    ["python", "x = 1 + \\\n    2", "x = 1 +| 2"],
    ["python", "x = a\\\n    .b()", "x = a|.b()"],
    ["c", "#define MAX(a, b) \\\n  ((a) > (b))", "#define MAX(a, b)| ((a) > (b))"],
    ["cpp", "#define INIT \\\n  .x = 1", "#define INIT| .x = 1"],
    ["properties", "names=a,\\\n      b", "names=a,|b"],
    ["properties", "text=one \\\n     two", "text=one |two"],
    ["shellscript", "echo a\\ \\\n  b", "echo a\\ | b"],
    ["shellscript", "echo a\\ \\\nb", "echo a\\ |b"],
    ["dockerfile", "RUN apk add \\  \n    curl", "RUN apk add| curl"],
    ["dockerfile", "RUN <<EOF\nls \\\n  -l\nEOF", "RUN <<EOF\nls| -l\nEOF", 10],
    ["dockerfile", "COPY <<A /x\na\nA\nRUN ls \\\n  -l", "COPY <<A /x\na\nA\nRUN ls| -l", 16],
    ["python", "from \\\n  . import x", "from| . import x"],
    ["python", "x = 1 \\\n  .real", "x = 1| .real"],
    ["c", '#define S "a" \\\n  "b"', '#define S "a"| "b"'],
    ["properties", "a=1,\\\n  #2,\\\n  #3", "a=1,\\\n  #2,|#3", 6],
    ["properties", "# a \\\nb=1,\\\n  2", "# a \\\nb=1,|2", 6],
  ])("%s: %j becomes %j", async (id, text, expected, caret = 0) => {
    expect(await join(id, text, caret)).toBe(expected);
  });

  it("joins every selected line", async () => {
    expect(await join("shellscript", "docker run \\\n  -it \\\n  \\\n  alpine", true)).toBe("docker run -it alpine");
    expect(await join("properties", "a=1,\\\n  2,\\\n  3", true)).toBe("a=1,2,3");
    expect(await join("properties", "a=#1,\\\n  #2,\\\n  !3,\\\n  4", true)).toBe("a=#1,#2,!3,4");
    expect(await join("shellscript", "echo foo\\\n\\\n  bar", true)).toBe("echo foo bar");
    expect(await join("c", "int foo\\\n\\\nbar;", true)).toBe("int foobar;");
  });

  it.each([
    ["an escaped backslash", "shellscript", "echo a\\\\\nls", "echo a\\\\| ls"],
    ["an escaped backslash", "properties", "a=1\\\\\nb=2", "a=1\\\\| b=2"],
    ["a backslash before a space", "shellscript", "echo a\\ \nls", "echo a\\| ls"],
    ["a comment", "shellscript", "# a \\\n# b", "# a \\| b"],
    ["a comment", "python", "# a \\\n# b", "# a \\| b"],
    ["a comment", "properties", "# a \\\n# b", "# a \\| b"],
    ["a string", "shellscript", "echo 'a \\\n  b'", "echo 'a \\| b'"],
    ["a string", "python", "x = 'a \\\n  b'", "x = 'a \\| b'"],
    ["a string", "c", '#define L "a \\\n  b"', '#define L "a \\| b"'],
    ["a comment line follows", "dockerfile", "RUN a && \\\n  # note\n  b", "RUN a && \\| # note\n  b"],
    ["a copied file", "dockerfile", "COPY <<'EOF' /x\na \\\n  b\nEOF", "COPY <<'EOF' /x\na \\| b\nEOF", 16],
    ["a language without them", "javascript", "a \\\n  b", "a \\| b"],
  ])("keeps the backslash: %s in %s", async (_what, id, text, expected, caret = 0) => {
    expect(await join(id, text, caret)).toBe(expected);
  });
});
