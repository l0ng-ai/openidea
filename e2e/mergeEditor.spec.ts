import type { EditorView } from "@codemirror/view";
import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");
const pad = (a: string[], b: string[]) => [...a, "p1", "p2", ...b];

// 0: a word-level conflict (price / tax), 1: a change of theirs only, 2: a real conflict.
const BASE = lines(...pad(["const total = price + tax;"], pad(["c"], pad(["same"], ["end"]))));
const OURS = lines(...pad(["const total = cost + tax;"], pad(["c"], pad(["mine"], ["end"]))));
const THEIRS = lines(...pad(["const total = price + fee;"], pad(["C"], pad(["yours"], ["end"]))));

/** Mounts the real merge editor on fixed versions, with the backend call replaced. */
async function mountMerge(
  page: Page,
  versions: [string | null, string | null, string | null] = [BASE, OURS, THEIRS],
  failure: string | null = null,
  binary = false,
  path = "/project/demo.ts",
) {
  await page.goto("/");
  // Until it has started, the workbench takes the focus, and its splash the presses.
  await expect(page.locator("#splash")).toHaveCount(0);
  await page.evaluate(
    async ({ versions: [base, ours, theirs], failure, binary, path }) => {
      const reactPath = "/node_modules/.vite/deps/react.js";
      const domPath = "/node_modules/.vite/deps/react-dom_client.js";
      const react = await import(reactPath);
      const dom = await import(domPath);
      const { createElement } = react.default ?? react;
      const { createRoot } = dom.default ?? dom;
      const ipcPath = "/src/platform/ipc.ts";
      const editorPath = "/src/features/vcs/MergeEditor.tsx";
      const ipc = await import(ipcPath);
      (ipc.commands as unknown as Record<string, unknown>).vcsConflictVersions = async () =>
        failure
          ? {
              status: "error",
              error: { kind: "io", message: failure, data: null },
            }
          : {
              status: "ok",
              data: {
                binary,
                base,
                ours,
                theirs,
                merged: null,
                sides: { operation: "merge", reversed: false, branch: "main", otherBranch: "feature", commit: null },
              },
            };
      const { MergeEditor } = await import(editorPath);
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;inset:0;z-index:500;display:flex;background:white";
      host.id = "merge-host";
      document.body.append(host);
      createRoot(host).render(createElement(MergeEditor, { input: { key: `merge:${path}`, data: { path } } }));
    },
    { versions, failure, binary, path },
  );
  if (!failure && !binary)
    await expect(page.getByRole("region", { name: "Result" }).locator(".cm-content")).toBeVisible();
}

const result = (page: Page) => page.getByRole("region", { name: "Result" });
const text = async (pane: Locator) => (await pane.locator(".cm-content").innerText()).replace(/​/g, "");
const status = (page: Page) => page.locator("#merge-host [class*=status]").first();

test("switching tabs keeps the merge result and closing asks before discarding it", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await page.evaluate(
    async ({ base, ours, theirs }) => {
      const ipcPath = "/src/platform/ipc.ts";
      const kindPath = "/src/features/vcs/mergeKind.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const { commands } = await import(ipcPath);
      const { mergeInput } = await import(kindPath);
      const { editorService } = await import(contributionsPath);
      commands.vcsConflictVersions = async () => ({
        status: "ok",
        data: {
          binary: false,
          base,
          ours,
          theirs,
          merged: null,
          sides: { operation: "merge", reversed: false, branch: "main", otherBranch: "feature", commit: null },
        },
      });
      await editorService().openInput(mergeInput("/dev/acme-api/demo.ts"), { focus: true });
    },
    { base: BASE, ours: OURS, theirs: THEIRS },
  );
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  const merge = tabs.getByRole("tab", { name: "Merge: demo.ts" });
  await page.getByRole("region", { name: "Your version" }).locator(".cm-merge-accept").nth(1).click();
  await expect.poll(() => text(result(page))).toContain("mine");
  await result(page).locator(".cm-content").click();
  await page.keyboard.type("manual");
  const edited = await text(result(page));
  expect(edited).toContain("manual");
  await tabs.getByRole("tab", { name: "README.md", exact: true }).click();
  await merge.click();
  await expect.poll(() => text(result(page))).toBe(edited);
  await merge.click({ button: "middle" });
  await expect(page.getByText("Exit without applying the changes made in the result?")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect.poll(() => text(result(page))).toBe(edited);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Exit", exact: true }).click();
  await expect(merge).toHaveCount(0);
});

test("merge controls and pane titles fit while resizing the result", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 600 });
  await mountMerge(page);
  const host = page.locator("#merge-host");
  for (const name of ["Accept Yours", "Accept Theirs", "Cancel", "Apply"])
    await expect(host.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  await expect(status(page)).toBeInViewport({ ratio: 1 });

  const ours = page.getByRole("region", { name: "Your version" });
  await expect(ours.getByText("Your version", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Their version" }).getByText("Their version", { exact: true }),
  ).toBeVisible();
  await ours.locator(".cm-merge-accept").nth(1).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => text(result(page))).toContain("\nmine\n");

  await page.setViewportSize({ width: 980, height: 660 });
  const resultWidth = async () => (await result(page).boundingBox())!.width;
  const initial = await resultWidth();
  const left = host.getByRole("separator", { name: "Resize left merge pane" });
  await left.press("ArrowLeft");
  await expect.poll(resultWidth).toBeGreaterThan(initial + 1);

  const right = host.getByRole("separator", { name: "Resize right merge pane" });
  const grip = (await right.boundingBox())!;
  const withLeftResized = await resultWidth();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 36, grip.y + grip.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(resultWidth).toBeGreaterThan(withLeftResized + 20);
  await expect(result(page).getByText("Result", { exact: true })).toBeVisible();
  await expect(ours.getByText("Changes from main", { exact: true })).toBeVisible();
  await expect.poll(() => text(result(page))).toContain("\nmine\n");
});

