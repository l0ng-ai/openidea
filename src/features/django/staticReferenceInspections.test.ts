import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { forgetStaticFiles } from "./staticFiles";
import {
  staticReferenceCandidates,
  staticReferenceInspectionExtension,
  unresolvedStaticReferences,
} from "./staticReferenceInspections";

const PATH = "/p/app/templates/shop/list.html";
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

describe("unresolvedStaticReferences", () => {
  const roots = ["/p/shop/static", "/p/assets"];
  const exists = (paths: readonly string[]) => (path: string) => Promise.resolve(paths.includes(path));

  it("reports quoted static paths that no root holds, in source order", async () => {
    const text = [
      "{% static 'css/missing.css' %}",
      '{% static "img/a.png" %}',
      "{% static 'dark.css' as sheet %}",
      '{% static "css/other.css" %}',
    ].join("\n");
    const found = await unresolvedStaticReferences(
      text,
      roots,
      exists(["/p/shop/static/img/a.png", "/p/assets/dark.css"]),
      exists(["/p/shop/static/css"]),
    );
    const first = text.indexOf("css/missing.css");
    const second = text.indexOf("css/other.css");
    expect(found).toEqual([
      { name: "css/missing.css", from: first, to: first + "css/missing.css".length },
      { name: "css/other.css", from: second, to: second + "css/other.css".length },
    ]);
  });

  it("leaves paths alone in folders the project doesn't have", async () => {
    const text = "{% static 'admin/css/base.css' %}{% static 'missing.png' %}{% static 'img/missing.png' %}";
    const found = await unresolvedStaticReferences(text, roots, exists([]), exists(["/p/assets/img"]));
    expect(found.map((ref) => ref.name)).toEqual(["missing.png", "img/missing.png"]);
  });

  it("reports nothing when there are no static roots", async () => {
    const check = vi.fn(async () => false);
    expect(await unresolvedStaticReferences("{% static 'css/missing.css' %}", [], check)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it.each([
    ["an unquoted variable", "{% static path %}"],
    ["a filtered variable", "{% static path|default:'x.css' %}"],
    ["another tag", "{% include 'css/missing.css' %}"],
    ["a line comment", "{# {% static 'css/missing.css' %} #}"],
    ["a comment block", "{% comment %}{% static 'css/missing.css' %}{% endcomment %}"],
    ["a verbatim block", '{% verbatim %}{% static "css/missing.css" %}{% endverbatim %}'],
    ["an external URL", "{% static 'https://cdn.example.com/a.css' %}"],
    ["a data URL", "{% static 'data:text/css,body{}' %}"],
    ["a protocol-relative URL", "{% static '//cdn.example.com/a.css' %}"],
    ["a leading slash", "{% static '/css/missing.css' %}"],
    ["a parent segment", "{% static '../missing.css' %}"],
    ["a nested parent segment", "{% static 'css/../missing.css' %}"],
    ["a trailing slash", "{% static 'css/' %}"],
    ["an empty name", "{% static '' %}"],
    ["a Windows drive path", "{% static 'C:/missing.css' %}"],
    ["a control character", "{% static 'css/a\u0001b.css' %}"],
    ["a newline", "{% static 'css/a\nb.css' %}"],
    ["a name with a template opener", "{% static 'css/{{ x }}.css' %}"],
    ["a name with a tag opener", "{% static 'css/{% x %}.css' %}"],
    ["a name with a tag closer", "{% static 'css/a%}b.css' %}"],
    ["an unclosed quote", "{% static 'css/missing.css %}"],
    ["an unclosed string", "{% static 'css/missing.css"],
  ])("skips %s", async (_label, text) => {
    const check = vi.fn(async () => false);
    expect(await unresolvedStaticReferences(text, roots, check)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it("lists only complete quoted static paths in source order", () => {
    const text = `{% static 'a.png' %}{% static "b.png" %}{% static c %}{% static 'd.png %}`;
    expect(staticReferenceCandidates(text).map(({ name, quote, from }) => ({ name, quote, from }))).toEqual([
      { name: "a.png", quote: "'", from: text.indexOf("a.png") },
      { name: "b.png", quote: '"', from: text.indexOf("b.png") },
    ]);
  });
});

const findFiles = vi.spyOn(commands, "findFiles");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const fsReadDir = vi.spyOn(commands, "fsReadDir");
const fsReadText = vi.spyOn(commands, "fsReadText");
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

let files: Record<string, string> = {};
const views: EditorView[] = [];

beforeEach(() => {
  forgetStaticFiles();
  files = { ...BASE_FILES };
  findFiles.mockReset().mockImplementation(() =>
    ok(
      Object.keys(files)
        .filter((path) => path.includes("/static/"))
        .map((path) => ({ path, relPath: path, score: 0, indices: [] })),
    ),
  );
  findFilesNamed
    .mockReset()
    .mockImplementation(async (name: string) => ok(Object.keys(files).filter((path) => path.endsWith(`/${name}`))));
  fsReadDir.mockReset().mockImplementation(async (dir: string) => {
    const prefix = `${dir}/`;
    const below = Object.keys(files).filter((path) => path.startsWith(prefix));
    const names = new Set(below.map((path) => path.slice(prefix.length).split("/")[0]!));
    return ok(
      [...names].map((name) => {
        const path = `${dir}/${name}`;
        const kind = files[path] === undefined ? ("dir" as const) : ("file" as const);
        return { name, path, kind, size: 0, mtimeMs: null, ignored: false, excluded: false, hidden: false };
      }),
    );
  });
  fsReadText.mockReset().mockImplementation(async (path: string) => {
    const text = files[path];
    if (text === undefined)
      return Promise.resolve({ status: "error" as const, error: { kind: "unknown", message: "missing" } as never });
    return ok(text);
  });
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  forgetStaticFiles();
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string) {
  const ctx: EditorDocContext = {
    path: PATH,
    language: "django-html",
    doc: 1,
    readOnly: false,
    virtual: false,
    large: false,
  } as EditorDocContext;
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [staticReferenceInspectionExtension(ctx)] }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the static reference inspection in the editor", () => {
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count));

  it("warns about a quoted static path missing from every static root", async () => {
    const doc = `{% static 'img/a.png' %}\n{% static 'fonts/font.woff2' %}\n{% static 'css/missing.css' %}`;
    mount(doc);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        code: null,
        message: "Unresolved static reference 'css/missing.css'",
        range: { start: { line: 2, col: 11 }, end: { line: 2, col: 11 + "css/missing.css".length } },
      },
    ]);
  });

  it("reports nothing while the static roots are empty, then checks again when the index is ready", async () => {
    files = { "/p/app/templates/shop/list.html": "" };
    mount(`{% static 'css/missing.css' %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    files = { ...BASE_FILES };
    emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1, symbols: 0 });
    await reported();
  });

  it("rechecks when a static file is created or removed", async () => {
    mount(`{% static 'css/missing.css' %}`);
    await reported();
    files["/p/shop/static/css/missing.css"] = "body {}";
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/shop/static/css/missing.css"], modified: [], removed: [] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    delete files["/p/shop/static/css/missing.css"];
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/shop/static/css/missing.css"] });
    await reported();
  });

  it("rechecks when STATICFILES_DIRS changes", async () => {
    mount(`{% static 'theme.css' %}`);
    await reported();
    files["/p/static-dark/theme.css"] = "body {}";
    files["/p/mysite/settings.py"] = `STATICFILES_DIRS = [BASE_DIR / "static-dark"]\n`;
    emitLocalIdeEvent({
      type: "fsChanged",
      created: ["/p/static-dark/theme.css"],
      modified: ["/p/mysite/settings.py"],
      removed: [],
    });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("rechecks when the project roots change", async () => {
    mount(`{% static 'css/missing.css' %}`);
    await reported();
    files["/p/other/static/css/missing.css"] = "body {}";
    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("rechecks after an edit", async () => {
    const view = mount(`{% static 'css/missing.css' %}`);
    await reported();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `{% static 'css/site.css' %}` } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("reports nothing when the inspection is off, and checks again when it is turned on", async () => {
    const off = { "builtin:django-unresolved-static-reference": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    mount(`{% static 'css/missing.css' %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
  });

  it("clears diagnostics when the editor is destroyed", async () => {
    const view = mount(`{% static 'css/missing.css' %}`);
    await reported();
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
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
    expect(staticReferenceInspectionExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(staticReferenceInspectionExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(staticReferenceInspectionExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});
