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
  createDjangoTemplate,
  createTemplatePath,
  djangoTemplateReferences,
  isTemplateName,
  missingTemplates,
  templateInspectionExtension,
} from "./templateInspections";

const PATH = "/p/app/templates/shop/list.html";
const BASE = "/p/app/templates/shop/base.html";
const ITEM = "/p/templates/shop/item.html";

const findFiles = vi.spyOn(commands, "findFiles");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const findLibraryFiles = vi.spyOn(commands, "findLibraryFiles");
const PACKAGES = "/p/.venv/lib/python3.13/site-packages";
let forgetPackages = () => {};
const fsCreateDir = vi.spyOn(commands, "fsCreateDir");
const fsCreateFile = vi.spyOn(commands, "fsCreateFile");
const openFile = vi.fn(async (_path: string, _options?: unknown) => undefined);
const notify = vi.fn();

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const templates = (paths: readonly string[]) =>
  findFiles.mockImplementation(() => ok(paths.map((path) => ({ path, relPath: path, score: 0, indices: [] }))));

const views: EditorView[] = [];

beforeEach(() => {
  forgetTemplates();
  findFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  findFilesNamed.mockReset().mockResolvedValue({ status: "ok", data: [] });
  findLibraryFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  forgetPackages = setLibraryRoots("test", [PACKAGES]);
  fsCreateDir.mockReset().mockResolvedValue({ status: "ok", data: null });
  fsCreateFile.mockReset().mockResolvedValue({ status: "ok", data: null });
  openFile.mockReset().mockResolvedValue(undefined);
  notify.mockReset();
  provideEditorService({ openFile } as unknown as EditorService);
  provideNotificationService({ notify } as never);
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  forgetTemplates();
  forgetPackages();
  provideEditorService(undefined as never);
  provideNotificationService(undefined as never);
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
      extensions: [EditorState.readOnly.of(readOnly), templateInspectionExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("missing Django templates", () => {
  it("reads extends and include names, ignoring variables, comments, verbatim and invalid paths", () => {
    const text = `{% extends "shop/base.html" %}
{% block content %}
{% include 'shop/item.html' %}
{% include "shop/base.html" %}
{% include template_var %}
{% comment %}{% include "shop/commented.html" %}{% endcomment %}
{% verbatim %}{% include "shop/raw.html" %}{% endverbatim %}
{% include "../secret.html" %}
{% include "/abs.html" %}
{% include "shop/item.html" %}
{% endblock %}`;
    expect(djangoTemplateReferences(text).map((ref) => ref.name)).toEqual([
      "shop/base.html",
      "shop/item.html",
      "shop/base.html",
      "shop/item.html",
    ]);
    const missing = missingTemplates(PATH, text, [BASE], "/p");
    expect(missing.map((problem) => problem.name)).toEqual(["shop/item.html", "shop/item.html"]);
    const first = text.indexOf("shop/item.html");
    expect(missing[0]).toEqual({ name: "shop/item.html", from: first, to: first + "shop/item.html".length });
  });

  it("reports the base template of a #partial include", () => {
    const text = `{% include "shop/base.html#card" %}\n{% include "shop/item.html#row" %}`;
    const missing = missingTemplates(PATH, text, [BASE], "/p");
    const from = text.indexOf("shop/item.html");
    expect(missing).toEqual([{ name: "shop/item.html", from, to: from + "shop/item.html#row".length }]);
  });

  it("resolves templates in the project's and the file's templates folders", () => {
    const text = `{% extends "shop/base.html" %}\n{% include "shop/item.html" %}`;
    expect(missingTemplates(PATH, text, [BASE], "/p").map((p) => p.name)).toEqual(["shop/item.html"]);
    expect(missingTemplates(PATH, text, [BASE, "/p/app/templates/shop/item.html"], "/p")).toEqual([]);
    // The project's templates folder takes precedence over the file's own.
    expect(missingTemplates(PATH, text, [`/p/templates/shop/base.html`], "/p").map((p) => p.name)).toEqual([
      "shop/item.html",
    ]);
  });

  it.each([
    ["index.html", true],
    ["shop/base.html", true],
    ["shop/sub/item.html", true],
    ["", false],
    ["/abs.html", false],
    ["../secret.html", false],
    ["shop/../secret.html", false],
    ["C:/secret.html", false],
    ["shop\\item.html", false],
  ])("validates template name %j", (name, valid) => expect(isTemplateName(name)).toBe(valid));

  it("builds the create path under the project's templates folder", () => {
    expect(createTemplatePath("/p", "shop/new.html")).toBe("/p/templates/shop/new.html");
    expect(createTemplatePath("/p/", "shop/new.html")).toBe("/p/templates/shop/new.html");
    expect(createTemplatePath("C:\\work\\proj", "shop/new.html")).toBe("C:/work/proj/templates/shop/new.html");
    expect(createTemplatePath("/p", "../escape.html")).toBeNull();
    expect(createTemplatePath("", "index.html")).toBeNull();
  });

  it("creates the template, emits the file event and opens it", async () => {
    const created: string[] = [];
    const off = onIdeEvent("fsChanged", (event) => created.push(...event.created.map(String)));
    fsCreateDir.mockResolvedValue({
      status: "error",
      error: { kind: "alreadyExists", message: "exists" } as never,
    });
    await createDjangoTemplate("/p", "shop/new.html");
    off();
    expect(fsCreateDir).toHaveBeenCalledWith("/p/templates/shop");
    expect(fsCreateFile).toHaveBeenCalledWith("/p/templates/shop/new.html");
    expect(created).toContain("/p/templates/shop/new.html");
    expect(openFile).toHaveBeenCalledWith("/p/templates/shop/new.html", { focus: true });
    await expect(createDjangoTemplate("/p", "../escape.html")).rejects.toThrow("Invalid template name");
  });

  it("only applies to Django templates", () => {
    const ctx = { path: PATH, language: "python", doc: 1, readOnly: false, virtual: false } as EditorDocContext;
    expect(templateInspectionExtension(ctx)).toEqual([]);
    expect(templateInspectionExtension({ ...ctx, language: "django-html", virtual: true } as EditorDocContext)).toEqual(
      [],
    );
  });
});

describe("the inspection in the editor", () => {
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  it("warns about a missing template and creates it from the quick fix", async () => {
    const paths = [BASE];
    templates(paths);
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
        source: "Django",
        message: "Template 'shop/item.html' not found",
        range: { start: { line: 1, col: 12 }, end: { line: 1, col: 26 } },
      },
    ]);
    const at = doc.indexOf("shop/item.html");
    const [fix, ...rest] = contributedQuickFixes(view, at, at + "shop/item.html".length);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ label: "Create template 'shop/item.html'", quickFix: true });
    await fix!.run();
    expect(fsCreateFile).toHaveBeenCalledWith(ITEM);
    expect(openFile).toHaveBeenCalledWith(ITEM, { focus: true });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("warns about and creates the base template of a #partial include", async () => {
    templates([BASE]);
    const doc = `{% include "shop/item.html#card" %}`;
    const view = mount(doc);
    await reported();
    const from = doc.indexOf("shop/item.html");
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "Template 'shop/item.html' not found",
        range: { start: { line: 0, col: from }, end: { line: 0, col: from + "shop/item.html#card".length } },
      },
    ]);
    const [fix] = contributedQuickFixes(view, from, from + "shop/item.html#card".length);
    expect(fix).toMatchObject({ label: "Create template 'shop/item.html'", quickFix: true });
    await fix!.run();
    expect(fsCreateFile).toHaveBeenCalledWith(ITEM);
    expect(openFile).toHaveBeenCalledWith(ITEM, { focus: true });
  });

  it("offers one fix per missing name when a range covers several tags", async () => {
    templates([BASE]);
    const view = mount(`{% include "a.html" %}\n{% include "b.html" %}\n{% include "a.html" %}`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(3));
    const fixes = contributedQuickFixes(view, 0, view.state.doc.length);
    expect(fixes.map((fix) => fix.label)).toEqual(["Create template 'a.html'", "Create template 'b.html'"]);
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

  it("accepts a template of an installed package or of another template folder", async () => {
    templates([BASE]);
    findLibraryFiles.mockImplementation((_roots, query) =>
      ok(
        query === "templates/admin/base_site.html"
          ? [{ path: `${PACKAGES}/django/contrib/admin/templates/admin/base_site.html` } as never]
          : [{ path: `${PACKAGES}/django/contrib/admin/templates/admin/shop/item.html` } as never],
      ),
    );
    findFilesNamed.mockImplementation((name) => ok(name === "page.html" ? ["/p/frontend/html/site/page.html"] : []));
    mount(
      `{% extends "admin/base_site.html" %}\n{% include "site/page.html" %}\n{% include "page.html" %}\n{% include "shop/item.html" %}`,
    );
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Template 'shop/item.html' not found" }]);
  });

  it("reports nothing until the project's packages are known", async () => {
    forgetPackages();
    templates([BASE]);
    mount(`{% include "shop/item.html" %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    forgetPackages = setLibraryRoots("test", [PACKAGES]);
    await reported();
  });

  it("rechecks when a template file is created", async () => {
    const paths = [BASE];
    templates(paths);
    mount(`{% include "shop/item.html" %}`);
    await reported();
    paths.push(ITEM);
    emitLocalIdeEvent({ type: "fsChanged", created: [ITEM], modified: [], removed: [] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("offers no fix in a read-only file, and hides it while the inspection is off", async () => {
    templates([BASE]);
    const readOnly = mount(`{% include "shop/item.html" %}`, true);
    await reported();
    const at = '{% include "'.length;
    expect(contributedQuickFixes(readOnly, at, at + "shop/item.html".length)).toEqual([]);
    expect(contributedIntentions(readOnly)).toEqual([]);

    const off = { "builtin:django-missing-template": { enabled: false } };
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
