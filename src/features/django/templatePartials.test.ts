import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import {
  djangoTemplatePartialExtension,
  parseDjangoPartials,
  partialCompletion,
  partialNavigation,
  templateFileOf,
  unresolvedPartialNames,
} from "./templatePartials";

const PATH = "/p/app/templates/shop/card.html";

const complete = (marked: string) => {
  const pos = marked.indexOf("|");
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const editor = EditorState.create({ doc });
  return partialCompletion()(new CompletionContext(editor, pos, true));
};

/** Runs `fn` while counting `Text.prototype.toString` calls. */
function trackToString<T>(fn: () => T): { value: T; calls: number } {
  const spy = vi.spyOn(Text.prototype, "toString");
  try {
    return { value: fn(), calls: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

describe("parseDjangoPartials", () => {
  it("reads partialdef definitions with ranges and the inline keyword", () => {
    const text = [
      "{% partialdef card %}",
      "  <p>{% partial row %}</p>",
      "{% endpartialdef %}",
      "{% partialdef row inline %}",
      "  <p>row</p>",
      "{% endpartialdef row %}",
    ].join("\n");
    const info = parseDjangoPartials(text);
    const cardTag = "{% partialdef card %}";
    const rowTag = "{% partialdef row inline %}";
    expect(info.definitions).toEqual([
      {
        name: "card",
        nameFrom: text.indexOf("card"),
        nameTo: text.indexOf("card") + "card".length,
        tagFrom: text.indexOf(cardTag),
        tagTo: text.indexOf(cardTag) + cardTag.length,
        inline: false,
      },
      {
        name: "row",
        nameFrom: text.indexOf("row inline"),
        nameTo: text.indexOf("row inline") + "row".length,
        tagFrom: text.indexOf(rowTag),
        tagTo: text.indexOf(rowTag) + rowTag.length,
        inline: true,
      },
    ]);
    const useTag = "{% partial row %}";
    expect(info.uses).toEqual([
      {
        name: "row",
        nameFrom: text.indexOf(useTag) + "{% partial ".length,
        nameTo: text.indexOf(useTag) + "{% partial row".length,
        tagFrom: text.indexOf(useTag),
        tagTo: text.indexOf(useTag) + useTag.length,
      },
    ]);
  });

  it("handles whitespace control and ignores %} inside quoted strings", () => {
    const text = [
      '{% include "odd%}name.html" %}',
      "{%- partialdef card -%}",
      "{%- partial item-row -%}",
      "{% endpartialdef %}",
    ].join("\n");
    const info = parseDjangoPartials(text);
    const tag = "{%- partialdef card -%}";
    expect(info.definitions).toEqual([
      {
        name: "card",
        nameFrom: text.indexOf("card"),
        nameTo: text.indexOf("card") + "card".length,
        tagFrom: text.indexOf(tag),
        tagTo: text.indexOf(tag) + tag.length,
        inline: false,
      },
    ]);
    expect(info.uses.map((use) => use.name)).toEqual(["item-row"]);
    const useTag = "{%- partial item-row -%}";
    expect(info.uses[0]).toMatchObject({
      tagFrom: text.indexOf(useTag),
      tagTo: text.indexOf(useTag) + useTag.length,
      nameFrom: text.indexOf("item-row"),
      nameTo: text.indexOf("item-row") + "item-row".length,
    });
  });

  it("skips comments, comment and verbatim blocks, and malformed tags", () => {
    const text = [
      "{# {% partialdef commented %}{% partial commented %} #}",
      "{% comment %}{% partialdef hidden %}{% partial hidden %}{% endcomment %}",
      "{% verbatim %}{% partial raw %}{% endverbatim %}",
      "{% partial %}",
      "{% partialdef %}",
      "{% partialdef real %}{% partial real %}{% endpartialdef %}",
    ].join("\n");
    const info = parseDjangoPartials(text);
    expect(info.definitions.map((definition) => definition.name)).toEqual(["real"]);
    expect(info.uses.map((use) => use.name)).toEqual(["real"]);
  });

  it("keeps reading after a missing endpartialdef and stops at an unclosed tag", () => {
    const text = [
      "{% partialdef open %}",
      "{% partial open %}",
      "{% partialdef second %}",
      "{% partial second %}",
      "{% partial third",
    ].join("\n");
    const info = parseDjangoPartials(text);
    expect(info.definitions.map((definition) => definition.name)).toEqual(["open", "second"]);
    expect(info.uses.map((use) => use.name)).toEqual(["open", "second"]);
    expect(parseDjangoPartials("{% partialdef card %}\n{# {% partial card %}").uses).toEqual([]);
    expect(parseDjangoPartials("{% partialdef card %}\n{% comment %}{% partial card %}").uses).toEqual([]);
  });
});

describe("templateFileOf", () => {
  it("strips a #partial suffix from a non-empty template name", () => {
    expect(templateFileOf("file.html#partial")).toBe("file.html");
    expect(templateFileOf("shop/file.html#item-row")).toBe("shop/file.html");
    expect(templateFileOf("file.html")).toBe("file.html");
    expect(templateFileOf("file.html#")).toBe("file.html");
    expect(templateFileOf("#partial")).toBe("#partial");
  });
});

describe("partialCompletion", () => {
  const DEFINITIONS = [
    "{% partialdef card %}<div>card</div>{% endpartialdef %}",
    "{% partialdef row inline %}<div>row</div>{% endpartialdef %}",
    "{% partialdef card %}duplicate{% endpartialdef %}",
  ].join("\n");

  it("offers the template's partialdef names in a partial tag", () => {
    const marked = `${DEFINITIONS}\n{% partial | %}`;
    const result = complete(marked);
    expect(result).toMatchObject({ from: marked.indexOf("{% partial |") + "{% partial ".length });
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^[\\w-]*$");
    expect(result?.options).toEqual([
      { label: "card", type: "property", boost: 50 },
      { label: "row", type: "property", boost: 50 },
    ]);
  });

  it("replaces from the start of the typed name", () => {
    const marked = `${DEFINITIONS}\n{% partial ca| %}`;
    const result = complete(marked);
    expect(result?.from).toBe(marked.indexOf("ca|"));
    expect(result?.options.map((option) => option.label)).toEqual(["card", "row"]);
  });

  it("works in a whitespace-control tag", () => {
    const marked = `${DEFINITIONS}\n{%- partial | -%}`;
    const result = complete(marked);
    expect(result?.from).toBe(marked.indexOf("|"));
    expect(result?.options.map((option) => option.label)).toEqual(["card", "row"]);
  });

  it("does not complete outside the name of an open partial tag, in raw blocks or without definitions", () => {
    for (const marked of [
      `${DEFINITIONS}\n{% partialdef | %}`,
      `${DEFINITIONS}\n{% partial card %}|`,
      `${DEFINITIONS}\n{% partial card extra | %}`,
      `${DEFINITIONS}\n{% comment %}{% partial | %}{% endcomment %}`,
      `${DEFINITIONS}\n{% verbatim %}{% partial | %}{% endverbatim %}`,
      `${DEFINITIONS}\n{# {% partial | %} #}`,
      `${DEFINITIONS}\n{% comment %}{% partial |`,
      `${DEFINITIONS}\n{# {% partial |`,
      "{% partialdef card %}\n{% include 'x.html' %}|",
    ])
      expect(complete(marked)).toBeNull();
    expect(complete("{% partial | %}")).toBeNull();
  });

  it("does not copy or scan the document when the caret's line has no partial tag", () => {
    const html = trackToString(() => complete("{% block content %}\n<p>hel|lo</p>{% endblock %}"));
    expect(html.value).toBeNull();
    expect(html.calls).toBe(0);
    const plain = trackToString(() => complete("plain |text"));
    expect(plain.value).toBeNull();
    expect(plain.calls).toBe(0);
  });

  it("does not copy or scan when a closed tag precedes the caret on the same line", () => {
    const closed = trackToString(() => complete("{% partial foo %} {% partial card %}|"));
    expect(closed.value).toBeNull();
    expect(closed.calls).toBe(0);
    const block = trackToString(() => complete("{% partial foo %} {% block | %}"));
    expect(block.value).toBeNull();
    expect(block.calls).toBe(0);
  });

  it("rejects a partial tag inside a comment even though the line gate passes", () => {
    expect(complete(`${DEFINITIONS}\n{# {% partial | #}`)).toBeNull();
  });

  it("attaches the completion to editable Django Template documents", () => {
    const doc = "{% partialdef card %}{% partial  %}";
    const pos = doc.indexOf("{% partial  %}") + "{% partial ".length;
    const ctx: EditorDocContext = {
      doc: 1,
      path: PATH,
      language: "django-html",
      uiMode: null,
      readOnly: false,
      virtual: false,
    };
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplatePartialExtension({ ...ctx, ...overrides })],
      });
      return editor.languageDataAt("openideaCompletion", pos);
    };
    expect(sources({})).toHaveLength(1);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
    expect(sources({ doc: -1 })).toEqual([]);
  });
});

