import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures";

for (const kind of ["run", "debug", "build"] as const) {
  test(`${kind} keeps the tail visible when detached and the reading position when docked`, async ({
    workbench: page,
  }) => {
    await page.evaluate(async (kind) => {
      const { showToolWindow } = await import(/* @vite-ignore */ "/src/workbench/toolwindows/store.ts" as string);
      const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
      if (kind === "run") {
        const run = await import(/* @vite-ignore */ "/src/features/run/store.ts" as string);
        await run.startSampleOutput(500, 100);
      } else if (kind === "debug") {
        const debug = await import(/* @vite-ignore */ "/src/features/debugger/state.ts" as string);
        const session = debug.adoptSession(9_000_001, { name: "Detached", status: "terminated" });
        debug.appendConsole(session.id, "stdout", lines.join("\n"));
      } else {
        const { useBuildRun } = await import(/* @vite-ignore */ "/src/features/build/store.ts" as string);
        useBuildRun.setState({ status: "success", lines: lines.map((text) => ({ kind: "out", text })) });
      }
      showToolWindow(kind, true);
    }, kind);

    const setMode = (mode: "window" | "float" | "dockPinned") =>
      page.evaluate(
        async ({ kind, mode }) => {
          const layout = await import(/* @vite-ignore */ "/src/workbench/toolwindows/store.ts" as string);
          layout.setToolWindowViewMode(kind, mode);
        },
        { kind, mode },
      );
    const selector = `[data-toolwindow="${kind}"] [role="log"]`;
    const docked = page.locator(selector);
    const row = (log: Locator, index: number) =>
      kind === "build" ? log.getByText(`line ${index}`, { exact: true }) : log.locator(`[data-index="${index}"]`);
    await expect(row(docked, 499)).toBeInViewport();
    const popup = page.waitForEvent("popup");
    await setMode("window");
    const detached = (await popup).locator(selector);
    await expect(row(detached, 499)).toBeInViewport();
    const offset = await detached.evaluate((el) => {
      el.scrollTop = Math.floor(el.scrollHeight / 2);
      return el.scrollTop;
    });
    await expect(row(detached, 251)).toBeInViewport();
    await setMode("dockPinned");
    await expect(row(docked, 251)).toBeInViewport();
    await expect.poll(() => docked.evaluate((el) => el.scrollTop)).toBe(offset);

    const floating = page.waitForEvent("popup");
    await setMode("float");
    const floated = (await floating).locator(selector);
    await expect(row(floated, 251)).toBeInViewport();
    await expect.poll(() => floated.evaluate((el) => el.scrollTop)).toBe(offset);
    await setMode("dockPinned");
    await expect(row(docked, 251)).toBeInViewport();
  });
}
