import type { EditorView } from "@codemirror/view";
import type { Page } from "@playwright/test";
import type { MemoryBackend } from "../src/editor/core/backend";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openChain(page: Page) {
  await page.evaluate(async () => {
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff, withChain } = await import(inputPath);
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: false }));
    const files = ["a.ts", "b.ts"].map((name) => ({
      path: `/dev/acme-api/${name}`,
      left: { type: "text", text: "same\nbefore\ntail\n", label: "HEAD" },
      right: { type: "text", text: "same\nafter\ntail\n", label: "Working tree" },
    }));
    await openDiff(withChain(files, 0), { preview: true });
  });
  const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
  await expect(toolbar).toContainText("1 difference");
  return toolbar;
}

test("includes and excludes original and working lines in a unified diff selection", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const path = "/dev/acme-api/lines.txt";
    const before = "start\nold one\nold two\nold three\nend\n";
    const after = "start\nnew one\nnew two\nnew three\nend\n";
    const handlers = window.__ipc.handlers;
    handlers.vcs_file_at = () => before;
    handlers.vcs_diff_hunks = () => [
      { kind: "modified", start: 1, lines: 3, oldStart: 1, oldLines: 3, oldText: "old one\nold two\nold three\n" },
    ];
    handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    (docBackend() as MemoryBackend).files.set(path, after);
    const storePath = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storePath);
    const status = { path, relPath: "lines.txt", unstaged: "modified", staged: null, renamedFrom: null };
    useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(/* @vite-ignore */ inputPath);
    await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "unified" });
  });

  const marker = page.locator(".cm-include-hunk");
  await expect(marker).toBeChecked();
  const file = page.getByRole("checkbox", { name: "Include file in commit" });
  await expect(file).toBeChecked();
  // The block checkbox sits on the block's first row, its first deleted line.
  const first = page.locator(".cm-diffChunkRows-deleted > .cm-diffChunkRow").filter({ hasText: "old one" });
  await expect
    .poll(async () => {
      const box = await marker.boundingBox();
      const row = await first.boundingBox();
      return box && row && Math.abs(box.y + box.height / 2 - row.y - row.height / 2);
    })
    .toBeLessThan(2);
  await marker.uncheck();
  await expect(file).not.toBeChecked();
  await marker.check();
  await expect(file).toBeChecked();
  const old = page.locator(".cm-diffChunkRows-deleted > .cm-diffChunkRow").filter({ hasText: "old two" });
  await old.click({ button: "right", position: { x: 14, y: 8 } });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await menu.getByRole("menuitem", { name: "Exclude Selected Lines from Commit" }).click();
  await expect(marker).toHaveJSProperty("indeterminate", true);

  await expect(file).toHaveJSProperty("indeterminate", true);
  const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
  await expect(toolbar).toContainText("6 differences, 5 included");

  const start = (await old.boundingBox())!;
  const end = (await page.locator(".cm-line").filter({ hasText: "new one" }).boundingBox())!;
  await page.mouse.move(start.x + 1, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + 48, end.y + end.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator(".cm-unified-commit-selected")).toHaveText(["old two", "old three", "new one"]);
  const selectionColors = await page
    .locator(".cm-unified-commit-selected")
    .evaluateAll((rows) => rows.map((row) => getComputedStyle(row).backgroundColor));
  expect(new Set(selectionColors).size).toBe(1);
  await old.click({ button: "right", position: { x: 16, y: 8 } });
  await menu.getByRole("menuitem", { name: "Exclude Selected Lines from Commit" }).click();

  const excluded = await page.evaluate(async () => {
    const storePath = "/src/features/vcs/commitStore.ts";
    const { useCommit } = await import(/* @vite-ignore */ storePath);
    const byHunk = useCommit.getState().excludedHunkLines.get("/dev/acme-api/lines.txt");
    return [...(byHunk?.values() ?? [])].map((lines) => ({ old: [...lines.old], current: [...lines.current] }));
  });
  expect(excluded).toEqual([{ old: [1, 2], current: [0] }]);
  await page.mouse.move(end.x + 48, end.y + end.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 1, start.y + start.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator(".cm-unified-commit-selected")).toHaveText(["old two", "old three", "new one"]);
  await old.click({ button: "right", position: { x: 16, y: 8 } });
  await menu.getByRole("menuitem", { name: "Include Selected Lines in Commit" }).click();
  await expect(marker).toBeChecked();
  await expect(marker).toHaveJSProperty("indeterminate", false);
  await file.focus();
  await page.keyboard.press("Space");
  await expect(marker).not.toBeChecked();
  await expect(toolbar).toContainText("1 difference, 0 included");
  await toolbar.getByRole("button", { name: "Viewer", exact: true }).click();
  await page.getByRole("option", { name: "Side-by-side viewer", exact: true }).click();
  await expect(file).not.toBeChecked();
  await expect
    .poll(async () => {
      const header = (await file.boundingBox())!;
      const gutter = (await marker.boundingBox())!;
      return Math.abs(header.x + header.width / 2 - gutter.x - gutter.width / 2);
    })
    .toBeLessThan(2);
  await marker.check();
  await expect(file).toBeChecked();
  await expect(toolbar).not.toContainText("0 included");
});

