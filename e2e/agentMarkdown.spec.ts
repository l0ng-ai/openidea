/** Markdown in agent replies, in the real conversation: browser defaults don't suit a narrow chat. */
import { expect, test, type Page } from "@playwright/test";

const TASK = {
  id: "t1",
  title: "Repro task",
  status: "ready" as const,
  isolation: "local" as const,
  provider: "codex",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const REPLY = [
  "# Heading one",
  "",
  "## Heading two",
  "",
  "##### Heading five",
  "",
  "> A quote",
  "",
  "- [x] done",
  "- [ ] open",
  "",
  "---",
  "",
  `![pixel](${PIXEL})`,
  "",
  "| Path | Owner | Status | Notes |",
  "| --- | --- | --- | --- |",
  "| src/features/agents/conversation/very/long/path/file.tsx | someone | modified | a fairly long note |",
  "",
  "```ts",
  "const a = 1;",
  "```",
].join("\n");

async function openReply(
  page: Page,
  text: string,
  imageData?: string,
  theme?: "dark" | "light",
  status: "ready" | "running" = "ready",
) {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.evaluate(
    async ({ task, text, imageData, theme }) => {
      if (theme) document.documentElement.dataset.theme = theme;
      if (imageData) {
        const routePath = "/src/platform/tauriCore.ts";
        const { setInvokeRoute } = await import(routePath);
        setInvokeRoute((cmd: string) => (cmd === "fs_read_image" ? Promise.resolve(imageData) : null));
      }
      // Paths go through variables: knip can't resolve these browser-absolute URLs.
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [
              {
                type: "user",
                text: "Show Markdown",
                attachments: [],
                sentMs: 0,
                doneMs: 1,
                steered: false,
              },
              { type: "agent", text },
            ],
          ],
        ]),
        unread: new Set(),
        docked: null,
      });
      store.dockTask(task.id);
    },
    { task: { ...TASK, status }, text, imageData, theme },
  );
  const reply = page.locator("[class*='_markdown_']").first();
  await reply.locator("h1, p").first().waitFor();
  return reply;
}

const css = (reply: ReturnType<Page["locator"]>, selector: string, property: string) =>
  reply
    .locator(selector)
    .first()
    .evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property);
const px = (value: string) => Number.parseFloat(value);

test("previews a linked local screenshot on hover", async ({ page }) => {
  const reply = await openReply(page, "[After](/tmp/review%20shots/after.PNG)", PIXEL);
  const link = reply.getByRole("link", { name: "After" });
  await link.hover();
  const card = page.getByRole("tooltip").filter({ hasText: "after.PNG" });
  await expect(card).toBeVisible();
  const image = card.getByRole("img", { name: "after.PNG" });
  await expect(image).toBeVisible();
  expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await page.mouse.move(0, 0);
  await expect(card).toBeHidden();
  await link.focus();
  await expect(image).toBeVisible();
  await link.press("Tab");
  await expect(card).toBeHidden();
});