test("merge gutter buttons stay clickable beside the overview scrollbar", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const tail = lines(...Array.from({ length: 120 }, (_, i) => `line ${i}`));
  await mountMerge(page, [BASE + tail, OURS + tail, THEIRS + tail]);
  const buttons = page.locator("#merge-host .cm-merge-op");
  await expect(buttons).toHaveCount(11);
  const covered = () =>
    buttons.evaluateAll((nodes) =>
      nodes
        .filter((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return !button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })
        .map((button) => button.className),
    );
  await expect.poll(covered).toEqual([]);
  const ignores = page.getByRole("region", { name: "Your version" }).locator(".cm-merge-ignore");
  await ignores.last().click();
  await expect(ignores).toHaveCount(1);
});

test("the left merge pane's text does not show beside its gutter, nor its overview lane over it", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const tail = lines(...Array.from({ length: 120 }, (_, i) => `line ${i} ${"of the inventory ".repeat(12)}`));
  await mountMerge(page, [BASE + tail, OURS + tail, THEIRS + tail]);
  const geometry = () =>
    page
      .getByRole("region", { name: "Your version" })
      .locator(".cm-editor")
      .evaluate((ed) => {
        const rect = (selector: string) => ed.querySelector(selector)!.getBoundingClientRect();
        return {
          laneOverPane: Math.max(0, rect(".cm-openidea-overview").right - rect(".cm-scroller").left),
          gapAfterGutters: ed.getBoundingClientRect().right - rect(".cm-gutters-after").right,
        };
      });
  await expect.poll(geometry).toEqual({ laneOverPane: 0, gapAfterGutters: 0 });
});

test("the edge of each merge scrollbar pages the pane and the adjacent divider still resizes", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const tail = lines(...Array.from({ length: 200 }, (_, i) => `line ${i}`));
  await mountMerge(page, [BASE + tail, OURS + tail, THEIRS + tail]);
  for (const [pane, side] of [
    ["Your version", "left"],
    ["Result", "right"],
  ] as const) {
    const region = page.getByRole("region", { name: pane });
    const lane = region.locator(".cm-openidea-overview");
    const top = () => region.locator(".cm-scroller").evaluate((el) => el.scrollTop);
    const before = await top();
    const track = (await lane.boundingBox())!;
    await lane.click({ position: { x: track.width - 1, y: track.height * 0.8 } });
    await expect.poll(top).toBeGreaterThan(before);

    const divider = page.getByRole("separator", { name: `Resize ${side} merge pane` });
    const grip = (await divider.boundingBox())!;
    await page.mouse.move(grip.x + 1, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 31, grip.y + grip.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await divider.boundingBox())!.x).toBeGreaterThan(grip.x + 15);
  }
});

test("accepting a longer change keeps the Result viewport at the same line", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const base = lines(...Array.from({ length: 120 }, (_, i) => `line ${i}`));
  const theirs = base.replace("line 108\n", lines("accepted", "a", "b", "c", "d", "e"));
  await mountMerge(page, [base, base.replace("line 108\n", "ours\n"), theirs]);
  const scroller = result(page).locator(".cm-scroller");
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const accept = page.getByRole("region", { name: "Their version" }).locator(".cm-merge-accept");
  await expect(accept).toBeInViewport();
  const top = await scroller.evaluate((el) => el.scrollTop);
  await accept.click();
  await expect(result(page).getByText("accepted", { exact: true })).toBeInViewport();
  // Wait for CodeMirror to measure the longer document and adjust the scroll position.
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(1);
});

test("both merge dividers scroll all three panes and redraw their ribbons", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const base = lines(...Array.from({ length: 200 }, (_, i) => `line ${i}`));
  await mountMerge(page, [base, base.replace("line 20\n", "ours\n"), base.replace("line 20\n", "theirs\n")]);
  const host = page.locator("#merge-host");
  const scrollers = host.locator(".cm-scroller");
  const positions = () => scrollers.evaluateAll((panes) => panes.map((pane) => pane.scrollTop));
  const left = host.getByRole("separator", { name: "Resize left merge pane" });
  const right = host.getByRole("separator", { name: "Resize right merge pane" });
  const ribbons = host.locator(".cm-diffBand");
  await expect(ribbons).toHaveCount(2);
  const paths = () => ribbons.evaluateAll((bands) => bands.map((band) => band.getAttribute("d")));

  for (const divider of [left, right]) {
    const beforeScroll = await positions();
    const beforeRibbons = await paths();
    await divider.hover();
    await page.mouse.wheel(0, 100);
    await expect.poll(positions).toEqual(beforeScroll.map((top) => top + 100));
    await expect.poll(async () => (await paths()).filter((path, i) => path !== beforeRibbons[i])).toHaveLength(2);
  }
});

/**
 * Capture the Git boundary, keeping real editor state, dialogs and Apply behavior. Apply writes
 * the file through its document, which the page keeps in memory.
 */
