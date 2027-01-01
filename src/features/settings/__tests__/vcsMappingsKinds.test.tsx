import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iconMarkup } from "@/ui";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsDetectedRoots: vi.fn(async () => ({ status: "ok", data: ["/p"] })),
      vcsRoots: vi.fn(async () => ({
        status: "ok",
        data: [
          { root: "/p", kind: "git" },
          { root: "/p/vendor/sdk", kind: "subversion" },
        ],
      })),
      fsEntryKind: vi.fn(async () => ({ status: "error", error: { kind: "notFound", message: "" } })),
    },
  };
});

import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useSettingsDialog } from "../model/staging";
import { VCS_PAGES } from "../pages/vcs";

const drawingOf = (name: string) => {
  const box = document.createElement("div");
  box.innerHTML = iconMarkup(name) ?? "";
  return box.querySelector("svg")!.innerHTML;
};

beforeEach(() => useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true } as never }));
afterEach(() => useProject.setState({ project: null }));

describe("Directory Mappings with a Subversion working copy", () => {
  it("lists the working copy with Subversion and its icon in the VCS column", async () => {
    const Mappings = VCS_PAGES.find((page) => page.id === "vcs.mappings")!.component!;
    render(<Mappings />);
    const row = (await screen.findByText("sdk")).closest("tr")!;
    const vcs = row.querySelectorAll("td")[1]!;
    expect(within(vcs).getByText("Subversion")).toBeInTheDocument();
    expect(vcs.querySelector("svg")?.innerHTML).toBe(drawingOf("subversion"));
    // The Git root keeps its choice of Git or <none>.
    const git = (await screen.findByText("<Project>")).closest("tr")!;
    expect(within(git).getByLabelText(/VCS of/)).toBeInTheDocument();
    expect(within(git).queryByText("Subversion")).toBeNull();
    // Its row cannot be removed: the mappings do not decide where working copies are.
    fireEvent.click(row);
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    fireEvent.click(git);
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  });
});

describe("Directory Mappings for a folder with both .git and .svn", () => {
  const staged = () =>
    useSettingsDialog.getState().staged["project|vcs.mappings"]?.value as { excluded: string[] } | undefined;
  const saved = useSettingsDialog.getState();
  afterEach(() => useSettingsDialog.setState(saved));

  it("offers Git or Subversion, and Subversion keeps the folder mapped", async () => {
    vi.mocked(commands.vcsDetectedRoots).mockResolvedValue({ status: "ok", data: ["/p", "/p/legacy"] });
    vi.mocked(commands.vcsRoots).mockResolvedValue({
      status: "ok",
      data: [
        { root: "/p", kind: "git" },
        { root: "/p/legacy", kind: "git" },
      ],
    } as never);
    vi.mocked(commands.fsEntryKind).mockImplementation(async (path: string) =>
      path === "/p/legacy/.svn"
        ? { status: "ok", data: "dir" }
        : { status: "error", error: { kind: "notFound" } as never },
    );
    const Mappings = VCS_PAGES.find((page) => page.id === "vcs.mappings")!.component!;
    render(<Mappings />);
    const vcs = await screen.findByRole("button", { name: "VCS of legacy" });
    fireEvent.click(vcs);
    // The menu gains Subversion once the check for `.svn` is back.
    await screen.findByRole("option", { name: "Subversion" });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Git", "Subversion"]);
    fireEvent.click(screen.getByRole("option", { name: "Subversion" }));
    expect(staged()?.excluded).toEqual(["legacy"]);
    // Still a mapped root, now Subversion's, and not removable from the list.
    expect(screen.queryByText("Unregistered roots")).toBeNull();
    expect(screen.getByRole("button", { name: "VCS of legacy" })).toHaveTextContent("Subversion");
    fireEvent.click(screen.getByText("legacy").closest("tr")!);
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    // A folder without .svn keeps Git or <none>.
    fireEvent.click(screen.getByRole("button", { name: "VCS of <Project>" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Git", "<none>"]);
  });
});
