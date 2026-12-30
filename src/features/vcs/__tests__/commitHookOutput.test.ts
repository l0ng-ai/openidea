/** A successful commit's Git hook output goes to the Git Console, keeping ANSI colours. */
import { beforeEach, expect, it, vi } from "vitest";

const commit = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: {
      ...real.commands,
      vcsCommit: commit,
      vcsConfigGet: () => ok("configured"),
    },
  };
});

import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { commitChanges } from "../changeOps";
import { useCommit } from "../commitStore";
import { clearConsole, useVcsConsole } from "../ops";
import { useVcs } from "../store";

beforeEach(() => {
  localStorage.clear();
  commit.mockReset().mockImplementation(() => Promise.resolve({ status: "ok", data: { id: "commit1", output: "" } }));
  clearConsole();
  provideNotificationService({ notify: vi.fn() } as never);
  useProject.setState({ settings: null, project: null });
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    status: [{ path: "/p/f.txt", relPath: "f.txt", staged: null, unstaged: "modified", renamedFrom: null }],
    operations: {},
  });
  useCommit.setState({ message: "Fix it", amend: false, checks: new Map(), checkResult: null, operation: null });
});

it("logs successful commit hook output after the Commit command line", async () => {
  commit.mockImplementationOnce(() =>
    Promise.resolve({
      status: "ok",
      data: { id: "commit1", output: "\x1b[32mpre-commit ok\x1b[0m\nsecond line" },
    }),
  );
  expect(await commitChanges()).toHaveLength(1);
  const lines = useVcsConsole.getState().lines;
  expect(lines[0]).toMatchObject({ kind: "cmd", text: "Commit" });
  expect(lines.filter((l) => l.kind === "out").map((l) => l.text)).toEqual(["pre-commit ok", "second line"]);
  expect(lines.find((l) => l.kind === "out")?.spans).toBeDefined();
});

it("leaves the console unchanged when the hook prints nothing", async () => {
  expect(await commitChanges()).toHaveLength(1);
  expect(useVcsConsole.getState().lines.filter((l) => l.kind === "out")).toEqual([]);
});