async function captureWrites(page: Page) {
  await page.evaluate(async () => {
    const ipcPath = "/src/platform/ipc.ts";
    const backendPath = "/src/editor/core/backend.ts";
    const { commands } = await import(ipcPath);
    const { docBackend } = await import(backendPath);
    docBackend().files.set("/project/demo.ts", "working copy\n");
    const calls: { command: string; args: unknown[] }[] = [];
    Object.assign(window, { mergeWrites: calls });
    for (const command of ["vcsAcceptConflictSide", "vcsStage"])
      commands[command] = async (...args: unknown[]) => {
        calls.push({ command, args });
        return { status: "ok", data: null };
      };
  });
}

/** The text Apply saved to the file. */
const saved = (page: Page) =>
  page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(backendPath);
    return docBackend().files.get("/project/demo.ts") as string;
  });

const writes = (page: Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as {
          mergeWrites: { command: string; args: unknown[] }[];
        }
      ).mergeWrites,
  );

test("Apply saves a CRLF resolution with UTF-16 text as resolved", async ({ page }) => {
  const base = "标题😀\r\nunchanged\r\nbase\r\ntail";
  const ours = base.replace("base", "左侧🚀");
  await mountMerge(page, [base, ours, base.replace("base", "右侧🧪")]);
  await captureWrites(page);
  await page
    .getByRole("region", { name: "Your version" })
    .locator(".cm-merge-accept")
    .click({ modifiers: ["Meta"] });
  await expect(status(page)).toHaveText("All conflicts resolved");
  expect((await text(result(page))).trimEnd()).toBe(ours.replace(/\r\n/g, "\n"));
  await page.locator("#merge-host").getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(async () => (await writes(page)).some((call) => call.command === "vcsStage")).toBe(true);
  const calls = await writes(page);
  expect(calls.map((call) => call.command)).toEqual(["vcsStage"]);
  // Documents keep `\n`; saving writes the file's own line ending.
  expect(await saved(page)).toBe(ours.replace(/\r\n/g, "\n"));
});

test("a manual edit spanning several changes stays editable and can be applied", async ({ page }) => {
  await mountMerge(page);
  await captureWrites(page);
  await page.getByRole("button", { name: "Resolve Simple Conflicts" }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  const ours = page.getByRole("region", { name: "Your version" });
  const theirs = page.getByRole("region", { name: "Their version" });
  await ours.locator(".cm-merge-accept").click();
  await theirs.locator(".cm-merge-ignore").click();
  await expect(status(page)).toHaveText("All conflicts resolved");

  const content = result(page).locator(".cm-content");
  await content.click();
  await page.keyboard.press("Meta+A");
  const combined = BASE.replace("price + tax", "cost + fee")
    .replace("\nc\n", "\nC\n")
    .replace("\nsame\n", "\ncombined\n");
  await page.keyboard.insertText(combined);
  await expect.poll(async () => (await text(result(page))).trimEnd()).toBe(combined.trimEnd());
  await page.locator("#merge-host").getByRole("button", { name: "Apply", exact: true }).click();
  await expect.poll(async () => (await writes(page)).some((call) => call.command === "vcsStage")).toBe(true);
  expect(await saved(page)).toBe(combined);
});

test("Apply writes and stages unresolved text only after confirmation", async ({ page }) => {
  await mountMerge(page);
  await captureWrites(page);
  const apply = page.locator("#merge-host").getByRole("button", { name: "Apply", exact: true });
  await apply.click();
  await expect(page.getByRole("dialog")).toContainText("Save and mark the file as resolved anyway?");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await writes(page)).toEqual([]);
  await apply.click();
  await page.getByRole("button", { name: "Mark Resolved", exact: true }).click();
  await expect.poll(async () => (await writes(page)).some((call) => call.command === "vcsStage")).toBe(true);
  expect(await saved(page)).toBe(BASE);
});

test("footer buttons work when a click doesn't focus them, as in WebKit", async ({ page }) => {
  await mountMerge(page);
  await result(page).locator(".cm-content").click();
  // WebKit focuses the clicked button's nearest focusable ancestor, not the button.
  await page
    .locator("#merge-host")
    .getByRole("button", { name: "Apply", exact: true })
    .evaluate((button) => {
      let target = button.parentElement;
      while (target && !target.hasAttribute("tabindex")) target = target.parentElement;
      if (target) target.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
      (button as HTMLButtonElement).click();
    });
  await expect(page.getByRole("dialog")).toContainText("Save and mark the file as resolved anyway?");
});

test("binary conflicts offer whole-file acceptance and unreadable versions can be retried", async ({ page }) => {
  await mountMerge(page, [null, null, null], null, true);
  const host = page.locator("#merge-host");
  await expect(host).toContainText("Binary file. Choose which version to keep.");
  await expect(host.getByRole("button", { name: "Apply", exact: true })).toHaveCount(0);
  await captureWrites(page);
  await host.getByRole("button", { name: "Accept Yours", exact: true }).click();
  await expect
    .poll(() => writes(page))
    .toEqual([{ command: "vcsAcceptConflictSide", args: [["/project/demo.ts"], "ours"] }]);
  await mountMerge(page, [BASE, OURS, THEIRS], "Cannot read conflict versions");
  await expect(page.locator("#merge-host")).toContainText("Cannot read conflict versions");
  await expect(page.locator("#merge-host").getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});

test("per-change controls also work from the keyboard", async ({ page }) => {
  await mountMerge(page);
  const accept = page.getByRole("region", { name: "Your version" }).locator(".cm-merge-accept");
  await accept.nth(1).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => text(result(page))).toContain("\nmine\n");
  await expect(accept).toHaveCount(1);
  const ignore = page.getByRole("region", { name: "Their version" }).locator(".cm-merge-ignore");
  await ignore.nth(2).focus();
  await page.keyboard.press("Space");
  await expect(status(page)).toHaveText("1 change, 1 conflict");
});

