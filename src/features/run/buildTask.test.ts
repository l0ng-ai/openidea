import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { buildTask } from "./buildTask";

let dispose: (() => void) | undefined;
afterEach(async () => {
  dispose?.();
  setContext("build.running", false);
  setContext("build.lastStatus", null);
  // A build left unanswered by its test is dropped, as when the Build tool window is reset.
  await new Promise((resolve) => setTimeout(resolve, 10));
});

describe("before-launch build results", () => {
  it.each(["build.buildProject", "build.buildModule", "build.buildArtifacts"])(
    "awaits fresh results from %s",
    async (id) => {
      for (const [status, error] of [
        ["success", null],
        ["failed", "Build failed"],
        ["cancelled", "Build cancelled"],
        [null, "Build did not start"],
      ] as const) {
        setContext("build.lastStatus", "success");
        let finish!: () => void;
        dispose = registerAction({
          id,
          title: "Build",
          run: () =>
            new Promise<void>((resolve) => {
              finish = () => {
                setContext("build.lastStatus", status);
                resolve();
              };
            }),
        });
        let finished = false;
        const task = buildTask(id, { activate: false, wait: true }).then((value) => {
          finished = true;
          return value;
        });
        expect(getContext()["build.lastStatus"]).toBeNull();
        expect(finished).toBe(false);
        finish();
        // oxlint-disable-next-line no-await-in-loop -- each case registers an action and asserts its result before the next case's setup
        expect(await task).toBe(error);
        dispose();
      }
    },
  );

  it("runs the builds of configurations started together one after another", async () => {
    const finish: Array<(status: string) => void> = [];
    dispose = registerAction({
      id: "build.buildModule",
      title: "Build",
      run: () => {
        setContext("build.running", true);
        return new Promise<void>((resolve) => {
          finish.push((status) => {
            setContext("build.lastStatus", status);
            setContext("build.running", false);
            resolve();
          });
        });
      },
    });
    const first = buildTask("build.buildModule", {});
    const second = buildTask("build.buildModule", {});
    const third = buildTask("build.buildModule", {});
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    finish[0]!("failed");
    // A failed build does not keep the next configuration from building.
    expect(await first).toBe("Build failed");
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1]!("success");
    expect(await second).toBeNull();
    await vi.waitFor(() => expect(finish).toHaveLength(3));
    finish[2]!("success");
    expect(await third).toBeNull();
  });

  it("cancels the waiting builds along with the cancelled one", async () => {
    let finish!: () => void;
    const run = vi.fn(() => {
      setContext("build.running", true);
      return new Promise<void>((resolve) => {
        finish = () => {
          setContext("build.lastStatus", "cancelled");
          setContext("build.running", false);
          resolve();
        };
      });
    });
    dispose = registerAction({ id: "build.buildModule", title: "Build", run });
    const first = buildTask("build.buildModule", {});
    const second = buildTask("build.buildModule", {});
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    finish();
    expect(await first).toBe("Build cancelled");
    expect(await second).toBe("Build cancelled");
    expect(run).toHaveBeenCalledOnce();

    // The next launch builds again.
    const later = buildTask("build.buildModule", {});
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish();
    await later;
  });

  it("does not queue behind a build that ended without its action returning", async () => {
    const run = vi.fn(() => {
      setContext("build.running", true);
      return new Promise<void>(() => {});
    });
    dispose = registerAction({ id: "build.buildModule", title: "Build", run });
    void buildTask("build.buildModule", {});
    // Closing the project resets the Build tool window, whether or not the build ever answers.
    setContext("build.running", false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    void buildTask("build.buildModule", {});
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("queues behind a build whose action sets build.running only later", async () => {
    const finish: Array<() => void> = [];
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => setContext("build.running", true), 10);
          finish.push(() => {
            setContext("build.lastStatus", "success");
            setContext("build.running", false);
            resolve();
          });
        }),
    );
    dispose = registerAction({ id: "build.buildModule", title: "Build", run });
    const first = buildTask("build.buildModule", {});
    const second = buildTask("build.buildModule", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(run).toHaveBeenCalledOnce();
    finish[0]!();
    expect(await first).toBeNull();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    finish[1]!();
    expect(await second).toBeNull();
  });

  it("builds the next configuration after a build task that rejects", async () => {
    let broken = true;
    const run = vi.fn(() => setContext("build.lastStatus", "success"));
    dispose = registerAction({
      id: "build.buildModule",
      title: "Build",
      enabled: () => {
        if (!broken) return true;
        broken = false;
        throw new Error("broken");
      },
      run,
    });
    const first = buildTask("build.buildModule", {});
    const second = buildTask("build.buildModule", {});
    await expect(first).rejects.toThrow("broken");
    expect(await second).toBeNull();
    expect(run).toHaveBeenCalledOnce();
  });

  it("refuses a waiting build when a build started from the menu has taken its place", async () => {
    let finish!: () => void;
    const run = vi.fn(() => {
      setContext("build.running", true);
      return new Promise<void>((resolve) => {
        finish = () => {
          setContext("build.lastStatus", "success");
          resolve();
        };
      });
    });
    dispose = registerAction({ id: "build.buildModule", title: "Build", run });
    const first = buildTask("build.buildModule", {});
    const second = buildTask("build.buildModule", {});
    // `build.running` stays set: Build Project started before the waiting build had its turn.
    finish();
    expect(await first).toBeNull();
    expect(await second).toBe("A build is already running");
    expect(run).toHaveBeenCalledOnce();
  });

  it("reports an existing build without changing its result", async () => {
    const run = vi.fn();
    dispose = registerAction({ id: "build.buildModule", title: "Build", run });
    setContext("build.running", true);
    setContext("build.lastStatus", "failed");
    expect(await buildTask("build.buildModule", {})).toBe("A build is already running");
    expect(run).not.toHaveBeenCalled();
    expect(getContext()["build.lastStatus"]).toBe("failed");
  });
});