test("opens Windows file links in the editor at their line and column", async ({ page }) => {
  const path = "E:/work/笔记 list.txt";
  const reply = await openReply(
    page,
    "[Windows file](E:/work/笔记%20list.txt:3:5)\n\n[Backslash path](E:%5Cwork%5C笔记%20list.txt#L7)",
  );
  await page.evaluate(async (path) => {
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(backendPath);
    docBackend().files.set(path, Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: Windows file link`).join("\n"));
  }, path);

  await reply.getByRole("link", { name: "Windows file", exact: true }).click();
  const cursor = () =>
    page.evaluate(async () => {
      const servicePath = "/src/workbench/contributions.ts";
      const { editorService } = await import(servicePath);
      return { path: editorService().activePath(), cursor: editorService().activeCursor() };
    });
  await expect.poll(cursor).toMatchObject({ path, cursor: { line: 2, col: 4 } });
  await expect(page.locator(".cm-content").first()).toContainText("Line 3: Windows file link");

  await reply.getByRole("link", { name: "Backslash path", exact: true }).click();
  await expect.poll(cursor).toMatchObject({ path, cursor: { line: 6, col: 0 } });
});

test("opens slash-prefixed Windows Markdown links with preview content and hover targets", async ({ page }) => {
  const spec = "E:/work/feature/spec.md";
  const skill = "E:/work/.agents/skills/work-spec/SKILL.md";
  const reply = await openReply(page, `[Specification](/${spec})\n\n[Work skill](/${skill})`);
  await page.evaluate(
    async ({ spec, skill }) => {
      const backendPath = "/src/editor/core/backend.ts";
      const modePath = "/src/features/viewers/markdown/modes.ts";
      const { docBackend } = await import(backendPath);
      const { setMarkdownMode } = await import(modePath);
      docBackend().files.set(spec, "# Windows specification\n\nThe specification is not empty.");
      docBackend().files.set(skill, "# Work specification skill\n\nThe skill is not empty.");
      setMarkdownMode(spec, "preview");
      setMarkdownMode(skill, "preview");
    },
    { spec, skill },
  );

  for (const [label, path, heading] of [
    ["Specification", spec, "Windows specification"],
    ["Work skill", skill, "Work specification skill"],
  ] as const) {
    const link = reply.getByRole("link", { name: label, exact: true });
    await link.hover();
    await expect(link).toHaveAttribute("title", path);
    await link.click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const servicePath = "/src/workbench/contributions.ts";
          return (await import(servicePath)).editorService().activePath();
        }),
      )
      .toBe(path);
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`keeps inline references visually flat in Markdown (${theme})`, async ({ page }) => {
    const reply = await openReply(
      page,
      [
        "See [#7895](https://github.com/example/repo/issues/7895), [source file](src/main.ts), [source folder](src/), `87a608d25` and `const value = 1`.",
        "",
        "| Issue | Summary |",
        "| --- | --- |",
        "| [#7895](https://github.com/example/repo/issues/7895) | Windows opens Thymeleaf |",
        "| [#8020](https://github.com/example/repo/pull/8020) | Memory usage |",
      ].join("\n"),
      undefined,
      theme,
    );
    const links = reply.locator("a[data-gh-kind], a[data-ref-path], code[data-commit-sha]");
    await expect(links).toHaveCount(6);
    for (const link of await links.all()) {
      await expect(link.locator("svg")).toBeVisible();
      await expect(link).toHaveCSS("border-top-width", "0px");
      await expect(link).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(link).toHaveCSS("box-shadow", "none");
      await link.hover();
      await expect(link).toHaveCSS("text-decoration-line", "underline");
      await expect(link).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
    const inlineCode = reply.locator("code").filter({ hasText: "const value = 1" });
    await expect(inlineCode).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`turns inline-code URLs into flat links with Copy Link Address (${theme})`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const url = "https://status.example.org/app";
    const reply = await openReply(
      page,
      `Endpoints\n\n1. **Web Dashboard (\`${url}\`)** — not \`curl ${url}\` or \`https://<host>/api/{id}\`.`,
      undefined,
      theme,
    );
    const link = reply.getByRole("link", { name: url, exact: true });
    await expect(link).toHaveAttribute("href", url);
    await expect(link).toHaveAttribute("title", url);
    await expect(link).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(link.locator("code")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(link.locator("code")).toHaveCSS("box-shadow", "none");
    await link.hover();
    await expect(link).toHaveCSS("text-decoration-line", "underline");
    await expect(link).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    const plain = reply.locator("code").filter({ hasText: `curl ${url}` });
    await expect(plain).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(reply.getByRole("link")).toHaveCount(1);

    await link.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Copy Link Address" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(url);

    await page.evaluate(() => {
      const opened: string[] = [];
      (window as unknown as { __opened: string[] }).__opened = opened;
      window.open = ((u?: string | URL) => {
        opened.push(String(u ?? ""));
        return null;
      }) as typeof window.open;
    });
    const box = (await link.boundingBox())!;
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2);
    await page.mouse.up();
    expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual([]);

    await link.click();
    expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual([url]);

    // A non-collapsed selection outside the link must still allow clicking the link.
    await reply
      .locator("p")
      .first()
      .evaluate((p) => {
        const range = document.createRange();
        range.selectNodeContents(p);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
    await link.dispatchEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual([url, url]);
  });
}

test("keeps icons with short references and wraps long labels in narrow tables", async ({ page }) => {
  const labels = ["#1234567", "#8869", "README.md", "docs/", "a1b2c3d"];
  const path = "src/features/agents/markdown/".repeat(3) + "renderer.ts";
  const reply = await openReply(
    page,
    [
      "Review results",
      "",
      "| Reference | Summary |",
      "| --- | --- |",
      ...[
        "[#1234567](https://github.com/example/repo/issues/1234567)",
        "[#8869](https://github.com/example/repo/pull/8869)",
        "[README.md](README.md)",
        "[docs/](docs/)",
        "`a1b2c3d`",
      ].map((ref, i) => `| ${ref} | ${i === 0 ? "已对照浏览器逐项检查合并结果。".repeat(8) : "已通过验证。"} |`),
      "",
      `[**Source** ${path}](src/main.ts)`,
    ].join("\n"),
  );
  await reply.evaluate((el) => (el.style.width = "320px"));
  const links = reply.locator("td a, td code, p a");
  await expect(links).toHaveCount(labels.length + 1);
  for (const [i, link] of (await links.all()).entries()) {
    const layout = await link.evaluate((el) => {
      const icon = el.querySelector("svg")!.getBoundingClientRect();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rects: DOMRect[] = [];
      while (walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        rects.push(...range.getClientRects());
      }
      return {
        iconBesideText: rects[0]!.top < icon.y + icon.height / 2 && rects[0]!.bottom > icon.y + icon.height / 2,
        lines: new Set(rects.map((r) => Math.round(r.top))).size,
      };
    });
    expect(layout.iconBesideText, labels[i] ?? path).toBe(true);
    if (i < labels.length) expect(layout.lines, labels[i]).toBe(1);
    else expect(layout.lines).toBeGreaterThan(1);
  }
  expect(await reply.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(320);
  expect(await reply.locator("table").evaluate((table) => table.scrollWidth)).toBeLessThanOrEqual(320);
});

test("aligns a GitHub link label with the surrounding reply text", async ({ page }) => {
  const reply = await openReply(page, "[PR #8759](https://github.com/example/repo/pull/8759) 已创建，PR 可审阅。");
  const link = reply.locator("a[data-gh-kind='pr']");
  await expect(link.locator("svg")).toBeVisible();
  const offset = await link.evaluate((anchor) => {
    // Compare the same glyphs so CJK font fallback cannot affect the measurement.
    function textBottom(node: Node) {
      const start = node.textContent!.indexOf("PR");
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 2);
      return range.getBoundingClientRect().bottom;
    }
    return Math.abs(textBottom(anchor.lastChild!) - textBottom(anchor.nextSibling!));
  });
  expect(offset).toBeLessThanOrEqual(0.5);
});

test("styles tables so a reply reads as a table", async ({ page }) => {
  const reply = await openReply(page, REPLY);
  expect(await css(reply, "td", "border-top-width")).toBe("1px");
  expect(await css(reply, "td", "padding-left")).toBe("8px");
  expect(await css(reply, "th", "border-top-width")).toBe("1px");
  // A narrow chat must not squeeze a column to a few letters.
  const widths = await reply
    .locator("td")
    .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().width));
  for (const width of widths) expect(width).toBeGreaterThanOrEqual(70);
});

test("scrolls a wide table inside the reply", async ({ page }) => {
  const reply = await openReply(page, REPLY);
  const sizes = await reply.evaluate((el) => {
    const table = el.querySelector("table")!;
    return {
      reply: el.clientWidth,
      table: table.clientWidth,
      content: table.scrollWidth,
    };
  });
  expect(sizes.table).toBeLessThanOrEqual(sizes.reply);
  expect(sizes.content).toBeGreaterThan(sizes.table);
});

test("sizes headings for a chat and keeps small ones readable", async ({ page }) => {
  const reply = await openReply(page, REPLY);
  const body = px(await css(reply, "td", "font-size"));
  const h1 = px(await css(reply, "h1", "font-size"));
  expect(h1).toBeGreaterThan(body);
  expect(h1).toBeLessThanOrEqual(body * 1.2);
  expect(px(await css(reply, "h2", "font-size"))).toBeLessThan(h1);
  expect(px(await css(reply, "h5", "font-size"))).toBe(body);
});

test("starts and ends a reply without stray margins", async ({ page }) => {
  const reply = await openReply(page, REPLY);
  expect(await css(reply, "> :first-child", "margin-top")).toBe("0px");
  expect(await css(reply, "> :last-child", "margin-bottom")).toBe("0px");
});

test("styles quotes, rules, images and task lists", async ({ page }) => {
  const reply = await openReply(page, REPLY);
  expect(await css(reply, "blockquote", "margin-left")).toBe("0px");
  expect(await css(reply, "blockquote", "border-left-width")).toBe("3px");
  expect(await css(reply, "hr", "border-left-width")).toBe("0px");
  expect(await css(reply, "hr", "border-top-width")).toBe("1px");
  expect(await css(reply, "img", "max-height")).toBe("360px");
  // A checkbox stands in for the bullet.
  expect(await css(reply, "li:has(> input)", "list-style-type")).toBe("none");
});

test("loads local reply images, and web ones when asked", async ({ page }) => {
  let fetched = 0;
  await page.route("https://images.example.com/code.gif", (route) => {
    fetched++;
    return route.fulfill({
      contentType: "image/gif",
      body: Buffer.from(PIXEL.split(",")[1]!, "base64"),
    });
  });
  const reply = await openReply(
    page,
    "![Local QR](/tmp/code.png)\n\n![Web QR](https://images.example.com/code.gif)",
    PIXEL,
  );
  const width = (name: string) =>
    reply.getByRole("img", { name, includeHidden: true }).evaluate((img: HTMLImageElement) => img.naturalWidth);
  await expect.poll(() => width("Local QR")).toBe(1);
  const load = reply.getByRole("button", {
    name: "Load image from images.example.com",
  });
  await expect(load).toBeVisible();
  expect(fetched).toBe(0);
  await load.click();
  await expect.poll(() => width("Web QR")).toBe(1);
  expect(fetched).toBe(1);
});

test("fits reply images within the chat without stretching them or enlarging small images", async ({ page }) => {
  const [tall, wide, small] = await page.evaluate(() =>
    [
      [480, 1280],
      [1600, 160],
      [80, 40],
    ].map(([w, h]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w!;
      canvas.height = h!;
      canvas.getContext("2d")!.fillRect(0, 0, w!, h!);
      return canvas.toDataURL();
    }),
  );
  const reply = await openReply(page, `![Tall](${tall})\n\n![Wide](${wide})\n\n![Small](${small})`);
  const image = (name: string) => reply.getByRole("img", { name, exact: true });
  await expect.poll(() => image("Tall").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(480);
  await expect.poll(() => image("Wide").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1600);
  await expect.poll(() => image("Small").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(80);

  const sizes = () =>
    reply.evaluate((el) => ({
      width: el.clientWidth,
      images: [...el.querySelectorAll("img")].map((img) => ({
        w: img.getBoundingClientRect().width,
        h: img.getBoundingClientRect().height,
        ratio: img.naturalWidth / img.naturalHeight,
      })),
    }));
  for (const zoom of [1, 2]) {
    await reply.evaluate((el, zoom) => el.style.setProperty("--markdown-zoom-scale", String(zoom)), zoom);
    const { width, images } = await sizes();
    for (const { w, h, ratio } of images) {
      expect(w).toBeLessThanOrEqual(width + 1);
      expect(h).toBeLessThanOrEqual(360);
      expect(w / h).toBeCloseTo(ratio, 1);
    }
    expect(images[2]!.w).toBe(80 * zoom);
  }
});

test("copies reply Markdown with the keyboard and keeps code copying separate", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const reply = await openReply(page, REPLY);
  const copy = page.getByRole("button", { name: "Copy Markdown", exact: true });
  const actions = copy.locator("..");
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "1");
  await copy.focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(REPLY);
  await reply.getByRole("button", { name: "Copy Code", exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("const a = 1;");
});

test("copies a reply link's address from its context menu and keeps Copy for the selected text", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const url = "https://example.com/pull/42?tab=files#diff";
  const reply = await openReply(page, `[**Review changes**](${url})\n\nOrdinary reply text`);
  const link = reply.getByRole("link", { name: "Review changes" });
  await link.locator("strong").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Link Address" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(url);

  await link.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await link.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: /^Copy\b/ })
    .first()
    .click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Review changes");

  const paragraph = reply.getByText("Ordinary reply text", { exact: true });
  await paragraph.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy Link Address" })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("keeps latest reply actions visible and quotes into the draft without shifting content", async ({ page }) => {
  // Read Aloud shows only when the system has a voice, and headless Linux Chromium has none.
  await page.addInitScript(() => {
    const voice = { name: "Test Voice", lang: "en-US", voiceURI: "Test Voice", default: true, localService: true };
    speechSynthesis.getVoices = () => [voice as SpeechSynthesisVoice];
  });
  const reply = await openReply(page, REPLY);
  const copy = page.getByRole("button", { name: "Copy Markdown", exact: true });
  const actions = copy.locator("..");
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "1");
  const before = await reply.boundingBox();
  await reply.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  expect(await reply.boundingBox()).toEqual(before);
  // Copy Markdown, Read Aloud, Quote Reply, Regenerate Response, Fork, View Trace.
  await expect(actions.getByRole("button")).toHaveCount(6);
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "1");
  const userCopy = page.getByRole("button", { name: "Copy", exact: true });
  await expect(userCopy.locator("..")).toHaveCSS("opacity", "0");
  await page.getByText("Show Markdown", { exact: true }).hover();
  await expect(userCopy.locator("..")).toHaveCSS("opacity", "1");
  await reply.hover();
  await page.getByRole("button", { name: "Quote Reply", exact: true }).click();
  const draft = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(draft).toBeFocused();
  // Quoted as `> ` lines, drawn as a block without their markers, an empty line to type in after it.
  const quoted = REPLY.trimEnd().split("\n");
  await expect(draft.locator(".cm-line")).toHaveText([...quoted, "", ""]);
  await expect(draft.locator(".cm-line[class*='_quoteLine_']")).toHaveCount(quoted.length);
});