test("accepting a deleted version delegates removal and staging to Git", async ({ page }) => {
  await mountMerge(page, [BASE, OURS, null]);
  await captureWrites(page);
  await page.locator("#merge-host").getByRole("button", { name: "Accept Theirs", exact: true }).click();
  await expect
    .poll(() => writes(page))
    .toEqual([{ command: "vcsAcceptConflictSide", args: [["/project/demo.ts"], "theirs"] }]);
});

test("a long side marks only the lines and words it changed, without the base's text", async ({ page }) => {
  // Edits spread over a long file make the default diff give up and mark everything between them.
  const base = Array.from({ length: 2000 }, (_, i) => `"node_modules/pkg-${i}": "1.0.${i}",`);
  const bumped = (l: string) => l.replace('"1.0.', '"2.0.');
  const bump = (at: number) => lines(...base.map((l, i) => (i % 100 === at ? bumped(l) : l)));
  await mountMerge(page, [lines(...base), bump(3), bump(50)]);
  for (const [name, line] of [
    ["Your version", 3],
    ["Their version", 50],
  ] as const) {
    const pane = page.getByRole("region", { name });
    await expect(pane.locator(".cm-mergeLine").first()).toHaveText(bumped(base[line]!));
    await expect(pane.locator(".cm-mergeLine").first()).toHaveClass(/cm-mergeLine-modified/);
    await expect(pane.locator(".cm-mergeWordLayer .cm-mergeWord-modified").first()).toBeVisible();
    // IDEA shows only the side's own text: no rows of the base in between.
    await expect(pane.locator(".cm-diffChunkRows, .cm-deletedChunk")).toHaveCount(0);
  }
});

test("the result starts as the base and every change waits for a decision", async ({ page }) => {
  await mountMerge(page);
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  expect((await text(result(page))).trimEnd()).toBe(BASE.trimEnd());
  // Accept and Ignore beside the changes of each side, a wand beside the conflict that needs no decision.
  await expect(page.getByRole("region", { name: "Your version" }).locator(".cm-merge-accept")).toHaveCount(2);
  await expect(page.getByRole("region", { name: "Their version" }).locator(".cm-merge-accept")).toHaveCount(3);
  await expect(result(page).locator(".cm-merge-wand")).toHaveCount(1);
});

