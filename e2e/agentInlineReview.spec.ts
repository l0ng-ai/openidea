import type { EditorView } from "@codemirror/view";
import type { Locator, Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.AGENT_INLINE_REVIEW_EVIDENCE;

const sentence = "Сборщик читает очередь, проверяет подписи и складывает готовые пакеты на склад. ";
const paragraph = (middle: string) =>
  `${sentence.repeat(26)}Старый формат ${middle} поддерживается. ${sentence.repeat(26)}`;

interface Hunk {
  kind: "added" | "modified" | "deleted";
  start: number;
  lines: number;
  oldStart: number;
  oldLines: number;
  oldText: string;
}

/** Opens `path` with `text`, then puts it in the review queue with `hunks`. */
async function review(page: Page, path: string, text: string, hunks: Hunk[]) {
  await page.evaluate(
    async ({ path, text, hunks }) => {
      // Documents live in memory here.
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const h = window.__ipc.handlers;
      // Git has never seen the file: its marker runs down every line.
      h.vcs_line_hunks = () => [
        { kind: "added", start: 0, lines: text.split("\n").length - 1, oldStart: 0, oldLines: 0, oldText: "" },
      ];
      h.agent_review_hunks = () => ({ path, revision: 1, hunks, text, exact: true });
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
      const vcs = "/src/features/vcs/store.ts";
      const { useVcs } = await import(/* @vite-ignore */ vcs);
      useVcs.setState({ available: true, roots: ["/dev/acme-api"], version: useVcs.getState().version + 1 });
      const queue = "/src/features/agents/review/store.ts";
      const { receiveReview } = await import(/* @vite-ignore */ queue);
      receiveReview([{ path, revision: 1, hunks: hunks.length, newFile: false }]);
    },
    { path, text, hunks },
  );
}

async function theme(page: Page, name: "light" | "dark" | "dark-hc") {
  await page.evaluate(async (name) => {
    const workbench = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ workbench)).setTheme(name);
  }, name);
  // High Contrast is the dark theme with `data-contrast="high"`.
  if (name === "dark-hc") await expect(page.locator("html")).toHaveAttribute("data-contrast", "high");
  else await expect(page.locator("html")).toHaveAttribute("data-theme", name);
  await page.waitForTimeout(150);
}

/** Screenshots in both Islands themes, with and without a selection over the hunk. */
async function capture(page: Page, name: string) {
  if (!EVIDENCE) return;
  for (const mode of ["light", "dark", "dark-hc"] as const) {
    await theme(page, mode);
    await page.screenshot({ path: `${EVIDENCE}/${name}-${mode}.png`, animations: "disabled" });
  }
}

/** The bar of each of the two rows of the hunk touches neither their text nor a Git marker, and moves no text. */
async function expectBarsClear(editor: Locator, message: string) {
  const geometry = await editor.evaluate((el) => {
    const textLeft = (row: Element) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      return range.getClientRects()[0]!.left;
    };
    const rows = [...el.querySelectorAll(".cm-openidea-reviewRemovedRow, .cm-line.cm-openidea-reviewLine")];
    const bars = [...el.querySelectorAll(".cm-gutter:last-child .cm-openidea-reviewGutter")].map((cell) => {
      const box = cell.getBoundingClientRect();
      const style = getComputedStyle(cell, "::after");
      const right = box.right - parseFloat(style.right);
      const left = right - parseFloat(style.width);
      // A gutter column that clips never paints what sticks out of it.
      const column = cell.parentElement!;
      const box2 = column.getBoundingClientRect();
      const clips = getComputedStyle(column).overflowX !== "visible";
      return {
        left,
        right,
        width: parseFloat(style.width),
        clipped: clips && (left < box2.left || right > box2.right),
      };
    });
    return {
      bars,
      texts: rows.map(textLeft),
      unchanged: textLeft(el.querySelector(".cm-content > .cm-line")!),
      markers: [...el.querySelectorAll(".cm-openidea-laneBar")].map((m) => m.getBoundingClientRect().right),
    };
  });
  expect(geometry.bars, message).toHaveLength(2);
  expect(geometry.markers, message).not.toHaveLength(0);
  for (const bar of geometry.bars) {
    expect(bar.width, message).toBe(4);
    expect(bar.clipped, message).toBe(false);
    for (const text of geometry.texts) expect(bar.right, message).toBeLessThanOrEqual(text);
    for (const marker of geometry.markers) expect(bar.left, message).toBeGreaterThanOrEqual(marker);
  }
  for (const text of geometry.texts) expect(text, message).toBe(geometry.unchanged);
}

for (const [name, columns] of [
  ["without fold arrows", { folding: { showOutline: false } }],
  ["without line numbers", { appearance: { lineNumbers: false } }],
  ["without fold arrows and line numbers", { folding: { showOutline: false }, appearance: { lineNumbers: false } }],
] as const) {
  test(`the accent bar stays clear of the text and the Git marker ${name}`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(async (editor) => {
      const store = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ store);
      useProject.setState({ settings: { ...useProject.getState().settings, editor } as never });
    }, columns);
    await review(page, "/dev/acme-api/columns.ts", "const a = 1;\nconst b = 2;\n", [
      { kind: "modified", start: 1, lines: 1, oldStart: 1, oldLines: 1, oldText: "const b = 1;\n" },
    ]);
    const editor = page.locator(".cm-editor");
    await expect(editor.locator(".cm-openidea-reviewRemovedRow")).toHaveCount(1);
    await expect(editor.locator(".cm-foldGutter")).toHaveCount("folding" in columns ? 0 : 1);
    await expectBarsClear(editor, name);
    if (EVIDENCE) await page.screenshot({ path: `${EVIDENCE}/columns-${name.replaceAll(" ", "-")}.png` });

    // With nothing to review, every column and the text stand where they stood with the hunk.
    const layout = () =>
      editor.evaluate((el) => ({
        columns: [...el.querySelectorAll(".cm-gutter")].map((g) => g.getBoundingClientRect().width),
        text: el.querySelector(".cm-content > .cm-line")!.getBoundingClientRect().left,
        lane: el.querySelector(".cm-openidea-lane")!.getBoundingClientRect().width,
      }));
    const reviewed = await layout();
    await page.evaluate(async () => {
      const queue = "/src/features/agents/review/store.ts";
      (await import(/* @vite-ignore */ queue)).resetReview();
    });
    await expect(editor.locator(".cm-openidea-reviewRemovedRow")).toHaveCount(0);
    expect(await layout()).toEqual(reviewed);
    expect(reviewed.lane).toBe(4);
  });
}

