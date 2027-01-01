import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, setLibraryRoots, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { forgetTemplates } from "@/editor/templateResolution";
import { commands, emitLocalIdeEvent, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideEditorService, provideNotificationService, type EditorService } from "@/workbench/contributions";
import {
  jinjaTemplateInspectionExtension,
  jinjaTemplateReferences,
  missingJinjaTemplates,
} from "./templateInspections";

const search = vi.hoisted(() => vi.fn());
vi.mock("@/platform/textSearch", () => ({ streamSearch: search }));

const PATH = "/p/app/templates/shop/list.html";
const BASE = "/p/app/templates/shop/base.html";
const ITEM = "/p/templates/shop/item.html";

const findFiles = vi.spyOn(commands, "findFiles");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const findLibraryFiles = vi.spyOn(commands, "findLibraryFiles");
const fsReadTexts = vi.spyOn(commands, "fsReadTexts");
const fsCreateDir = vi.spyOn(commands, "fsCreateDir");
const fsCreateFile = vi.spyOn(commands, "fsCreateFile");
const openFile = vi.fn(async (_path: string, _options?: unknown) => undefined);
const notify = vi.fn();

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const templates = (paths: readonly string[]) =>
  findFiles.mockImplementation(() => ok(paths.map((path) => ({ path, relPath: path, score: 0, indices: [] }))));

const PACKAGES = "/venv/lib/python3.13/site-packages";
let forgetPackages = () => {};
const views: EditorView[] = [];

