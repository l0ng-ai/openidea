import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AgentSkillMode,
  AgentSkillSource,
  AgentSkillState,
  InstallRemoteSkillRequest,
  McpScope,
  ProjectInfo,
  RemoteSkillPreview,
} from "@/bindings";
import { closeSettings, openSettings, stage, useSettingsDialog } from "@/features/settings/model/staging";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  SettingsFormContext,
  maybeEditorService,
  provideEditorService,
  type EditorService,
  type SettingsForm,
} from "@/workbench/contributions";
import { SkillsPage, type SkillsBackend } from "./SkillsPage";

const state = (
  name: string,
  source: AgentSkillSource,
  mode: AgentSkillMode = "auto",
  partial: Partial<AgentSkillState["skill"]> = {},
): AgentSkillState => ({
  skill: {
    name,
    description: `${name} helps with ${name} things`,
    path: `/skills/${name}`,
    source,
    valid: true,
    warnings: [],
    ...partial,
  },
  mode,
  origin: mode === "off" ? "user" : mode === "slashOnly" ? "workspace" : "none",
});

const SKILLS: AgentSkillState[] = [
  state("tdd", "workspace"),
  state("impeccable", "user", "off"),
  state("release-notes", "plugin"),
  state("ux-flow", "claudeWorkspace", "slashOnly"),
  state("playwright", "copilotUser"),
];

function backend(): SkillsBackend & { setModeCalls: Array<{ name: string; scope: McpScope; mode: AgentSkillMode }> } {
  const setModeCalls: Array<{ name: string; scope: McpScope; mode: AgentSkillMode }> = [];
  return {
    setModeCalls,
    list: vi.fn(async () => SKILLS),
    setMode: vi.fn(async (name: string, scope: McpScope, mode: AgentSkillMode) => {
      setModeCalls.push({ name, scope, mode });
      return SKILLS.map((s) => (s.skill.name === name ? { ...s, mode } : s));
    }),
  };
}

function makeForm(scope: "global" | "project"): SettingsForm {
  return {
    scope,
    apply: async () => true,
    useValue: () => undefined,
    set: () => undefined,
    setMapEntry: () => undefined,
    useExternal: (_k, base) => ({ value: base, current: base, set: () => undefined, saving: false }),
  };
}

const GLOBAL_FORM = makeForm("global");
const PROJECT_FORM = makeForm("project");

function pick(triggerLabel: string, option: string) {
  fireEvent.click(screen.getByRole("button", { name: triggerLabel }));
  fireEvent.click(within(screen.getByRole("listbox", { name: triggerLabel })).getByText(option));
}

afterEach(() => {
  useProject.setState({ project: null, lightEdit: false });
  closeSettings();
});

