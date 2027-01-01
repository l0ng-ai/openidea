import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";

const { effective, packages } = vi.hoisted(() => ({
  effective: vi.fn(),
  packages: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: { ...actual.commands, sdkPythonEffective: effective, sdkPythonPackages: packages },
  };
});

const { requirementsCompletionExtension, forgetRequirementPackages, packageNameCompletionTarget } =
  await import("./requirementsCompletion");
const { useProject } = await import("@/platform/project");

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const context = (over: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: 1,
  path: "/p/requirements.txt",
  language: "plaintext",
  uiMode: "Requirements",
  readOnly: false,
  ...over,
});
const INSTALLED = [
  { name: "requests", version: "2.31.0" },
  { name: "flask", version: "3.0.0" },
];

function stateFor(doc: string, over: Partial<EditorDocContext> = {}) {
  return EditorState.create({ doc, extensions: [requirementsCompletionExtension(context(over))] });
}

function sourceAt(state: EditorState, pos: number) {
  return state.languageDataAt<(cm: CompletionContext) => Promise<CompletionResult | null>>(
    "openideaCompletion",
    pos,
  )[0];
}

async function complete(state: EditorState, pos: number, view?: EditorView) {
  const source = sourceAt(state, pos);
  expect(source).toBeDefined();
  return source!(new CompletionContext(state, pos, true, view));
}

const views: EditorView[] = [];
beforeEach(() => {
  forgetRequirementPackages();
  effective.mockReset();
  packages.mockReset();
  effective.mockResolvedValue(ok("/p/.venv/bin/python"));
  packages.mockResolvedValue(ok(INSTALLED));
});
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  useProject.setState({ project: null, settings: null });
});

