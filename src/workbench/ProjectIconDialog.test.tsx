import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ProjectIconInfo } from "./projectIcon";
import { ProjectIconDialog, openProjectIconDialog, useProjectIconDialog } from "./ProjectIconDialog";

const state = vi.hoisted(() => ({
  info: {
    kind: "none",
    origin: null,
    source: null,
    url: null,
    suppressed: false,
  } as ProjectIconInfo,
  setSuppressed: vi.fn(),
}));

vi.mock("./projectIcon", () => ({
  useProjectIconInfo: () => state.info,
  useProjectIcon: () => (state.info.suppressed ? null : state.info.url),
  setProjectIconSuppressed: (root: string, value: boolean) => state.setSuppressed(root, value),
}));
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => undefined) }));

beforeEach(() => {
  localStorage.clear();
  useProjectIconDialog.setState({ target: null });
  state.info = { kind: "none", origin: null, source: null, url: null, suppressed: false };
  state.setSuppressed.mockClear();
});

it("shows the detected icon's origin, relative path and data URL summary", () => {
  state.info = {
    kind: "detected",
    origin: "file",
    source: "public/favicon.png",
    url: "data:image/png;base64,aWRlYQ==",
    suppressed: false,
  };
  openProjectIconDialog("/work/app", "app");
  render(<ProjectIconDialog />);
  const dialog = screen.getByRole("dialog", { name: "Project Icon" });
  expect(dialog).toHaveTextContent("Auto-detected");
  expect(dialog).toHaveTextContent("public/favicon.png");
  expect(dialog).toHaveTextContent("data:image/png;base64,… (6 B)");
  expect(dialog.querySelector("img")?.getAttribute("src")).toBe(state.info.url);
});

it("shows a GitHub avatar URL whole and hides the icon for coloured initials", () => {
  const url = "https://github.com/l0ng-ai.png?size=64";
  state.info = { kind: "detected", origin: "github", source: "l0ng-ai/openidea", url, suppressed: false };
  openProjectIconDialog("/work/app", "app");
  render(<ProjectIconDialog />);
  expect(screen.getByRole("dialog")).toHaveTextContent(url);
  fireEvent.click(screen.getByRole("button", { name: "Use Coloured Initials" }));
  expect(state.setSuppressed).toHaveBeenCalledExactlyOnceWith("/work/app", true);
});

it("offers to show the icon again once it is hidden", () => {
  state.info = {
    kind: "detected",
    origin: "file",
    source: "public/favicon.png",
    url: "data:image/png;base64,aWRlYQ==",
    suppressed: true,
  };
  openProjectIconDialog("/work/app", "app");
  render(<ProjectIconDialog />);
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("Icon hidden, showing coloured initials");
  expect(dialog.querySelector("img")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show Project Icon" }));
  expect(state.setSuppressed).toHaveBeenCalledExactlyOnceWith("/work/app", false);
});
