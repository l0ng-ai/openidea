/**
 * Visible entries for Move to Editor (#2202): the tab strip button and the
 * tool window header menu offer terminal.moveToEditor for the selected tab.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useContributions } from "@/workbench/contributions";
import { activate } from "./index";
import { useTerminals, type TerminalTab } from "./store";
import styles from "./Terminal.module.css";
import { TerminalTabs } from "./TerminalView";

const spies = vi.hoisted(() => ({ detachTab: vi.fn() }));
const toolWindows = vi.hoisted(() => ({ hide: vi.fn(), show: vi.fn() }));

vi.mock("./loader", async () => {
  const store = await vi.importActual<typeof import("./store")>("./store");
  const runtime = { ...store, loaded: true, detachTab: spies.detachTab };
  return { loadTerminalRuntime: async () => runtime, terminalRuntime: () => runtime };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toolWindowService: () => toolWindows,
}));

const seedTab = (id: string) => {
  const group = useTerminals.getState().layout as string;
  const tab: TerminalTab = {
    id,
    name: "Local",
    generatedName: true,
    customName: null,
    shell: null,
    session: `s-${id}`,
    group,
  };
  useTerminals.setState({ tabs: [tab], selected: { [group]: id }, activeTab: id });
};

beforeEach(() => {
  useProject.setState({ project: { root: "/repo" } as never });
  setContext("projectOpen", true);
});
afterEach(() => {
  vi.clearAllMocks();
  cleanup();
  useProject.setState({ project: null, settings: null });
  useTerminals.setState({ tabs: [], selected: {}, activeTab: null, sessions: {} });
});

describe("Move to Editor entries", () => {
  it("gives the action an icon and lists it in the tool window header menu", () => {
    const deactivate = activate();
    try {
      expect(getAction("terminal.moveToEditor")?.icon).toBe("move-to-editor");
      const tw = useContributions.getState().toolWindows.get("terminal")!;
      expect(tw.headerMenu).toContainEqual({ kind: "action", action: "terminal.moveToEditor" });
    } finally {
      deactivate();
    }
  });

  it("moves the group's selected tab from the tab strip button", async () => {
    const deactivate = activate();
    try {
      seedTab("t1");
      render(<TerminalTabs />);
      const button = screen.getByRole("button", { name: "Move to Editor" });
      expect(button).toBeEnabled();
      fireEvent.click(button);
      await vi.waitFor(() => expect(spies.detachTab).toHaveBeenCalledExactlyOnceWith("t1"));
    } finally {
      deactivate();
    }
  });

  it("disables the tab strip button while the group has no tabs", () => {
    const deactivate = activate();
    try {
      render(<TerminalTabs />);
      expect(screen.getByRole("button", { name: "Move to Editor" })).toBeDisabled();
    } finally {
      deactivate();
    }
  });

  it("right-aligns the tab strip's Move to Editor button", () => {
    const deactivate = activate();
    try {
      seedTab("t1");
      render(<TerminalTabs />);
      expect(screen.getByRole("button", { name: "Move to Editor" })).toHaveClass(styles.moveToEditor!);
    } finally {
      deactivate();
    }
  });
});
