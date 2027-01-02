import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import type { commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { resetNavigationModifier } from "@/platform/navigationModifier";

const fsEntryKind = vi.hoisted(() => vi.fn<typeof commands.fsEntryKind>());
const openUrl = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/platform/openUrl", async (orig) => ({ ...(await orig<object>()), openExternalUrl: openUrl }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const none = async () => ({ status: "ok" as const, data: [] });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      fsEntryKind,
      lspGoto: none,
      lspGotoDefinition: async () => ({ status: "ok" as const, data: { targets: [], origin: null } }),
      lspDocumentLinks: none,
      lspHighlights: none,
    },
  };
});

const { workflowUsesAt, workflowUsesReference } = await import("./githubWorkflows");
const { navigationExtension } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async () => {});
provideEditorService({ openFile } as never);

const WORKFLOW = "/w/.github/workflows/ci.yml";

function files(...paths: string[]) {
  fsEntryKind.mockImplementation(async (path) =>
    paths.includes(path)
      ? { status: "ok", data: "file" }
      : { status: "error", error: { kind: "notFound", message: `no ${path}` } },
  );
}

/** The reference at `|` in `marked`. */
function follow(marked: string, path = WORKFLOW) {
  const offset = marked.indexOf("|");
  return workflowUsesReference(Text.of(marked.replace("|", "").split("\n")), offset, path);
}

const url = async (value: string) => {
  const ref = await follow(`    - uses: |${value}`);
  return ref?.kind === "url" ? ref.url : ref;
};

beforeEach(() => {
  vi.clearAllMocks();
  files();
});

describe("uses: on GitHub", () => {
  it("opens the version of the action, its folder or the reusable workflow", async () => {
    expect(await url("actions/checkout@v4")).toBe("https://github.com/actions/checkout/tree/v4");
    expect(await url("github/codeql-action/init@releases/v3")).toBe(
      "https://github.com/github/codeql-action/tree/releases/v3/init",
    );
    expect(await url("octo-org/ci.tools/.github/workflows/build.yml@main")).toBe(
      "https://github.com/octo-org/ci.tools/blob/main/.github/workflows/build.yml",
    );
  });

  it("covers the value only, in quotes and before a comment too", async () => {
    const line = '  - "uses": "actions/checkout@v4" # pinned';
    const from = line.indexOf("actions");
    const at = (offset: number) => workflowUsesAt(Text.of([line]), offset, WORKFLOW);
    const uses = { value: "actions/checkout@v4", from, to: from + 19 };
    expect(at(from)).toEqual(uses);
    expect(at(from + 19)).toEqual(uses);
    expect(at(from - 1)).toBeNull();
    expect(at(line.length)).toBeNull();
  });

  it.each([
    "- uses: docker://al|pine:3.20",
    "- uses: actions/check|out",
    "- uses: check|out@v4",
    "- name: actions/check|out@v4",
    "  reuses: actions/check|out@v4",
    "# - uses: actions/check|out@v4",
    "- uses: 'actions/check|out@v4",
    "- uses: ./my| action",
    "- uses: |",
  ])("has nothing to follow in `%s`", async (line) => {
    expect(await follow(line)).toBeNull();
  });

  const line = "- uses: actions/check|out@v4";
  it.each(["/w/action.yml", "/w/.github/actions/setup/action.yaml", "/w/.github/workflows/a.yaml"])(
    "is read in %s",
    async (path) => {
      expect(await follow(line, path)).toMatchObject({ kind: "url" });
    },
  );
  it.each(["/w/ci.yml", "/w/.github/dependabot.yml", "/w/my-action.yml", "/w/.github/workflows/a.md"])(
    "is not read in %s",
    async (path) => {
      expect(await follow(line, path)).toBeNull();
    },
  );
});