test("word highlights follow the text when the commit checkboxes appear", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const path = "/dev/acme-api/config.txt";
    const line = "theme = ocean";
    // The long line keeps the content width unchanged when the gutter shifts the text.
    const before = line + "\n" + "x".repeat(200) + "\n";
    const after = before.replace("ocean", "sunset");
    const handlers = window.__ipc.handlers;
    handlers.vcs_file_at = () => before;
    const ready = new Promise<void>((resolve) =>
      window.addEventListener("show-hunks", () => resolve(), { once: true }),
    );
    handlers.vcs_diff_hunks = async () => {
      await ready;
      return [{ kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: line + "\n" }];
    };
    handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    (docBackend() as MemoryBackend).files.set(path, after);
    const storePath = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storePath);
    const status = { path, relPath: "config.txt", unstaged: "modified", staged: null, renamedFrom: null };
    useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(/* @vite-ignore */ inputPath);
    await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "split" });
  });

  // Let both panes paint their words before the hunk request returns.
  await expect(page.locator(".cm-diffWordLayer .cm-diffWord")).toHaveCount(2);
  await page.evaluate(() => window.dispatchEvent(new Event("show-hunks")));
  await expect(page.locator(".cm-include-hunk")).toBeChecked();
  for (const [side, word] of [
    ["a", "ocean"],
    ["b", "sunset"],
  ] as const) {
    const pane = page.locator(`.cm-merge-${side}`);
    await expect
      .poll(() =>
        pane.evaluate((el, word) => {
          const view = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
          const start = view.state.doc.line(1).text.indexOf(word);
          const rect = el.querySelector(".cm-diffWord")!.getBoundingClientRect();
          return Math.max(
            Math.abs(rect.left - view.coordsAtPos(start)!.left),
            Math.abs(rect.right - view.coordsAtPos(start + word.length, -1)!.right),
          );
        }, word),
      )
      .toBeLessThan(1);
  }
});

// #9508: the checkbox column emptied on every edit until the blocks were rechecked; when it came back
// the text moved right and the caret stayed drawn where the text had been.
const recheckCases = [
  { name: "an edit is rechecked", from: "hunk", to: "hunk", long: false },
  { name: "an edit is rechecked, with a long line", from: "hunk", to: "hunk", long: true },
  { name: "the first change shows the column", from: "empty", to: "hunk", long: false },
  { name: "an edit back to the original hides the column", from: "hunk", to: "empty", long: false },
  { name: "a failed recheck hides the column", from: "hunk", to: "throw", long: false },
] as const;
for (const { name, from, to, long } of recheckCases) {
  test(`keeps the caret at the typed text when ${name}`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ from, long }) => {
        const path = "/dev/acme-api/version.d.ts";
        const first = long ? `interface Version { // ${"x".repeat(600)}` : "interface Version {";
        const before = `${first}\n  id: string;\n}\n`;
        const after = `${first}\n  id: string;\n  checksum?: string; // \n}\n`;
        const state = window as unknown as { recheck: string };
        state.recheck = from;
        const handlers = window.__ipc.handlers;
        handlers.vcs_file_at = () => before;
        handlers.vcs_diff_hunks = () => {
          if (state.recheck === "throw") throw new Error("unavailable");
          if (state.recheck === "empty") return [];
          return [{ kind: "added", start: 2, lines: 1, oldStart: 2, oldLines: 0, oldText: "" }];
        };
        handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
        const backendPath = "/src/editor/core/backend.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendPath);
        (docBackend() as MemoryBackend).files.set(path, after);
        const storePath = "/src/features/vcs/store.ts";
        const { useVcs } = await import(/* @vite-ignore */ storePath);
        const status = { path, relPath: "version.d.ts", unstaged: "modified", staged: null, renamedFrom: null };
        useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
        const inputPath = "/src/features/vcs/diffInput.ts";
        const { openDiff } = await import(/* @vite-ignore */ inputPath);
        await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "split" });
      },
      { from, long },
    );

    const right = page.locator(".cm-merge-b");
    const marker = right.locator(".cm-include-hunk");
    await expect(right.locator(".cm-content")).toBeVisible();
    await expect(marker).toHaveCount(from === "hunk" ? 1 : 0);
    await right.locator(".cm-line").nth(2).click();
    await page.keyboard.press("End");
    await page.evaluate((to) => ((window as unknown as { recheck: string }).recheck = to), to);
    await page.keyboard.type("md");
    // The column is back, or gone, once the edit has been rechecked.
    if (to === "hunk") await expect(marker).toBeEnabled();
    else await expect(right.locator(".cm-include-control")).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const content = document.querySelector(".cm-merge-b .cm-content") as HTMLElement & {
            cmTile: { view: EditorView };
          };
          const view = content.cmTile.view;
          const caret = view.dom.querySelector(".cm-cursor-primary")!.getBoundingClientRect();
          return Math.round(Math.abs(caret.left - view.coordsAtPos(view.state.selection.main.head)!.left));
        }),
      )
      .toBeLessThan(3);
  });
}

