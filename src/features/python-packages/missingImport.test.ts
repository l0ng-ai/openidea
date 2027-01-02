import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDiagnostics } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import type { EditorDiagnostic } from "@/editor/lsp/diagnostics";

const mocks = vi.hoisted(() => ({
  addPackage: vi.fn(),
  fsEntryKind: vi.fn(),
  navResolveModule: vi.fn(),
  notify: vi.fn(),
  reloadLibraries: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = (_: string) => {};
  },
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      fsEntryKind: mocks.fsEntryKind,
      navResolveModule: mocks.navResolveModule,
      sdkPythonAddPackage: mocks.addPackage,
    },
  };
});
vi.mock("@/workbench/tasks", () => ({
  queueTask: (_queue: string, _task: unknown, work: () => Promise<unknown>) => work(),
  upsertTask: () => {},
}));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const missing = () => ({ status: "error" as const, error: { kind: "notFound" as const, message: "not found" } });
const { contributedQuickFixes } = await import("@/editor/api");
const { registerAction } = await import("@/platform/actions");
const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { useProject } = await import("@/platform/project");
const { installMissingPackage, missingImportFixes, missingModule, MODULE_CHECK_BACKSTOP_MS, packageFor } =
  await import("./missingImport");

let unregisterLibraries: () => void;
const views: EditorView[] = [];
beforeEach(() => {
  mocks.addPackage.mockResolvedValue(ok(null));
  mocks.navResolveModule.mockResolvedValue(ok(null));
  mocks.fsEntryKind.mockResolvedValue(missing());
  unregisterLibraries = registerAction({
    id: "libraries.reload",
    title: "Reload External Libraries",
    run: mocks.reloadLibraries,
  });
});
afterEach(() => {
  unregisterLibraries();
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ project: null, settings: null });
  document.body.replaceChildren();
  vi.clearAllMocks();
});

const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

const editor = (path: string, text: string) => {
  const doc: EditorDocContext = { doc: 1, path, language: "python", uiMode: "Python", readOnly: false };
  const view = new EditorView({
    state: EditorState.create({ doc: text, extensions: [missingImportFixes(doc)] }),
    parent: document.body,
  });
  views.push(view);
  return view;
};

function publish(view: EditorView, ...modules: string[]) {
  const text = view.state.doc.toString();
  const diagnostics = modules.map((module): EditorDiagnostic => {
    const from = text.indexOf(module);
    const message = `Import "${module}" could not be resolved`;
    return {
      from,
      to: from + module.length,
      severity: "error",
      message,
      problem: {
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: module.length } },
        severity: "error",
        message,
        source: "pyright",
        code: "reportMissingImports",
      },
    };
  });
  view.dispatch(setDiagnostics(view.state, diagnostics));
}

const offered = (view: EditorView) => contributedQuickFixes(view, 0, view.state.doc.length).map((fix) => fix.label);

describe("missingModule", () => {
  it("reads the module of each type checker's unresolved-import diagnostic", () => {
    expect(missingModule("reportMissingImports", "requests", 'Import "requests" could not be resolved')).toBe(
      "requests",
    );
    expect(
      missingModule(
        "reportMissingModuleSource",
        "yaml.parser",
        'Import "yaml.parser" could not be resolved from source',
      ),
    ).toBe("yaml.parser");
    expect(
      missingModule(
        "missing-source-for-stubs",
        "requests",
        "Stubs for `requests` are bundled with Pyrefly but the source files for the package are not found.",
      ),
    ).toBe("requests");
    expect(missingModule("unresolved-import", "numpy", "Cannot resolve imported module `numpy`")).toBe("numpy");
    expect(missingModule("missing-import", "cv2", "Cannot find module `cv2`")).toBe("cv2");
  });

  it("falls back to the name the message quotes when the range covers more", () => {
    expect(missingModule("unresolved-import", "import torch as t", "Cannot resolve imported module `torch.nn`")).toBe(
      "torch.nn",
    );
  });

  it("leaves out other diagnostics and relative imports", () => {
    expect(missingModule("reportAttributeAccessIssue", "requests", 'Cannot access "x"')).toBeNull();
    expect(missingModule(null, "requests", 'Import "requests" could not be resolved')).toBeNull();
    expect(missingModule("reportMissingImports", ".sibling", 'Import ".sibling" could not be resolved')).toBeNull();
    expect(missingModule("unresolved-import", "..", "Cannot resolve imported module `..utils`")).toBeNull();
  });
});

