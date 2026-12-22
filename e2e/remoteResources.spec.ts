import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const MB = 1024 * 1024;
const GB = 1024 * MB;

test("shows compact remote CPU+RAM pill beside SSH status and opens detailed dashboard", async ({
  workbench: page,
}) => {
  await openFromTree(page, "README.md");
  await stubDesktop(page);

  const statusBar = page.getByRole("contentinfo", { name: "Status bar" });
  await expect(statusBar.getByRole("button", { name: /Remote host resources:/ })).toHaveCount(0);

  await page.evaluate(async () => {
    const MB = 1024 * 1024;
    const GB = 1024 * MB;
    const remoteMod = "/src/platform/remote.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remoteMod);
    const { useProject } = await import(/* @vite-ignore */ projectMod);

    let step = 0;
    const series = [
      { cpu: 22, mem: 5.8 * GB, rx: 420 * 1024, tx: 120 * 1024, r: 2 * MB, w: 6 * MB },
      { cpu: 38, mem: 6.2 * GB, rx: 1.8 * MB, tx: 340 * 1024, r: 8 * MB, w: 14 * MB },
      { cpu: 54, mem: 6.6 * GB, rx: 3.4 * MB, tx: 610 * 1024, r: 18 * MB, w: 24 * MB },
      { cpu: 41, mem: 6.4 * GB, rx: 1.2 * MB, tx: 210 * 1024, r: 4 * MB, w: 9 * MB },
    ];
    let endedLsp = false;

    window.__ipc.handlers.remote_invoke = ({ cmd, args }) => {
      const parsed = JSON.parse(String(args ?? "{}")) as { includeProcesses?: boolean; pid?: number };
      if (cmd === "host_end_process") {
        if (parsed.pid === 2048) endedLsp = true;
        return JSON.stringify(true);
      }
      if (cmd === "host_metrics") {
        const pt = series[Math.min(step++, series.length - 1)]!;
        return JSON.stringify({
          cpuPercent: pt.cpu,
          cpuCores: 16,
          loadAverage: [1.42, 1.18, 0.95],
          memoryUsedBytes: pt.mem,
          memoryTotalBytes: 16 * GB,
          netRxBytesPerSec: pt.rx,
          netTxBytesPerSec: pt.tx,
          diskReadBytesPerSec: pt.r,
          diskWriteBytesPerSec: pt.w,
          diskAvailableBytes: 84 * GB,
          diskTotalBytes: 200 * GB,
          uptimeMs: 9_840_000,
          processes: parsed.includeProcesses
            ? [
                {
                  category: "app",
                  label: "Backend",
                  detail: null,
                  pid: 1024,
                  processes: 1,
                  bytes: 54 * MB,
                  cpuPercent: 2.1,
                },
                ...(endedLsp
                  ? []
                  : [
                      {
                        category: "languageServer",
                        label: "rust-analyzer",
                        detail: "acme-api",
                        pid: 2048,
                        processes: 2,
                        bytes: 1450 * MB,
                        cpuPercent: 34.5,
                      },
                    ]),
                {
                  category: "agent",
                  label: "GitHub Copilot",
                  detail: "Optimize worker · acme-api",
                  pid: 4096,
                  processes: 3,
                  bytes: 3400 * MB,
                  cpuPercent: 129.0,
                  children: [
                    { pid: 4098, label: "rustc", detail: "worker", bytes: 3200 * MB, cpuPercent: 128.5, isSelf: false },
                    { pid: 4096, label: "copilot", detail: null, bytes: 140 * MB, cpuPercent: 0.5, isSelf: true },
                    { pid: 4097, label: "openidea", detail: "MCP", bytes: 10 * MB, cpuPercent: 0, isSelf: false },
                  ],
                },
                {
                  category: "process",
                  label: "pnpm run dev",
                  detail: "Run",
                  pid: 3072,
                  processes: 4,
                  bytes: 410 * MB,
                  cpuPercent: 11.2,
                },
              ]
            : [],
          externalProcesses: parsed.includeProcesses
            ? [{ pid: 9100, name: "dockerd", cpuPercent: 5.4, memoryBytes: 780 * MB }]
            : [],
        });
      }
      return JSON.stringify(null);
    };

    enableRemote({
      target: { kind: "ssh", config: "thinkpad" },
      root: useProject.getState().project?.root ?? "/home/deng/acme-api",
      host: "deng@deng-thinkpad.local",
      os: "linux",
      commands: ["host_metrics", "host_end_process"],
      idlePolicy: null,
      takenOver: false,
    });
  });

  await expect(statusBar.getByRole("button", { name: "SSH: deng@deng-thinkpad.local" })).toBeVisible();
  const pill = statusBar.getByRole("button", { name: /Remote host resources:/ });
  await expect(pill).toBeVisible();
  await expect(pill).toContainText("22% · 5.8G");

  // Hovering the pill (even on a narrow window) renders a single clean horizontal tooltip, never a vertical char stack.
  await page.setViewportSize({ width: 480, height: 700 });
  await pill.hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("CPU 22% · Memory 5.8 GB / 16 GB");
  await expect(tooltip).not.toContainText("22% · 5.8GCPU");
  const tipBox = (await tooltip.boundingBox())!;
  expect(tipBox.height).toBeLessThan(80);
  expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(480);
  await page.setViewportSize({ width: 1280, height: 720 });

  // Sits immediately to the right of the Remote Host status bar item.
  const leftOrder = await statusBar
    .locator(":scope > [data-status-item]")
    .evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0).map((e) => e.dataset.statusItem));
  expect(leftOrder.slice(0, 2)).toEqual(["remote.location", "remote.resources"]);

  await pill.click();
  const dialog = page.getByRole("dialog", { name: "Remote Host Resources" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("SSH: deng@deng-thinkpad.local")).toBeVisible();
  await expect(dialog.getByText("16 cores · load 1.42 · 1.18 · 0.95")).toBeVisible();
  await expect(dialog.getByText("116G / 200G")).toBeVisible();
  await expect(dialog.getByText(/84G free · R/)).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Language servers" })).toContainText("rust-analyzer");
  const agentsGroup = dialog.getByRole("group", { name: "Agents" });
  await expect(agentsGroup).toContainText("GitHub Copilot");
  await expect(agentsGroup).toContainText("+2");
  await agentsGroup.getByRole("button", { name: "Expand GitHub Copilot" }).click();
  await expect(agentsGroup).toContainText("rustc");
  await expect(agentsGroup).toContainText("self");
  await expect(dialog.getByRole("group", { name: "Other host processes" })).toContainText("dockerd");

  // Hover the row and its End Process button: single TooltipHost bubble replaces cleanly with no native title overlap.
  const lspRow = dialog.locator("[data-tooltip='PID 2048 · 2 processes']");
  await expect(lspRow).not.toHaveAttribute("title");
  await lspRow.hover();
  const rowTooltip = page.getByRole("tooltip");
  await expect(rowTooltip).toHaveCount(1);
  await expect(rowTooltip).toHaveText("PID 2048 · 2 processes");

  const endBtn = lspRow.getByRole("button", { name: "End Process rust-analyzer" });
  await expect(endBtn).toHaveAttribute("title", "");
  await endBtn.hover();
  await expect(page.getByRole("tooltip")).toHaveCount(1);
  await expect(page.getByRole("tooltip")).toHaveText("End Process rust-analyzer (PID 2048)");
  const endTipBox = (await page.getByRole("tooltip").boundingBox())!;
  expect(endTipBox.x + endTipBox.width).toBeLessThanOrEqual(1280);

  // Cancel confirmation first, then confirm ending the remote language server process.
  await endBtn.click();
  const confirmDialog = page.getByRole("dialog", { name: "End Remote Process" });
  await expect(confirmDialog).toContainText("End 'rust-analyzer' (PID 2048) and its child processes");
  await confirmDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(confirmDialog).toHaveCount(0);
  await expect(dialog.getByRole("group", { name: "Language servers" })).toContainText("rust-analyzer");

  await lspRow.hover();
  await lspRow.getByRole("button", { name: "End Process rust-analyzer" }).click();
  await page.getByRole("dialog", { name: "End Remote Process" }).getByRole("button", { name: "End Process" }).click();
  await expect(dialog.getByRole("group", { name: "Language servers" })).toHaveCount(0);

  // Escape dismisses the popover while keeping the status bar pill live.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(pill).toBeVisible();

  // Disconnecting removes the remote resource pill cleanly.
  await page.evaluate(async () => {
    const remoteMod = "/src/platform/remote.ts";
    const { disableRemote } = await import(/* @vite-ignore */ remoteMod);
    disableRemote();
  });
  await expect(pill).toHaveCount(0);
  expect(GB).toBeGreaterThan(MB);
});