test("keeps the gutter width and caret when an existing hunk is offscreen", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: false }));
    const path = "/dev/acme-api/version.d.ts";
    const lines = Array.from({ length: 500 }, (_, i) => "// line " + i);
    const before = lines.join("\n") + "\n";
    lines[450] = "// existing change";
    const after = lines.join("\n") + "\n";
    const handlers = window.__ipc.handlers;
    handlers.vcs_file_at = () => before;
    handlers.vcs_diff_hunks = ({ newText }) => {
      const hunk = (start: number) => ({
        kind: "modified",
        start,
        lines: 1,
        oldStart: start,
        oldLines: 1,
        oldText: "// line " + start + "\n",
      });
      return newText === after ? [hunk(450)] : [hunk(2), hunk(450)];
    };
    handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    (docBackend() as MemoryBackend).files.set(path, after);
    const storePath = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storePath);
    const status = { path, relPath: "version.d.ts", unstaged: "modified", staged: null, renamedFrom: null };
    useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(/* @vite-ignore */ inputPath);
    await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "split" });
  });
  const right = page.locator(".cm-merge-b");
  const marker = right.locator(".cm-include-hunk");
  const gutter = right.locator(".cm-include-gutter");
  await expect(right.locator(".cm-content")).toBeVisible();
  await expect(marker).toHaveCount(1);
  await right.locator(".cm-content").evaluate((content) => {
    const view = (content as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    view.dispatch({ selection: { anchor: view.state.doc.line(3).to }, scrollIntoView: true });
    view.focus();
  });
  await expect(marker).toHaveCount(0);
  await expect.poll(async () => (await gutter.boundingBox())?.width ?? 0).toBeGreaterThan(0);
  const width = (await gutter.boundingBox())!.width;
  await page.keyboard.type("md");
  await expect(marker).toBeEnabled();
  expect((await gutter.boundingBox())!.width).toBe(width);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const content = document.querySelector(".cm-merge-b .cm-content") as HTMLElement & {
          cmTile: { view: EditorView };
        };
        const view = content.cmTile.view;
        const caret = view.dom.querySelector(".cm-cursor-primary")!.getBoundingClientRect();
        return Math.round(Math.abs(caret.left - view.coordsAtPos(view.state.selection.main.head)!.left));
      }),
    )
    .toBeLessThan(3);
});

test("a narrow diff keeps navigation, settings and the difference count visible", async ({ workbench: page }) => {
  const toolbar = await openChain(page);
  await page.setViewportSize({ width: 400, height: 600 });
  const clipped = await toolbar.evaluate((bar) => {
    const bounds = bar.getBoundingClientRect();
    const items = [...bar.querySelectorAll("button, span")].filter(
      (el) => el.matches("button") || el.textContent === "1 difference",
    );
    return items.flatMap((el) => {
      const box = el.getBoundingClientRect();
      if (el.matches("button") && !box.width) return [];
      return !box.width ||
        box.right > bounds.right + 1 ||
        box.bottom > bounds.bottom + 1 ||
        el.scrollWidth > el.clientWidth + 1
        ? [el.getAttribute("aria-label") || el.textContent]
        : [];
    });
  });
  expect(clipped).toEqual([]);
  await toolbar.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Viewer", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Unified viewer", exact: true }).click();
  await expect(toolbar.locator("..").locator(".cm-editor")).toHaveCount(1);
  await toolbar.getByRole("button", { name: "Next Difference", exact: true }).click();
  await expect(toolbar).toContainText("1 of 1 differences");
});

