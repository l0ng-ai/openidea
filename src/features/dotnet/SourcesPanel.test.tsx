import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as actions from "@/platform/actions";
import { resetSources, useSources } from "./sources";
import { SourcesPanel } from "./SourcesPanel";

afterEach(() => {
  cleanup();
  resetSources();
  vi.restoreAllMocks();
});

function show() {
  const run = vi.spyOn(actions, "executeAction").mockResolvedValue(undefined as never);
  useSources.setState({
    sources: [
      { name: "local", url: "/feed", enabled: true },
      { name: "priv", url: "https://***@h.example/i.json", enabled: false },
    ],
    configs: [
      { path: "/w/NuGet.Config", scope: "workspace", exists: true },
      { path: "/home/u/NuGet.Config", scope: "user", exists: true },
    ],
    target: "/w/NuGet.Config",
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

it("warns before the user-wide file is the write target and adds a source", () => {
  const run = show();
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.change(screen.getByLabelText("NuGet.Config file"), { target: { value: "/home/u/NuGet.Config" } });
  expect(screen.getByRole("status").textContent).toMatch(/every project/);
  fireEvent.change(screen.getByLabelText("Source name"), { target: { value: "n" } });
  fireEvent.change(screen.getByLabelText("Source URL or folder"), { target: { value: "/f" } });
  fireEvent.click(screen.getByRole("button", { name: "Add source" }));
  expect(run).toHaveBeenCalledWith("dotnet.sourceChange", { op: "add", name: "n", url: "/f" });
});
