import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import {
  analyzeTemplateSyntax,
  brokenLineCommentProblems,
  closeTagProblems,
  templateSyntaxInspectionExtension,
} from "./templateSyntaxInspections";

const PATH = "/p/app/templates/shop/list.html";

const range = (text: string, tag: string, from = 0) => {
  const start = text.indexOf(tag, from);
  if (start < 0) throw new Error(`Missing ${tag}`);
  return { from: start, to: start + tag.length };
};

describe("closeTagProblems", () => {
  it("accepts well-formed nesting, named end tags, middle tags and whitespace control", () => {
    const text = [
      "{% extends 'base.html' %}",
      "{% block content %}",
      "{% if a %}",
      "{% for x in items %}",
      "{% empty %}",
      "{% endfor %}",
      "{% elif b %}",
      "{% else %}",
      "{% endif %}",
      "{% endblock content %}",
      "{% blocktranslate %}{% plural %}{% endblocktranslate %}",
      "{%- if c -%}{%- endif -%}",
    ].join("\n");
    expect(closeTagProblems(text)).toEqual([]);
  });

  it("reports unclosed block tags at their opening tag", () => {
    const text = "{% block content %}\n{% if a %}\n{% for x in items %}";
    expect(closeTagProblems(text)).toEqual([
      { kind: "unclosed", name: "block", ...range(text, "{% block content %}") },
      { kind: "unclosed", name: "if", ...range(text, "{% if a %}") },
      { kind: "unclosed", name: "for", ...range(text, "{% for x in items %}") },
    ]);
  });

  it("reports stray closing tags without an opening tag", () => {
    const text = "{% endif %}\n{% endfor %}";
    expect(closeTagProblems(text)).toEqual([
      { kind: "stray", name: "endif", ...range(text, "{% endif %}") },
      { kind: "stray", name: "endfor", ...range(text, "{% endfor %}") },
    ]);
  });

  it("reports mismatched end tags without cascades", () => {
    const simple = "{% if a %}{% endfor %}";
    expect(closeTagProblems(simple)).toEqual([{ kind: "unclosed", name: "if", ...range(simple, "{% if a %}") }]);

    const outer = "{% if a %}{% for x in items %}{% endif %}";
    expect(closeTagProblems(outer)).toEqual([
      { kind: "unclosed", name: "for", ...range(outer, "{% for x in items %}") },
    ]);

    const trailing = "{% if a %}{% for x in items %}{% endif %}{% endfor %}";
    expect(closeTagProblems(trailing)).toEqual([
      { kind: "unclosed", name: "for", ...range(trailing, "{% for x in items %}") },
      { kind: "stray", name: "endfor", ...range(trailing, "{% endfor %}") },
    ]);
  });

  it("reports middle tags outside the block that accepts them", () => {
    const text = "{% else %}{% empty %}{% elif a %}{% plural %}";
    expect(closeTagProblems(text)).toEqual([
      { kind: "middle", name: "else", ...range(text, "{% else %}") },
      { kind: "middle", name: "empty", ...range(text, "{% empty %}") },
      { kind: "middle", name: "elif", ...range(text, "{% elif a %}") },
      { kind: "middle", name: "plural", ...range(text, "{% plural %}") },
    ]);

    const misplaced = "{% if a %}{% empty %}{% endif %}";
    expect(closeTagProblems(misplaced)).toEqual([
      { kind: "middle", name: "empty", ...range(misplaced, "{% empty %}") },
    ]);
  });

  it("reports inner unclosed tags when a middle tag belongs to an outer block", () => {
    const text = "{% if a %}{% for x in items %}{% else %}{% endif %}";
    expect(closeTagProblems(text)).toEqual([{ kind: "unclosed", name: "for", ...range(text, "{% for x in items %}") }]);
  });

  it("ignores unknown custom tags and their end tags", () => {
    const text = "{% mytag %}{% custom_block %}{% if x %}{% endcustom_block %}{% endif %}{% endmytag %}";
    expect(closeTagProblems(text)).toEqual([]);
  });

  it("leaves middle tags to the project's own block tags", () => {
    const flag = "{% flag 'x' %}a{% else %}b{% endflag %}";
    expect(closeTagProblems(flag)).toEqual([]);
    expect(closeTagProblems(`{% if a %}{% for x in y %}${flag}{% endfor %}{% endif %}`)).toEqual([]);
    expect(closeTagProblems(`${flag}{% else %}`)).toMatchObject([{ kind: "middle", name: "else" }]);
    expect(closeTagProblems("{% flag 'x' %}{% if a %}{% endflag %}")).toMatchObject([{ kind: "unclosed", name: "if" }]);
  });

  it("skips comment and verbatim raw bodies and one-line comments", () => {
    const text = [
      "{% comment 'why' %}{% if %}{% endfor %}{# unclosed",
      "#}{% endcomment %}",
      "{% verbatim %}{% if %}{% endverbatim %}",
      "{# {% for x in items %} #}",
    ].join("\n");
    expect(closeTagProblems(text)).toEqual([]);
  });

  it("reports unclosed raw blocks and stray raw end tags", () => {
    expect(closeTagProblems("{% comment %}body")).toEqual([{ kind: "unclosed", name: "comment", from: 0, to: 13 }]);
    expect(closeTagProblems("{% verbatim %}body")).toEqual([{ kind: "unclosed", name: "verbatim", from: 0, to: 14 }]);
    const stray = "{% endcomment %}{% endverbatim %}";
    expect(closeTagProblems(stray)).toEqual([
      { kind: "stray", name: "endcomment", ...range(stray, "{% endcomment %}") },
      { kind: "stray", name: "endverbatim", ...range(stray, "{% endverbatim %}") },
    ]);
  });

  it("collects several errors in source order", () => {
    const text = "{% endif %}{% if a %}\n{# broken\n#}";
    const found = analyzeTemplateSyntax(text);
    expect(found.closeTags).toEqual([
      { kind: "stray", name: "endif", ...range(text, "{% endif %}") },
      { kind: "unclosed", name: "if", ...range(text, "{% if a %}") },
    ]);
    const commentFrom = text.indexOf("{#");
    const commentEnd = text.indexOf("#}");
    expect(found.comments).toEqual([
      { kind: "unclosed", from: commentFrom, to: commentFrom + 2 },
      { kind: "stray", from: commentEnd, to: commentEnd + 2 },
    ]);
  });
});