test("revision titles keep both filenames in view when the diff divider moves", async ({ workbench: page }) => {
  const leftName = "OrderRoutes.ts";
  const rightName = "OrdersRoutes.ts";
  const directory = "services/customer-orders/fulfillment/warehouse-routing/primary";
  await page.setViewportSize({ width: 800, height: 650 });
  await stubDesktop(page);
  await page.evaluate(
    async ({ directory, leftName, rightName }) => {
      const inputPath = "/src/features/vcs/diffInput.ts";
      const layoutPath = "/src/workbench/toolwindows/store.ts";
      const { openDiff } = await import(inputPath);
      const { hideAllToolWindows } = await import(layoutPath);
      const leftPath = `/dev/acme-api/${directory}/${leftName}`;
      const rightPath = `/dev/acme-api/${directory}/${rightName}`;
      window.__ipc.handlers.vcs_file_at = (args) =>
        args.rev === "7b70e02c" ? "export const region = 'east';\r\n" : "export const region = 'west';\n";
      window.__ipc.handlers.vcs_file_mode = () => "100644";
      hideAllToolWindows();
      localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", alignChanges: false }));
      await openDiff({
        path: rightPath,
        left: { type: "rev", rev: "7b70e02c", path: leftPath },
        right: { type: "rev", rev: "a8c5f31d", path: rightPath },
      });
    },
    { directory, leftName, rightName },
  );
  const left = page.getByTitle(/^7b70e02c .*OrderRoutes\.ts$/);
  const right = page.getByTitle(/^a8c5f31d .*OrdersRoutes\.ts$/);
  const filenamesFit = async () => {
    for (const [title, filename] of [
      [left, leftName],
      [right, rightName],
    ] as const) {
      await expect(title).toBeVisible();
      expect(await title.getAttribute("title")).toContain(`${directory}/${filename}`);
      const text = title.locator("span").filter({ hasText: filename }).last();
      expect(
        await text.evaluate((el, filename) => {
          const node = el.firstChild!;
          const range = document.createRange();
          range.setStart(node, (node.textContent ?? "").length - filename.length);
          range.setEnd(node, (node.textContent ?? "").length);
          const bounds = range.getBoundingClientRect();
          const clip = el.getBoundingClientRect();
          return bounds.left >= clip.left - 1 && bounds.right <= clip.right + 1;
        }, filename),
        `${filename} is visible within its revision label`,
      ).toBe(true);
    }
  };
  await filenamesFit();

  const divider = page.getByRole("separator", { name: "Resize diff panes" });
  const { x, y, width, height } = (await divider.boundingBox())!;
  const leftWidth = (await left.boundingBox())!.width;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2 - 96, y + height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await left.boundingBox())!.width).toBeLessThan(leftWidth - 60);
  await filenamesFit();
});

test("a medium-width diff keeps its full status beside the viewer tools", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 490, height: 650 });
  await page.evaluate(async () => {
    const layoutPath = "/src/workbench/toolwindows/store.ts";
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { hideAllToolWindows } = await import(layoutPath);
    const { openDiff, withChain } = await import(inputPath);
    hideAllToolWindows();
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: false }));
    const files = ["a.ts", "b.ts"].map((name) => ({
      path: `/dev/acme-api/${name}`,
      left: { type: "text", text: "const rate = 0.05;\r\n", label: "Before" },
      right: { type: "text", text: "const rate = 0.05;\n", label: "After", editable: true },
    }));
    await openDiff(withChain(files, 0));
  });

  const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
  const status = toolbar.getByText("Contents differ only in line separators", { exact: true });
  const settings = toolbar.getByRole("button", { name: "Settings", exact: true });
  await expect(status).toBeVisible();
  expect((await toolbar.boundingBox())!.width).toBeGreaterThan(380);
  await expect.poll(() => status.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
  const message = (await status.boundingBox())!;
  const gear = (await settings.boundingBox())!;
  expect(message.x).toBeGreaterThanOrEqual(gear.x + gear.width);
  expect(Math.abs(gear.y + gear.height / 2 - message.y - message.height / 2)).toBeLessThan(2);

  await expect(toolbar.getByRole("button", { name: "Compare Next File", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Viewer", exact: true })).toBeHidden();
  await settings.click();
  await page.getByRole("menuitem", { name: "Viewer", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Unified viewer", exact: true }).click();
  await expect(toolbar.locator("..").locator(".cm-editor")).toHaveCount(1);
});

test("combined diff file actions stay visible beside a long name in a narrow pane", async ({ workbench: page }) => {
  const longName = "OrderHistoryCustomerNotificationDeliveryPreferencesValidationDefaults.txt";
  const directory = "/dev/acme-api/src/main/orders/preferences";
  await page.evaluate(
    async (paths) => {
      const optionsPath = "/src/features/vcs/allInOneDiff.ts";
      const inputPath = "/src/features/vcs/diffInput.ts";
      const { setAllInOneDiff } = await import(optionsPath);
      const { openDiff, withChain } = await import(inputPath);
      setAllInOneDiff(true);
      await openDiff(
        withChain(
          paths.map((path) => ({
            path,
            left: { type: "text", text: "before\n", label: "HEAD" },
            right: { type: "worktree" },
          })),
          0,
        ),
      );
    },
    [`${directory}/${longName}`, `${directory}/Notes.txt`],
  );
  await page.setViewportSize({ width: 460, height: 600 });

  const file = page.getByRole("region", { name: longName, exact: true });
  const header = file.getByRole("button", { name: /^(Collapse|Expand) File$/ }).locator("..");
  const open = header.getByRole("button", { name: "Open in Separate Tab", exact: true });
  const jump = header.getByRole("button", { name: "Jump to Source", exact: true });
  await expect(open).toBeInViewport({ ratio: 1 });
  await expect(jump).toBeInViewport({ ratio: 1 });
  const label = header.getByText(longName, { exact: true });
  await expect(label).toHaveCSS("text-overflow", "ellipsis");
  const labelBox = (await label.boundingBox())!;
  const jumpBox = (await jump.boundingBox())!;
  expect(labelBox.x).toBeGreaterThan(jumpBox.x + jumpBox.width);
  await expect(header).toContainText("src/main/orders/preferences");

  await header.getByRole("button", { name: "Collapse File", exact: true }).click();
  await expect(file.getByRole("button", { name: "Expand File", exact: true })).toBeVisible();
  await open.click();
  await expect(page.getByRole("tab", { name: new RegExp(longName), selected: true })).toBeVisible();
});

test("combined diff paints the file header border over its sticky cover", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const inputPath = "/src/features/vcs/diffInput.ts";
    const optionsPath = "/src/features/vcs/allInOneDiff.ts";
    const { openDiff, withChain } = await import(inputPath);
    const { setAllInOneDiff } = await import(optionsPath);
    setAllInOneDiff(true);
    const files = ["first.ts", "second.ts"].map((name) => ({
      path: `/dev/acme-api/${name}`,
      left: { type: "text" as const, text: "before\n".repeat(60), label: "HEAD" },
      right: { type: "text" as const, text: "after\n".repeat(60), label: "Working tree" },
    }));
    await openDiff(withChain(files, 0));
  });

  const scroll = page.locator("[data-combined-scroll]");
  const block = page.locator("[data-combined-block]").first();
  const header = block.locator("[data-combined-header]");
  const headerPixels = async () => {
    const png = await header.screenshot({ scale: "css", animations: "disabled" });
    return header.evaluate(async (_, data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const context = document.createElement("canvas").getContext("2d")!;
      context.drawImage(image, 0, 0);
      const pixel = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data);
      return { top: pixel(30, 0), side: pixel(0, 20), corner: pixel(0, 0), inside: pixel(30, 3) };
    }, png.toString("base64"));
  };
  await expect(block.getByRole("button", { name: "Collapse File" })).toBeVisible();
  for (const offset of [0, 64]) {
    await scroll.evaluate((element, y) => (element.scrollTop = y), offset);
    await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(offset);
    const edges = await headerPixels();
    expect(edges.top).toEqual(edges.side);
    expect(edges.top).not.toEqual(edges.corner);
    expect(edges.top).not.toEqual(edges.inside);
  }

  await block.getByRole("button", { name: "Collapse File" }).click();
  await expect(block).toHaveAttribute("data-collapsed", "true");
  await scroll.evaluate((element) => (element.scrollTop = 0));
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(0);
  const edges = await headerPixels();
  expect(edges.top).toEqual(edges.side);
  expect(edges.top).not.toEqual(edges.corner);
  expect(edges.top).not.toEqual(edges.inside);
});

