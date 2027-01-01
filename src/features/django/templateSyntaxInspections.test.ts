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
  comparisonWhitespaceProblems,
  duplicatedBlockProblems,
  endBlockNameProblems,
  extendsPositionProblems,
  templateSyntaxInspectionExtension,
} from "./templateSyntaxInspections";
import { templateTree } from "./templateSnapshot";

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

describe("duplicatedBlockProblems", () => {
  it("reports later blocks whose name an earlier block already used", () => {
    const text = [
      "{% block content %}a{% endblock %}",
      "{% block title %}b{% endblock %}",
      "{% block content %}c{% endblock %}",
    ].join("\n");
    const second = text.lastIndexOf("{% block content %}");
    expect(duplicatedBlockProblems(text)).toEqual([
      { name: "content", from: second, to: second + "{% block content %}".length },
    ]);
  });

  it("counts nested blocks and reports every later duplicate in source order", () => {
    const text = [
      "{% block content %}{% block inner %}{% endblock %}{% endblock %}",
      "{% block inner %}{% endblock %}",
      "{% block content %}{% endblock %}",
    ].join("\n");
    const secondInner = text.indexOf("{% block inner %}", text.indexOf("{% block inner %}") + 1);
    const lastContent = text.lastIndexOf("{% block content %}");
    expect(duplicatedBlockProblems(text)).toEqual([
      { name: "inner", from: secondInner, to: secondInner + "{% block inner %}".length },
      { name: "content", from: lastContent, to: lastContent + "{% block content %}".length },
    ]);
  });

  it("skips unnamed, malformed and custom blocks and raw block content", () => {
    const text = [
      "{% block %}",
      "{% block 'quoted' %}",
      "{% block a.b %}",
      "{% block first %}",
      "{% mytag first %}",
      "{% comment %}{% block first %}{% endcomment %}",
      "{% verbatim %}{% block first %}{% endverbatim %}",
      "{# {% block first %} #}",
      "{% block content %}{% endblock %}",
    ].join("\n");
    expect(duplicatedBlockProblems(text)).toEqual([]);
  });

  it("reads plain names in tags with whitespace control", () => {
    const text = "{%- block item_2 -%}{%- block item_2 -%}{%- endblock item_2 -%}";
    const first = text.indexOf("{%- block item_2 -%}");
    const second = text.indexOf("{%- block item_2 -%}", first + 1);
    expect(duplicatedBlockProblems(text)).toEqual([
      { name: "item_2", from: second, to: second + "{%- block item_2 -%}".length },
    ]);
  });
});

describe("endBlockNameProblems", () => {
  it("reports endblock tags whose name differs from the opening block", () => {
    const text = "{% block content %}a{% endblock title %}";
    expect(endBlockNameProblems(text)).toEqual([
      { kind: "block", name: "endblock", ...range(text, "{% endblock title %}") },
    ]);
  });

  it("accepts matching, unnamed and malformed endblock names", () => {
    const text = [
      "{% block content %}a{% endblock content %}",
      "{% block title %}b{% endblock %}",
      "{% block %}c{% endblock content %}",
      "{% block other %}d{% endblock 'other' %}",
    ].join("\n");
    expect(endBlockNameProblems(text)).toEqual([]);
  });

  it("skips stray closing tags and incomplete tags", () => {
    expect(endBlockNameProblems("{% endblock content %}")).toEqual([]);
    expect(endBlockNameProblems("{% block content %}x{% endblock other")).toEqual([]);
  });

  it("matches nested blocks to their own opening tag", () => {
    const nested = ["{% block outer %}", "{% block inner %}x{% endblock inner %}", "{% endblock outer %}"].join("\n");
    expect(endBlockNameProblems(nested)).toEqual([]);

    // An endblock closes the innermost open block, so naming the outer block here does not match.
    const outerOnly = "{% block outer %}{% block inner %}x{% endblock outer %}";
    expect(endBlockNameProblems(outerOnly)).toEqual([
      { kind: "block", name: "endblock", ...range(outerOnly, "{% endblock outer %}") },
    ]);

    const mismatch = "{% block outer %}{% block inner %}x{% endblock wrong %}{% endblock outer %}";
    expect(endBlockNameProblems(mismatch)).toEqual([
      { kind: "block", name: "endblock", ...range(mismatch, "{% endblock wrong %}") },
    ]);
  });

  it("reports endpartialdef tags whose name differs and accepts matching ones", () => {
    const text = [
      "{% partialdef card %}<p>{% block body %}x{% endblock body %}</p>{% endpartialdef card %}",
      "{% partialdef inline inline %}<p>x</p>{% endpartialdef %}",
      "{% partialdef wrong %}<p>x</p>{% endpartialdef other %}",
      "{% partialdef name %}<p>x</p>{% endpartialdef 'name' %}",
    ].join("\n");
    expect(endBlockNameProblems(text)).toEqual([
      { kind: "partialdef", name: "endpartialdef", ...range(text, "{% endpartialdef other %}") },
    ]);
  });

  it("skips comment and verbatim raw bodies and one-line comments", () => {
    const text = [
      "{% comment %}{% block a %}{% endblock b %}{% endcomment %}",
      "{% verbatim %}{% block a %}{% endblock b %}{% endverbatim %}",
      "{# {% block a %}{% endblock b %} #}",
      "{% block c %}{% endblock c %}",
    ].join("\n");
    expect(endBlockNameProblems(text)).toEqual([]);
  });

  it("handles tags with whitespace control", () => {
    const text = "{%- partialdef card -%}x{%- endpartialdef other -%}";
    expect(endBlockNameProblems(text)).toEqual([
      { kind: "partialdef", name: "endpartialdef", ...range(text, "{%- endpartialdef other -%}") },
    ]);
  });
});

