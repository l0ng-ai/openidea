import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";

const ipc = vi.hoisted(() => ({
  lspWorkspaceSymbols: vi.fn(),
  findSymbols: vi.fn(),
  fsReadText: vi.fn(),
  sdkDetect: vi.fn(),
  cancelRequest: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      lspWorkspaceSymbols: ipc.lspWorkspaceSymbols,
      findSymbols: ipc.findSymbols,
      fsReadText: ipc.fsReadText,
      sdkDetect: ipc.sdkDetect,
      cancelRequest: ipc.cancelRequest,
    },
  };
});

import type { RunConfig, SymbolMatch, WorkspaceSymbol } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ConfigForm } from "./ConfigForm";
import { applicationType } from "./jvmTypes";

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });

const config = (mainClass = ""): RunConfig => ({
  id: "app",
  name: "app",
  kind: "application",
  command: "java",
  args: ["-cp", "${classpath}", ...(mainClass ? [mainClass] : [])],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: "java-debug",
  params: { classpath: "${classpath}", ...(mainClass ? { mainClass } : {}) },
});

const existing: RunConfig = {
  ...config("com.legacy.Boot"),
  id: "legacy",
  name: "legacy",
};
const defaultAll: readonly RunConfig[] = [existing];
const initialConfig = config();
const noop = () => {};

const workspaceSymbol = (name: string, kind: WorkspaceSymbol["kind"], container: string | null): WorkspaceSymbol => ({
  name,
  kind,
  container,
  location: {
    path: `/p/src/main/java/${container?.replaceAll(".", "/")}/${name}.java`,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
  },
});

const indexedSymbol = (name: string, path: string): SymbolMatch => ({
  name,
  kind: "class",
  container: null,
  path,
  relPath: path,
  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
  definition: true,
  score: 1,
  indices: [0],
});

function Form({
  all = defaultAll,
  initial = initialConfig,
  onChange = noop,
}: {
  all?: readonly RunConfig[];
  initial?: RunConfig;
  onChange?: (next: RunConfig) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <ConfigForm
      config={value}
      all={all}
      type={applicationType}
      errors={{}}
      modifyRequest={0}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

const mainClassInput = () => screen.getByLabelText("Main class");
const suggestionValues = () => {
  const id = mainClassInput().getAttribute("list");
  const list = id ? document.getElementById(id) : null;
  return [...(list?.querySelectorAll("option") ?? [])].map((option) => option.getAttribute("value"));
};

beforeEach(() => {
  ipc.lspWorkspaceSymbols.mockReset();
  ipc.findSymbols.mockReset();
  ipc.fsReadText.mockReset();
  ipc.sdkDetect.mockReset();
  ipc.cancelRequest.mockReset();
  ipc.sdkDetect.mockResolvedValue({ status: "ok", data: [] });
  ipc.cancelRequest.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  useProject.setState({ project: null });
});

describe("Application main class suggestions", () => {
  it("queries the project while typing, merges existing configurations and allows selection", async () => {
    ipc.lspWorkspaceSymbols.mockImplementation(() =>
      ok([
        workspaceSymbol("DemoApplication", "class", "com.example"),
        workspaceSymbol("DemoHelper", "method", "com.example"),
        workspaceSymbol("Boot", "class", "com.legacy"),
      ]),
    );
    const onChange = vi.fn();
    render(<Form onChange={onChange} />);
    // Empty input offers only the existing configuration's main class and sends no request.
    expect(suggestionValues()).toEqual(["com.legacy.Boot"]);
    expect(ipc.lspWorkspaceSymbols).not.toHaveBeenCalled();

    fireEvent.change(mainClassInput(), { target: { value: "Demo" } });
    await waitFor(() => expect(suggestionValues()).toEqual(["com.legacy.Boot", "com.example.DemoApplication"]));
    expect(ipc.lspWorkspaceSymbols).toHaveBeenCalledExactlyOnceWith(expect.any(Number), "Demo");
    expect(ipc.findSymbols).not.toHaveBeenCalled();

    fireEvent.change(mainClassInput(), { target: { value: "com.example.DemoApplication" } });
    expect(mainClassInput()).toHaveValue("com.example.DemoApplication");
    expect(onChange.mock.lastCall?.[0].params?.mainClass).toBe("com.example.DemoApplication");
  });

  it("falls back to the index and reads package lines when the language server fails", async () => {
    ipc.lspWorkspaceSymbols.mockRejectedValue(new Error("no Java server"));
    ipc.findSymbols.mockImplementation(() => ok([indexedSymbol("Demand", "/p/src/main/java/com/example/Demand.java")]));
    ipc.fsReadText.mockResolvedValue({ status: "ok", data: "package com.example;\nclass Demand {}" });
    render(<Form />);
    fireEvent.change(mainClassInput(), { target: { value: "Dem" } });
    await waitFor(() => expect(suggestionValues()).toContain("com.example.Demand"));
    expect(ipc.findSymbols).toHaveBeenCalledWith("Dem", "types", 50);
    expect(ipc.fsReadText).toHaveBeenCalledWith("/p/src/main/java/com/example/Demand.java");
  });

  it("stays usable when every suggestion lookup fails", async () => {
    ipc.lspWorkspaceSymbols.mockRejectedValue(new Error("no Java server"));
    ipc.findSymbols.mockRejectedValue(new Error("index unavailable"));
    const onChange = vi.fn();
    render(<Form onChange={onChange} />);
    fireEvent.change(mainClassInput(), { target: { value: "Demo" } });
    await waitFor(() => expect(ipc.findSymbols).toHaveBeenCalled());
    expect(suggestionValues()).toEqual(["com.legacy.Boot"]);
    fireEvent.change(mainClassInput(), { target: { value: "com.example.Typed" } });
    expect(onChange.mock.lastCall?.[0].params?.mainClass).toBe("com.example.Typed");
  });

  it("cancels outdated queries and ignores their late results", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    ipc.lspWorkspaceSymbols
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => ok([workspaceSymbol("Other", "class", "com.example")]));
    render(<Form />);
    fireEvent.change(mainClassInput(), { target: { value: "Demo" } });
    await waitFor(() => expect(ipc.lspWorkspaceSymbols).toHaveBeenCalledTimes(1));
    const firstRequest = ipc.lspWorkspaceSymbols.mock.calls[0]![0];

    fireEvent.change(mainClassInput(), { target: { value: "Other" } });
    await waitFor(() => expect(suggestionValues()).toContain("com.example.Other"));
    expect(ipc.cancelRequest).toHaveBeenCalledWith(firstRequest);

    resolveFirst(ok([workspaceSymbol("DemoApplication", "class", "com.example")]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(suggestionValues()).toEqual(["com.legacy.Boot", "com.example.Other"]);
  });

  it("cancels a pending query when the field closes", async () => {
    let resolvePending: (value: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolvePending = resolve;
    });
    ipc.lspWorkspaceSymbols.mockImplementationOnce(() => pending);
    const { unmount } = render(<Form />);
    fireEvent.change(mainClassInput(), { target: { value: "Demo" } });
    await waitFor(() => expect(ipc.lspWorkspaceSymbols).toHaveBeenCalledTimes(1));
    const request = ipc.lspWorkspaceSymbols.mock.calls[0]![0];
    unmount();
    expect(ipc.cancelRequest).toHaveBeenCalledWith(request);
    resolvePending(ok([workspaceSymbol("DemoApplication", "class", "com.example")]));
  });
});
