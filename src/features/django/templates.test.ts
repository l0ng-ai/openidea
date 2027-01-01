import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  root: null as string | null,
  files: {} as Record<string, string>,
  invalidate: vi.fn(),
  findFiles: vi.fn(),
  findFilesNamed: vi.fn(),
  fsReadTexts: vi.fn(),
  fsReadText: vi.fn(),
  search: vi.fn(),
  editorsFor: vi.fn(),
  openEditorPaths: vi.fn(),
}));

vi.mock("@/editor/api", () => ({
  editorsFor: state.editorsFor,
  openEditorPaths: state.openEditorPaths,
  invalidateNavigationProviders: state.invalidate,
}));
vi.mock("@/editor/navigationProviders", () => ({ invalidateNavigationProviders: state.invalidate }));
vi.mock("@/platform/project", () => ({
  useProject: { getState: () => ({ project: state.root ? { root: state.root } : null }) },
}));
vi.mock("@/platform/ipc", () => ({
  call: async (promise: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const result = await promise;
    if (result.status !== "ok") throw result.error;
    return result.data;
  },
  commands: {
    findFiles: state.findFiles,
    findFilesNamed: state.findFilesNamed,
    fsReadTexts: state.fsReadTexts,
    fsReadText: state.fsReadText,
  },
  nextRequestId: () => 1,
}));
vi.mock("@/platform/textSearch", () => ({ streamSearch: state.search }));
vi.mock("./pyscan", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pyscan")>();
  return { ...real, masks: vi.fn(real.masks) };
});

import type { EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { forgetTemplates, templateFiles, templateNavigation } from "@/editor/templateResolution";
import {
  blockLineMark,
  blockTargetsFor,
  djangoTemplateNameCompletion,
  djangoTemplateNameCompletionExtension,
  djangoTemplateNavigation,
  djangoTemplateUrlArgumentCompletion,
  djangoTemplateUrlCompletion,
  djangoTemplateUrlCompletionExtension,
  forgetTemplateContent,
  forgetTemplateData,
  parseDjangoTemplate,
  pythonTemplateMarks,
  pythonTemplateRefs,
  resolveDjangoTemplate,
  templateTagMarks,
  templateViewTargets,
  viewLineMark,
} from "./templates";
import { masks } from "./pyscan";
import { templateTree } from "./templateSnapshot";
import { forgetUrlNames } from "./urls";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const summary = (limitHit = false, cancelled = false) => ({
  files: 0,
  matches: 0,
  limitHit,
  cancelled,
  elapsedMs: 0,
});

const lineOf = (text: string, needle: string) => text.split("\n").findIndex((line) => line.includes(needle));
const at = (text: string, needle: string) => {
  const from = text.indexOf(needle);
  const before = text.slice(0, from);
  return {
    from,
    to: from + needle.length,
    line: before.split("\n").length - 1,
    col: from - (before.lastIndexOf("\n") + 1),
  };
};

beforeEach(() => {
  forgetUrlNames();
  forgetTemplateData();
  forgetTemplates();
  state.invalidate.mockReset();
  state.root = null;
  state.files = {};
  state.editorsFor.mockReset().mockReturnValue([]);
  state.openEditorPaths.mockReset().mockReturnValue([]);
  state.findFiles.mockReset().mockImplementation(async (query: string) =>
    ok(
      Object.keys(state.files)
        .filter((path) =>
          query === "templates/" ? path.includes("/templates/") : path.startsWith(query) || path.includes(`/${query}`),
        )
        .map((path) => ({ path })),
    ),
  );
  state.findFilesNamed
    .mockReset()
    .mockImplementation(async (name: string) =>
      ok(Object.keys(state.files).filter((path) => path.endsWith(`/${name}`))),
    );
  state.fsReadTexts
    .mockReset()
    .mockImplementation(async (paths: string[]) => ok(paths.map((path) => state.files[path] ?? null)));
  state.fsReadText.mockReset().mockImplementation(async (path: string) => {
    if (state.files[path] === undefined) return Promise.resolve({ status: "error" as const, error: "missing" });
    return ok(state.files[path]);
  });
  state.search
    .mockReset()
    .mockImplementation(
      async (
        _request: number,
        query: { pattern: string; include?: string[] },
        onFile: (file: { path: string }) => void,
      ) => {
        for (const [path, text] of Object.entries(state.files)) {
          if (!text.includes(query.pattern)) continue;
          if (
            query.include?.length &&
            !query.include.some((mask) => (mask.startsWith("*.") ? path.endsWith(mask.slice(1)) : path.includes(mask)))
          )
            continue;
          onFile({ path });
        }
        return summary();
      },
    );
});

describe("parseDjangoTemplate", () => {
  const TEMPLATE = [
    '{% extends "shop/base.html" %}',
    "{% block title %}Shop{% endblock title %}",
    '{% block content %}{% include "shop/nav.html" with active=1 %}{% endblock content %}',
    '{# {% include "gone.html" %} #}',
    '{% comment %}{% include "hidden.html" %}{% endcomment %}',
    '{% verbatim %}{% include "raw.html" %}{% endverbatim %}',
    '{% include "partial.html" only %}',
    "{% include template_var %}",
  ].join("\n");

  it("reads extends, include and block tags outside comments and verbatim blocks", () => {
    const info = parseDjangoTemplate(TEMPLATE);
    expect(info.extends).toEqual({ name: "shop/base.html", ...at(TEMPLATE, "shop/base.html") });
    expect(info.includes).toEqual([
      { name: "shop/nav.html", ...at(TEMPLATE, "shop/nav.html") },
      { name: "partial.html", ...at(TEMPLATE, "partial.html") },
    ]);
    const block = (name: string) => {
      const tag = TEMPLATE.indexOf(`{% block ${name} %}`);
      const line = lineOf(TEMPLATE, `{% block ${name} %}`);
      const lineStart = TEMPLATE.lastIndexOf("\n", tag - 1) + 1;
      const nameFrom = tag + "{% block ".length;
      return {
        name,
        line,
        nameFrom,
        nameTo: nameFrom + name.length,
        nameLine: line,
        nameCol: nameFrom - lineStart,
      };
    };
    expect(info.blocks).toEqual([block("title"), block("content")]);
  });

  it("ignores dynamic names and keeps only the first extends", () => {
    const info = parseDjangoTemplate('{% extends base_template %}\n{% extends "late.html" %}\n{% include partial %}\n');
    expect(info.extends).toBeNull();
    expect(info.includes).toEqual([]);
    expect(info.blocks).toEqual([]);
  });

  it("does not follow a variable's fallback filter", () => {
    const info = parseDjangoTemplate(
      '{% extends base|default:"fallback_base.html" %}\n{% include base_template|default:"fallback.html" %}\n',
    );
    expect(info.extends).toBeNull();
    expect(info.includes).toEqual([]);
  });

  it("records the quoted first argument of url tags outside comments and verbatim blocks", () => {
    const text = [
      '{% url "shop:product" %}',
      "{% url 'shop:detail' item.pk as detail_url %}",
      '{%   url   "shop:list"   page=2   %}',
      "{% if page %}{% url 'inside-block' %}{% endif %}",
      "{% url view_name %}",
      "{% url view_name fallback='not-first' %}",
      "{% url view_name|default:'filtered' %}",
      "{% url %}",
      "{% url as var %}",
      '{# {% url "commented-line" %} #}',
      "{% comment %}{% url 'commented-block' %}{% endcomment %}",
      '{% verbatim %}{% url "raw" %}{% endverbatim %}',
    ].join("\n");
    const info = parseDjangoTemplate(text);
    expect(info.urls).toEqual([
      { name: "shop:product", ...at(text, "shop:product") },
      { name: "shop:detail", ...at(text, "shop:detail") },
      { name: "shop:list", ...at(text, "shop:list") },
      { name: "inside-block", ...at(text, "inside-block") },
    ]);
  });

  it("keeps an empty quoted url name for completion", () => {
    const text = "{% url '' %}";
    const atEmpty = text.indexOf("''") + 1;
    expect(parseDjangoTemplate(text).urls).toEqual([{ name: "", from: atEmpty, to: atEmpty, line: 0, col: atEmpty }]);
    const double = '{% url "" %}';
    const atDouble = double.indexOf('""') + 1;
    expect(parseDjangoTemplate(double).urls).toEqual([
      { name: "", from: atDouble, to: atDouble, line: 0, col: atDouble },
    ]);
  });

  it("uses a passed tree without parsing again when there is no whitespace control", () => {
    const doc = EditorState.create({ doc: TEMPLATE }).doc;
    const tree = templateTree(doc);
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      const shared = parseDjangoTemplate(TEMPLATE, tree);
      expect(parse).not.toHaveBeenCalled();
      const fresh = parseDjangoTemplate(TEMPLATE);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(shared).toEqual(fresh);
    } finally {
      parse.mockRestore();
    }
  });

  it("still parses the blanked source when a template has whitespace control and a tree is passed", () => {
    const text =
      '{%- extends "shop/base.html" -%}\n{%- block content -%}{%- include "shop/nav.html" -%}{%- endblock -%}';
    const doc = EditorState.create({ doc: text }).doc;
    const tree = templateTree(doc);
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      const shared = parseDjangoTemplate(text, tree);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(parse.mock.calls[0]?.[0]).not.toContain("{%-");
      expect(parse.mock.calls[0]?.[0]).not.toContain("-%}");
      const fresh = parseDjangoTemplate(text);
      expect(parse).toHaveBeenCalledTimes(2);
      expect(shared).toEqual(fresh);
      expect(shared.extends?.name).toBe("shop/base.html");
      expect(shared.includes.map((ref) => ref.name)).toEqual(["shop/nav.html"]);
    } finally {
      parse.mockRestore();
    }
  });
});

