import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig, _channel: unknown) => ({ status: "ok", data: { id: 7, pty: false } })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import { addType, registerRunServiceActions, removeType, revealInServices } from "./services";
import { resetRuns, setServicesRevealer, startRun } from "./store";

const config = (id: string, kind: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind,
  command: kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  openToolWindow: true,
  ...extra,
});

const show = vi.fn();
const selectItem = vi.fn();
const disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  show.mockReset();
  selectItem.mockReset();
  useProject.setState({ settings: null, project: { root: "/p" } as never });
  provideToolWindowService({ show, hide: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  disposers.push(
    registerRunServiceActions(),
    setServicesRevealer(revealInServices),
    registerActions([{ id: "services.selectItem", title: "Select Service Item", run: ({ arg }) => selectItem(arg) }]),
  );
});
afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((d) => d());
  resetRuns();
});

describe("starting a configuration the Services window lists", () => {
  it("selects its node in Services instead of opening the Run tool window", async () => {
    await startRun(config("tomcat:xyjacc", "tomcat"), undefined, undefined, { prepared: true });
    expect(selectItem).toHaveBeenCalledWith({
      key: "run:config:tomcat:xyjacc",
      expandKeys: ["run:type:tomcat"],
      focus: false,
    });
    expect(show).not.toHaveBeenCalledWith("run", expect.anything());
  });

  it("expands the configuration's folder and focuses when the configuration asks for it", async () => {
    await startRun(
      config("boot:api", "spring-boot", { folder: "backend", focusToolWindow: true }),
      undefined,
      undefined,
      {
        prepared: true,
      },
    );
    expect(selectItem).toHaveBeenCalledWith({
      key: "run:config:boot:api",
      expandKeys: ["run:type:spring-boot", "run:folder:spring-boot:backend"],
      focus: true,
    });
    expect(show).not.toHaveBeenCalledWith("run", expect.anything());
  });

  it("opens Run for a type not added to Services", async () => {
    await startRun(config("npm:dev", "npm"), undefined, undefined, { prepared: true });
    expect(selectItem).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith("run", false);
  });

  it("opens Run once the type is removed from Services, and Services again once it is added back", async () => {
    removeType("tomcat");
    await startRun(config("tomcat:a", "tomcat"), undefined, undefined, { prepared: true });
    expect(selectItem).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith("run", false);
    addType("tomcat");
    show.mockReset();
    await startRun(config("tomcat:b", "tomcat"), undefined, undefined, { prepared: true });
    expect(selectItem).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalledWith("run", expect.anything());
  });

  it("opens Run for a configuration removed from Services", async () => {
    localStorage.setItem("openidea.services.runHidden:/p", JSON.stringify({ tomcat: ["tomcat:hidden"] }));
    await startRun(config("tomcat:hidden", "tomcat"), undefined, undefined, { prepared: true });
    expect(selectItem).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith("run", false);
  });

  it("leaves the windows alone when the start asks not to show one", async () => {
    await startRun(config("tomcat:quiet", "tomcat"), undefined, undefined, { prepared: true, show: false });
    expect(selectItem).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it("falls back to Run without the Services feature", async () => {
    disposers.pop()!();
    await startRun(config("tomcat:solo", "tomcat"), undefined, undefined, { prepared: true });
    expect(show).toHaveBeenCalledWith("run", false);
  });
});
