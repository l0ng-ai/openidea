import { expect, it } from "vitest";
import type { PhoneHost } from "@/platform/phoneWorkspace";
import { projectAt } from "./catalog";

it("names the SSH host of a dev container as it names the host's own projects", () => {
  const host: PhoneHost = { id: "desk", name: "Desk", transport: "iroh" } as PhoneHost;
  const names = { ssh: { "cfg-7f3a": "Studio" }, iroh: {} };
  const at = (path: string) => projectAt(host, path, undefined, names);
  expect(at("ssh://cfg-7f3a/srv/app").hostName).toBe("Studio");
  const container = at("ssh-devcontainer://cfg-7f3a:%2Fsrv%2Fapp:/workspaces/app");
  expect(container.hostName).toBe("Studio");
  expect(container.displayPath).toBe("/workspaces/app");
});