describe("pythonTemplateRefs", () => {
  const VIEWS = `from django.shortcuts import render, render_to_string
from django.template import loader
from django.template.response import TemplateResponse
from django.views import View
from django import shortcuts

# return render(request, "comment.html")
"""return render(request, "docstring.html")"""

def product_list(request):
    template = loader.get_template("shop/product_list.html")
    return render(request, "shop/product_list.html", {"title": "Shop"})

def product_detail(request):
    return render_to_string(template_name="shop/product_detail.html", context={})

def listed(request):
    return render(request, ["shop/a.html", "shop/b.html"])

def keyword(request):
    return render(request, template_name="shop/keyword.html")

def dynamic(request, name):
    return render(request, name) or render(request, template_name=name)

def shortcut(request):
    return shortcuts.render(request, "shop/shortcut.html")

class ProductView(View):
    template_name: str = "shop/product_list.html"

    def get(self, request):
        return TemplateResponse(request, "shop/product_detail.html", {})
        return self.render("shop/not-a-template.html")

def response_name(request):
    return TemplateResponse("shop/positional.html", {"x": 1})
`;

  it("finds render calls, keyword template names and template_name attributes", () => {
    expect(pythonTemplateRefs(VIEWS).map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "shop/product_list.html", kind: "render" },
      { name: "shop/product_list.html", kind: "render" },
      { name: "shop/product_detail.html", kind: "render" },
      { name: "shop/a.html", kind: "render" },
      { name: "shop/b.html", kind: "render" },
      { name: "shop/keyword.html", kind: "render" },
      { name: "shop/shortcut.html", kind: "render" },
      { name: "shop/product_list.html", kind: "template_name" },
      { name: "shop/product_detail.html", kind: "render" },
      { name: "shop/positional.html", kind: "render" },
    ]);
    expect(pythonTemplateRefs(VIEWS).some((ref) => ref.name === "shop/not-a-template.html")).toBe(false);
    expect(pythonTemplateRefs(VIEWS).some((ref) => ref.name.includes("comment"))).toBe(false);
    expect(pythonTemplateRefs(VIEWS).some((ref) => ref.name.includes("docstring"))).toBe(false);
  });

  it("reads list and tuple keyword names and ignores keyword suffixes", () => {
    const text = [
      'render_template(template_name_or_list=["a.html", "b.html"])',
      'render(request, template=["c.html", "d.html"])',
      'TemplateResponse(request=request, name=("e.html", "f.html"))',
      'render_template("page.html", username="not-a-template.html")',
      'TemplateResponse(request=request, filename="not-a-template.html")',
    ].join("\n");
    expect(pythonTemplateRefs(text).map((ref) => ref.name)).toEqual([
      "a.html",
      "b.html",
      "c.html",
      "d.html",
      "e.html",
      "f.html",
      "page.html",
    ]);
  });

  it("records each string's position inside its quotes", () => {
    const text = 'def view(request):\n    return render(request, "shop/list.html", {})\n';
    const [ref] = pythonTemplateRefs(text);
    expect(ref).toMatchObject({ name: "shop/list.html", kind: "render", line: 1 });
    expect(text.slice(ref!.from, ref!.to)).toBe("shop/list.html");
    expect(ref!.col).toBe(text.split("\n")[1]!.indexOf("shop/list.html"));
  });

  it("skips masking a file without render calls or template_name", () => {
    vi.mocked(masks).mockClear();
    expect(pythonTemplateRefs("def view(request):\n    return None\n")).toEqual([]);
    expect(masks).not.toHaveBeenCalled();
    expect(pythonTemplateRefs('def view(request):\n    return render(request, "x.html")\n')).toHaveLength(1);
    expect(masks).toHaveBeenCalledTimes(1);
  });
});