test("the accent bar finds the agent's line in a file Git marks as added throughout", async ({ workbench: page }) => {
  await stubDesktop(page);
  const lines = Array.from({ length: 14 }, (_, i) => `export const retry_${i + 1} = ${i + 1};`);
  lines[6] = 'export const policy = "bounded retries";';
  await review(page, "/dev/acme-api/fresh.ts", lines.join("\n") + "\n", [
    {
      kind: "modified",
      start: 6,
      lines: 1,
      oldStart: 6,
      oldLines: 1,
      oldText: 'export const policy = "retry once";\n',
    },
  ]);
  const editor = page.locator(".cm-editor");
  const changed = editor.locator(".cm-line.cm-openidea-reviewLine");
  await expect(changed).toHaveCount(1);
  await expect(changed).toContainText("bounded retries");
  await expect(editor.locator(".cm-openidea-reviewRemovedRow")).toHaveText('export const policy = "retry once";');
  // The bar of the current hunk ends before the text of its line and of its removed line, and moves neither.
  for (const name of ["light", "dark", "dark-hc"] as const) {
    await theme(page, name);
    await expectBarsClear(editor, name);
  }
  await theme(page, "light");

  // One full-width mark, over the Git marks, which stay as they were.
  const marks = editor.locator(".cm-openidea-overviewMark-full[title='Agent change']");
  await expect(marks).toHaveCount(1);
  const gitMarks = editor.locator(".cm-openidea-overviewMark[title='Added lines']");
  await expect(gitMarks).not.toHaveCount(0);
  const [agent, git] = [(await marks.boundingBox())!, (await gitMarks.first().boundingBox())!];
  expect(agent.width).toBeGreaterThan(git.width);
  await expect(editor.getByTitle("Added lines (click to show)").first()).toBeVisible();
  await capture(page, "line");
});

test("marks the changed words in a wrapped paragraph and keeps a selection visible", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await stubDesktop(page);
  const after = paragraph("всё ещё");
  await review(page, "/dev/acme-api/notes.md", `# Формат\n\n${after}\n\nКонец.\n`, [
    { kind: "modified", start: 2, lines: 1, oldStart: 2, oldLines: 1, oldText: `${paragraph("все еще")}\n` },
  ]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-content")).toBeVisible();
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    const wrapped = document.querySelector(".cm-content")!.classList.contains("cm-lineWrapping");
    if (!wrapped) await executeAction("editor.toggleSoftWrap");
  });
  await expect(editor.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
  const added = editor.locator(".cm-content > .cm-line .cm-openidea-reviewWord");
  const removed = editor.locator(".cm-openidea-reviewRemovedRow .cm-openidea-reviewWord");
  await expect(added).toHaveText("всё ещё");
  await expect(removed).toHaveText("все еще");
  // The two words are a screen apart: the removed paragraph sits between them.
  await removed.scrollIntoViewIfNeeded();
  await capture(page, "paragraph-removed");
  await added.scrollIntoViewIfNeeded();
  await capture(page, "paragraph");

  // The selection layer lies under the translucent backgrounds.
  await editor.evaluate((el, text) => {
    const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
    const at = view.state.doc.toString().indexOf(text);
    view.dispatch({ selection: { anchor: at - 60, head: at + 60 } });
    view.focus();
  }, "всё ещё");
  await expect(editor.locator(".cm-selectionBackground").filter({ visible: true })).not.toHaveCount(0);
  await capture(page, "paragraph-selected");
});

// Markdown pads its lines its own way.
for (const extension of ["md", "txt"]) {
  test(`removed lines wrap at the width of the lines of a ${extension} file`, async ({ workbench: page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubDesktop(page);
    const after = paragraph("всё ещё");
    await review(page, `/dev/acme-api/width.${extension}`, `${after}\n\nКонец.\n`, [
      {
        kind: "modified",
        start: 0,
        lines: 1,
        oldStart: 0,
        oldLines: 1,
        oldText: `${paragraph("все еще")}\n`,
      },
    ]);
    const editor = page.locator(".cm-editor");
    await expect(editor.locator(".cm-content")).toBeVisible();
    await page.evaluate(async () => {
      const actions = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actions);
      const wrapped = document.querySelector(".cm-content")!.classList.contains("cm-lineWrapping");
      if (!wrapped) await executeAction("editor.toggleSoftWrap");
    });
    await expect(editor.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
    const edges = () =>
      editor.evaluate((el) => {
        // Where the text of a row has to wrap.
        const limit = (row: Element) =>
          row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
        return {
          removed: limit(el.querySelector(".cm-openidea-reviewRemovedRow")!),
          line: limit(el.querySelector(".cm-content > .cm-line.cm-openidea-reviewLine")!),
        };
      });
    await expect.poll(async () => (await edges()).removed - (await edges()).line).toBe(0);
  });
}

test("a word highlight wraps with its words", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await stubDesktop(page);
  const longer = "всё ещё, как и раньше, пока мы не перенесли оставшиеся пакеты и не сверили их подписи заново";
  await review(page, "/dev/acme-api/wrapped.txt", `${sentence}Старый формат ${longer} поддерживается. ${sentence}\n`, [
    {
      kind: "modified",
      start: 0,
      lines: 1,
      oldStart: 0,
      oldLines: 1,
      oldText: `${sentence}Старый формат все еще поддерживается. ${sentence}\n`,
    },
  ]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-content")).toBeVisible();
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    const wrapped = document.querySelector(".cm-content")!.classList.contains("cm-lineWrapping");
    if (!wrapped) await executeAction("editor.toggleSoftWrap");
  });
  const words = editor.locator(".cm-content > .cm-line .cm-openidea-reviewWord");
  await expect(words.first()).toBeVisible();
  const rows = await words.evaluateAll((marks) => marks.flatMap((m) => [...m.getClientRects()]).length);
  expect(rows).toBeGreaterThan(1);
  await capture(page, "wrapped");
});

test("marks changed words over syntax colours, and where a word was removed", async ({ workbench: page }) => {
  await stubDesktop(page);
  const text = [
    "export function total(items: number[]) {",
    '  const label = "payable amount";',
    "  return items.reduce((sum, item) => sum + item, 0);",
    "}",
    "",
  ].join("\n");
  await review(page, "/dev/acme-api/total.ts", text, [
    {
      kind: "modified",
      start: 1,
      lines: 2,
      oldStart: 1,
      oldLines: 2,
      oldText: '  const label = "total amount";\n  return items.reduce((sum, item) => sum + item.price, 0);\n',
    },
  ]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-content > .cm-line .cm-openidea-reviewWord")).toHaveText("payable");
  await expect(editor.locator(".cm-openidea-reviewGap")).toHaveCount(1);
  await expect(editor.locator(".cm-openidea-reviewRemovedRow .tok-keyword").first()).toHaveText("const");
  await capture(page, "code");
  await editor.evaluate((el) => {
    const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 8, head: view.state.doc.line(3).from + 20 } });
    view.focus();
  });
  await capture(page, "code-selected");
});

/** Where each button row's button and the text of every line stand. */
async function buttonLayout(editor: Locator) {
  return editor.evaluate((el) => {
    const scroller = el.querySelector(".cm-scroller")!.getBoundingClientRect();
    const rects = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()];
    };
    const lines = [...el.querySelectorAll(".cm-content > .cm-line, .cm-openidea-reviewRemovedRow")].flatMap(rects);
    return [...el.querySelectorAll(".cm-openidea-reviewActions button")].map((button) => {
      const box = button.getBoundingClientRect();
      const key = button.querySelector("kbd");
      return {
        fromRight: scroller.right - box.right,
        inside: box.left >= scroller.left,
        covers: lines.some((r) => r.top < box.bottom - 1 && r.bottom > box.top + 1 && r.right > box.left),
        word: button.firstChild!.textContent,
        whole: button.scrollWidth <= button.clientWidth,
        keyShown: !!key && key.getBoundingClientRect().width > 0,
        tooltip: (button as HTMLElement).dataset.tooltipShortcut,
      };
    });
  });
}

