import type { EditorView } from "@codemirror/view";
import type { Locator, Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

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

test("Keep and Undo leave the line the user works on where it is", async ({ workbench: page }) => {
  await stubDesktop(page);
  const lines = Array.from({ length: 200 }, (_, i) => `const value_${i} = ${i};`);
  const hunk = (start: number) => ({
    kind: "modified" as const,
    start,
    lines: 1,
    oldStart: start,
    oldLines: 3,
    oldText: `old ${start} a\nold ${start} b\nold ${start} c\n`,
  });
  const hunks = [hunk(90), hunk(95), hunk(100)];
  await review(page, "/dev/acme-api/scroll.txt", lines.join("\n") + "\n", hunks);
  const editor = page.locator(".cm-editor");
  // The caret on a line below the hunks, in the middle of the screen.
  await editor.evaluate((el) => {
    const { view } = (el.querySelector(".cm-content") as HTMLElement & { cmTile: { view: EditorView } }).cmTile;
    view.dispatch({ selection: { anchor: view.state.doc.line(106).from } });
    view.focus();
  });
  await editor.locator(".cm-scroller").evaluate((el) => (el.scrollTop = 90 * 22));
  const line = editor.locator(".cm-content > .cm-line", { hasText: "value_105 " });
  await expect(line).toBeInViewport();
  await page.waitForTimeout(300);
  const top = async () => Math.round((await line.boundingBox())!.y);
  const before = await top();

  const text = lines.join("\n") + "\n";
  await page.evaluate(
    ({ hunks, text }) => {
      const h = window.__ipc.handlers;
      h.agent_review_keep = () => [];
      h.doc_autosave = () => true;
      h.agent_review_hunks = () => ({ path: "/dev/acme-api/scroll.txt", revision: 2, hunks, text, exact: true });
    },
    { hunks: hunks.slice(1), text },
  );
  await editor.getByRole("button", { name: /^Keep/ }).first().click();
  await page.evaluate(async () => {
    const queue = "/src/features/agents/review/store.ts";
    const { receiveReview } = await import(/* @vite-ignore */ queue);
    const path = "/dev/acme-api/scroll.txt";
    receiveReview([{ path, revision: 2, hunks: 2, newFile: false, pending: false, unconfirmed: false }]);
  });
  await expect(editor.getByRole("button", { name: /^Keep/ })).toHaveCount(2);
  await expect.poll(top).toBe(before);

  await page.evaluate(
    ({ hunks, text }) => {
      const path = "/dev/acme-api/scroll.txt";
      window.__ipc.handlers.agent_review_hunks = () => ({ path, revision: 2, hunks, text, exact: true });
    },
    { hunks: hunks.slice(1), text },
  );
  await editor.getByRole("button", { name: /^Undo/ }).first().click();
  await expect(editor.locator(".cm-content > .cm-line", { hasText: "old 95 a" })).toHaveCount(1);
  // Three removed lines take the place of one, above the caret's line.
  await expect.poll(top).toBe(before);
});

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
  await editor.getByRole("button", { name: /^Undo/ }).click();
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
  await editor.getByRole("button", { name: /^Undo/ }).click();
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "old", "older", "three", "four", ""]);
  await page.keyboard.press("u");
  await expect(editor.locator(".cm-content > .cm-line")).toHaveText(["one", "agent", "three", "four", ""]);
});
