import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as actions from "@/platform/actions";
import * as dotnet from "@/platform/dotnet";
import { useProject } from "@/platform/project";
import { resetSources, useSources } from "./sources";
import { SourcesPanel } from "./SourcesPanel";
import { resetDotnet, useDotnet } from "./store";

afterEach(() => {
  cleanup();
  resetSources();
  resetDotnet();
  useProject.setState({ project: null });
  vi.restoreAllMocks();
});

function show() {
  const run = vi.spyOn(actions, "executeAction").mockResolvedValue(undefined as never);
  useProject.setState({ project: { root: "/w" } as never });
  useDotnet.setState({
    selected: "/w/App.csproj",
    model: { projects: [{ path: "/w/App.csproj" } as never], solutions: [] },
  });
  vi.spyOn(dotnet, "dotnet").mockResolvedValue("");
  useSources.setState({
    project: "/w/App.csproj",
    sources: [
      { name: "local", url: "/feed", enabled: true },
      { name: "priv", url: "https://***@h.example/i.json", enabled: false },
    ],
    configs: [
      { path: "/w/NuGet.Config", scope: "workspace", exists: true },
      { path: "/home/u/NuGet.Config", scope: "user", exists: true },
    ],
    target: "/w/NuGet.Config",
    targetNames: ["local", "priv"],
  });
  render(<SourcesPanel project="/w/App.csproj" />);
  return run;
}

it("shows state and masked URLs, and toggles and removes by name", () => {
  const run = show();
  expect(screen.getByText(/priv.*https:\/\/\*\*\*@h\.example/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Disable" }));
  fireEvent.click(screen.getByRole("button", { name: "Enable" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
  expect(run).toHaveBeenCalledWith("dotnet.sourceChange", { op: "disable", name: "local" });
  expect(run).toHaveBeenCalledWith("dotnet.sourceChange", { op: "enable", name: "priv" });
  expect(run).toHaveBeenCalledWith("dotnet.sourceChange", { op: "remove", name: "local" });
});

it("warns before the user-wide file is the write target and adds a source", async () => {
  const run = show();
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.change(screen.getByLabelText("NuGet.Config file"), { target: { value: "/home/u/NuGet.Config" } });
  expect(screen.getByRole("status").textContent).toMatch(/every project/);
  fireEvent.change(screen.getByLabelText("Source name"), { target: { value: "n" } });
  fireEvent.change(screen.getByLabelText("Source URL or folder"), { target: { value: "/f" } });
  const add = screen.getByRole<HTMLButtonElement>("button", { name: "Add source" });
  await waitFor(() => expect(add.disabled).toBe(false));
  fireEvent.click(add);
  expect(run).toHaveBeenCalledWith("dotnet.sourceChange", { op: "add", name: "n", url: "/f" });
});