describe("resolveDjangoTemplate", () => {
  it("prefers the project's templates folder to app templates folders", () => {
    const files = ["/p/templates/shop/base.html", "/p/shop/templates/shop/base.html", "/p/blog/templates/base.html"];
    expect(resolveDjangoTemplate("shop/base.html", "/p/shop/views.py", files, "/p")).toEqual([
      "/p/templates/shop/base.html",
    ]);
    expect(resolveDjangoTemplate("base.html", "/p/shop/views.py", files, "/p")).toEqual([
      "/p/blog/templates/base.html",
    ]);
    expect(resolveDjangoTemplate("shop/base.html#card", "/p/shop/views.py", files, "/p")).toEqual([
      "/p/templates/shop/base.html",
    ]);
    expect(resolveDjangoTemplate("#card", "/p/shop/views.py", files, "/p")).toEqual([]);
  });

  it("uses the templates folder nearest to the file when the project has no match", () => {
    const files = ["/p/shop/templates/shop/base.html", "/p/blog/templates/shop/base.html"];
    expect(resolveDjangoTemplate("shop/base.html", "/p/shop/views.py", files, "/p")).toEqual([
      "/p/shop/templates/shop/base.html",
    ]);
    expect(resolveDjangoTemplate("shop/base.html", "/p/common/views.py", files, "/p")).toEqual([
      "/p/shop/templates/shop/base.html",
      "/p/blog/templates/shop/base.html",
    ]);
    expect(resolveDjangoTemplate("missing.html", "/p/shop/views.py", files, "/p")).toEqual([]);
    expect(resolveDjangoTemplate("../base.html", "/p/shop/views.py", files, "/p")).toEqual([]);
    expect(resolveDjangoTemplate("/base.html", "/p/shop/views.py", files, "/p")).toEqual([]);
  });
});

describe("templateNavigation", () => {
  it("resolves Python template names in the project's templates folder first", async () => {
    state.root = "/p";
    state.files = {
      "/p/templates/base.html": "project",
      "/p/app/templates/base.html": "app",
    };
    const text = 'def view(request):\n    return render(request, "base.html")\n';
    const at = text.indexOf("base.html");
    const match = await templateNavigation("python", "/p/app/views.py", text, at);
    expect(match).toMatchObject({
      from: at,
      to: at + "base.html".length,
      targets: [{ path: "/p/templates/base.html" }],
    });
  });
});

describe("template gutter marks", () => {
  const TEMPLATES = [
    "/p/shop/templates/shop/base.html",
    "/p/shop/templates/shop/nav.html",
    "/p/shop/templates/shop/product_list.html",
  ];

  it("links Python render lines to the named template", () => {
    const text = 'def product_list(request):\n    return render(request, "shop/product_list.html", {})\n';
    const marks = pythonTemplateMarks("/p/shop/views.py", text, TEMPLATES);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toEqual({
      line: 1,
      mark: {
        source: "main",
        kind: "template",
        title: "Open Template shop/product_list.html",
        chooserTitle: "Choose Template shop/product_list.html",
        symbol: "shop/product_list.html",
        targets: [
          {
            path: "/p/shop/templates/shop/product_list.html",
            range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
            name: "/p/shop/templates/shop/product_list.html",
          },
        ],
      },
    });
  });

  it("links extends and include lines to the referenced templates, not url tags", () => {
    const text = [
      '{% extends "shop/base.html" %}',
      '{% include "shop/nav.html" %}',
      "{% url 'shop:product' %}",
      "{% include missing %}",
      '{% include "shop/absent.html" %}',
    ].join("\n");
    const marks = templateTagMarks("/p/shop/templates/shop/product_list.html", text, TEMPLATES);
    expect(
      marks.map((mark) => ({ line: mark.line, title: mark.mark.title, target: mark.mark.targets[0]!.path })),
    ).toEqual([
      { line: 0, title: "Open Template shop/base.html", target: "/p/shop/templates/shop/base.html" },
      { line: 1, title: "Open Template shop/nav.html", target: "/p/shop/templates/shop/nav.html" },
    ]);
  });

  it("names the view and block markers", () => {
    const target = {
      path: "/p/shop/views.py",
      range: { start: { line: 3, col: 20 }, end: { line: 3, col: 44 } },
      name: "product_list",
    };
    const view = viewLineMark("/p/shop/templates/shop/product_list.html", [target]);
    expect(view).toEqual({
      line: 0,
      mark: {
        source: "views",
        kind: "view",
        title: "Go to View",
        chooserTitle: "Choose View for shop/product_list.html",
        symbol: "shop/product_list.html",
        targets: [target],
      },
    });
    expect(viewLineMark("/p/shop/templates/shop/product_list.html", [])).toBeNull();

    const block = { name: "title", line: 2, nameFrom: 10, nameTo: 15, nameLine: 2, nameCol: 10 };
    expect(blockLineMark(block, { direction: "base", targets: [target] }).mark).toMatchObject({
      title: "Go to base block title",
      chooserTitle: "Choose Base Block for title",
      kind: "block",
      targets: [target],
    });
    expect(blockLineMark(block, { direction: "override", targets: [target] }).mark).toMatchObject({
      title: "Go to block override of title",
      chooserTitle: "Choose Block Override for title",
      kind: "block",
      targets: [target],
    });
  });
});