test("resolves the simple conflicts and applies the other changes in one step", async ({ page }) => {
  await mountMerge(page);
  await page.getByRole("button", { name: "Resolve Simple Conflicts" }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  const out = await text(result(page));
  expect(out).toContain("const total = cost + fee;");
  expect(out).toContain("\nC\n");
  expect(out).toContain("\nsame\n");
  await page.getByRole("button", { name: "Revert Conflict Resolution" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revert", exact: true }).click();
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  expect((await text(result(page))).trimEnd()).toBe(BASE.trimEnd());
});

test("accepts both sides of a conflict in turn, and undo brings the buttons back", async ({ page }) => {
  await mountMerge(page);
  const mine = page.getByRole("region", { name: "Your version" }).locator(".cm-merge-accept");
  const yours = page.getByRole("region", { name: "Their version" }).locator(".cm-merge-accept");
  // The last conflict is the third change of the right pane and the second of the left.
  await mine.nth(1).click();
  await yours.nth(2).click();
  await expect.poll(() => text(result(page))).toContain("\nmine\nyours\n");
  await expect(status(page)).toHaveText("1 change, 1 conflict");
  await expect(mine).toHaveCount(1);

  await result(page).locator(".cm-content").click();
  await page.keyboard.press("Meta+Z");
  await expect(yours).toHaveCount(3);
  await expect.poll(() => text(result(page))).toContain("\nmine\n");
  expect(await text(result(page))).not.toContain("yours");
  await page.keyboard.press("Meta+Z");
  await expect(mine).toHaveCount(2);
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  await page.screenshot({ path: process.env.MERGE_SHOT, animations: "disabled" }).catch(() => undefined);
});

test("the toolbar applies the non-conflicting changes of one side", async ({ page }) => {
  await mountMerge(page);
  // Nothing in this file is a change of the left side only.
  await expect(page.getByRole("button", { name: "Apply Non-Conflicting Changes from the Left Side" })).toBeDisabled();
  await page.getByRole("button", { name: "Apply Non-Conflicting Changes from the Right Side" }).click();
  await expect(status(page)).toHaveText("No changes, 2 conflicts");
  await expect(result(page).locator(".cm-editor")).toHaveClass(/cm-focused/);
  await expect.poll(() => text(result(page))).toContain("\nC\n");
  await expect(page.getByRole("button", { name: "Apply All Non-Conflicting Changes" })).toBeDisabled();
});

test("has the dialog's buttons: Accept Yours, Accept Theirs, Cancel and Apply", async ({ page }) => {
  await mountMerge(page);
  const footer = page.locator("#merge-host [class*=footer]");
  for (const name of ["Accept Yours", "Accept Theirs", "Cancel", "Apply"])
    await expect(footer.getByRole("button", { name, exact: true })).toBeVisible();
  // Unedited, Cancel just closes; once something was decided it asks first.
  await page.getByRole("button", { name: "Resolve Simple Conflicts" }).click();
  await footer.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Exit without applying the changes");
  await page.getByRole("button", { name: "Cancel", exact: true }).last().click();
  await footer.getByRole("button", { name: "Accept Theirs", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Discard the changes and take this version");
});

test("compares the versions in pairs", async ({ page }) => {
  await mountMerge(page);
  await page.getByRole("button", { name: "Compare Contents" }).click();
  for (const name of [
    "Yours and Result",
    "Result and Theirs",
    "Yours and Theirs",
    "Base and Yours",
    "Base and Result",
    "Base and Theirs",
  ])
    await expect(page.getByRole("menuitem", { name })).toBeVisible();
});

test("keeps the option to apply the non-conflicting changes on opening in its settings", async ({ page }) => {
  await mountMerge(page);
  await page.locator("#merge-host").getByRole("button", { name: "Settings" }).click();
  const option = page.getByRole("menuitemcheckbox", { name: "Automatically Apply Non-Conflicting Changes" });
  await expect(option).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("menuitemcheckbox", { name: "Resolve Conflicts in Import Statements" })).toHaveCount(0);
  await option.click();
  await expect(status(page)).toHaveText("No changes, 2 conflicts");
});

test("resolves Java import conflicts automatically when enabled in settings and reverts them back", async ({
  page,
}) => {
  const javaBase = "package demo;\n\nimport java.util.List;\n\nclass App {}\n";
  const javaOurs = "package demo;\n\nimport java.util.List;\nimport java.util.Map;\n\nclass App {}\n";
  const javaTheirs = "package demo;\n\nimport java.util.List;\nimport java.util.Set;\n\nclass App {}\n";

  await mountMerge(page, [javaBase, javaOurs, javaTheirs], null, false, "/project/App.java");
  await expect(status(page)).toHaveText("No changes, 1 conflict");

  await page.locator("#merge-host").getByRole("button", { name: "Settings" }).click();
  const option = page.getByRole("menuitemcheckbox", { name: "Resolve Conflicts in Import Statements" });
  await expect(option).toHaveAttribute("aria-checked", "false");
  await option.click();

  await expect(status(page)).toHaveText("All conflicts resolved");
  const merged = await text(result(page));
  expect(merged).toContain("import java.util.Map;");
  expect(merged).toContain("import java.util.Set;");

  await page.locator("#merge-host").getByRole("button", { name: "Revert Conflict Resolution" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revert", exact: true }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
});

test("Optimize Imports in the result's menu sorts Java imports while a conflict is open", async ({ page }) => {
  const file = (x: string) => `package demo;\n\nimport b.B;\nimport a.A;\n\nclass App {\n  int x = ${x};\n}\n`;
  await mountMerge(page, [file("0"), file("1"), file("2")], null, false, "/project/App.java");
  await expect(status(page)).toHaveText("No changes, 1 conflict");

  await result(page).getByText("import b.B;").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Optimize Imports" }).click();

  await expect.poll(() => text(result(page))).toContain("import a.A;\nimport b.B;\n");
  await expect(page.getByText("Unused imports are removed only after all changes are resolved")).toBeVisible();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
});

test("resolves Java import conflicts on opening when remembered in localStorage", async ({ page }) => {
  const javaBase = "package demo;\n\nimport java.util.List;\n\nclass App {}\n";
  const javaOurs = "package demo;\n\nimport java.util.List;\nimport java.util.Map;\n\nclass App {}\n";
  const javaTheirs = "package demo;\n\nimport java.util.List;\nimport java.util.Set;\n\nclass App {}\n";

  await page.addInitScript(() => localStorage.setItem("openidea.merge.resolveImportConflicts", "true"));
  await mountMerge(page, [javaBase, javaOurs, javaTheirs], null, false, "/project/App.java");
  await expect(status(page)).toHaveText("All conflicts resolved");
  const merged = await text(result(page));
  expect(merged).toContain("import java.util.Map;");
  expect(merged).toContain("import java.util.Set;");
});

test("the context menus decide the changes under the caret", async ({ page }) => {
  await mountMerge(page);
  await result(page).locator(".cm-line", { hasText: "same" }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Resolve Automatically" })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Ignore", exact: true }).click();
  await expect(status(page)).toHaveText("1 change, 1 conflict");
  await expect.poll(() => text(result(page))).toContain("\nsame\n");

  await page
    .getByRole("region", { name: "Their version" })
    .locator(".cm-line", { hasText: /^C$/ })
    .first()
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Resolve using Right" }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  await expect.poll(() => text(result(page))).toContain("\nC\n");
});

test("applies the non-conflicting changes on opening when asked to, and that is not a step to undo", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("openidea.merge.autoApplyNonConflicting", "true"));
  await mountMerge(page);
  await expect(status(page)).toHaveText("No changes, 2 conflicts");
  await expect.poll(() => text(result(page))).toContain("\nC\n");
  await result(page).locator(".cm-content").click();
  await page.keyboard.press("Meta+Z");
  await expect.poll(() => text(result(page))).toContain("\nC\n");
});

test("Find Action runs merge commands with the editor context and clears it on external focus", async ({ page }) => {
  await mountMerge(page);
  await result(page).locator(".cm-content").click();
  await page.keyboard.press("Meta+Shift+A");
  const query = page.getByRole("combobox", { name: "Search query" });
  await query.fill("Resolve Simple Conflicts");
  await expect(page.locator("#se-results")).toContainText("Resolve Simple Conflicts");
  await query.press("Enter");
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  await expect(query).toHaveCount(0);
  await page.keyboard.press("Meta+Shift+A");
  await query.fill("Revert Conflict Resolution");
  await expect(page.locator("#se-results")).toContainText("Revert Conflict Resolution");
  await query.press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "Revert", exact: true }).click();
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  expect((await text(result(page))).trimEnd()).toBe(BASE.trimEnd());

  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "outside-merge";
    document.body.append(button);
    button.focus();
  });
  expect(
    await page.evaluate(async () => {
      const path = "/src/platform/actions.ts";
      return (await import(path)).executeAction("merge.resolveSimple");
    }),
  ).toBe(false);
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
});

