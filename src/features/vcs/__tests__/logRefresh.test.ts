import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAction, getAction, isActionKeyEnabled } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { registerHistoryActions } from "../historyActions";
import { refreshLogView } from "../logRefresh";
import { useGitLog } from "../logStore";
import { useVcs } from "../store";

const mocks = vi.hoisted(() => ({ loading: false, reloadLog: vi.fn(), refreshLogDetails: vi.fn() }));

vi.mock("../logStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logStore")>()),
  reloadLog: mocks.reloadLog,
  logState: () => ({ loading: mocks.loading }),
}));
vi.mock("../logDetails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logDetails")>()),
  refreshLogDetails: mocks.refreshLogDetails,
}));

const originalLog = useGitLog.getState();
const originalVcs = useVcs.getState();
const originalContext = getContext();
let unregister: (() => void) | undefined;

beforeEach(() => {
  mocks.loading = false;
  mocks.reloadLog.mockReset();
  mocks.refreshLogDetails.mockReset();
  useGitLog.setState({ shownLog: "log", logTabs: [] });
  useVcs.setState({ roots: ["/repo-a", "/repo-b"] });
  setContext("vcsAvailable", true);
  setContext("activeToolWindow", "git");
  unregister = registerHistoryActions();
});

afterEach(() => {
  unregister?.();
  unregister = undefined;
  useGitLog.setState(originalLog);
  useVcs.setState(originalVcs);
  setContext("vcsAvailable", originalContext.vcsAvailable);
  setContext("activeToolWindow", originalContext.activeToolWindow);
});

describe("Git Log refresh", () => {
  it("maps IDEA's action and scopes Refresh's shortcut to Git Log or File History", async () => {
    const action = getAction("vcs.log.refresh")!;
    expect(IDEA_ACTIONS["Vcs.Log.Refresh"]).toBe("vcs.log.refresh");
    expect(intellijWindows[action.id]).toEqual(["Ctrl+F5"]);
    expect(intellijMacos[action.id]).toEqual(["Meta+R"]);
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "git" })).toBe(true);
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "editor", vcsLogFocus: true })).toBe(
      true,
    );
    expect(
      isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "project", projectViewFocus: true }),
    ).toBe(false);

    await executeAction("vcs.log.refresh");
    expect(mocks.reloadLog).toHaveBeenCalledWith({ preserve: true }, "log");
    expect(mocks.refreshLogDetails).toHaveBeenCalledWith(["/repo-a", "/repo-b"]);
  });

  it("refreshes only the visible tab's repositories", () => {
    useGitLog.setState({
      shownLog: "history",
      logTabs: [
        {
          id: "history",
          kind: "history",
          target: "/repo-a/src/a.ts",
          repo: "/repo-a",
          repositories: ["/repo-a", "/repo-b"],
          location: "toolWindow",
          readOnly: false,
        },
      ],
    });
    refreshLogView();
    expect(mocks.reloadLog).toHaveBeenCalledWith({ preserve: true }, "history");
    expect(mocks.refreshLogDetails).toHaveBeenCalledWith(["/repo-a", "/repo-b"]);
  });

  it("ignores refresh while the visible log is already loading", () => {
    mocks.loading = true;
    refreshLogView();
    expect(mocks.reloadLog).not.toHaveBeenCalled();
    expect(mocks.refreshLogDetails).not.toHaveBeenCalled();
  });
});
