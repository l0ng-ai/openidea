import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({ files: {} as Record<string, string>, listed: [] as string[] }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      findFiles: () =>
        ok(
          [...new Set([...Object.keys(ipc.files), ...ipc.listed])]
            .filter((path) => path.includes("/templates/"))
            .map((path) => ({ path })),
        ),
      fsReadTexts: (paths: string[]) => ok(paths.map((path) => ipc.files[path] ?? null)),
      fsReadText: (path: string) => ok(ipc.files[path] ?? null),
    },
  };
});

import type { EditorDocContext } from "@/editor/api";
import { jinja, jinjaHtml } from "@/editor/core/cm/jinja";
import { forgetTemplates } from "./templates";
import { macroCompletion, macroCompletionExtension, macroNavigation } from "./macros";

const PAGE = "/p/app/templates/page.html.j2";
const FORMS_PATH = "/p/app/templates/forms.html";
const MACROS_PATH = "/p/app/templates/macros.html";
const FORMS = [
  '{% macro field(name, value="") %}',
  '  <input name="{{ name }}" value="{{ value }}">',
  "{% endmacro %}",
  "{# {% macro hidden() %} #}",
  "{% macro textarea(name) %}",
  '  <textarea name="{{ name }}"></textarea>',
  "{% endmacro %}",
  "{% raw %}{% macro ignored() %}{% endraw %}",
].join("\n");
const MACROS = [
  "{# {% macro ghost() %} #}",
  "{% macro badge() %}",
  "  <span>badge</span>",
  "{% endmacro %}",
  '{% macro card(title, body="") %}',
  "  <div>{{ title }}{{ body }}</div>",
  "{% endmacro %}",
  "{% raw %}{% macro rawOnly() %}{% endraw %}",
  "{% macro field(name) %}",
  '  <input name="{{ name }}">',
  "{% endmacro %}",
].join("\n");
const MACRO_LABELS = ["badge", "card", "field"];

beforeEach(() => {
  ipc.files = { [FORMS_PATH]: FORMS, [MACROS_PATH]: MACROS };
  ipc.listed = [];
  forgetTemplates();
});

/** The document before `|` and the caret at the marker. */
const marker = (text: string) => {
  const offset = text.indexOf("|");
  return { text: text.replace("|", ""), offset };
};

const complete = async (marked: string, path = PAGE) => {
  const { text, offset } = marker(marked);
  const state = EditorState.create({ doc: text, extensions: [jinjaHtml()] });
  return macroCompletion(path)(new CompletionContext(state, offset, true));
};

const navigate = async (marked: string, language = "jinja-html", path = PAGE) => {
  const { text, offset } = marker(marked);
  return macroNavigation(language, path, text, offset);
};

/** The range of the first `name` in `text`, as a macro definition target. */
const macroTarget = (text: string, name: string, path: string) => {
  const from = text.indexOf(name);
  const before = text.slice(0, from);
  const line = before.split("\n").length - 1;
  const col = from - (before.lastIndexOf("\n") + 1);
  return {
    path,
    range: { start: { line, col }, end: { line, col: col + name.length } },
    name,
  };
};

