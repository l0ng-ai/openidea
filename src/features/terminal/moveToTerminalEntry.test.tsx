/**
 * Visible entry for Move to Terminal: a terminal editor tab carries a header
 * button that sends it, with its running session, back to the Terminal tool window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { useContributions, type EditorInput } from "@/workbench/contributions";
import { CLI_KIND } from "./cli";
import { activate } from "./index";

const spies = vi.hoisted(() => ({ moveEditorToTerminal: vi.fn() }));

vi.mock("./cli", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  moveEditorToTerminal: spies.moveEditorToTerminal,
}));

const cliInput = (key = "cli:r1-x"): EditorInput => ({
  kind: CLI_KIND,
  key,
  data: { name: "Claude Code", command: "claude" },
});

beforeEach(() => {
  useProject.setState({ project: { root: "/repo" } as never });
  setContext("projectOpen", true);
});
afterEach(() => {
  vi.clearAllMocks();
  cleanup();
  useProject.setState({ project: null, settings: null });
});

describe("Move to Terminal entry", () => {
  it("gives the action the move-to-terminal icon", () => {
    const deactivate = activate();
    try {
      expect(getAction("terminal.moveToToolWindow")?.icon).toBe("move-to-terminal");
    } finally {
      deactivate();
    }
  });

  it("renders a header button on a terminal editor tab that moves it back", async () => {
    const deactivate = activate();
    try {
      const kind = useContributions.getState().editorKinds.get(CLI_KIND)!;
      expect(kind.tabActions).toBeDefined();
      const TabActions = kind.tabActions!;
      render(<TabActions input={cliInput()} />);
      fireEvent.click(screen.getByRole("button", { name: "Move to Terminal" }));
      await vi.waitFor(() => expect(spies.moveEditorToTerminal).toHaveBeenCalledExactlyOnceWith("cli:r1-x"));
    } finally {
      deactivate();
    }
  });
});