test("the Undo button stays at the right edge of a long line and fits a narrow editor", async ({ workbench: page }) => {
  await stubDesktop(page);
  const long = `export const policy = "${"bounded retries ".repeat(20)}";`;
  await review(page, "/dev/acme-api/long.ts", `${long}\nexport const other = 1;\n`, [
    { kind: "modified", start: 0, lines: 1, oldStart: 0, oldLines: 1, oldText: 'export const policy = "once";\n' },
  ]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-openidea-reviewActions button")).toHaveCount(2);
  const fits = async (keyShown?: boolean) => {
    // Keep has no default shortcut on macOS.
    const button = (word: string) => ({
      word,
      inside: true,
      covers: false,
      whole: true,
      ...(keyShown === undefined || (keyShown && word === "Keep") ? {} : { keyShown }),
    });
    // Polled as a whole: the row follows a resize on the editor's next measure.
    await expect.poll(() => buttonLayout(editor)).toMatchObject([button("Undo"), button("Keep")]);
    expect((await buttonLayout(editor))[0]!.tooltip).toBeTruthy();
    // Keep, the last one, stays clear of the overview lane at the edge.
    expect((await buttonLayout(editor))[1]!.fromRight).toBeLessThan(24);
  };
  for (const scrolled of [false, true]) {
    if (scrolled) await editor.locator(".cm-scroller").evaluate((el) => (el.scrollLeft = 600));
    await fits(true);
  }
  await capture(page, "buttons-scrolled");

  await page.setViewportSize({ width: 560, height: 640 });
  await fits();
  await capture(page, "buttons-narrow");

  // An editor of 320 px: the words stay whole, the shortcuts are left to the tooltips.
  await page.setViewportSize({ width: 410, height: 640 });
  await expect.poll(async () => (await editor.boundingBox())!.width).toBeLessThanOrEqual(330);
  await fits(false);
  await capture(page, "buttons-320");
});

// With nowhere left to go, answering the last change must not move what the user looks at.
for (const answer of ["Keep", "Undo"] as const) {
  test(`${answer} of the last change leaves the line the user works on where it is`, async ({ workbench: page }) => {
    await stubDesktop(page);
    const lines = Array.from({ length: 200 }, (_, i) => `const value_${i} = ${i};`);
    const hunk = {
      kind: "modified" as const,
      start: 90,
      lines: 1,
      oldStart: 90,
      oldLines: 3,
      oldText: "old a\nold b\nold c\n",
    };
    await review(page, "/dev/acme-api/scroll.txt", lines.join("\n") + "\n", [hunk]);
    // The first: an editor prepared in advance, never shown, may follow it.
    const editor = page.locator(".cm-editor").first();
    // The caret on a line below the hunk, in the middle of the screen.
    await editor.evaluate((el) => {
      const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
      view.dispatch({ selection: { anchor: view.state.doc.line(101).from } });
      view.focus();
    });
    await editor.locator(".cm-scroller").evaluate((el) => (el.scrollTop = 85 * 22));
    const line = editor.locator(".cm-content > .cm-line", { hasText: "value_100 " });
    await expect(line).toBeInViewport();
    await page.waitForTimeout(300);
    const top = async () => Math.round((await line.boundingBox())!.y);
    const before = await top();

    await page.evaluate(() => {
      const h = window.__ipc.handlers;
      h.agent_review_keep = () => [];
      h.doc_autosave = () => true;
    });
    await editor.locator(".cm-openidea-reviewActions button", { hasText: answer }).click();
    // Three removed lines take the place of one, above the caret's line.
    if (answer === "Undo") await expect(editor.locator(".cm-content > .cm-line", { hasText: "old a" })).toHaveCount(1);
    await page.evaluate(async () => {
      window.__ipc.handlers.agent_review_hunks = () => {
        const path = "/dev/acme-api/scroll.txt";
        return { path, revision: 2, pending: false, hunks: [], text: "", exact: true };
      };
      const queue = "/src/features/agents/review/store.ts";
      const { receiveReview } = await import(/* @vite-ignore */ queue);
      receiveReview([]);
    });
    await expect(bar(page)).toHaveCount(0);
    await expect.poll(top).toBe(before);
  });
}

// Required by the maintainer: the user edits the file while it is highlighted.
test("Undo takes back the agent's line and keeps what the user typed beside it", async ({ workbench: page }) => {
  await stubDesktop(page);
  const hunk = { kind: "modified" as const, start: 1, lines: 1, oldStart: 1, oldLines: 1, oldText: "old\n" };
  await review(page, "/dev/acme-api/manual.txt", "one\nagent\nthree\n", [hunk]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-line.cm-openidea-reviewLine")).toHaveText("agent");
  await editor.locator(".cm-content > .cm-line").first().click();
  await page.keyboard.press("End");
  // The backend's next answers count the typed line.
  await page.evaluate((hunk) => {
    const text = "one\ntyped by hand\nagent\nthree\n";
    window.__ipc.handlers.agent_review_hunks = () => ({
      path: "/dev/acme-api/manual.txt",
      revision: 2,
      pending: false,
      hunks: [{ ...hunk, start: 2 }],
      text,
      exact: true,
    });
    window.__ipc.handlers.doc_autosave = () => true;
  }, hunk);
  await page.keyboard.press("Enter");
  await page.keyboard.type("typed by hand");
  await expect(editor.locator(".cm-line.cm-openidea-reviewLine")).toHaveText("agent");
  await editor.locator(".cm-openidea-reviewActions").getByRole("button", { name: /^Undo/ }).click();
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "typed by hand", "old", "three", ""]);
  // One step of the editor's own history.
  await page.keyboard.press("Meta+z");
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "typed by hand", "agent", "three", ""]);
});

test("Vim moves and searches past the removed lines and buttons, and u takes back an Undo", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await review(page, "/dev/acme-api/vim.txt", "one\nagent\nthree\nfour\n", [
    { kind: "modified", start: 1, lines: 1, oldStart: 1, oldLines: 2, oldText: "old\nolder\n" },
  ]);
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-openidea-reviewRemovedRow")).toHaveCount(2);
  await page.evaluate(async () => {
    window.__ipc.handlers.doc_autosave = () => true;
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    if (!document.querySelector(".cm-editor")!.hasAttribute("data-openidea-vim")) await executeAction("vim.toggle");
  });
  await expect(editor).toHaveAttribute("data-openidea-vim", "true");
  await editor.locator(".cm-content > .cm-line").first().click();
  const line = () =>
    editor.evaluate((el) => {
      const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
      return view.state.doc.lineAt(view.state.selection.main.head).number;
    });
  await page.keyboard.press("Escape");
  for (const [key, expected] of [
    ["j", 2],
    ["j", 3],
    ["j", 4],
    ["k", 3],
    ["k", 2],
    ["k", 1],
  ] as const) {
    await page.keyboard.press(key);
    expect(await line(), `${key} to line ${expected}`).toBe(expected);
  }
  await page.keyboard.type("/three");
  await page.keyboard.press("Enter");
  expect(await line()).toBe(3);
  await editor.locator(".cm-openidea-reviewActions").getByRole("button", { name: /^Undo/ }).click();
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "old", "older", "three", "four", ""]);
  await page.keyboard.press("u");
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "agent", "three", "four", ""]);
});

