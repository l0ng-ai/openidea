import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

import type { RunConfig } from "@/platform/ipc";
import { ConfigForm, optionPatch, optionSet } from "./ConfigForm";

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

afterEach(cleanup);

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

  it("keeps elevated and terminal emulation mutually exclusive", () => {
    expect(optionPatch("elevated", true)).toEqual({ elevated: true, emulateTerminal: false });
    expect(optionPatch("elevated", false)).toEqual({ elevated: false });
    expect(optionPatch("emulateTerminal", true)).toEqual({ emulateTerminal: true, elevated: false });
    expect(optionSet(config, "elevated", false)).toBe(false);
    expect(optionSet({ ...config, elevated: true }, "elevated", false)).toBe(true);
  });
});
