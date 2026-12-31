import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: { ...real.commands, vcsCommit: () => ok("commit1"), vcsConfigGet: () => ok("configured") },
  };
});

import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { CommitMessageField, useCommitRunner } from "../CommitView";
import { rememberMessage, useCommit } from "../commitStore";
import { useVcs } from "../store";

function Harness() {
  const runner = useCommitRunner(1);
  return (
    <>
      <CommitMessageField runner={runner} />
      <button type="button" onClick={() => void runner.run(false)}>
        Commit
      </button>
    </>
  );
}

const commit = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Commit" })));
const error = () => screen.queryByText("Specify commit message");

beforeEach(async () => {
  localStorage.clear();
  provideNotificationService({ notify: vi.fn() } as never);
  useProject.setState({ settings: { vcs: { commit: { clearInitialMessage: true } } } as never });
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    status: [{ path: "/p/f.txt", relPath: "f.txt", staged: null, unstaged: "modified", renamedFrom: null }],
    operations: {},
  });
  useCommit.setState({ message: "", amend: false, checks: new Map(), checkResult: null, operation: null });
  rememberMessage("Earlier message");
  render(<Harness />);
  await commit();
  expect(error()).not.toBeNull();
});

it("drops the empty message error once a message is picked from the history", () => {
  fireEvent.click(screen.getByRole("button", { name: "Commit Message History" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Earlier message" }));
  expect(useCommit.getState().message).toBe("Earlier message");
  expect(error()).toBeNull();
});

it("does not bring the error back when the commit empties the message", async () => {
  act(() => useCommit.setState({ message: "Filled in by Amend" }));
  expect(error()).toBeNull();
  await commit();
  await vi.waitFor(() => expect(useCommit.getState().message).toBe(""));
  expect(error()).toBeNull();
});