/** A queue of several files; `__keep(path, index)` answers as the backend does after a Keep. */
async function queueFiles(page: Page, files: Record<string, { text: string; hunks: Hunk[] }>) {
  await page.evaluate(async (files) => {
    const backend = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backend);
    for (const [path, file] of Object.entries(files)) docBackend().files.set(path, file.text);
    const queue = "/src/features/agents/review/store.ts";
    const { receiveReview } = await import(/* @vite-ignore */ queue);
    let revision = 1;
    const announce = () =>
      receiveReview(
        Object.entries(files)
          .filter(([, file]) => file.hunks.length)
          .map(([path, file]) => ({ path, revision, hunks: file.hunks.length, newFile: false })),
      );
    const h = window.__ipc.handlers;
    h.agent_review_hunks = (args) => {
      const { path } = args as { path: string };
      const file = files[path];
      return { path, revision, hunks: file?.hunks ?? [], text: file?.text ?? "", exact: true };
    };
    h.agent_review_keep = (args) => {
      for (const target of (args as { targets: { path: string; hunk: { start: number } | null }[] }).targets) {
        const file = files[target.path]!;
        file.hunks = file.hunks.filter((hunk) => !!target.hunk && hunk.start !== target.hunk.start);
      }
      revision++;
      setTimeout(announce);
      return [];
    };
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(Object.keys(files)[0]);
    announce();
  }, files);
}

async function softWrap(page: Page, on: boolean) {
  await page.evaluate(async (on) => {
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    const wrapped = document.querySelector(".cm-content")!.classList.contains("cm-lineWrapping");
    if (wrapped !== on) await executeAction("editor.toggleSoftWrap");
  }, on);
}

const bar = (page: Page) => page.locator("[data-agent-review-bar]");

/** Puts the caret on 1-based `line` of the shown editor, `where` on screen. */
async function caretAt(page: Page, line: number, where: "center" | "nearest" = "nearest") {
  // A file's editor, not the composer of a chat.
  await page
    .locator(".cm-editor.cm-openidea-withOverview")
    .first()
    .evaluate(
      (el, { line, where }) => {
        type Tile = HTMLElement & { cmTile: { view: EditorView } };
        const { view } = (el.querySelector(".cm-content") as Tile).cmTile;
        const at = view.state.doc.line(line).from;
        view.dispatch({ selection: { anchor: at }, scrollIntoView: where === "nearest" });
        if (where === "center") view.scrollDOM.scrollTop += view.coordsAtPos(at)!.top - view.dom.clientHeight / 2;
        view.focus();
      },
      { line, where },
    );
}

/** The changed word `text` is wholly inside what the editor shows of the text. */
async function expectOnScreen(page: Page, text: string) {
  const word = page.locator(".cm-content > .cm-line .cm-openidea-reviewWord", { hasText: text });
  await expect
    .poll(async () => {
      if ((await word.count()) !== 1) return "not drawn";
      const at = (await word.boundingBox())!;
      const pane = (await page.locator(".cm-scroller").boundingBox())!;
      const inside =
        at.y >= pane.y &&
        at.y + at.height <= pane.y + pane.height &&
        at.x >= pane.x &&
        at.x + at.width <= pane.x + pane.width;
      return inside ? "shown" : "off screen";
    })
    .toBe("shown");
}

const filler = Array.from({ length: 120 }, (_, i) => `Строка ${i}.`).join("\n");
const changed = (start: number, oldLine: string): Hunk => ({
  kind: "modified",
  start,
  lines: 1,
  oldStart: start,
  oldLines: 1,
  oldText: `${oldLine}\n`,
});
/** A long paragraph, then filler, then a short change far below: `word` is changed in the paragraph. */
const longDocument = (word: string) => ({
  text: `# Формат\n\n${paragraph(word)}\n\n${filler}\nСклад закрыт.\n`,
  hunks: [changed(2, paragraph("все еще")), changed(124, "Склад открыт.")],
});

test("moving to a change shows its changed word in a paragraph taller than the window", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await stubDesktop(page);
  await queueFiles(page, {
    "/dev/acme-api/a.txt": longDocument("всё ещё"),
    "/dev/acme-api/b.txt": longDocument("вновь и вновь"),
  });
  await expect(bar(page)).toBeVisible();
  await softWrap(page, true);
  await caretAt(page, 126);
  await page.keyboard.press("Alt+Shift+PageUp");
  await expectOnScreen(page, "закрыт");
  await page.keyboard.press("Alt+Shift+PageUp");
  await expectOnScreen(page, "всё ещё");
  // Keep of the change far below goes round to the paragraph, above the window.
  await page.keyboard.press("Alt+Shift+PageDown");
  await expectOnScreen(page, "закрыт");
  // The last change of the file: the next file opens at its paragraph.
  // By its button: the macOS keymaps give Keep no shortcut.
  await page.locator(".cm-openidea-reviewActions button", { hasText: "Keep" }).last().click();
  await expectOnScreen(page, "вновь и вновь");
  await expect(bar(page)).toContainText("1 of 2");
  // Back through the queue: the file opened before is shown at its remaining change.
  await page.keyboard.press("Alt+Shift+PageUp");
  await expectOnScreen(page, "всё ещё");
});

test("Keep of the neighbouring change brings the paragraph's word on screen", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await stubDesktop(page);
  const file = longDocument("всё ещё");
  file.hunks.reverse().sort((a, b) => a.start - b.start);
  await queueFiles(page, { "/dev/acme-api/neighbour.txt": file });
  await expect(bar(page)).toBeVisible();
  await softWrap(page, true);
  await caretAt(page, 126);
  await page.locator(".cm-openidea-reviewActions button", { hasText: "Keep" }).last().click();
  await expectOnScreen(page, "всё ещё");
});

test("without soft wrap the move scrolls sideways to the word", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await stubDesktop(page);
  await queueFiles(page, { "/dev/acme-api/wide.txt": longDocument("всё ещё") });
  await expect(bar(page)).toBeVisible();
  await softWrap(page, false);
  await caretAt(page, 1);
  await page.keyboard.press("Alt+Shift+PageDown");
  await expectOnScreen(page, "всё ещё");
});

const lines = Array.from({ length: 200 }, (_, i) => `const value_${i} = ${i};`);
const valueHunk = (start: number) => changed(start, `const old_${start} = ${start};`);

test("Keep by mouse goes to the change after the one kept, and the bar counts", async ({ workbench: page }) => {
  await stubDesktop(page);
  await queueFiles(page, {
    "/dev/acme-api/counts.txt": { text: `${lines.join("\n")}\n`, hunks: [10, 60, 110, 160].map(valueHunk) },
    "/dev/acme-api/d.txt": { text: `${lines.join("\n")}\n`, hunks: [valueHunk(100)] },
    "/dev/acme-api/e.txt": { text: `${lines.join("\n")}\n`, hunks: [valueHunk(5)] },
  });
  await expect(bar(page)).toContainText("1 of 4");
  await expect(bar(page)).toContainText("1 of 3 Files");
  await caretAt(page, 12);
  await page.locator(".cm-openidea-reviewActions button", { hasText: "Keep" }).first().click();
  await expect(bar(page)).toContainText("1 of 3");
  const current = page.locator(".cm-content > .cm-line.cm-openidea-reviewCurrent");
  await expect(current).toHaveText("const value_60 = 60;");
  await expect(current).toBeInViewport();
  await bar(page).getByRole("button", { name: "Next Agent Change" }).click();
  await expect(current).toHaveText("const value_110 = 110;");
  await bar(page).getByRole("button", { name: "Next File with Agent Changes" }).click();
  await expect(current).toHaveText("const value_100 = 100;");
  await expect(bar(page)).toContainText("2 of 3 Files");
  await bar(page)
    .getByRole("button", { name: /^Keep File/ })
    .click();
  await expect(current).toHaveText("const value_5 = 5;");
  await expect(bar(page)).toContainText("2 of 2 Files");
  await bar(page)
    .getByRole("button", { name: /^Keep File/ })
    .click();
  // The queue goes round to the first file.
  await expect(current).toHaveText("const value_60 = 60;");
  await expect(bar(page).getByRole("button", { name: "Next File with Agent Changes" })).toBeDisabled();
});

