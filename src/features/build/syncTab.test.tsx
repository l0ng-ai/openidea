import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { executeAction, registerAction } from "@/platform/actions";
import {
  applySyncProgress,
  finishSyncRun,
  retainSyncBuilds,
  startSyncRun,
  useBuildSync,
  type SyncRun,
} from "@/platform/buildSync";
import { setContext } from "@/platform/context";
import type { BuildSyncOutcome } from "@/platform/ipc";
import { DOWNLOAD_JDK_ACTION } from "@/platform/jdk";
import { BuildHeaderActions, BuildTabs, BuildView } from "./BuildView";
import { activate } from "./index";
import { useBuildRun, useBuildTab } from "./store";

const scrollToIndex = vi.fn();
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 20, size: 20, key: index })),
    scrollToIndex,
    measureElement: () => {},
    measure: () => {},
  }),
}));

const CAUSE = "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.";

const failedRun = (): SyncRun => ({
  id: 0,
  title: "UniGUI",
  status: "failed",
  startedAt: Date.now(),
  durationMs: 7297,
  error: null,
  lines: ["> Configure project :", "FAILURE: Build failed with an exception."],
  builds: [
    {
      runId: 0,
      dir: "1.7.10",
      name: "unigui-1.7.10",
      status: "success",
      durationMs: 3100,
      steps: [{ title: "Loading Gradle tasks", done: true }],
      failures: [],
      lines: ["> Configure project :"],
    },
    {
      runId: 0,
      dir: "1.12.2",
      name: "unigui-1.12.2",
      status: "failed",
      durationMs: 4197,
      steps: [{ title: "Configure project :", done: true }],
      failures: [
        {
          cause: CAUSE,
          detail: `A problem occurred configuring root project 'unigui-1.12.2'.\n> ${CAUSE}\n\njava.lang.RuntimeException: boom\n\tat A.run(A.java:1)`,
          hint: "Gradle runs on Java 17, but this build needs JDK 25 or newer.",
        },
      ],
      lines: ["FAILURE: Build failed with an exception."],
    },
  ],
});

// The Gradle tool window's and the JDK download's actions, as their features register them.
let offs: (() => void)[] = [];
beforeEach(() => {
  useBuildRun.setState({ status: null, lines: [], messages: [], selected: null });
  useBuildTab.setState({ tab: "build" });
  offs = [
    registerAction({ id: "gradle.reload", title: "Reload All Gradle Projects", icon: "rerun", run: () => {} }),
    registerAction({ id: "gradle.cancelReload", title: "Stop Reloading Gradle Projects", icon: "stop", run: () => {} }),
    registerAction({ id: DOWNLOAD_JDK_ACTION, title: "Download JDK", hidden: true, run: () => {} }),
  ];
});
afterEach(() => {
  offs.forEach((off) => off());
  cleanup();
  retainSyncBuilds(null);
});

it("has no Sync tab until a Gradle sync ran", () => {
  render(<BuildTabs />);
  expect(screen.queryByRole("tab", { name: "Sync" })).toBeNull();
});

it("shows each build of a failed sync and opens on the failure's full text with its fixes", () => {
  act(() => useBuildSync.setState({ run: failedRun() }));
  render(
    <>
      <BuildTabs />
      <BuildView />
    </>,
  );
  // No build ran yet: the window shows the sync.
  expect(screen.getByRole("tab", { name: "Sync", selected: true })).toBeTruthy();
  expect(screen.getByText("UniGUI")).toBeTruthy();
  expect(screen.getByText("unigui-1.7.10")).toBeTruthy();
  expect(screen.getByText("unigui-1.12.2")).toBeTruthy();
  // The failed build is expanded and its failure selected, with the whole text on the right.
  expect(screen.getByRole("treeitem", { name: CAUSE, selected: true })).toBeTruthy();
  const detail = screen.getByRole("document", { name: "Sync failure" });
  expect(detail.textContent).toContain("Gradle runs on Java 17, but this build needs JDK 25 or newer.");
  expect(detail.textContent).toContain("\tat A.run(A.java:1)");
  const opened: unknown[] = [];
  const off = registerAction({
    id: "file.settings",
    title: "Settings",
    hidden: true,
    run: ({ arg }) => void opened.push(arg),
  });
  fireEvent.click(screen.getByRole("button", { name: "Choose Gradle JVM" }));
  expect(opened).toEqual(["build.gradle"]);
  off();
  expect(screen.getByRole("button", { name: "Download JDK 25" })).toBeTruthy();
  // A build shows its own output; the sync shows everything.
  fireEvent.mouseDown(screen.getByText("unigui-1.7.10"));
  expect(screen.getByRole("log", { name: "Sync output" }).textContent).toBe("> Configure project :");
  fireEvent.mouseDown(screen.getByText("UniGUI"));
  expect(screen.getByRole("log", { name: "Sync output" }).textContent).toContain(
    "FAILURE: Build failed with an exception.",
  );
});

