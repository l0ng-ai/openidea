import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getContext } from "./context";
import { executeAction, isActionKeyEnabled, registerAction } from "./actions";
import { commands } from "./ipc";
import {
  basename,
  closeProject,
  dirname,
  loadSettings,
  openLightEdit,
  openLightEditUntitled,
  openProject,
  provideProjectDraftFlush,
  relativeDir,
  useProject,
} from "./project";
import { confirmProjectTrust } from "./projectTrust";
// openProject imports it on demand: loaded here, a slow load does not count against the tests' timeouts.
import "./keymap";

vi.mock("./projectTrust", () => ({ confirmProjectTrust: vi.fn(async () => {}) }));
vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  commands: {
    openProject: vi.fn(),
    closeProject: vi.fn(),
    projectCurrent: vi.fn(),
    lightEditOpen: vi.fn(),
    lightEditOpenUntitled: vi.fn(),
    settingsGet: vi.fn(),
  },
}));

type BackendProject = NonNullable<Awaited<ReturnType<typeof commands.projectCurrent>>>;
const old: BackendProject = {
  root: "/old",
  name: "old",
  displayName: "old",
  trusted: true,
  isGit: false,
  settings: {} as BackendProject["settings"],
};
const next: BackendProject = { ...old, root: "/new", name: "new", displayName: "new" };

function openReply() {
  type Reply = Awaited<ReturnType<typeof commands.openProject>>;
  let resolve!: (reply: Reply) => void;
  const promise = new Promise<Reply>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: old, settings: old.settings, lightEdit: false, opening: false, openingPath: null });
});
afterEach(() => useProject.setState({ project: null, settings: null, opening: false, openingPath: null }));

type BackendSettings = Awaited<ReturnType<typeof commands.settingsGet>>;
const withImage = (path: string) => ({ appearance: { backgroundImage: { path } } }) as BackendSettings;

it("keeps an opened project's settings when an earlier read answers after it", async () => {
  useProject.setState({ project: null, settings: null });
  let answer!: (settings: BackendSettings) => void;
  vi.mocked(commands.settingsGet).mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const reading = loadSettings();
  const settings = withImage("/pics/project.png");
  vi.mocked(commands.openProject).mockResolvedValue({ status: "ok", data: { ...next, settings } });
  await openProject(next.root);
  answer(withImage(""));
  await reading;
  expect(useProject.getState().settings).toBe(settings);
});

it("returns to the global settings when the project closes", async () => {
  const global = withImage("/pics/all.png");
  vi.mocked(commands.settingsGet).mockResolvedValue(global);
  await closeProject();
  expect(useProject.getState()).toMatchObject({ project: null, settings: global });
});

it("returns to the global settings when a failed open leaves no project", async () => {
  const global = withImage("/pics/all.png");
  vi.mocked(commands.openProject).mockRejectedValue(new Error("cannot open project"));
  vi.mocked(commands.projectCurrent).mockResolvedValue(null);
  vi.mocked(commands.settingsGet).mockResolvedValue(global);
  await expect(openProject(next.root)).rejects.toThrow("cannot open project");
  expect(useProject.getState()).toMatchObject({ project: null, settings: global });
});

it("closes the project even when the settings cannot be read", async () => {
  vi.spyOn(console, "warn").mockImplementationOnce(() => {});
  vi.mocked(commands.settingsGet).mockRejectedValue(new Error("unavailable"));
  await closeProject();
  expect(useProject.getState()).toMatchObject({ project: null, settings: old.settings });
});