/** Where the text of the line holding `text` stands. */
const lineTop = async (page: Page, text: string) =>
  Math.round((await page.locator(".cm-content > .cm-line", { hasText: text }).boundingBox())!.y);

for (const [name, path] of [
  ["a text file", "/dev/acme-api/still.txt"],
  ["a file under a banner, breadcrumbs and sticky lines", "/dev/acme-api/still.ts"],
  ["an HTTP request file with its own bar", "/dev/acme-api/still.http"],
] as const) {
  test(`the bar comes and goes without moving the line at the caret of ${name}`, async ({ workbench: page }) => {
    await stubDesktop(page);
    const body = path.endsWith(".http")
      ? Array.from({ length: 100 }, (_, i) => `GET http://localhost/value_${i} \n###`).join("\n")
      : `function all() {\n${lines.join("\n")}\n}`;
    await page.evaluate(
      async ({ path, body }) => {
        const backend = "/src/editor/core/backend.ts";
        (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, `${body}\n`);
        const service = "/src/workbench/contributions.ts";
        await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
      },
      { path, body },
    );
    // Everything else that stands over a file's text: a banner, and breadcrumbs placed on top.
    const stacked = path.endsWith(".ts");
    if (stacked) {
      await page.evaluate(async () => {
        const end = { line: 201, col: 1 };
        window.__ipc.handlers.doc_outline = () => [
          {
            name: "all",
            detail: null,
            kind: "function",
            range: { start: { line: 0, col: 0 }, end },
            selection_range: { start: { line: 0, col: 9 }, end: { line: 0, col: 12 } },
            children: [],
          },
        ];
        const store = "/src/platform/project.ts";
        const { useProject } = await import(/* @vite-ignore */ store);
        const { settings } = useProject.getState();
        const breadcrumbs = { show: true, placement: "top", disabledLanguages: [] };
        useProject.setState({ settings: { ...settings, editor: { ...settings?.editor, breadcrumbs } } as never });
        const contributions = "/src/workbench/contributions.ts";
        const { registerEditorBanner } = await import(/* @vite-ignore */ contributions);
        registerEditorBanner({ id: "test.banner", useBanner: () => ({ text: "A banner over the file" }) });
      });
    }
    await expect(page.locator(".cm-content").first()).toBeVisible();
    await caretAt(page, 100, "center");
    const marked = path.endsWith(".http") ? "value_49 " : "value_98 ";
    await page.waitForTimeout(300);
    const before = await lineTop(page, marked);
    await expect(bar(page)).toHaveCount(0);
    const receive = (queued: boolean) =>
      page.evaluate(
        async ({ path, queued }) => {
          window.__ipc.handlers.agent_review_hunks = () => ({
            path,
            text: "",
            exact: true,
            revision: queued ? 1 : 2,
            hunks: queued ? [{ kind: "added", start: 190, lines: 1, oldStart: 190, oldLines: 0, oldText: "" }] : [],
          });
          const queue = "/src/features/agents/review/store.ts";
          const { receiveReview } = await import(/* @vite-ignore */ queue);
          receiveReview(queued ? [{ path, revision: 1, hunks: 1, newFile: false }] : []);
        },
        { path, queued },
      );
    await receive(true);
    await expect(bar(page)).toBeVisible();
    await expect.poll(() => lineTop(page, marked)).toBe(before);
    // Above the panels of the file, clear of them and of what stands over the editor.
    const boxes = await page.locator(".cm-editor").evaluate((el) => {
      const top = (e: Element) => e.getBoundingClientRect();
      const panels = [...el.querySelectorAll(".cm-panels-top > *")].map(top);
      return {
        overlaps: panels.some((p, i) => i > 0 && p.top < panels[i - 1]!.bottom - 0.5),
        first: !!el.querySelector(".cm-panels-top > :first-child [data-agent-review-bar]"),
        scroller: top(el.querySelector(".cm-scroller")!).top,
        panelsBottom: Math.max(...panels.map((p) => p.bottom)),
      };
    });
    expect(boxes.overlaps).toBe(false);
    expect(boxes.first).toBe(true);
    expect(boxes.scroller).toBeGreaterThanOrEqual(boxes.panelsBottom - 1);
    if (path.endsWith(".http")) expect(await page.locator(".cm-panels-top > *").count()).toBeGreaterThan(1);
    if (stacked) {
      const box = async (locator: Locator) => {
        await expect(locator).toBeVisible();
        return (await locator.boundingBox())!;
      };
      const banner = await box(page.getByText("A banner over the file"));
      const crumbs = await box(page.getByLabel("Code breadcrumbs"));
      const review = await box(bar(page));
      const sticky = await box(page.locator(".cm-openidea-stickyLine").first());
      expect(banner.y + banner.height).toBeLessThanOrEqual(crumbs.y);
      expect(crumbs.y + crumbs.height).toBeLessThanOrEqual(review.y);
      expect(review.y + review.height).toBeLessThanOrEqual(sticky.y + 0.5);
    }
    await page.keyboard.press("Meta+f");
    const find = (await page
      .getByRole("textbox", { name: /find|search/i })
      .first()
      .boundingBox())!;
    expect(find.y + find.height).toBeLessThanOrEqual((await bar(page).boundingBox())!.y);
    await page.keyboard.press("Escape");
    const open = await lineTop(page, marked);
    // The file leaves the queue: deleted, or its last change answered.
    await receive(false);
    await expect(bar(page)).toHaveCount(0);
    await expect.poll(() => lineTop(page, marked)).toBe(open);
  });
}

async function editorWidth(page: Page, width: number) {
  const editor = page.locator(".cm-editor");
  const viewport = page.viewportSize()!;
  const now = (await editor.boundingBox())!.width;
  await page.setViewportSize({ width: Math.round(viewport.width + width - now), height: viewport.height });
  await expect.poll(async () => Math.abs((await editor.boundingBox())!.width - width)).toBeLessThan(8);
}