describe("templateViewTargets", () => {
  const TEMPLATE = "/p/shop/templates/shop/product_list.html";
  const SHOP_VIEWS = `from django.shortcuts import render

def product_list(request):
    return render(request, "shop/product_list.html", {})
`;
  const BLOG_VIEWS = `from django.shortcuts import render

def blog_products(request):
    return render(request, "shop/product_list.html")
`;

  beforeEach(() => {
    state.files = {
      [TEMPLATE]: "{% block content %}{% endblock %}",
      "/p/shop/views.py": SHOP_VIEWS,
      "/p/blog/views.py": BLOG_VIEWS,
    };
  });

  it("finds views rendering the template, with their positions and names", async () => {
    const targets = await templateViewTargets(TEMPLATE);
    const shopLine = lineOf(SHOP_VIEWS, "shop/product_list.html");
    const blogLine = lineOf(BLOG_VIEWS, "shop/product_list.html");
    expect(targets).toEqual([
      {
        path: "/p/blog/views.py",
        range: {
          start: { line: blogLine, col: BLOG_VIEWS.split("\n")[blogLine]!.indexOf("shop/product_list.html") },
          end: {
            line: blogLine,
            col: BLOG_VIEWS.split("\n")[blogLine]!.indexOf("shop/product_list.html") + "shop/product_list.html".length,
          },
        },
        name: "blog_products",
      },
      {
        path: "/p/shop/views.py",
        range: {
          start: { line: shopLine, col: SHOP_VIEWS.split("\n")[shopLine]!.indexOf("shop/product_list.html") },
          end: {
            line: shopLine,
            col: SHOP_VIEWS.split("\n")[shopLine]!.indexOf("shop/product_list.html") + "shop/product_list.html".length,
          },
        },
        name: "product_list",
      },
    ]);
    expect(state.search).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ pattern: "shop/product_list.html", include: ["*.py"], scope: { kind: "project" } }),
      expect.any(Function),
    );
    const viewQuery = state.search.mock.calls
      .map((call) => call[1] as { pattern: string; maxMatches: number })
      .find((query) => query.pattern === "shop/product_list.html");
    expect(viewQuery?.maxMatches ?? 0).toBeGreaterThan(200);
  });

  it("caches answers and drops them when template data is forgotten", async () => {
    await templateViewTargets(TEMPLATE);
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(2);
    forgetTemplateData();
    expect(state.invalidate).toHaveBeenCalledTimes(1);
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(3);
  });

  it("keeps view answers when template content is forgotten", async () => {
    await templateViewTargets(TEMPLATE);
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(2);
    forgetTemplateContent();
    expect(state.invalidate).toHaveBeenCalledTimes(1);
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(2);
    forgetTemplateContent();
    expect(state.invalidate).toHaveBeenCalledTimes(2);
    forgetTemplateData();
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(3);
  });

  it("also looks in open editors not returned by the search", async () => {
    const openViews = `def open_view(request):\n    return render(request, "shop/product_list.html")`;
    state.search.mockImplementation(async () => summary());
    state.openEditorPaths.mockReturnValue(["/p/open/views.py"]);
    state.editorsFor.mockImplementation((path: string) =>
      path === "/p/open/views.py" ? [{ view: { state: { doc: { toString: () => openViews } } } }] : [],
    );
    const targets = await templateViewTargets(TEMPLATE);
    expect(targets.map((target) => [target.path, target.name])).toEqual([["/p/open/views.py", "open_view"]]);
  });

  it.each([
    { label: "truncated", limitHit: true, cancelled: false },
    { label: "cancelled", limitHit: false, cancelled: true },
  ])("does not cache views when the search was $label", async ({ limitHit, cancelled }) => {
    const run = state.search.getMockImplementation()!;
    state.search.mockImplementation(
      async (
        request: number,
        query: { pattern: string; include?: string[] },
        onFile: (file: { path: string }) => void,
      ) => {
        await run(request, query, onFile);
        return query.pattern === "template_folder" ? summary() : summary(limitHit, cancelled);
      },
    );
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    await templateViewTargets(TEMPLATE);
    expect(state.search).toHaveBeenCalledTimes(3);
  });

  it("finds views for templates in a Flask template_folder, with project templates first", async () => {
    state.root = "/p";
    const app = "/p/app.py";
    const custom = "/p/web/pages/page.html";
    const project = "/p/templates/page.html";
    const views = `from django.shortcuts import render

def page(request):
    return render(request, "page.html")
`;
    state.files = {
      [app]: 'from flask import Flask\napp = Flask(__name__, template_folder="web/pages")\n',
      [custom]: "{% block content %}{% endblock %}",
      "/p/views.py": views,
    };
    expect(resolveDjangoTemplate("page.html", app, await templateFiles(), "/p")).toEqual([custom]);
    const targets = await templateViewTargets(custom);
    expect(targets.map((target) => [target.path, target.name])).toEqual([["/p/views.py", "page"]]);
    state.files[project] = "{% block content %}{% endblock %}";
    forgetTemplateData();
    forgetTemplates();
    expect(resolveDjangoTemplate("page.html", app, await templateFiles(), "/p")).toEqual([project]);
  });

  it("invalidates only after view or override data was read", () => {
    forgetTemplateData();
    expect(state.invalidate).not.toHaveBeenCalled();
  });
});

