import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, UnityProjectModel } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  model: vi.fn(),
  cancel: vi.fn(async () => {}),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      unityProjectModel: mocks.model,
      cancelRequest: mocks.cancel,
    },
  };
});

import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { diagnosticText, platformsText, referenceTarget } from "./modelView";
import { UnityProjectModelView } from "./UnityProjectModelView";

const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
const MODEL: UnityProjectModel = {
  editorVersion: "6000.0.62f1",
  packageSource: "lockfile",
  packages: [{ name: "com.unity.ugui", version: "2.0.0", source: "builtin", depth: 0 }],
  assemblies: [
    {
      name: "Game",
      rootNamespace: "Game.Core",
      path: "Assets/Core/Game.asmdef",
      guid: "11111111111111111111111111111111",
      references: [
        {
          reference: "GUID:22222222222222222222222222222222",
          kind: "guid",
          resolved: true,
          path: "Assets/UI/UI.asmdef",
          assembly: "UI",
          guid: "22222222222222222222222222222222",
        },
        {
          reference: "Missing",
          kind: "name",
          resolved: false,
          path: null,
          assembly: null,
          guid: null,
        },
      ],
      includePlatforms: ["Editor"],
      excludePlatforms: ["Android"],
      autoReferenced: false,
    },
  ],
  asmrefs: [
    {
      path: "Assets/UI/Shared.asmref",
      guid: "33333333333333333333333333333333",
      reference: {
        reference: "UI",
        kind: "name",
        resolved: true,
        path: "Assets/UI/UI.asmdef",
        assembly: "UI",
        guid: "22222222222222222222222222222222",
      },
    },
  ],
  diagnostics: [
    { kind: "missingMeta", path: "Assets/UI/NoMeta.asmdef" },
    { kind: "unresolvedReference", path: "Assets/Core/Game.asmdef", reference: "Missing" },
    { kind: "duplicateAssemblyName", name: "Dup", paths: ["Assets/A.asmdef", "Assets/B.asmdef"] },
  ],
};

const open = () => {
  useProject.setState({ project: { root: "/Game", unity: {} } as ProjectInfo });
  render(<UnityProjectModelView />);
};

afterEach(() => {
  cleanup();
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

describe("Unity project model", () => {
  it("formats references, platforms and diagnostics", () => {
    expect(
      referenceTarget({
        reference: "GUID:22222222222222222222222222222222",
        kind: "guid",
        resolved: true,
        path: "Assets/UI/UI.asmdef",
        assembly: "UI",
        guid: "22222222222222222222222222222222",
      }),
    ).toBe("UI · Assets/UI/UI.asmdef · GUID:22222222222222222222222222222222");
    expect(
      referenceTarget({
        reference: "Missing",
        kind: "name",
        resolved: false,
        path: null,
        assembly: null,
        guid: null,
      }),
    ).toBe("Unresolved");
    expect(platformsText([], [])).toBe("All platforms");
    expect(platformsText(["Editor"], ["Android"])).toBe("Include: Editor; Exclude: Android");
    expect(diagnosticText({ kind: "missingMeta", path: "Assets/A.asmdef" })).toBe(
      "Missing .meta file: Assets/A.asmdef",
    );
    expect(diagnosticText({ kind: "unresolvedReference", path: "Assets/A.asmdef", reference: "B" })).toBe(
      'Unresolved reference "B" in Assets/A.asmdef',
    );
    expect(
      diagnosticText({ kind: "duplicateAssemblyName", name: "A", paths: ["Assets/A.asmdef", "Assets/B.asmdef"] }),
    ).toBe('Duplicate assembly name "A": Assets/A.asmdef, Assets/B.asmdef');
  });

  it("shows editor version, packages, assemblies, references, diagnostics and the JSON view", async () => {
    mocks.model.mockResolvedValue(ok(MODEL));
    open();
    expect(await screen.findByText("6000.0.62f1")).toBeInTheDocument();
    expect(screen.getByText("Packages/packages-lock.json")).toBeInTheDocument();
    expect(screen.getByText("com.unity.ugui")).toBeInTheDocument();
    expect(screen.getByText("2.0.0")).toBeInTheDocument();
    expect(screen.getByText("Game")).toBeInTheDocument();
    expect(screen.getByText("Game.Core")).toBeInTheDocument();
    expect(screen.getByText("Include: Editor; Exclude: Android")).toBeInTheDocument();
    expect(
      screen.getAllByText("Assets/UI/UI.asmdef · GUID:22222222222222222222222222222222", { exact: false }),
    ).toHaveLength(2);
    expect(screen.getByText("Missing .meta file: Assets/UI/NoMeta.asmdef")).toBeInTheDocument();
    expect(screen.getByText('Unresolved reference "Missing" in Assets/Core/Game.asmdef')).toBeInTheDocument();
    expect(screen.getByText('Duplicate assembly name "Dup": Assets/A.asmdef, Assets/B.asmdef')).toBeInTheDocument();
    expect(screen.getByText("Assets/UI/Shared.asmref", { exact: false })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "JSON" }));
    const json = screen.getByTestId("unity-project-model-json");
    expect(JSON.parse(json.textContent ?? "{}")).toEqual(MODEL);
    expect(json.textContent).toContain('"editorVersion": "6000.0.62f1"');
  });

  it("translates the model without translating assembly names or paths", async () => {
    try {
      await setLocale("zh");
      mocks.model.mockResolvedValue(ok(MODEL));
      open();
      expect(await screen.findByText("编辑器版本")).toBeInTheDocument();
      expect(screen.getByText("Assets/Core/Game.asmdef 中存在未解析的引用“Missing”")).toBeInTheDocument();
      expect(screen.getByText("Game.Core")).toBeInTheDocument();
    } finally {
      cleanup();
      await setLocale("en");
    }
  });

  it("cancels an unfinished scan on refresh and unmount", () => {
    mocks.model.mockImplementation(() => new Promise(() => {}));
    open();
    fireEvent.click(screen.getByRole("button", { name: "Refresh Unity Project Model" }));
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.model.mock.calls[0]![0]);
    cleanup();
    expect(mocks.cancel).toHaveBeenLastCalledWith(mocks.model.mock.calls[1]![0]);
  });

  it("refreshes the model and reports errors", async () => {
    mocks.model.mockResolvedValueOnce(ok(MODEL)).mockResolvedValueOnce(ok({ ...MODEL, editorVersion: "2022.3.62f1" }));
    open();
    await screen.findByText("6000.0.62f1");
    fireEvent.click(screen.getByRole("button", { name: "Refresh Unity Project Model" }));
    expect(await screen.findByText("2022.3.62f1")).toBeInTheDocument();
    expect(mocks.model).toHaveBeenCalledTimes(2);

    mocks.model.mockRejectedValueOnce(new Error("This is not a Unity project"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh Unity Project Model" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This is not a Unity project");
    await waitFor(() => expect(screen.queryByText("2022.3.62f1")).toBeNull());
  });
});