test("the bar keeps Keep File and both moves in sight at any width", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1400, height: 640 });
  await stubDesktop(page);
  const file = { text: `${lines.join("\n")}\n`, hunks: [1, 3, 5, 7, 9].map(valueHunk) };
  await queueFiles(page, {
    "/dev/acme-api/w1.txt": file,
    "/dev/acme-api/w2.txt": { ...file },
    "/dev/acme-api/w3.txt": { ...file },
  });
  await expect(bar(page)).toBeVisible();
  const buttons = () =>
    bar(page).evaluate((el) => {
      const box = el.getBoundingClientRect();
      const shown = [...el.querySelectorAll("button")].filter((b) => b.getClientRects().length);
      return {
        names: shown.map((b) => b.getAttribute("aria-label") ?? b.firstChild!.textContent),
        inside: shown.every((b) => {
          const at = b.getBoundingClientRect();
          return at.left >= box.left && at.right <= box.right + 0.5;
        }),
        text: (el as HTMLElement).innerText.replace(/\s+/g, " "),
      };
    });
  const moves = [
    "Previous Agent Change",
    "Next Agent Change",
    "Previous File with Agent Changes",
    "Next File with Agent Changes",
  ];
  for (const [width, rest, counts] of [
    [900, ["Undo All", "Keep All", "Undo File", "Keep File"], "1 of 3 Files"],
    [600, ["Undo File", "Keep File", "More Agent Review Actions"], "1 of 3 Files"],
    [320, ["Keep File", "More Agent Review Actions"], "1/3"],
  ] as const) {
    await editorWidth(page, width);
    const now = await buttons();
    expect(now.names, `${width}`).toEqual([...moves, ...rest]);
    expect(now.inside, `${width}`).toBe(true);
    expect(now.text).toContain(counts);
    expect(now.text).toContain(width > 480 ? "1 of 5" : "1/5");
    if (width < 900) {
      await bar(page).getByRole("button", { name: "More Agent Review Actions" }).click();
      const menu = page.getByRole("menu");
      await expect(menu.getByRole("menuitem")).toHaveText(
        width < 480 ? ["Undo File", "Undo All", "Keep All"] : ["Undo All", "Keep All"],
      );
      await page.keyboard.press("Escape");
    }
    if (process.env.AGENT_INLINE_REVIEW_BAR) {
      for (const mode of ["light", "dark"] as const) {
        await theme(page, mode);
        await page.screenshot({ path: `${process.env.AGENT_INLINE_REVIEW_BAR}/bar-${width}-${mode}.png` });
      }
    }
  }
});

test("the bar does not cover the first line of a file shown from its top", async ({ workbench: page }) => {
  await stubDesktop(page);
  await queueFiles(page, { "/dev/acme-api/top.txt": { text: `${lines.join("\n")}\n`, hunks: [valueHunk(3)] } });
  await expect(bar(page)).toBeVisible();
  await expect(bar(page)).toContainText("1 of 1 File");
  await expect(bar(page)).not.toContainText("Files");
  await expect(page.locator(".cm-openidea-reviewRemovedRow")).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(await page.locator(".cm-scroller").evaluate((el) => el.scrollTop)).toBe(0);
});

/** The status bar's count of the files that wait. */
const waiting = (page: Page) => page.locator('footer [data-status-item="agents.review"]').getByRole("button");
const openPath = (page: Page, path: string, text: string) =>
  page.evaluate(
    async ({ path, text }) => {
      const backend = "/src/editor/core/backend.ts";
      const { files } = (await import(/* @vite-ignore */ backend)).docBackend();
      if (!files.has(path)) files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(path, { focus: true });
    },
    { path, text },
  );

const queueDialog = (page: Page) => page.getByRole("dialog", { name: "Keep All Agent Changes" });

/** Three files that wait, and `q3.txt` between them by path, open and with nothing to answer. */
async function openOutside(page: Page) {
  const text = `${lines.join("\n")}\n`;
  await queueFiles(page, {
    "/dev/acme-api/q1.txt": { text, hunks: [valueHunk(20)] },
    "/dev/acme-api/q2.txt": { text, hunks: [valueHunk(100), valueHunk(150)] },
    "/dev/acme-api/q4.txt": { text, hunks: [valueHunk(30), valueHunk(60)] },
  });
  await openPath(page, "/dev/acme-api/q3.txt", text);
  await expect(bar(page)).toContainText("3 files");
  return text;
}