describe("block navigation", () => {
  const BASE = `{% block title %}Base{% endblock %}
{% block content %}Base{% endblock %}
`;
  const CHILD = `{% extends "base.html" %}
{% block title %}Child{% endblock %}
{% block content %}Child{% endblock %}
`;
  const GRANDCHILD = `{% extends "child.html" %}
{% block content %}Grandchild{% endblock %}
`;
  const OTHER = `{% extends "base.html" %}
{% block title %}Other{% endblock %}
`;
  const FILES = {
    "/p/app/templates/base.html": BASE,
    "/p/app/templates/child.html": CHILD,
    "/p/app/templates/grandchild.html": GRANDCHILD,
    "/p/app/templates/other.html": OTHER,
  };
  const templateFiles = Object.keys(FILES);
  const nameAt = (text: string, block: string, line: number) => {
    const lineText = text.split("\n")[line]!;
    const col = lineText.indexOf(block);
    return {
      path: "",
      range: { start: { line, col }, end: { line, col: col + block.length } },
      name: block,
    };
  };

  beforeEach(() => {
    state.files = { ...FILES };
  });

  it("goes from an overriding block to the matching base block", async () => {
    const navigation = await blockTargetsFor("/p/app/templates/child.html", CHILD, "title", {
      files: templateFiles,
      root: null,
    });
    expect(navigation).toEqual({
      direction: "base",
      targets: [{ ...nameAt(BASE, "title", 0), path: "/p/app/templates/base.html" }],
    });
  });

  it("goes from a base block to each overriding block, including deeper descendants", async () => {
    const navigation = await blockTargetsFor("/p/app/templates/base.html", BASE, "content", {
      files: templateFiles,
      root: null,
    });
    expect(navigation).toEqual({
      direction: "override",
      targets: [
        { ...nameAt(CHILD, "content", 2), path: "/p/app/templates/child.html" },
        { ...nameAt(GRANDCHILD, "content", 1), path: "/p/app/templates/grandchild.html" },
      ],
    });
    const titles = await blockTargetsFor("/p/app/templates/base.html", BASE, "title", {
      files: templateFiles,
      root: null,
    });
    expect(titles?.targets.map((target) => [target.path, target.name])).toEqual([
      ["/p/app/templates/child.html", "title"],
      ["/p/app/templates/other.html", "title"],
    ]);
    expect(
      await blockTargetsFor("/p/app/templates/base.html", BASE, "missing", { files: templateFiles, root: null }),
    ).toBeNull();
  });

  it("caches override searches and forgets them on changes", async () => {
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    const searches = state.search.mock.calls.length;
    expect(searches).toBeGreaterThan(0);
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    expect(state.search).toHaveBeenCalledTimes(searches);
    forgetTemplateData();
    expect(state.invalidate).toHaveBeenCalledTimes(1);
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    expect(state.search.mock.calls.length).toBeGreaterThan(searches);
  });

  it("forgets override searches when template content is forgotten", async () => {
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    const searches = state.search.mock.calls.length;
    expect(searches).toBeGreaterThan(0);
    forgetTemplateContent();
    expect(state.invalidate).toHaveBeenCalledTimes(1);
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    expect(state.search.mock.calls.length).toBeGreaterThan(searches);
  });

  it("does not cache override searches that hit the match limit", async () => {
    const run = state.search.getMockImplementation()!;
    state.search.mockImplementationOnce(
      async (
        request: number,
        query: { pattern: string; include?: string[] },
        onFile: (file: { path: string }) => void,
      ) => {
        await run(request, query, onFile);
        return summary(true, false);
      },
    );
    const first = await blockTargetsFor("/p/app/templates/base.html", BASE, "title", {
      files: templateFiles,
      root: null,
    });
    expect(first?.direction).toBe("override");
    const searches = state.search.mock.calls.length;
    expect(searches).toBeGreaterThan(0);
    await Promise.resolve();
    await blockTargetsFor("/p/app/templates/base.html", BASE, "title", { files: templateFiles, root: null });
    expect(state.search.mock.calls.length).toBeGreaterThan(searches);
  });

  it("navigates extends/include names and block names", async () => {
    const PAGE = `{% extends "base.html" %}
{% include "shop/nav.html" %}
{% block title %}Page{% endblock %}
`;
    state.files["/p/app/templates/shop/nav.html"] = "nav";
    state.files["/p/app/templates/shop/page.html"] = PAGE;
    const pagePath = "/p/app/templates/shop/page.html";

    const extendsAt = PAGE.indexOf("base.html");
    expect(await djangoTemplateNavigation(pagePath, PAGE, extendsAt)).toEqual({
      from: extendsAt,
      to: extendsAt + "base.html".length,
      targets: [
        {
          path: "/p/app/templates/base.html",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          name: "/p/app/templates/base.html",
        },
      ],
    });

    const includeName = "shop/nav.html";
    const includeFrom = PAGE.indexOf(includeName);
    const includeAt = PAGE.indexOf("nav.html");
    expect(await djangoTemplateNavigation(pagePath, PAGE, includeAt)).toMatchObject({
      from: includeFrom,
      to: includeFrom + includeName.length,
      targets: [{ path: "/p/app/templates/shop/nav.html" }],
    });

    const titleAt = PAGE.indexOf("title");
    expect(await djangoTemplateNavigation(pagePath, PAGE, titleAt)).toMatchObject({
      from: titleAt,
      to: titleAt + "title".length,
      targets: [{ ...nameAt(BASE, "title", 0), path: "/p/app/templates/base.html" }],
    });

    expect(await djangoTemplateNavigation(pagePath, PAGE, PAGE.indexOf("extends") + 2)).toBeNull();

    const baseTitleAt = BASE.indexOf("title");
    expect(await djangoTemplateNavigation("/p/app/templates/base.html", BASE, baseTitleAt)).toMatchObject({
      from: baseTitleAt,
      targets: expect.arrayContaining([
        { ...nameAt(CHILD, "title", 1), path: "/p/app/templates/child.html" },
        { ...nameAt(OTHER, "title", 1), path: "/p/app/templates/other.html" },
      ]),
    });
  });
});

