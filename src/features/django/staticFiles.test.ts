import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState, Text } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";

const state = vi.hoisted(() => ({
  root: null as string | null,
  files: {} as Record<string, string>,
  invalidate: vi.fn(),
  findFiles: vi.fn(),
  findFilesNamed: vi.fn(),
  fsReadDir: vi.fn(),
  fsReadText: vi.fn(),
}));

vi.mock("@/editor/api", () => ({
  editorsFor: vi.fn(() => []),
  openEditorPaths: vi.fn(() => []),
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
    fsReadDir: state.fsReadDir,
    fsReadText: state.fsReadText,
  },
}));

import {
  djangoStaticCompletion,
  djangoStaticCompletionExtension,
  djangoStaticNavigation,
  forgetStaticFiles,
  isStaticFilesChange,
  staticRefs,
} from "./staticFiles";
import { templateTree } from "./templateSnapshot";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

const SETTINGS = `from pathlib import Path
BASE_DIR = Path(__file__).resolve().parent.parent
STATICFILES_DIRS = [BASE_DIR / "assets", os.path.join(BASE_DIR, "vendor", "themes")]
`;
const BASE_FILES: Record<string, string> = {
  "/p/manage.py": "",
  "/p/mysite/__init__.py": "",
  "/p/mysite/settings.py": SETTINGS,
  "/p/shop/static/img/a.png": "png",
  "/p/shop/static/img/sub/b.svg": "<svg/>",
  "/p/shop/static/css/site.css": "body {}",
  "/p/assets/fonts/font.woff2": "woff",
  "/p/assets/img/a.png": "shared",
  "/p/vendor/themes/dark.css": "body {}",
};

const staticFindFiles = async () =>
  ok(
    Object.keys(state.files)
      .filter((path) => path.includes("/static/"))
      .map((path) => ({ path, relPath: path, score: 0, indices: [] })),
  );

beforeEach(() => {
  forgetStaticFiles();
  state.invalidate.mockReset();
  state.root = "/p";
  state.files = { ...BASE_FILES };
  state.findFiles.mockReset().mockImplementation(staticFindFiles);
  state.findFilesNamed
    .mockReset()
    .mockImplementation(async (name: string) =>
      ok(Object.keys(state.files).filter((path) => path.endsWith(`/${name}`))),
    );
  state.fsReadDir.mockReset().mockImplementation(async (dir: string) => {
    const prefix = `${dir}/`;
    const below = Object.keys(state.files).filter((path) => path.startsWith(prefix));
    const names = new Set(below.map((path) => path.slice(prefix.length).split("/")[0]!));
    return ok(
      [...names].map((name) => ({
        name,
        path: `${dir}/${name}`,
        kind: state.files[`${dir}/${name}`] === undefined ? ("dir" as const) : ("file" as const),
        ignored: false,
        excluded: false,
      })),
    );
  });
  state.fsReadText.mockReset().mockImplementation(async (path: string) => {
    if (state.files[path] === undefined) return Promise.resolve({ status: "error" as const, error: "missing" });
    return ok(state.files[path]);
  });
});

const complete = async (marked: string) => {
  const pos = marked.indexOf("|");
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const editor = EditorState.create({ doc });
  return djangoStaticCompletion(new CompletionContext(editor, pos, true));
};

const context: EditorDocContext = {
  doc: 1,
  path: "/p/shop/templates/shop/page.html",
  language: "django-html",
  uiMode: null,
  readOnly: false,
  virtual: false,
};

describe("staticRefs", () => {
  it("gives the same references with a pre-parsed tree", () => {
    const text = `{% static 'img/a.png' %}\n{# {% static 'ignored.png' %} #}\n{% static "css/site.css" as sheet %}`;
    const doc = EditorState.create({ doc: text }).doc;
    expect(staticRefs(text, templateTree(doc))).toEqual(staticRefs(text));
  });
});

