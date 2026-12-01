import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { iconMarkup } from "@/ui";
import { useContributions } from "@/workbench/contributions";
import { RepoPicker } from "../RepoPicker";
import { useVcs } from "../store";
import { registerVcsToolWindow } from "../vcsToolWindow";

const initial = useVcs.getState();
afterEach(() => useVcs.setState(initial, true));

const drawingOf = (name: string) => {
  const box = document.createElement("div");
  box.innerHTML = iconMarkup(name) ?? "";
  return box.querySelector("svg")!.innerHTML;
};

describe("which version control system a root is", () => {
  it("names the tool window and its stripe icon after the selected root's system", () => {
    const window = () => useContributions.getState().toolWindows.get("git")!;
    useVcs.setState({ roots: ["/p/app", "/p/wc"], kinds: { "/p/app": "git", "/p/wc": "subversion" }, repo: "/p/app" });
    const dispose = registerVcsToolWindow();
    try {
      expect([window().title, window().icon]).toEqual(["Git", "toolwindow-git"]);
      const content = window().component;
      // A mixed project follows the selected root.
      useVcs.setState({ repo: "/p/wc" });
      expect([window().title, window().icon]).toEqual(["SVN", "subversion"]);
      expect(window().component).toBe(content);
      useVcs.setState({ repo: "/p/app" });
      expect([window().title, window().icon]).toEqual(["Git", "toolwindow-git"]);
    } finally {
      dispose();
    }
    expect(useContributions.getState().toolWindows.has("git")).toBe(false);
  });

  it("has a 20×20 stripe icon of its own", () => {
    expect(iconMarkup("subversion", 20)).toContain('viewBox="0 0 20 20"');
    expect(iconMarkup("subversion", 16)).toContain('viewBox="0 0 16 16"');
  });

  it("shows Subversion's icon for a Subversion root in the repository picker", () => {
    useVcs.setState({ roots: ["/p/app", "/p/wc"], kinds: { "/p/app": "git", "/p/wc": "subversion" } });
    const { container, rerender } = render(<RepoPicker repo="/p/wc" onChange={() => {}} />);
    expect(container.querySelector("svg")?.innerHTML).toBe(drawingOf("subversion"));
    rerender(<RepoPicker repo="/p/app" onChange={() => {}} />);
    const icons = [...container.querySelectorAll("svg")].map((svg) => svg.innerHTML);
    expect(icons).not.toContain(drawingOf("subversion"));
  });
});