test("copies a mouse selection with Ctrl+C and pops up no Quote button", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const reply = await openReply(page, "Selectable answer");
  const box = (await reply.locator("p").first().boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await page.mouse.up();
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Selectable answer");
  // Only the one under the user's own message.
  await expect(page.getByRole("button", { name: "Quote", exact: true })).toHaveCount(1);
});

test("keeps chat history readable and selections free of timestamps and status labels", async ({ page, context }) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openReply(page, "Hi! What would you like to work on?");
  await page.evaluate(async (task) => {
    const path = "/src/features/agents/store.ts";
    const store = await import(path);
    const user = (text: string) => ({
      type: "user",
      text,
      attachments: [],
      sentMs: 1,
      doneMs: 5001,
      steered: false,
    });
    store.useAgents.setState({
      entries: new Map([
        [
          task.id,
          [
            user("hi"),
            { type: "agent", text: "Hi! What would you like to work on?" },
            user("im bob"),
            { type: "agent", text: "Hi Bob! What are we working on today?" },
            user("yes"),
            { type: "thought", text: "**Requesting task context**" },
            { type: "agent", text: "What would you like me to proceed with?" },
          ],
        ],
      ]),
    });
    store.openTaskInEditorLocation(task.id);
  }, TASK);
  const stream = page.locator("[class*='_stream_']:visible");
  const replies = stream.locator("[class*='_reply_']");
  await expect(replies).toHaveCount(3);
  const geometry = await stream.evaluate((root) => {
    const reply = root.querySelector<HTMLElement>("[class*='_reply_']")!;
    const bubble = root.querySelector<HTMLElement>("[class*='_user_']")!;
    const composer = root
      .closest("[class*='_conversation_']")!
      .querySelector<HTMLElement>("[class*='_composerArea_']")!;
    const rr = reply.getBoundingClientRect();
    const br = bubble.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    return {
      reply: rr.width,
      root: root.clientWidth,
      bubbleLeft: br.left,
      replyLeft: rr.left,
      bubbleRight: br.right,
      replyRight: rr.right,
      columnCenter: (() => {
        const column = reply.closest("[class*='_agentMessage_']")!.getBoundingClientRect();
        return (column.left + column.right) / 2;
      })(),
      composerCenter: (cr.left + cr.right) / 2,
    };
  });
  expect(geometry.reply).toBeGreaterThan(0);
  expect(geometry.reply).toBeLessThan(geometry.root);
  expect(geometry.bubbleLeft).toBeGreaterThan(geometry.replyLeft);
  expect(geometry.bubbleRight).toBeGreaterThan(geometry.replyRight);
  expect(Math.abs(geometry.columnCenter - geometry.composerCenter)).toBeLessThan(1);
  await stream.getByText("hi", { exact: true }).hover();
  await expect(stream.locator("[class*='_messageTime_']").first()).toBeVisible();
  const selected = await stream.evaluate((root) => {
    const range = document.createRange();
    range.selectNodeContents(root);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  expect(selected).toContain("hi");
  expect(selected).toContain("Hi Bob!");
  expect(selected).toContain("What would you like me to proceed with?");
  expect(selected).not.toMatch(/AM|PM|5s|Reasoning|Requesting task context/);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(selected);
  // The latest turn stays open: its reasoning shows as its own collapsed row.
  await stream.locator("[class*='_thought_'] > summary").click();
  await expect(stream.locator("[class*='_thoughtPreview_']")).toHaveText("Requesting task context");
  await expect(stream.locator("[class*='_thoughtBody_'] strong")).toHaveText("Requesting task context");
  await page.evaluate(async (id) => {
    const path = "/src/features/agents/store.ts";
    const store = await import(path);
    store.dockTask(id);
  }, TASK.id);
  await expect(stream).toBeVisible();
  const narrow = await stream.evaluate((root) => ({
    width: root.clientWidth,
    content: root.scrollWidth,
    reply: root.querySelector<HTMLElement>("[class*='_reply_']")!.getBoundingClientRect().width,
    padding:
      Number.parseFloat(getComputedStyle(root).paddingLeft) + Number.parseFloat(getComputedStyle(root).paddingRight),
  }));
  expect(narrow.width).toBeGreaterThan(0);
  expect(narrow.content).toBeLessThanOrEqual(narrow.width);
  expect(narrow.reply).toBeLessThanOrEqual((narrow.width - narrow.padding) * 0.96);
});

test("fits conversation stream, composer, question card and off-screen rows live from Settings without restarting", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await openReply(page, "Initial reply");
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    const filler = Array.from({ length: 8 }, (_, i) => ({
      type: "agent" as const,
      text: `Earlier paragraph ${i + 1}: ` + "wrapped words across the column ".repeat(35),
    }));
    store.useAgents.setState({
      tasks: new Map([[task.id, { ...task, status: "needsInput" as const }]]),
      entries: new Map([
        [
          task.id,
          [
            ...filler,
            {
              type: "user",
              text: "Long prompt ".repeat(40),
              attachments: [],
              sentMs: 1,
              doneMs: 2,
              steered: false,
            },
            { type: "agent", text: "Wide reply body." },
            {
              type: "permission",
              id: 1,
              title: "Choose layout",
              options: [],
              chosen: null,
              questions: [
                {
                  header: "Width",
                  question: "Use full window width?",
                  multiSelect: false,
                  options: [{ label: "Yes", description: "Fill the pane", preview: null }],
                },
              ],
            },
          ],
        ],
      ]),
    });
    store.openTaskInEditorLocation(task.id);
  }, TASK);

  const stream = page.locator("[class*='_stream_']:visible");
  await expect(page.getByRole("form", { name: "Choose layout" })).toBeVisible();
  await expect(stream.locator("[data-measured]").first()).toBeAttached();

  const measure = () =>
    stream.evaluate((root) => {
      const conversation = root.closest<HTMLElement>("[class*='_conversation_']")!;
      const rows = [...root.querySelectorAll<HTMLElement>("[class*='_conversationRow_']")];
      const column = [...root.querySelectorAll<HTMLElement>("[class*='_agentMessage_']")]
        .at(-1)!
        .getBoundingClientRect();
      const bubble = root.querySelector<HTMLElement>("[class*='_user_']")!.getBoundingClientRect();
      const composer = conversation.querySelector<HTMLElement>("[class*='_composerArea_']")!.getBoundingClientRect();
      const question = conversation.querySelector<HTMLElement>("[class*='_questionCard_']")!.getBoundingClientRect();
      const padding =
        Number.parseFloat(getComputedStyle(root).paddingLeft) + Number.parseFloat(getComputedStyle(root).paddingRight);
      return {
        conversationWidth: conversation.clientWidth,
        streamInnerWidth: root.clientWidth - padding,
        columnWidth: column.width,
        bubbleWidth: bubble.width,
        composerWidth: composer.width,
        questionWidth: question.width,
        offscreenRowHeight: rows[0]!.getBoundingClientRect().height,
        scrollHeight: root.scrollHeight,
      };
    });

  const capped = await measure();
  expect(capped.conversationWidth).toBeGreaterThan(1000);
  expect(Math.abs(capped.columnWidth - 900)).toBeLessThan(1);
  expect(Math.abs(capped.bubbleWidth - 720)).toBeLessThan(1);
  expect(Math.abs(capped.composerWidth - 924)).toBeLessThan(1);
  expect(Math.abs(capped.questionWidth - 900)).toBeLessThan(1);

  // Toggle on through Settings › Agents › Chat › Apply and verify live re-layout including off-screen rows.
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(actionsPath);
    await executeAction("file.settings", "agents.chat");
  });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const toggle = dialog.getByRole("checkbox", { name: "Fit conversation to the window width" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(stream.locator("[data-measured]").first()).toBeAttached();

  const fitted = await measure();
  expect(Math.abs(fitted.columnWidth - fitted.streamInnerWidth)).toBeLessThan(1);
  expect(fitted.bubbleWidth).toBeGreaterThan(720);
  expect(Math.abs(fitted.bubbleWidth - fitted.streamInnerWidth * 0.8)).toBeLessThan(1);
  expect(Math.abs(fitted.composerWidth - fitted.conversationWidth)).toBeLessThan(1);
  expect(Math.abs(fitted.questionWidth - fitted.streamInnerWidth)).toBeLessThan(1);
  expect(fitted.offscreenRowHeight).toBeLessThan(capped.offscreenRowHeight);
  expect(fitted.scrollHeight).toBeLessThan(capped.scrollHeight);

  // Toggle back off and click OK: dialog closes and conversation returns to the 900px column live.
  await toggle.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(stream.locator("[data-measured]").first()).toBeAttached();

  const restored = await measure();
  expect(Math.abs(restored.columnWidth - 900)).toBeLessThan(1);
  expect(Math.abs(restored.offscreenRowHeight - capped.offscreenRowHeight)).toBeLessThan(1);
});