test("maximizes a diff preview tab and restores its previous layout", async ({ workbench: page }) => {
  const toolbar = await openChain(page);
  const viewer = toolbar.locator("..");
  const project = page.getByRole("tree", { name: "Project", exact: true });
  await expect(project).toBeVisible();
  const before = (await viewer.boundingBox())!;
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    (await import(path)).hideAllToolWindows();
  });
  await expect(project).toBeHidden();
  await expect.poll(async () => (await viewer.boundingBox())!.width).toBeGreaterThan(before.width + 100);
  await expect(toolbar).toContainText("1 difference");
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    (await import(path)).hideAllToolWindows();
  });
  await expect(project).toBeVisible();
  await expect.poll(async () => Math.abs((await viewer.boundingBox())!.width - before.width)).toBeLessThan(2);
  await expect(toolbar).toContainText("1 difference");
});

test("continues between changed files from toolbar buttons and the keymap", async ({ workbench: page }) => {
  const toolbar = await openChain(page);
  const selected = page.getByRole("tablist", { name: "Editor tabs" }).locator('[aria-selected="true"]');
  await expect(toolbar).toContainText("1 of 1 differences");
  await toolbar.getByRole("button", { name: "Next Difference", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Press again to go to the next file" })).toBeVisible();
  await expect(selected).toContainText("a.ts");
  await page.keyboard.press("F7");
  await expect(selected).toContainText("b.ts");
  await expect(toolbar).toContainText("1 of 1 differences");
  await toolbar.getByRole("button", { name: "Previous Difference", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Press again to go to the previous file" })).toBeVisible();
  await toolbar.getByRole("button", { name: "Previous Difference", exact: true }).click();
  await expect(selected).toContainText("a.ts");
  await expect(toolbar).toContainText("1 of 1 differences");
});

test("skips binary and unchanged siblings and restores after changing preview files", async ({ workbench: page }) => {
  const toolbar = await openChain(page);
  await page.evaluate(async () => {
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff, withChain } = await import(inputPath);
    const files = [
      ["a.ts", "after\n"],
      ["binary.dat", "\0binary"],
      ["unchanged.ts", "before\n"],
      ["z.ts", "after\n"],
    ].map(([name, text]) => ({
      path: `/dev/acme-api/${name}`,
      left: { type: "text", text: "before\n", label: "HEAD" },
      right: { type: "text", text, label: "Working tree" },
    }));
    await openDiff(withChain(files, 0), { preview: true });
  });
  await expect(toolbar).toContainText("1 difference");
  await page.evaluate(async () => {
    const layoutPath = "/src/workbench/toolwindows/store.ts";
    const { useToolWindowLayout, hideAllToolWindows } = await import(layoutPath);
    useToolWindowLayout.setState({ maximized: "left" });
    hideAllToolWindows();
  });
  await toolbar.locator("..").locator(".cm-content").last().focus();
  const selected = page.getByRole("tablist", { name: "Editor tabs" }).locator('[aria-selected="true"]');
  await page.keyboard.press("F7");
  await page.keyboard.press("F7");
  await expect(selected).toContainText("z.ts");
  await expect(toolbar).toContainText("1 of 1 differences");
  await page.keyboard.press("F7");
  await expect(selected).toContainText("z.ts");
  await page.keyboard.press("Shift+F7");
  await page.keyboard.press("Shift+F7");
  await expect(selected).toContainText("a.ts");
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    (await import(path)).hideAllToolWindows();
  });
  const maximized = await page.evaluate(async () => {
    const layoutPath = "/src/workbench/toolwindows/store.ts";
    return (await import(layoutPath)).useToolWindowLayout.getState().maximized;
  });
  expect(maximized).toBe("left");
  await expect(toolbar).toBeHidden();
  await expect(page.getByRole("tree", { name: "Project", exact: true })).toBeVisible();
});

for (const reducedMotion of ["reduce", "no-preference"] as const) {
  test.describe(`caret navigation with reducedMotion=${reducedMotion}`, () => {
    test.use({ reducedMotion });
    for (const [mode, alignChanges, side] of [
      ["split", false, 0],
      ["split", false, 1],
      ["split", true, 0],
      ["split", true, 1],
      ["unified", false, 0],
    ] as const) {
      test(`centres the visible caret during ${mode} navigation (aligned=${alignChanges}, pane=${side})`, async ({
        workbench: page,
      }) => {
        await page.evaluate(
          async ({ mode, alignChanges }) => {
            const inputPath = "/src/features/vcs/diffInput.ts";
            const { openDiff } = await import(inputPath);
            localStorage.setItem(
              "openidea.vcs.diffOptions",
              JSON.stringify({ mode, alignChanges, collapse: false, syncScroll: true }),
            );
            const lines = Array.from({ length: 800 }, (_, i) => `const value${i} = ${i};`);
            const right = [...lines];
            for (const i of [100, 400, 700]) right[i] = `const changed${i} = ${i};`;
            await openDiff({
              path: "/dev/acme-api/navigation.ts",
              line: 0, // Start before the first difference to exercise every navigation step.
              left: { type: "text", text: lines.join("\n"), label: "Before" },
              right: { type: "text", text: right.join("\n"), label: "After" },
            });
          },
          { mode, alignChanges },
        );
        const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
        await expect(toolbar).toContainText("3 differences");
        const pane = toolbar.locator("..").locator(".cm-editor").nth(side);
        await pane.locator(".cm-content").focus();
        const check = async (line: number) => {
          await expect(pane).toHaveClass(/cm-focused/);
          await expect
            .poll(() =>
              pane.locator(".cm-content").evaluate((content) => {
                const view = (content as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
                const head = view.state.selection.main.head;
                const line = view.state.doc.lineAt(head);
                const outer = content.closest<HTMLElement>(".cm-mergeView");
                const scroller = outer && outer.scrollHeight > outer.clientHeight ? outer : view.scrollDOM;
                const rect = scroller.getBoundingClientRect();
                const caret = view.coordsAtPos(head);
                const y = caret ? (caret.top + caret.bottom) / 2 : null;
                return {
                  line: line.number,
                  column: head - line.from,
                  centred: y !== null && Math.abs(y - rect.top - scroller.clientHeight / 2) < 3,
                  cursor: getComputedStyle(view.dom.querySelector(".cm-cursor")!).display !== "none",
                  blinking: /cm-blink/.test(getComputedStyle(view.dom.querySelector(".cm-cursorLayer")!).animationName),
                };
              }),
            )
            .toEqual({ line, column: 0, centred: true, cursor: true, blinking: true });
          if (mode === "split" && !alignChanges) {
            const scrollers = toolbar.locator("..").locator(".cm-scroller");
            await expect
              .poll(() => scrollers.evaluateAll(([left, right]) => Math.abs(left!.scrollTop - right!.scrollTop)))
              .toBeLessThan(2);
          }
        };
        await toolbar.getByRole("button", { name: "Next Difference", exact: true }).click();
        await check(101);
        await page.keyboard.press("F7");
        await check(401);
        await page.keyboard.press("F7");
        await check(701);
        await toolbar.getByRole("button", { name: "Previous Difference", exact: true }).click();
        await check(401);
        await page.keyboard.press("Shift+F7");
        await check(101);
      });
    }
  });
}

for (const reducedMotion of ["reduce", "no-preference"] as const) {
  test.describe(`far navigation with reducedMotion=${reducedMotion}`, () => {
    test.use({ reducedMotion });
    test("centres a far difference past wrapped lines and alignment spacers", async ({ workbench: page }) => {
      // Lines CodeMirror has not drawn have estimated heights: wrapped lines and the spacers that
      // align inserted lines are taller, which once left the caret near the bottom edge.
      await page.evaluate(async () => {
        const inputPath = "/src/features/vcs/diffInput.ts";
        const { openDiff } = await import(inputPath);
        localStorage.setItem(
          "openidea.vcs.diffOptions",
          JSON.stringify({ mode: "split", alignChanges: true, softWrap: true, collapse: false, syncScroll: true }),
        );
        const comment = ` # ${"a comment long enough to wrap in a side-by-side pane ".repeat(4)}`;
        const left = Array.from({ length: 400 }, (_, i) => `  key${i}: value${i}${i % 3 ? "" : comment}`);
        // Two lines inserted every 50 lines: each difference is several screens below the last.
        const right = left.flatMap((line, i) =>
          i % 50 === 24 ? [line, `  inserted${i}a: x`, `  inserted${i}b: x`] : [line],
        );
        await openDiff({
          path: "/dev/acme-api/configmap.yaml",
          line: 0,
          left: { type: "text", text: left.join("\n"), label: "Before" },
          right: { type: "text", text: right.join("\n"), label: "After" },
        });
      });
      const toolbar = page.getByRole("toolbar", { name: "Diff", exact: true });
      await expect(toolbar).toContainText("8 differences");
      const content = toolbar.locator("..").locator(".cm-editor").nth(1).locator(".cm-content");
      await content.focus();
      for (let n = 1; n <= 8; n++) {
        await page.keyboard.press("F7");
        await expect(toolbar).toContainText(`${n} of 8 differences`);
        await expect
          .poll(() =>
            content.evaluate(async (content) => {
              // Judge where the caret rests, not where it passes: the other pane draws its lines
              // a few frames after the jump, which can still move it.
              for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
              const view = (content as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
              const head = view.state.selection.main.head;
              const caret = view.coordsAtPos(head);
              const rect = view.scrollDOM.getBoundingClientRect();
              const middle = rect.top + view.scrollDOM.clientHeight / 2;
              return {
                line: view.state.doc.lineAt(head).text.trim(),
                centred: !!caret && Math.abs((caret.top + caret.bottom) / 2 - middle) < 3,
              };
            }),
          )
          .toEqual({ line: `inserted${n * 50 - 26}a: x`, centred: true });
      }
    });
  });
}

test("Go to Implementation works in the working-copy pane of a diff, by key and by Option+Command-click", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/Billing.kt";
  const target = "/dev/acme-api/settings.gradle.kts";
  await page.evaluate(
    async ({ path, target }) => {
      const after = "val order = service.create(req)\nprintln(order)\n";
      const handlers = window.__ipc.handlers;
      handlers.vcs_file_at = () => "val order = service.make(req)\nprintln(order)\n";
      handlers.vcs_diff_hunks = () => [
        { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "val order = service.make(req)\n" },
      ];
      handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
      handlers.lsp_goto_implementation = () => [
        { path: target, range: { start: { line: 20, col: 12 }, end: { line: 20, col: 17 } }, uri: null },
      ];
      const keymap = "/src/platform/keymap.ts";
      (await import(/* @vite-ignore */ keymap)).applyKeymapSettings("intellij-macos", {});
      const backendPath = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendPath);
      (docBackend() as MemoryBackend).files.set(path, after);
      const storePath = "/src/features/vcs/store.ts";
      const { useVcs } = await import(/* @vite-ignore */ storePath);
      const status = { path, relPath: "Billing.kt", unstaged: "modified", staged: null, renamedFrom: null };
      useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
      const inputPath = "/src/features/vcs/diffInput.ts";
      const { openDiff } = await import(/* @vite-ignore */ inputPath);
      await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "split" });
    },
    { path, target },
  );

  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  const diffTab = tabs.getByRole("tab", { name: /Billing\.kt/ });
  const right = page.locator(".cm-merge-b .cm-content");
  const left = page.locator(".cm-merge-a .cm-content");
  const targetTab = tabs.getByRole("tab", { name: "settings.gradle.kts", exact: true });
  const requests = async () => (await ipcCalls(page, "lsp_goto_implementation")) as { doc: number; pos: unknown }[];
  const symbol = right.locator(".cm-line").first();

  await symbol.click({ position: { x: 90, y: 8 } });
  await expect(right).toBeFocused();
  await page.keyboard.press("Alt+Meta+b");
  await expect(targetTab).toHaveAttribute("aria-selected", "true");
  await expect(diffTab).toBeVisible();
  const [first] = await requests();
  expect(first).toMatchObject({ pos: { line: 0 } });

  await diffTab.click();
  await left.click();
  await expect(left).toBeFocused();
  await symbol.click({ modifiers: ["Alt", "Meta"], position: { x: 90, y: 8 } });
  await expect(targetTab).toHaveAttribute("aria-selected", "true");
  await expect.poll(async () => (await requests()).length).toBe(2);
  const second = (await requests())[1]!;
  expect(second.doc).toBe(first!.doc);
  expect(second.pos).toEqual(first!.pos);
});