test("a file with nothing to answer leads to both ends of the queue while others wait", async ({ workbench: page }) => {
  await stubDesktop(page);
  const text = await openOutside(page);
  const current = page.locator(".cm-content > .cm-line.cm-openidea-reviewCurrent");
  const back = () => openPath(page, "/dev/acme-api/q3.txt", text);
  await expect(waiting(page)).toHaveText("3 files to review");
  await expect(bar(page)).not.toContainText("of 3");

  const step = (name: string) => bar(page).getByRole("button", { name });
  for (const [name, line, place] of [
    ["Next File with Agent Changes", "const value_20 = 20;", "1 of 3 Files"],
    ["Previous File with Agent Changes", "const value_30 = 30;", "3 of 3 Files"],
  ] as const) {
    await back();
    const button = (await step(name).boundingBox())!;
    await step(name).click();
    await expect(current).toHaveText(line);
    await expect(bar(page)).toContainText(place);
    // A second click at the same place answers nothing.
    const under = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? null,
      { x: button.x + button.width / 2, y: button.y + button.height / 2 },
    );
    expect([null, "Previous Agent Change", "Next Agent Change"]).toContain(under);
  }

  // The shortcuts and the status bar lead to the same places.
  await back();
  await page.keyboard.press("Alt+Shift+PageDown");
  await expect(current).toHaveText("const value_20 = 20;");
  await back();
  await page.keyboard.press("Alt+Shift+PageUp");
  await expect(current).toHaveText("const value_60 = 60;");
  await back();
  await waiting(page).click();
  await expect(current).toHaveText("const value_20 = 20;");

  // An answered file keeps its way on, and the counts follow.
  await bar(page)
    .getByRole("button", { name: /^Keep File/ })
    .click();
  await expect(current).toHaveText("const value_100 = 100;");
  await expect(waiting(page)).toHaveText("2 files to review");
  await openPath(page, "/dev/acme-api/q1.txt", text);
  await expect(bar(page)).toContainText("2 files");
  await waiting(page).click();
  await expect(current).toHaveText("const value_100 = 100;");
  // With a change on screen, Keep All doesn't ask.
  await run(page, "agents.review.keepAll");
  await expect(waiting(page)).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  await back();
  await expect(page.locator(".cm-content").first()).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

test("Keep All asks first in a file without changes, and the focus goes back to where it was", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await openOutside(page);
  const keepAll = bar(page).getByRole("button", { name: "Keep All" });
  // By keyboard alone.
  await keepAll.focus();
  await page.keyboard.press("Enter");
  await expect(queueDialog(page)).toContainText("The agent's changes in 3 files will be kept.");
  await expect(queueDialog(page).getByRole("button", { name: "Cancel" })).toBeFocused();
  await capture(page, "keep-all-question");
  await page.keyboard.press("Escape");
  await expect(queueDialog(page)).toHaveCount(0);
  await expect(keepAll).toBeFocused();
  await expect(waiting(page)).toHaveText("3 files to review");
  expect(await ipcCalls(page, "agent_review_keep")).toHaveLength(0);

  await keepAll.click();
  await queueDialog(page).getByRole("button", { name: "Keep All" }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(waiting(page)).toHaveCount(0);
  await expect(page.locator(".cm-content").first()).toBeFocused();
});

test("Undo All from a file without changes leaves the focus in its editor", async ({ workbench: page }) => {
  await stubDesktop(page);
  await openOutside(page);
  await page.evaluate(() => {
    window.__ipc.handlers.doc_autosave = () => true;
    window.__ipc.handlers.agent_review_undo_files = () => {
      const queue = "/src/features/agents/review/store.ts";
      setTimeout(async () => (await import(/* @vite-ignore */ queue)).receiveReview([]));
      return 1;
    };
  });
  await bar(page).getByRole("button", { name: "Undo All" }).click();
  await page.getByRole("button", { name: "Undo Changes", exact: true }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(page.locator(".cm-content").first()).toBeFocused();
});

for (const locale of ["en", "ru", "zh"] as const) {
  test(`the bar of a file without changes fits at any width in ${locale}`, async ({ workbench: page }) => {
    await page.setViewportSize({ width: 1400, height: 640 });
    await stubDesktop(page);
    await openOutside(page);
    await page.evaluate(async (locale) => {
      const i18n = "/src/platform/i18n.ts";
      await (await import(/* @vite-ignore */ i18n)).setLocale(locale);
    }, locale);
    await expect(bar(page)).toContainText({ en: "3 files", ru: "3 файла", zh: "3 个文件" }[locale]);
    for (const width of [900, 600, 481, 320]) {
      await editorWidth(page, width);
      const now = await bar(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        const shown = [...el.querySelectorAll("button")].filter((b) => b.getClientRects().length);
        const row = el.firstElementChild!;
        return {
          buttons: shown.length,
          inside: shown.every((b) => b.getBoundingClientRect().right <= box.right + 0.5),
          overflow: row.scrollWidth - row.clientWidth,
          bar: box.width,
        };
      });
      const wide = now.bar >= 480;
      expect(now, `${width}`).toMatchObject({ buttons: wide ? 4 : 3, inside: true, overflow: 0 });
      if (!wide) {
        await bar(page).getByRole("button").last().click();
        await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(
          { en: ["Undo All", "Keep All"], ru: ["Отменить все", "Оставить все"], zh: ["全部撤销", "全部保留"] }[locale],
        );
        await page.keyboard.press("Escape");
      }
      if (process.env.AGENT_INLINE_REVIEW_BAR) {
        for (const mode of ["light", "dark"] as const) {
          await theme(page, mode);
          await page.screenshot({
            path: `${process.env.AGENT_INLINE_REVIEW_BAR}/outside-${locale}-${width}-${mode}.png`,
          });
        }
      }
    }
  });
}

for (const [name, caret, scrolled] of [
  ["with the caret on screen", 100, "center"],
  ["with the caret off screen", 1, "middle"],
  ["shown from its top", 1, "top"],
] as const) {
  test(`the bar of a file without changes comes and goes without moving its text ${name}`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    const path = "/dev/acme-api/still.txt";
    await openPath(page, path, `${lines.join("\n")}\n`);
    await expect(page.locator(".cm-content").first()).toBeVisible();
    await caretAt(page, caret, scrolled === "center" ? "center" : "nearest");
    const marked = scrolled === "center" ? "value_98 " : scrolled === "middle" ? "value_80 " : "value_0 ";
    // Moving the caret scrolls to it in a later frame, which can undo a scroll set right after it.
    await expect(async () => {
      if (scrolled === "middle") await page.locator(".cm-scroller").evaluate((el) => (el.scrollTop = 1500));
      await page.waitForTimeout(300);
      await expect(page.locator(".cm-content > .cm-line", { hasText: marked })).toHaveCount(1, { timeout: 100 });
    }).toPass();
    const before = await lineTop(page, marked);
    const receive = (...paths: string[]) =>
      page.evaluate(async (paths) => {
        const queue = "/src/features/agents/review/store.ts";
        const { receiveReview } = await import(/* @vite-ignore */ queue);
        receiveReview(paths.map((path) => ({ path, revision: 1, hunks: 1, newFile: false })));
      }, paths);
    await receive("/dev/acme-api/other.txt");
    await expect(bar(page)).toContainText("1 file");
    if (scrolled === "top") {
      // The first line moves down with the pane: a bar over it would hide it.
      await page.waitForTimeout(300);
      expect(await page.locator(".cm-scroller").evaluate((el) => el.scrollTop)).toBe(0);
    } else await expect.poll(() => lineTop(page, marked)).toBe(before);
    await receive();
    await expect(bar(page)).toHaveCount(0);
    await expect.poll(() => lineTop(page, marked)).toBe(before);
  });
}

test("a tab opened long ago shows nothing to review after Keep All in another one", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const store = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ store);
    useProject.setState({ settings: { ...useProject.getState().settings, agents: { reviewEdits: true } } as never });
  });
  const text = `${lines.join("\n")}\n`;
  const path = "/dev/acme-api/long-ago.txt";
  const last = "/dev/acme-api/last.txt";
  await queueFiles(page, {
    [path]: { text, hunks: [valueHunk(3)] },
    [last]: { text: "last\n", hunks: [changed(0, "first")] },
  });
  const highlight = page.locator(".cm-openidea-reviewLine, .cm-openidea-reviewRemovedRow");
  await expect(highlight).toHaveCount(2);
  await expect(bar(page)).toContainText("2 of 2 Files");
  // More tabs than the editor keeps views for: this one is left with its state only.
  for (let i = 1; i <= 9; i++) {
    // oxlint-disable-next-line no-await-in-loop -- one tab after another
    await openPath(page, `/dev/acme-api/later-${i}.txt`, `later ${i}\n`);
    // oxlint-disable-next-line no-await-in-loop -- each has to be shown before the next
    await expect(page.locator(".cm-content > .cm-line").first()).toHaveText(`later ${i}`);
  }
  await openPath(page, last, "");
  await bar(page).getByRole("button", { name: "Keep All" }).click();
  await expect(waiting(page)).toHaveCount(0);

  await openPath(page, path, text);
  await expect(page.locator(".cm-content > .cm-line").first()).toHaveText(lines[0]!);
  await expect(highlight).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
});

test("the problem count of a file stays in sight under the bar", async ({ workbench: page }) => {
  await stubDesktop(page);
  const text = `${lines.join("\n")}\n`;
  await queueFiles(page, { "/dev/acme-api/p1.txt": { text, hunks: [valueHunk(20)] } });
  await openPath(page, "/dev/acme-api/p2.ts", text);
  await expect(bar(page)).toBeVisible();
  const problems = page.getByRole("toolbar", { name: "Inspections" }).getByRole("button").first();
  const gap = async () => {
    const [button, scroller] = [await problems.boundingBox(), await page.locator(".cm-scroller").boundingBox()];
    return Math.round(button!.y - scroller!.y);
  };
  await expect.poll(gap).toBe(5);
  await problems.click({ trial: true });
  await bar(page).getByRole("button", { name: "Keep All" }).click();
  await queueDialog(page).getByRole("button", { name: "Keep All" }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect.poll(gap).toBe(5);
});

test("an agent chat in the editor area leaves the queue one click away", async ({ workbench: page }) => {
  await stubDesktop(page);
  await queueFiles(page, {
    "/dev/acme-api/chat.txt": { text: `${lines.join("\n")}\n`, hunks: [valueHunk(20), valueHunk(100)] },
  });
  // Past the first change: a move from this editor, now behind the chat, would go to the second.
  await caretAt(page, 60);
  await page.evaluate(async () => {
    const store = "/src/features/agents/storeState.ts";
    const { useAgents } = await import(/* @vite-ignore */ store);
    useAgents.setState({ loaded: true, sessionLocation: "editor" });
  });
  await page.getByRole("button", { name: "New Task" }).first().click();
  await expect(page.locator("[data-agent-composer] .cm-content").first()).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await expect(waiting(page)).toHaveText("1 file to review");
  // Keep All from Find Action asks here too: no change is on screen.
  const asked = run(page, "agents.review.keepAll");
  await queueDialog(page).getByRole("button", { name: "Cancel" }).click();
  await asked;
  await expect(waiting(page)).toHaveText("1 file to review");
  await waiting(page).click();
  await expect(page.locator(".cm-content > .cm-line.cm-openidea-reviewCurrent")).toHaveText("const value_20 = 20;");
});

test("in a narrow window the count waits in the status bar's menu, and the moves between files fit", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  const text = `${lines.join("\n")}\n`;
  await queueFiles(page, { "/dev/acme-api/n1.txt": { text, hunks: [valueHunk(20)] } });
  await openPath(page, "/dev/acme-api/n2.txt", text);
  await editorWidth(page, 320);
  const button = bar(page).getByRole("button", { name: "Next File with Agent Changes" });
  const [outer, inner] = [(await bar(page).boundingBox())!, (await button.boundingBox())!];
  expect(inner.x).toBeGreaterThanOrEqual(outer.x);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
  await page.setViewportSize({ width: 420, height: 640 });
  await page.locator("footer").getByRole("button", { name: "Show more" }).click();
  await page.getByRole("dialog", { name: "Show more" }).getByRole("button", { name: "1 file to review" }).click();
  await expect(bar(page)).toContainText("1 of 1");
});

