import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { forgetTemplateLibraries } from "./templatetags";
import { templateLoadInspectionExtension, unresolvedTemplateUses } from "./templateLoadInspections";
import { parseTemplateUsage } from "./templateUsage";

const PATH = "/p/app/templates/shop/list.html";
const SHOP = "/p/app/templatetags/shop_tags.py";
const OTHER = "/p/app/templatetags/other_tags.py";
const THIRD = "/p/app/templatetags/third_tags.py";
const I18N = "/p/app/templatetags/i18n.py";
const SETTINGS = "/p/site/settings.py";

const SHOP_SOURCE = `from django import template
register = template.Library()

@register.simple_tag
def my_tag():
    return ""

@register.filter
def my_filter(value):
    return value

@register.simple_block_tag
def my_block():
    return ""
`;

const OTHER_SOURCE = `from django import template
register = template.Library()

@register.simple_tag
def other_tag():
    return ""
`;

const SHARED_SOURCE = `from django import template
register = template.Library()

@register.simple_tag
def my_tag():
    return ""
`;

const findFiles = vi.spyOn(commands, "findFiles");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const fsReadTexts = vi.spyOn(commands, "fsReadTexts");
const fsReadText = vi.spyOn(commands, "fsReadText");
const sources = new Map<string, string>();
const views: EditorView[] = [];

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

function serveLibraries(files: Record<string, string>) {
  sources.clear();
  for (const [path, text] of Object.entries(files)) sources.set(path, text);
  const paths = [...sources.keys()];
  findFiles.mockImplementation(() => ok(paths.map((path) => ({ path, relPath: path, score: 0, indices: [] }))));
  fsReadTexts.mockImplementation((requested: string[]) => ok(requested.map((path) => sources.get(path) ?? null)));
  fsReadText.mockImplementation((path: string) => {
    const text = sources.get(path);
    return text === undefined
      ? Promise.resolve({ status: "error" as const, error: { kind: "unknown", message: "missing" } as never })
      : ok(text);
  });
}

