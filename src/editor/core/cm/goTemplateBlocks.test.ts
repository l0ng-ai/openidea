import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, Prec, StateEffect, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { baseExtensions, type SetupOptions } from "./setup";

const HTML = "Go HTML Template";
const TEXT = "Go Template";
const HELM = "Helm Template";
const IDS: Record<string, string> = { [HTML]: "gohtml", [TEXT]: "gotmpl", [HELM]: "helm-template" };

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ settings: null });
});

/** An editor in `mode` on `marked`, its caret at `|`, with the extensions of an editor tab. */
async function editor(mode: string, marked: string, extra: Extension = []): Promise<EditorView> {
  const at = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path: "", language: IDS[mode]!, uiMode: null, readOnly: false },
          settings: useProject.getState().settings?.editor,
          info: { id: IDS[mode] } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: await loadSupport(findLanguageDescription(mode, "")!),
          docLength: doc.length,
          contributions: [],
        }),
        extra,
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

/** The document with `|` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.doc.sliceString(0, head)}|${v.state.doc.sliceString(head)}`;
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

const typed = async (mode: string, marked: string, text: string, extra?: Extension) =>
  type(await editor(mode, marked, extra), text);

describe("{{ end }} of a block action", () => {
  const starts = ["{{ if .A }}", "{{ range $i, $x := .A }}", "{{ with .A }}", '{{ define "a" }}', '{{ block "a" . }}'];
  it.each([HTML, TEXT, HELM].flatMap((mode) => starts.map((start) => [mode, start] as const)))(
    "is added in %s when %s is finished",
    async (mode, start) => {
      expect(await typed(mode, "|", start)).toBe(`${start}|{{ end }}`);
    },
  );

  it("is written as the start of the block is", async () => {
    expect(await typed(TEXT, "|", "{{if .A}}")).toBe("{{if .A}}|{{end}}");
    expect(await typed(HELM, "|", "{{- if .A }}")).toBe("{{- if .A }}|{{- end }}");
    // The end's own right side would trim the text after the block.
    expect(await typed(HELM, "|", "{{- if .A -}}")).toBe("{{- if .A -}}|{{- end }}");
    expect(await typed(TEXT, "|", "{{   if .A }}")).toBe("{{   if .A }}|{{ end }}");
    expect(await typed(TEXT, "{{\n  if .A\n}|", "}")).toBe("{{\n  if .A\n}}|{{ end }}");
  });

  it.each([
    "{{ .A }}",
    '{{ template "a" . }}',
    "{{ break }}",
    "{{ end }}",
    "{{ iff }}",
    "{{ ifé }}",
    "{{ $if }}",
    "{{ .if }}",
    "{{-if .A }}",
    "{{/* if .A }}",
  ])("is not added to %s", async (action) => {
    const v = await editor(TEXT, "|");
    expect(type(v, action).split("|")[0]).toBe(action);
    expect(v.state.doc.toString()).not.toMatch(/end \}\}$|end\}\}$/.test(action) ? /end.*end/ : /end/);
  });

  it("is not added to an else, which continues its block", async () => {
    expect(await typed(TEXT, "{{ if .A }}|{{ end }}", "{{ else if .B }}")).toBe(
      "{{ if .A }}{{ else if .B }}|{{ end }}",
    );
  });

  it("is not added when the block has one", async () => {
    expect(await typed(TEXT, "{{ if .A }|\nx\n{{ end }}", "}")).toBe("{{ if .A }}|\nx\n{{ end }}");
    expect(await typed(TEXT, "{{ if .A }|{{ range .B }}{{ end }}{{ else }}{{ end }}", "}")).toBe(
      "{{ if .A }}|{{ range .B }}{{ end }}{{ else }}{{ end }}",
    );
    expect(await typed(TEXT, "{{ define `a` }}{{ if .A }|{{ end }}{{ end }}", "}")).toBe(
      "{{ define `a` }}{{ if .A }}|{{ end }}{{ end }}",
    );
  });

  it("is added when the ends after it belong to the blocks around it", async () => {
    expect(await typed(TEXT, "{{ define `a` }}\n|\n{{ end }}", "{{ if .A }}")).toBe(
      "{{ define `a` }}\n{{ if .A }}|{{ end }}\n{{ end }}",
    );
    expect(await typed(TEXT, "|{{ if .B }}{{ end }}", "{{ if .A }}")).toBe("{{ if .A }}|{{ end }}{{ if .B }}{{ end }}");
    // The end before it closed nothing.
    expect(await typed(TEXT, "{{ end }}|", "{{ if .A }}")).toBe("{{ end }}{{ if .A }}|{{ end }}");
  });

  it("is not added to a block that goes on with an else", async () => {
    expect(await typed(TEXT, "{{ if .A }|x{{ else }}y", "}")).toBe("{{ if .A }}|x{{ else }}y");
    // This else is the outer block's.
    expect(await typed(TEXT, "{{ if .A }}{{ if .B }|{{ else }}y{{ end }}", "}")).toBe(
      "{{ if .A }}{{ if .B }}|{{ end }}{{ else }}y{{ end }}",
    );
  });

  it.each([
    // An else directly in a `block` has no owner.
    '{{ if .A }}{{ block "b" . }}{{ if .C }|x{{ else }}y{{ end }}{{ end }}',
    // The outer block has its else.
    "{{ if .A }}a{{ else }}{{ if .B }|x{{ else }}y{{ end }}",
    "{{ if .A }}a{{ else }}{{ if .B }|x{{ else if .C }}y{{ end }}",
    "{{ if .A }}{{ if .B }|x{{ end }}y{{ else }}z",
    "{{ range .A }}{{ if .B }|x{{ else if .C }}y{{ end }}",
    "{{ if .A }}{{ with .B }|x{{ else with .C }}y{{ end }}",
  ])("is not added when that breaks the template: %s", async (marked) => {
    expect(await typed(TEXT, marked, "}")).toBe(marked.replace("|", "}|"));
  });

  it("does not look for ends past a define, which is never inside a block", async () => {
    expect(await typed(TEXT, "{{ define `a` }}\n{{ define `b` }}{{ if .A }|x{{ end }}{{ end }}", "}")).toBe(
      "{{ define `a` }}\n{{ define `b` }}{{ if .A }}|x{{ end }}{{ end }}",
    );
    expect(await typed(TEXT, "|\n{{ define `b` }}{{ end }}{{ end }}", "{{ if .A }}")).toBe(
      "{{ if .A }}|{{ end }}\n{{ define `b` }}{{ end }}{{ end }}",
    );
  });

  it("is replaced by the end typed right before it", async () => {
    expect(await typed(TEXT, "|", "{{ if .A }}x{{ else }}y{{ end }}")).toBe("{{ if .A }}x{{ else }}y{{ end }}|");
    expect(await typed(HTML, "{{ define `a` }}|\n{{ end }}", "{{if .A}}x{{end}}")).toBe(
      "{{ define `a` }}{{if .A}}x{{end}}|\n{{ end }}",
    );
    // The range has no end yet.
    expect(await typed(TEXT, "{{ range .X }}\n|\nrest", "{{ if .A }}{{ with .B }}x{{ end }}{{ end }}")).toBe(
      "{{ range .X }}\n{{ if .A }}{{ with .B }}x{{ end }}{{ end }}|\nrest",
    );
    // The outer block's end stays when the typed one closes a block that was pasted.
    const v = await editor(TEXT, "|");
    type(v, "{{ if .A }}");
    v.dispatch(v.state.replaceSelection("{{ range .B }}x"), { userEvent: "input.paste" });
    expect(type(v, "{{ end }}")).toBe("{{ if .A }}{{ range .B }}x{{ end }}|{{ end }}");
    // Not one the user wrote, even with a stray end below.
    expect(await typed(TEXT, "{{ define `a` }}{{ if .A }}x{{ end }|{{ end }}\n{{ end }}", "}")).toBe(
      "{{ define `a` }}{{ if .A }}x{{ end }}|{{ end }}\n{{ end }}",
    );
    // Both ends close a block.
    expect(await typed(TEXT, "{{ if .A }}{{ if .B }}{{ end }|{{ end }}", "}")).toBe(
      "{{ if .A }}{{ if .B }}{{ end }}|{{ end }}",
    );
  });

  it("is kept once edited", async () => {
    const v = await editor(TEXT, "|");
    type(v, "{{ if .A }}");
    const at = v.state.doc.toString().lastIndexOf("}}");
    v.dispatch({ changes: { from: at, insert: "-" }, userEvent: "input.type" });
    expect(type(v, "x{{ end }}")).toBe("{{ if .A }}x{{ end }}|{{ end -}}");
  });

  it("keeps the caret in view", async () => {
    let scrolled = false;
    const v = await editor(
      TEXT,
      "{{ if .A }|",
      EditorView.updateListener.of((u) => {
        scrolled = u.transactions.some((tr) => tr.scrollIntoView);
      }),
    );
    expect(type(v, "}")).toBe("{{ if .A }}|{{ end }}");
    expect(scrolled).toBe(true);
    type(v, "{{ end }");
    expect(type(v, "}")).toBe("{{ if .A }}{{ end }}|");
    expect(scrolled).toBe(true);
  });

  it("is not added when another handler drops the key", async () => {
    const drop = Prec.lowest(EditorView.inputHandler.of(() => true));
    expect(await typed(TEXT, "{{ if .A }|", "}", drop)).toBe("{{ if .A }|");
  });

  it("does not count actions in comments and strings, or unfinished ones", async () => {
    expect(await typed(TEXT, "|{{/* {{ end }} */}}", "{{ if .A }}")).toBe("{{ if .A }}|{{ end }}{{/* {{ end }} */}}");
    expect(await typed(TEXT, '|{{ "{{ end }}" }}{{ `\n{{ end }}` }}', "{{ if .A }}")).toBe(
      '{{ if .A }}|{{ end }}{{ "{{ end }}" }}{{ `\n{{ end }}` }}',
    );
    expect(await typed(TEXT, "{{ .Open\n|", "{{ if .A }}")).toBe("{{ .Open\n{{ if .A }}|{{ end }}");
    expect(await typed(TEXT, "it's {{ .A 'x }}\n|", "{{ if .A }}")).toBe("it's {{ .A 'x }}\n{{ if .A }}|{{ end }}");
  });

  it("does not finish an action inside its string", async () => {
    expect(await typed(TEXT, '{{ if eq .A "}|" }}', "}")).toBe('{{ if eq .A "}}|" }}');
  });

  it("keeps a brace of the template after the caret", async () => {
    expect(await typed(TEXT, "|", '{"a": {{ if .A }}')).toBe('{"a": {{ if .A }}|{{ end }}}');
    expect(await typed(TEXT, '{"a": {{ if .A }|}', "}")).toBe('{"a": {{ if .A }}|{{ end }}}');
    useProject.setState({ settings: { editor: { smartKeys: { pairBrackets: false } } } as never });
    expect(await typed(TEXT, '{\n  "a": |}', "{{ if .A }}")).toBe('{\n  "a": {{ if .A }}|{{ end }}}');
  });

  it("steps over the paired braces only", async () => {
    expect(await typed(TEXT, "type T struct { |\n}", "{{ range .F }}")).toBe(
      "type T struct { {{ range .F }}|{{ end }}\n}",
    );
    expect(await typed(TEXT, "|", '{{ if eq .A "{" }}')).toBe('{{ if eq .A "{" }}|{{ end }}');
  });

  it("goes in with the brace in one edit, which undo takes back", async () => {
    const v = await editor(TEXT, "{{ if .A }|");
    const edits: string[] = [];
    v.dispatch({
      effects: StateEffect.appendConfig.of(
        EditorView.updateListener.of((u) => {
          if (u.docChanged) edits.push(u.state.doc.toString());
        }),
      ),
    });
    type(v, "}");
    expect(edits).toEqual(["{{ if .A }}{{ end }}"]);
    undo(v);
    expect(shown(v)).toBe("{{ if .A }|");
  });

  it("leaves read-only text and several carets alone", async () => {
    expect(await typed(TEXT, "{{ if .A }|", "}", EditorState.readOnly.of(true))).not.toContain("end");
    const v = await editor(TEXT, "{{ if .A }|\n{{ if .B }", EditorState.allowMultipleSelections.of(true));
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(10), EditorSelection.cursor(21)]) });
    type(v, "}");
    expect(v.state.doc.toString()).toBe("{{ if .A }}\n{{ if .B }}");
  });

  it("counts lines of a CRLF file as the editor does", async () => {
    const v = await editor(TEXT, "|", EditorState.lineSeparator.of("\r\n"));
    v.dispatch({ changes: { from: 0, insert: "a\r\nb\r\n  " }, selection: EditorSelection.cursor(6) });
    expect(type(v, "{{ if .A }}\nx")).toBe("a\nb\n  {{ if .A }}\n  x|\n  {{ end }}");
  });
});