describe("packageFor", () => {
  it("maps import names to the distributions that provide them", () => {
    expect(packageFor("cv2")).toBe("opencv-python");
    expect(packageFor("PIL")).toBe("Pillow");
    expect(packageFor("yaml")).toBe("PyYAML");
    expect(packageFor("sklearn")).toBe("scikit-learn");
    expect(packageFor("bs4")).toBe("beautifulsoup4");
    expect(packageFor("requests")).toBe("requests");
  });

  it("doesn't offer the unrelated project that has the import's name", () => {
    expect(packageFor("slugify")).toBe("python-slugify");
    expect(packageFor("telegram.ext")).toBe("python-telegram-bot");
    expect(packageFor("jose")).toBe("python-jose");
    expect(packageFor("git")).toBe("GitPython");
    expect(packageFor("github")).toBe("PyGithub");
    expect(packageFor("rest_framework.views")).toBe("djangorestframework");
    expect(packageFor("win32com.client")).toBe("pywin32");
  });

  it("maps a submodule by its top-level package", () => {
    expect(packageFor("yaml.parser")).toBe("PyYAML");
    expect(packageFor("torch.nn.functional")).toBe("torch");
  });

  it("tells apart the projects that share the google package", () => {
    expect(packageFor("google.protobuf")).toBe("protobuf");
    expect(packageFor("google.protobuf.message")).toBe("protobuf");
    expect(packageFor("google.oauth2.credentials")).toBe("google-auth");
    expect(packageFor("google.api.annotations_pb2")).toBe("googleapis-common-protos");
    expect(packageFor("google.api_core.exceptions")).toBe("google-api-core");
    expect(packageFor("google.cloud.storage.blob")).toBe("google-cloud-storage");
    expect(packageFor("googleapiclient.discovery")).toBe("google-api-python-client");
  });

  it("offers nothing for a part of a shared package it doesn't know", () => {
    for (const module of ["google", "google.cloud", "google.protobuffer", "airflow.providers.google.cloud"])
      expect(packageFor(module)).toBeNull();
    expect(packageFor("airflow.models")).toBe("apache-airflow");
  });

  it("prefers a submodule's own project to its package's", () => {
    expect(packageFor("mpl_toolkits.basemap")).toBe("basemap");
    expect(packageFor("mpl_toolkits.mplot3d")).toBe("matplotlib");
  });

  it("offers nothing for the standard library", () => {
    for (const module of ["os", "asyncio", "tomllib", "distutils", "_thread", "xml.missing"])
      expect(packageFor(module)).toBeNull();
  });
});

