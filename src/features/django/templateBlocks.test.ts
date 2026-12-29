import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState, Text } from "@codemirror/state";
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

import type { EditorDocContext } from "@/editor/api";
import { forgetTemplates } from "@/editor/templateResolution";
import {
  djangoTemplateBlockCompletion,
  djangoTemplateBlockCompletionExtension,
  forgetTemplateBlocks,
} from "./templateBlocks";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

beforeEach(() => {
  forgetTemplates();
  forgetTemplateBlocks();
  state.invalidate.mockReset();
  state.root = null;
  state.files = {};
  state.editorsFor.mockReset().mockReturnValue([]);
  state.openEditorPaths.mockReset().mockReturnValue([]);
  state.findFiles.mockReset().mockImplementation(async () =>
    ok(
      Object.keys(state.files)
        .filter((path) => path.includes("/templates/"))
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
});

describe("Django template block names", () => {
  const BASE_PATH = "/p/app/templates/base.html";
  const ROOT_PATH = "/p/app/templates/root.html";
  const BASE = `{% block title %}Base{% endblock %}
{% block content %}Base{% endblock %}
{% block sidebar %}Base{% endblock %}
`;
  const context: EditorDocContext = {
    doc: 1,
    path: "/p/app/templates/shop/page.html",
    language: "django-html",
    uiMode: null,
    readOnly: false,
    virtual: false,
  };

  const complete = async (marked: string, path = context.path) => {
    const pos = marked.indexOf("|");
    const doc = marked.slice(0, pos) + marked.slice(pos + 1);
    const editor = EditorState.create({
      doc,
      extensions: [djangoTemplateBlockCompletionExtension({ ...context, path })],
    });
    return djangoTemplateBlockCompletion(new CompletionContext(editor, pos, true));
  };

  beforeEach(() => {
    state.root = "/p";
    state.files = { [BASE_PATH]: BASE };
  });

  it("completes the blocks of a literal extends base, with a prefix and an unclosed tag", async () => {
    const marked = '{% extends "base.html" %}\n{% block | %}';
    const result = await complete(marked);
    expect(result?.from).toBe('{% extends "base.html" %}\n{% block '.length);
    expect(result?.to).toBeUndefined();
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^[\\w-]*$");
    expect(result?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
    expect(result?.options.find((o) => o.label === "title")).toMatchObject({
      type: "property",
      typeText: "app/templates/base.html",
      boost: 50,
    });
    const partial = await complete('{% extends "base.html" %}\n{% block si| %}');
    expect(partial?.from).toBe('{% extends "base.html" %}\n{% block '.length);
    expect(partial?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
    const unclosed = await complete("{% extends 'base.html' %}\n{% block |");
    expect(unclosed?.from).toBe("{% extends 'base.html' %}\n{% block ".length);
    expect(unclosed?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
  });

  it("leaves out blocks the current template already defines", async () => {
    const marked = `{% extends "base.html" %}
{% block title %}Mine{% endblock %}
{% block | %}`;
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["content", "sidebar"]);
    const later = `{% extends "base.html" %}
{% block | %}{% endblock %}
{% block content %}Mine{% endblock %}`;
    expect((await complete(later))?.options.map((o) => o.label)).toEqual(["sidebar", "title"]);
  });

  it("follows a multi-level extends chain nearest-base-first and deduplicates", async () => {
    const base = `{% extends "root.html" %}
{% block title %}Base{% endblock %}
{% block content %}Base{% endblock %}
`;
    const root = `{% block title %}Root{% endblock %}
{% block footer %}Root{% endblock %}
`;
    state.files = { [BASE_PATH]: base, [ROOT_PATH]: root };
    const marked = `{% extends "base.html" %}
{% block content %}Mine{% endblock %}
{% block | %}`;
    const result = await complete(marked);
    expect(result?.options.map((o) => o.label)).toEqual(["footer", "title"]);
    expect(result?.options.find((o) => o.label === "title")).toMatchObject({ typeText: "app/templates/base.html" });
    expect(result?.options.find((o) => o.label === "footer")).toMatchObject({ typeText: "app/templates/root.html" });
  });

  it("offers nothing for a dynamic extends, a missing template or no extends", async () => {
    expect(await complete("{% extends base_template %}\n{% block | %}")).toBeNull();
    expect(await complete('{% extends base|default:"base.html" %}\n{% block | %}')).toBeNull();
    expect(await complete("{% block | %}")).toBeNull();
    expect(await complete('{% extends "missing.html" %}\n{% block | %}')).toBeNull();
    state.files = {};
    forgetTemplates();
    expect(await complete('{% extends "base.html" %}\n{% block | %}')).toBeNull();
  });

  it("offers nothing when a base template cannot be read", async () => {
    state.fsReadTexts.mockResolvedValueOnce({ status: "ok" as const, data: [] });
    expect(await complete('{% extends "base.html" %}\n{% block | %}')).toBeNull();
  });

  it("reads a base template open in an editor instead of the disk", async () => {
    state.files = { [BASE_PATH]: "{% block stale %}Stale{% endblock %}" };
    state.editorsFor.mockImplementation((path: string) =>
      path === BASE_PATH ? [{ view: { state: { doc: { toString: () => BASE } } } }] : [],
    );
    expect((await complete('{% extends "base.html" %}\n{% block | %}'))?.options.map((o) => o.label)).toEqual([
      "content",
      "sidebar",
      "title",
    ]);
  });

  it("reuses a cached base template across completions until forgotten", async () => {
    const marked = '{% extends "base.html" %}\n{% block | %}';
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
    expect(state.fsReadTexts).toHaveBeenCalledTimes(1);
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
    expect(state.fsReadTexts).toHaveBeenCalledTimes(1);
    state.files[BASE_PATH] = `{% block header %}Header{% endblock %}
{% block footer %}Footer{% endblock %}
`;
    forgetTemplateBlocks();
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["footer", "header"]);
    expect(state.fsReadTexts).toHaveBeenCalledTimes(2);
  });

  it("prefers the text of an open base template over the cached disk text", async () => {
    const marked = '{% extends "base.html" %}\n{% block | %}';
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
    expect(state.fsReadTexts).toHaveBeenCalledTimes(1);
    const live = `{% block hero %}Hero{% endblock %}
{% block nav %}Nav{% endblock %}
`;
    state.editorsFor.mockImplementation((path: string) =>
      path === BASE_PATH ? [{ view: { state: { doc: { toString: () => live } } } }] : [],
    );
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["hero", "nav"]);
    expect(state.fsReadTexts).toHaveBeenCalledTimes(1);
  });

  it("reads the disk text of a base template closed without saving", async () => {
    const marked = '{% extends "base.html" %}\n{% block | %}';
    state.editorsFor.mockImplementation((path: string) =>
      path === BASE_PATH ? [{ view: { state: { doc: { toString: () => "{% block unsaved %}{% endblock %}" } } } }] : [],
    );
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["unsaved"]);
    state.editorsFor.mockReturnValue([]);
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
  });

  it("does not cache a text whose read was overtaken by a change", async () => {
    const marked = '{% extends "base.html" %}\n{% block | %}';
    let release = () => {};
    state.fsReadTexts.mockImplementationOnce((paths: string[]) => {
      const answer = ok(paths.map((path) => state.files[path] ?? null));
      return new Promise((resolve) => (release = () => resolve(answer)));
    });
    const pending = complete(marked);
    await vi.waitFor(() => expect(state.fsReadTexts).toHaveBeenCalledTimes(1));
    state.files[BASE_PATH] = "{% block header %}{% endblock %}";
    forgetTemplateBlocks();
    release();
    await pending;
    expect((await complete(marked))?.options.map((o) => o.label)).toEqual(["header"]);
  });

  it("skips copying the document when the caret line has no tag", async () => {
    const spy = vi.spyOn(Text.prototype, "toString");
    const result = await complete('{% extends "base.html" %}\n<p>hel|lo</p>');
    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("skips reading base templates when the caret is outside a block tag", async () => {
    expect(await complete('{% extends "base.html" %}\n{% include "x.html" %}\n|')).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{% if x %}|{% endif %}')).toBeNull();
    expect(state.fsReadTexts).not.toHaveBeenCalled();
  });

  it("completes the innermost open block in endblock, with a prefix or an unclosed tag", async () => {
    const nested = await complete("{% block outer %}{% block inner %}{% endblock |");
    expect(nested?.from).toBe("{% block outer %}{% block inner %}{% endblock ".length);
    expect(nested?.validFor instanceof RegExp ? nested.validFor.source : null).toBe("^[\\w-]*$");
    expect(nested?.options.map((o) => o.label)).toEqual(["inner"]);
    const closed = await complete("{% block outer %}{% block inner %}{% endblock inner %}{% endblock |");
    expect(closed?.options.map((o) => o.label)).toEqual(["outer"]);
    const partial = await complete("{% block content %}{% endblock co| %}");
    expect(partial?.from).toBe("{% block content %}{% endblock ".length);
    expect(partial?.options.map((o) => o.label)).toEqual(["content"]);
    const inClosedTag = await complete("{% block content %}\n{% endblock | %}");
    expect(inClosedTag?.from).toBe("{% block content %}\n{% endblock ".length);
    expect(inClosedTag?.options.map((o) => o.label)).toEqual(["content"]);
  });

  it("offers nothing in endblock when no block is open", async () => {
    expect(await complete("{% endblock |")).toBeNull();
    expect(await complete("{% block content %}{% endblock content %}{% endblock |")).toBeNull();
    expect(await complete("{% block content %}{% endblock content %}{% endblock | %}")).toBeNull();
  });

  it("skips comments and verbatim content in the block stack and at the caret", async () => {
    const commented = "{% block content %}{% comment %}{% block hidden %}{% endcomment %}{% endblock |";
    expect((await complete(commented))?.options.map((o) => o.label)).toEqual(["content"]);
    const verbatim = "{% block content %}{% verbatim %}{% block hidden %}{% endverbatim %}{% endblock |";
    expect((await complete(verbatim))?.options.map((o) => o.label)).toEqual(["content"]);
    const lineComment = "{% block content %}{# {% block hidden %} #}{% endblock |";
    expect((await complete(lineComment))?.options.map((o) => o.label)).toEqual(["content"]);
    expect(await complete("{% comment %}{% block hidden %}{% endcomment %}{% endblock |")).toBeNull();
    expect(await complete("{% block content %}{% comment %}{% endblock | %}{% endcomment %}")).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{# {% block | #}')).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{% comment %}{% block | %}{% endcomment %}')).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{% verbatim %}{% block | %}{% endverbatim %}')).toBeNull();
    expect(await complete('{% extends "base.html" %}\n{% comment %}{% block |')).toBeNull();
  });

  it("contributes the source through openideaCompletion only in editable Django Template documents", async () => {
    const doc = '{% extends "base.html" %}\n{% block  %}';
    const pos = doc.indexOf("{% block ") + "{% block ".length;
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateBlockCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt<CompletionSource>("openideaCompletion", pos);
    };
    expect(sources({})).toEqual([djangoTemplateBlockCompletion]);
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
    const editor = EditorState.create({ doc, extensions: [djangoTemplateBlockCompletionExtension(context)] });
    const [source] = editor.languageDataAt<CompletionSource>("openideaCompletion", pos);
    const result = await source!(new CompletionContext(editor, pos, true));
    expect(result?.from).toBe(pos);
    expect(result?.options.map((o) => o.label)).toEqual(["content", "sidebar", "title"]);
  });
});
