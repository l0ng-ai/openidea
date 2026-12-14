import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("opens Selective Sync dialog from Remote Host status bar pill, previews diffs, and switches to Backups", async ({
  workbench: page,
}) => {
  await openFromTree(page, "README.md");
  await stubDesktop(page);

  await page.evaluate(async () => {
    const remoteMod = "/src/platform/remote.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remoteMod);
    const { useProject } = await import(/* @vite-ignore */ projectMod);

    const plan = {
      hostKey: "ssh://devbox",
      remoteHostId: "host-uuid-99",
      remoteRebuilt: false,
      remoteOs: "linux",
      remoteArch: "x86_64",
      localOs: "macos",
      localHome: "/Users/alice",
      remoteHome: "/home/coder",
      localWorkspace: null,
      remoteWorkspace: "/home/coder/acme-api",
      adapterSchemaVersion: 1,
      items: [
        {
          id: "claude.user.instructions::.claude/CLAUDE.md",
          adapterId: "claude.user.instructions",
          adapterVersion: 1,
          scope: "user",
          category: "instructions",
          agent: "claude",
          trust: "safeText",
          mergeStrategy: "wholeTextFile",
          label: "CLAUDE.md",
          displayPath: "~/.claude/CLAUDE.md",
          relativePath: ".claude/CLAUDE.md",
          status: "new",
          hasPathRewrite: false,
          defaultSelected: true,
          gitIgnored: false,
          executable: false,
          caseCollision: false,
          localSizeBytes: 184,
          remoteSizeBytes: null,
          localRawHash: "h-local-1",
          remoteRawHash: null,
          normalizedLocalHash: "h-local-1",
          normalizedRemoteHash: null,
          baselineHash: null,
          portabilityHints: [],
          warnings: [],
          pluginMeta: null,
          conflictDefault: "useSource",
        },
        {
          id: "claude.user.mcp::.claude.json",
          adapterId: "claude.user.mcp",
          adapterVersion: 1,
          scope: "user",
          category: "mcpConfig",
          agent: "claude",
          trust: "executable",
          mergeStrategy: "structuredJsonPatch",
          label: "Claude MCP Servers (~/.claude.json)",
          displayPath: "~/.claude.json",
          relativePath: ".claude.json",
          status: "modified",
          hasPathRewrite: true,
          defaultSelected: true,
          gitIgnored: false,
          executable: false,
          caseCollision: false,
          localSizeBytes: 420,
          remoteSizeBytes: 390,
          localRawHash: "h-local-2",
          remoteRawHash: "h-remote-2",
          normalizedLocalHash: "h-local-2",
          normalizedRemoteHash: "h-remote-2",
          baselineHash: "h-remote-2",
          portabilityHints: [
            {
              kind: "stdioBinary",
              original: "/opt/homebrew/bin/mise",
              suggested: "mise",
              reversible: true,
              remoteAvailable: true,
              remoteResolvedPath: "/home/coder/.local/bin/mise",
              message:
                "OS-specific stdio binary `/opt/homebrew/bin/mise` may not exist on the remote host; rewrite to `mise` (PATH lookup).",
            },
          ],
          warnings: [],
          pluginMeta: null,
          conflictDefault: "useSource",
        },
        {
          id: "openidea.user.mcp::.openidea/config/settings.toml",
          adapterId: "openidea.user.mcp",
          adapterVersion: 1,
          scope: "user",
          category: "mcpConfig",
          agent: "openIdea",
          trust: "executable",
          mergeStrategy: "structuredTomlPatch",
          label: "OpenIDEA MCP Servers & IDE MCP Server",
          displayPath: "~/.openidea/config/settings.toml",
          relativePath: ".openidea/config/settings.toml",
          status: "conflict",
          hasPathRewrite: false,
          defaultSelected: false,
          gitIgnored: false,
          executable: false,
          caseCollision: false,
          localSizeBytes: 310,
          remoteSizeBytes: 280,
          localRawHash: "h-local-3",
          remoteRawHash: "h-remote-3",
          normalizedLocalHash: "h-local-3",
          normalizedRemoteHash: "h-remote-3",
          baselineHash: "h-base-3",
          portabilityHints: [],
          warnings: [],
          pluginMeta: null,
          conflictDefault: "keepTarget",
        },
      ],
      counts: {
        total: 3,
        newCount: 1,
        modifiedCount: 1,
        identicalCount: 0,
        remoteNewerCount: 0,
        conflictCount: 1,
        remoteOnlyCount: 0,
        executableCount: 2,
        warningCount: 0,
      },
    };

    window.__ipc.handlers.remote_env_sync_plan = () => plan;
    window.__ipc.handlers.remote_env_sync_backups = () => [
      {
        id: "snap-1733688000-a1b2c3d4",
        createdAtMs: 1733688000000,
        direction: "push",
        hostKey: "ssh://devbox",
        itemCount: 2,
        paths: ["/home/coder/.claude/CLAUDE.md", "/home/coder/.claude.json"],
        location: "remote",
      },
    ];
    window.__ipc.handlers.remote_env_sync_preview = ({ itemId }) => {
      if (itemId === "claude.user.mcp::.claude.json") {
        return {
          itemId,
          label: "Claude MCP Servers (~/.claude.json)",
          displayPath: "~/.claude.json",
          beforeLabel: "Remote (current): ~/.claude.json",
          afterLabel: "Remote (after push): ~/.claude.json",
          beforeText: '{\n  "mcpServers": {\n    "remote-only": { "command": "remote-mcp" }\n  }\n}\n',
          afterText:
            '{\n  "mcpServers": {\n    "remote-only": { "command": "remote-mcp" },\n    "tools": { "command": "mise", "args": ["x", "--", "mcp-server"] }\n  }\n}\n',
          binary: false,
          tooLarge: false,
          warnings: [],
          portabilityHints: plan.items[1]!.portabilityHints,
          patchSummary: ["rewrite mcpServers.tools.command: /opt/homebrew/bin/mise -> mise", "add mcpServers.tools"],
          executableWarning: null,
        };
      }
      return {
        itemId,
        label: "CLAUDE.md",
        displayPath: "~/.claude/CLAUDE.md",
        beforeLabel: "Remote (current): ~/.claude/CLAUDE.md",
        afterLabel: "Remote (after push): ~/.claude/CLAUDE.md",
        beforeText: "",
        afterText: "# Personal Coding Instructions\n\n- Use pnpm instead of npm.\n- Keep commits focused.\n",
        binary: false,
        tooLarge: false,
        warnings: [],
        portabilityHints: [],
        patchSummary: [],
        executableWarning: null,
      };
    };

    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: useProject.getState().project?.root ?? "/home/coder/acme-api",
      host: "coder@devbox",
      os: "linux",
      commands: ["env_sync_remote_manifest"],
      idlePolicy: null,
      takenOver: false,
    });
  });

  const statusBar = page.getByRole("contentinfo", { name: "Status bar" });
  const pill = statusBar.getByRole("button", { name: "SSH: coder@devbox" });
  await expect(pill).toBeVisible();

  await pill.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Sync Agent & IDE Environment…" }).click();

  const dialog = page.getByRole("dialog", { name: /Sync Agent & IDE Environment/ });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("CLAUDE.md").first()).toBeVisible();
  await expect(dialog.getByText("Claude MCP Servers (~/.claude.json)").first()).toBeVisible();

  // Clicking the MCP config item shows its portability `which` badge, key-level patch summary, and side-by-side diff.
  await dialog.getByText("Claude MCP Servers (~/.claude.json)").first().click();
  await expect(dialog.getByText(/Remote which: \/home\/coder\/\.local\/bin\/mise/)).toBeVisible();
  await expect(dialog.getByText(/add mcpServers\.tools/)).toBeVisible();
  await expect(dialog.getByText("1 of 1 differences")).toBeVisible();

  // Optional screenshot capture hook for PR evidence (never committed to git).
  const shotDir = process.env.ENV_SYNC_SCREENSHOT_DIR;
  if (shotDir) {
    await page.screenshot({ path: `${shotDir}/env-sync-light.png` });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${shotDir}/env-sync-dark.png` });
    await page.setViewportSize({ width: 860, height: 640 });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${shotDir}/env-sync-narrow-dark.png` });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
  }

  // Backups tab lists snapshots and exposes Rollback.
  await dialog.getByRole("button", { name: /Backups \(1\)/ }).click();
  await expect(dialog.getByText("snap-1733688000-a1b2c3d4 (remote · push)")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Rollback" })).toBeVisible();
});