describe("Django template URL names", () => {
  const TEMPLATE_PATH = "/p/shop/templates/shop/product_list.html";
  const SHOP_URLS = "/p/shop/urls.py";
  const API_URLS = "/p/shop/api/urls.py";
  const SITE_URLS = "/p/site/urls.py";
  const SHOP_TEXT = `app_name = "shop"
urlpatterns = [
    path("", views.product_list, name="products"),
    path("<slug:slug>/", views.product_detail, name="product"),
    path("api/", include("shop.api.urls")),
]
`;
  const API_TEXT = `app_name = "api"
urlpatterns = [path("items/", views.items, name="item")]
`;
  const SITE_TEXT = `urlpatterns = [
    path("", include("shop.urls")),
    path("", views.home, name="home"),
]
`;
  const URL_FILES = {
    [SHOP_URLS]: SHOP_TEXT,
    [API_URLS]: API_TEXT,
    [SITE_URLS]: SITE_TEXT,
  };
  const NAMES = ["home", "shop:api:item", "shop:product", "shop:products"];
  const patternTarget = (path: string, text: string, line: number, name: string, targetName = name) => {
    const lineText = text.split("\n")[line]!;
    const col = lineText.indexOf(`"${name}"`) + 1;
    return {
      path,
      range: { start: { line, col }, end: { line, col: col + name.length } },
      name: targetName,
    };
  };
  const complete = async (marked: string) => {
    const pos = marked.indexOf("|");
    const doc = marked.slice(0, pos) + marked.slice(pos + 1);
    const editor = EditorState.create({ doc });
    return djangoTemplateUrlCompletion(new CompletionContext(editor, pos, true));
  };
  const context: EditorDocContext = {
    doc: 1,
    path: TEMPLATE_PATH,
    language: "django-html",
    uiMode: null,
    readOnly: false,
    virtual: false,
  };

  beforeEach(() => {
    state.root = "/p";
    state.files = { ...URL_FILES };
  });

  it("offers the project URL names inside empty and partial quoted names", async () => {
    const empty = await complete("{% url '|' %}");
    const emptyPos = "{% url '' %}".indexOf("''") + 1;
    expect(empty?.from).toBe(emptyPos);
    expect(empty?.to).toBe(emptyPos);
    expect(empty?.validFor instanceof RegExp ? empty.validFor.source : null).toBe("^[\\w:.-]*$");
    expect(empty?.options.map((o) => o.label).sort()).toEqual(NAMES);
    expect(empty?.options.find((o) => o.label === "shop:product")).toMatchObject({
      type: "constant",
      typeText: "shop/urls.py",
      boost: 50,
    });

    const doc = "{% url 'shop:pr' %}";
    const partial = await complete("{% url 'shop:pr|' %}");
    expect(partial?.from).toBe(doc.indexOf("shop:pr"));
    expect(partial?.to).toBe(doc.indexOf("shop:pr") + "shop:pr".length);
    expect(partial?.options.map((o) => o.label).sort()).toEqual(NAMES);
    const start = await complete("{% url '|shop:pr' %}");
    expect(start?.from).toBe(doc.indexOf("shop:pr"));
    expect(start?.to).toBe(doc.indexOf("shop:pr") + "shop:pr".length);
    const closed = "{% url 'shop:product' %}";
    const atEnd = await complete("{% url 'shop:product|' %}");
    expect(atEnd?.from).toBe(closed.indexOf("shop:product"));
    expect(atEnd?.to).toBe(closed.indexOf("shop:product") + "shop:product".length);
    const unclosed = "{% url 'shop:pr";
    const typing = await complete(`${unclosed}|`);
    expect(typing?.from).toBe(unclosed.indexOf("shop:pr"));
    expect(typing?.to).toBe(unclosed.length);
    expect(typing?.options.map((o) => o.label).sort()).toEqual(NAMES);
    const missingQuote = "{% url 'shop:pr %}";
    const beforeEnd = missingQuote.indexOf(" %}");
    const insideTag = await complete(`${missingQuote.slice(0, beforeEnd)}|${missingQuote.slice(beforeEnd)}`);
    expect(insideTag?.from).toBe(missingQuote.indexOf("shop:pr"));
    expect(insideTag?.to).toBe(beforeEnd);
  });

  it("keeps completing whitespace-control tags and tags after a closed tag on the same line", async () => {
    const trimmedDoc = "{%- url 'shop:pr' -%}";
    const trimmed = await complete("{%- url 'shop:pr|' -%}");
    expect(trimmed?.from).toBe(trimmedDoc.indexOf("shop:pr"));
    expect(trimmed?.to).toBe(trimmedDoc.indexOf("shop:pr") + "shop:pr".length);
    expect(trimmed?.options.map((o) => o.label).sort()).toEqual(NAMES);

    const sameLineDoc = "{% load static %}{% url 'shop:pr' %}";
    const sameLine = await complete("{% load static %}{% url 'shop:pr|' %}");
    expect(sameLine?.from).toBe(sameLineDoc.indexOf("shop:pr"));
    expect(sameLine?.to).toBe(sameLineDoc.indexOf("shop:pr") + "shop:pr".length);
    expect(sameLine?.options.map((o) => o.label).sort()).toEqual(NAMES);
  });

  it("does not parse the document when the caret's line has no open url tag", async () => {
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await complete('<div class="shop|/item.html"></div>')).toBeNull();
      expect(await complete("{% include 'shop:pr|' %}")).toBeNull();
      expect(await complete("{% if 'shop:pr|' %}")).toBeNull();
      expect(await complete("{% url 'home' %}|")).toBeNull();
      expect(await complete("{% url 'home' %} shop:pr|")).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("returns nothing for an aborted query without parsing", async () => {
    const doc = "{% url 'shop:pr' %}";
    const ctx = new CompletionContext(EditorState.create({ doc }), doc.indexOf("shop:pr") + 2, true);
    (ctx as unknown as { abortListeners: null }).abortListeners = null;
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await djangoTemplateUrlCompletion(ctx)).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("gates URL argument completion on the url tag head", async () => {
    const argument = (marked: string) => {
      const pos = marked.indexOf("|");
      const doc = marked.slice(0, pos) + marked.slice(pos + 1);
      return djangoTemplateUrlArgumentCompletion(new CompletionContext(EditorState.create({ doc }), pos, true));
    };
    const sameLine = await argument("{% load static %}{% url 'shop:product' | %}");
    expect(sameLine?.options.map((o) => o.label)).toEqual(["slug="]);
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await argument("{% include 'shop:product' | %}")).toBeNull();
      expect(await argument("{% if 'shop:product' | %}")).toBeNull();
      expect(await argument("{% url 'shop:product' %} |")).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("does not fire outside the first quoted argument or in raw blocks", async () => {
    expect(await complete("{% include 'shop:pr|' %}")).toBeNull();
    expect(await complete("{% extends 'shop:pr|' %}")).toBeNull();
    expect(await complete("{% if 'shop:pr|' %}")).toBeNull();
    expect(await complete("{% url view_name| %}")).toBeNull();
    expect(await complete("{% url 'shop:pr' as link| %}")).toBeNull();
    expect(await complete("{% url 'shop:product'| %}")).toBeNull();
    expect(await complete("{% url 'home' %}|")).toBeNull();
    expect(await complete("{% comment %}{% url 'home|' %}{% endcomment %}")).toBeNull();
    expect(await complete('{% verbatim %}{% url "home|" %}{% endverbatim %}')).toBeNull();
    expect(await complete("{# {% url 'home|' %} #}")).toBeNull();
    expect(await complete("{% comment %}{% url 'home|")).toBeNull();
    expect(await complete("{# {% url 'home|")).toBeNull();
    state.files = {};
    forgetUrlNames();
    expect(await complete("{% url '|' %}")).toBeNull();
  });

  it("attaches only to editable Django Template documents", () => {
    const doc = "{% url '' %}";
    const pos = doc.indexOf("''") + 1;
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateUrlCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt("openideaCompletion", pos);
    };
    expect(sources({})).toHaveLength(1);
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
  });

  it("navigates to the path entry for a quoted URL name, namespaces included", async () => {
    const text = "{% url 'shop:product' product.pk as product_url %}";
    const from = text.indexOf("shop:product");
    const match = await djangoTemplateNavigation(TEMPLATE_PATH, text, from + 4);
    expect(match).toEqual({
      from,
      to: from + "shop:product".length,
      targets: [patternTarget(SHOP_URLS, SHOP_TEXT, 3, "product", "shop:product")],
    });
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, from + "shop:product".length)).toEqual(match);
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, from - 1)).toBeNull();
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, from + "shop:product".length + 1)).toBeNull();
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, text.indexOf("product.pk"))).toBeNull();
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, text.indexOf("product_url"))).toBeNull();

    const nested = '{% url "shop:api:item" %}';
    const nestedFrom = nested.indexOf("shop:api:item");
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, nested, nestedFrom + 5)).toEqual({
      from: nestedFrom,
      to: nestedFrom + "shop:api:item".length,
      targets: [patternTarget(API_URLS, API_TEXT, 1, "item", "shop:api:item")],
    });
  });

  it("returns every matching path entry when a URL name is defined more than once", async () => {
    const LEGACY = `app_name = "shop"
urlpatterns = [path("old/", views.old_detail, name="product")]
`;
    state.files["/p/legacy/urls.py"] = LEGACY;
    const text = "{% url 'shop:product' %}";
    const match = await djangoTemplateNavigation(TEMPLATE_PATH, text, text.indexOf("shop:product") + 2);
    expect(match?.from).toBe(text.indexOf("shop:product"));
    expect(match?.to).toBe(text.indexOf("shop:product") + "shop:product".length);
    expect(match?.targets).toHaveLength(2);
    expect(match?.targets).toEqual(
      expect.arrayContaining([
        patternTarget(SHOP_URLS, SHOP_TEXT, 3, "product", "shop:product"),
        patternTarget("/p/legacy/urls.py", LEGACY, 1, "product", "shop:product"),
      ]),
    );
  });

  it("returns null for unknown, empty or dynamic names and when the index fails", async () => {
    const missing = "{% url 'shop:missing' %}";
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, missing, missing.indexOf("missing"))).toBeNull();
    const empty = "{% url '' %}";
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, empty, empty.indexOf("''") + 1)).toBeNull();
    const dynamic = "{% url view_name %}";
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, dynamic, dynamic.indexOf("view_name") + 2)).toBeNull();
    const text = "{% url 'shop:product' %}";
    state.files = {};
    forgetUrlNames();
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, text.indexOf("shop:product") + 2)).toBeNull();
    state.findFilesNamed.mockRejectedValueOnce(new Error("index unavailable"));
    forgetUrlNames();
    expect(await djangoTemplateNavigation(TEMPLATE_PATH, text, text.indexOf("shop:product") + 2)).toBeNull();
  });
});

