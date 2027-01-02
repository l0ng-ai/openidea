import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";

interface FsEvent {
  created: string[];
  modified: string[];
  removed: string[];
}

const state = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  findFiles: vi.fn(),
  fsReadTexts: vi.fn(),
  fsReadText: vi.fn(),
  search: vi.fn(),
  fsListeners: [] as Array<(event: FsEvent) => void>,
  rootListeners: [] as Array<() => void>,
}));
const nav = vi.hoisted(() => ({
  navigateTo: vi.fn(),
  locationItems: vi.fn(),
  openPopup: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    onIdeEvent: (name: string, listener: unknown) => {
      if (name === "fsChanged") state.fsListeners.push(listener as (event: FsEvent) => void);
      if (name === "projectRootsChanged") state.rootListeners.push(listener as () => void);
      return () => {};
    },
    commands: {
      ...real.commands,
      findFiles: state.findFiles,
      fsReadTexts: state.fsReadTexts,
      fsReadText: state.fsReadText,
    },
  };
});
vi.mock("@/platform/textSearch", () => ({ streamSearch: state.search }));
vi.mock("./pyscan", async (importOriginal) => {
  const real = await importOriginal<typeof import("./pyscan")>();
  return { ...real, masks: vi.fn(real.masks) };
});
vi.mock("@/editor/lsp/navigation", () => ({ navigateTo: nav.navigateTo, locationItems: nav.locationItems }));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: nav.openPopup }));

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _emitEditorEvent } from "@/editor/api";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { localAppearanceField, setLocalAppearance } from "@/editor/core/cm/localAppearance";
import { forgetTemplates } from "@/editor/templateResolution";
import { useProject } from "@/platform/project";
import { djangoTemplateGutter, placeTemplateMarks } from "./templateGutter";
import { forgetTemplateData, type TemplateMarkSpec, type TemplateTarget } from "./templates";
import { masks } from "./pyscan";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const summary = (limitHit = false, cancelled = false) => ({
  files: 0,
  matches: 0,
  limitHit,
  cancelled,
  elapsedMs: 0,
});

const BASE = `{% block title %}Base{% endblock %}
{% block content %}Base{% endblock %}
`;
const PRODUCT_LIST = `{% extends "shop/base.html" %}
{% block title %}Shop{% endblock %}
{% block content %}List{% endblock %}
`;
const VIEWS = `from django.shortcuts import render

def product_list(request):
    return render(request, "shop/product_list.html", {})
`;
const BASE_PATH = "/p/shop/templates/shop/base.html";
const PRODUCT_PATH = "/p/shop/templates/shop/product_list.html";
const VIEW_PATH = "/p/shop/views.py";

let view: EditorView | null = null;

beforeEach(async () => {
  forgetTemplateData();
  forgetTemplates();
  // Let provider-invalidation listeners from the previous test run before this view registers.
  await Promise.resolve();
  state.files = {};
  state.fsListeners.length = 0;
  state.rootListeners.length = 0;
  state.findFiles.mockReset().mockImplementation(async () =>
    ok(
      Object.keys(state.files)
        .filter((path) => path.includes("/templates/"))
        .map((path) => ({ path })),
    ),
  );
  state.fsReadTexts
    .mockReset()
    .mockImplementation(async (paths: string[]) => ok(paths.map((path) => state.files[path] ?? null)));
  state.fsReadText.mockReset().mockImplementation(async (path: string) => ok(state.files[path] ?? null));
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
  nav.navigateTo.mockReset().mockResolvedValue(undefined);
  nav.locationItems
    .mockReset()
    .mockImplementation(async (targets: Array<{ name?: string }>) =>
      targets.map((target, i) => ({ id: String(i), label: target.name ?? `row ${i}` })),
    );
  nav.openPopup.mockReset();
});

afterEach(() => {
  view?.destroy();
  view = null;
  vi.clearAllMocks();
});