beforeEach(() => {
  forgetTemplateLibraries();
  sources.clear();
  findFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  findFilesNamed.mockReset().mockImplementation(() => ok([]));
  fsReadTexts.mockReset().mockResolvedValue({ status: "ok", data: [] });
  fsReadText.mockReset().mockRejectedValue(new Error("missing"));
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  forgetTemplateLibraries();
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string, options: { readOnly?: boolean; eol?: string } = {}) {
  const readOnly = options.readOnly ?? false;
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
      extensions: [
        ...(options.eol ? [EditorState.lineSeparator.of(options.eol)] : []),
        EditorState.readOnly.of(readOnly),
        templateLoadInspectionExtension(ctx),
      ],
    }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("unresolvedTemplateUses", () => {
  const library = (name: string, tags: string[], filters: string[] = []) => ({
    name,
    path: `/p/app/templatetags/${name}.py`,
    tags: new Set(tags),
    filters: new Set(filters),
  });
  const brief = (problems: ReturnType<typeof unresolvedTemplateUses>) =>
    problems.map(({ kind, name, libraries }) => ({ kind, name, libraries }));

  it("matches whole and selective loads, orders uses before loads and honors enabled flags", () => {
    const usage = parseTemplateUsage(
      `{% my_tag %}{{ value|my_filter }}{% load my_tag from first %}{% my_tag %}` +
        `{% load first %}{% other_tag %}{{ x|other_filter }}{% load second %}`,
    );
    const libs = [library("first", ["my_tag"], ["my_filter"]), library("second", ["other_tag"], ["other_filter"])];
    expect(unresolvedTemplateUses(usage, libs).map(({ kind, name, libraries }) => ({ kind, name, libraries }))).toEqual(
      [
        { kind: "tag", name: "my_tag", libraries: ["first"] },
        { kind: "filter", name: "my_filter", libraries: ["first"] },
        { kind: "tag", name: "other_tag", libraries: ["second"] },
        { kind: "filter", name: "other_filter", libraries: ["second"] },
      ],
    );
    expect(
      unresolvedTemplateUses(usage, libs, { tag: true, filter: false }).map(({ kind, name }) => ({ kind, name })),
    ).toEqual([
      { kind: "tag", name: "my_tag" },
      { kind: "tag", name: "other_tag" },
    ]);
  });

  it("reports bundled library tags and filters when they are not loaded", () => {
    const usage = parseTemplateUsage(
      `{% trans "Hi" %}{{ value|intcomma }}{% static "a.png" %}{% cache 60 key %}x{% endcache %}` +
        `{% blocktrans %}Hi{% endblocktrans %}{% localize on %}{% endlocalize %}` +
        `{{ value|language_name }}{{ value|utc }}`,
    );
    expect(brief(unresolvedTemplateUses(usage, []))).toEqual([
      { kind: "tag", name: "trans", libraries: ["i18n"] },
      { kind: "filter", name: "intcomma", libraries: ["humanize"] },
      { kind: "tag", name: "static", libraries: ["static"] },
      { kind: "tag", name: "cache", libraries: ["cache"] },
      { kind: "tag", name: "blocktrans", libraries: ["i18n"] },
      { kind: "tag", name: "localize", libraries: ["l10n"] },
      { kind: "filter", name: "language_name", libraries: ["i18n"] },
      { kind: "filter", name: "utc", libraries: ["tz"] },
    ]);
  });

  it("accepts bundled libraries loaded whole, dotted or selectively", () => {
    const whole = parseTemplateUsage(`{% load i18n %}{% trans "Hi" %}{% blocktrans %}Hi{% endblocktrans %}`);
    expect(unresolvedTemplateUses(whole, [])).toEqual([]);
    const dottedLoad = "{% load django.contrib.humanize.templatetags.humanize %}{{ value|intcomma }}";
    expect(unresolvedTemplateUses(parseTemplateUsage(dottedLoad), [])).toEqual([]);
    const selective = parseTemplateUsage(
      `{% load trans from i18n %}{% trans "Hi" %}{% blocktrans %}Hi{% endblocktrans %}`,
    );
    expect(unresolvedTemplateUses(selective, []).map(({ kind, name }) => ({ kind, name }))).toEqual([
      { kind: "tag", name: "blocktrans" },
    ]);
  });

  it("treats the settings' builtins as loaded and dedupes same-named project libraries", () => {
    const usage = parseTemplateUsage(`{% my_tag %}{% trans "Hi" %}{{ value|intcomma }}{% static "a.png" %}`);
    const libs = [library("i18n", ["my_tag"])];
    expect(brief(unresolvedTemplateUses(usage, libs))).toEqual([
      { kind: "tag", name: "my_tag", libraries: ["i18n"] },
      { kind: "tag", name: "trans", libraries: ["i18n"] },
      { kind: "filter", name: "intcomma", libraries: ["humanize"] },
      { kind: "tag", name: "static", libraries: ["static"] },
    ]);
    const builtins = ["django.templatetags.i18n", "django.templatetags.static"];
    expect(brief(unresolvedTemplateUses(usage, libs, undefined, builtins))).toEqual([
      { kind: "filter", name: "intcomma", libraries: ["humanize"] },
    ]);
    expect(unresolvedTemplateUses(usage, [], undefined, builtins).map(({ name }) => name)).toEqual(["intcomma"]);
  });
});

describe("the load inspection in the editor", () => {
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count));

  async function applyLoadFix(doc: string, needle: string, options: { eol?: string } = {}) {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const view = mount(doc, options);
    await reported();
    const at = view.state.doc.toString().indexOf(needle);
    if (at < 0) throw new Error(`missing ${needle}`);
    const [fix] = contributedQuickFixes(view, at, at + needle.length);
    expect(fix).toBeDefined();
    await fix!.run();
    return view;
  }

  it("warns about project tags and filters that are not loaded", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    mount(`{% my_tag %}\n{{ value|my_filter }}`);
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        code: null,
        message: "Unresolved tag 'my_tag'",
        range: { start: { line: 0, col: 3 }, end: { line: 0, col: 9 } },
      },
      {
        severity: "warning",
        source: "Django",
        code: null,
        message: "Unresolved filter 'my_filter'",
        range: { start: { line: 1, col: 9 }, end: { line: 1, col: 18 } },
      },
    ]);
  });

  it.each([
    ["a whole load", "{% load shop_tags %}{% my_tag %}{{ value|my_filter }}"],
    ["a dotted whole load", "{% load myapp.templatetags.shop_tags %}{% my_tag %}{{ value|my_filter }}"],
    [
      "selective loads",
      "{% load my_tag from shop_tags %}{% load my_filter from shop_tags %}{% my_tag %}{{ value|my_filter }}",
    ],
  ])("accepts %s", async (_name, body) => {
    serveLibraries({ [SHOP]: SHOP_SOURCE, [OTHER]: OTHER_SOURCE });
    mount(`${body}{% other_tag %}`);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'other_tag'" }]);
  });

  it.each([
    [
      "the other name a selective load did not load",
      "{% load my_tag from shop_tags %}{% my_tag %}{{ value|my_filter }}",
      "Unresolved filter 'my_filter'",
    ],
    ["a use before its load", "{% my_tag %}{% load shop_tags %}", "Unresolved tag 'my_tag'"],
  ])("still reports %s", async (_name, doc, message) => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    mount(doc);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message }]);
  });

  it("reports nothing for built-in, unknown or dynamically loaded names", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    mount(
      `{% url "home" %}{% csrf_token %}{{ value|date:"Y" }}{% third_party_tag %}` +
        `{{ value|third_party_filter }}{% load custom_name from unknown_tags %}{{ value|custom_name }}` +
        `{% load unknown_tags %}{% unknown_lib_tag %}`,
    );
    await vi.waitFor(() => expect(findFiles).toHaveBeenCalled());
    await wait(100);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("offers Load from and inserts the load after extends", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const doc = `{% extends "shop/base.html" %}\n{% block content %}{% my_tag %}{% endblock %}`;
    const view = mount(doc);
    await reported();
    const at = view.state.doc.toString().indexOf("my_tag");
    const [fix, ...rest] = contributedQuickFixes(view, at, at + "my_tag".length);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: "django.loadLibrary:shop_tags",
      label: "Load from shop_tags",
      quickFix: true,
      emphasis: true,
    });
    await fix!.run();
    expect(view.state.doc.toString()).toBe(
      `{% extends "shop/base.html" %}\n{% load shop_tags %}\n{% block content %}{% my_tag %}{% endblock %}`,
    );
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("inserts the load at the top of a template without extends", async () => {
    const view = await applyLoadFix("{{ value|my_filter }}", "my_filter");
    expect(view.state.sliceDoc()).toBe("{% load shop_tags %}\n{{ value|my_filter }}");
  });

  it("inserts the load after a byte order mark", async () => {
    const view = await applyLoadFix("\uFEFF{{ value|my_filter }}", "my_filter");
    expect(view.state.sliceDoc()).toBe("\uFEFF{% load shop_tags %}\n{{ value|my_filter }}");
  });

  it("inserts the load right after an extends tag with content on the same line", async () => {
    const view = await applyLoadFix(`{% extends "shop/base.html" %}{% my_tag %}`, "my_tag");
    expect(view.state.sliceDoc()).toBe(`{% extends "shop/base.html" %}{% load shop_tags %}\n{% my_tag %}`);
  });

  it("uses CRLF when inserting into a CRLF template", async () => {
    const view = await applyLoadFix(
      `{% extends "shop/base.html" %}\r\n{% block %}{{ value|my_filter }}{% endblock %}`,
      "my_filter",
      { eol: "\r\n" },
    );
    expect(view.state.sliceDoc()).toBe(
      `{% extends "shop/base.html" %}\r\n{% load shop_tags %}\r\n{% block %}{{ value|my_filter }}{% endblock %}`,
    );
  });

  it("offers one fix per defining library and dedupes a library across a range", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE, [THIRD]: SHARED_SOURCE });
    const view = mount(`{% my_tag %}{{ value|my_filter }}`);
    await reported(2);
    const fixes = contributedQuickFixes(view, 0, view.state.doc.length);
    expect(fixes.map((fix) => ({ id: fix.id, label: fix.label }))).toEqual([
      { id: "django.loadLibrary:shop_tags", label: "Load from shop_tags" },
      { id: "django.loadLibrary:third_tags", label: "Load from third_tags" },
    ]);
  });

  it("reports a custom block's opening tag but not its end tag and loads its library", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const doc = `{% my_block %}body{% endmy_block %}`;
    const view = mount(doc);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'my_block'" }]);
    const at = view.state.doc.toString().indexOf("my_block");
    const [fix, ...rest] = contributedQuickFixes(view, at, at + "my_block".length);
    expect(rest).toEqual([]);
    await fix!.run();
    expect(view.state.doc.toString()).toBe(`{% load shop_tags %}\n{% my_block %}body{% endmy_block %}`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("applies the tag and filter inspections separately", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const off = { "builtin:django-unloaded-tag": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    const view = mount("{% my_tag %}{{ value|my_filter }}");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved filter 'my_filter'" }]);
    const text = view.state.doc.toString();
    const tagAt = text.indexOf("my_tag");
    expect(contributedQuickFixes(view, tagAt, tagAt + "my_tag".length)).toEqual([]);
    const filterAt = text.indexOf("my_filter");
    const [fix] = contributedQuickFixes(view, filterAt, filterAt + "my_filter".length);
    expect(fix).toMatchObject({ id: "django.loadLibrary:shop_tags", label: "Load from shop_tags" });
  });

  it("offers no fix in a read-only file and hides the inspection while it is off", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const readOnly = mount("{% my_tag %}{{ value|my_filter }}", { readOnly: true });
    await reported(2);
    const at = readOnly.state.doc.toString().indexOf("my_tag");
    expect(contributedQuickFixes(readOnly, at, at + "my_tag".length)).toEqual([]);
    expect(contributedIntentions(readOnly)).toEqual([]);

    const off = {
      "builtin:django-unloaded-tag": { enabled: false },
      "builtin:django-unloaded-filter": { enabled: false },
    };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    const offView = mount("{% my_tag %}{{ value|my_filter }}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(offView, at, at + "my_tag".length)).toEqual([]);
    useProject.setState({ settings: null });
    await reported(2);
  });

  it("reports nothing while the templatetags index is empty, then checks again when it is ready", async () => {
    mount("{% my_tag %}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1, symbols: 0 });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'my_tag'" }]);
  });

  it("warns about bundled library tags and filters that are not loaded", async () => {
    mount(`{% trans "Hi" %}\n{{ value|intcomma }}\n{% blocktrans %}Hi{% endblocktrans %}\n{% static "a.png" %}`);
    await reported(4);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { message: "Unresolved tag 'trans'", range: { start: { line: 0, col: 3 }, end: { line: 0, col: 8 } } },
      { message: "Unresolved tag 'blocktrans'", range: { start: { line: 2, col: 3 }, end: { line: 2, col: 13 } } },
      { message: "Unresolved tag 'static'", range: { start: { line: 3, col: 3 }, end: { line: 3, col: 9 } } },
      { message: "Unresolved filter 'intcomma'", range: { start: { line: 1, col: 9 }, end: { line: 1, col: 17 } } },
    ]);
  });

  it("offers Load from a bundled library and inserts it at the top", async () => {
    const view = await applyLoadFix("{{ value|intcomma }}", "intcomma");
    expect(view.state.sliceDoc()).toBe("{% load humanize %}\n{{ value|intcomma }}");
  });

  it("reports {% static %} without a load and loads the static library", async () => {
    const view = await applyLoadFix(`{% static "img/a.png" %}`, "static");
    expect(view.state.sliceDoc()).toBe(`{% load static %}\n{% static "img/a.png" %}`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("accepts bundled libraries loaded whole, dotted or selectively", async () => {
    mount(
      `{% load i18n %}{% trans "Hi" %}{% blocktrans %}Hi{% endblocktrans %}` +
        `{% load django.contrib.humanize.templatetags.humanize %}{{ value|intcomma }}` +
        `{% load static from static %}{% static "a.png" %}`,
    );
    await vi.waitFor(() => expect(findFiles).toHaveBeenCalled());
    await wait(100);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("accepts bundled libraries listed in the settings' builtins", async () => {
    const settings = `TEMPLATES = [{"OPTIONS": {"builtins": ["django.templatetags.i18n", "django.contrib.humanize.templatetags.humanize"]}}]\n`;
    serveLibraries({ [SETTINGS]: settings });
    findFilesNamed.mockImplementation((name) => ok(name === "settings.py" ? [SETTINGS] : []));
    mount(`{% trans "Hi" %}{{ value|intcomma }}{% static "a.png" %}`);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'static'" }]);
  });

  it("rechecks when a settings file changes on disk", async () => {
    serveLibraries({ [SETTINGS]: `TEMPLATES = [{"OPTIONS": {"builtins": ["django.templatetags.i18n"]}}]\n` });
    findFilesNamed.mockImplementation((name) => ok(name === "settings.py" ? [SETTINGS] : []));
    mount(`{% trans "Hi" %}{{ value|intcomma }}`);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved filter 'intcomma'" }]);
    sources.set(SETTINGS, `TEMPLATES = [{"OPTIONS": {"builtins": []}}]\n`);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [SETTINGS], removed: [] });
    await reported(2);
    // The tag and filter producers are published separately, so their order depends on which was set first.
    expect(
      diagnosticsFor(PATH)
        .map((d) => d.message)
        .sort(),
    ).toEqual(["Unresolved filter 'intcomma'", "Unresolved tag 'trans'"]);
  });

  it("offers one fix when a project library shares a bundled library's name", async () => {
    serveLibraries({ [I18N]: SHARED_SOURCE });
    const view = mount(`{% my_tag %}{% trans "Hi" %}`);
    await reported(2);
    const fixes = contributedQuickFixes(view, 0, view.state.doc.length);
    expect(fixes.map((fix) => ({ id: fix.id, label: fix.label }))).toEqual([
      { id: "django.loadLibrary:i18n", label: "Load from i18n" },
    ]);
  });

  it("rechecks when a templatetags file changes on disk", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    mount("{% my_tag %}{% new_tag %}");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'my_tag'" }]);
    sources.set(SHOP, `${SHOP_SOURCE}\n@register.simple_tag\ndef new_tag(): ...\n`);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [SHOP], removed: [] });
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { message: "Unresolved tag 'my_tag'" },
      { message: "Unresolved tag 'new_tag'" },
    ]);
  });

  it("rechecks when the project root changes", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    mount("{% my_tag %}");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Unresolved tag 'my_tag'" }]);
    serveLibraries({ [OTHER]: OTHER_SOURCE });
    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });
});
