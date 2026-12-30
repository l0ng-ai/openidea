import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { ENCODING_CHOICES } from "@/platform/editorSettings";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { editorConfigInspectionsExtension, editorConfigProblems } from "./inspections";

const PATH = "/dev/acme-api/.editorconfig";

/** `line: underlined text — message` of each problem. */
function problems(text: string): string[] {
  const { doc } = EditorState.create({ doc: text });
  return editorConfigProblems(doc).map((p) => `${p.line}: ${doc.sliceString(p.from, p.to)} — ${p.message}`);
}

describe("values", () => {
  it.each([
    ["indent_style", ["space", "tab", "Tab", "unset"], ["spaces", "2"]],
    ["indent_size", ["2", "3", "tab", "256", "unset"], ["0", "257", "-2", "2px", "2.5", "space"]],
    ["tab_width", ["4", "UNSET"], ["tab", "0"]],
    ["end_of_line", ["lf", "crlf", "cr"], ["\\n", "native"]],
    ["charset", ["utf-8", "UTF-8", "utf-8-bom", "latin1", ...ENCODING_CHOICES.map(([l]) => l)], ["utf8", "ascii"]],
    ["trim_trailing_whitespace", ["true", "FALSE"], ["yes", "1"]],
    ["insert_final_newline", ["true", "false"], ["on"]],
    ["max_line_length", ["off", "120", "1000"], ["none", "-1", "99999999999"]],
  ])("of %s", (key, accepted, rejected) => {
    for (const value of accepted) expect(problems(`[*]\n${key} = ${value}`)).toEqual([]);
    for (const value of rejected)
      expect(problems(`[*]\n${key} = ${value}`)).toEqual([`2: ${value} — Invalid value '${value}' for '${key}'`]);
  });

  it("leaves other tools' properties, values not typed yet and lines without a separator alone", () => {
    expect(problems("[*]\nquote_type = whatever\nij_java_x = 1 # y\nindent_style =\nindent_size\n= 4\nroot =")).toEqual(
      [],
    );
  });

  it("reports a comment behind a value that is right without it", () => {
    const message = "The comment is read as part of the value of 'indent_size'. Put it on its own line";
    expect(problems("[*]\nindent_size = 4 # four")).toEqual([`2: 4 # four — ${message}`]);
    expect(problems("[*]\nindent_size = 4\t; four")).toEqual([`2: 4\t; four — ${message}`]);
    expect(problems("[*]\nindent_size = x # y")).toEqual(["2: x # y — Invalid value 'x # y' for 'indent_size'"]);
  });

  it("checks root above the first section, and only root there", () => {
    expect(problems("root = true\n[*]")).toEqual([]);
    expect(problems("root: yes\nindent_style = spaces\n[*]")).toEqual(["1: yes — Invalid value 'yes' for 'root'"]);
  });
});

