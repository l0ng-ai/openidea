/**
 * End-to-end smoke test against a real `openidea-server --stdio` process:
 * verifies `env_sync_remote_manifest`, `env_sync_remote_apply` (whole-file push + key-level
 * TOML patch reloading `mcpServer.enabled`), CAS conflict rejection on concurrent remote edits,
 * `env_sync_remote_read`, and `env_sync_remote_backups` / `env_sync_remote_rollback`.
 *
 * Build the server first: `cargo build -p ide-host --bin openidea-server`
 * Run: `pnpm smoke smoke/envSync.test.ts`
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type {
  EnvSyncApplyResult,
  EnvSyncBackupSummary,
  EnvSyncHostManifest,
  EnvSyncReadItemResponse,
  EnvSyncRollbackResult,
} from "@/bindings";
import { Server } from "./server";

let base = "";
let server: Server | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
  if (base) rmSync(base, { recursive: true, force: true });
  base = "";
});

test(
  "pushes instructions + key-level settings patch, rejects CAS conflicts, and rolls back on real openidea-server",
  {
    timeout: 60_000,
  },
  async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "openidea-smoke-env-sync-")));
    const fakeHome = join(base, "user-home");
    const serverHome = join(fakeHome, ".openidea");
    const workspace = join(base, "workspace");
    mkdirSync(serverHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    // Pre-seed an unrelated remote setting in `~/.openidea/config/settings.toml` to verify key-level patching preserves it.
    mkdirSync(join(serverHome, "config"), { recursive: true });
    writeFileSync(
      join(serverHome, "config", "settings.toml"),
      "[editor]\nfontSize = 15\n\n[mcpServer]\nenabled = false\n",
    );

    server = await Server.start(serverHome, { HOME: fakeHome, OPENIDEA_TRUSTED_ROOT: workspace });
    await server.invoke("open_project", { path: workspace });

    // 1. Discover remote host manifest and verify persistent host_id + `which` probe.
    const manifest = (await server.invoke("env_sync_remote_manifest", {
      probeCommands: ["sh"],
    })) as EnvSyncHostManifest;
    expect(manifest.hostId.length).toBeGreaterThan(0);
    const settingsItem = manifest.items.find((i) => i.adapterId === "openidea.user.mcp");
    expect(settingsItem).toBeDefined();

    // 2. Push a new `~/.claude/CLAUDE.md` instruction file + key-level patch enabling `mcpServer.enabled = true`.
    const applied = (await server.invoke("env_sync_remote_apply", {
      request: {
        hostKey: "ssh://smoke-host",
        direction: "push",
        dryRun: false,
        ops: [
          {
            itemId: "claude.user.instructions::.claude/CLAUDE.md",
            adapterId: "claude.user.instructions",
            scope: "user",
            category: "instructions",
            mergeStrategy: "wholeTextFile",
            relativePath: ".claude/CLAUDE.md",
            label: "CLAUDE.md",
            expectedRawHash: null,
            payload: "# Remote Agent Rules\nUse pnpm.\n",
            patchKeys: [],
            executable: false,
            pluginFiles: {},
            deleteTarget: false,
          },
          {
            itemId: settingsItem!.id,
            adapterId: settingsItem!.adapterId,
            scope: "user",
            category: "mcpConfig",
            mergeStrategy: "structuredTomlPatch",
            relativePath: settingsItem!.relativePath,
            label: settingsItem!.label,
            expectedRawHash: settingsItem!.rawHash,
            payload: JSON.stringify({ mcpServer: { enabled: true } }),
            patchKeys: ["mcpServer.enabled"],
            executable: false,
            pluginFiles: {},
            deleteTarget: false,
          },
        ],
      },
    })) as EnvSyncApplyResult;

    expect(applied.appliedCount).toBe(2);
    expect(applied.conflictCount).toBe(0);
    expect(applied.snapshotId).toBeTruthy();

    const claudeFile = join(fakeHome, ".claude", "CLAUDE.md");
    expect(readFileSync(claudeFile, "utf8")).toBe("# Remote Agent Rules\nUse pnpm.\n");

    const updatedSettings = readFileSync(join(serverHome, "config", "settings.toml"), "utf8");
    expect(updatedSettings).toContain("fontSize = 15");
    expect(updatedSettings).toContain("enabled = true");

    // 3. Verify `env_sync_remote_read` returns the pushed content for Pull / Preview.
    const reads = (await server.invoke("env_sync_remote_read", {
      requests: [
        {
          itemId: "claude.user.instructions::.claude/CLAUDE.md",
          adapterId: "claude.user.instructions",
          scope: "user",
          mergeStrategy: "wholeTextFile",
          relativePath: ".claude/CLAUDE.md",
        },
      ],
    })) as EnvSyncReadItemResponse[];
    expect(reads[0]?.exists).toBe(true);
    expect(reads[0]?.content).toBe("# Remote Agent Rules\nUse pnpm.\n");

    // 4. Verify CAS rejects stale expectedRawHash without overwriting.
    const stale = (await server.invoke("env_sync_remote_apply", {
      request: {
        hostKey: "ssh://smoke-host",
        direction: "push",
        dryRun: false,
        ops: [
          {
            itemId: "claude.user.instructions::.claude/CLAUDE.md",
            adapterId: "claude.user.instructions",
            scope: "user",
            category: "instructions",
            mergeStrategy: "wholeTextFile",
            relativePath: ".claude/CLAUDE.md",
            label: "CLAUDE.md",
            expectedRawHash: "stale-hash",
            payload: "# Should not overwrite\n",
            patchKeys: [],
            executable: false,
            pluginFiles: {},
            deleteTarget: false,
          },
        ],
      },
    })) as EnvSyncApplyResult;
    expect(stale.conflictCount).toBe(1);
    expect(readFileSync(claudeFile, "utf8")).toBe("# Remote Agent Rules\nUse pnpm.\n");

    // 5. Verify backup listing + one-click rollback restores previous state cleanly.
    const backups = (await server.invoke("env_sync_remote_backups", {})) as EnvSyncBackupSummary[];
    expect(backups.some((b) => b.id === applied.snapshotId)).toBe(true);

    const rolled = (await server.invoke("env_sync_remote_rollback", {
      snapshotId: applied.snapshotId!,
    })) as EnvSyncRollbackResult;
    expect(rolled.restoredCount).toBe(2);
    expect(existsSync(claudeFile)).toBe(false);
    expect(readFileSync(join(serverHome, "config", "settings.toml"), "utf8")).toContain("enabled = false");
  },
);