beforeEach(() => {
  forgetTemplates();
  findFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  findFilesNamed.mockReset().mockResolvedValue({ status: "ok", data: [] });
  findLibraryFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  fsReadTexts.mockReset().mockResolvedValue({ status: "ok", data: [] });
  forgetPackages = setLibraryRoots("test", [PACKAGES]);
  fsCreateDir.mockReset().mockResolvedValue({ status: "ok", data: null });
  fsCreateFile.mockReset().mockResolvedValue({ status: "ok", data: null });
  openFile.mockReset().mockResolvedValue(undefined);
  notify.mockReset();
  search.mockReset().mockResolvedValue(null);
  provideEditorService({ openFile } as unknown as EditorService);
  provideNotificationService({ notify } as never);
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  forgetPackages();
  forgetTemplates();
  provideEditorService(undefined as never);
  provideNotificationService(undefined as never);
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string, readOnly = false) {
  const ctx: EditorDocContext = {
    path: PATH,
    language: "jinja-html",
    doc: 1,
    readOnly,
    virtual: false,
    large: false,
  } as EditorDocContext;
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [EditorState.readOnly.of(readOnly), jinjaTemplateInspectionExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("missing Jinja templates", () => {
  it("reads extends, include, import and from names with quotes, whitespace control, lists and conditionals", () => {
    const text = `{% extends "shop/base.html" %}
{%- include 'shop/item.html' -%}
{% include ["a.html", 'b.html'] %}
{% include narrow if small else "shop/item.html" %}
{% import "macros.html" as forms %}
{% from 'forms.html' import field %}
{% include "shop/item.html" if kind == "condition.html" %}`;
    expect(jinjaTemplateReferences(text).map((ref) => ref.name)).toEqual([
      "shop/base.html",
      "shop/item.html",
      "a.html",
      "b.html",
      "shop/item.html",
      "macros.html",
      "forms.html",
      "shop/item.html",
    ]);
    const first = text.indexOf("shop/base.html");
    expect(jinjaTemplateReferences(text)[0]).toEqual({
      name: "shop/base.html",
      from: first,
      to: first + "shop/base.html".length,
    });
  });

  it("skips comments, raw blocks, non-template strings, dynamic names, invalid names and ignore missing", () => {
    const text = `{% block content %}
{% include template_var %}
{% include "dynamic/" ~ name %}
{% include prefix + "concatenated.html" %}
{% include ["list.html", "also-" + dynamic] %}
{% include "commented.html" ignore missing %}
{% include ["ignored.html", "ignored-too.html"] ignore missing with context %}
{# {% include "comment.html" %} #}
{% raw %}{% include "raw.html" %}{% endraw %}
{% verbatim %}{% include "verbatim.html" %}{% endverbatim %}
{% comment %}{% include "django-comment.html" %}{% endcomment %}
{% include "../secret.html" %}
{% include "/abs.html" %}
{% include "C:/secret.html" %}
{% include "shop\\item.html" %}
{% include "" %}
{{ "extends.html" }}
{{ "{% include 'expression.html' %}" }}
{% set page = "set.html" %}
<a href="attribute.html">link</a>
{% from "base.html" import "from-import.html" %}
{% endblock %}`;
    expect(jinjaTemplateReferences(text).map((ref) => ref.name)).toEqual(["list.html", "base.html"]);
  });

  it("resolves templates in the file's own and closest templates folders", () => {
    const text = `{% extends "shop/base.html" %}\n{% include "shop/item.html" %}`;
    expect(missingJinjaTemplates(PATH, text, [BASE]).map((problem) => problem.name)).toEqual(["shop/item.html"]);
    const missing = missingJinjaTemplates(PATH, text, [BASE]);
    const at = text.indexOf("shop/item.html");
    expect(missing[0]).toEqual({ name: "shop/item.html", from: at, to: at + "shop/item.html".length });
    expect(missingJinjaTemplates(PATH, text, [BASE, ITEM])).toEqual([]);
    expect(missingJinjaTemplates(PATH, text, [BASE, "/p/app/templates/shop/item.html"])).toEqual([]);
    expect(missingJinjaTemplates("/p/app/views.html", '{% include "base.html" %}', ["/p/templates/base.html"])).toEqual(
      [],
    );
    expect(
      missingJinjaTemplates(
        "/p/web/pages/child.html",
        '{% extends "page.html" %}',
        ["/p/web/pages/page.html"],
        ["/p/web/pages"],
      ),
    ).toEqual([]);
    expect(missingJinjaTemplates(PATH, text, [])).toEqual([]);
  });

  it("only applies to Jinja templates", () => {
    const ctx = { path: PATH, language: "jinja", doc: 1, readOnly: false, virtual: false } as EditorDocContext;
    expect(jinjaTemplateInspectionExtension(ctx)).not.toEqual([]);
    expect(jinjaTemplateInspectionExtension({ ...ctx, language: "jinja-html" } as EditorDocContext)).not.toEqual([]);
    expect(jinjaTemplateInspectionExtension({ ...ctx, language: "django-html" } as EditorDocContext)).toEqual([]);
    expect(jinjaTemplateInspectionExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(jinjaTemplateInspectionExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(jinjaTemplateInspectionExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});

describe("the inspection in the editor", () => {
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  it("warns about a missing template and creates it from the quick fix", async () => {
    const paths = [BASE];
    templates(paths);
    const created: string[] = [];
    const off = onIdeEvent("fsChanged", (event) => created.push(...event.created.map(String)));
    fsCreateFile.mockImplementation((path: string) => {
      paths.push(path);
      return ok(null);
    });
    const doc = `{% extends "shop/base.html" %}\n{% include "shop/item.html" %}`;
    const view = mount(doc);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Jinja2",
        message: "Template 'shop/item.html' not found",
        range: { start: { line: 1, col: 12 }, end: { line: 1, col: 26 } },
      },
    ]);
    const at = doc.indexOf("shop/item.html");
    const len = "shop/item.html".length;
    expect(contributedQuickFixes(view, at - 1, at - 1)).toEqual([]);
    expect(contributedQuickFixes(view, at + len + 1, at + len + 1)).toEqual([]);
    const [fix, ...rest] = contributedQuickFixes(view, at, at + len);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ label: "Create template 'shop/item.html'", quickFix: true });
    view.dispatch({ selection: { anchor: at + 1 } });
    expect(contributedIntentions(view).map((intention) => intention.label)).toEqual([
      "Create template 'shop/item.html'",
    ]);
    view.dispatch({ selection: { anchor: 0 } });
    expect(contributedIntentions(view)).toEqual([]);
    await fix!.run();
    off();
    expect(fsCreateDir).toHaveBeenCalledWith("/p/templates/shop");
    expect(fsCreateFile).toHaveBeenCalledWith(ITEM);
    expect(created).toContain(ITEM);
    expect(openFile).toHaveBeenCalledWith(ITEM, { focus: true });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("offers one fix per missing name when a range covers several tags", async () => {
    templates([BASE]);
    const view = mount(`{% include "a.html" %}\n{% include "b.html" %}\n{% include "a.html" %}`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
    const fixes = contributedQuickFixes(view, 0, view.state.doc.length);
    expect(fixes.map((fix) => fix.label)).toEqual(["Create template 'a.html'", "Create template 'b.html'"]);
  });

  it("does not create the template from a fix after the document changed", async () => {
    templates([BASE]);
    const view = mount(`{% include "shop/item.html" %}`);
    await reported();
    const at = '{% include "'.length;
    const fix = contributedQuickFixes(view, at, at + "shop/item.html".length)[0]!;
    view.dispatch({ changes: { from: 0, insert: "x" } });
    await fix.run();
    expect(fsCreateFile).not.toHaveBeenCalled();
  });

  it("shows an error notification when creating the template fails", async () => {
    templates([BASE]);
    fsCreateFile.mockResolvedValue({
      status: "error",
      error: { kind: "other", message: "permission denied" } as never,
    });
    const view = mount(`{% include "shop/item.html" %}`);
    await reported();
    const at = '{% include "'.length;
    const fix = contributedQuickFixes(view, at, at + "shop/item.html".length)[0]!;
    await fix.run();
    expect(notify).toHaveBeenCalledWith({
      level: "error",
      title: "Cannot create template 'shop/item.html'",
      body: "permission denied",
    });
  });

  it("reports nothing while the template index is empty, then checks again when it is ready", async () => {
    const paths: string[] = [];
    templates(paths);
    mount(`{% include "shop/item.html" %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    paths.push(BASE);
    emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1, symbols: 0 });
    await reported();
  });

  it("accepts a template of an installed package or of another folder", async () => {
    templates([BASE]);
    findLibraryFiles.mockImplementation((_roots, query) =>
      ok(
        query === "templates/admin/master.html"
          ? [{ path: `${PACKAGES}/flask_admin/templates/bootstrap4/templates/admin/master.html` } as never]
          : [],
      ),
    );
    findFilesNamed.mockImplementation((name) => ok(name === "page.html" ? ["/p/frontend/html/site/page.html"] : []));
    mount(`{% extends "admin/master.html" %}\n{% include "site/page.html" %}\n{% include "shop/item.html" %}`);
    await vi.waitFor(() =>
      expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Template 'shop/item.html' not found" }]),
    );
  });

  it("reports nothing for a template in a Flask template_folder", async () => {
    const app = "/p/app.py";
    const page = "/p/web/pages/page.html";
    templates([page]);
    search.mockImplementation(
      async (_request: number, query: { pattern: string }, onFile: (file: { path: string }) => void) => {
        if (query.pattern === "template_folder") onFile({ path: app });
        return null;
      },
    );
    fsReadTexts.mockResolvedValue({
      status: "ok",
      data: ['from flask import Flask\napp = Flask(__name__, template_folder="web/pages")\n'],
    });
    mount(`{% include "page.html" %}\n{% include "shop/item.html" %}`);
    await vi.waitFor(() =>
      expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Template 'shop/item.html' not found" }]),
    );
  });

  it("reports nothing until the project's packages are known", async () => {
    forgetPackages();
    templates([BASE]);
    mount(`{% include "shop/item.html" %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    forgetPackages = setLibraryRoots("test", [PACKAGES]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
  });

  it("rechecks when a template file is created and ignores files outside templates folders", async () => {
    const paths = [BASE];
    templates(paths);
    mount(`{% include "shop/item.html" %}`);
    await reported();
    const calls = findFiles.mock.calls.length;
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/src/app.ts"], modified: [], removed: [] });
    await wait(450);
    expect(findFiles).toHaveBeenCalledTimes(calls);
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    paths.push(ITEM);
    emitLocalIdeEvent({ type: "fsChanged", created: [ITEM], modified: [], removed: [] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("rechecks when the project roots change", async () => {
    templates([BASE]);
    mount(`{% include "shop/item.html" %}`);
    await reported();
    templates([BASE, ITEM]);
    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("clears diagnostics and stops checking when destroyed", async () => {
    templates([BASE]);
    const view = mount(`{% include "shop/item.html" %}`);
    await reported();
    view.dispatch({ changes: { from: 0, insert: "x" } });
    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(diagnosticsFor(PATH)).toEqual([]);
    const calls = findFiles.mock.calls.length;
    await wait(450);
    expect(findFiles).toHaveBeenCalledTimes(calls);
  });

  it("offers no fix in a read-only file, and hides it while the inspection is off", async () => {
    templates([BASE]);
    const readOnly = mount(`{% include "shop/item.html" %}`, true);
    await reported();
    const at = '{% include "'.length;
    expect(contributedQuickFixes(readOnly, at, at + "shop/item.html".length)).toEqual([]);
    expect(contributedIntentions(readOnly)).toEqual([]);

    const off = { "builtin:jinja-missing-template": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    const view = mount(`{% include "shop/item.html" %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, at, at + "shop/item.html".length)).toEqual([]);
    useProject.setState({ settings: null });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
  });

  it("does not offer to create a template without a project root", async () => {
    templates([BASE]);
    useProject.setState({ project: null });
    const view = mount(`{% include "shop/item.html" %}`);
    await reported();
    const at = '{% include "'.length;
    expect(contributedQuickFixes(view, at, at + "shop/item.html".length)).toEqual([]);
  });
});