describe("Jinja macro completion", () => {
  it("completes the macros of a template imported with from", async () => {
    const marked = '{% from "forms.html" import | %}';
    const result = await complete(marked);
    expect(result?.from).toBe(marker(marked).offset);
    expect(result?.options.map((o) => o.label)).toEqual(["field", "textarea"]);
    expect(result?.validFor).toBeInstanceOf(RegExp);
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^\\w*$");
  });

  it("completes a partial name from its start and keeps the list valid while typing", async () => {
    const marked = '{% from "forms.html" import fi| %}';
    const result = await complete(marked);
    expect(result?.from).toBe(marker(marked).offset - 2);
    expect(result?.options.map((o) => o.label)).toEqual(["field", "textarea"]);
    const validFor = result?.validFor as RegExp;
    expect(validFor.test("field")).toBe(true);
    expect(validFor.test("fields")).toBe(true);
    expect(validFor.test("field(")).toBe(false);
  });

  it("completes after a comma, also after an aliased item", async () => {
    const marked = [
      '{% from "forms.html" import field, | %}',
      '{% from "forms.html" import field as f, | %}',
      '{% from "forms.html" import field as f,\n  | %}',
    ];
    const results = await Promise.all(marked.map((text) => complete(text)));
    expect(results.map((result) => result?.from)).toEqual(marked.map((text) => marker(text).offset));
    for (const result of results) expect(result?.options.map((o) => o.label)).toEqual(["field", "textarea"]);
    const partial = await complete('{% from "forms.html" import field, te| %}');
    expect(partial?.from).toBe(marker('{% from "forms.html" import field, te| %}').offset - 2);
  });

  it("does not complete aliases, trailing clauses or strings in the import list", async () => {
    const results = await Promise.all(
      [
        '{% from "forms.html" import field as | %}',
        '{% from "forms.html" import field as f| %}',
        '{% from "forms.html" import field | %}',
        '{% from "forms.html" import field with context | %}',
        '{% from "forms.html" import "fi| %}',
      ].map((marked) => complete(marked)),
    );
    expect(results.every((result) => result === null)).toBe(true);
  });

  it("completes macros after an import alias", async () => {
    const expression = '{% import "macros.html" as ui %}\n{{ ui.| }}';
    const result = await complete(expression);
    expect(result?.from).toBe(marker(expression).offset);
    expect(result?.options.map((o) => o.label)).toEqual(MACRO_LABELS);
    const partial = await complete('{% import "macros.html" as ui %}\n{{ ui.ca| }}');
    expect(partial?.from).toBe(marker('{% import "macros.html" as ui %}\n{{ ui.ca| }}').offset - 2);
    const call = await complete('{% import "macros.html" as ui %}\n{% call ui.| %}body{% endcall %}');
    expect(call?.options.map((o) => o.label)).toEqual(MACRO_LABELS);
    const assigned = await complete('{% import "macros.html" as ui %}\n{% set badge = ui.f| %}');
    expect(assigned?.from).toBe(marker('{% import "macros.html" as ui %}\n{% set badge = ui.f| %}').offset - 1);
  });

  it("does not complete for unknown aliases, dynamic names or missing templates", async () => {
    const results = await Promise.all(
      [
        '{% import "macros.html" as ui %}\n{{ book.| }}',
        "{{ ui.| }}",
        '{% import "missing.html" as ui %}\n{{ ui.| }}',
        "{% import template_path as ui %}\n{{ ui.| }}",
        '{% from "missing.html" import | %}',
        "{% from template_path import | %}",
      ].map((marked) => complete(marked)),
    );
    expect(results.every((result) => result === null)).toBe(true);
  });

  it("ignores comments, raw blocks and string literals", async () => {
    const results = await Promise.all(
      [
        '{# {% from "forms.html" import | %} #}',
        '{# {% import "macros.html" as ui %}\n{{ ui.| }} #}',
        '{% raw %}{% from "forms.html" import | %}{% endraw %}',
        '{% raw %}{% import "macros.html" as ui %}{{ ui.| }}{% endraw %}',
        '{% import "macros.html" as ui %}\n{{ "ui.|" }}',
        '{% import "macros.html" as ui %}\n{% set x = "ui.|" %}',
      ].map((marked) => complete(marked)),
    );
    expect(results.every((result) => result === null)).toBe(true);
  });

  it("offers the source only for editable Jinja templates", async () => {
    const ctx = (language: string, extra: Partial<EditorDocContext> = {}): EditorDocContext => ({
      doc: 1,
      path: PAGE,
      language,
      uiMode: null,
      readOnly: false,
      ...extra,
    });
    const sources = (language: string, extra: Partial<EditorDocContext> = {}) => {
      const doc = '{% from "forms.html" import }';
      const state = EditorState.create({
        doc,
        extensions: [language === "jinja" ? jinja() : jinjaHtml(), macroCompletionExtension(ctx(language, extra))],
      });
      return state.languageDataAt("openideaCompletion", doc.length);
    };
    expect(sources("jinja-html")).toHaveLength(1);
    expect(sources("jinja")).toHaveLength(1);
    for (const language of ["python", "javascript"]) expect(sources(language)).toEqual([]);
    expect(sources("jinja", { virtual: true })).toEqual([]);
    expect(sources("jinja", { readOnly: true })).toEqual([]);

    const doc = '{% from "forms.html" import ';
    const state = EditorState.create({
      doc,
      extensions: [jinjaHtml(), macroCompletionExtension(ctx("jinja-html"))],
    });
    const [source] = state.languageDataAt<CompletionSource>("openideaCompletion", doc.length);
    const result = await source?.(new CompletionContext(state, doc.length, true));
    expect(result?.options.map((o) => o.label)).toEqual(["field", "textarea"]);
  });
});