test("sorts remote processes by CPU, Memory, and Processes headers via click and keyboard", async ({
  workbench: page,
}) => {
  await openFromTree(page, "README.md");
  await stubDesktop(page);

  await page.evaluate(async () => {
    localStorage.removeItem("openidea.remote.processSort");
    const MB = 1024 * 1024;
    const GB = 1024 * MB;
    const remoteMod = "/src/platform/remote.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remoteMod);
    const { useProject } = await import(/* @vite-ignore */ projectMod);

    window.__ipc.handlers.remote_invoke = ({ cmd, args }) => {
      const parsed = JSON.parse(String(args ?? "{}")) as { includeProcesses?: boolean };
      if (cmd === "host_metrics") {
        return JSON.stringify({
          cpuPercent: 25,
          cpuCores: 12,
          loadAverage: [3.1, 3.09, 3.09],
          memoryUsedBytes: 1.6 * GB,
          memoryTotalBytes: 27.4 * GB,
          netRxBytesPerSec: 6 * 1024,
          netTxBytesPerSec: 44 * 1024,
          diskReadBytesPerSec: 0,
          diskWriteBytesPerSec: 10 * 1024,
          diskAvailableBytes: 909.5 * GB,
          diskTotalBytes: 1006.9 * GB,
          uptimeMs: 16_980_000,
          processes: parsed.includeProcesses
            ? [
                {
                  category: "app",
                  label: "Backend",
                  detail: null,
                  pid: 100,
                  processes: 1,
                  bytes: 699 * MB,
                  cpuPercent: 3,
                },
                {
                  category: "process",
                  label: "bash",
                  detail: "Terminal",
                  pid: 301,
                  processes: 1,
                  bytes: 2 * MB,
                  cpuPercent: 0,
                },
                {
                  category: "process",
                  label: "bash",
                  detail: "Terminal",
                  pid: 302,
                  processes: 1,
                  bytes: 4 * MB,
                  cpuPercent: 0,
                },
                {
                  category: "process",
                  label: "vitest",
                  detail: "Run",
                  pid: 303,
                  processes: 2,
                  bytes: 180 * MB,
                  cpuPercent: 12,
                },
                {
                  category: "process",
                  label: "cargo build",
                  detail: "Run",
                  pid: 304,
                  processes: 3,
                  bytes: 58 * MB,
                  cpuPercent: 300,
                },
              ]
            : [],
          externalProcesses: parsed.includeProcesses
            ? [
                { pid: 901, name: "systemd", cpuPercent: 0.5, memoryBytes: 40 * MB },
                { pid: 902, name: "dockerd", cpuPercent: 8.2, memoryBytes: 320 * MB },
                { pid: 903, name: "postgres", cpuPercent: 2.1, memoryBytes: 960 * MB },
              ]
            : [],
        });
      }
      return JSON.stringify(null);
    };

    enableRemote({
      target: { kind: "ssh", config: "deng-dell" },
      root: useProject.getState().project?.root ?? "/home/deng/openidea",
      host: "deng-dell",
      os: "linux",
      commands: ["host_metrics", "host_end_process"],
      idlePolicy: null,
      takenOver: false,
    });
  });

  const statusBar = page.getByRole("contentinfo", { name: "Status bar" });
  const pill = statusBar.getByRole("button", { name: /Remote host resources:/ });
  await expect(pill).toBeVisible();
  await pill.click();

  const dialog = page.getByRole("dialog", { name: "Remote Host Resources" });
  await expect(dialog).toBeVisible();

  const processGroup = dialog.getByRole("group", { name: "Debug adapters & processes" });
  const rowTitles = () =>
    processGroup.locator("[data-tooltip^='PID']").evaluateAll((els) => els.map((e) => e.getAttribute("data-tooltip")));

  // Defaults to CPU descending, surfacing the 300% CPU process above idle bash terminals.
  await expect(dialog.getByRole("columnheader", { name: "CPU" })).toHaveAttribute("aria-sort", "descending");
  await expect.poll(rowTitles).toEqual(["PID 304 · 3 processes", "PID 303 · 2 processes", "PID 302", "PID 301"]);

  // Clicking Memory sorts descending across groups.
  await dialog.getByRole("button", { name: "Memory" }).click();
  await expect(dialog.getByRole("columnheader", { name: "Memory" })).toHaveAttribute("aria-sort", "descending");
  await expect.poll(rowTitles).toEqual(["PID 303 · 2 processes", "PID 304 · 3 processes", "PID 302", "PID 301"]);

  // Pressing Enter on the focused Memory header toggles ascending.
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("columnheader", { name: "Memory" })).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(rowTitles).toEqual(["PID 301", "PID 302", "PID 304 · 3 processes", "PID 303 · 2 processes"]);

  // Clicking Processes sorts alphabetically ascending.
  await dialog.getByRole("button", { name: "Processes" }).click();
  await expect(dialog.getByRole("columnheader", { name: "Processes" })).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(rowTitles).toEqual(["PID 302", "PID 301", "PID 304 · 3 processes", "PID 303 · 2 processes"]);
});
