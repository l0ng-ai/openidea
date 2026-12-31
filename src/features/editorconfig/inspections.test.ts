import { history, undo } from "@codemirror/commands";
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

  it("does not compare the properties of two sections", () => {
    expect(problems("[*]\nindent_size = 2\n[*.md]\nindent_size = 4\n[{a,b}]\nindent_size = 8")).toEqual([]);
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

describe("sections with the same pattern", () => {
  const SAME = (line: number) => `The section on line ${line} has the same file pattern`;

  it("reports each of them with the one before it, or after the first", () => {
    expect(problems("[*.ts]\na = 1\n[*]\n  [*.ts]  \nb = 1\n[*.ts]")).toEqual([
      `1: [*.ts] — ${SAME(4)}`,
      `4: [*.ts] — ${SAME(1)}`,
      `6: [*.ts] — ${SAME(4)}`,
    ]);
  });

  it("knows the alternatives of a pattern in another order", () => {
    expect(problems("[{src,lib}/*.{ts,js}]\n[{lib,src}/*.{js,ts}]")).toHaveLength(2);
  });

  it.each([
    ["case", "[*.ts]\n[*.TS]"],
    ["fewer alternatives", "[*.{js,ts,vue}]\n[*.{js,ts}]"],
    ["a space in a name", "[a b.ts]\n[ab.ts]"],
    ["escaped braces", "[\\{b,a}]\n[\\{a,b}]"],
    ["a character class", "[[{b,-a}]]\n[[{-a,b}]]"],
    ["headers the IDE can't read", "[*.ts\n[*.ts\n[*.py] # a\n[*.py] # a\n[\n["],
    ["a commented-out header", "[*.ts]\n# [*.ts]"],
  ])("tells apart patterns that differ: %s", (_, text) => {
    expect(problems(text)).toEqual([]);
  });
});

describe("spaces in a pattern", () => {
  const SPACES = "The spaces between the alternatives are read as part of the file names";

  it.each(["[*.{js, ts}]", "[{ *.go,go.mod }]", "[{a,{b ,c}}/*.md]", "[{a,\tb}]", "[[ab]\\{{a\\ , b}]"])(
    "around the alternatives of %s",
    (header) => {
      expect(problems(`[*]\n  ${header}  \nindent_size = 2`)).toEqual([`2: ${header} — ${SPACES}`]);
    },
  );

  it.each([
    ["inside a name", "[My File.txt]\n[{My File.txt,b}]"],
    ["that are escaped", "[{a,\\ b}]"],
    ["in a character class", "[{a,[, ]}]\n[{a,[!], ]b}]"],
    ["in braces that are not a list", "[\\{a, b\\}]\n[a, b]"],
    ["where an alternative is still being typed", "[*.{js, }]\n[{ ,js}]\n[{js, ,ts}]"],
    ["in a pattern the IDE can't read", "[*.{js, ts]\n[{a, b}[c]\n[{a, b}\\]\n[{a, b}] # c\n[{a, b}\n[{a, b}}]"],
    ["in a pattern with an empty character class", "[{a, b}[]]\n[{a,[!], b}]\n[{a, b}[^]]"],
    ["around the pattern", "[ *.ts ]"],
    ["in a comment or a value", "# [{a, b}]\n[*]\nx = [{a, b}]"],
  ])("are fine %s", (_, text) => {
    expect(problems(text)).toEqual([]);
  });
});

describe("properties of other sections", () => {
  const overridden = (name: string, line: number) =>
    `${name} — '${name}' has no effect: the section with line ${line} sets it again for the same files`;
  const redundant = (name: string, line: number) =>
    `${name} — '${name}' already has this value for these files from line ${line}`;

  it("reports a value that a later section for the same files or more overrides", () => {
    expect(problems("[*.md]\nTrim = false\nx = 1\n[*]\ntrim = true")).toEqual([`2: ${overridden("Trim", 5)}`]);
    expect(problems("[a.{js,ts}]\nx = 1\n[*.ts]\nx = 2\n[*.{ts,js}]\nx = 3\n[*]\nx = 3")).toEqual([
      `2: ${overridden("x", 6)}`,
      `4: ${overridden("x", 6)}`,
      `6: ${overridden("x", 8)}`,
    ]);
  });

  it("reports a value the same files have from an earlier section", () => {
    expect(problems("[*]\nindent_size = 4\n[*.py]\nindent_size = 4\nx = 1")).toEqual([
      `4: ${redundant("indent_size", 2)}`,
    ]);
    // The section for other files in between doesn't matter, nor does one with the same value.
    expect(problems("[*]\nx = 4\n[*.md]\nx = 2\n[a.*]\nx = 4\n[*.py]\nx = 4")).toEqual([`8: ${redundant("x", 2)}`]);
  });

  it("reports the earlier one of two sections with the same files", () => {
    expect(problems("[{*.js,*.ts}]\nx = 1\n[*.{js,ts}]\nx = 1")).toEqual([`2: ${overridden("x", 4)}`]);
  });

  it("compares the last value a section sets", () => {
    expect(problems("[*]\nx = 1\nx = 2\n[*.py]\nx = 1").slice(1)).toEqual([]);
    expect(problems("[*]\nx = 1\nx = 2\n[*.py]\nx = 2").slice(1)).toEqual([`5: ${redundant("x", 3)}`]);
  });

  it.each([
    ["overrides some of the files", "[*]\nx = 1\n[*.md]\nx = 2"],
    ["may have changed the value before", "[*]\nx = 1\n[a.*]\nx = 2\n[*.py]\nx = 1"],
    ["unsets it in between", "[*]\nx = 1\n[*.py]\nx = unset\n[a.py]\nx = 1"],
    ["has the property without a value yet", "[*.py]\nx = 1\n[*]\nx ="],
    ["is the one being typed", "[*]\nx = 1\n[*.py]\nx ="],
    ["has the value of the last of two lines", "[*]\nx = 1\n[*.py]\nx = 2\nx = 1"],
    ["sets another property", "[*]\nx = 1\n[*.py]\ny = 1"],
    ["is below a header the IDE can't read", "[*.py]\nx = 1\n[*] # all\nx = 1"],
  ])("leaves a property alone when another section %s", (_, text) => {
    expect(problems(text).filter((p) => !p.includes("is set again"))).toEqual([]);
  });
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, { path = PATH, readOnly = false, history: undoable = false } = {}) => {
    const context = { path, language: "ini", doc: 1, readOnly, virtual: false, large: false } as EditorDocContext;
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [
          EditorState.readOnly.of(readOnly),
          undoable ? history() : [],
          editorConfigInspectionsExtension(context),
        ],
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

  it.each([
    [
      "into the first one, with its comment",
      "root = true\n\n[*.ts]\nindent_size = 2\n\n# Python\n[*.py]\nindent_size = 4\n\n# Long lines\n|[*.ts]\n# as Prettier\nmax_line_length = 120\n\n[*.md]\nindent_size = 3\n",
      "root = true\n\n[*.ts]\nindent_size = 2\n# Long lines\n# as Prettier\nmax_line_length = 120\n\n# Python\n[*.py]\nindent_size = 4\n\n[*.md]\nindent_size = 3\n",
    ],
    ["from the first one", "|[*.ts]\na = 1\n[*.py]\nb = 1\n[*.ts]\na = 2", "[*.ts]\na = 1\na = 2\n[*.py]\nb = 1"],
    [
      "into the second one when a section between them sets a property it overrides",
      "# Style\n\n# TypeScript\n[*.ts]\na = 1\n# b = 1\n\n[*]\nc = 1\n\n# More\n|[*.ts]\nC = 2\n",
      "# Style\n\n[*]\nc = 1\n\n# TypeScript\n[*.ts]\na = 1\n# b = 1\n# More\nC = 2\n",
    ],
    [
      "without a line left of an empty one",
      "[*.ts]\na = 1\n\n[*]\nb = 1\n\n|[*.ts]\n",
      "[*.ts]\na = 1\n\n[*]\nb = 1\n",
    ],
    [
      "and leaves comments on what follows and at the top of the file alone",
      "# Style\n\n[*.ts]\nA = 1\n[*]\na = 2\n|[*.ts]\na = 3\n\n# Web\n\n# CSS\n[*.css]\na = 4",
      "# Style\n\n[*]\na = 2\n[*.ts]\nA = 1\na = 3\n\n# Web\n\n# CSS\n[*.css]\na = 4",
    ],
    [
      "and parts a moved comment from the next header",
      "[*.ts]\na = 1\n[*.py]\nb = 1\n|[*.ts]\nc = 1\n# d = 1",
      "[*.ts]\na = 1\nc = 1\n# d = 1\n\n[*.py]\nb = 1",
    ],
    [
      "and keeps the blank line above what follows",
      "[*.ts]\na = 1\n[*.py]\nb = 1\n|[*.ts]\nc = 1\n\n# Web\n\n[*.css]\nd = 1",
      "[*.ts]\na = 1\nc = 1\n[*.py]\nb = 1\n\n# Web\n\n[*.css]\nd = 1",
    ],
  ])("merges two sections %s", (_, text, merged) => {
    expect(fix(text, "Merge duplicate sections")).toBe(merged);
  });

  it("merges two sections in one undo step", () => {
    const text = "[*.ts]\na = 1\n[*]\nb = 1\n[*.ts]\na = 2\n";
    const view = mount(text, { history: true });
    void contributedIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).not.toBe(text);
    undo(view);
    expect(view.state.doc.toString()).toBe(text);
  });

  it.each([
    ["a file would get another value", "[*.ts]\na = 1\nb = 1\n[*]\na = 2\nb = 2\n[*.ts]\nb = 3"],
    ["the first one would leave the comment at the top", "# TS\n[*.ts]\na = 1\n[*]\na = 2\n[*.ts]\na = 3"],
    ["the IDE can't read a header", "[*.ts]\na = 1\n[*.py] # Python\nb = 1\n[*.ts]\nc = 1"],
  ])("does not merge sections when %s", (_, text) => {
    const view = mount(text);
    expect(messages().filter((m) => m.includes("the same file pattern"))).toHaveLength(2);
    expect(contributedIntentions(view).map((i) => i.label)).not.toContain("Merge duplicate sections");
  });

  it("removes a property another section overrides or already sets", () => {
    expect(fix("[*.md]\nx = |1\ny = 2\n[*]\nx = 3", "Remove property")).toBe("[*.md]\ny = 2\n[*]\nx = 3");
    expect(fix("[*]\nx = 1\n[*.md]\n|x = 1", "Remove property")).toBe("[*]\nx = 1\n[*.md]");
  });

  it("removes the spaces between alternatives, and only those", () => {
    expect(fix("root = true\n  |[{ My File.txt,\tb , {c, d}}/*.{js,  ts}]\na = 1", "Remove spaces")).toBe(
      "root = true\n  [{My File.txt,b,{c,d}}/*.{js,ts}]\na = 1",
    );
  });

  it("removes the spaces first when another section has the same pattern", () => {
    const view = mount("[{a, b}]\nc = 1\n[{a, b}]\nd = 1");
    expect(contributedQuickFixes(view, 0, 8).map((f) => f.label)).toEqual([
      "Remove spaces",
      "Merge duplicate sections",
    ]);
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

describe("braces around one name", () => {
  const BRACES = "Other tools can read braces around a single name as part of the file name";

  it.each([
    ["[*.{js}]", "{js}", "[*.js]"],
    ["  [ {Makefile} ]  ", "{Makefile}", "  [ Makefile ]  "],
    ["[{a,{b}}/*.md]", "{b}", "[{a,b}/*.md]"],
    ["[{{a,b}}.md]", "{{a,b}}", "[{a,b}.md]"],
    ["[src/{*}/x]", "{*}", "[src/*/x]"],
    ["[{\\}}]", "{\\}}", "[\\}]"],
  ])("are reported and removed in %s", (header, underlined, fixed) => {
    expect(problems(header)).toEqual([`1: ${underlined} — ${BRACES}`]);
    expect(patternFixed(header)).toEqual([`Remove braces around '${underlined.slice(1, -1)}'`, fixed]);
  });

  it.each(["[{ a }]", "[{*}*]", "[*{*.js}]", "[a{**}]", "[**{/a}]", "[{/a}]", "[a{ b }]"])(
    "stay in %s, which would match other files",
    (header) => {
      expect(problems(header)).toHaveLength(1);
      expect(patternFixed(header)).toBeNull();
    },
  );

  it.each([
    "[{}]",
    "[{ }]",
    "[{1..3}]",
    "[{{*.js},v{1..3}}]",
    "[{a,}]",
    "[*.ts{,x}]",
    "[[{a}].md]",
    "[\\{a\\}]",
    "[*.{js]",
    "[{a}}]",
    "[*.{js}",
  ])("are not reported in %s", (header) => expect(problems(header)).toEqual([]));
});

describe("alternatives that add nothing", () => {
  const covered = (name: string, wider: string) =>
    `1: ${name} — '${name}' adds no files to this list: '${wider}' matches them too`;

  it.each([
    ["[*.{js,ts,js}]", ["1: js — 'js' is already in this list"], "[*.{js,ts}]"],
    ["[*.{js,js}]", ["1: js — 'js' is already in this list"], "[*.js]"],
    ["[{a/b,c,a/b}]", ["1: a/b — 'a/b' is already in this list"], "[{a/b,c}]"],
    ["[{[ab],x,[ab]}]", ["1: [ab] — '[ab]' is already in this list"], "[{[ab],x}]"],
    ["[{*.js,*}]", [covered("*.js", "*")], "[*]"],
    ["[{*.min.js,*.js,*.ts}]", [covered("*.min.js", "*.js")], "[{*.js,*.ts}]"],
    ["[{a.md,x,*}]", [covered("a.md", "*"), covered("x", "*")], "[{x,*}]"],
    ["[{*.[ch],*.js,a.js}]", [covered("a.js", "*.js")], "[{*.[ch],*.js}]"],
  ])("are reported and removed in %s", (header, expected, fixed) => {
    expect(problems(header)).toEqual(expected);
    expect(patternFixed(header)).toEqual([expect.stringMatching(/^Remove '.*' from the list$/), fixed]);
  });

  it("have no fix when the other one can't stand without the braces", () => {
    expect(problems("[a{**,**}]")).toHaveLength(1);
    expect(patternFixed("[a{**,**}]")).toBeNull();
  });

  it.each([
    "[*.{js,JS}]",
    "[{*.js,*.ts}]",
    "[{*.js,*/x}]",
    "[{a?,ab}]",
    "[{?, *}b]",
    "[{a,,}]",
    "[docs/{**.md,x,**}]",
    "[{v{1..3},x,v{1..3}}]",
    "[*.{js, js}]",
    "[{js,ts}.{js,ts}]",
  ])("are not reported in %s", (header) =>
    expect(problems(header).filter((p) => !p.includes("The spaces"))).toEqual([]),
  );
});

it("offers the fix at the caret before the others of the line", () => {
  const doc = "[{*.min.js,*.ts,*}]";
  const labels = (at: string) => {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: doc.indexOf(at) + 1 },
        extensions: editorConfigInspectionsExtension({ path: PATH } as EditorDocContext),
      }),
    });
    const out = contributedIntentions(view).map((fix) => fix.label);
    view.destroy();
    return out;
  };
  expect(labels("*.ts")).toEqual(["Remove '*.ts' from the list", "Remove '*.min.js' from the list"]);
  expect(labels("*.min")).toEqual(["Remove '*.min.js' from the list", "Remove '*.ts' from the list"]);
});

it("offers the fix of the problem asked about before those inside it", () => {
  const doc = "[*.{js}]\na = 1\n[*.{js}]\nb = 2";
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: editorConfigInspectionsExtension({ path: PATH } as EditorDocContext),
    }),
  });
  const labels = (from: number, to: number) => contributedQuickFixes(view, from, to).map((fix) => fix.label);
  expect(labels(0, 8)).toEqual(["Merge duplicate sections", "Remove braces around 'js'"]);
  expect(labels(3, 7)).toEqual(["Remove braces around 'js'", "Merge duplicate sections"]);
  view.destroy();
});

/** The label of the first fix for the pattern and the text it leaves; null without one. */
function patternFixed(header: string): [string, string] | null {
  const view = new EditorView({
    state: EditorState.create({
      doc: header,
      extensions: editorConfigInspectionsExtension({ path: PATH } as EditorDocContext),
    }),
  });
  const [fix] = contributedIntentions(view);
  fix?.run();
  const text = view.state.doc.toString();
  view.destroy();
  return fix ? [fix.label, text] : null;
}