/** Opens two chats of many long replies; `newer` was created after the page loaded. */
async function openChats(page: Page) {
  await openReply(page, "Initial reply");
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    const entries = Array.from({ length: 24 }, (_, i) => [
      {
        type: "user",
        text: `Prompt ${i + 1} ` + "long ".repeat(60),
        attachments: [],
        sentMs: i,
        doneMs: i,
        steered: false,
      },
      { type: "agent", text: `Reply ${i + 1}: ` + "wrapped words across the column ".repeat(30) },
    ]).flat();
    const other = { ...task, id: "t2", title: "Other task" };
    store.useAgents.setState({
      tasks: new Map([
        [task.id, task],
        [other.id, other],
      ]),
      entries: new Map([
        [task.id, entries],
        [other.id, entries],
      ]),
    });
    store.openTaskInEditorLocation(task.id);
  }, TASK);
  await expect(page.locator("[class*='_stream_']:visible [data-measured]").first()).toBeAttached();
}

const showChat = (page: Page, id: string, createdMs?: number) =>
  page.evaluate(
    async ({ id, createdMs, task }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      const { tasks, entries } = store.useAgents.getState();
      if (!tasks.has(id)) {
        store.useAgents.setState({
          tasks: new Map(tasks).set(id, { ...task, id, title: id, createdMs: createdMs ?? Date.now() }),
          entries: new Map(entries).set(id, entries.get(task.id)),
        });
      }
      store.openTaskInEditorLocation(id);
    },
    { id, createdMs, task: TASK },
  );

const columnWidth = (page: Page) =>
  page
    .locator("[class*='_stream_']:visible [class*='_conversationRow_']")
    .last()
    .evaluate((row) => Math.round(row.getBoundingClientRect().width));

const widthButton = (page: Page, name: string) =>
  page.locator("[data-testid='session-header']:visible").getByRole("button", { name, exact: true });

test("each chat keeps the width chosen in its header, and new chats take the last one", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 900 });
  await openChats(page);
  await expect(widthButton(page, "Normal Width")).toHaveAttribute("aria-pressed", "true");
  expect(await columnWidth(page)).toBe(900);

  await widthButton(page, "Wide").click();
  await expect(widthButton(page, "Wide")).toHaveAttribute("aria-pressed", "true");
  expect(await columnWidth(page)).toBe(1300);
  const composer = page.locator("[class*='_composerArea_']:visible");
  expect((await composer.boundingBox())!.width).toBeCloseTo(1324, 0);

  await showChat(page, "t2");
  await expect.poll(() => columnWidth(page)).toBe(900);
  await showChat(page, "new");
  await expect.poll(() => columnWidth(page)).toBe(1300);

  await showChat(page, "t1");
  await widthButton(page, "Full Width").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => columnWidth(page)).toBeGreaterThan(1350);
  await showChat(page, "new");
  await expect.poll(() => columnWidth(page)).toBe(1300);
});