describe("extendsPositionProblems", () => {
  it("accepts an extends tag as the first tag", () => {
    expect(extendsPositionProblems('{% extends "base.html" %}')).toEqual([]);
    expect(extendsPositionProblems("{%- extends 'base.html' -%}")).toEqual([]);
  });

  it("accepts comments, variables, HTML text, whitespace and a BOM before extends", () => {
    const text = '\uFEFF{# comment #}\n{{ title }}\n<p>Hello</p>\n\n{% extends "base.html" %}';
    expect(extendsPositionProblems(text)).toEqual([]);
    expect(extendsPositionProblems("{% %}\n{% extends 'base.html' %}")).toEqual([]);
  });

  it("reports an extends tag after another tag without reporting the preceding tag", () => {
    const text = '{% load my_custom_tags %}\n{% extends "base.html" %}';
    expect(extendsPositionProblems(text)).toEqual([range(text, '{% extends "base.html" %}')]);
  });

  it("reports a second extends and extends after block or if tags", () => {
    const second = '{% extends "base.html" %}\n{% extends "other.html" %}';
    expect(extendsPositionProblems(second)).toEqual([range(second, '{% extends "other.html" %}')]);

    const afterBlock = '{% block title %}x{% endblock %}\n{% extends "base.html" %}';
    expect(extendsPositionProblems(afterBlock)).toEqual([range(afterBlock, '{% extends "base.html" %}')]);

    const afterIf = '{% if a %}x{% endif %}\n{% extends "base.html" %}';
    expect(extendsPositionProblems(afterIf)).toEqual([range(afterIf, '{% extends "base.html" %}')]);
  });

  it("does not report extends in raw bodies, one-line comments or an unclosed tag", () => {
    const text = [
      "{% comment %}{% extends 'a.html' %}{% endcomment %}",
      "{% verbatim %}{% extends 'b.html' %}{% endverbatim %}",
      "{# {% extends 'c.html' %} #}",
      "{% load my_custom_tags %}",
      '{% extends "base.html" %}',
      "{% extends 'unclosed",
    ].join("\n");
    expect(extendsPositionProblems(text)).toEqual([range(text, '{% extends "base.html" %}')]);
  });

  it("handles tags with whitespace control", () => {
    const text = "{%- load my_custom_tags -%}\n{%- extends 'base.html' -%}";
    expect(extendsPositionProblems(text)).toEqual([range(text, "{%- extends 'base.html' -%}")]);
  });
});