describe("requirements package completion", () => {
  it("offers installed packages with their versions at a package-name position", async () => {
    const state = stateFor("req");
    const result = await complete(state, 3);
    expect(result).toMatchObject({
      from: 0,
      to: 3,
      validFor: /^[A-Za-z0-9._-]*$/,
      options: [
        { label: "requests", detail: "2.31.0", type: "module" },
        { label: "flask", detail: "3.0.0", type: "module" },
      ],
    });
    expect(effective).toHaveBeenCalledWith("/p");
    expect(packages).toHaveBeenCalledWith("/p/.venv/bin/python", false, expect.any(Number));
  });

  it("accepts leading whitespace and an empty requirement line", async () => {
    const indented = stateFor("  req");
    expect(await complete(indented, 5)).toMatchObject({ from: 2, to: 5 });
    const empty = stateFor("# note\n\n");
    expect(await complete(empty, empty.doc.length)).toMatchObject({ from: 8, to: 8 });
    // A comment line ending in a backslash is not a continuation.
    const afterComment = stateFor("# note \\\nreq");
    expect(await complete(afterComment, afterComment.doc.length)).toMatchObject({ from: 9, to: 12 });
  });

  it("caches the effective interpreter and package list per interpreter", async () => {
    const first = await complete(stateFor("req"), 3);
    const second = await complete(stateFor("fla"), 3);
    expect(first?.options.map((o) => o.label)).toEqual(["requests", "flask"]);
    expect(second?.options.map((o) => o.label)).toEqual(["requests", "flask"]);
    expect(effective).toHaveBeenCalledTimes(1);
    expect(packages).toHaveBeenCalledTimes(1);
  });

  it("does not complete outside package-name position", async () => {
    const lines = [
      "# req",
      "-r req",
      "--hash=sha256:abc",
      "requests==2.0",
      'requests ; python_version >= "3.8"',
      "requests ",
      "requests[dev]",
      "./local",
      "../other",
      "git+https://example.com/org/repo.git",
      "requests==1.0 \\",
      "    flask",
    ];
    const doc = lines.join("\n");
    const state = stateFor(doc);
    const positions: number[] = [];
    let offset = 0;
    for (const line of lines) {
      const end = offset + line.length;
      if (!line.startsWith("#") && !line.startsWith("requests==1.0")) positions.push(end);
      offset = end + 1;
    }
    // The continuation line and its package name, plus the starts of comments and paths.
    positions.push(doc.length, doc.indexOf("-r") + 1, doc.indexOf("./local") + 1);
    expect(await Promise.all(positions.map((pos) => complete(state, pos)))).toEqual(positions.map(() => null));
    expect(effective).not.toHaveBeenCalled();
    expect(packages).not.toHaveBeenCalled();
  });

  it("handles no interpreter", async () => {
    effective.mockResolvedValueOnce(ok(null));
    expect(await complete(stateFor("req"), 3)).toBeNull();
    expect(packages).not.toHaveBeenCalled();
  });

  it("handles an empty package list and caches it", async () => {
    packages.mockResolvedValue(ok([]));
    expect(await complete(stateFor("req"), 3)).toBeNull();
    expect(await complete(stateFor("req"), 3)).toBeNull();
    expect(packages).toHaveBeenCalledTimes(1);
  });

  it("retries after a failed package list", async () => {
    packages.mockRejectedValueOnce(new Error("pip failed"));
    expect(await complete(stateFor("req"), 3)).toBeNull();
    expect(await complete(stateFor("req"), 3)).toMatchObject({
      options: [{ label: "requests" }, { label: "flask" }],
    });
    expect(packages).toHaveBeenCalledTimes(2);
  });

  it("does not complete packages for a failed interpreter command", async () => {
    effective.mockRejectedValueOnce(new Error("no project"));
    expect(await complete(stateFor("req"), 3)).toBeNull();
    expect(packages).not.toHaveBeenCalled();
    // The failed effective-interpreter lookup is not cached either.
    expect((await complete(stateFor("req"), 3))?.options).toHaveLength(2);
    expect(packages).toHaveBeenCalledTimes(1);
  });

  it("attaches only to requirements files and editable documents", () => {
    expect(stateFor("req", { path: "/p/notes.txt" }).languageDataAt("openideaCompletion", 3)).toEqual([]);
    expect(stateFor("req", { path: "/p/requirements/prod.in" }).languageDataAt("openideaCompletion", 3)).toEqual([]);
    expect(stateFor("req", { readOnly: true }).languageDataAt("openideaCompletion", 3)).toEqual([]);
    expect(stateFor("req", { virtual: true }).languageDataAt("openideaCompletion", 3)).toEqual([]);
    useProject.setState({ project: { root: "/w/requirements" } as never });
    expect(stateFor("req", { path: "/w/requirements/notes.txt" }).languageDataAt("openideaCompletion", 3)).toEqual([]);
    expect(
      stateFor("req", { path: "/w/requirements/requirements.txt" }).languageDataAt("openideaCompletion", 3),
    ).toHaveLength(1);
  });

  it("finds the completion target only inside the package token", () => {
    const state = stateFor("  req>=1");
    expect(packageNameCompletionTarget(state, 5)).toEqual({ from: 2, to: 5 });
    expect(packageNameCompletionTarget(state, 4)).toBeNull();
    expect(packageNameCompletionTarget(state, 8)).toBeNull();
  });

  it("ignores a result that arrives after the document changed", async () => {
    effective.mockResolvedValue(ok("/p/.venv/bin/python"));
    let resolve!: (value: unknown) => void;
    packages.mockImplementation(() => new Promise((r) => (resolve = r)));
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: "req",
        extensions: [requirementsCompletionExtension(context())],
      }),
    });
    views.push(view);
    const source = sourceAt(view.state, 3)!;
    const pending = source(new CompletionContext(view.state, 3, true, view));
    await vi.waitFor(() => expect(packages).toHaveBeenCalled());
    view.dispatch({ changes: { from: 0, to: 3, insert: "flask" } });
    resolve(ok(INSTALLED));
    expect(await pending).toBeNull();
  });
});