test("each chat keeps its width after a restart", async ({ page }) => {
  // Starts the app twice.
  test.slow();
  await page.setViewportSize({ width: 2400, height: 900 });
  await openChats(page);
  await widthButton(page, "Full Width").click();
  await expect(widthButton(page, "Full Width")).toHaveAttribute("aria-pressed", "true");

  // Another start of the app: only what was saved is left.
  await openChats(page);
  await expect(widthButton(page, "Full Width")).toHaveAttribute("aria-pressed", "true");
  await showChat(page, "t2");
  await expect(widthButton(page, "Normal Width")).toHaveAttribute("aria-pressed", "true");
});

test("the New Task page sets the width of the next chat only", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 900 });
  await openChats(page);
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    (await import(storePath)).openHome();
  });
  const home = page.locator("[class*='_home_']:visible");
  const button = (name: string) => home.getByRole("button", { name, exact: true });
  const box = home.locator("[class*='_inner_']");
  const width = async () => Math.round((await box.boundingBox())!.width);
  await expect(button("Normal Width")).toHaveAttribute("aria-pressed", "true");
  expect(await width()).toBe(680);
  await button("Full Width").click();
  await expect.poll(width).toBeGreaterThan(1350);
  await button("Wide").click();
  await expect(button("Wide")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(width).toBe(1300);

  // Without an argument, as from Find Action or a shortcut, the action is about this page too.
  const run = (id: string) =>
    page.evaluate(async (id) => {
      const actionsPath = "/src/platform/actions.ts";
      await (await import(actionsPath)).executeAction(id);
    }, id);
  await run("agents.chatWidthNormal");
  await expect.poll(width).toBe(680);
  await run("agents.chatWidthWide");
  await expect.poll(width).toBe(1300);

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(button("Wide")).toBeHidden();
  await page.setViewportSize({ width: 2400, height: 900 });

  await showChat(page, "next");
  await expect.poll(() => columnWidth(page)).toBe(1300);
  await showChat(page, "t1");
  await expect.poll(() => columnWidth(page)).toBe(900);
});

test("hides the chat width buttons in a panel no wider than the normal column", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await openChats(page);
  await expect(widthButton(page, "Wide")).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(widthButton(page, "Wide")).toBeHidden();
});

test("keeps the reading position when the chat width changes", async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await openChats(page);
  const stream = page.locator("[class*='_stream_']:visible");
  await stream.hover();
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -500);
  await page.waitForTimeout(400);
  const topRow = () =>
    stream.evaluate((root) => {
      const top = root.getBoundingClientRect().top;
      const row = [...root.querySelectorAll<HTMLElement>("[class*='_conversationRow_']")].find(
        (r) => r.getBoundingClientRect().bottom > top + 1,
      )!;
      return { text: row.textContent!.slice(0, 40), offset: row.getBoundingClientRect().top - top };
    });
  expect(await stream.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(1000);
  const before = await topRow();
  for (const name of ["Wide", "Full Width", "Normal Width"]) {
    await widthButton(page, name).click();
    await page.waitForTimeout(500);
    expect((await topRow()).text, name).toBe(before.text);
  }
});

test("keeps an open message edit inside the column when the chat width changes", async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await openChats(page);
  await widthButton(page, "Full Width").click();
  const bubble = page.locator("[class*='_userMessage_']:visible").last();
  await bubble.hover();
  await bubble.getByRole("button", { name: "Edit", exact: true }).click();
  const card = page.locator("[class*='_editCard_']:visible");
  await expect(card).toBeVisible();
  const text = await card.locator(".cm-content").textContent();
  await widthButton(page, "Normal Width").click();
  await expect.poll(async () => (await card.boundingBox())!.width).toBeLessThanOrEqual(720);
  expect(await card.locator(".cm-content").textContent()).toBe(text);
});

test("keeps hover actions reachable when the pointer leaves the message body", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const reply = await openReply(page, "A short answer.");
  const copy = page.getByRole("button", { name: "Copy Markdown", exact: true });
  await reply.hover();
  const box = await copy.boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2, {
    steps: 20,
  });
  await expect(copy.locator("..")).toHaveCSS("opacity", "1");
  await copy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("A short answer.");
});

test("selects through code blocks and tables while keeping copy controls outside the code", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const tree = "rust/\n├── Cargo.toml\n└── src/\n    └── main.rs";
  const flow = "内置文本 SAMPLE\n    ↓ parser::parse\nVec<Item>\n    ↓ Inventory::add\n终端输出";
  const text = `项目结构：\n\n\`\`\`text\n${tree}\n\`\`\`\n\n| 模块 | 职责 |\n| --- | --- |\n| main.rs | 程序入口 |\n\n数据流是：\n\n\`\`\`text\n${flow}\n\`\`\``;
  const reply = await openReply(page, text);
  await expect(reply.getByRole("button", { name: "Copy Code", exact: true })).toHaveCount(2);
  const selected = await reply.evaluate((root) => {
    const codes = [...root.querySelectorAll("pre > code")];
    if (codes.some((code) => code.parentElement!.querySelector("button"))) throw new Error("Control in code selection");
    const start = root.querySelector("p")!.firstChild!;
    const end = codes.at(-1)!.lastChild!;
    window.getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
    return window.getSelection()!.toString();
  });
  expect(selected).toContain(tree);
  expect(selected).toContain("程序入口");
  expect(selected).toContain(flow);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(selected);
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  const copies = reply.getByRole("button", { name: "Copy Code", exact: true });
  await copies.first().click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tree);
  await copies.last().click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(flow);
});

test("holds a streaming diagram until its fence closes and reveals interrupted source", async ({ page }) => {
  const partial = "Request flow\n\n~~~mermaid\nflowchart LR\nA --> B[";
  const reply = await openReply(page, partial, undefined, undefined, "running");
  const pending = reply.getByText("Generating diagram…");
  await expect(pending).toBeVisible();
  await expect(reply.locator("pre")).toBeHidden();
  await expect(reply.getByRole("alert")).toHaveCount(0);

  const update = (text: string, status: "ready" | "running") =>
    page.evaluate(
      async ({ text, status, id }) => {
        const storePath = "/src/features/agents/store.ts";
        const { useAgents } = await import(storePath);
        const { entries, tasks } = useAgents.getState();
        useAgents.setState({
          entries: new Map(entries).set(id, [entries.get(id)[0], { type: "agent", text }]),
          tasks: new Map(tasks).set(id, { ...tasks.get(id), status }),
        });
      },
      { text, status, id: TASK.id },
    );
  await update(partial, "ready");
  await expect(reply.locator("pre")).toHaveText("flowchart LR\nA --> B[");
  await expect(reply.locator("pre")).toBeVisible();
  await expect(pending).toBeHidden();

  await update(partial + "Server]\n~~~\n\nMore text", "running");
  await expect(reply.locator(".mermaid-output svg")).toBeVisible();
  await expect(pending).toBeHidden();
  await expect(reply.getByText("More text")).toBeVisible();
});

