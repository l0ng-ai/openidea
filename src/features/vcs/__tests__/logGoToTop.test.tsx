import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ goToLogTop: vi.fn(async () => {}) }));
vi.mock("@/features/vcs/logStore", async (original) => ({
  ...(await original<typeof import("@/features/vcs/logStore")>()),
  ...mocks,
}));

import type { Commit } from "@/bindings";
import { CommitList } from "@/features/vcs/log/CommitList";
import { useGitLog } from "@/features/vcs/logStore";

const commit = (id: string, logPosition: number) =>
  ({ id, shortId: id, summary: id, author: "A", timeMs: 0, parents: [], refs: [], logPosition }) as unknown as Commit;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useGitLog.setState({ commits: [], selection: [], selected: null });
});

describe("a log window that starts below the newest commits", () => {
  it("goes to the top from the button and with Home", () => {
    useGitLog.setState({
      loading: false,
      commits: [commit("a", 300), commit("b", 301)],
      selected: "b",
      selection: ["b"],
    });
    render(<CommitList />);
    fireEvent.click(screen.getByRole("button", { name: "Go to Top" }));
    expect(mocks.goToLogTop).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Commits" }), { key: "Home" });
    expect(mocks.goToLogTop).toHaveBeenCalledTimes(2);
  });

  it("has no buttons once the newest commit is loaded, where Home selects it", () => {
    useGitLog.setState({ commits: [commit("a", 0), commit("b", 1)], selected: "b", selection: ["b"] });
    render(<CommitList />);
    expect(screen.queryByRole("button", { name: "Go to Top" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Commits" }), { key: "Home" });
    expect(mocks.goToLogTop).not.toHaveBeenCalled();
    expect(useGitLog.getState().selection).toEqual(["a"]);
  });
});