test("Find Usages and Show Usages work on a declaration in the working-copy pane of a diff", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const path = "/dev/acme-api/Billing.kt";
  const other = "/dev/acme-api/settings.gradle.kts";
  await page.evaluate(
    async ({ path, other }) => {
      const after = "val order = service.create(req)\nprintln(order)\n";
      const handlers = window.__ipc.handlers;
      handlers.vcs_file_at = () => "val order = service.make(req)\nprintln(order)\n";
      handlers.vcs_diff_hunks = () => [
        { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: "val order = service.make(req)\n" },
      ];
      handlers.fs_probe = () => ({ size: after.length, binary: false, tooLarge: false });
      handlers.lsp_references = () => ({
        locations: [
          { path, range: { start: { line: 0, col: 4 }, end: { line: 0, col: 9 } } },
          { path: other, range: { start: { line: 20, col: 12 }, end: { line: 20, col: 17 } } },
        ],
        incomplete: null,
      });
      const keymap = "/src/platform/keymap.ts";
      (await import(/* @vite-ignore */ keymap)).applyKeymapSettings("intellij-macos", {});
      const backendPath = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendPath);
      (docBackend() as MemoryBackend).files.set(path, after);
      const storePath = "/src/features/vcs/store.ts";
      const { useVcs } = await import(/* @vite-ignore */ storePath);
      const status = { path, relPath: "Billing.kt", unstaged: "modified", staged: null, renamedFrom: null };
      useVcs.setState({ status: [status], byPath: new Map([[path, status]]) });
      const inputPath = "/src/features/vcs/diffInput.ts";
      const { openDiff } = await import(/* @vite-ignore */ inputPath);
      await openDiff({ path, left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" }, mode: "split" });
    },
    { path, other },
  );

  const diffTab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: /Billing\.kt/ });
  const right = page.locator(".cm-merge-b .cm-content");
  const requests = async () => (await ipcCalls(page, "lsp_references")) as { pos: unknown }[];

  await right
    .locator(".cm-line")
    .first()
    .click({ position: { x: 30, y: 8 } });
  await expect(right).toBeFocused();
  await page.keyboard.press("Alt+F7");
  const tree = page.getByRole("tree", { name: /usages/i });
  await expect(tree.getByRole("treeitem", { name: "settings.gradle.kts 1 usage" })).toBeVisible();
  await expect(diffTab).toBeVisible();
  expect((await requests())[0]).toMatchObject({ pos: { line: 0 } });

  await diffTab.click();
  await right
    .locator(".cm-line")
    .first()
    .click({ position: { x: 30, y: 8 } });
  await expect(right).toBeFocused();
  await page.keyboard.press("Alt+Meta+F7");
  const popup = page.getByRole("dialog", { name: "Usages" });
  await expect(popup.getByTestId("usage-row")).toHaveCount(2);
  await expect(popup.getByRole("option", { name: /^settings\.gradle\.kts/ })).toBeVisible();
  await expect(diffTab).toBeVisible();
  await expect.poll(async () => (await requests()).length).toBe(2);
});

