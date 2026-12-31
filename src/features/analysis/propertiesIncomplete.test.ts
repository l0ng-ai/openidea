import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, _emitEditorEvent, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { PROPERTIES_INCOMPLETE_INSPECTION as ID } from "@/platform/inspections";
import type { IdeEvent, WorkspaceEdit } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { insertEntry, propertiesEntries, propertiesIncompleteExtension, resourceBundle } from "./propertiesIncomplete";

const host = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readOnly: false,
  fail: false,
  reads: 0,
  edits: [] as WorkspaceEdit[],
  listeners: new Set<(e: unknown) => void>(),
  choose: vi.fn(),
  openFile: vi.fn(async () => {}),
}));

vi.mock("@/workbench/inputDialogs", () => ({ chooseItem: host.choose }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<object>()),
  maybeEditorService: () => ({ openFile: host.openFile }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    onIdeEvent: (type: string, listener: (e: unknown) => void) => {
      const matching = (e: unknown) => (e as IdeEvent).type === type && listener(e);
      host.listeners.add(matching);
      return () => host.listeners.delete(matching);
    },
    commands: {
      ...real.commands,
      fsReadDir: (dir: string) =>
        ok([
          { name: "messages_it.properties", path: `${dir}/messages_it.properties`, kind: "dir" },
          ...[...host.files.keys()].map((path) => ({ name: path.slice(dir.length + 1), path, kind: "file" })),
        ]),
      fsReadTexts: (paths: string[]) => {
        host.reads++;
        if (host.fail) return Promise.resolve({ status: "error", error: { kind: "io", message: "offline" } });
        return ok(paths.map((path) => host.files.get(path) ?? null));
      },
      docOpen: (path: string) => ok({ id: 9, path, text: host.files.get(path), version: 3, readOnly: host.readOnly }),
      docClose: () => ok(null),
      applyWorkspaceEdit: (edit: WorkspaceEdit) => {
        host.edits.push(edit);
        return ok(null);
      },
    },
  };
});

const DIR = "/p/i18n";
const PATH = `${DIR}/messages.properties`;
const FR = `${DIR}/messages_fr.properties`;
const EN = `${DIR}/messages_en.properties`;
const ctx = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({
  path: PATH,
  doc: 1,
  language: "properties",
  uiMode: "Properties files",
  readOnly: false,
  virtual: false,
  ...patch,
});

const views: EditorView[] = [];
function mount(doc: string, context = ctx()) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, extensions: [propertiesIncompleteExtension(context)] }),
  });
  views.push(view);
  return view;
}

const setInspections = (value: Record<string, unknown>) =>
  useProject.setState({ settings: { inspections: { default: value } } } as never);
const messages = (path = PATH) => diagnosticsFor(path).map((d) => d.message);
const reports = (expected: string[], path = PATH) =>
  vi.waitFor(() => expect(messages(path)).toEqual(expected), { timeout: 5000 });
const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
const emit = (event: object) => {
  for (const listener of host.listeners) listener(event);
};
const fsChanged = (modified: string[]) => emit({ type: "fsChanged", created: [], modified, removed: [] });