describe("install package quick fix", () => {
  beforeEach(() => {
    useProject.setState({ project: { root: "/p" } as never, settings: null });
  });

  it("treats a module resolved through the navigation roots as the project's own", async () => {
    mocks.navResolveModule.mockResolvedValue(ok("/p/pkg/owned.py"));
    const view = editor("/p/pkg/app.py", "import owned.sub\n");
    publish(view, "owned.sub");
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledWith("owned", "/p/pkg/app.py"));
    await settled();
    expect(offered(view)).toEqual([]);
    expect(mocks.fsEntryKind).not.toHaveBeenCalled();
  });

  it("offers to install an unresolved third-party module", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    expect(mocks.navResolveModule).toHaveBeenCalledWith("requests", "/p/pkg/app.py");
  });

  it("treats a module in the project's src folder as the project's own", async () => {
    mocks.fsEntryKind.mockImplementation(async (path: string) =>
      path === "/p/src/shared.py" ? ok("file") : missing(),
    );
    const view = editor("/p/pkg/app.py", "import shared\n");
    publish(view, "shared");
    await vi.waitFor(() => expect(mocks.fsEntryKind).toHaveBeenCalledWith("/p/src/shared.py"));
    await settled();
    expect(offered(view)).toEqual([]);
  });

  it("treats a module next to the file as the project's own", async () => {
    mocks.fsEntryKind.mockImplementation(async (path: string) => (path === "/p/pkg/local" ? ok("dir") : missing()));
    const view = editor("/p/pkg/app.py", "import local\n");
    publish(view, "local");
    await vi.waitFor(() => expect(mocks.fsEntryKind).toHaveBeenCalledWith("/p/pkg/local"));
    await settled();
    expect(offered(view)).toEqual([]);
  });

  it("reuses module checks across diagnostics updates", async () => {
    const view = editor("/p/pkg/app.py", "import requests\nimport flask\n");
    publish(view, "requests", "flask");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests", "Install package flask"]));
    const navCalls = mocks.navResolveModule.mock.calls.length;
    const fsCalls = mocks.fsEntryKind.mock.calls.length;
    expect(navCalls).toBe(2);
    expect(fsCalls).toBeGreaterThan(0);
    publish(view, "requests", "flask");
    await settled();
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls);
    expect(mocks.fsEntryKind).toHaveBeenCalledTimes(fsCalls);
    expect(offered(view)).toEqual(["Install package requests", "Install package flask"]);
  });

  it("checks a package once for all its unresolved submodules", async () => {
    const view = editor("/p/pkg/app.py", "import google.auth\nimport google.cloud.storage\n");
    publish(view, "google.auth", "google.cloud.storage");
    await vi.waitFor(() =>
      expect(offered(view)).toEqual(["Install package google-auth", "Install package google-cloud-storage"]),
    );
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(1);
    expect(mocks.navResolveModule).toHaveBeenCalledWith("google", "/p/pkg/app.py");
  });

  it("does not dispatch when the installable packages are unchanged", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const dispatch = vi.spyOn(view, "dispatch");
    publish(view, "requests");
    await settled();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("dispatches when the installable packages change", async () => {
    const view = editor("/p/pkg/app.py", "import requests\nimport flask\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const dispatch = vi.spyOn(view, "dispatch");
    publish(view, "flask");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package flask"]));
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("invalidates module checks when files are created or removed, not when modified", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const navCalls = mocks.navResolveModule.mock.calls.length;

    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/pkg/requests.py"], removed: [] });
    await settled();
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls);

    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/requests.py"], modified: [], removed: [] });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 1));

    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/pkg/requests.py"] });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 2));

    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: ["/p"] });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 3));
  });

  it("keeps module checks when a created or removed path names no cached module", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const navCalls = mocks.navResolveModule.mock.calls.length;
    const dispatch = vi.spyOn(view, "dispatch");

    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/unrelated.py"], modified: [], removed: [] });
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/requests_helper.py"], modified: [], removed: [] });
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/other/unrelated"] });
    emitLocalIdeEvent({ type: "fsChanged", created: ["\\p\\pkg\\unrelated"], modified: [], removed: [] });
    await settled();

    expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls);
    expect(dispatch).not.toHaveBeenCalled();
    expect(offered(view)).toEqual(["Install package requests"]);
  });

  it("drops only the cached checks whose top-level module a created path names", async () => {
    const view = editor("/p/pkg/app.py", "import requests\nimport flask\n");
    publish(view, "requests", "flask");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests", "Install package flask"]));
    mocks.navResolveModule.mockClear();

    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/requests/__init__.py"], modified: [], removed: [] });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(1));
    expect(mocks.navResolveModule).toHaveBeenCalledWith("requests", "/p/pkg/app.py");
    await settled();
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(1);

    publish(view, "requests", "flask");
    await settled();
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(1);
    expect(offered(view)).toEqual(["Install package requests", "Install package flask"]);
  });

  it("refreshes the installable packages after a file is created", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    mocks.fsEntryKind.mockImplementation(async (path: string) =>
      path === "/p/pkg/requests.py" ? ok("file") : missing(),
    );
    const dispatch = vi.spyOn(view, "dispatch");
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/requests.py"], modified: [], removed: [] });
    await vi.waitFor(() => expect(offered(view)).toEqual([]));
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("invalidates module checks when project roots or excluded folders change", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const navCalls = mocks.navResolveModule.mock.calls.length;

    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 1));

    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/pkg"] });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 2));

    useProject.setState({ settings: { projectStructure: {} } as never });
    await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 3));
  });

  it.each(["navResolveModule", "fsEntryKind"] as const)(
    "offers the fix after a failed %s check and checks again",
    async (command) => {
      mocks[command].mockRejectedValueOnce(new Error("ipc unavailable"));
      const view = editor("/p/pkg/app.py", "import requests\n");
      publish(view, "requests");
      await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
      publish(view, "requests");
      await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(2));
    },
  );

  it("re-checks modules after the backstop timeout", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = editor("/p/pkg/app.py", "import requests\n");
      publish(view, "requests");
      await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
      const navCalls = mocks.navResolveModule.mock.calls.length;
      publish(view, "requests");
      await settled();
      expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls);
      await vi.advanceTimersByTimeAsync(MODULE_CHECK_BACKSTOP_MS);
      publish(view, "requests");
      await vi.waitFor(() => expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops watching for changes after the view is destroyed", async () => {
    const view = editor("/p/pkg/app.py", "import requests\n");
    publish(view, "requests");
    await vi.waitFor(() => expect(offered(view)).toEqual(["Install package requests"]));
    const navCalls = mocks.navResolveModule.mock.calls.length;
    views.splice(views.indexOf(view), 1);
    view.destroy();
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/pkg/requests.py"], modified: [], removed: [] });
    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" });
    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: ["/p/pkg"] });
    useProject.setState({ project: { root: "/other" } as never });
    await settled();
    expect(mocks.navResolveModule).toHaveBeenCalledTimes(navCalls);
  });
});

describe("installMissingPackage", () => {
  it("reloads external libraries after installing the package", async () => {
    await installMissingPackage("/p/app.py", "six");
    expect(mocks.addPackage).toHaveBeenCalledWith("/p/app.py", "six", expect.any(Number), expect.anything());
    expect(mocks.reloadLibraries).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
  });

  it("does not reload external libraries when the install fails or is cancelled", async () => {
    mocks.addPackage.mockResolvedValueOnce({ status: "error", error: { kind: "io", message: "no network" } });
    await installMissingPackage("/p/app.py", "six");
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({ level: "error" });
    mocks.addPackage.mockResolvedValueOnce({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
    await installMissingPackage("/p/app.py", "seven");
    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.reloadLibraries).not.toHaveBeenCalled();
  });
});
