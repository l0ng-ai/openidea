import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "@/bindings";
import { BranchFilterPopup } from "../BranchFilterPopup";
import { useFavoriteBranches } from "../branchOps";

const branch = (name: string, extra: Partial<Branch> = {}) =>
  ({ name, remote: false, current: false, ...extra }) as Branch;

const branches = [
  branch("main", { current: true }),
  branch("feature/demo"),
  branch("origin/HEAD", { remote: true }),
  branch("origin/develop", { remote: true }),
];

function renderPopup(onSelect = vi.fn()) {
  render(
    <BranchFilterPopup
      anchor={document.body}
      branches={branches}
      selected={["main"]}
      onSelect={onSelect}
      onSelectMany={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  return { input: screen.getByRole("textbox", { name: "Search branches" }), onSelect };
}

const rowTexts = () => screen.getAllByRole("option").map((o) => o.textContent);

afterEach(() => {
  localStorage.clear();
  useFavoriteBranches.setState(useFavoriteBranches.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("branch filter popup", () => {
  it("lists HEAD and the favorites, with Local and Remote collapsed until opened; no remote HEAD", () => {
    renderPopup();
    // `main` is a favorite by default.
    expect(screen.getByText("Favorites")).toBeTruthy();
    expect(rowTexts()).toEqual(["HEAD (Current Branch)", "main", "Local", "Remote"]);
    fireEvent.click(screen.getByText("Remote"));
    expect(screen.getByText("Remote").closest("[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("origin/develop")).toBeTruthy();
    expect(screen.queryByText("origin/HEAD")).toBeNull();
  });

  it("shows the user's favorite branches, local and remote, under Favorites by name", () => {
    localStorage.setItem("openidea.vcs.favoriteBranches:", JSON.stringify(["origin/develop", "feature/demo"]));
    renderPopup();
    expect(rowTexts()).toEqual(["HEAD (Current Branch)", "feature/demo", "origin/develop", "Local", "Remote"]);
    const input = screen.getByRole("textbox", { name: "Search branches" });
    // Right opens a group on the keyboard, Left closes it. Inside, the current branch, then favorites.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(rowTexts()).toEqual([
      "HEAD (Current Branch)",
      "feature/demo",
      "origin/develop",
      "Local",
      "main",
      "feature/demo",
      "Remote",
    ]);
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(rowTexts()).toEqual(["HEAD (Current Branch)", "feature/demo", "origin/develop", "Local", "Remote"]);
  });

  it("searches case-insensitively and hides groups without a match", () => {
    const { input, onSelect } = renderPopup();
    fireEvent.change(input, { target: { value: "DEVELOP" } });
    expect(screen.getByText("Remote")).toBeTruthy();
    expect(screen.queryByText("Local")).toBeNull();
    expect(screen.queryByText("main")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("origin/develop");
  });

  it("moves over section headers with the arrow keys", () => {
    const { input, onSelect } = renderPopup();
    // HEAD → (Favorites header skipped) → main
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenLastCalledWith("main");
  });

  it("highlights word-start matches and shows an empty state", () => {
    const { input } = renderPopup();
    fireEvent.change(input, { target: { value: "fde" } });
    // `f` of feature, `de` of demo.
    expect([...document.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["f", "de"]);
    // Scattered letters don't match (#9141): they would bury the branch the query names.
    fireEvent.change(input, { target: { value: "fdm" } });
    expect(screen.getByText("No matching branches")).toBeTruthy();
    fireEvent.change(input, { target: { value: "missing" } });
    expect(screen.getByText("No matching branches")).toBeTruthy();
  });

  it("grows an opened group down to the window's bottom edge, keeping the usual limit with less room", () => {
    const many = [branch("main", { current: true }), ...Array.from({ length: 40 }, (_, i) => branch(`feature-${i}`))];
    const list = () => screen.getByRole("listbox", { name: "Branches" }).parentElement!;
    // No layout in jsdom: a 1000 px window, and a popup 80 px taller than its list.
    vi.stubGlobal("innerHeight", 1000);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-popup") ? 80 + parseFloat(list().style.height) : 0;
    });
    const open = (anchorBottom: number) => {
      const anchor = document.createElement("button");
      anchor.getBoundingClientRect = () => ({ bottom: anchorBottom }) as DOMRect;
      const view = render(
        <BranchFilterPopup
          anchor={anchor}
          branches={many}
          selected={[]}
          onSelect={vi.fn()}
          onSelectMany={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText("Local"));
      return view;
    };

    // 1000 - 100 (anchor) - 10 (popup margins) - 80 (search, padding, Select…) leaves 810 px.
    open(100);
    expect(list().style.height).toBe("810px");
    cleanup();
    open(700);
    expect(list().style.height).toBe("320px");
  });
});