beforeEach(() => {
  host.files.clear();
  host.readOnly = false;
  host.reads = 0;
  host.edits = [];
  host.choose.mockReset();
  host.openFile.mockClear();
  setInspections({});
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("files of a resource bundle", () => {
  const others = (file: string, ...names: string[]) =>
    resourceBundle(file, [file, ...names]).others.map(({ name, locale }) => `${name} ${locale}`.trim());

  it.each([
    [
      "default file",
      "m.properties",
      ["m_fr.properties", "m_pt_BR.properties"],
      ["m_fr.properties fr", "m_pt_BR.properties pt_BR"],
    ],
    [
      "locale file",
      "m_fr.properties",
      ["m.properties", "m_zh_Hans_CN.properties"],
      ["m.properties", "m_zh_Hans_CN.properties zh_Hans_CN"],
    ],
    ["no default file", "m_fr.properties", ["m_en.properties"], ["m_en.properties en"]],
    ["underscores in the name", "my_app_en.properties", ["my_app.properties", "my.properties"], ["my_app.properties"]],
    ["name ending in a language", "sign_in.properties", ["sign_in_fr.properties"], ["sign_in_fr.properties fr"]],
    [
      "such a name and the shorter one",
      "sign_in.properties",
      ["sign.properties", "sign_in_fr.properties", "sign_de.properties"],
      ["sign_in_fr.properties fr"],
    ],
    ["its translation", "sign_in_fr.properties", ["sign_in.properties"], ["sign_in.properties"]],
    ["region without a default file", "m_zh.properties", ["m_zh_CN.properties"], ["m_zh_CN.properties zh_CN"]],
    [
      "suffix that is no locale",
      "application.properties",
      ["application-fr.properties", "application_dev.properties"],
      [],
    ],
    ["locale Java does not spell so", "m.properties", ["m_FR.properties", "m_pt_br.properties"], []],
    ["other files", "m.properties", ["m_fr.xml", "n_fr.properties", "m_fr.properties.bak"], []],
  ])("%s", (_name, file, names, expected) => expect(others(file, ...names)).toEqual(expected));
});

describe("entries", () => {
  const entries = (text: string) => propertiesEntries(Text.of(text.split("\n")));

  it("reads keys as Java does", () => {
    const text = "# c \\\na=1\n\n  b\\ c : 2\nd=x\\\n  e=y\n! z\nf\\u0041\n\\\\=3\n= 4\nbad\\u00=5\ng=\\";
    expect(entries(text)).toEqual([
      { key: "a", first: 2, last: 2 },
      { key: "b c", first: 4, last: 4 },
      { key: "d", first: 5, last: 6 },
      { key: "fA", first: 8, last: 8 },
      { key: "\\", first: 9, last: 9 },
      { key: "g", first: 12, last: 12 },
    ]);
  });

  it.each([
    ["empty file", "", "b=1\n"],
    ["comments only", "# c", "# c\nb=1\n"],
    ["file of one backslash", "\\", "\\\n\nb=1\n"],
    ["comments and a line break", "# c\n", "# c\nb=1\n"],
    ["sorted keys", "a=1\nc=3\n", "a=1\nb=1\nc=3\n"],
    ["sorted keys, ignoring case", "A=1\nC=3\n", "A=1\nb=1\nC=3\n"],
    ["first of the sorted keys", "# c\nc=1\nd=2\n", "# c\nb=1\nc=1\nd=2\n"],
    ["unsorted keys", "z=1\na=2\n\n# end\n", "z=1\na=2\nb=1\n\n# end\n"],
    ["no final line break", "z=1\na=2", "z=1\na=2\nb=1\n"],
    ["after a continued value", "a=1\\\n  2\n", "a=1\\\n  2\nb=1\n"],
    ["file ending in a backslash", "a=1\\", "a=1\\\n\nb=1\n"],
  ])("inserts into %s", (_name, text, expected) => {
    const doc = Text.of(text.split("\n"));
    const { at, insert, value } = insertEntry(doc, "b", "b=1");
    const result = text.slice(0, at) + insert + text.slice(at);
    expect(result).toBe(expected);
    const line = expected.split("\n")[value.start.line]!;
    expect(line.slice(value.start.col, value.end.col)).toBe("1");
  });
});

it.each([
  ["b", "b=", "b="],
  ["b ", "b=", "b="],
  ["b =", "b =", "b ="],
  ["b 1", "b 1", "b "],
  ["b\\\n  c=1", "b\\\n  c=1", "  c="],
])("puts the caret on the value of %j", (entry, inserted, before) => {
  const { insert, value } = insertEntry(Text.empty, "b", entry);
  expect(insert).toBe(`${inserted}\n`);
  expect(insert.split("\n")[value.start.line]!.slice(0, value.start.col)).toBe(before);
});

describe("property is incomplete", () => {
  it("reports keys other files lack, on the key", async () => {
    host.files.set(PATH, "").set(FR, "a=un\n").set(EN, "a = one\r\nb = two\r\n");
    mount("a=1\n  b\\ c=2\nb=3\n");
    await reports(["Property 'b c' is missing translations in: en, fr", "Property 'b' is missing translations in: fr"]);
    expect(diagnosticsFor(PATH)[0]).toMatchObject({
      severity: "warning",
      code: ID,
      range: { start: { line: 1, col: 2 }, end: { line: 1, col: 6 } },
    });
  });

  it("reports a key only a locale's file has", async () => {
    host.files.set(PATH, "").set(FR, "");
    mount("a=un\n", ctx({ path: FR }));
    await reports(["Property 'a' is missing translations in: default locale"], FR);
  });

  it("reports nothing in complete bundles and single files", async () => {
    host.files.set(PATH, "").set(FR, "a=\n");
    mount("a=1\n");
    await vi.waitFor(() => expect(host.reads).toBe(1));
    await settled();
    expect(messages()).toEqual([]);
    host.files.delete(FR);
    mount("a=1\n");
    await settled();
    expect(messages()).toEqual([]);
    expect(host.reads).toBe(1);
  });

  it("expects a regional file to inherit from its language only", async () => {
    const name = (locale: string) => `${DIR}/messages_${locale}.properties`;
    host.files.set(PATH, "a=1\nb=2\n").set(name("pt"), "a=1\n").set(name("pt_BR"), "").set(name("ptx"), "a=1\nb=2\n");
    mount("a=1\nb=2\n");
    await reports(["Property 'b' is missing translations in: pt, pt_BR"]);
    mount("a=1\nb=2\n", ctx({ path: name("pt") }));
    await vi.waitFor(() => expect(host.reads).toBe(2));
    await settled();
    expect(messages(name("pt"))).toEqual([]);
  });

  it("reads again after a failure", async () => {
    host.files.set(PATH, "").set(FR, "");
    host.fail = true;
    const view = mount("a=1\n");
    await settled();
    expect(messages()).toEqual([]);
    host.fail = false;
    view.dispatch({ changes: { from: 4, insert: "b=2\n" } });
    await vi.waitFor(() => expect(messages()).toHaveLength(2), { timeout: 5000 });
  });

  it("skips a file that can't be read", async () => {
    host.files
      .set(PATH, "")
      .set(FR, "")
      .set(EN, null as never);
    mount("a=1\n");
    await reports(["Property 'a' is missing translations in: fr"]);
  });

  it("follows edits here without rereading, and changes of the other files", async () => {
    host.files.set(PATH, "").set(FR, "a=un\n");
    const view = mount("a=1\n");
    await vi.waitFor(() => expect(host.reads).toBe(1));
    view.dispatch({ changes: { from: 4, insert: "b=2\n" } });
    await reports(["Property 'b' is missing translations in: fr"]);
    expect(host.reads).toBe(1);

    host.files.set(FR, "a=un\nb=deux\n");
    fsChanged([PATH, "/p/other/messages_fr.properties", `${DIR}/readme.md`]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(host.reads).toBe(1);
    fsChanged([FR]);
    await reports([]);

    host.files.set(FR, "b=deux\n");
    _emitEditorEvent({ type: "docChanged", doc: 2, path: FR, baseVersion: 1, version: 2, changes: [] });
    await reports(["Property 'a' is missing translations in: fr"]);
  });

  it.each([
    ["a workspace edit", { type: "workspaceEditApplied", id: 1, paths: [FR], moves: [] }],
    ["the backend's edit of an unsaved file", { type: "docPatched", doc: 2, baseVersion: 1, version: 2, changes: [] }],
  ])("follows %s", async (_name, event) => {
    host.files.set(PATH, "").set(FR, "a=un\n");
    mount("a=1\n");
    await vi.waitFor(() => expect(host.reads).toBe(1));
    host.files.set(FR, "");
    emit(event);
    await reports(["Property 'a' is missing translations in: fr"]);
  });

  it("follows the inspection profile", async () => {
    host.files.set(PATH, "").set(FR, "");
    setInspections({ [ID]: { enabled: false } });
    const view = mount("a=1\n");
    await settled();
    expect(host.reads).toBe(0);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]));
    setInspections({ [ID]: { enabled: false } });
    await reports([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("clears its reports when the editor closes", async () => {
    host.files.set(PATH, "").set(FR, "");
    const view = mount("a=1\n");
    await reports(["Property 'a' is missing translations in: fr"]);
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(messages()).toEqual([]);
    expect(host.listeners.size).toBe(0);
  });

  it("only applies to editable .properties files", () => {
    expect(propertiesIncompleteExtension(ctx())).not.toEqual([]);
    for (const patch of [
      { language: "ini" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
      { path: "/p/a.prefs" },
    ])
      expect(propertiesIncompleteExtension(ctx(patch))).toEqual([]);
  });
});

describe("add missing translation", () => {
  async function fix(doc: string, at = 0) {
    const view = mount(doc);
    await vi.waitFor(() => expect(messages()).not.toEqual([]), { timeout: 5000 });
    const fixes = contributedQuickFixes(view, at, at);
    expect(fixes.map((f) => f.label)).toEqual(["Add missing translation"]);
    return { view, run: fixes[0]!.run };
  }

  it("copies the entry to the only file without it and selects the value", async () => {
    host.files.set(PATH, "").set(FR, "a=un\n");
    const { run } = await fix("a=1\n  b\\:c = two \\\n    lines\n", 7);
    await run();
    expect(host.choose).not.toHaveBeenCalled();
    const at = { line: 0, col: 4 };
    expect(host.edits).toEqual([
      {
        files: [
          {
            kind: "edit",
            path: FR,
            version: 3,
            edits: [{ range: { start: at, end: at }, new_text: "\nb\\:c = two \\\n    lines" }],
          },
        ],
      },
    ]);
    expect(host.openFile).toHaveBeenCalledWith(
      FR,
      expect.objectContaining({ focus: true, selection: { line: 1, col: 7, endLine: 2, endCol: 9 } }),
    );
  });

  it("asks which file when several lack the key", async () => {
    host.files.set(PATH, "").set(FR, "").set(EN, "");
    const { run } = await fix("a=1\n");
    host.choose.mockResolvedValueOnce(null);
    await run();
    expect(host.edits).toEqual([]);
    host.choose.mockResolvedValueOnce("messages_fr.properties");
    await run();
    expect(host.choose).toHaveBeenLastCalledWith(
      expect.objectContaining({ items: ["messages_en.properties", "messages_fr.properties"] }),
    );
    expect(host.edits).toMatchObject([{ files: [{ path: FR }] }]);
  });

  it("does not carry a backslash at the end of the file over", async () => {
    host.files.set(PATH, "").set(FR, "b=2\n");
    const { run } = await fix("a=1\\");
    await run();
    expect(host.edits).toMatchObject([{ files: [{ edits: [{ new_text: "a=1\n" }] }] }]);
  });

  it("changes nothing when the file has the key by now, or is read-only", async () => {
    host.files.set(PATH, "").set(FR, "");
    const { run } = await fix("a=1\n");
    host.files.set(FR, "a : un\n");
    await run();
    host.files.set(FR, "");
    host.readOnly = true;
    await run();
    expect(host.edits).toEqual([]);
    expect(host.openFile).not.toHaveBeenCalled();
  });

  it("is offered on the key only", async () => {
    host.files.set(PATH, "").set(FR, "");
    const { view } = await fix("key=1\n");
    expect(contributedQuickFixes(view, 5, 5)).toEqual([]);
    view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(contributedQuickFixes(view, 0, 0)).toEqual([]);
  });
});
