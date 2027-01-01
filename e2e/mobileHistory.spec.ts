import { gzipSync } from "node:zlib";
import { expect, test } from "./fixtures";

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 402, height: 874 },
  userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36",
});

test("older phone messages appear above the reader and images wait for the viewport", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Tool Windows" })
    .getByRole("button", { name: "Agents", exact: true })
    .tap();
  const calls: string[] = [];
  await page.exposeFunction("recordRead", (kind: string) => calls.push(kind));
  const rows = Array.from({ length: 80 }, (_, i) =>
    i % 2 ? { type: "agent", text: "Response " + i } : { type: "user", text: "Prompt " + i, attachments: [] },
  );
  const older = [
    { ...rows[0], attachments: ["shot.png"], images: [{ name: "shot.png", mimeType: "image/png", data: "" }] },
    ...rows.slice(1, 40),
  ];
  await page.evaluate(
    async ({ tail, encoded }) => {
      const path = "/src/features/agents/store.ts";
      const { useAgents } = await import(path);
      const history = "/src/features/agents/historyPage.ts";
      const { withPage } = await import(history);
      const ipc = "/src/platform/ipc.ts";
      const { commands } = await import(ipc);
      const record = (window as unknown as { recordRead: (kind: string) => Promise<void> }).recordRead;
      commands.agentEntriesMobile = async (_id: string, _child: null, before: number) => {
        await record("before " + before);
        return {
          status: "ok",
          data: {
            start: 0,
            earlier: [],
            images: [{ entry: 0, index: 0, hash: "shot", width: 1, height: 1 }],
            entries: encoded,
          },
        };
      };
      commands.agentEntryImage = async (_id: string, _child: null, _image: unknown, thumbnail: boolean) => {
        await record(thumbnail ? "thumbnail" : "original");
        return {
          status: "ok",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
        };
      };
      const task = {
        id: "paged",
        title: "Long conversation",
        provider: "codex",
        isolation: "local",
        status: "ready",
        cwd: "/dev/acme-api",
        config: [],
        commands: [],
        queue: [],
        createdMs: 0,
        updatedMs: 0,
      };
      const earlier = Array.from({ length: 20 }, (_, i) => [i * 2, "Prompt " + i * 2]);
      useAgents.setState({
        loaded: true,
        error: null,
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, withPage(tail, { start: 40, earlier })]]),
        docked: null,
        homeOpen: false,
      });
    },
    { tail: rows.slice(40), encoded: gzipSync(JSON.stringify(older)).toString("base64") },
  );
  await page.getByRole("button", { name: /Long conversation/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail.getByText("Response 79")).toBeInViewport();
  expect(calls).toEqual([]);
  const row = detail.locator('[data-turn-row="40"]');
  const scrollUp = (node: HTMLElement) => {
    const el = node.parentElement!;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
    el.scrollTop = 0;
    return node.getBoundingClientRect().top;
  };
  const y = await row.evaluate(scrollUp);
  const first = detail.locator('[data-turn-row="0"]');
  await expect(first).toHaveCount(1);
  await expect.poll(async () => Math.abs((await row.boundingBox())!.y - y)).toBeLessThan(2);
  expect(calls).toEqual(["before 40"]);
  await first.evaluate(scrollUp);
  await expect(first.locator("img[alt='shot.png']")).toBeInViewport();
  expect(calls).toEqual(["before 40", "thumbnail"]);
  await first.locator("img[alt='shot.png']").tap();
  await expect.poll(() => calls).toEqual(["before 40", "thumbnail", "original"]);
});

test("failed phone thumbnail offers tap-to-retry and loads once recovered", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Tool Windows" })
    .getByRole("button", { name: "Agents", exact: true })
    .tap();
  const attempts: string[] = [];
  await page.exposeFunction("recordAttempt", (kind: string) => attempts.push(kind));
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const { useAgents } = await import(storePath);
    const mobileImagesPath = "/src/features/agents/mobileImages.ts";
    const { bindMobileImages } = await import(mobileImagesPath);
    const ipcPath = "/src/platform/ipc.ts";
    const { commands } = await import(ipcPath);
    const record = (window as unknown as { recordAttempt: (kind: string) => Promise<void> }).recordAttempt;
    let count = 0;
    commands.agentEntryImage = async (_id: string, _child: null, _image: unknown, thumbnail: boolean) => {
      count++;
      await record(`${thumbnail ? "thumbnail" : "original"}#${count}`);
      if (count <= 3) {
        return {
          status: "error",
          error: { kind: "unavailable", message: "Server disconnected", data: null },
        };
      }
      return {
        status: "ok",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
      };
    };
    const entries = [
      {
        type: "user",
        text: "Check layout spacing [Image #1]",
        attachments: ["shot.png"],
        images: [{ name: "shot.png", mimeType: "image/png", data: "", inlineNumber: 1 }],
        steered: false,
      },
      { type: "agent", text: "Tightening the vertical padding now." },
    ];
    bindMobileImages(
      "retry-task",
      null,
      entries as never,
      [{ entry: 0, index: 0, hash: "shot-retry", width: 1427, height: 1154 }],
      0,
    );
    const task = {
      id: "retry-task",
      title: "Compact layout",
      provider: "codex",
      isolation: "local",
      status: "ready",
      cwd: "/work/app",
      config: [],
      commands: [],
      queue: [],
      createdMs: 0,
      updatedMs: 0,
    };
    useAgents.setState({
      loaded: true,
      error: null,
      tasks: new Map([[task.id, task as never]]),
      entries: new Map([[task.id, entries as never]]),
      docked: null,
      homeOpen: false,
    });
  });
  await page.getByRole("button", { name: /Compact layout/ }).tap();
  const detail = page.locator("[data-phone-detail]");
  const retryButton = detail.getByRole("button", { name: "Retry loading shot.png" });
  await expect(retryButton).toBeVisible({ timeout: 10_000 });
  expect(attempts).toEqual(["thumbnail#1", "thumbnail#2", "thumbnail#3"]);
  await retryButton.tap();
  await expect(detail.locator("img[alt='shot.png']")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(attempts).toEqual(["thumbnail#1", "thumbnail#2", "thumbnail#3", "thumbnail#4"]);
});
