import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

import type { RunConfig } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { ConfigForm, optionPatch, optionSet } from "./ConfigForm";

const initialOs = usePlatform.getState().os;

const config: RunConfig = {
  id: "app",
  name: "app",
  kind: "shell",
  command: "app",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
};

beforeEach(() => usePlatform.setState({ os: "windows" }));

afterEach(() => {
  cleanup();
  usePlatform.setState({ os: initialOs });
  useRemote.setState({ session: null });
});

describe("Run with elevated privileges option", () => {
  it("is offered under Modify options › Operating System instead of a top-level field", async () => {
    const onChange = vi.fn();
    render(<ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={onChange} modifyRequest={0} />);
    expect(screen.queryByRole("checkbox", { name: "Run with elevated privileges" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    const item = await screen.findByRole("menuitemcheckbox", { name: "Run with elevated privileges" });
    expect(item).toBeTruthy();
    fireEvent.click(item);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ elevated: true, emulateTerminal: false })),
    );
  });

  it("is hidden on unsupported platforms unless it is already set", async () => {
    usePlatform.setState({ os: "linux" });
    render(<ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={vi.fn()} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    expect(screen.queryByRole("menuitemcheckbox", { name: "Run with elevated privileges" })).toBeNull();
    cleanup();

    usePlatform.setState({ os: "linux" });
    render(
      <ConfigForm
        config={{ ...config, elevated: true }}
        all={[]}
        type={undefined}
        errors={{}}
        onChange={vi.fn()}
        modifyRequest={0}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Run with elevated privileges" })).toBeTruthy();
    cleanup();

    usePlatform.setState({ os: "macos" });
    render(<ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={vi.fn()} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Run with elevated privileges" })).toBeTruthy();
  });

  it.each([
    ["linux", true],
    ["windows", true],
    ["macos", true],
  ])("follows the remote host's system: %s", (os, offered) => {
    useRemote.setState({ session: { os, root: "/p" } as never });
    render(<ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={vi.fn()} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    const item = screen.queryByRole("menuitemcheckbox", { name: "Run with elevated privileges" });
    expect(!!item).toBe(offered);
  });

  it("keeps elevated and terminal emulation mutually exclusive", () => {
    expect(optionPatch("elevated", true)).toEqual({ elevated: true, emulateTerminal: false });
    expect(optionPatch("elevated", false)).toEqual({ elevated: false });
    expect(optionPatch("emulateTerminal", true)).toEqual({ emulateTerminal: true, elevated: false });
    expect(optionSet(config, "elevated", false)).toBe(false);
    expect(optionSet({ ...config, elevated: true }, "elevated", false)).toBe(true);
  });
});