test("merge actions follow the focused instance and survive a context menu", async ({ page }) => {
  await mountMerge(page);
  await page.evaluate(async () => {
    const reactPath = "/node_modules/.vite/deps/react.js";
    const domPath = "/node_modules/.vite/deps/react-dom_client.js";
    const editorPath = "/src/features/vcs/MergeEditor.tsx";
    const { createElement } = (await import(reactPath)).default;
    const dom = await import(domPath);
    const { createRoot } = dom.default ?? dom;
    const { MergeEditor } = await import(editorPath);
    const first = document.getElementById("merge-host")!;
    first.style.right = "50%";
    const second = document.createElement("div");
    second.id = "merge-second";
    second.style.cssText = "position:fixed;inset:0 0 0 50%;z-index:500;display:flex;background:white";
    document.body.append(second);
    createRoot(second).render(
      createElement(MergeEditor, {
        input: { key: "merge:second.ts", data: { path: "/project/second.ts" } },
      }),
    );
  });
  const second = page.locator("#merge-second");
  await expect(second.getByRole("region", { name: "Result" }).locator(".cm-content")).toBeVisible();
  await page.locator("#merge-host").getByRole("button", { name: "Resolve Simple Conflicts" }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  await expect(second.locator("[class*=status]").first()).toHaveText("1 change, 2 conflicts");
  await second
    .getByRole("region", { name: "Result" })
    .locator(".cm-line", { hasText: "same" })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Ignore", exact: true }).click();
  await expect(second.locator("[class*=status]").first()).toHaveText("1 change, 1 conflict");
  await expect(status(page)).toHaveText("No changes, 1 conflict");
});

test("difference navigation focuses and centres the merge result caret with synchronized sides", async ({ page }) => {
  const base = Array.from({ length: 800 }, (_, i) => `const value${i} = ${i};`);
  const ours = [...base];
  const theirs = [...base];
  for (const i of [100, 400, 700]) {
    ours[i] = `const ours${i} = ${i};`;
    theirs[i] = `const theirs${i} = ${i};`;
  }
  await mountMerge(page, [base.join("\n"), ours.join("\n"), theirs.join("\n")]);
  const pane = result(page);
  const check = async (line: number) => {
    await expect(pane.locator(".cm-editor")).toHaveClass(/cm-focused/);
    await expect
      .poll(() =>
        pane.locator(".cm-content").evaluate((content) => {
          const view = (content as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
          const head = view.state.selection.main.head;
          const at = view.state.doc.lineAt(head);
          const rect = view.scrollDOM.getBoundingClientRect();
          const coords = view.coordsAtPos(head)!;
          return {
            line: at.number,
            column: head - at.from,
            centred: Math.abs((coords.top + coords.bottom) / 2 - rect.top - rect.height / 2) < 3,
            cursor: getComputedStyle(view.dom.querySelector(".cm-cursor")!).display !== "none",
            blinking: /cm-blink/.test(getComputedStyle(view.dom.querySelector(".cm-cursorLayer")!).animationName),
          };
        }),
      )
      .toEqual({ line, column: 0, centred: true, cursor: true, blinking: true });
    await expect
      .poll(async () => {
        const tops = await page.locator("#merge-host .cm-content").evaluateAll(
          (els, line) =>
            els.map((content) => {
              const view = (content as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
              return view.documentTop + view.lineBlockAt(view.state.doc.line(line).from).top;
            }),
          line,
        );
        return Math.max(...tops) - Math.min(...tops);
      })
      .toBeLessThan(2);
  };
  await page.getByRole("button", { name: "Next Change", exact: true }).click();
  await check(101);
  await page.keyboard.press("F7");
  await check(401);
  await page.keyboard.press("F7");
  await check(701);
  await page.getByRole("button", { name: "Previous Change", exact: true }).click();
  await check(401);
  await page.keyboard.press("Shift+F7");
  await check(101);
});

for (const jump of ["F7", "scrollHeight"]) {
  test(`a delayed follower clamp after ${jump} does not pull Result away from the conflict`, async ({ page }) => {
    await page.setViewportSize({ width: 980, height: 660 });
    const base = lines(...Array.from({ length: 120 }, (_, i) => `line ${i}`));
    await mountMerge(page, [base, base.replace("line 108\n", "ours\n"), base.replace("line 108\n", "theirs\n")]);
    const follower = page.getByRole("region", { name: "Your version" }).locator(".cm-scroller");
    // Simulate WebKit clamping a side pane as CodeMirror replaces its viewport gaps.
    await follower.evaluate((el) => {
      el.addEventListener("scroll", function clamp() {
        if (el.scrollTop < 1000) return;
        el.removeEventListener("scroll", clamp);
        requestAnimationFrame(() => {
          el.addEventListener("scroll", () => el.setAttribute("data-clamped", "true"), { once: true });
          el.scrollTop = 200;
        });
      });
    });
    if (jump === "F7") {
      await result(page)
        .locator(".cm-content")
        .click({ position: { x: 10, y: 10 } });
      await page.keyboard.press("F7");
    } else {
      await result(page)
        .locator(".cm-scroller")
        .evaluate((el) => (el.scrollTop = el.scrollHeight));
    }
    await expect(follower).toHaveAttribute("data-clamped", "true");
    await expect(result(page).getByText("line 108", { exact: true })).toBeInViewport();
    await expect(
      page.getByRole("region", { name: "Your version" }).getByText("ours", { exact: true }),
    ).toBeInViewport();
    await expect(
      page.getByRole("region", { name: "Their version" }).getByText("theirs", { exact: true }),
    ).toBeInViewport();
  });
}

test("scrolling one pane sideways scrolls the other two to the same offset", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  const long = (tag: string) => `const ${tag} = "${"x".repeat(400)}";`;
  await mountMerge(page, [
    lines(long("base"), "a", "b"),
    lines(long("ours"), "a", "b"),
    lines(long("theirs"), "a", "b"),
  ]);
  const lefts = () =>
    page
      .locator("#merge-host .cm-scroller")
      .evaluateAll((els) => els.map((el) => Math.round((el as HTMLElement).scrollLeft)));
  for (const pane of ["Your version", "Result", "Their version"]) {
    const offset = pane === "Result" ? 240 : pane === "Your version" ? 120 : 60;
    await page
      .getByRole("region", { name: pane })
      .locator(".cm-scroller")
      .evaluate((el, x) => (el.scrollLeft = x), offset);
    await expect.poll(lefts).toEqual([offset, offset, offset]);
  }
});

test("says when every change is processed and saves the result from the notice", async ({ page }) => {
  await mountMerge(page);
  await captureWrites(page);
  const notice = page.locator("#merge-host").getByText("All changes have been processed.");
  await expect(notice).toBeHidden();
  await page.getByRole("button", { name: "Resolve Simple Conflicts" }).click();
  await expect(status(page)).toHaveText("No changes, 1 conflict");
  await expect(notice).toBeHidden();
  // The conflict left takes both sides.
  await page.getByRole("region", { name: "Your version" }).locator(".cm-merge-accept").first().click();
  await expect(notice).toBeHidden();
  await page.getByRole("region", { name: "Their version" }).locator(".cm-merge-accept").first().click();
  await expect(status(page)).toHaveText("All conflicts resolved");
  await expect(notice).toBeVisible();
  await page.screenshot({ path: process.env.MERGE_SHOT, animations: "disabled" }).catch(() => undefined);
  await page.getByRole("button", { name: "Save changes and finish merging" }).click();
  // Nothing is left to confirm: the result is written and staged.
  await expect.poll(async () => (await writes(page)).some((call) => call.command === "vcsStage")).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Find opens the editor's find bar over each merge pane", async ({ page }) => {
  await mountMerge(page);
  const host = page.locator("#merge-host");
  await result(page).locator(".cm-line").first().click();
  await page.keyboard.press("Meta+F");
  const bar = result(page).getByRole("search", { name: "Find in file" });
  await expect(bar).toBeVisible();
  await expect(host.locator(".cm-search")).toHaveCount(0);
  await page.keyboard.type("total");
  await expect(bar.getByText("1/1")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);

  // Replace in the result; the read-only versions only find.
  await result(page).locator(".cm-line").first().click();
  await page.keyboard.press("Meta+R");
  await expect(result(page).getByRole("search", { name: "Replace in file" })).toBeVisible();
  const theirs = page.getByRole("region", { name: "Their version" });
  await theirs.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+R");
  await expect(theirs.getByRole("search", { name: "Find in file" })).toBeVisible();
  // Each pane keeps its own bar.
  await expect(result(page).getByRole("search", { name: "Replace in file" })).toBeVisible();
  await expect(host.locator(".cm-search")).toHaveCount(0);
});

test("Find Next in Your version keeps merge buttons usable and the Result viewport steady", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 660 });
  const base = lines(...Array.from({ length: 120 }, (_, i) => `line ${i}`));
  const ours = base.replace("line 108\n", "ours\n");
  const theirs = base.replace("line 108\n", lines("accepted", "a", "b", "c", "d", "e"));
  await mountMerge(page, [base, ours, theirs]);

  const left = page.getByRole("region", { name: "Your version" });
  await left.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+F");
  const bar = left.getByRole("search", { name: "Find in file" });
  await expect(bar).toBeVisible();
  await page.keyboard.type("line 11");
  await expect(bar.getByText("1/11", { exact: true })).toBeVisible();
  await page.keyboard.press("Meta+G");
  await expect(bar.getByText("2/11", { exact: true })).toBeVisible();
  const scroller = result(page).locator(".cm-scroller");
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const ignore = left.locator(".cm-merge-ignore");
  await expect(ignore).toBeInViewport();
  const top = await scroller.evaluate((el) => el.scrollTop);
  await ignore.click();
  await expect(ignore).toHaveCount(0);
  await page.getByRole("region", { name: "Their version" }).locator(".cm-merge-accept").click();
  await expect(result(page).getByText("accepted", { exact: true })).toBeInViewport();
  await expect(bar).toBeVisible();
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - top)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
});