describe("uses: in the repository", () => {
  it("opens the action's file from the repository root", async () => {
    files("/w/.github/actions/setup/action.yml", "/w/build/action.yaml", "/w/action.yml");
    expect(await follow("- uses: ./.github/actions/set|up")).toMatchObject({
      kind: "file",
      path: "/w/.github/actions/setup/action.yml",
    });
    expect(await follow("- uses: ./buil|d/")).toMatchObject({ kind: "file", path: "/w/build/action.yaml" });
    expect(await follow("- uses: .|/")).toMatchObject({ kind: "file", path: "/w/action.yml" });
  });

  it("opens a reusable workflow", async () => {
    files("/w/.github/workflows/release.yml");
    expect(await follow("    uses: ./.github/workflows/rel|ease.yml")).toMatchObject({
      kind: "file",
      path: "/w/.github/workflows/release.yml",
    });
  });

  it("finds the repository of an action file by its .git", async () => {
    files("/w/.git", "/w/setup/action.yml", "/w/tools/setup/action.yml");
    const line = "    - uses: ./set|up";
    expect(await follow(line, "/w/tools/lint/action.yml")).toMatchObject({ kind: "file", path: "/w/setup/action.yml" });
    files("/w/setup/action.yml");
    expect(await follow(line, "/w/tools/lint/action.yml")).toBeNull();
  });

  it("opens the Dockerfile of an action without metadata, and an action in a folder named like a file", async () => {
    fsEntryKind.mockImplementation(async (path) =>
      path === "/w/a.yml"
        ? { status: "ok", data: "dir" }
        : ["/w/docker/Dockerfile", "/w/a.yml/action.yml"].includes(path)
          ? { status: "ok", data: "file" }
          : { status: "error", error: { kind: "notFound", message: `no ${path}` } },
    );
    expect(await follow("- uses: ./dock|er")).toMatchObject({ kind: "file", path: "/w/docker/Dockerfile" });
    expect(await follow("- uses: ./a|.yml")).toMatchObject({ kind: "file", path: "/w/a.yml/action.yml" });
  });

  it("never looks on a network share the workflow is not on", async () => {
    const line = "- uses: ./../oth|er/x";
    expect(await follow(line, "//server/share/.github/workflows/ci.yml")).toMatchObject({ kind: "missing" });
    expect(fsEntryKind).not.toHaveBeenCalled();

    const driveWorkflow = "C:/r/.github/workflows/ci.yml";
    expect(await follow("- uses: ./../../\\evil\\sha|re\\x.yml", driveWorkflow)).toMatchObject({
      kind: "missing",
    });
    expect(fsEntryKind.mock.calls.map(([path]) => path).every((path) => path.startsWith("C:/"))).toBe(true);
    fsEntryKind.mockClear();

    await follow("- uses: ./set|up", "//server/share/r/action.yml");
    expect(fsEntryKind.mock.calls.map(([path]) => path)).toEqual(["//server/share/r/.git", "//server/share/.git"]);
  });

  it("reports an action that does not exist", async () => {
    expect(await follow("- uses: ./.github/actions/g|one")).toMatchObject({
      kind: "missing",
      value: "./.github/actions/gone",
    });
  });
});

describe("⌘-click on uses:", () => {
  let view: EditorView;
  const doc = "steps:\n  - uses: actions/checkout@v4\n  - uses: ./setup\n";

  function open(at: string, context: Partial<EditorDocContext> = {}) {
    usePlatform.setState({ os: "macos" });
    view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          lspDoc.of({ doc: 1, path: WORKFLOW, language: "yaml", uiMode: "YAML", readOnly: false, ...context }),
          navigationExtension(),
        ],
      }),
      parent: document.body,
    });
    vi.spyOn(view, "posAtCoords").mockReturnValue(doc.indexOf(at) + 3);
  }
  const mouse = (type: string) =>
    view.contentDOM.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, metaKey: true }));

  afterEach(() => {
    view.destroy();
    resetNavigationModifier();
    vi.restoreAllMocks();
  });

  it("underlines the whole value and opens it", async () => {
    open("actions/checkout");
    mouse("mousemove");
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-link")?.textContent).toBe("actions/checkout@v4"));
    mouse("mousedown");
    await vi.waitFor(() =>
      expect(openUrl).toHaveBeenCalledWith("https://github.com/actions/checkout/tree/v4", { allowHandlers: true }),
    );
  });

  it("opens an action of the repository in the editor", async () => {
    files("/w/setup/action.yml");
    open("./setup");
    mouse("mousedown");
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledWith("/w/setup/action.yml", { focus: true }));
  });
});
