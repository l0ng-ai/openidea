import type { AgentEntry, AgentProvider, AgentSkillMode, AgentSkillState, AgentTask } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const claudeProvider: AgentProvider = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  program: "claude",
  args: [],
  defaultProgram: "claude",
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  env: {},
  commands: [],
  source: { kind: "builtin" },
  config: [
    {
      id: "model",
      category: "model",
      name: "Model",
      description: null,
      current: "claude-sonnet-4.6",
      via: "option",
      values: [{ value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", description: null }],
    },
    {
      id: "mode",
      category: "mode",
      name: "Mode",
      description: null,
      current: "default",
      via: "option",
      values: [{ value: "default", name: "Default", description: null }],
    },
  ],
  thoughtLevels: {},
};

const sampleTask: AgentTask = {
  id: "skills-session-1",
  title: "Verify Composer and Settings skill overrides",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "claude-sonnet-4.6",
  cwd: "/dev/openidea",
  branch: "main",
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: claudeProvider.config,
  commands: [],
  usage: null,
  queue: [],
  mcpOverrides: {},
  skillOverrides: {},
};

const initialSkills: AgentSkillState[] = [
  {
    skill: {
      name: "verify",
      description: "Build, launch and drive OpenIDEA through the Tauri MCP bridge",
      hint: "[flow]",
      path: "/dev/openidea/.agents/skills/verify",
      source: "workspace",
      alsoIn: ["claudeWorkspace"],
      userInvocable: true,
      disableModelInvocation: false,
      contextFork: true,
      paths: ["src/**/*.tsx", "e2e/*.spec.ts"],
      valid: true,
      warnings: [],
    },
    mode: "auto",
    origin: "none",
  },
  {
    skill: {
      name: "issue-fix",
      description: "Reproduce, sweep sibling defect classes, verify, and open one PR",
      hint: "<issue>",
      path: "/dev/openidea/.agents/skills/issue-fix",
      source: "workspace",
      alsoIn: ["claudeWorkspace"],
      userInvocable: true,
      disableModelInvocation: true,
      valid: true,
      warnings: [],
    },
    mode: "slashOnly",
    origin: "none",
  },
  {
    skill: {
      name: "impeccable",
      description: "Muted globally in settings.toml; can be enabled for one session",
      hint: null,
      path: "/Users/dev/.agents/skills/impeccable",
      source: "user",
      alsoIn: [],
      userInvocable: true,
      disableModelInvocation: false,
      valid: true,
      warnings: [],
    },
    mode: "off",
    origin: "user",
  },
  {
    skill: {
      name: "release-notes",
      description: "Draft concise release notes from merged commits and pull requests",
      hint: "[tag]",
      path: "/Users/dev/Library/Application Support/ai.l0ng.openidea/plugins/acme.release-tools/1.0.0/skills/release-notes",
      source: "plugin",
      alsoIn: [],
      userInvocable: true,
      disableModelInvocation: false,
      valid: true,
      warnings: [],
    },
    mode: "auto",
    origin: "none",
  },
  {
    skill: {
      name: "pg-tune",
      description: "Tune PostgreSQL queries from 2-level Copilot marketplace plugin",
      hint: null,
      path: "/Users/dev/.copilot/installed-plugins/awesome-copilot/db-tools/skills/pg-tune",
      source: "copilotUser",
      alsoIn: [],
      userInvocable: true,
      disableModelInvocation: false,
      valid: true,
      warnings: [],
    },
    mode: "auto",
    origin: "none",
  },
  {
    skill: {
      name: "repo-untrusted",
      description: "Locked off while workspace is untrusted",
      hint: null,
      path: "/dev/untrusted/.agents/skills/repo-untrusted",
      source: "workspace",
      alsoIn: [],
      userInvocable: true,
      disableModelInvocation: false,
      valid: true,
      warnings: [],
    },
    mode: "off",
    origin: "trust",
  },
];

test("manages multi-level skills in Settings and per-session overrides via Composer /skills", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  await stubDesktop(page);

  await page.evaluate(
    async ({ claudeProvider, sampleTask, initialSkills }) => {
      const storeModule = "/src/features/agents/store.ts";
      const store = await import(/* @vite-ignore */ storeModule);
      const backendModule = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      (docBackend() as { files: Map<string, string> }).files.set(
        "/dev/openidea/.agents/skills/verify/SKILL.md",
        "---\nname: verify\ndescription: Build, launch and drive OpenIDEA through the Tauri MCP bridge\n---\n\n# verify\n",
      );

      let skills = structuredClone(initialSkills);
      let currentTask = structuredClone(sampleTask);
      const entries: AgentEntry[] = [
        { type: "user", text: "Audit the skills hub Phase 1 edge cases.", attachments: [] },
        { type: "agent", text: "Ready — select session skills or inspect Settings › Agents › Skills." },
      ];

      const handlers = window.__ipc.handlers;
      handlers.agent_subscribe = () => [currentTask];
      handlers.agent_providers = () => [claudeProvider];
      handlers.agent_refresh_models = () => ({
        provider: claudeProvider.id,
        config: claudeProvider.config,
        thoughtLevels: {},
        refreshing: false,
        refreshedAtMs: Date.now(),
        retryAtMs: null,
        error: null,
      });
      handlers.agent_probe = () => null;
      handlers.agent_entries = () => entries;
      handlers.agent_changes = () => [];
      handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
      handlers.vcs_branch_info = () => ({ head: "main" });
      handlers.vcs_branches = () => [];
      handlers.agent_skills_list = () => skills;
      handlers.agent_skills_set_mode = ({ name, scope, mode }) => {
        skills = skills.map((s) =>
          s.skill.name === name
            ? { ...s, mode: mode as AgentSkillMode, origin: scope === "workspace" ? "workspace" : "user" }
            : s,
        );
        return skills;
      };
      handlers.agent_skills_browse = () => ({
        owner: "vercel-labs",
        repo: "agent-skills",
        gitRef: "main",
        treeSha: "9f8e7d6c",
        truncated: false,
        skills: [
          { folderName: "find-skills", subpath: "skills/find-skills", fileCount: 2, totalBytes: 1420 },
          { folderName: "web-design-audit", subpath: "skills/web-design-audit", fileCount: 1, totalBytes: 860 },
        ],
      });
      handlers.agent_skills_preview = ({ subpath }) =>
        subpath === "skills/web-design-audit"
          ? {
              owner: "vercel-labs",
              repo: "agent-skills",
              gitRef: "main",
              treeSha: "9f8e7d6c",
              subpath: "skills/web-design-audit",
              skillName: "web-design-audit",
              description: "Audit responsive layout and contrast tokens",
              skillMarkdown:
                "---\nname: web-design-audit\ndescription: Audit responsive layout and contrast tokens\n---\n\nCheck spacing and contrast tokens.\n",
              files: [{ path: "SKILL.md", size: 860, executable: false, symlink: false }],
              scanWarnings: [],
              alreadyInstalledUser: false,
              alreadyInstalledWorkspace: false,
            }
          : {
              owner: "vercel-labs",
              repo: "agent-skills",
              gitRef: "main",
              treeSha: "9f8e7d6c",
              subpath: "skills/find-skills",
              skillName: "find-skills",
              description: "Discover reusable SKILL.md workflows and inspect bundled scripts",
              skillMarkdown:
                "---\nname: find-skills\ndescription: Discover reusable SKILL.md workflows and inspect bundled scripts\nallowed-tools:\n  - Bash(gh:*)\n---\n\nInspect candidate SKILL.md files before installing.\n",
              files: [
                { path: "SKILL.md", size: 980, executable: false, symlink: false },
                { path: "scripts/inspect.sh", size: 440, executable: true, symlink: false },
              ],
              scanWarnings: [
                {
                  kind: "executableScript",
                  file: "scripts/inspect.sh",
                  message: "Contains executable file mode (100755)",
                },
                {
                  kind: "allowedToolsShell",
                  file: "SKILL.md",
                  message: "`allowed-tools` grants shell/command execution (`Bash(gh:*)`)",
                },
              ],
              alreadyInstalledUser: false,
              alreadyInstalledWorkspace: false,
            };
      handlers.agent_skills_install = ({ input }) => {
        const req = input as { subpath: string; scope: "user" | "workspace" };
        const installedName = req.subpath.endsWith("web-design-audit") ? "web-design-audit" : "find-skills";
        skills = [
          ...skills,
          {
            skill: {
              name: installedName,
              description: "Discover reusable SKILL.md workflows and inspect bundled scripts",
              hint: null,
              path:
                req.scope === "workspace"
                  ? `/dev/openidea/.agents/skills/${installedName}`
                  : `/Users/dev/.agents/skills/${installedName}`,
              source: req.scope === "workspace" ? "workspace" : "user",
              alsoIn: [],
              userInvocable: true,
              disableModelInvocation: false,
              valid: true,
              warnings: [],
            },
            mode: "auto",
            origin: "none",
          },
        ];
        return skills;
      };
      handlers.agent_set_skill_overrides = ({ overrides }) => {
        currentTask = { ...currentTask, skillOverrides: overrides as Record<string, AgentSkillMode> };
        return currentTask;
      };
      handlers.agent_commands = () => {
        const overrides = currentTask.skillOverrides ?? {};
        return skills
          .filter((s) => {
            if (s.origin === "trust") return false;
            const effective = overrides[s.skill.name] ?? s.mode;
            return effective !== "off" && s.skill.userInvocable !== false;
          })
          .map((s) => ({
            name: s.skill.name,
            description: s.skill.description,
            hint: s.skill.hint ?? null,
            source: "skill" as const,
          }));
      };

      await store.connect();
      store.openTask(currentTask.id);
    },
    { claudeProvider, sampleTask, initialSkills },
  );

  const composerBox = page.getByRole("textbox", { name: "Message" });
  await expect(composerBox).toBeVisible();
  await composerBox.click();
  await page.keyboard.type("/sk");
  await expect(page.getByRole("listbox", { name: "Commands" })).toContainText("/skills");
  await page.keyboard.press("Enter");

  const sessionPopup = page.getByRole("dialog", { name: "Session Skills" });
  await expect(sessionPopup).toBeVisible();
  await expect(sessionPopup).toContainText("verify");
  await expect(sessionPopup).toContainText("fork");
  await expect(sessionPopup).toContainText("paths");
  await expect(sessionPopup).toContainText("impeccable");
  await expect(sessionPopup).toContainText("Plugins");
  await expect(sessionPopup).toContainText("release-notes");
  await expect(sessionPopup).toContainText("Untrusted workspace");

  // Enable default-off `impeccable` for this session and turn `pg-tune` off for this session.
  await sessionPopup.getByRole("switch", { name: "Enable impeccable for this session" }).click();
  await sessionPopup.getByRole("switch", { name: "Enable pg-tune for this session" }).click();
  const overrideCalls = await ipcCalls(page, "agent_set_skill_overrides");
  expect(overrideCalls.at(-1)?.overrides).toEqual({ impeccable: "auto", "pg-tune": "off" });

  const screenshotDir = process.env.CAPTURE_SKILLS_SCREENSHOTS;
  if (screenshotDir) {
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${screenshotDir}/after-session-picker.png` });
  }

  await sessionPopup.getByRole("button", { name: "Reset" }).click();
  await expect(sessionPopup.getByRole("button", { name: "Reset" })).toHaveCount(0);

  // Clicking Open on a skill opens its SKILL.md directly in the editor and closes Session Skills.
  await expect(sessionPopup.getByRole("button", { name: "Open repo-untrusted SKILL.md" })).toHaveCount(0);
  await sessionPopup.getByRole("button", { name: "Open verify SKILL.md" }).click();
  await expect(sessionPopup).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "SKILL.md" })).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Editor for /dev/openidea/.agents/skills/verify/SKILL.md" }),
  ).toContainText("name: verify");

  // Reopen Session Skills from the composer, then jump from `Skills…` gear icon to Settings › Agents › Skills.
  await page.getByRole("tab", { name: sampleTask.title }).click();
  await expect(composerBox).toBeVisible();
  await composerBox.click();
  await page.keyboard.type("/sk");
  await expect(page.getByRole("listbox", { name: "Commands" })).toContainText("/skills");
  await page.keyboard.press("Enter");
  await expect(sessionPopup).toBeVisible();

  // Jump from `Skills…` gear icon to Settings › Agents › Skills.
  await sessionPopup.getByRole("button", { name: "Skills…" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settingsDialog).toBeVisible();
  await expect(settingsDialog.getByRole("treeitem", { name: "Skills", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await settingsDialog.getByRole("button", { name: /^verify/ }).click();
  await expect(settingsDialog.getByText("Claude Code (.claude/skills)")).toBeVisible();
  await expect(settingsDialog.getByText("src/**/*.tsx, e2e/*.spec.ts")).toBeVisible();
  await expect(settingsDialog.getByText("SKILL.md is valid")).toBeVisible();
  await expect(settingsDialog.getByText("Runs in a subagent where supported (context: fork)")).toBeVisible();

  await settingsDialog.getByRole("button", { name: "Filter by source" }).click();
  await page.getByRole("listbox", { name: "Filter by source" }).getByText("Agent Plugins").click();
  await expect(settingsDialog.getByRole("heading", { name: "release-notes" })).toBeVisible();

  if (screenshotDir) {
    await settingsDialog.screenshot({ path: `${screenshotDir}/after-settings-skills-plugins.png` });
    await settingsDialog.getByRole("button", { name: "Filter by source" }).click();
    await page.getByRole("listbox", { name: "Filter by source" }).getByText("All sources").click();
    await settingsDialog.screenshot({ path: `${screenshotDir}/after-settings-skills.png` });
  }

  // Open Install Skill… dialog, fetch repository, verify static scan warning gate, confirm, and install.
  await settingsDialog.getByRole("button", { name: "Install Skill…" }).click();
  const installDialog = page.getByRole("dialog", { name: "Install Agent Skill" });
  await expect(installDialog).toBeVisible();
  await installDialog.getByLabel("Skill repository").fill("vercel-labs/agent-skills");
  await installDialog.getByRole("button", { name: "Fetch" }).click();

  await expect(installDialog.getByText("Static security scan found 2 warnings")).toBeVisible();
  const installBtn = installDialog.getByRole("button", { name: "Install", exact: true });
  await expect(installBtn).toBeDisabled();

  if (screenshotDir) {
    await installDialog.screenshot({ path: `${screenshotDir}/after-install-skill-dialog.png` });
  }

  await installDialog.getByLabel("I reviewed these warnings and want to install this skill").click();
  await expect(installBtn).toBeEnabled();
  await installBtn.click();

  await expect(installDialog).toHaveCount(0);
  await settingsDialog.getByRole("button", { name: "Filter by source" }).click();
  await page.getByRole("listbox", { name: "Filter by source" }).getByText("User").click();
  await expect(settingsDialog.getByRole("button", { name: /^find-skills/ })).toBeVisible();

  if (screenshotDir) {
    await settingsDialog.screenshot({ path: `${screenshotDir}/after-settings-skills-installed.png` });
  }
});

test("opens SKILL.md in an editor tab from Settings and via the native Settings window bridge", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  await stubDesktop(page);

  const skillDir = "/Users/dev/.copilot/installed-plugins/awesome-copilot/db-tools/skills/pg-tune";
  const skillFile = `${skillDir}/SKILL.md`;
  const skillMarkdown = [
    "---",
    "name: pg-tune",
    "description: Tune PostgreSQL queries from 2-level Copilot marketplace plugin",
    "---",
    "",
    "# pg-tune",
    "",
    "Analyze `EXPLAIN (ANALYZE, BUFFERS)` output and recommend targeted indexes.",
  ].join("\n");

  await page.evaluate(
    async ({ initialSkills, skillFile, skillMarkdown }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      (docBackend() as { files: Map<string, string> }).files.set(skillFile, skillMarkdown);

      const handlers = window.__ipc.handlers;
      handlers.agent_skills_list = () => structuredClone(initialSkills);
      // Force the in-page Settings dialog so the test drives Settings › Agents › Skills directly.
      handlers.window_open_settings = () => {
        throw { kind: "unavailable", message: "separate settings window disabled in browser test", detail: null };
      };

      const actionsModule = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actionsModule);
      await executeAction("file.settings", "agents.skills");
    },
    { initialSkills, skillFile, skillMarkdown },
  );

  const settingsDialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: "Filter by source" }).click();
  await page.getByRole("listbox", { name: "Filter by source" }).getByText("Agent Folders").click();
  await settingsDialog.getByRole("button", { name: /^pg-tune/ }).click();
  await expect(settingsDialog.getByText(skillDir)).toBeVisible();

  const openSkillBtn = settingsDialog.getByRole("button", { name: "Open SKILL.md" });
  await openSkillBtn.scrollIntoViewIfNeeded();

  const screenshotDir = process.env.CAPTURE_SKILLS_SCREENSHOTS;
  if (screenshotDir) {
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${screenshotDir}/settings-open-skill-button.png`, animations: "disabled" });
  }

  await openSkillBtn.click();

  // Clicking Open SKILL.md closes the clean in-page Settings dialog and opens SKILL.md in the editor.
  await expect(settingsDialog).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "SKILL.md" })).toBeVisible();
  await expect(page.locator(".cm-content")).toContainText("name: pg-tune");

  if (screenshotDir) {
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${screenshotDir}/after-skill-md-opened.png`, animations: "disabled" });
  }

  // Also verify the native Settings window bridge (`openidea://settings/open-file`) opens a second SKILL.md.
  const verifySkillFile = "/dev/openidea/.agents/skills/verify/SKILL.md";
  await page.evaluate(
    async ({ verifySkillFile }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      (docBackend() as { files: Map<string, string> }).files.set(
        verifySkillFile,
        "---\nname: verify\ndescription: Build and verify OpenIDEA\n---\n\n# verify\n",
      );
      const bridgeModule = "/src/features/settings/window/bridge.ts";
      const { installSettingsHost } = await import(/* @vite-ignore */ bridgeModule);
      const disposeHost = installSettingsHost();
      // Wait a microtask for `getCurrentWebviewWindow().listen(...)` to register.
      await Promise.resolve();
      window.__ipc.dispatch("openidea://settings/open-file", {
        path: verifySkillFile,
        options: { focus: true },
      });
      setTimeout(disposeHost, 500);
    },
    { verifySkillFile },
  );

  await expect(page.locator(".cm-content")).toContainText("name: verify");
});
