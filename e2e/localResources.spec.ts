import { expect, openFromTree, stubDesktop, stubSettingsWrites, test } from "./fixtures";

test("opt-in local System Resources widget shows micro-meter, low-disk badge, and CPU/Memory/Disk dashboard", async ({
  workbench: page,
}) => {
  await openFromTree(page, "README.md");
  await stubDesktop(page);
  await stubSettingsWrites(page);

  const statusBar = page.getByRole("contentinfo", { name: "Status bar" });
  // Hidden by default on local laptops so there is zero status bar clutter or background polling until opted in.
  await expect(statusBar.getByRole("button", { name: /^System resources:/ })).toHaveCount(0);

  await page.evaluate(async () => {
    const MB = 1024 * 1024;
    const GB = 1024 * MB;
    let step = 0;
    const cpuSeries = [18, 28, 34];

    window.__ipc.handlers.app_metrics = () => ({
      rssBytes: 412 * MB,
      heapBytes: 300 * MB,
      totalMemoryBytes: 16 * GB,
      uptimeMs: 3_600_000,
      startup: { processToMainMs: 40, processToSetupMs: 120, setupMs: 3.2, firstIpcMs: 640 },
      projects: 1,
      openDocuments: 4,
      indexFiles: 1234,
      indexSymbols: 56789,
      indexing: false,
      languageServers: 2,
      syntax: { documents: 4, trees: 2, treeTextBytes: 2 * MB, hits: 10, incrementalParses: 5, fullParses: 2 },
      memory: [
        { category: "app", label: "Backend", detail: null, pid: 10, processes: 1, bytes: 60 * MB, cpuPercent: 4.2 },
        {
          category: "app",
          label: "Web content",
          detail: "acme-api",
          pid: 11,
          processes: 1,
          bytes: 320 * MB,
          cpuPercent: 1.1,
        },
        {
          category: "languageServer",
          label: "rust-analyzer",
          detail: "acme-api",
          pid: 20,
          processes: 2,
          bytes: 980 * MB,
          cpuPercent: 18,
        },
        {
          category: "process",
          label: "cargo test",
          detail: "Run",
          pid: 32,
          processes: 3,
          bytes: 72 * MB,
          cpuPercent: 145,
        },
      ],
    });

    window.__ipc.handlers.host_metrics = () => ({
      cpuPercent: cpuSeries[Math.min(step++, cpuSeries.length - 1)]!,
      cpuCores: 12,
      loadAverage: [2.1, 1.85, 1.4],
      memoryUsedBytes: 9 * GB,
      memoryTotalBytes: 16 * GB,
      netRxBytesPerSec: 1024,
      netTxBytesPerSec: 512,
      diskReadBytesPerSec: 0,
      diskWriteBytesPerSec: 0,
      diskAvailableBytes: 220 * GB,
      diskTotalBytes: 512 * GB,
      uptimeMs: 3_600_000,
      processes: [],
      externalProcesses: [],
    });

    const actionsMod = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsMod);
    await executeAction("perf.toggleMemoryIndicator");
  });

  const pill = statusBar.getByRole("button", { name: /^System resources:/ });
  await expect(pill).toBeVisible();
  await expect(pill).toContainText("OpenIDEA 380M");
  await expect(pill).not.toContainText("Disk");

  await pill.click();
  const dialog = page.getByRole("dialog", { name: "Resources & Diagnostics" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("group", { name: "CPU" })).toContainText("12 cores · load 2.10 · 1.85 · 1.40");
  await expect(dialog.getByRole("group", { name: "Memory" })).toContainText("9G / 16G");
  await expect(dialog.getByRole("group", { name: "Memory" })).toContainText("56% · 7 GB free");
  await expect(dialog.getByRole("group", { name: "Disk" })).toContainText("292G / 512G");
  await expect(dialog.getByRole("group", { name: "Disk" })).toContainText("220 GB free");
  await expect(dialog.getByRole("group", { name: "Language servers" })).toContainText("rust-analyzer");
  await expect(dialog.getByRole("group", { name: "Network" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /Clear caches/ })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
