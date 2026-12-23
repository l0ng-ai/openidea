import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("shows Agents section with expandable child process breakdown in Resources & Diagnostics", async ({
  workbench: page,
}) => {
  await openFromTree(page, "README.md");
  await stubDesktop(page);

  await page.evaluate(async () => {
    const MB = 1024 * 1024;
    let rustcEnded = false;

    const projectMod = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectMod);

    window.__ipc.handlers.settings_set = ({ key, value }) => {
      const current = useProject.getState().settings;
      if (key === "appearance.statusBarWidgets") {
        return {
          ...(current ?? {}),
          appearance: {
            ...(current?.appearance ?? {}),
            statusBarWidgets: JSON.parse(String(value)),
          },
        };
      }
      return current;
    };

    window.__ipc.handlers.end_process = ({ pid }) => {
      if (pid === 4002) rustcEnded = true;
      return true;
    };

    window.__ipc.handlers.app_metrics = () => {
      const copilotChildren = [
        ...(rustcEnded
          ? []
          : [
              {
                pid: 4002,
                label: "rustc",
                detail: "checkout_worker",
                bytes: 3200 * MB,
                cpuPercent: 128,
                isSelf: false,
              },
            ]),
        { pid: 4001, label: "cargo", detail: "test", bytes: 200 * MB, cpuPercent: 0.4, isSelf: false },
        { pid: 4000, label: "copilot", detail: null, bytes: 120 * MB, cpuPercent: 0, isSelf: true },
        { pid: 4003, label: "openidea", detail: "MCP", bytes: 10 * MB, cpuPercent: 0, isSelf: false },
      ];
      const copilotBytes = copilotChildren.reduce((sum, c) => sum + c.bytes, 0);
      const copilotCpu = copilotChildren.reduce((sum, c) => sum + c.cpuPercent, 0);
      return {
        rssBytes: 420 * MB,
        heapBytes: 280 * MB,
        totalMemoryBytes: 32 * 1024 * MB,
        uptimeMs: 1_840_000,
        startup: { processToMainMs: 38, processToSetupMs: 112, setupMs: 3.1, firstIpcMs: 420 },
        projects: 1,
        openDocuments: 3,
        indexFiles: 842,
        indexSymbols: 18420,
        indexing: false,
        languageServers: 1,
        syntax: { documents: 3, trees: 2, treeTextBytes: 2 * MB, hits: 14, incrementalParses: 6, fullParses: 2 },
        memory: [
          {
            category: "app",
            label: "Backend",
            detail: null,
            pid: 1000,
            processes: 1,
            bytes: 140 * MB,
            cpuPercent: 1.5,
          },
          {
            category: "app",
            label: "Web content",
            detail: "checkout-api",
            pid: 1001,
            processes: 1,
            bytes: 280 * MB,
            cpuPercent: 0.8,
          },
          {
            category: "languageServer",
            label: "rust-analyzer",
            detail: "checkout-api",
            pid: 2000,
            processes: 2,
            bytes: 640 * MB,
            cpuPercent: 2.1,
            children: [
              { pid: 2000, label: "rust-analyzer", detail: null, bytes: 580 * MB, cpuPercent: 2.0, isSelf: true },
              {
                pid: 2001,
                label: "rust-analyzer-proc-macro-srv",
                detail: null,
                bytes: 60 * MB,
                cpuPercent: 0.1,
                isSelf: false,
              },
            ],
          },
          {
            category: "agent",
            label: "GitHub Copilot",
            detail: "Optimize worker · checkout-api",
            pid: 4000,
            processes: copilotChildren.length,
            bytes: copilotBytes,
            cpuPercent: copilotCpu,
            children: copilotChildren,
          },
          {
            category: "agent",
            label: "Claude Code",
            detail: "Review API schema · billing-service",
            pid: 5000,
            processes: 3,
            bytes: 240 * MB,
            cpuPercent: 0,
            children: [
              { pid: 5000, label: "claude", detail: null, bytes: 140 * MB, cpuPercent: 0, isSelf: true },
              {
                pid: 5001,
                label: "mcp-remote",
                detail: "mcp.example.com",
                bytes: 90 * MB,
                cpuPercent: 0,
                isSelf: false,
              },
              { pid: 5002, label: "openidea", detail: "MCP", bytes: 10 * MB, cpuPercent: 0, isSelf: false },
            ],
          },
          {
            category: "process",
            label: "bash",
            detail: "Terminal",
            pid: 6000,
            processes: 1,
            bytes: 10 * MB,
            cpuPercent: 0,
          },
        ],
      };
    };

    const actionsMod = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsMod);
    await executeAction("perf.showMemory");
  });

  const dialog = page.getByRole("dialog", { name: "Resources & Diagnostics" });
  await expect(dialog).toBeVisible();

  const agents = dialog.getByRole("group", { name: "Agents" });
  await expect(agents).toBeVisible();
  await expect(agents).toContainText("GitHub Copilot");
  await expect(agents).toContainText("Optimize worker · checkout-api");
  await expect(agents).toContainText("+3");
  await expect(agents).toContainText("128%");
  await expect(agents).toContainText("3.4 GB");
  await expect(agents).not.toContainText("checkout_worker");

  // Expand via keyboard (Enter) to inspect child processes.
  const expandCopilot = agents.getByRole("button", { name: "Expand GitHub Copilot" });
  await expandCopilot.focus();
  await page.keyboard.press("Enter");

  await expect(agents.getByRole("button", { name: "Collapse GitHub Copilot" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(agents).toContainText("rustc");
  await expect(agents).toContainText("checkout_worker");
  await expect(agents).toContainText("copilot");
  await expect(agents).toContainText("self");
  await expect(agents).toContainText("MCP");
  await expect(agents.getByRole("button", { name: "End Process copilot" })).toHaveCount(0);

  // Ending the child `rustc` process drops its CPU/RAM while keeping the GitHub Copilot session alive.
  const rustcRow = agents.locator("[data-tooltip='checkout_worker · PID 4002']");
  await expect(rustcRow).not.toHaveAttribute("title");
  await rustcRow.hover();
  await rustcRow.getByRole("button", { name: "End Process rustc" }).click();

  await expect(agents.locator("[data-tooltip='checkout_worker · PID 4002']")).toHaveCount(0);
  await expect(agents).toContainText("GitHub Copilot");
  await expect(agents).toContainText("330 MB");
});