it("reveals the requested failure even when Sync is open and forgets it when the build goes away", async () => {
  setContext("projectOpen", true);
  offs.push(activate(), () => setContext("projectOpen", false));
  const run = failedRun();
  const first = run.builds[0]!;
  first.dir = "";
  first.status = "failed";
  first.failures = [{ cause: "Missing settings", detail: "Missing settings at line 3", hint: null }];
  useBuildSync.setState({ run });
  useBuildRun.setState({ status: "success" });
  render(<BuildView />);
  await act(async () => executeAction("build.showSync", "1.12.2"));
  expect(screen.getByRole("treeitem", { name: CAUSE, selected: true })).toBeTruthy();
  expect(screen.getByRole("document").textContent).toContain("A.run(A.java:1)");
  await act(async () => executeAction("build.showSync", ""));
  expect(screen.getByRole("treeitem", { name: "Missing settings", selected: true })).toBeTruthy();
  expect(screen.getByRole("document").textContent).toBe("Missing settings at line 3");
  fireEvent.mouseDown(screen.getByText("UniGUI"));
  await act(async () => executeAction("build.showSync", ""));
  expect(screen.getByRole("document").textContent).toBe("Missing settings at line 3");
  scrollToIndex.mockClear();
  await act(async () => executeAction("build.showSync", ""));
  expect(scrollToIndex).toHaveBeenCalled();
  act(() => retainSyncBuilds(new Set(["1.12.2"])));
  expect(screen.queryByText("unigui-1.7.10")).toBeNull();
  expect(screen.queryByText("Missing settings at line 3")).toBeNull();
});

function startReload() {
  setContext("projectOpen", true);
  offs.push(activate(), () => setContext("projectOpen", false));
  useBuildRun.setState({ status: "success" });
  useBuildSync.setState({ run: failedRun() });
  const id = startSyncRun("UniGUI");
  const progress = { build: "1.7.10", message: "", fraction: null, line: null };
  applySyncProgress(id, { ...progress, event: { kind: "started", name: "unigui-1.7.10", startedAtMs: 1 } });
  render(<BuildView />);
  return (outcome: BuildSyncOutcome = { status: "succeeded" }) =>
    act(() => {
      applySyncProgress(id, { ...progress, event: { kind: "finished", durationMs: 10, outcome } });
      finishSyncRun(id);
    });
}

it("leaves Build Output open when only a previous reload failed", () => {
  const finish = startReload();
  finish();
  expect(useBuildSync.getState().run!.status).toBe("failed");
  expect(useBuildTab.getState().tab).toBe("build");
});

it("does not replay Show in Build when a successful reload finishes", async () => {
  const finish = startReload();
  await act(async () => executeAction("build.showSync", "1.12.2"));
  fireEvent.mouseDown(screen.getByText("UniGUI"));
  finish();
  expect(screen.queryByRole("document")).toBeNull();
});

it.each([null, "UniGUI", "unigui-1.12.2"])(
  "opens the new failure over a retained failure (previous selection: %s)",
  (selection) => {
    const finish = startReload();
    if (selection) {
      act(() => useBuildTab.setState({ tab: "sync" }));
      fireEvent.mouseDown(screen.getByText(selection));
    }
    const failure = { cause: "Missing settings", detail: "Missing settings at line 3", hint: null };
    finish({ status: "failed", failures: [failure] });
    expect(screen.getByRole("document").textContent).toBe(failure.detail);
  },
);

it("reveals a reload error without a directory even with a build selected", async () => {
  setContext("projectOpen", true);
  offs.push(activate(), () => setContext("projectOpen", false));
  useBuildSync.setState({ run: failedRun() });
  const id = startSyncRun("UniGUI");
  render(<BuildView />);
  act(() => finishSyncRun(id, { error: "Cannot reload projects" }));
  expect(useBuildTab.getState().tab).toBe("sync");
  fireEvent.mouseDown(screen.getByText("unigui-1.12.2"));
  await act(async () => executeAction("build.showSync"));
  expect(screen.getByRole("document").textContent).toBe("Cannot reload projects");
});

it("switches between the last build and the last sync, each with its own toolbar", () => {
  act(() => {
    useBuildRun.setState({ status: "success", lines: [{ kind: "out", text: "compiled" }], messages: [] });
    useBuildSync.setState({ run: { ...failedRun(), status: "running", durationMs: null } });
  });
  render(
    <>
      <BuildTabs />
      <BuildHeaderActions />
      <BuildView />
    </>,
  );
  expect(screen.getByRole("tab", { name: "Build Output", selected: true })).toBeTruthy();
  expect(screen.getByRole("log", { name: "Build output" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Sync" }));
  expect(useBuildTab.getState().tab).toBe("sync");
  expect(screen.getByRole("tree", { name: "Sync" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reload All Gradle Projects" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "Stop Reloading Gradle Projects" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
});