describe("Django template name completion", () => {
  const TEMPLATE_PATH = "/p/templates/page.html";
  const FILES = {
    "/p/templates/base.html": "base",
    "/p/templates/shop/item.html": "item",
    "/p/templates/page.html": "page",
    "/p/shop/templates/shop/detail.html": "detail",
    "/p/blog/templates/base.html": "app base",
    "/p/.venv/lib/python3.13/site-packages/django/templates/venv.html": "venv",
  };
  const NAMES = ["base.html", "shop/detail.html", "shop/item.html"];
  const complete = async (marked: string, path = TEMPLATE_PATH) => {
    const pos = marked.indexOf("|");
    const doc = marked.slice(0, pos) + marked.slice(pos + 1);
    const editor = EditorState.create({ doc });
    return djangoTemplateNameCompletion(path)(new CompletionContext(editor, pos, true));
  };
  const labels = (result: Awaited<ReturnType<typeof complete>>) => result?.options.map((o) => o.label);
  const context: EditorDocContext = {
    doc: 1,
    path: TEMPLATE_PATH,
    language: "django-html",
    uiMode: null,
    readOnly: false,
    virtual: false,
  };

  beforeEach(() => {
    state.root = "/p";
    state.files = { ...FILES };
  });

  it("offers project and app template names inside empty, partial, closed and unclosed quotes", async () => {
    const empty = await complete('{% extends "|" %}');
    const emptyPos = '{% extends "" %}'.indexOf('""') + 1;
    expect(empty?.from).toBe(emptyPos);
    expect(empty?.to).toBe(emptyPos);
    expect(empty?.validFor).toEqual(/^[^"'\n]*$/);
    expect(empty?.options).toEqual(NAMES.map((label) => ({ label, type: "file", boost: 50 })));

    const single = await complete("{% include '|' %}");
    const singlePos = "{% include '' %}".indexOf("''") + 1;
    expect(single?.from).toBe(singlePos);
    expect(single?.to).toBe(singlePos);
    expect(labels(single)).toEqual(NAMES);

    const doc = '{% extends "shop/it" %}';
    const from = doc.indexOf("shop/it");
    const partial = await complete('{% extends "shop/it|" %}');
    expect(partial?.from).toBe(from);
    expect(partial?.to).toBe(from + "shop/it".length);
    expect(labels(partial)).toEqual(NAMES);

    const closedDoc = '{% extends "shop/item.html" %}';
    const nameFrom = closedDoc.indexOf("shop/item.html");
    const nameTo = nameFrom + "shop/item.html".length;
    const mid = await complete('{% extends "shop|/item.html" %}');
    expect(mid?.from).toBe(nameFrom);
    expect(mid?.to).toBe(nameTo);
    expect(labels(mid)).toEqual(NAMES);
    const start = await complete('{% extends "|shop/item.html" %}');
    expect(start?.from).toBe(nameFrom);
    expect(start?.to).toBe(nameTo);
    const end = await complete('{% include "shop/item.html|" %}');
    expect(end?.from).toBe(nameFrom);
    expect(end?.to).toBe(nameTo);

    const unclosed = '{% extends "shop/item';
    const typing = await complete(`${unclosed}|`);
    expect(typing?.from).toBe(unclosed.indexOf("shop/item"));
    expect(typing?.to).toBe(unclosed.length);
    expect(labels(typing)).toEqual(NAMES);

    const unclosedSingle = "{% include 'shop/item";
    const singleTyping = await complete(`${unclosedSingle}|`);
    expect(singleTyping?.from).toBe(unclosedSingle.indexOf("shop/item"));
    expect(singleTyping?.to).toBe(unclosedSingle.length);

    const missingQuote = '{% extends "shop/item %}';
    const beforeEnd = missingQuote.indexOf(" %}");
    const insideTag = await complete(`${missingQuote.slice(0, beforeEnd)}|${missingQuote.slice(beforeEnd)}`);
    expect(insideTag?.from).toBe(missingQuote.indexOf("shop/item"));
    expect(insideTag?.to).toBe(beforeEnd);
    expect(labels(insideTag)).toEqual(NAMES);
  });

  it("keeps completing whitespace-control tags and tags after a closed tag on the same line", async () => {
    const trimmedDoc = '{%- extends "base.html" -%}';
    const trimmed = await complete('{%- extends "base|.html" -%}');
    expect(trimmed?.from).toBe(trimmedDoc.indexOf("base.html"));
    expect(trimmed?.to).toBe(trimmedDoc.indexOf("base.html") + "base.html".length);
    expect(labels(trimmed)).toEqual(NAMES);

    const includeDoc = "{%- include 'shop/item.html' -%}";
    const include = await complete("{%- include 'shop/it|em.html' -%}");
    expect(include?.from).toBe(includeDoc.indexOf("shop/item.html"));
    expect(include?.to).toBe(includeDoc.indexOf("shop/item.html") + "shop/item.html".length);
    expect(labels(include)).toEqual(NAMES);

    const sameLineDoc = '{% load static %}{% include "shop/item.html" %}';
    const sameLine = await complete('{% load static %}{% include "shop/it|em.html" %}');
    expect(sameLine?.from).toBe(sameLineDoc.indexOf("shop/item.html"));
    expect(sameLine?.to).toBe(sameLineDoc.indexOf("shop/item.html") + "shop/item.html".length);
    expect(labels(sameLine)).toEqual(NAMES);
  });

  it("does not parse the document when the caret's line has no open extends or include tag", async () => {
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await complete("{% url 'base|' %}")).toBeNull();
      expect(await complete("{% if 'base|' %}")).toBeNull();
      expect(await complete('{% extends "base.html" %}|')).toBeNull();
      expect(await complete('{% extends "base.html" %} base|')).toBeNull();
      expect(await complete('<div class="shop|/item.html"></div>')).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("returns nothing for an aborted query without parsing", async () => {
    const doc = '{% extends "base.html" %}';
    const ctx = new CompletionContext(EditorState.create({ doc }), doc.indexOf("base.html") + 2, true);
    (ctx as unknown as { abortListeners: null }).abortListeners = null;
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await djangoTemplateNameCompletion(TEMPLATE_PATH)(ctx)).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("completes only the first quoted argument and the first extends tag", async () => {
    const argsDoc = '{% include "shop/item.html" with title="shop/detail.html" only %}';
    const argsFrom = argsDoc.indexOf("shop/item.html");
    const inFirst = await complete('{% include "shop/it|em.html" with title="shop/detail.html" only %}');
    expect(inFirst?.from).toBe(argsFrom);
    expect(inFirst?.to).toBe(argsFrom + "shop/item.html".length);
    expect(labels(inFirst)).toEqual(NAMES);

    const onlyDoc = "{% include 'shop/item' only %}";
    const onlyFrom = onlyDoc.indexOf("shop/item");
    const only = await complete("{% include 'shop/item|' only %}");
    expect(only?.from).toBe(onlyFrom);
    expect(only?.to).toBe(onlyFrom + "shop/item".length);

    const extendsDoc = '{% extends "base.html" with title="x" only %}';
    const extendsFrom = extendsDoc.indexOf("base.html");
    const withArgs = await complete('{% extends "base|.html" with title="x" only %}');
    expect(withArgs?.from).toBe(extendsFrom);
    expect(withArgs?.to).toBe(extendsFrom + "base.html".length);
    expect(labels(withArgs)).toEqual(NAMES);

    const mixedDoc = '{% extends "base.html" %}\n{% include "shop/" %}';
    const mixed = await complete('{% extends "base.html" %}\n{% include "shop/|" %}');
    expect(mixed?.from).toBe(mixedDoc.indexOf("shop/"));
    expect(mixed?.to).toBe(mixedDoc.indexOf("shop/") + "shop/".length);

    expect(await complete('{% include "base.html" with title="shop|/item.html" %}')).toBeNull();
    expect(await complete('{% extends "base.html" with shop|="x" %}')).toBeNull();
    expect(await complete('{% include "base.html" only| %}')).toBeNull();

    expect(await complete('{% extends "base.html" %}\n{% extends "shop/|" %}')).toBeNull();
    expect(await complete('{% extends base %}\n{% extends "shop/|" %}')).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{% extends "shop/|')).toBeNull();
  });

  it("dedupes and sorts names, leaving out the current template and installed packages", async () => {
    const result = await complete('{% include "|" %}');
    expect(labels(result)).toEqual(NAMES);
    expect(result?.options).toEqual(NAMES.map((label) => ({ label, type: "file", boost: 50 })));
    expect(labels(result)).not.toContain("page.html");
    expect(labels(result)).not.toContain("venv.html");

    const elsewhere = await complete('{% include "|" %}', "/p/other/page.html");
    expect(labels(elsewhere)).toEqual(["base.html", "page.html", "shop/detail.html", "shop/item.html"]);
  });

  it("does not fire outside extends/include names, in raw blocks or for invalid names", async () => {
    expect(await complete("{% url 'base|' %}")).toBeNull();
    expect(await complete("{% url '|' %}")).toBeNull();
    expect(await complete("{% if 'base|' %}")).toBeNull();
    expect(await complete("{% include base| %}")).toBeNull();
    expect(await complete('{% extends "base.html"| %}')).toBeNull();
    expect(await complete('{% include "base.html"| %}')).toBeNull();
    expect(await complete('{% exten|ds "base.html" %}')).toBeNull();
    expect(await complete('{% extends| "base.html" %}')).toBeNull();
    expect(await complete('<div class="shop|/item.html"></div>')).toBeNull();
    expect(await complete('{% include "base.html" %}\n<div class="shop|/item.html"></div>')).toBeNull();
    expect(await complete('{% comment %}{% include "base|" %}{% endcomment %}')).toBeNull();
    expect(await complete('{% verbatim %}{% extends "base|" %}{% endverbatim %}')).toBeNull();
    expect(await complete("{# {% include 'base|' %} #}")).toBeNull();
    expect(await complete('{% comment %}{% include "base|')).toBeNull();
    expect(await complete("{# {% include 'base|")).toBeNull();
    expect(await complete('{% extends "../|secret.html" %}')).toBeNull();
    expect(await complete('{% extends "/|abs.html" %}')).toBeNull();
    expect(await complete('{% extends "C:|/secret.html" %}')).toBeNull();
    expect(await complete('{% extends "shop/../|secret.html" %}')).toBeNull();
    expect(await complete('{% extends "shop\\|item.html" %}')).toBeNull();
  });

  it("attaches only to editable Django Template documents", () => {
    const doc = '{% extends "base.html" %}';
    const pos = doc.indexOf("base.html");
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateNameCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt("openideaCompletion", pos);
    };
    expect(sources({})).toHaveLength(1);
    expect(typeof sources({})[0]).toBe("function");
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
  });

  it("returns null when the project has no templates", async () => {
    state.files = {};
    forgetTemplates();
    expect(await complete('{% extends "|" %}')).toBeNull();
  });
});