test("keeps mermaid `<style>` rules scoped to the rendered svg after id rewriting", async ({ page }) => {
  const diagram = [
    "```mermaid",
    "%%{init: {'theme': 'base', 'flowchart': {'htmlLabels': false, 'curve': 'basis'}}}%%",
    "flowchart TB",
    '    subgraph T1["Tier 1"]',
    "        A[(Local)] <--> B[(Peer)]",
    "    end",
    '    subgraph T2["Tier 2"]',
    "        C[(Host RAM)]",
    "    end",
    '    C -->|"PCIe"| A',
    "```",
  ].join("\n");
  const reply = await openReply(page, `Diagram:\n\n${diagram}`);
  await expect(reply.locator("[data-mermaid-state='ok'] .mermaid-output svg")).toBeVisible();
  expect(await css(reply, ".cluster rect", "fill")).not.toBe("rgb(0, 0, 0)");
  expect(await css(reply, ".flowchart-link", "fill")).toBe("none");
});

test("keeps wrapped Mermaid flowchart labels inside their node boxes", async ({ page }) => {
  const diagram = [
    "```mermaid",
    "flowchart TD",
    '  A["WeatherStationMonitor"] -->|1| B["WeatherStationRecorder"]',
    "```",
  ].join("\n");
  const reply = await openReply(page, `Diagram:\n\n${diagram}`);
  const svg = reply.locator("[data-mermaid-state='ok'] .mermaid-output svg");
  await expect(svg).toBeVisible();
  const boxes = await svg.evaluate((node) => {
    const root = node.getRootNode() as ShadowRoot | Document;
    return [...root.querySelectorAll("foreignObject")].map((box) => {
      const bounds = box.getBoundingClientRect();
      const bottoms = [...box.querySelectorAll("*")]
        .filter((el) => !el.children.length && el.textContent?.trim())
        .flatMap((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return [...range.getClientRects()].map((rect) => rect.bottom);
        });
      return Math.max(...bottoms) - bounds.bottom;
    });
  });
  for (const overflow of boxes) expect(overflow).toBeLessThanOrEqual(1);
});

test("draws Mermaid diagrams at the chat's text size", async ({ page }) => {
  const reply = await openReply(page, "Flow:\n\n```mermaid\nflowchart TD\n  A[Hermes] --> B[Nova Skill]\n```");
  const svg = reply.locator("[data-mermaid-state='ok'] .mermaid-output svg");
  await expect(svg).toBeVisible();
  const scale = () =>
    svg.evaluate((node) => node.getBoundingClientRect().width / (node as SVGSVGElement).viewBox.baseVal.width);
  const text = Number.parseFloat(
    await reply
      .locator("p")
      .first()
      .evaluate((p) => getComputedStyle(p).fontSize),
  );
  expect(await scale()).toBeCloseTo(text / 16, 2);
  await reply.evaluate((el) => (el as HTMLElement).style.setProperty("--agent-fs-ui", "20px"));
  expect(await scale()).toBeCloseTo(20 / 16, 2);
});

test("measures Mermaid labels unzoomed when the drawing frame reports zoomed sizes", async ({ page }) => {
  await page.goto("/");
  const drawn = await page.evaluate(async () => {
    const path = "/src/features/viewers/markdown/mermaid.ts";
    const { renderMermaidSvg } = await import(path);
    await renderMermaidSvg("flowchart TD\n  A --> B");
    const frame = [...document.querySelectorAll("iframe")].find(
      (el) => el.contentWindow && "openideaMermaid" in el.contentWindow,
    )!;
    frame.contentDocument!.body.style.zoom = "1.25";
    const { svg } = await renderMermaidSvg("flowchart TD\n  A[Hermes] --> B[Nova Skill]");
    const holder = document.createElement("div");
    holder.innerHTML = svg;
    return [...holder.querySelectorAll(".node")].map((node) => ({
      box: Number(node.querySelector("rect.basic")!.getAttribute("width")),
      label: Number(node.querySelector("foreignObject")!.getAttribute("width")),
      text: Number.parseFloat(node.querySelector<HTMLElement>("foreignObject > div")!.style.width),
    }));
  });
  expect(drawn).toHaveLength(2);
  for (const { box, label, text } of drawn) {
    expect(label).toBeCloseTo(text, 0);
    expect(box).toBeCloseTo(text + 60, 0);
  }
});

test("renders KaTeX math in mermaid labels", async ({ page }) => {
  const diagram = ["```mermaid", "flowchart LR", '  A["$$x^2 + \\frac{a}{b}$$"] --> B', "```"].join("\n");
  const reply = await openReply(page, `Diagram:\n\n${diagram}`);
  const svg = reply.locator("[data-mermaid-state='ok'] .mermaid-output svg");
  await expect(svg).toBeVisible();
  await expect(svg.locator("math mfrac")).toHaveCount(1);
});

test("keeps mermaid flowchart nodes and sequence control blocks off solid black", async ({ page }) => {
  const flow = [
    "```mermaid",
    "flowchart LR",
    '  subgraph Client["Client"]',
    '    A["Local agent"]',
    '    B["Voice input"]',
    "  end",
    '  subgraph Cloud["Cloud"]',
    '    C["Cloud agent"]',
    '    D["Memory service"]',
    "  end",
    "  B --> A",
    "  A --> C",
    "  C --> D",
    "```",
  ].join("\n");
  const sequence = ["```mermaid", "sequenceDiagram", "  loop every minute", "    A->>B: ping", "  end", "```"].join(
    "\n",
  );
  const reply = await openReply(page, `Flow:\n\n${flow}\n\nSequence:\n\n${sequence}`);
  await expect(reply.locator("[data-mermaid-state='ok'] .mermaid-output svg")).toHaveCount(2);
  expect(await css(reply, ".node rect", "fill")).not.toBe("rgb(0, 0, 0)");
  expect(await css(reply, ".cluster rect", "fill")).not.toBe("rgb(0, 0, 0)");
  expect(await css(reply, ".labelBox", "fill")).not.toBe("rgb(0, 0, 0)");
});

const DIAGRAMS = [
  "flowchart LR\n  subgraph Client\n    A[Local agent] --> B[Voice input]\n  end",
  "sequenceDiagram\n  loop every minute\n    A->>B: ping\n  end",
  "classDiagram\n  class Agent {\n    +String name\n    +run()\n  }",
  "stateDiagram-v2\n  [*] --> Ready\n  Ready --> Running\n  Running --> [*]",
  'pie title Work\n  "Ready" : 40\n  "Running" : 35\n  "Done" : 25',
  "gantt\n  dateFormat YYYY-MM-DD\n  section Delivery\n  Shipped :done, shipped, 2026-01-01, 5d\n  Building :active, building, after shipped, 5d\n  Next :next, after building, 5d\n  Critical :crit, critical, after next, 5d",
]
  .map((source) => `\`\`\`mermaid\n${source}\n\`\`\``)
  .join("\n\n");