describe("Django static path completion", () => {
  it("offers the static roots' top-level entries inside empty quotes", async () => {
    const result = await complete("{% static '|' %}");
    const doc = "{% static '' %}";
    const pos = doc.indexOf("''") + 1;
    expect(result?.from).toBe(pos);
    expect(result?.to).toBe(pos);
    expect(result?.options.map((option) => option.label)).toEqual(["css/", "fonts/", "img/", "dark.css"]);
    expect(result?.options.find((option) => option.label === "css/")).toMatchObject({ type: "folder", boost: 50 });
    expect(result?.options.find((option) => option.label === "dark.css")).toMatchObject({ type: "file", boost: 50 });
    // Typing letters keeps the fetched entries; typing `/` re-queries for the directory.
    expect(result?.validFor instanceof RegExp ? result.validFor.test("img") : false).toBe(true);
    expect(result?.validFor instanceof RegExp ? result.validFor.test("img/") : true).toBe(false);
    expect(result?.validFor instanceof RegExp ? result.validFor.test("img/a") : true).toBe(false);
  });

  it("lists files and directories under a typed prefix, including directories first", async () => {
    const nested = await complete("{% static 'img/a|' %}");
    const doc = "{% static 'img/a' %}";
    expect(nested?.from).toBe(doc.indexOf("img/a"));
    expect(nested?.to).toBe(doc.indexOf("img/a") + "img/a".length);
    expect(nested?.options.map((option) => option.label)).toEqual(["img/a.png"]);

    const directories = await complete("{% static 'img/|' %}");
    expect(directories?.options.map((option) => option.label)).toEqual(["img/sub/", "img/a.png"]);

    const css = await complete("{% static 'css/si|' %}");
    expect(css?.options.map((option) => option.label)).toEqual(["css/site.css"]);
  });

  it("supports double quotes, `as var` aliases and tags still being typed", async () => {
    const double = await complete('{% static "img/sub/b|" %}');
    expect(double?.options.map((option) => option.label)).toEqual(["img/sub/b.svg"]);

    const alias = await complete("{% static 'img/a|' as logo %}");
    expect(alias?.options.map((option) => option.label)).toEqual(["img/a.png"]);
    expect(await complete("{% static 'img/a.png' as lo|go %}")).toBeNull();

    const unclosed = await complete("{% static 'img/a|");
    expect(unclosed?.options.map((option) => option.label)).toEqual(["img/a.png"]);

    const missingQuote = "{% static 'img/a %}";
    const beforeEnd = missingQuote.indexOf(" %}");
    const inside = await complete(`${missingQuote.slice(0, beforeEnd)}|${missingQuote.slice(beforeEnd)}`);
    expect(inside?.from).toBe(missingQuote.indexOf("img/a"));
    expect(inside?.to).toBe(beforeEnd);
    expect(inside?.options.map((option) => option.label)).toEqual(["img/a.png"]);
  });

  it("reads literal, BASE_DIR / and os.path.join STATICFILES_DIRS entries", async () => {
    state.files = {
      "/p/manage.py": "",
      "/p/mysite/settings.py": `STATICFILES_DIRS = ["/shared/www", "relative/media"]\n`,
      "/shared/www/logo.png": "png",
      "/p/relative/media/icon.svg": "svg",
    };
    state.findFiles.mockImplementation(async () => ok([]));
    const literal = await complete("{% static '|' %}");
    expect(literal?.options.map((option) => option.label)).toEqual(["icon.svg", "logo.png"]);

    forgetStaticFiles();
    state.files = {
      "/p/manage.py": "",
      "/p/mysite/settings.py": `STATICFILES_DIRS = [BASE_DIR / "static"]\n`,
      "/p/static/app.css": "body {}",
    };
    const baseDir = await complete("{% static '|' %}");
    expect(baseDir?.options.map((option) => option.label)).toEqual(["app.css"]);

    forgetStaticFiles();
    state.files = {
      "/p/mysite/__init__.py": "",
      "/p/mysite/settings/__init__.py": "",
      "/p/mysite/settings/base.py": `STATICFILES_DIRS = [os.path.join(BASE_DIR, "web", "assets")]\n`,
      "/p/web/assets/theme.css": "body {}",
    };
    const packageSettings = await complete("{% static '|' %}");
    expect(packageSettings?.options.map((option) => option.label)).toEqual(["theme.css"]);
  });

  it("discovers app static folders and skips installed copies and STATIC_ROOT", async () => {
    state.files = {
      "/p/shop/static/img/a.png": "png",
      "/p/blog/static/css/b.css": "body {}",
      "/p/node_modules/pkg/static/x.js": "js",
      "/p/.venv/lib/static/y.py": "py",
    };
    const app = await complete("{% static '|' %}");
    expect(app?.options.map((option) => option.label)).toEqual(["css/", "img/"]);
    expect((await complete("{% static 'img/a|' %}"))?.options.map((option) => option.label)).toEqual(["img/a.png"]);

    forgetStaticFiles();
    state.files = {
      "/p/manage.py": "",
      "/p/mysite/settings.py": `STATIC_ROOT = BASE_DIR / "static"\nSTATICFILES_DIRS = []\n`,
      "/p/static/out.css": "body {}",
    };
    expect(await complete("{% static '|' %}")).toBeNull();
  });

  it("silently skips dynamic STATICFILES_DIRS and STATIC_ROOT entries", async () => {
    state.files = {
      "/p/manage.py": "",
      "/p/mysite/settings.py": [
        'STATICFILES_DIRS = [dynamic_dir(), BASE_DIR / env_name, "/shared/www"]',
        "STATIC_ROOT = dynamic_root()",
        "",
      ].join("\n"),
      "/shared/www/ok.css": "body {}",
    };
    state.findFiles.mockImplementation(async () => ok([]));
    const result = await complete("{% static '|' %}");
    expect(result?.options.map((option) => option.label)).toEqual(["ok.css"]);
  });

  it("does not fire outside static tags, in raw blocks or on variable arguments", async () => {
    expect(await complete("{% include 'img/a|' %}")).toBeNull();
    expect(await complete("{% url 'img/a|' %}")).toBeNull();
    expect(await complete("{% static_path 'img/a|' %}")).toBeNull();
    expect(await complete("{% static variant| %}")).toBeNull();
    expect(await complete("{% static 'img/a.png' %}|")).toBeNull();
    expect(await complete("{% comment %}{% static 'img/a|' %}{% endcomment %}")).toBeNull();
    expect(await complete('{% verbatim %}{% static "img/a|" %}{% endverbatim %}')).toBeNull();
    expect(await complete("{# {% static 'img/a|' %} #}")).toBeNull();
    expect(await complete("{% comment %}{% static 'img/a|")).toBeNull();
  });

  it("does not copy or parse the document when the caret's line has no open static tag", async () => {
    const toString = vi.spyOn(Text.prototype, "toString");
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      expect(await complete("<div>{% block content %}\n<p>hel|lo</p>{% endblock %}</div>")).toBeNull();
      expect(await complete("{% static 'img/a.png' %}\n<p>hel|lo</p>")).toBeNull();
      expect(await complete("{% static 'img/a.png' %} |")).toBeNull();
      expect(await complete("{% static 'img/a.png' %} {% block | %}")).toBeNull();
      expect(await complete("{% include 'img/a|' %}")).toBeNull();
      expect(await complete("{% static_path 'img/a|' %}")).toBeNull();
      expect(toString).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      toString.mockRestore();
      parse.mockRestore();
    }
  });

  it("returns null without copying the document for an aborted query", async () => {
    const doc = "{% static 'img/a' %}";
    const pos = doc.indexOf("img/a") + 3;
    const ctx = new CompletionContext(EditorState.create({ doc }), pos, true);
    (ctx as unknown as { abortListeners: null }).abortListeners = null;
    const toString = vi.spyOn(Text.prototype, "toString");
    try {
      expect(await djangoStaticCompletion(ctx)).toBeNull();
      expect(toString).not.toHaveBeenCalled();
    } finally {
      toString.mockRestore();
    }
  });

  it("completes an unclosed static tag inside the document", async () => {
    const unclosed = "{% static 'img/a";
    const result = await complete(`${unclosed}|\n<p>after</p>`);
    expect(result?.from).toBe(unclosed.indexOf("img/a"));
    expect(result?.to).toBe(unclosed.length);
    expect(result?.options.map((option) => option.label)).toEqual(["img/a.png"]);
  });

  it("finds the tag after a closed tag on the same line and follows single-line TagEnd", async () => {
    const doc = "{% load static %}{% static 'img/a' %}";
    const sameLine = await complete("{% load static %}{% static 'img/a|' %}");
    expect(sameLine?.from).toBe(doc.indexOf("img/a"));
    expect(sameLine?.to).toBe(doc.indexOf("img/a") + "img/a".length);
    expect(sameLine?.options.map((option) => option.label)).toEqual(["img/a.png"]);

    // A TagEnd on a later line is still the same tag; the gate only sees the caret's line prefix.
    const laterEnd = await complete("{% static 'img/a|'\n%}");
    expect(laterEnd?.options.map((option) => option.label)).toEqual(["img/a.png"]);

    // Django's lexer matches tags on one line only, so a tag opened on an earlier line is not one.
    expect(await complete("{% static\n'img/a|' %}")).toBeNull();
    expect(await complete("{%\nstatic 'img/a|' %}")).toBeNull();
  });

  it("attaches only to editable Django Template documents", () => {
    const doc = "{% static '' %}";
    const pos = doc.indexOf("''") + 1;
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoStaticCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt("openideaCompletion", pos);
    };
    expect(sources({})).toHaveLength(1);
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
  });
});