function open(path: string, language: string, text: string): EditorView {
  const ctx = { doc: 1, path, language, uiMode: null, readOnly: false, virtual: false };
  view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [djangoTemplateGutter(ctx), iconAreaExtension, localAppearanceField],
    }),
    parent: document.body,
  });
  return view;
}

function button(kind: string, title?: string): HTMLButtonElement | null {
  const selector = title ? `[data-django-template="${kind}"][title="${title}"]` : `[data-django-template="${kind}"]`;
  return view!.dom.querySelector<HTMLButtonElement>(selector);
}

function buttons(kind: string): HTMLButtonElement[] {
  return [...view!.dom.querySelectorAll<HTMLButtonElement>(`[data-django-template="${kind}"]`)];
}

async function waitForButton(kind: string, title?: string): Promise<HTMLButtonElement> {
  await vi.waitFor(() => expect(button(kind, title)).not.toBeNull(), { timeout: 3000 });
  return button(kind, title)!;
}

async function clickOpens(kind: string, title: string, target: TemplateTarget): Promise<void> {
  const element = await waitForButton(kind, title);
  nav.navigateTo.mockClear();
  fireEvent.click(element);
  await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(target), { timeout: 2000 });
}

const target = (path: string, line: number, col: number, endCol: number, name: string): TemplateTarget => ({
  path,
  range: { start: { line, col }, end: { line, col: endCol } },
  name,
});

describe("placeTemplateMarks", () => {
  const mark = (overrides: Partial<TemplateMarkSpec>): TemplateMarkSpec => ({
    source: "main",
    kind: "template",
    title: "Open",
    chooserTitle: "Choose",
    symbol: "x",
    targets: [],
    ...overrides,
  });

  it("merges marks on one line and source and drops empty or out-of-range marks", () => {
    const doc = EditorState.create({ doc: "one\ntwo\nthree" }).doc;
    const first = target("/p/templates/a.html", 0, 0, 0, "a.html");
    const second = target("/p/templates/b.html", 0, 0, 0, "b.html");
    const placed = placeTemplateMarks(doc, [
      {
        line: 0,
        mark: mark({ title: "Open a", chooserTitle: "Choose a", targets: [first] }),
      },
      {
        line: 0,
        mark: mark({ title: "Open b", chooserTitle: "Choose b", targets: [first, second] }),
      },
      {
        line: 0,
        mark: mark({ source: "views", kind: "view", title: "Go to View", chooserTitle: "Views", targets: [second] }),
      },
      { line: 2, mark: mark({ targets: [] }) },
      { line: 9, mark: mark({ targets: [first] }) },
      { line: -1, mark: mark({ targets: [first] }) },
    ]);
    expect(placed).toHaveLength(2);
    expect(placed.find((item) => item.mark.source === "main")).toEqual({
      pos: doc.line(1).from,
      mark: {
        source: "main",
        kind: "template",
        title: "Open a\nOpen b",
        chooserTitle: "Choose a",
        symbol: "x",
        targets: [first, second],
      },
    });
    expect(placed.find((item) => item.mark.source === "views")).toEqual({
      pos: doc.line(1).from,
      mark: {
        source: "views",
        kind: "view",
        title: "Go to View",
        chooserTitle: "Views",
        symbol: "x",
        targets: [second],
      },
    });
  });
});