describe("Enter between a block's start and its {{ end }}", () => {
  it("opens a line in the block", async () => {
    expect(await typed(HTML, "<ul>\n  |\n</ul>", "{{ range .A }}\nx")).toBe(
      "<ul>\n  {{ range .A }}\n    x|\n  {{ end }}\n</ul>",
    );
    // Text and YAML keep the indentation: it is part of the output.
    expect(await typed(TEXT, "\t|", "{{ range .A }}\nx")).toBe("\t{{ range .A }}\n\tx|\n\t{{ end }}");
    expect(await typed(HELM, "spec:\n  |", "{{- if .A }}\nx")).toBe("spec:\n  {{- if .A }}\n  x|\n  {{- end }}");
    // The block is indented as the first line of its action.
    expect(await typed(TEXT, "  {{ if and .A\n      .B }}|{{ end }}", "\nx")).toBe(
      "  {{ if and .A\n      .B }}\n  x|\n  {{ end }}",
    );
  });

  it("is a plain Enter elsewhere", async () => {
    expect(await typed(TEXT, "{{ .A }}|{{ end }}", "\n")).toBe("{{ .A }}\n|{{ end }}");
    expect(await typed(TEXT, "{{ if .A }}|{{ else }}{{ end }}", "\n")).toBe("{{ if .A }}\n|{{ else }}{{ end }}");
    expect(await typed(TEXT, "{{ if .A }}x|{{ end }}", "\n")).toBe("{{ if .A }}x\n|{{ end }}");
    expect(await typed(TEXT, "{{/* {{ if .A }}|{{ end }} */}}", "\n")).toBe("{{/* {{ if .A }}\n|{{ end }} */}}");
  });

  it("is a plain Enter with smart indent off", async () => {
    const smartKeys = { smartIndent: false };
    useProject.setState({ settings: { editor: { smartKeys } } as never });
    expect(await typed(TEXT, "  |", "{{ if .A }}\n")).toBe("  {{ if .A }}\n  |{{ end }}");
  });
});