describe("Django static path navigation", () => {
  it("returns the resolved static files in every matching root, deterministically", async () => {
    const text = '{% static "img/a.png" %}';
    const from = text.indexOf("img/a.png");
    const match = await djangoStaticNavigation(text, from + 3);
    expect(match).toEqual({
      from,
      to: from + "img/a.png".length,
      targets: [
        {
          path: "/p/assets/img/a.png",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          name: "/p/assets/img/a.png",
        },
        {
          path: "/p/shop/static/img/a.png",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          name: "/p/shop/static/img/a.png",
        },
      ],
    });

    const css = "{% static 'css/site.css' as sheet %}";
    const cssFrom = css.indexOf("css/site.css");
    expect(await djangoStaticNavigation(css, cssFrom + 4)).toEqual({
      from: cssFrom,
      to: cssFrom + "css/site.css".length,
      targets: [
        {
          path: "/p/shop/static/css/site.css",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
          name: "/p/shop/static/css/site.css",
        },
      ],
    });
    expect(await djangoStaticNavigation(css, css.indexOf("sheet") + 1)).toBeNull();
  });

  it("returns null for missing, dynamic, non-static or commented paths", async () => {
    const missing = "{% static 'img/none.png' %}";
    expect(await djangoStaticNavigation(missing, missing.indexOf("img/none.png") + 1)).toBeNull();
    const empty = "{% static '' %}";
    expect(await djangoStaticNavigation(empty, empty.indexOf("''") + 1)).toBeNull();
    const dynamic = "{% static path %}";
    expect(await djangoStaticNavigation(dynamic, dynamic.indexOf("path") + 1)).toBeNull();
    const include = '{% include "img/a.png" %}';
    expect(await djangoStaticNavigation(include, include.indexOf("img/a.png") + 1)).toBeNull();
    const comment = '{% comment %}{% static "img/a.png" %}{% endcomment %}';
    expect(await djangoStaticNavigation(comment, comment.indexOf("img/a.png") + 1)).toBeNull();
    const verbatim = '{% verbatim %}{% static "img/a.png" %}{% endverbatim %}';
    expect(await djangoStaticNavigation(verbatim, verbatim.indexOf("img/a.png") + 1)).toBeNull();
    const lineComment = '{# {% static "img/a.png" %} #}';
    expect(await djangoStaticNavigation(lineComment, lineComment.indexOf("img/a.png") + 1)).toBeNull();
    const escape = "{% static '../secrets.txt' %}";
    expect(await djangoStaticNavigation(escape, escape.indexOf("../secrets.txt") + 1)).toBeNull();
  });
});