describe("comparisonWhitespaceProblems", () => {
  it("reports operators without whitespace on both sides or on one side", () => {
    const both = "{% if my_var==1 %}";
    expect(comparisonWhitespaceProblems(both)).toEqual([{ kind: "both", ...range(both, "==") }]);
    const after = "{% if a ==b %}";
    expect(comparisonWhitespaceProblems(after)).toEqual([{ kind: "after", ...range(after, "==") }]);
    const before = "{% if a== b %}";
    expect(comparisonWhitespaceProblems(before)).toEqual([{ kind: "before", ...range(before, "==") }]);
    expect(comparisonWhitespaceProblems("{% if a == b %}")).toEqual([]);
  });

  it("accepts tabs and newlines around operators", () => {
    expect(comparisonWhitespaceProblems("{% if a\t==\tb %}")).toEqual([]);
    expect(comparisonWhitespaceProblems("{% if a\n==\nb %}")).toEqual([]);
    const split = "{% if a==\nb %}";
    expect(comparisonWhitespaceProblems(split)).toEqual([{ kind: "before", ...range(split, "==") }]);
  });

  it("reports each comparison operator", () => {
    for (const operator of ["==", "!=", "<=", ">=", "<", ">"]) {
      const text = `{% if a${operator}b %}`;
      expect(comparisonWhitespaceProblems(text)).toEqual([{ kind: "both", ...range(text, operator) }]);
    }
  });

  it("reports every operator in a tag, in elif and in later tags in source order", () => {
    const text = "{% if a==b and c!=d %}{% elif e>=f %}{% endif %}";
    expect(comparisonWhitespaceProblems(text)).toEqual([
      { kind: "both", ...range(text, "==") },
      { kind: "both", ...range(text, "!=") },
      { kind: "both", ...range(text, ">=") },
    ]);
    const later = "{% if a == b %}\n{% if c<=d %}{% endif %}";
    expect(comparisonWhitespaceProblems(later)).toEqual([{ kind: "both", ...range(later, "<=") }]);
  });

  it("leaves strings, filters, assignments and keywords alone", () => {
    expect(comparisonWhitespaceProblems('{% if x == "a==b" %}')).toEqual([]);
    expect(comparisonWhitespaceProblems('{% if x == "==" %}')).toEqual([]);
    expect(comparisonWhitespaceProblems("{% with x=1 %}")).toEqual([]);
    expect(comparisonWhitespaceProblems("{% if a in b %}")).toEqual([]);
    expect(comparisonWhitespaceProblems("{% if a is b %}")).toEqual([]);
    const filtered = "{% if a|length==b|length %}";
    expect(comparisonWhitespaceProblems(filtered)).toEqual([{ kind: "both", ...range(filtered, "==") }]);
  });

  it("skips variables, comments, raw blocks, incomplete and whitespace-control tags", () => {
    expect(comparisonWhitespaceProblems("{{ a==b }}")).toEqual([]);
    const skipped = [
      "{% comment %}{% if a==b %}{% endcomment %}",
      "{% verbatim %}{% if a==b %}{% endverbatim %}",
      "{# {% if a==b %} #}",
    ].join("\n");
    expect(comparisonWhitespaceProblems(skipped)).toEqual([]);
    expect(comparisonWhitespaceProblems("{% if a==b")).toEqual([]);
    expect(comparisonWhitespaceProblems("{%- if a==b -%}")).toEqual([]);
  });
});

