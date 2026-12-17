import { beforeEach, expect, it, vi } from "vitest";

const executeAction = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction,
}));
import type { DockerContainer } from "@/platform/ipc";
import type { DockerTarget } from "./model";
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