describe("duplicates", () => {
  it("reports every line but the last, whatever the case and the separator", () => {
    expect(problems("[*]\n  Indent_Size = 2\nindent_size: 3\n# indent_size = 9\nindent_size = 4")).toEqual([
      "2: Indent_Size — 'Indent_Size' is set again on line 5, which overrides this value",
      "3: indent_size — 'indent_size' is set again on line 5, which overrides this value",
    ]);
  });

  it("does not compare sections, even with the same header", () => {
    expect(problems("[*]\nindent_size = 2\n[*]\nindent_size = 4\n[{a,b}]\nindent_size = 8")).toEqual([]);
    expect(problems("[*]\nindent_size = 2\n[*.py] # Python\nindent_size = 4\n[*.js\nindent_size = 8")).toEqual([]);
  });

  it("ignores what is above the first section, except root", () => {
    expect(problems("indent_size = 2\nindent_size = 4\nroot = false\nroot = true\n[*]")).toEqual([
      "3: root — 'root' is set again on line 4, which overrides this value",
    ]);
  });

  it("covers properties the IDE does not know", () => {
    expect(problems("[*.cs]\ndotnet_diagnostic.CA1.severity = none\ndotnet_diagnostic.CA1.severity = error")).toEqual([
      "2: dotnet_diagnostic.CA1.severity — 'dotnet_diagnostic.CA1.severity' is set again on line 3, which overrides this value",
    ]);
  });
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, { path = PATH, readOnly = false } = {}) => {
    const context = { path, language: "ini", doc: 1, readOnly, virtual: false, large: false } as EditorDocContext;
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [EditorState.readOnly.of(readOnly), editorConfigInspectionsExtension(context)],
      }),
    });
    views.push(view);
    return view;
  };
  const messages = (path = PATH) => diagnosticsFor(path).map((d) => d.message);
  /** Runs the only fix at the caret and returns the text. */
  const fix = (doc: string, label: string) => {
    const view = mount(doc.replace("|", ""));
    view.dispatch({ selection: { anchor: doc.indexOf("|") } });
    const offered = contributedIntentions(view);
    expect(offered.map((i) => i.label)).toEqual([label]);
    void offered[0]!.run();
    return view.state.doc.toString();
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    vi.useRealTimers();
    useProject.setState({ settings: null });
  });

  it("publishes warnings, follows edits and clears with the last editor", () => {
    const view = mount("[*]\nindent_style = spaces");
    const split = mount("[*]\nindent_style = spaces");
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "EditorConfig",
        range: { start: { line: 1, col: 15 }, end: { line: 1, col: 21 } },
      },
    ]);
    split.destroy();
    views = [view];
    expect(messages()).toHaveLength(1);
    view.dispatch({ changes: { from: 24, to: 25 } });
    vi.advanceTimersByTime(300);
    expect(messages()).toEqual([]);
    view.dispatch({ changes: { from: 24, insert: "s" } });
    vi.advanceTimersByTime(300);
    expect(messages()).toHaveLength(1);
    view.destroy();
    views = [];
    expect(messages()).toEqual([]);
  });

  it("only looks at .editorconfig", () => {
    mount("[*]\nindent_style = spaces", { path: "/dev/acme-api/setup.cfg" });
    expect(messages("/dev/acme-api/setup.cfg")).toEqual([]);
  });

  it("removes an overridden line", () => {
    expect(fix("[*]\ntab_width = 2|\ntab_width = 4\n", "Remove property")).toBe("[*]\ntab_width = 4\n");
  });

  it("moves root to the top, or removes it when the file has one there", () => {
    expect(fix("# Style\n[*]\ntab_width = 2\n|root = true", "Move to the top of the file")).toBe(
      "root = true\n\n# Style\n[*]\ntab_width = 2",
    );
    expect(fix("root = true\n[*]\nroot| = true\ntab_width = 2", "Remove property")).toBe(
      "root = true\n[*]\ntab_width = 2",
    );
  });

  it.each([
    ["the top has another value", "root = false\n[*]\nroot = true"],
    ["the value is not one root takes", "[*]\nroot = tru"],
    ["a later line sets it too", "[*]\nroot = false\n[a]\nroot = true"],
  ])("leaves a misplaced root without a fix when %s", (_, text) => {
    const view = mount(text);
    view.dispatch({ selection: { anchor: text.indexOf("]\nroot") + 2 } });
    expect(messages()).toContain("'root' has no effect inside a section");
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("offers the fix on the problem's range, not in a read-only file", () => {
    const text = "[*]\ntab_width = 2\ntab_width = 4";
    expect(contributedQuickFixes(mount(text), 4, 13)).toHaveLength(1);
    expect(contributedQuickFixes(mount(text), 18, 27)).toEqual([]);
    expect(contributedQuickFixes(mount(text, { readOnly: true }), 4, 13)).toEqual([]);
  });

  it("offers no fix for an inspection that is turned off", () => {
    const view = mount("[*]\ntab_width = 2\ntab_width = 4");
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { "builtin:editorconfig-duplicate-property": { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as unknown as Settings,
    });
    expect(messages()).toEqual([]);
    expect(contributedQuickFixes(view, 4, 13)).toEqual([]);
  });
});