async function run(page: Page, action: string) {
  await page.evaluate(async (action) => {
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction(action);
  }, action);
}

test("the change shortcuts work wherever the focus is, but in a terminal they are the program's", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.term_spawn = () => ({ id: 1, title: "zsh", pid: 1 });
  });
  await queueFiles(page, {
    "/dev/acme-api/focus.txt": { text: `${lines.join("\n")}\n`, hunks: [10, 60, 110].map(valueHunk) },
  });
  const current = page.locator(".cm-content > .cm-line.cm-openidea-reviewCurrent");
  await expect(current).toHaveText("const value_10 = 10;");

  const caretLine = () =>
    page
      .locator(".cm-editor.cm-openidea-withOverview")
      .first()
      .evaluate((el) => {
        const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
        return view.state.doc.lineAt(view.state.selection.main.head).number;
      });
  const places = {
    editor: () => caretAt(page, 1),
    "project tree": () => page.getByRole("treeitem", { name: "App.tsx", exact: true }).click(),
    "agent chat": async () => {
      // Beside the editor, which stays on screen.
      await page.evaluate(async () => {
        const store = "/src/features/agents/storeState.ts";
        const { useAgents } = await import(/* @vite-ignore */ store);
        useAgents.setState({ loaded: true, sessionLocation: "toolWindow" });
      });
      await page.getByRole("button", { name: "New Task" }).first().click();
      await page.locator("[data-agent-composer] .cm-content").first().click();
    },
  };
  for (const [place, focus] of Object.entries(places)) {
    // From the top of the file, then from the change reached: a move takes the focus to the editor.
    await caretAt(page, 1);
    await focus();
    await page.keyboard.press("Alt+Shift+PageDown");
    await expect.poll(caretLine, place).toBe(11);
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".cm-editor")), place).toBe(true);
    if (place !== "editor") await focus();
    await page.keyboard.press("Alt+Shift+PageDown");
    await expect(current, place).toHaveText("const value_60 = 60;");
    await page.keyboard.press("Alt+Shift+PageUp");
    await expect(current, place).toHaveText("const value_10 = 10;");
  }

  // Neither a terminal of the tool window nor one embedded in a run console gives them up: there
  // Shift with PageUp and PageDown scrolls the terminal back.
  const expectKept = async (place: string) => {
    await page.keyboard.press("Alt+Shift+PageDown");
    // A move would have taken the focus to the editor.
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => !!document.activeElement?.closest(".cm-editor")), place).toBe(false);
    await expect(current, place).toHaveText("const value_10 = 10;");
    await page.keyboard.press("Alt+Shift+PageUp");
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => !!document.activeElement?.closest(".cm-editor")), place).toBe(false);
    await expect(current, place).toHaveText("const value_10 = 10;");
  };
  await run(page, "toolwindow.terminal");
  await page.locator("[data-terminal-session] .xterm").first().click();
  // The shell has started and has the keys.
  await page.keyboard.type("a");
  await expect.poll(async () => (await ipcCalls(page, "term_write")).length).toBe(1);
  await expectKept("terminal");
  await page.evaluate(async () => {
    const embedded = "/src/features/terminal/embedded.ts";
    const { createEmbeddedTerminal } = await import(/* @vite-ignore */ embedded);
    const host = document.createElement("div");
    host.id = "embedded";
    host.style.cssText = "position:fixed;inset:50% 0 0 50%;z-index:99999";
    document.body.append(host);
    createEmbeddedTerminal(host, { onData: () => {}, onResize: () => {} });
  });
  await page.locator("#embedded .xterm-screen").click();
  await expectKept("embedded terminal");
});

for (const action of ["button", "shortcut", "Undo File", "Undo All"] as const) {
  test(`Undo during agent work via ${action}`, async ({ workbench: page }) => {
    const background = action === "Undo File" || action === "Undo All";
    await stubDesktop(page);
    const path = "/dev/acme-api/retries.txt";
    await review(page, path, "retries = 4\n\ntimeout = 30\n", [changed(0, "retries = 2"), changed(2, "timeout = 10")]);
    await expect(bar(page)).toBeVisible();
    await page.evaluate(async (background) => {
      const store = "/src/features/agents/storeState.ts";
      const { useAgents } = await import(/* @vite-ignore */ store);
      const task = background ? { status: "ready", background: [{ id: "build" }] } : { status: "running" };
      useAgents.setState({ tasks: new Map([["task", { ...task, id: "task", isolation: "local" }]]) });
      window.__ipc.handlers.doc_autosave = () => true;
      window.__ipc.handlers.agent_review_undo_files = () => 1;
    }, background);
    const undo = page.locator(".cm-openidea-reviewActions button", { hasText: "Undo" }).first();
    await editorWidth(page, 900);
    const mode = background ? "background" : "running";
    const evidence = action === "button" || action === "Undo File";
    if (evidence) await capture(page, `undo-${mode}-wide`);
    await expect(undo).toBeEnabled();
    await expect(bar(page).getByRole("button", { name: "Undo File" })).toBeEnabled();
    if (action === "button") {
      await undo.click();
    } else if (action === "shortcut") {
      await caretAt(page, 1);
      await page.keyboard.press("Alt+Shift+Backspace");
    } else {
      await editorWidth(page, 320);
      await bar(page).getByRole("button", { name: "More Agent Review Actions" }).click();
      if (evidence) await capture(page, `undo-${mode}-narrow`);
      await page.getByRole("menuitem", { name: action }).click();
      if (action === "Undo All") {
        await page.getByRole("button", { name: "Undo Changes", exact: true }).click();
        await expect
          .poll(() => ipcCalls(page, "agent_review_undo_files"))
          .toEqual([{ targets: [{ path, revision: 1 }] }]);
        return;
      }
    }
    await expect(page.locator(".cm-content > .cm-line")).toHaveText([
      "retries = 2",
      "",
      action === "Undo File" ? "timeout = 10" : "timeout = 30",
      "",
    ]);
  });
}