test("the merge toolbar folds matching unchanged sections together and keeps undo history", async ({ page }) => {
  const tail = lines(...Array.from({ length: 80 }, (_, i) => "fixed " + i));
  await mountMerge(page, [BASE + tail, OURS + tail, THEIRS + tail]);
  const toolbar = page.getByRole("toolbar", { name: "Merge", exact: true });
  const group = toolbar.getByRole("group", { name: "Apply non-conflicting changes" });
  await expect(group.getByRole("button")).toHaveText(["Left", "All", "Right"]);
  await group.getByRole("button", { name: "Apply All Non-Conflicting Changes" }).click();
  const collapse = toolbar.getByRole("button", { name: "Collapse Unchanged Fragments" });
  await collapse.click();
  const folds = page.locator("#merge-host .cm-collapsedLines button");
  await expect(folds).toHaveCount(3);
  await page.evaluate(async () => {
    const path = "/src/platform/i18n.ts";
    await (await import(path)).setLocale("zh");
  });
  await expect(folds.nth(1)).toContainText("行未改动");
  await page.evaluate(async () => {
    const path = "/src/platform/i18n.ts";
    await (await import(path)).setLocale("en");
  });
  await folds.nth(1).press("Enter");
  await expect(folds).toHaveCount(0);
  await result(page).locator(".cm-content").focus();
  await page.keyboard.press("Meta+Z");
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  await expect.poll(() => text(result(page))).toContain("\nc\n");
});

