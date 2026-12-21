import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { disableRemote, enableRemote } from "@/platform/remote";
import { TerminalTabs } from "./TerminalView";

it("opens the saved desktop configuration directly in a remote project's menu", async () => {
  const run = vi.fn();
  const off = registerAction({ id: "ssh.startSession", title: "Start SSH Session…", run });
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke: async (cmd: string) =>
      cmd === "settings_get_global" ? { ssh: { configs: [{ id: "desk", name: "Build box", host: "b1" }] } } : [],
  });
  enableRemote({
    target: { kind: "wsl", distro: "Ubuntu" },
    root: "/remote",
    host: "Ubuntu",
    os: "linux",
    commands: ["settings_get_global"],
  });
  try {
    render(<TerminalTabs />);
    fireEvent.click(screen.getByRole("button", { name: "New Predefined Session" }));
    fireEvent.click(await screen.findByText("Build box"));
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: "desk" })));
  } finally {
    cleanup();
    off();
    disableRemote();
    vi.unstubAllGlobals();
  }
});