describe("analyzeTemplateSyntax", () => {
  it("returns the problems of every check", () => {
    const text = [
      "{% block a %}{% endblock b %}",
      "{% block a %}{% endblock b %}",
      '{% load my_custom_tags %}{% extends "base.html" %}',
      "{# broken",
      "{% if c==d %}{% endif %}",
    ].join("\n");
    const found = analyzeTemplateSyntax(text);
    expect(found.closeTags).toEqual([]);
    expect(found.comments).toEqual([{ kind: "unclosed", from: text.indexOf("{#"), to: text.indexOf("{#") + 2 }]);
    expect(found.duplicatedBlocks).toEqual([
      { name: "a", ...range(text, "{% block a %}", text.indexOf("{% block a %}") + 1) },
    ]);
    expect(found.endBlockNames).toEqual([
      { kind: "block", name: "endblock", ...range(text, "{% endblock b %}") },
      {
        kind: "block",
        name: "endblock",
        ...range(text, "{% endblock b %}", text.indexOf("{% endblock b %}") + 1),
      },
    ]);
    expect(found.extendsPosition).toEqual([range(text, '{% extends "base.html" %}')]);
    expect(found.comparisonWhitespace).toEqual([{ kind: "both", ...range(text, "==") }]);
  });

  it("gives the same syntax problems with a pre-parsed tree", () => {
    const text = "{% block content %}\n{% if a==b %}x{% endif %}\n{% endblock %}";
    const doc = EditorState.create({ doc: text }).doc;
    expect(analyzeTemplateSyntax(text, templateTree(doc))).toEqual(analyzeTemplateSyntax(text));
    expect(comparisonWhitespaceProblems(text, templateTree(doc))).toEqual(comparisonWhitespaceProblems(text));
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

  it("warns about duplicated block names and mismatched endblock names", async () => {
    mount(["{% block content %}a{% endblock %}", "{% block content %}", "b", "{% endblock other %}"].join("\n"));
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "Block name 'content' is duplicated",
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 19 } },
      },
      {
        severity: "warning",
        source: "Django",
        message: "End block name doesn't match",
        range: { start: { line: 3, col: 0 }, end: { line: 3, col: 20 } },
      },
    ]);
  });

  it("warns about mismatched endpartialdef names", async () => {
    mount(["{% partialdef card %}", "x", "{% endpartialdef other %}"].join("\n"));
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "End partialdef name doesn't match",
        range: { start: { line: 2, col: 0 }, end: { line: 2, col: 25 } },
      },
    ]);
  });

  it("warns about comparison operators without whitespace around them", async () => {
    mount("{% if my_var==1 %}{% endif %}");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "Whitespace expected before and after comparison operator",
        range: { start: { line: 0, col: 12 }, end: { line: 0, col: 14 } },
      },
    ]);
  });

  it("accepts comparison operators with whitespace around them", async () => {
    mount("{% if a == b %}{% endif %}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("turns the comparison whitespace inspection off separately", async () => {
    const inspections = (overrides: object) => ({
      profile: "default",
      default: overrides,
      project: {},
      ideProfiles: {},
      projectProfiles: {},
    });
    useProject.setState({
      settings: { inspections: inspections({ "builtin:django-comparison-whitespace": { enabled: false } }) } as never,
    });
    mount("{% if a==b %}{% endif %}\n{# broken");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Start comment {# without ending #}" }]);

    useProject.setState({ settings: null });
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { message: "Start comment {# without ending #}" },
      { message: "Whitespace expected before and after comparison operator" },
    ]);
  });

  it("turns the block name inspections off separately", async () => {
    const inspections = (overrides: object) => ({
      profile: "default",
      default: overrides,
      project: {},
      ideProfiles: {},
      projectProfiles: {},
    });
    useProject.setState({
      settings: { inspections: inspections({ "builtin:django-duplicated-block-names": { enabled: false } }) } as never,
    });
    mount(["{% block content %}{% endblock %}", "{% block content %}", "{% endblock other %}"].join("\n"));
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "End block name doesn't match" }]);

    useProject.setState({
      settings: { inspections: inspections({ "builtin:django-end-block-names": { enabled: false } }) } as never,
    });
    await vi.waitFor(() =>
      expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Block name 'content' is duplicated" }]),
    );

    useProject.setState({ settings: null });
    await reported(2);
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

  it("warns about an extends tag that is not the first tag", async () => {
    mount('{% load my_custom_tags %}\n{% extends "base.html" %}');
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "Extends tag must be first tag in template",
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 25 } },
      },
    ]);
  });

  it("does not warn when extends is the first tag", async () => {
    mount('{% extends "base.html" %}');
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("turns the extends tag position inspection off separately", async () => {
    const inspections = (overrides: object) => ({
      profile: "default",
      default: overrides,
      project: {},
      ideProfiles: {},
      projectProfiles: {},
    });
    useProject.setState({
      settings: {
        inspections: inspections({ "builtin:django-extends-tag-position": { enabled: false } }),
      } as never,
    });
    mount('{% load my_custom_tags %}\n{% extends "base.html" %}\n{% if a %}');
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "No closing tag for 'if' opening tag" }]);

    useProject.setState({ settings: null });
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { message: "No closing tag for 'if' opening tag" },
      { message: "Extends tag must be first tag in template" },
    ]);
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
