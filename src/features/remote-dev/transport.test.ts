import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import * as project from "@/platform/project";
import * as remote from "@/platform/remote";
import { activate } from "./index";

let dispose: () => void;
beforeEach(() => {
  dispose = activate();
  remote.useRemote.setState({
    session: { target: { kind: "iroh", host: "peer" }, root: "/srv/app", host: "box", os: "linux", commands: [] },
  });
});

afterEach(() => {
  dispose();
  remote.useRemote.setState({ session: null });
  vi.restoreAllMocks();
});

const switchToSsh = () => getAction("remote.switchToSsh")!.run({ ctx: getContext(), arg: "box" });

it("leaves dirty editors and the SSH association untouched when the user cancels", async () => {
  const guard = vi.spyOn(project, "confirmLeaveProject").mockResolvedValue(false);
  const connect = vi.spyOn(remote, "switchRemoteTransport").mockResolvedValue();
  const link = vi.spyOn(commands, "irohLinkSsh");
  await switchToSsh();
  expect(guard).toHaveBeenCalledWith(false);
  expect(connect).not.toHaveBeenCalled();
  expect(link).not.toHaveBeenCalled();
});

it("does not remember an SSH configuration rejected by the running server check", async () => {
  vi.spyOn(project, "confirmLeaveProject").mockResolvedValue(true);
  vi.spyOn(remote, "switchRemoteTransport").mockRejectedValue(new Error("different server"));
  const link = vi.spyOn(commands, "irohLinkSsh");
  await expect(switchToSsh()).rejects.toThrow("different server");
  expect(link).not.toHaveBeenCalled();
});