describe("partialNavigation", () => {
  const TEXT = "{% partialdef card %}\n  <div>card</div>\n{% endpartialdef %}\n{% partial card %}";
  const tagFrom = TEXT.indexOf("{% partial card %}");
  const nameFrom = TEXT.indexOf("{% partialdef card %}") + "{% partialdef ".length;
  const nameTo = nameFrom + "card".length;

  it("navigates from a partial tag to the same template's partialdef name", async () => {
    const match = {
      from: tagFrom + "{% partial ".length,
      to: tagFrom + "{% partial ".length + "card".length,
      targets: [
        {
          path: PATH,
          range: { start: { line: 0, col: nameFrom }, end: { line: 0, col: nameTo } },
          name: "card",
        },
      ],
    };
    expect(await partialNavigation("django-html", PATH, TEXT, tagFrom + "{% partial ".length + 2)).toEqual(match);
    // The tag's keyword and the start of the name also navigate.
    expect(await partialNavigation("django-html", PATH, TEXT, tagFrom + 2)).toEqual(match);
    expect(await partialNavigation("django-html", PATH, TEXT, tagFrom + "{% partial ".length)).toEqual(match);
  });

  it("navigates from a whitespace-control partial tag", async () => {
    const text = "{%- partialdef card -%}\n{%- partial card -%}";
    const useFrom = text.indexOf("{%- partial card -%}");
    const expectedFrom = useFrom + "{%- partial ".length;
    const expectedTo = expectedFrom + "card".length;
    const col = "{%- partialdef ".length;
    expect(await partialNavigation("django-html", PATH, text, expectedFrom + 1)).toEqual({
      from: expectedFrom,
      to: expectedTo,
      targets: [
        { path: PATH, range: { start: { line: 0, col }, end: { line: 0, col: col + "card".length } }, name: "card" },
      ],
    });
  });

  it("returns null for a missing definition, another language or outside a partial tag", async () => {
    expect(await partialNavigation("django-html", PATH, "{% partial missing %}", 11)).toBeNull();
    expect(await partialNavigation("html", PATH, TEXT, tagFrom + "{% partial ".length + 1)).toBeNull();
    expect(await partialNavigation("django-html", PATH, TEXT, tagFrom - 1)).toBeNull();
    expect(await partialNavigation("django-html", PATH, TEXT, TEXT.length + 1)).toBeNull();
    expect(await partialNavigation("django-html", PATH, TEXT, 2)).toBeNull();
    const commented = "{% comment %}{% partial card %}{% endcomment %}{% partialdef card %}";
    expect(await partialNavigation("django-html", PATH, commented, commented.indexOf("card"))).toBeNull();
  });
});