describe("Jinja macro navigation", () => {
  it("navigates from alias.macro to the macro definition's real line and column", async () => {
    const text = '{% import "macros.html" as ui %}\n{{ ui.badge() }}';
    const from = text.indexOf("badge");
    const match = await macroNavigation("jinja-html", PAGE, text, from + 2);
    expect(match).toEqual({
      from,
      to: from + "badge".length,
      targets: [macroTarget(MACROS, "badge", MACROS_PATH)],
    });
    expect(match!.targets[0]!.range.start).toEqual({ line: 1, col: 9 });
    // The caret on the alias resolves the same macro.
    const onAlias = await macroNavigation("jinja-html", PAGE, text, text.lastIndexOf("ui") + 1);
    expect(onAlias?.targets.map((t) => t.name)).toEqual(["badge"]);
  });

  it("navigates from call statements and expressions", async () => {
    const call = '{% import "macros.html" as ui %}\n{% call ui.card("hi") %}body{% endcall %}';
    const card = call.indexOf("card");
    expect(await macroNavigation("jinja-html", PAGE, call, card)).toEqual({
      from: card,
      to: card + "card".length,
      targets: [macroTarget(MACROS, "card", MACROS_PATH)],
    });
    const assigned = '{% import "macros.html" as ui %}\n{% set x = ui.field("n") %}';
    const field = assigned.indexOf("field");
    expect(await macroNavigation("jinja-html", PAGE, assigned, field)).toEqual({
      from: field,
      to: field + "field".length,
      targets: [macroTarget(MACROS, "field", MACROS_PATH)],
    });
  });

  it("navigates from a bare macro name imported with from", async () => {
    const call = '{% from "macros.html" import card %}\n{% call card("hi") %}\n{% endcall %}';
    const called = call.indexOf("card", call.indexOf("{% call"));
    expect(await macroNavigation("jinja-html", PAGE, call, called)).toEqual({
      from: called,
      to: called + "card".length,
      targets: [macroTarget(MACROS, "card", MACROS_PATH)],
    });
    const interpolation = '{% from "macros.html" import badge %}\n{{ badge() }}';
    const used = interpolation.indexOf("badge", interpolation.indexOf("{{"));
    expect(await macroNavigation("jinja-html", PAGE, interpolation, used)).toEqual({
      from: used,
      to: used + "badge".length,
      targets: [macroTarget(MACROS, "badge", MACROS_PATH)],
    });
  });

  it("follows a from-import alias to the original macro name", async () => {
    const text = '{% from "macros.html" import field as f %}\n{{ f("name") }}';
    const at = text.lastIndexOf("f(");
    expect(await macroNavigation("jinja-html", PAGE, text, at)).toEqual({
      from: at,
      to: at + 1,
      targets: [macroTarget(MACROS, "field", MACROS_PATH)],
    });
  });

  it("returns null for macros not defined, missing or unreadable templates", async () => {
    const results = await Promise.all(
      [
        '{% import "macros.html" as ui %}\n{{ ui.|ghost() }}',
        '{% import "macros.html" as ui %}\n{{ ui.|rawOnly() }}',
        '{% import "macros.html" as ui %}\n{{ ui.|missing() }}',
        '{% import "missing.html" as ui %}\n{{ ui.|badge() }}',
        '{% from "missing.html" import card %}\n{{ |card() }}',
        '{% from "macros.html" import missing %}\n{{ |missing() }}',
        '{% import "macros.html" as ui %}\n{{ book.|badge() }}',
        "{{ ui.|badge() }}",
      ].map((marked) => navigate(marked)),
    );
    expect(results.every((result) => result === null)).toBe(true);
    ipc.listed = ["/p/app/templates/unreadable.html"];
    forgetTemplates();
    expect(await navigate('{% import "unreadable.html" as ui %}\n{{ ui.|badge() }}')).toBeNull();
  });

  it("ignores comments, raw blocks, strings and plain text", async () => {
    const results = await Promise.all(
      [
        '{% import "macros.html" as ui %}\n{# {{ ui.|badge() }} #}',
        '{% import "macros.html" as ui %}\n{% raw %}{{ ui.|badge() }}{% endraw %}',
        '{% import "macros.html" as ui %}\n<p>ui.|badge</p>',
        '{% import "macros.html" as ui %}\n{{ "ui.|badge" }}',
        '{% from "macros.html" import card %}\n<p>|card</p>',
        '{% from "macros.html" import card %}\n{{ "|card" }}',
      ].map((marked) => navigate(marked)),
    );
    expect(results.every((result) => result === null)).toBe(true);
    expect(await navigate('{% import "macros.html" as ui %}\n{{ ui.|badge() }}', "python")).toBeNull();
  });
});
