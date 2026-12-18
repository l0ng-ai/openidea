import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { provideNotificationService, type ServiceContext } from "@/workbench/contributions";

const { promptInput, saveEditedConfigs, notify } = vi.hoisted(() => ({
  promptInput: vi.fn(),
  saveEditedConfigs: vi.fn(),
  notify: vi.fn(),
}));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput }));
vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  saveEditedConfigs,
}));

import {
  addType,
  readHidden,
  registerRunServiceActions,
  runServiceProvider,
  runServiceSelection,
  setConfigsFolder,
} from "./services";
import { useRun } from "./store";

const config = (id: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "npm",
  command: "npm",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

const service = (id: string, provider = "runConfigurations"): ServiceContext => ({
  provider,
  id,
  kind: "npm",
  name: id,
  running: false,
  runConfigurationId: provider === "runConfigurations" ? id : undefined,
});

const labels = (items: MenuItem[]) =>
  items.flatMap((e) => (e.kind === "separator" || e.kind === "header" || e.kind === "action" ? [] : [e.label]));
const entry = (items: MenuItem[], label: string) =>
  items.find((e) => e.kind !== "separator" && e.kind !== "header" && e.kind !== "action" && e.label === label) as
    | { run: () => void; disabled?: boolean }
    | undefined;

const folders = () => Object.fromEntries(useRun.getState().configs.map((c) => [c.id, c.folder ?? null]));
const saved = () => saveEditedConfigs.mock.calls.map((call) => call[0] as RunConfig[]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let disposeActions: () => void;
beforeEach(() => {
  disposeActions = registerRunServiceActions();
  provideNotificationService({ notify });
  notify.mockReset();
  localStorage.clear();
  useProject.setState({ project: { root: "/groups" } as never });
  addType("npm");
  promptInput.mockReset();
  // Saving reloads the list: the saved draft becomes the configurations.
  saveEditedConfigs.mockReset().mockImplementation(async (draft: RunConfig[]) => {
    await Promise.resolve();
    useRun.setState({ configs: draft });
  });
  useRun.setState({
    configs: [config("api"), config("web", { detected: true }), config("db", { folder: "Infra" }), config("other")],
    sessions: [],
  });
});
afterEach(() => {
  disposeActions();
  useProject.setState({ project: null });
});

describe("Group Configurations… in Services", () => {
  it("is offered once for a selection of run configurations", () => {
    expect(labels(runServiceSelection.menu!([service("api")]))).toEqual(["Group Configurations…"]);
    expect(labels(runServiceSelection.menu!([service("api"), service("web")]))).toEqual(["Group Configurations…"]);
  });

  it("is not offered when the selection holds another provider's service or a configuration no longer listed", () => {
    expect(runServiceSelection.menu!([service("api"), service("c1", "docker")])).toEqual([]);
    expect(runServiceSelection.menu!([service("deleted")])).toEqual([]);
    expect(runServiceSelection.menu!([])).toEqual([]);
  });

  it("moves every selected configuration into the named folder, a detected one becoming saved", async () => {
    promptInput.mockResolvedValue("Backend");
    entry(runServiceSelection.menu!([service("api"), service("web")]), "Group Configurations…")!.run();
    await settle();
    expect(promptInput).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Group Configurations", label: "Group name:", initial: "" }),
    );
    expect(saveEditedConfigs).toHaveBeenCalledTimes(1);
    const draft = saved()[0]!;
    expect(draft.find((c) => c.id === "api")).toMatchObject({ folder: "Backend", detected: false });
    expect(draft.find((c) => c.id === "web")).toMatchObject({ folder: "Backend", detected: false });
    expect(folders()).toEqual({ api: "Backend", web: "Backend", db: "Infra", other: null });
  });

  it("proposes the selection's folder when they share one", async () => {
    useRun.setState({ configs: [config("a", { folder: "Infra" }), config("b", { folder: "Infra" })] });
    promptInput.mockResolvedValue(null);
    entry(runServiceSelection.menu!([service("a"), service("b")]), "Group Configurations…")!.run();
    await settle();
    expect(promptInput).toHaveBeenCalledWith(expect.objectContaining({ initial: "Infra" }));
  });

  it("saves nothing when cancelled, when nothing changes or after the project changed", async () => {
    promptInput.mockResolvedValue(null);
    entry(runServiceSelection.menu!([service("api")]), "Group Configurations…")!.run();
    await settle();
    promptInput.mockResolvedValue("Infra");
    entry(runServiceSelection.menu!([service("db")]), "Group Configurations…")!.run();
    await settle();
    let answer!: (name: string) => void;
    promptInput.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    entry(runServiceSelection.menu!([service("api")]), "Group Configurations…")!.run();
    useProject.setState({ project: { root: "/elsewhere" } as never });
    answer("Backend");
    await settle();
    expect(saveEditedConfigs).not.toHaveBeenCalled();
  });
});

describe("Ungroup in Services", () => {
  const folderNode = { key: "run:folder:npm:Infra", label: "Infra", icon: "folder" };

  it("is on a folder only", () => {
    expect(labels(runServiceProvider.menu!(folderNode))).toContain("Ungroup");
    expect(labels(runServiceProvider.menu!({ key: "run:type:npm", label: "npm", icon: "" }))).not.toContain("Ungroup");
    expect(labels(runServiceProvider.menu!({ key: "run:config:api", label: "api", icon: "" }))).not.toContain(
      "Ungroup",
    );
  });

  it("moves the folder's configurations up to their type, those removed from Services too", async () => {
    useRun.setState({
      configs: [
        config("db", { folder: "Infra" }),
        config("cache", { folder: "Infra" }),
        config("x", { folder: "X" }),
        config("other-kind", { kind: "gradle", folder: "Infra" }),
      ],
    });
    entry(
      runServiceProvider.menu!({ key: "run:config:cache", label: "cache", icon: "" }),
      "Remove from Services",
    )!.run();
    await settle();
    expect(readHidden("/groups")).toEqual({ npm: ["cache"] });
    entry(runServiceProvider.menu!(folderNode), "Ungroup")!.run();
    await settle();
    expect(folders()).toEqual({ db: null, cache: null, x: "X", "other-kind": "Infra" });
  });

  it("is disabled on a folder left with no listed configuration", () => {
    useRun.setState({ configs: [config("x", { folder: "X" })] });
    expect(entry(runServiceProvider.menu!(folderNode), "Ungroup")!.disabled).toBe(true);
  });

  it("reports a save that failed", async () => {
    saveEditedConfigs.mockRejectedValueOnce(new Error("disk full"));
    entry(runServiceProvider.menu!(folderNode), "Ungroup")!.run();
    await settle();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot save run configurations", body: "disk full" }),
    );
    expect(folders().db).toBe("Infra");
  });

  it("applies moves one after another, each on the list the previous one saved", async () => {
    useRun.setState({ configs: [config("db", { folder: "Infra" }), config("x", { folder: "X" })] });
    const first = setConfigsFolder(["db"], null);
    const second = setConfigsFolder(["x"], null);
    await Promise.all([first, second]);
    expect(saveEditedConfigs).toHaveBeenCalledTimes(2);
    expect(folders()).toEqual({ db: null, x: null });
  });

  it("keeps later moves going after a failed save", async () => {
    saveEditedConfigs.mockRejectedValueOnce(new Error("disk full"));
    await expect(setConfigsFolder(["api"], "A")).rejects.toThrow("disk full");
    await setConfigsFolder(["api"], "B");
    expect(folders().api).toBe("B");
  });
});