describe("SkillsPage", () => {
  it("groups skills by source in Master-Detail and shows detail for selected skill", async () => {
    render(<SkillsPage backend={backend()} />);

    const workspace = await screen.findByRole("region", { name: "Workspace" });
    expect(within(workspace).getByText("tdd")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "User" })).toBeInTheDocument();
    const plugins = screen.getByRole("region", { name: "Plugins" });
    expect(within(plugins).getByText("release-notes")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Claude Code" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "GitHub Copilot" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "tdd" })).toBeInTheDocument();

    // Selecting impeccable shows its Off mode in the detail panel.
    fireEvent.click(within(screen.getByRole("region", { name: "User" })).getByRole("button", { name: /impeccable/ }));
    expect(screen.getByRole("button", { name: "Mode for impeccable" })).toHaveTextContent("Off");
  });

  it("labels and groups Copilot skills by their parent plugin", async () => {
    const copilotPlugins = [
      state("azure-ai", "copilotUser", "auto", { pluginId: "azure" }),
      state("azure-deploy", "copilotUser", "auto", { pluginId: "azure" }),
      state("slack-api", "copilotUser", "auto", { pluginId: "slack" }),
    ];
    render(
      <SkillsPage backend={{ list: vi.fn(async () => copilotPlugins), setMode: vi.fn(async () => copilotPlugins) }} />,
    );

    await screen.findByRole("heading", { name: "azure-ai" });
    expect(screen.getByLabelText("Plugin azure")).toHaveTextContent("from plugin azure");
    expect(screen.getByLabelText("Plugin slack")).toHaveTextContent("from plugin slack");
    expect(screen.getAllByLabelText(/^Plugin azure$/)).toHaveLength(1);
  });

  it("filters skills by search and source dropdown", async () => {
    render(<SkillsPage backend={backend()} />);

    await screen.findByRole("heading", { name: "tdd" });
    fireEvent.change(screen.getByPlaceholderText("Search skills..."), { target: { value: "playwright" } });
    expect(screen.getByRole("heading", { name: "playwright" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Workspace" })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("Search skills..."), { target: { value: "" } });
    pick("Filter by source", "Agent Plugins");
    expect(screen.getByRole("heading", { name: "release-notes" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Workspace" })).toBeNull();

    pick("Filter by source", "Agent Folders");
    expect(screen.getByRole("region", { name: "GitHub Copilot" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Plugins" })).toBeNull();
  });

  it("sets a skill's mode in Global and Project scopes via the Settings scope switch", async () => {
    const project = { root: "/proj", name: "Proj", trusted: true, isGit: true } as ProjectInfo;
    useProject.setState({ project });

    const globalSpy = backend();
    const { rerender } = render(
      <SettingsFormContext.Provider value={GLOBAL_FORM}>
        <SkillsPage backend={globalSpy} />
      </SettingsFormContext.Provider>,
    );
    await screen.findByRole("heading", { name: "tdd" });
    pick("Mode for tdd", "Off");
    await waitFor(() => expect(globalSpy.setModeCalls).toEqual([{ name: "tdd", scope: "user", mode: "off" }]));

    const projectSpy = backend();
    rerender(
      <SettingsFormContext.Provider value={PROJECT_FORM}>
        <SkillsPage backend={projectSpy} />
      </SettingsFormContext.Provider>,
    );
    await screen.findByRole("heading", { name: "tdd" });
    pick("Mode for tdd", "Slash only");
    await waitFor(() =>
      expect(projectSpy.setModeCalls).toEqual([{ name: "tdd", scope: "workspace", mode: "slashOnly" }]),
    );
  });

  it("shows canonical path, linked sources, context: fork, paths, and validation in the detail panel", async () => {
    const detailed = [
      state("tdd", "workspace", "auto", {
        alsoIn: ["claudeWorkspace"],
        contextFork: true,
        paths: ["src/**/*.tsx", "e2e/*.spec.ts"],
      }),
    ];
    render(<SkillsPage backend={{ list: vi.fn(async () => detailed), setMode: vi.fn(async () => detailed) }} />);

    expect(await screen.findByText("/skills/tdd")).toBeInTheDocument();
    expect(screen.getByText("Claude Code (.claude/skills)")).toBeInTheDocument();
    expect(screen.getByText("src/**/*.tsx, e2e/*.spec.ts")).toBeInTheDocument();
    expect(screen.getByText(/context: fork/)).toBeInTheDocument();
    expect(screen.getByText("SKILL.md is valid")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open SKILL.md" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy Path" })).toBeInTheDocument();
  });

  it("surfaces validation warnings of an invalid SKILL.md", async () => {
    const invalid = [
      state("broken", "workspace", "auto", {
        valid: false,
        warnings: ["the frontmatter name does not match the folder"],
      }),
    ];
    render(<SkillsPage backend={{ list: vi.fn(async () => invalid), setMode: vi.fn(async () => invalid) }} />);

    expect(await screen.findByRole("heading", { name: "broken" })).toBeInTheDocument();
    expect(screen.getAllByText(/does not match the folder/).length).toBeGreaterThan(0);
    expect(screen.queryByText("SKILL.md is valid")).toBeNull();
  });

  it("browses a GitHub repo, previews SKILL.md & files, gates on static scan warnings, and installs", async () => {
    const project = { root: "/proj", name: "Proj", trusted: true, isGit: true } as ProjectInfo;
    useProject.setState({ project });

    const installCalls: InstallRemoteSkillRequest[] = [];
    const previews: Record<string, RemoteSkillPreview> = {
      "skills/clean-doc": {
        owner: "acme",
        repo: "skills",
        gitRef: "main",
        treeSha: "abc123",
        subpath: "skills/clean-doc",
        skillName: "clean-doc",
        description: "Clean documentation helper",
        skillMarkdown: "---\nname: clean-doc\ndescription: Clean documentation helper\n---\nWrite clear docs.\n",
        files: [{ path: "SKILL.md", size: 92, executable: false, symlink: false }],
        scanWarnings: [],
        alreadyInstalledUser: false,
        alreadyInstalledWorkspace: false,
      },
      "skills/deploy-script": {
        owner: "acme",
        repo: "skills",
        gitRef: "main",
        treeSha: "abc123",
        subpath: "skills/deploy-script",
        skillName: "deploy-script",
        description: "Deploys staging builds",
        skillMarkdown:
          "---\nname: deploy-script\ndescription: Deploys staging builds\nallowed-tools: Bash(git:*)\n---\nRun deploy.\n",
        files: [
          { path: "SKILL.md", size: 112, executable: false, symlink: false },
          { path: "scripts/deploy.sh", size: 48, executable: true, symlink: false },
        ],
        scanWarnings: [
          {
            kind: "executableScript",
            file: "scripts/deploy.sh",
            message: "Contains executable file mode (100755)",
          },
          {
            kind: "allowedToolsShell",
            file: "SKILL.md",
            message: "`allowed-tools` grants shell/command execution (`Bash(git:*)`)",
          },
        ],
        alreadyInstalledUser: false,
        alreadyInstalledWorkspace: false,
      },
    };

    const installerBackend: SkillsBackend = {
      ...backend(),
      browse: vi.fn(async () => ({
        owner: "acme",
        repo: "skills",
        gitRef: "main",
        treeSha: "abc123",
        truncated: false,
        skills: [
          { folderName: "clean-doc", subpath: "skills/clean-doc", fileCount: 1, totalBytes: 92 },
          { folderName: "deploy-script", subpath: "skills/deploy-script", fileCount: 2, totalBytes: 160 },
        ],
      })),
      preview: vi.fn(async (_owner, _repo, _ref, subpath) => {
        const found = previews[subpath];
        if (!found) throw new Error(`missing preview for ${subpath}`);
        return found;
      }),
      install: vi.fn(async (input) => {
        installCalls.push(input);
        return [...SKILLS, state("deploy-script", input.scope === "workspace" ? "workspace" : "user")];
      }),
    };

    render(<SkillsPage backend={installerBackend} />);
    await screen.findByRole("heading", { name: "tdd" });

    fireEvent.click(screen.getByRole("button", { name: "Install Skill…" }));
    const dialog = await screen.findByRole("dialog", { name: "Install Agent Skill" });
    fireEvent.change(within(dialog).getByLabelText("Skill repository"), { target: { value: "acme/skills" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Fetch" }));

    expect(await within(dialog).findByText(/Static scan passed/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Install" })).toBeEnabled();

    fireEvent.click(within(dialog).getByRole("option", { name: /deploy-script/ }));
    expect(await within(dialog).findByText(/Static security scan found 2 warnings/)).toBeInTheDocument();
    const installBtn = within(dialog).getByRole("button", { name: "Install" });
    expect(installBtn).toBeDisabled();

    fireEvent.click(within(dialog).getByRole("tab", { name: /Files \(2\)/ }));
    expect(within(dialog).getAllByText("scripts/deploy.sh")).toHaveLength(2);
    expect(within(dialog).getByText("Executable")).toBeInTheDocument();

    pick("Install location", "Workspace (.agents/skills)");
    fireEvent.click(within(dialog).getByLabelText("I reviewed these warnings and want to install this skill"));
    expect(installBtn).toBeEnabled();
    fireEvent.click(installBtn);

    await waitFor(() =>
      expect(installCalls).toEqual([
        {
          owner: "acme",
          repo: "skills",
          gitRef: "main",
          treeSha: "abc123",
          subpath: "skills/deploy-script",
          scope: "workspace",
          confirmWarnings: true,
          overwrite: false,
        },
      ]),
    );
    await waitFor(() => expect(screen.getByText("deploy-script")).toBeInTheDocument());
  });

  it("opens SKILL.md in the editor and closes a clean in-page Settings dialog", async () => {
    const openFile = vi.fn(async () => {});
    const previous = maybeEditorService();
    provideEditorService({ openFile } as unknown as EditorService);
    const items = [
      state("azure-storage", "copilotUser", "auto", { path: "/Users/dev/.copilot/skills/azure-storage/" }),
    ];
    try {
      openSettings("agents.skills");
      render(<SkillsPage backend={{ list: vi.fn(async () => items), setMode: vi.fn(async () => items) }} />);

      await screen.findByRole("heading", { name: "azure-storage" });
      fireEvent.click(screen.getByRole("button", { name: "Open SKILL.md" }));

      await waitFor(() =>
        expect(openFile).toHaveBeenCalledWith("/Users/dev/.copilot/skills/azure-storage/SKILL.md", { focus: true }),
      );
      await waitFor(() => expect(useSettingsDialog.getState().open).toBe(false));
    } finally {
      provideEditorService(previous as EditorService);
    }
  });

  it("keeps the in-page Settings dialog open when staged edits exist", async () => {
    const openFile = vi.fn(async () => {});
    const previous = maybeEditorService();
    provideEditorService({ openFile } as unknown as EditorService);
    const items = [state("azure-storage", "copilotUser")];
    try {
      openSettings("agents.skills");
      stage("editor.general", "global", "editor.tabSize", 8);
      render(<SkillsPage backend={{ list: vi.fn(async () => items), setMode: vi.fn(async () => items) }} />);

      await screen.findByRole("heading", { name: "azure-storage" });
      fireEvent.click(screen.getByRole("button", { name: "Open SKILL.md" }));

      await waitFor(() => expect(openFile).toHaveBeenCalledWith("/skills/azure-storage/SKILL.md", { focus: true }));
      expect(useSettingsDialog.getState().open).toBe(true);
    } finally {
      provideEditorService(previous as EditorService);
    }
  });

  describe("in another language", () => {
    beforeEach(async () => {
      await act(() => setLocale("ru"));
    });
    afterEach(() => act(() => _resetI18nForTests()));

    it("translates why the skills did not load", async () => {
      const b = backend();
      b.list = vi.fn(async () => Promise.reject(new Error("Home directory is unavailable")));
      render(<SkillsPage backend={b} />);
      expect(await screen.findByText("Домашняя папка недоступна")).toBeInTheDocument();
    });

    it("translates why a repository was refused, and leaves curl's own words", async () => {
      vi.spyOn(commands, "cancelRequest").mockResolvedValue();
      const browse = vi.fn<NonNullable<SkillsBackend["browse"]>>();
      render(<SkillsPage backend={{ ...backend(), browse, preview: vi.fn(), install: vi.fn() }} />);
      fireEvent.click(await screen.findByRole("button", { name: "Установить навык…" }));
      const dialog = await screen.findByRole("dialog", { name: "Установка навыка агента" });
      const shown = async (error: string) => {
        browse.mockRejectedValueOnce(new Error(error));
        fireEvent.change(within(dialog).getByRole("textbox", { name: "Репозиторий навыка" }), {
          target: { value: `acme/${error.length}` },
        });
        fireEvent.click(within(dialog).getByRole("button", { name: "Fetch" }));
        return (await within(dialog).findByRole("alert")).textContent;
      };
      expect(await shown("No SKILL.md found in acme/skills (main)")).toBe("В acme/skills (main) нет SKILL.md");
      expect(await shown("GET https://api.github.com/repos/a/b failed: curl: (22) error: 404")).toBe(
        "Не удалось загрузить https://api.github.com/repos/a/b: curl: (22) error: 404",
      );
    });
  });
});