it("shows the target while opening and blocks actions from both menus and shortcuts", async () => {
  let finish!: (value: Awaited<ReturnType<typeof commands.openProject>>) => void;
  vi.mocked(commands.openProject).mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const opening = openProject(next.root);
  await Promise.resolve();
  expect(useProject.getState()).toMatchObject({ project: old, opening: true, openingPath: next.root });
  const run = vi.fn();
  const action = { id: "test.projectMutation", title: "test", run };
  const dispose = registerAction(action);
  try {
    expect(isActionKeyEnabled(action)).toBe(false);
    expect(await executeAction(action.id)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(isActionKeyEnabled({ ...action, id: "app.quit" })).toBe(true);
    finish({ status: "ok", data: next });
    await opening;
    expect(useProject.getState()).toMatchObject({ project: next, opening: false, openingPath: null });
    expect(getContext().projectOpening).toBe(false);
    expect(await executeAction(action.id)).toBe(true);
  } finally {
    dispose();
  }
});

it.each([old, null, next])("reconciles a failed open with the backend's remaining project: %s", async (current) => {
  vi.mocked(commands.openProject).mockRejectedValue(new Error("cannot open project"));
  vi.mocked(commands.projectCurrent).mockResolvedValue(current && { ...current });
  await expect(openProject(next.root)).rejects.toThrow("cannot open project");
  expect(useProject.getState()).toMatchObject({ project: current, opening: false, openingPath: null });
  if (current === old) expect(useProject.getState().project).toBe(old);
});

it("keeps the current project when an open fails and the backend state is unavailable", async () => {
  vi.mocked(commands.openProject).mockRejectedValue(new Error("cannot open project"));
  vi.mocked(commands.projectCurrent).mockRejectedValue(new Error("query failed"));
  await expect(openProject(next.root)).rejects.toThrow("cannot open project");
  expect(commands.projectCurrent).toHaveBeenCalledOnce();
  expect(useProject.getState().project).toBe(old);
});

it("leaves the current project alone when trust is cancelled", async () => {
  vi.mocked(confirmProjectTrust).mockRejectedValueOnce(new Error("cancelled"));
  await expect(openProject(next.root)).rejects.toThrow("cancelled");
  expect(commands.openProject).not.toHaveBeenCalled();
  expect(useProject.getState()).toMatchObject({ project: old, opening: false, openingPath: null });
});

it("keeps editor input frozen throughout the final draft flush and project open", async () => {
  let finish!: (value: Awaited<ReturnType<typeof commands.openProject>>) => void;
  vi.mocked(commands.openProject).mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const dispose = provideProjectDraftFlush(async () => {
    expect(document.body.hasAttribute("inert")).toBe(true);
    expect(commands.openProject).not.toHaveBeenCalled();
  });
  try {
    const opening = openProject(next.root);
    await vi.waitFor(() => expect(commands.openProject).toHaveBeenCalled());
    expect(document.body.hasAttribute("inert")).toBe(true);
    finish({ status: "ok", data: next });
    await opening;
    expect(document.body.hasAttribute("inert")).toBe(false);
  } finally {
    dispose();
  }
});

it("keeps the active project when the final flush fails before the open command", async () => {
  vi.mocked(commands.projectCurrent).mockRejectedValue(new Error("query failed"));
  const dispose = provideProjectDraftFlush(async () => {
    throw new Error("draft still pending");
  });
  try {
    await expect(openProject(next.root)).rejects.toThrow("draft still pending");
    expect(commands.openProject).not.toHaveBeenCalled();
    expect(commands.projectCurrent).not.toHaveBeenCalled();
    expect(useProject.getState()).toMatchObject({ project: old, opening: false, openingPath: null });
    expect(document.body.hasAttribute("inert")).toBe(false);
  } finally {
    dispose();
  }
});

it.each(["file", "untitled"] as const)(
  "keeps carried draft keys after flushing before a LightEdit %s open",
  async (kind) => {
    const command = kind === "file" ? commands.lightEditOpen : commands.lightEditOpenUntitled;
    const carriedUntitled = { "untitled:Untitled-1": "untitled:Untitled-2" };
    vi.mocked(command).mockResolvedValue({ status: "ok", data: { settings: next.settings, carriedUntitled } });
    const flush = vi.fn(async () => {
      expect(document.body.hasAttribute("inert")).toBe(true);
      expect(command).not.toHaveBeenCalled();
    });
    const dispose = provideProjectDraftFlush(flush);
    try {
      await (kind === "file" ? openLightEdit("/loose.txt") : openLightEditUntitled());
      expect(flush).toHaveBeenCalledOnce();
      expect(command).toHaveBeenCalledOnce();
      expect(useProject.getState()).toMatchObject({
        project: null,
        lightEdit: true,
        lightEditCarriedUntitled: carriedUntitled,
      });
      expect(document.body.hasAttribute("inert")).toBe(false);
    } finally {
      dispose();
      useProject.setState({ lightEdit: false, lightEditCarriedUntitled: undefined });
    }
  },
);

it("serializes overlapping opens and restores input when both have settled", async () => {
  const last = { ...next, root: "/last" };
  const firstReply = openReply();
  const lastReply = openReply();
  vi.mocked(commands.openProject).mockReturnValueOnce(firstReply.promise).mockReturnValueOnce(lastReply.promise);
  const flush = vi.fn(async () => {});
  const dispose = provideProjectDraftFlush(flush);
  const first = openProject(next.root);
  const second = openProject(last.root);
  try {
    await vi.waitFor(() => expect(commands.openProject).toHaveBeenCalledWith(next.root));
    expect(commands.openProject).toHaveBeenCalledTimes(1);
    expect(document.body.hasAttribute("inert")).toBe(true);
    firstReply.resolve({ status: "ok", data: next });
    await first;
    expect(useProject.getState().project).toBe(next);
    await vi.waitFor(() => expect(commands.openProject).toHaveBeenLastCalledWith(last.root));
    expect(document.body.hasAttribute("inert")).toBe(true);
    lastReply.resolve({ status: "ok", data: last });
    await second;
    expect(flush).toHaveBeenCalledTimes(2);
    expect(useProject.getState()).toMatchObject({ project: last, opening: false, openingPath: null });
    expect(document.body.hasAttribute("inert")).toBe(false);
  } finally {
    firstReply.resolve({ status: "ok", data: next });
    lastReply.resolve({ status: "ok", data: last });
    await Promise.allSettled([first, second]);
    document.body.removeAttribute("inert");
    dispose();
  }
});

describe("relativeDir", () => {
  it("is empty for files directly in the project root", () => {
    expect(relativeDir("/p/app", "/p/app/README.md")).toBe("");
  });
  it("is project-relative for nested files", () => {
    expect(relativeDir("/p/app", "/p/app/src/lib/a.ts")).toBe("src/lib");
  });
  it("keeps the absolute directory outside the project", () => {
    expect(relativeDir("/p/app", "/other/x.ts")).toBe("/other");
  });
  it("is empty for files directly in a Windows drive root", () => {
    expect(relativeDir("C:/", "C:/a.txt")).toBe("");
  });
});

describe("basename", () => {
  it("splits POSIX paths on / only", () => {
    expect(basename("/p/src/util.ts")).toBe("util.ts");
    expect(basename("/p/a\\b.ts")).toBe("a\\b.ts");
    expect(basename("README.md")).toBe("README.md");
  });

  it("splits Windows paths on \\ and /", () => {
    expect(basename("C:\\p\\src\\util.ts")).toBe("util.ts");
    expect(basename("C:/p/src/util.ts")).toBe("util.ts");
    expect(basename("\\\\server\\share\\util.ts")).toBe("util.ts");
  });

  it("uses the virtual document name for virtual URIs", () => {
    expect(basename("jdt://contents/x.jar/com/acme/CSV.class?=x")).toBe("CSV.class");
  });
});

describe("dirname", () => {
  it("splits POSIX paths on / only", () => {
    expect(dirname("/p/src/util.ts")).toBe("/p/src");
    expect(dirname("/p/a\\b.ts")).toBe("/p");
    expect(dirname("/util.ts")).toBe("/");
  });

  it("splits Windows paths on \\ and /", () => {
    expect(dirname("C:\\p\\src\\util.ts")).toBe("C:\\p\\src");
    expect(dirname("C:/p/src/util.ts")).toBe("C:/p/src");
    expect(dirname("\\\\server\\share\\util.ts")).toBe("\\\\server\\share");
  });

  it("keeps the trailing separator on a drive letter parent", () => {
    expect(dirname("C:/p")).toBe("C:/");
    expect(dirname("C:\\p")).toBe("C:\\");
    expect(dirname("C:/")).toBe("C:/");
    expect(dirname("C:/a.txt")).toBe("C:/");
  });

  it("stops at a UNC share root", () => {
    expect(dirname("\\\\server\\share")).toBe("\\\\server\\share");
    expect(dirname("\\\\server\\share\\file")).toBe("\\\\server\\share");
  });
});