for (const theme of ["dark", "light"] as const) {
  test(`keeps Mermaid shapes, labels and chart series readable in ${theme} theme`, async ({ page }) => {
    const reply = await openReply(page, `Diagrams:\n\n${DIAGRAMS}`, undefined, theme);
    const svgs = reply.locator("[data-mermaid-state='ok'] .mermaid-output svg");
    await expect(svgs).toHaveCount(6);
    for (const [index, selector] of [
      [0, ".node rect"],
      [1, ".labelBox"],
      [2, ".outer-path path"],
      [3, ".node rect"],
    ] as const) {
      expect(await css(svgs.nth(index), selector, "fill")).not.toBe("rgb(0, 0, 0)");
      expect(await css(svgs.nth(index), selector, "stroke")).not.toContain("url(");
    }
    expect(await css(svgs.nth(2), ".nodeLabel", "color")).not.toBe(await css(svgs.nth(2), ".outer-path path", "fill"));
    const slices = await svgs
      .nth(4)
      .locator(".pieCircle")
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).fill));
    expect(new Set(slices).size).toBe(3);
    expect(slices).not.toContain("rgb(0, 0, 0)");
    const contrasts = await svgs
      .nth(5)
      .locator("text.taskText")
      .evaluateAll((els) => {
        const luminance = (color: string) => {
          const [r, g, b] = color
            .match(/\d+/g)!
            .map(Number)
            .map((v) => {
              const c = v / 255;
              return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        return els.map((el) => {
          const bar = (el.getRootNode() as ShadowRoot).getElementById(el.id.replace(/-text$/, ""))!;
          const fg = luminance(getComputedStyle(el).fill);
          const bg = luminance(getComputedStyle(bar).fill);
          return {
            text: el.textContent,
            ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
          };
        });
      });
    expect(contrasts).toHaveLength(4);
    for (const { text, ratio } of contrasts) expect(ratio, `${theme}: ${text}`).toBeGreaterThanOrEqual(4.5);
  });
}

test("draws a diagram without reaching the hosts its configuration names", async ({ page }) => {
  const asked: string[] = [];
  await page.route(/^https:\/\/([a-z\d-]+\.)*example\.com\//, (route) => {
    asked.push(new URL(route.request().url()).pathname);
    return route.fulfill({
      contentType: "image/gif",
      body: Buffer.from(PIXEL.split(",")[1]!, "base64"),
    });
  });
  const at = (name: string) => `https://images.example.com/${name}`;
  const fence = (...lines: string[]) => ["```mermaid", ...lines, "```"].join("\n");
  const diagrams = [
    fence(
      `%%{init: {"themeCSS": ".nodeLabel{background-image:url(${at("theme-css")})} svg{background-image:url(${at("theme-css-root")})}"}}%%`,
      "flowchart TD",
      "    A[One]-->B[Two]",
    ),
    fence(
      `%%{init: {"fontFamily": "x;background-image:url(${at("font-family")})"}}%%`,
      "flowchart TD",
      "    A[One]-->B[Two]",
    ),
    fence(
      "---",
      "config:",
      `  themeCSS: ".nodeLabel{background-image:url(${at("front-matter")})}"`,
      "---",
      "flowchart TD",
      "    A[One]-->B[Two]",
    ),
  ];
  const reply = await openReply(page, `Diagrams:\n\n${diagrams.join("\n\n")}`);
  await expect(reply.locator("[data-mermaid-state='ok'] .mermaid-output svg")).toHaveCount(diagrams.length);
  await page.evaluate(
    (src) =>
      new Promise<void>((done) => {
        const img = new Image();
        img.onload = img.onerror = () => done();
        img.src = src;
      }),
    "https://example.com/after",
  );
  expect(asked).toEqual(["/after"]);
});

test("Find in Conversation skips user-select:none summaries and closed <details> until stepped into", async ({
  page,
}) => {
  await openReply(page, "Confirmed—PR is merged.");
  await page.evaluate(async (task) => {
    const path = "/src/features/agents/store.ts";
    const store = await import(path);
    store.useAgents.setState({
      entries: new Map([
        [
          task.id,
          [
            {
              type: "thought",
              text: "**Confirming Active Watch Shell**\n\nCheck background shell before rebasing.",
            },
            {
              type: "tool",
              id: "t1",
              title: "stop_bash",
              kind: "other",
              status: "completed",
              locations: [],
              output: "<command with id: 60 had already stopped>",
              diffs: [],
            },
            { type: "agent", text: "Confirmed—PR is merged." },
          ],
        ],
      ]),
    });
    store.openTaskInEditorLocation(task.id);
  }, TASK);

  const stream = page.locator("[class*='_stream_']:visible");
  // The reasoning and the command fold into one run.
  await expect(stream.getByText("1 other tool call")).toBeVisible();

  await stream.focus();
  await page.keyboard.press("Meta+f");
  const findBox = page.getByLabel("Find in Conversation");
  await findBox.fill("confirm");

  // 2 matches total (1 inside collapsed thought body, 1 in visible reply); unselectable <summary> is excluded.
  await expect(page.locator("[class*='_findCount_']")).toHaveText("1/2");
  const initialHighlights = await page.evaluate(() => ({
    find: [...(CSS.highlights.get("agent-find") ?? [])].map((r) => (r as Range).startContainer.textContent),
    current: [...(CSS.highlights.get("agent-find-current") ?? [])].map((r) => (r as Range).startContainer.textContent),
  }));
  expect(initialHighlights.find).toEqual(["Confirmed—PR is merged."]);
  expect(initialHighlights.current).toEqual([]);

  // Stepping to match 2/2 opens the collapsed thought <details> and highlights it.
  await findBox.press("Enter");
  await expect(page.locator("[class*='_findCount_']")).toHaveText("2/2");
  await findBox.press("Enter");
  await expect(page.locator("[class*='_findCount_']")).toHaveText("1/2");
  const expandedHighlights = await page.evaluate(() => ({
    thoughtOpen: document.querySelector<HTMLDetailsElement>("details[class*='_thought_']")?.open,
    findCount: CSS.highlights.get("agent-find")?.size ?? 0,
    currentCount: CSS.highlights.get("agent-find-current")?.size ?? 0,
  }));
  expect(expandedHighlights).toEqual({ thoughtOpen: true, findCount: 2, currentCount: 1 });
});

test("keeps ordered, bulleted and task list markers unclipped inside measured rows when zoomed in", async ({
  page,
}) => {
  const numbered = Array.from({ length: 10 }, (_, i) => `${i + 1}. **Item ${i + 1}**\n   - Nested bullet`).join("\n");
  await openReply(page, `## Feature Gaps\n\n${numbered}\n\n- [x] Checked task\n- [ ] Open task`);
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.openTaskInEditorLocation(task.id);
  }, TASK);

  const stream = page.locator("[class*='_session_']:not([class*='_docked_']) [class*='_stream_']:visible");
  const row = stream.locator("[class*='_conversationRow_'][data-measured]", { has: page.locator("ol") });
  await expect(row).toBeVisible();

  await stream.focus();
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(actionsPath);
    for (let i = 0; i < 12; i++) await executeAction("editor.increaseFontSize");
  });
  await expect(stream).toHaveCSS("font-size", "25px");

  const bounds = await row.evaluate((rowEl) => {
    const rowLeft = rowEl.getBoundingClientRect().left;
    const items = [...rowEl.querySelectorAll<HTMLElement>("ol > li, ul > li")];
    const markers = items
      .filter((li) => getComputedStyle(li, "::before").content !== "none")
      .map((li) => {
        const rect = li.getBoundingClientRect();
        const before = getComputedStyle(li, "::before");
        const lineHeight = Number.parseFloat(getComputedStyle(li).lineHeight);
        const markerRight = rect.right - Number.parseFloat(before.right);
        const markerLeft = markerRight - Number.parseFloat(before.width);
        return {
          text: li.firstChild?.textContent?.trim() ?? "",
          offsetFromRowLeft: Math.round((markerLeft - rowLeft) * 100) / 100,
          singleLine: Number.parseFloat(before.height) <= lineHeight * 1.15,
        };
      });
    const checkboxes = [...rowEl.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"]')].map((input) => ({
      offsetFromRowLeft: Math.round((input.getBoundingClientRect().left - rowLeft) * 100) / 100,
    }));
    return { fontSize: getComputedStyle(streamElement()!).fontSize, markers, checkboxes };
    function streamElement() {
      return rowEl.closest<HTMLElement>("[class*='_stream_']");
    }
  });

  expect(bounds.fontSize).toBe("25px");
  expect(bounds.markers.length).toBeGreaterThanOrEqual(10);
  for (const m of bounds.markers) {
    expect(m.singleLine, `single-line marker for ${m.text}`).toBe(true);
    expect(m.offsetFromRowLeft, `marker for ${m.text}`).toBeGreaterThanOrEqual(0);
  }
  for (const cb of bounds.checkboxes) {
    expect(cb.offsetFromRowLeft).toBeGreaterThanOrEqual(0);
  }
});