describe("brokenLineCommentProblems", () => {
  it("accepts closed one-line comments", () => {
    expect(brokenLineCommentProblems("{# hi #}{# #}")).toEqual([]);
  });

  it("reports unclosed {# tokens at the start token", () => {
    const single = "{# unclosed";
    expect(brokenLineCommentProblems(single)).toEqual([{ kind: "unclosed", from: 0, to: 2 }]);
    const lines = "{# first\n{# second";
    expect(brokenLineCommentProblems(lines)).toEqual([
      { kind: "unclosed", from: 0, to: 2 },
      { kind: "unclosed", from: lines.lastIndexOf("{#"), to: lines.lastIndexOf("{#") + 2 },
    ]);
  });

  it("reports stray #} tokens outside comments", () => {
    const text = "a #} b #}";
    expect(brokenLineCommentProblems(text)).toEqual([
      { kind: "stray", from: 2, to: 4 },
      { kind: "stray", from: 7, to: 9 },
    ]);
  });

  it("reports a comment that continues past the end of its line", () => {
    const text = "{# broken\n#}";
    expect(brokenLineCommentProblems(text)).toEqual([
      { kind: "unclosed", from: 0, to: 2 },
      { kind: "stray", from: 10, to: 12 },
    ]);
  });

  it("skips raw blocks, comments, tags and variables", () => {
    const text = [
      "{% comment %}{# broken",
      "#}{% endcomment %}",
      "{% verbatim %}#}{% endverbatim %}",
      "{# #}",
      '{% if x == "#}" %}{% endif %}',
      '{{ y|default:"#}" }}',
    ].join("\n");
    expect(brokenLineCommentProblems(text)).toEqual([]);
  });

  it("reports a stray #} in ordinary text", () => {
    const text = '<p title="x">#}</p>';
    const at = text.indexOf("#}");
    expect(brokenLineCommentProblems(text)).toEqual([{ kind: "stray", from: at, to: at + 2 }]);
  });
});

const views: EditorView[] = [];

beforeEach(() => {
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string) {
  const ctx = {
    path: PATH,
    language: "django-html",
    doc: 1,
    readOnly: false,
    virtual: false,
    large: false,
  } as EditorDocContext;
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [templateSyntaxInspectionExtension(ctx)] }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the template structure inspections in the editor", () => {
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count));

  it("warns about unclosed tags and broken comments with their ranges and messages", async () => {
    mount("{% if a %}\n{# broken\n#}");
    await reported(3);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "No closing tag for 'if' opening tag",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 10 } },
      },
      {
        severity: "warning",
        source: "Django",
        message: "Start comment {# without ending #}",
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 2 } },
      },
      {
        severity: "warning",
        source: "Django",
        message: "End comment #} without starting {#",
        range: { start: { line: 2, col: 0 }, end: { line: 2, col: 2 } },
      },
    ]);
  });

  it("warns about stray middle and closing tags", async () => {
    mount("{% else %}\n{% endif %}");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "No opening tag for 'else'",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 10 } },
      },
      {
        severity: "warning",
        source: "Django",
        message: "Closing tag without an opening tag",
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 11 } },
      },
    ]);
  });

  it("turns each inspection off separately and checks again when turned on", async () => {
    const inspections = (overrides: object) => ({
      profile: "default",
      default: overrides,
      project: {},
      ideProfiles: {},
      projectProfiles: {},
    });
    useProject.setState({
      settings: { inspections: inspections({ "builtin:django-close-tag": { enabled: false } }) } as never,
    });
    mount("{% if a %}\n{# broken");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Start comment {# without ending #}" }]);

    useProject.setState({
      settings: { inspections: inspections({ "builtin:django-broken-line-comment": { enabled: false } }) } as never,
    });
    await vi.waitFor(() =>
      expect(diagnosticsFor(PATH)).toMatchObject([{ message: "No closing tag for 'if' opening tag" }]),
    );

    useProject.setState({ settings: null });
    await reported(2);
  });

  it("rechecks after an edit", async () => {
    const view = mount("{% if a %}");
    await reported();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "{% if a %}{% endif %}" } });
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));

    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "{% if a %}\n{# broken" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
  });

  it("clears diagnostics when the editor is destroyed", async () => {
    const view = mount("{% if a %}");
    await reported();
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("does not report during the debounce delay", async () => {
    const view = mount("{% if a %}{% endif %}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "{% if a %}" } });
    await wait(100);
    expect(diagnosticsFor(PATH)).toEqual([]);
    await reported();
  });

  it("only applies to Django templates", () => {
    const ctx = {
      path: PATH,
      language: "django-html",
      doc: 1,
      readOnly: false,
      virtual: false,
      large: false,
    } as EditorDocContext;
    expect(templateSyntaxInspectionExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(templateSyntaxInspectionExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(templateSyntaxInspectionExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});
