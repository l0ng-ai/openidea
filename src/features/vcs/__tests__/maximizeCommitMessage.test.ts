import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "@/bindings";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { registerHistoryActions } from "../historyActions";
import { useGitLog } from "../logStore";

const mocks = vi.hoisted(() => ({ openCommitMessages: vi.fn() }));
vi.mock("../log/CommitMessage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../log/CommitMessage")>()),
  openCommitMessages: mocks.openCommitMessages,
}));

const commit = (id: string, message: string): Commit => ({
  id: id.repeat(40),
  shortId: id.repeat(8),
  parents: [],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: message,
  message,
  refs: [],
});

const originalLog = useGitLog.getState();
let unregister: (() => void) | undefined;

beforeEach(() => {
  mocks.openCommitMessages.mockReset();
  useGitLog.setState({ commits: [], selected: null, selection: [] });
  setContext("vcsAvailable", true);
  setContext("activeToolWindow", "git");
  unregister = registerHistoryActions();
});

afterEach(() => {
  unregister?.();
  unregister = undefined;
  useGitLog.setState(originalLog);
  setContext("vcsAvailable", false);
  setContext("activeToolWindow", "editor");
});

describe("Maximize Commit Message", () => {
  it("maps IDEA's action and is disabled without a commit", () => {
    const action = getAction("vcs.log.maximizeCommitMessage")!;
    expect(IDEA_ACTIONS["Vcs.Log.MaximizeCommitMessage"]).toBe("vcs.log.maximizeCommitMessage");
    expect(isActionEnabled(action, { vcsAvailable: true, activeToolWindow: "git" })).toBe(false);
    expect(isActionEnabled(action, { vcsAvailable: true, activeToolWindow: "project", projectOpen: true })).toBe(false);
  });

  it("opens every selected commit message, including read-only commits", async () => {
    const first = commit("a", "First subject\n\nFirst body");
    const second = { ...commit("b", "Second subject\n\nSecond body"), readOnly: true };
    useGitLog.setState({
      commits: [first, second],
      selected: first.id,
      selection: [first.id, second.id],
    });
    await executeAction("vcs.log.maximizeCommitMessage");
    await vi.waitFor(() => expect(mocks.openCommitMessages).toHaveBeenCalledWith([first, second]));
  });

  it("opens the explicit commit argument without a log selection", async () => {
    const selected = commit("c", "Explicit message");
    await executeAction("vcs.log.maximizeCommitMessage", selected);
    await vi.waitFor(() => expect(mocks.openCommitMessages).toHaveBeenCalledWith([selected]));
  });
});