test("indents process-run thoughts and tool calls clearly and aligns output-less tool icons", async ({ page }) => {
  await openReply(page, "All checks passed.");
  await page.evaluate(async (task) => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.useAgents.setState({
      tasks: new Map([[task.id, { ...task, status: "running" as const }]]),
      entries: new Map([
        [
          task.id,
          // Reasoning and read-only calls group into one run; commands and edits would be rows of their own.
          [
            { type: "thought", text: "**Checking CI Status**\n\nInspecting workflow runs." },
            {
              type: "tool",
              id: "t1",
              title: "gh pr checks 3631 --repo l0ng-ai/openidea",
              kind: "fetch",
              status: "completed",
              locations: [],
              output: "All checks pending",
              diffs: [],
            },
            { type: "thought", text: "**Tracking Continuous Integration**\n\nWaiting for E2E." },
            {
              type: "tool",
              id: "t2",
              title: "read_bash",
              kind: "read",
              status: "completed",
              locations: [],
              output: "E2E pass",
              diffs: [],
            },
            {
              type: "tool",
              id: "t3",
              title: "read_bash",
              kind: "read",
              status: "running",
              locations: [],
              output: "",
              diffs: [],
            },
          ],
        ],
      ]),
    });
    store.openTaskInEditorLocation(task.id);
  }, TASK);

  const stream = page.locator("[class*='_stream_']:visible");
  const summary = stream.locator("[class*='_processSummary_']").first();
  await summary.click();
  await expect(stream.getByText("Checking CI Status")).toBeVisible();

  const layout = await stream.evaluate((root) => {
    const summaryChevron = root.querySelector<SVGElement>("[class*='_processChevron_']")!.getBoundingClientRect();
    const processBody = root.querySelector<HTMLElement>("[class*='_processBody_']")!.getBoundingClientRect();
    const thoughtChevron = root.querySelector<SVGElement>("[class*='_thoughtChevron_']")!.getBoundingClientRect();
    const toolRows = [...root.querySelectorAll<HTMLElement>("[class*='_tool_']")];
    const expandableToolChevron = toolRows[0]!
      .querySelector<SVGElement>("[class*='_toolChevron_']")!
      .getBoundingClientRect();
    const kindIcon = (row: HTMLElement) => row.querySelector<SVGElement>("[class*='_toolKindIcon_']")!;
    const completedReadIcon = kindIcon(toolRows[1]!).getBoundingClientRect();
    const runningReadIcon = kindIcon(toolRows[2]!).getBoundingClientRect();
    return {
      summaryChevronCenter: summaryChevron.left + summaryChevron.width / 2,
      guideLeft: processBody.left,
      summaryToThoughtIndent: thoughtChevron.left - summaryChevron.left,
      thoughtToToolIndent: expandableToolChevron.left - thoughtChevron.left,
      iconLeftDiff: Math.abs(completedReadIcon.left - runningReadIcon.left),
    };
  });

  // Guide line drops from the center of the process summary chevron.
  expect(Math.abs(layout.guideLeft - layout.summaryChevronCenter)).toBeLessThanOrEqual(1.5);
  // Thoughts indent clearly inside the process run, and tool calls indent under their thought step.
  expect(layout.summaryToThoughtIndent).toBeGreaterThanOrEqual(20);
  expect(layout.thoughtToToolIndent).toBeGreaterThanOrEqual(14);
  // Output-less running tool rows align their kind icon with expandable tool rows.
  expect(layout.iconLeftDiff).toBeLessThanOrEqual(1);
});

test("aligns Mermaid diagrams in replies to their container align attribute", async ({ page }) => {
  const diagram = ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n");
  await openReply(
    page,
    [
      "Summary across the full width of the reply column so diagrams sit inside a wider message body.",
      "",
      diagram,
      "",
      '<div align="left" style="width: 960px; max-width: 100%; margin-left: 0; text-align: left;">',
      "",
      diagram,
      "",
      "</div>",
      "",
      '<div align="right">',
      "",
      diagram,
      "",
      "</div>",
      "",
      '<div align="left"><div align="center">',
      "",
      diagram,
      "",
      "</div></div>",
    ].join("\n"),
  );
  await page.evaluate(async (id) => {
    const storePath = "/src/features/agents/store.ts";
    const store = await import(storePath);
    store.openTaskInEditorLocation(id);
  }, TASK.id);

  const reply = page.locator("[class*='_stream_']:visible [class*='_markdown_']").first();
  const outputs = reply.locator("[data-mermaid-state='ok'] .mermaid-output");
  await expect(outputs).toHaveCount(4);

  const offsets = await outputs.evaluateAll((els) =>
    els.map((out) => {
      const outRect = out.getBoundingClientRect();
      const svgRect = out.querySelector(".mermaid-drawing")!.shadowRoot!.querySelector("svg")!.getBoundingClientRect();
      return {
        leftGap: svgRect.left - outRect.left,
        rightGap: outRect.right - svgRect.right,
      };
    }),
  );

  expect(offsets[0]!.leftGap).toBeGreaterThan(20);
  expect(Math.abs(offsets[0]!.leftGap - offsets[0]!.rightGap)).toBeLessThanOrEqual(1.5);
  expect(Math.abs(offsets[1]!.leftGap)).toBeLessThanOrEqual(1);
  expect(offsets[1]!.rightGap).toBeGreaterThan(40);
  expect(offsets[2]!.leftGap).toBeGreaterThan(40);
  expect(Math.abs(offsets[2]!.rightGap)).toBeLessThanOrEqual(1);
  expect(Math.abs(offsets[3]!.leftGap - offsets[3]!.rightGap)).toBeLessThanOrEqual(1.5);
});

test("renders LaTeX math formulas with KaTeX and keeps wide equations scrollable", async ({ page }) => {
  const reply = await openReply(
    page,
    [
      "Inline $E = mc^2$ and \\(a^2 + b^2 = c^2\\), prices $5 and $10 stay plain.",
      "",
      "$$",
      "\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}",
      "$$",
      "",
      "```math",
      "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2} + a_1 + a_2 + a_3 + a_4 + a_5 + a_6 + a_7 + a_8 + a_9 + a_{10}",
      "```",
    ].join("\n"),
  );
  await expect(reply.locator(".katex")).toHaveCount(4);
  await expect(reply.locator(".katex-display")).toHaveCount(2);
  await expect(reply).toContainText("prices $5 and $10 stay plain.");

  const layout = await reply.evaluate((el) => {
    const firstKatex = el.querySelector<HTMLElement>(".katex")!;
    const display = el.querySelectorAll<HTMLElement>(".katex-display");
    const font = getComputedStyle(firstKatex).fontFamily;
    return {
      font,
      height: firstKatex.getBoundingClientRect().height,
      overflowX: getComputedStyle(display[1]!).overflowX,
    };
  });
  expect(layout.font).toContain("KaTeX_Main");
  expect(layout.height).toBeGreaterThan(10);
  expect(layout.overflowX).toBe("auto");
});
