import { expect, test } from "./fixtures";

// #10433: the options' scrollbar must not cover the controls at the end of each row.
test("run configuration options leave room for their scrollbar", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 620 });
  await page.evaluate(async () => {
    const path = "/src/features/run/store.ts";
    const { useRun } = await import(/* @vite-ignore */ path);
    const config = {
      id: "cfg",
      name: "app",
      kind: "application",
      command: "java",
      args: ["-cp", "runtime", "com.example.Main"],
      params: { mainClass: "com.example.Main", classpath: "runtime" },
      allowParallel: true,
      stdinFile: "input.txt",
      envFiles: [".env"],
      outputFile: "output.log",
      showOnStdout: true,
      showOnStderr: true,
      beforeLaunch: [{ kind: "build" }],
      buildPolicy: "noBuild",
      openToolWindow: true,
      focusToolWindow: true,
      cwd: null,
      env: {},
      detected: false,
    };
    useRun.setState({ configs: [config], loaded: true, editorOpen: true, editTarget: "cfg" });
  });
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const overflow = await dialog.evaluate((el) => {
    const scroller = [...el.querySelectorAll<HTMLElement>("*")].find(
      (e) => getComputedStyle(e).overflowY === "auto" && e.scrollHeight > e.clientHeight && e.querySelector("input"),
    );
    if (!scroller) return { scrolls: false, horizontal: 0, covered: 0 };
    const box = scroller.getBoundingClientRect();
    const right = box.left + scroller.clientLeft + scroller.clientWidth;
    const covered = [...scroller.querySelectorAll<HTMLElement>("button, input, select, [role=combobox]")].filter(
      (e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right > right + 0.5,
    ).length;
    return { scrolls: true, horizontal: scroller.scrollWidth - scroller.clientWidth, covered };
  });
  expect(overflow.scrolls).toBe(true);
  expect(overflow.horizontal).toBeLessThanOrEqual(0);
  expect(overflow.covered).toBe(0);
});
