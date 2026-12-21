import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { LanguageInfo, RunConfig } from "@/platform/ipc";

const languages = vi.hoisted(() => {
  const lang = (id: string, name: string, debugAdapter?: string): LanguageInfo => ({
    id,
    name,
    extensions: [],
    uiMode: null,
    lineComment: null,
    blockComment: null,
    indent: null,
    debuggable: !!debugAdapter,
    debugAdapter,
  });
  return vi.fn(async () => [
    lang("csharp", "C#", "netcoredbg"),
    lang("dotnet-mobile", ".NET Mobile", "mono-dap"),
    lang("toy", "Toy"),
  ]);
});

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, languages } };
});

import { ConfigForm } from "./ConfigForm";

const cfg = (extra: Partial<RunConfig> = {}): RunConfig => ({
  id: "app",
  name: "app",
  kind: "shell",
  command: "x",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

describe("Debug adapter of the configuration form", () => {
  it("offers the adapters language definitions configure", async () => {
    const onChange = vi.fn();
    render(<ConfigForm config={cfg()} all={[]} type={undefined} errors={{}} onChange={onChange} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Debug adapter" }));
    const list = screen.getByRole("listbox");
    const mono = await within(list).findByRole("option", { name: "mono-dap (.NET Mobile)" });
    // Built-in adapters keep their own label, once.
    expect(within(list).getAllByRole("option", { name: /^netcoredbg/ })).toHaveLength(1);
    fireEvent.click(mono);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ debugAdapter: "mono-dap" }));
  });

  it("names a configured language adapter instead of flagging it as unknown", async () => {
    render(
      <ConfigForm
        config={cfg({ debugAdapter: "mono-dap" })}
        all={[]}
        type={undefined}
        errors={{}}
        onChange={vi.fn()}
        modifyRequest={0}
      />,
    );
    const select = screen.getByRole("button", { name: "Debug adapter" });
    await vi.waitFor(() => expect(select.textContent).toContain("mono-dap (.NET Mobile)"));
    expect(select.textContent).not.toContain("no launch template");
  });
});
