import { render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { iconMarkup } from "@/ui";
import { useContributions } from "@/workbench/contributions";
import { RepoPicker } from "../RepoPicker";
import { useVcs } from "../store";
import { registerVcsToolWindow } from "../vcsToolWindow";

const initial = useVcs.getState();
afterEach(() => useVcs.setState(initial, true));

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
      // IntelliJ's stripe has the version control icon for every system.
      expect([window().title, window().icon]).toEqual(["SVN", "toolwindow-git"]);
      expect(window().component).toBe(content);
      useVcs.setState({ repo: "/p/app" });
      expect([window().title, window().icon]).toEqual(["Git", "toolwindow-git"]);
    } finally {
      dispose();
    }
    expect(useContributions.getState().toolWindows.has("git")).toBe(false);
  });

  // Issue #7433: the button sat above Terminal; IDEA keeps it last, below Terminal (10) and
  // Problems (30), and below the windows that appear there on use (TODO, Remote Ports: 40).
  it("puts its stripe button last in the bottom group", () => {
    const dispose = registerVcsToolWindow();
    try {
      const window = useContributions.getState().toolWindows.get("git")!;
      expect(window.anchor).toBe("bottom");
      expect(window.order).toBeGreaterThan(40);
    } finally {
      dispose();
    }
  });

  it("has a 20×20 stripe icon of its own", () => {
    expect(iconMarkup("subversion", 20)).toContain('viewBox="0 0 20 20"');
    expect(iconMarkup("subversion", 16)).toContain('viewBox="0 0 16 16"');
  });

  it("offers only Git repositories in the Git dialogs' repository picker", () => {
    useVcs.setState({
      roots: ["/p/app", "/p/lib", "/p/wc"],
      kinds: { "/p/app": "git", "/p/lib": "git", "/p/wc": "subversion" },
    });
    const { container } = render(<RepoPicker repo="/p/wc" onChange={() => {}} />);
    // A working copy has no stash, pull or merge: the first Git repository is chosen instead.
    expect(container.textContent).toContain("app");
    expect(container.textContent).not.toContain("wc");
    useVcs.setState({ roots: ["/p/app", "/p/wc"], kinds: { "/p/app": "git", "/p/wc": "subversion" } });
    expect(render(<RepoPicker repo="/p/app" onChange={() => {}} />).container.textContent).toBe("");
  });
});