describe("unresolvedPartialNames", () => {
  it("reports partial uses with no same-file definition, outside comments and raw blocks", () => {
    const text = [
      "{% partialdef card %}{% partial card %}{% endpartialdef %}",
      "{% partialdef row inline %}{% endpartialdef %}",
      "{% partial missing %}",
      "{% partial row %}",
      "{% partial missing %}",
      "{% comment %}{% partial hidden %}{% endcomment %}",
      "{% verbatim %}{% partial raw %}{% endverbatim %}",
      "{# {% partial noted %} #}",
    ].join("\n");
    const found = unresolvedPartialNames(text);
    expect(found.map((problem) => problem.name)).toEqual(["missing", "missing"]);
    const first = text.indexOf("missing");
    const second = text.lastIndexOf("missing");
    expect(found[0]).toEqual({ name: "missing", from: first, to: first + "missing".length });
    expect(found[1]).toEqual({ name: "missing", from: second, to: second + "missing".length });
  });

  it("reports nothing when every partial use has a definition", () => {
    const text = "{% partialdef card %}{% endpartialdef %}{% partial card %}\n{% partialdef row %}{% partial row %}";
    expect(unresolvedPartialNames(text)).toEqual([]);
  });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const views: EditorView[] = [];

beforeEach(() => {
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string, readOnly = false) {
  const ctx: EditorDocContext = {
    path: PATH,
    language: "django-html",
    doc: 1,
    readOnly,
    virtual: false,
    large: false,
  } as EditorDocContext;
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [EditorState.readOnly.of(readOnly), djangoTemplatePartialExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

describe("the partial inspection in the editor", () => {
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  it("warns about an unresolved partial with its range and message", async () => {
    mount("{% partial missing %}\n{% partialdef present %}{% endpartialdef %}\n{% partial present %}");
    await reported();
    const from = "{% partial ".length;
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "Partial 'missing' not found",
        range: { start: { line: 0, col: from }, end: { line: 0, col: from + "missing".length } },
      },
    ]);
  });

  it("offers Create partial and inserts an empty partialdef after the tag", async () => {
    const doc = "{% partial card %}\n<div>content</div>";
    const view = mount(doc);
    await reported();
    const at = doc.indexOf("card");
    const [fix, ...rest] = contributedQuickFixes(view, at, at + "card".length);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ label: "Create partial 'card'", quickFix: true });
    await fix!.run();
    expect(view.state.doc.toString()).toBe(
      "{% partial card %}\n{% partialdef card %}{% endpartialdef %}\n<div>content</div>",
    );
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("offers the fix as an intention at the caret on the name", async () => {
    const view = mount("{% partial missing %}");
    await reported();
    view.dispatch({ selection: { anchor: "{% partial ".length + 2 } });
    expect(contributedIntentions(view).map((intention) => intention.label)).toEqual(["Create partial 'missing'"]);
  });

  it("offers no fix in a read-only file, and hides the inspection while it is off", async () => {
    const readOnly = mount("{% partial missing %}", true);
    await reported();
    const at = "{% partial ".length;
    expect(contributedQuickFixes(readOnly, at, at + "missing".length)).toEqual([]);
    expect(contributedIntentions(readOnly)).toEqual([]);

    const off = { "builtin:django-unresolved-partial": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    const view = mount("{% partial missing %}");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, at, at + "missing".length)).toEqual([]);
    useProject.setState({ settings: null });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    await vi.waitFor(() =>
      expect(contributedQuickFixes(view, at, at + "missing".length).map((fix) => fix.label)).toEqual([
        "Create partial 'missing'",
      ]),
    );
  });

  it("rechecks after an edit and clears the warning when the partial is defined", async () => {
    const view = mount("{% partial missing %}");
    await reported();
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: "{% partialdef missing %}{% endpartialdef %}\n{% partial missing %}",
      },
    });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("only applies to Django templates", () => {
    const ctx = { path: PATH, language: "django-html", doc: 1, readOnly: false, virtual: false } as EditorDocContext;
    expect(djangoTemplatePartialExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(djangoTemplatePartialExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(djangoTemplatePartialExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});
