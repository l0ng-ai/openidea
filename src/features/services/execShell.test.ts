import { beforeEach, describe, expect, it, vi } from "vitest";

const executeAction = vi.hoisted(() => vi.fn());
const promptExec = vi.hoisted(() => vi.fn<(container: string) => Promise<string | null>>());
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction,
}));
vi.mock("./dialogs", async (original) => ({ ...(await original<typeof import("./dialogs")>()), promptExec }));
import type { DockerContainer } from "@/platform/ipc";
import type { DockerTarget } from "./model";
import { execHistory, rememberExec } from "./execHistory";
import { nodeMenu } from "./ops";

const target = (state: string): DockerTarget => ({
  conn: "box",
  node: {
    kind: "container",
    key: "container:c1",
    container: {
      id: "c1",
      name: "web",
      image: "app",
      state,
      labels: {},
      composeFiles: [],
    } as unknown as DockerContainer,
  },
});
const item = (label: string, state = "running") =>
  nodeMenu(target(state)).find((i) => "label" in i && i.label === label) as {
    disabled?: boolean;
    run: () => void;
  };

beforeEach(() => executeAction.mockReset());

it("opens a container terminal as the container's user, or as root", () => {
  item("Create Terminal").run();
  item("Create Terminal as Root").run();
  const [own, root] = executeAction.mock.calls.map((c) => c[1]);
  expect(own).toMatchObject({ name: "web" });
  expect(own.args.slice(0, 4)).toEqual(["exec", "-it", "c1", "sh"]);
  expect(root).toMatchObject({ name: "web (root)" });
  expect(root.args.slice(0, 6)).toEqual(["exec", "-it", "-u", "0", "c1", "sh"]);
});

it("needs a running container", () => {
  expect(item("Create Terminal as Root", "exited").disabled).toBe(true);
});

describe("Exec…", () => {
  const exec = async (command: string | null) => {
    promptExec.mockResolvedValueOnce(command);
    item("Exec…").run();
    await vi.waitFor(() => expect(promptExec).toHaveBeenCalledWith("web"));
    await Promise.resolve();
  };

  beforeEach(() => {
    promptExec.mockReset();
    localStorage.clear();
  });

  it("runs the command by itself in a tab that stays open", async () => {
    await exec(`sh -c 'ls "$HOME" | wc -l' ""`);
    expect(executeAction).toHaveBeenCalledExactlyOnceWith("terminal.runCommand", {
      program: "docker",
      args: ["exec", "-it", "c1", "sh", "-c", 'ls "$HOME" | wc -l', ""],
      name: "web: sh",
      keepOpen: true,
    });
  });

  it("does nothing when cancelled", async () => {
    await exec(null);
    expect(executeAction).not.toHaveBeenCalled();
    expect(execHistory()).toEqual([]);
  });

  it("needs a running container", () => {
    expect(item("Exec…").disabled).toBe(false);
    expect(item("Exec…", "exited").disabled).toBe(true);
  });

  it("remembers the last 20 commands as typed, newest first and once each", async () => {
    await exec("ls  '/my dir'");
    await exec("env");
    await exec("ls  '/my dir'");
    await exec(" mysql -psecret");
    expect(executeAction.mock.lastCall![1].args.slice(3)).toEqual(["mysql", "-psecret"]);
    expect(execHistory()).toEqual(["ls  '/my dir'", "env"]);
    for (let i = 0; i < 25; i++) rememberExec(`echo ${i}`);
    expect(execHistory()).toHaveLength(20);
    expect(execHistory()[0]).toBe("echo 24");
  });

  it("starts over when the saved commands cannot be read", () => {
    for (const saved of ["{", "null", '{"a":1}']) {
      localStorage.setItem("openidea.services.execCommands", saved);
      expect(execHistory()).toEqual([]);
    }
  });
});