describe("Django template gutter", () => {
  it("opens the template named on a Python render line", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE };
    const text = `def product_list(request):\n    return render(request, "shop/product_list.html", {})\n`;
    open(VIEW_PATH, "python", text);
    await clickOpens("template", "Open Template shop/product_list.html", target(PRODUCT_PATH, 0, 0, 0, PRODUCT_PATH));
  });

  it("offers a chooser when one line names several templates", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE };
    const text = [
      "def product_list(request):",
      '    return render(request, "shop/product_list.html") or render(request, "shop/base.html")',
    ].join("\n");
    open(VIEW_PATH, "python", text);
    const element = await waitForButton("template", "Open Template shop/product_list.html, shop/base.html");
    fireEvent.click(element);
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce(), { timeout: 2000 });
    const popup = nav.openPopup.mock.calls[0]![0] as {
      title: string;
      targetKind: string;
      items: Array<{ label: string }>;
    };
    expect(popup.title).toBe("Choose Template shop/product_list.html, shop/base.html");
    expect(popup.targetKind).toBe("djangoTemplate");
    expect(popup.items.map((item) => item.label)).toEqual([PRODUCT_PATH, BASE_PATH]);
    expect(nav.locationItems).toHaveBeenCalledWith([
      target(PRODUCT_PATH, 0, 0, 0, PRODUCT_PATH),
      target(BASE_PATH, 0, 0, 0, BASE_PATH),
    ]);
  });

  it("opens the views, base template and base blocks from a template", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS };
    open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
    const name = "shop/product_list.html";
    const renderLine = 3;
    const renderText = VIEWS.split("\n")[renderLine]!;
    const col = renderText.indexOf(name);
    const viewTarget = target(VIEW_PATH, renderLine, col, col + name.length, "product_list");
    await clickOpens("view", "Go to View", viewTarget);
    await clickOpens("template", "Open Template shop/base.html", target(BASE_PATH, 0, 0, 0, BASE_PATH));
    const baseTitleCol = BASE.split("\n")[0]!.indexOf("title");
    const baseContentCol = BASE.split("\n")[1]!.indexOf("content");
    await clickOpens(
      "block",
      "Go to base block title",
      target(BASE_PATH, 0, baseTitleCol, baseTitleCol + "title".length, "title"),
    );
    await clickOpens(
      "block",
      "Go to base block content",
      target(BASE_PATH, 1, baseContentCol, baseContentCol + "content".length, "content"),
    );
  });

  it("does not search views again when the template text changes in memory", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS };
    open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
    await waitForButton("view", "Go to View");
    await waitForButton("template", "Open Template shop/base.html");
    state.search.mockClear();
    view!.dispatch({ changes: { from: 0, insert: "x" } });
    _emitEditorEvent({
      type: "docChanged",
      doc: 1,
      path: PRODUCT_PATH,
      baseVersion: 1,
      version: 2,
      changes: [{ from: 0, to: 0, insert: "x" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(state.search).not.toHaveBeenCalled();
    expect(button("view", "Go to View")).not.toBeNull();
    expect(button("template", "Open Template shop/base.html")).not.toBeNull();
    expect(buttons("block")).toHaveLength(2);
  });

  it("searches views again when a Python file changes", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS };
    open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
    await waitForButton("view", "Go to View");
    state.search.mockClear();
    _emitEditorEvent({ type: "docChanged", doc: 2, path: VIEW_PATH, baseVersion: 1, version: 2, changes: [] });
    await vi.waitFor(() => expect(state.search).toHaveBeenCalled(), { timeout: 3000 });
    const patterns = state.search.mock.calls.map((call) => (call[1] as { pattern: string }).pattern);
    expect(patterns).toContain("shop/product_list.html");
  });

  it("offers a chooser when several views render the template", async () => {
    const second = "/p/blog/views.py";
    const secondText = `def blog_product_list(request):\n    return render(request, "shop/product_list.html")\n`;
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS, [second]: secondText };
    open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
    const element = await waitForButton("view", "Go to View");
    fireEvent.click(element);
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce(), { timeout: 2000 });
    const popup = nav.openPopup.mock.calls[0]![0] as { title: string; items: Array<{ label: string }> };
    expect(popup.title).toBe("Choose View for shop/product_list.html");
    expect(popup.items.map((item) => item.label)).toEqual(["blog_product_list", "product_list"]);
  });

  it("jumps from a base block to the blocks overriding it", async () => {
    const child = `{% extends "shop/base.html" %}
{% block title %}Child{% endblock %}
`;
    state.files = { [BASE_PATH]: BASE, "/p/shop/templates/shop/child.html": child };
    open(BASE_PATH, "django-html", BASE);
    const titleCol = BASE.split("\n")[0]!.indexOf("title");
    await waitForButton("block", "Go to block override of title");
    expect(button("view")).toBeNull();
    expect(buttons("block")).toHaveLength(1);
    await clickOpens(
      "block",
      "Go to block override of title",
      target("/p/shop/templates/shop/child.html", 1, titleCol, titleCol + "title".length, "title"),
    );
  });

  it("refreshes when the template appears in the project", async () => {
    state.files = { [BASE_PATH]: BASE };
    const text = `def product_list(request):\n    return render(request, "shop/product_list.html", {})\n`;
    open(VIEW_PATH, "python", text);
    await vi.waitFor(() => expect(state.findFiles).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(button("template")).toBeNull();

    state.files[PRODUCT_PATH] = PRODUCT_LIST;
    for (const listener of state.fsListeners) listener({ created: [PRODUCT_PATH], modified: [], removed: [] });
    await waitForButton("template", "Open Template shop/product_list.html");
    expect(state.findFiles).toHaveBeenCalledTimes(2);
  });

  it("does not scan a Python file when the project has no templates", async () => {
    vi.mocked(masks).mockClear();
    const text = `def product_list(request):\n    return render(request, "shop/product_list.html", {})\n`;
    open(VIEW_PATH, "python", text);
    await vi.waitFor(() => expect(state.findFiles).toHaveBeenCalledTimes(1), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(masks).not.toHaveBeenCalled();
    expect(button("template")).toBeNull();
  });

  it("does not look up templates for a Python file without render calls or template_name", async () => {
    vi.mocked(masks).mockClear();
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST };
    open(VIEW_PATH, "python", "def product_list(request):\n    return None\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.findFiles).not.toHaveBeenCalled();
    expect(masks).not.toHaveBeenCalled();
    expect(button("template")).toBeNull();
  });

  it("hides icons and loads nothing while Gutter Icons is off, then loads when turned on", async () => {
    const settings = useProject.getState().settings;
    const withIcons = (on: boolean) =>
      useProject.setState({ settings: { ...(settings as object), editor: { showGutterIcons: on } } as never });
    try {
      withIcons(false);
      state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS };
      open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(button("view")).toBeNull();
      expect(button("template")).toBeNull();
      expect(button("block")).toBeNull();
      expect(state.findFiles).not.toHaveBeenCalled();
      expect(state.search).not.toHaveBeenCalled();

      withIcons(true);
      await waitForButton("view", "Go to View");
      await waitForButton("template", "Open Template shop/base.html");
      expect(state.findFiles).toHaveBeenCalledTimes(1);
      expect(state.search).toHaveBeenCalled();
    } finally {
      useProject.setState({ settings });
    }
  });

  it("hides icons and stops loading when the editor hides Gutter Icons", async () => {
    state.files = { [PRODUCT_PATH]: PRODUCT_LIST, [BASE_PATH]: BASE, [VIEW_PATH]: VIEWS };
    open(PRODUCT_PATH, "django-html", PRODUCT_LIST);
    await waitForButton("view", "Go to View");
    state.findFiles.mockClear();
    state.search.mockClear();
    forgetTemplateData();
    forgetTemplates();

    view!.dispatch({ effects: setLocalAppearance.of({ gutterIcons: false }) });
    expect(button("view")).toBeNull();
    expect(button("template")).toBeNull();
    expect(button("block")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.findFiles).not.toHaveBeenCalled();
    expect(state.search).not.toHaveBeenCalled();

    view!.dispatch({ changes: { from: 0, insert: "x" } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(state.findFiles).not.toHaveBeenCalled();
    expect(state.search).not.toHaveBeenCalled();

    view!.dispatch({ effects: setLocalAppearance.of({ gutterIcons: true }) });
    await waitForButton("view", "Go to View");
    expect(state.findFiles).toHaveBeenCalledTimes(1);
  });
});