test("Escape twice closes two diff tabs without refocusing by hand", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(inputPath);
    for (const name of ["a.ts", "b.ts"]) {
      await openDiff({
        path: `/dev/acme-api/${name}`,
        left: { type: "text", text: "before", label: "HEAD" },
        right: { type: "text", text: "after", label: "Working tree" },
      });
    }
  });
  const tabs = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(page.locator("[data-editor-focus] .cm-content:focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(tabs).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(tabs).toHaveCount(0);
});

test("Go to Line stays in the focused diff pane and reveals collapsed lines", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const inputPath = "/src/features/vcs/diffInput.ts";
    const { openDiff } = await import(inputPath);
    const contextPath = "/src/platform/context.ts";
    (await import(contextPath)).setContext("agentInputAvailable", true);
    localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ mode: "split", collapse: true }));
    const lines = Array.from({ length: 300 }, (_, i) => `common line ${i + 1}`).join("\n");
    await openDiff({
      path: "/dev/acme-api/lines.txt",
      left: { type: "text", text: lines, label: "HEAD" },
      right: { type: "text", text: "inserted\n" + lines, label: "Working tree", editable: true },
    });
  });
  const field = page.getByRole("textbox", { name: "Line and column", exact: true });
  for (const [side, input, text, column] of [
    ["a", "140:5", "common line 140", 5],
    ["b", "250", "common line 249", 1],
  ] as const) {
    const pane = page.locator(`.cm-merge-${side} .cm-content`);
    await pane.focus();
    await page.keyboard.press("Meta+l");
    await expect(field).toBeFocused();
    await field.fill("0");
    await field.press("Enter");
    await expect(field).toBeFocused();
    await field.fill(input);
    await field.press("Enter");
    await expect(pane).toBeFocused();
    await expect(pane.getByText(text, { exact: true })).toBeInViewport();
    await page.keyboard.press("Meta+l");
    await expect(field).toHaveValue(`${input.split(":")[0]}:${column}`);
    await field.press("Escape");
    await expect(pane).toBeFocused();
  }
});