describe("Django static file cache and invalidation", () => {
  it("caches static roots per project root and forgets them on invalidation", async () => {
    state.files = { "/p/shop/static/a.css": "a" };
    expect((await complete("{% static '|' %}"))?.options.map((option) => option.label)).toEqual(["a.css"]);
    await complete("{% static '|' %}");
    expect(state.findFiles).toHaveBeenCalledTimes(1);

    state.files["/p/blog/static/b.css"] = "b";
    expect((await complete("{% static '|' %}"))?.options.map((option) => option.label)).toEqual(["a.css"]);

    forgetStaticFiles();
    expect(state.invalidate).toHaveBeenCalledTimes(1);
    expect((await complete("{% static '|' %}"))?.options.map((option) => option.label)).toEqual(["a.css", "b.css"]);
    expect(state.findFiles).toHaveBeenCalledTimes(2);

    forgetStaticFiles();
    expect(state.invalidate).toHaveBeenCalledTimes(2);
  });

  it("does not invalidate navigation after forgetting before any data was read", () => {
    forgetStaticFiles();
    expect(state.invalidate).not.toHaveBeenCalled();
  });

  it("keeps a separate cache per project root", async () => {
    state.files = { "/p/shop/static/a.css": "a" };
    expect((await complete("{% static '|' %}"))?.options.map((option) => option.label)).toEqual(["a.css"]);
    state.root = "/q";
    state.files = { "/q/app/static/b.css": "b" };
    expect((await complete("{% static '|' %}"))?.options.map((option) => option.label)).toEqual(["b.css"]);
    expect(state.findFiles).toHaveBeenCalledTimes(2);
  });

  it("recognizes the file changes that can change static roots", async () => {
    await complete("{% static '|' %}");
    expect(isStaticFilesChange("/p/shop/static/img/a.png")).toBe(true);
    expect(isStaticFilesChange("/p/shop/static")).toBe(true);
    expect(isStaticFilesChange("/p/assets/img/new.png")).toBe(true);
    expect(isStaticFilesChange("/p/mysite/settings.py")).toBe(true);
    expect(isStaticFilesChange("/p/mysite/settings/base.py")).toBe(true);
    expect(isStaticFilesChange("/p/shop/views.py")).toBe(false);
    expect(isStaticFilesChange("/p/node_modules/pkg/static/a.js")).toBe(false);
  });
});