test("the result menu can take both sides in order or settle a conflict in one step", async ({ page }) => {
  await mountMerge(page);
  const line = (value: string) => result(page).locator(".cm-line", { hasText: value });
  await line("same").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Accept Left Side" }).click();
  await expect(line("mine")).toBeVisible();
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  await line("mine").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Accept Right Side" }).click();
  await expect.poll(() => text(result(page))).toContain("\nmine\nyours\n");
  await line("price").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Resolve using Right" }).click();
  await expect(status(page)).toHaveText("1 change, No conflicts");
  await page.getByRole("button", { name: "Revert Conflict Resolution" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(status(page)).toHaveText("1 change, No conflicts");
});

test("line highlighting keeps Result, whitespace comparison asks before restarting", async ({ page }) => {
  await mountMerge(page, [BASE, OURS.replace("\nc\n", "\n c \n"), THEIRS]);
  const settings = page.locator("#merge-host").getByRole("button", { name: "Settings" });
  const choose = async (name: string) => {
    await settings.click();
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  };
  const words = page.locator("#merge-host .cm-mergeWordLayer .cm-mergeWord-conflict");
  await expect(words.first()).toBeVisible();
  await result(page).locator(".cm-content").focus();
  await page.keyboard.insertText("manual");
  await choose("Lines");
  await expect(words).toHaveCount(0);
  await expect.poll(() => text(result(page))).toContain("manual");
  await choose("Words");
  await expect(words.first()).toBeVisible();
  await choose("Trim whitespaces");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => text(result(page))).toContain("manual");
  await choose("Trim whitespaces");
  await page.getByRole("dialog").getByRole("button", { name: "Discard Changes and Restart Merge" }).click();
  await expect(status(page)).toHaveText("1 change, 2 conflicts");
  await expect.poll(() => text(result(page))).not.toContain("manual");
});

test("synchronized scrolling can be turned off and on in a merge", async ({ page }) => {
  const tail = lines(...Array.from({ length: 160 }, (_, i) => "fixed " + i));
  await mountMerge(page, [BASE + tail, OURS + tail, THEIRS + tail]);
  const toggle = async () => {
    await page.locator("#merge-host").getByRole("button", { name: "Settings" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Synchronize Scrolling" }).click();
  };
  const scrollers = page.locator("#merge-host .cm-scroller");
  await toggle();
  await scrollers.nth(1).evaluate((el) => {
    el.scrollTop = 500;
  });
  await expect.poll(() => scrollers.evaluateAll((nodes) => nodes.map((n) => n.scrollTop))).toEqual([0, 500, 0]);
  await toggle();
  await scrollers.nth(1).evaluate((el) => {
    el.scrollTop = 1000;
  });
  await expect.poll(() => scrollers.evaluateAll((nodes) => nodes.every((n) => n.scrollTop > 800))).toBe(true);
});

test("merge shortcuts accept at the caret and guard unfinished Apply", async ({ page }) => {
  await mountMerge(page);
  await captureWrites(page);
  await result(page).locator(".cm-line", { hasText: "same" }).click();
  await page.keyboard.press("Control+Meta+ArrowRight");
  await expect.poll(() => text(result(page))).toContain("\nmine\n");
  await page.keyboard.press("Meta+Enter");
  await expect(page.getByRole("dialog")).toContainText("Save and mark the file as resolved anyway?");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  expect(await writes(page)).toEqual([]);
});

test("appearance affects all three panes without resetting a merge decision", async ({ page }) => {
  await mountMerge(page);
  const host = page.locator("#merge-host");
  await host.getByRole("button", { name: "Apply All Non-Conflicting Changes" }).click();
  await host.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("menuitem", { name: "Appearance" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Show Line Numbers" }).click();
  await expect(host.locator(".cm-lineNumbers:visible")).toHaveCount(0);
  await expect(status(page)).toHaveText("No changes, 2 conflicts");
  await expect.poll(() => text(result(page))).toContain("\nC\n");
});

test("F7 in a side pane skips the other side's changes and keeps focus", async ({ page }) => {
  await mountMerge(page);
  const ours = page.getByRole("region", { name: "Your version" }).locator(".cm-content");
  await ours.focus();
  await page.keyboard.press("F7");
  await expect(ours).toBeFocused();
  await expect
    .poll(() =>
      page.locator("#merge-host .cm-content").evaluateAll((nodes) =>
        nodes.map((node) => {
          const { state } = (node as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
          return state.doc.lineAt(state.selection.main.head).text;
        }),
      ),
    )
    .toEqual(["mine", "same", "yours"]);
});
