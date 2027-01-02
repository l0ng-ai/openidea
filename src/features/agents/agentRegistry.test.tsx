import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  AcpImportOutcome,
  AgentLoginEvent,
  AiCatalog,
  AgentProvider,
  AgentRegistry,
  CopilotAuthStatus,
  InstallEvent,
  RegistryAgent,
  RequestId,
} from "@/bindings";
import { IpcError, commands as ipcCommands } from "@/platform/ipc";
import * as openUrlMod from "@/platform/openUrl";
import { disableRemote, enableRemote } from "@/platform/remote";
import { setMachineRoute } from "@/platform/tauriCore";
import { usePairedHost } from "@/platform/hostCommands";
import { ModelServicesPage } from "./ModelServicesPage";
import { setLocale, tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui/icons";
import { MessagesHost } from "@/workbench/messages";
import { AgentRegistryPage as RegistryPage } from "./AgentRegistryPage";
import { provideEmbeddedTerminal, SettingsFormContext, registerSettingsPage } from "@/workbench/contributions";
import { useSettingsFormFor } from "@/features/settings/components/context";
import { closeSettings, openSettings, selectPage } from "@/features/settings/model/staging";
import { SettingsDialog } from "@/features/settings/dialog/SettingsDialog";
import { REGISTRY_PAGE } from "./model";
import type { ComponentProps } from "react";

function AgentRegistryPage(props: ComponentProps<typeof RegistryPage>) {
  const form = useSettingsFormFor(REGISTRY_PAGE, "global");
  return (
    <SettingsFormContext.Provider value={form}>
      <RegistryPage {...props} />
    </SettingsFormContext.Provider>
  );
}
import { ADD_AGENT, providerOptions } from "./providerOptions";
import {
  afterInstall,
  afterRemove,
  matchesQuery,
  rowActions,
  sortAgents,
  type CommandsBackend,
  type RegistryBackend,
} from "./registry";

const agent = (partial: Partial<RegistryAgent> & Pick<RegistryAgent, "id" | "name">): RegistryAgent => ({
  version: "1.0.0",
  description: "",
  repository: null,
  website: null,
  authors: [],
  license: null,
  iconUrl: null,
  distribution: "npx",
  noChecksum: false,
  installed: null,
  update: false,
  installing: false,
  ...partial,
});

const AMP = agent({
  id: "amp-acp",
  name: "Amp",
  version: "0.10.0",
  description: "The frontier coding agent",
  repository: "https://github.com/x/amp-acp",
  authors: ["Sourcegraph"],
  distribution: "binary",
});
const CLINE = agent({ id: "cline", name: "Cline", version: "3.0.74", installed: "3.0.70", update: true });
const FAST = agent({
  id: "fast-agent",
  name: "fast-agent",
  version: "0.10.1",
  distribution: "uvx",
  installed: "0.10.1",
});
const AGENTS: RegistryAgent[] = [AMP, CLINE, FAST];

class FakeBackend implements RegistryBackend {
  registry: AgentRegistry = { agents: AGENTS, warning: null };
  installs: string[] = [];
  installRequests: RequestId[] = [];
  removed: string[] = [];
  cancelled: RequestId[] = [];
  finish: () => void = () => {};
  fail: (e: unknown) => void = () => {};
  emit: (e: InstallEvent) => void = () => {};
  list = vi.fn(async () => this.registry);
  install(id: string, request: RequestId, onEvent: (e: InstallEvent) => void) {
    this.installs.push(id);
    this.installRequests.push(request);
    this.emit = onEvent;
    return new Promise<void>((resolve, reject) => {
      this.finish = () => {
        this.registry = { ...this.registry, agents: afterInstall(this.registry.agents, id) };
        resolve();
      };
      this.fail = reject;
    });
  }
  async remove(id: string) {
    this.removed.push(id);
    this.registry = { ...this.registry, agents: afterRemove(this.registry.agents, id) };
  }
  cancel(request: RequestId) {
    this.cancelled.push(request);
  }
}

/** The registry agent's details, selecting it in the list first. */
const row = (name: string) => {
  const shown = screen.queryByRole("region", { name });
  if (shown) return shown;
  fireEvent.mouseDown(screen.getByRole("option", { name: new RegExp(`^${name}`) }));
  return screen.getByRole("region", { name });
};
const item = (name: string) => screen.getByRole("option", { name: new RegExp(`^${name}`) });

describe("registry helpers", () => {
  it("matches every word of the query against name, id, description and authors", () => {
    expect(matchesQuery(AMP, "frontier sourcegraph")).toBe(true);
    expect(matchesQuery(AMP, "amp-acp")).toBe(true);
    expect(matchesQuery(AMP, "cline")).toBe(false);
    expect(matchesQuery(AMP, "  ")).toBe(true);
  });

  it("offers install, update and remove by state", () => {
    expect(rowActions(AMP)).toEqual({ install: true, update: false, remove: false });
    expect(rowActions(CLINE)).toEqual({ install: false, update: true, remove: true });
    expect(rowActions(FAST)).toEqual({ install: false, update: false, remove: true });
    // Installed, but nothing to run it with any more: only Remove.
    expect(rowActions({ ...CLINE, distribution: null })).toEqual({ install: false, update: false, remove: true });
  });

  it("lists installed agents, then well-known ones, then the rest by name", () => {
    const named = (id: string, name: string, installed: string | null = null): RegistryAgent => ({
      ...AMP,
      id,
      name,
      installed,
    });
    const sorted = sortAgents([
      named("agoragentic-acp", "Agoragentic"),
      named("zed", "Zed"),
      named("cline", "Cline"),
      named("amp-acp", "Amp"),
      named("copilot", "GitHub Copilot"),
      named("bob", "Bob", "2.0.9"),
    ]);
    expect(sorted.map((a) => a.name)).toEqual(["Bob", "GitHub Copilot", "Amp", "Cline", "Agoragentic", "Zed"]);
  });

  it("drops a removed agent this system cannot install again", () => {
    const gone = afterRemove([{ ...FAST, distribution: null }], "fast-agent");
    expect(gone).toEqual([]);
    expect(afterRemove(AGENTS, "cline").find((a) => a.id === "cline")?.installed).toBeNull();
  });
});

describe("agent picker", () => {
  const provider = (p: Partial<AgentProvider> & Pick<AgentProvider, "id" | "source">): AgentProvider => ({
    name: p.id,
    command: p.id,
    program: p.id,
    args: [],
    defaultProgram: p.id,
    defaultArgs: [],
    loginHint: null,
    commandOverridden: false,
    commandEditable: true,
    commandReadOnlyReason: null,
    installed: true,
    env: {},
    config: [],
    commands: [],
    ...p,
  });

  it("shows registry versions and updates, then Add Agent…", () => {
    const options = providerOptions(
      [
        provider({ id: "claude", source: { kind: "builtin" } }),
        provider({ id: "amp-acp", source: { kind: "registry", version: "0.9.0", update: "0.10.0" } }),
        provider({ id: "cline", source: { kind: "registry", version: "3.0.74", update: null } }),
        provider({ id: "gemini", installed: false, source: { kind: "builtin" } }),
      ],
      tx,
    );
    expect(options.map((o) => [o.value, o.detail])).toEqual([
      ["claude", undefined],
      ["amp-acp", "0.10.0 available"],
      ["cline", "3.0.74"],
      ["__missing__", undefined],
      ["gemini", "gemini"],
      [ADD_AGENT, undefined],
    ]);
  });
});

describe("the ACP Registry in the agent list", () => {
  /** The page, with the registry's installed agents as the machine's agents. */
  const renderRegistry = (backend: FakeBackend, onChanged?: () => void) => {
    const commands = new FakeCommands();
    commands.providers.mockImplementation(async () =>
      backend.registry.agents
        .filter((a) => a.installed != null)
        .map((a) => ({
          ...claudeProvider("x"),
          id: a.id,
          name: a.name,
          loginHint: null,
          commandEditable: false,
          commandReadOnlyReason: "registry" as const,
          source: { kind: "registry" as const, version: a.installed!, update: a.update ? a.version : null },
        })),
    );
    return render(
      <>
        <AgentRegistryPage backend={backend} commandBackend={commands} onChanged={onChanged} />
        <MessagesHost />
      </>,
    );
  };
  it("shows the built-in Copilot name and icon in its registry row", async () => {
    const backend = new FakeBackend();
    backend.registry = { agents: [agent({ id: "copilot", name: "GitHub Copilot" })], warning: null };
    renderRegistry(backend);
    const copilot = await screen.findByRole("option", { name: "GitHub Copilot" });
    const expected = document.createElement("div");
    expected.innerHTML = iconMarkup("agent-copilot")!;
    expect(copilot.querySelector("svg")?.innerHTML).toBe(expected.querySelector("svg")?.innerHTML);
    expect(copilot.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("lists registry agents, says they are third-party, and searches them", async () => {
    const backend = new FakeBackend();
    renderRegistry(backend);
    await waitFor(() => expect(row("Amp")).toBeInTheDocument());
    expect(screen.getByText(/third-party software/)).toBeInTheDocument();
    expect(within(row("Amp")).getByRole("button", { name: "Install" })).toBeEnabled();
    expect(within(row("Amp")).getByRole("button", { name: "Repository" })).toBeInTheDocument();
    expect(within(item("Cline")).getByText("Update")).toBeInTheDocument();
    expect(within(row("Cline")).getByText("ACP Registry · 3.0.70")).toBeInTheDocument();
    expect(within(row("Cline")).getByText("3.0.74 is available")).toBeInTheDocument();
    expect(within(row("Cline")).getByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(within(row("fast-agent")).getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(within(row("fast-agent")).queryByRole("button", { name: "Update" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Search agents" }), { target: { value: "frontier" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.change(screen.getByRole("textbox", { name: "Search agents" }), { target: { value: "nothing" } });
    expect(screen.getByText("No agents match")).toBeInTheDocument();
  });

  it("installs with progress, then reports the change", async () => {
    const backend = new FakeBackend();
    const onChanged = vi.fn();
    renderRegistry(backend, onChanged);
    await waitFor(() => expect(row("Amp")).toBeInTheDocument());
    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    expect(backend.installs).toEqual(["amp-acp"]);
    act(() => backend.emit({ type: "progress", fraction: 0.5, message: "Downloaded 1.0 of 2.0 MB" }));
    expect(within(row("Amp")).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    expect(within(row("Amp")).getByText("Downloaded 1.0 of 2.0 MB")).toBeInTheDocument();
    // One install at a time.
    expect(within(row("Cline")).getByRole("button", { name: "Update" })).toBeDisabled();

    await act(async () => backend.finish());
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(row("Amp")).getByRole("button", { name: "Remove" })).toBeEnabled());
    expect(within(row("Amp")).getByText("ACP Registry · 0.10.0")).toBeInTheDocument();
  });

  it("asks before installing an agent whose download has no checksum", async () => {
    const backend = new FakeBackend();
    backend.registry = { agents: [{ ...AMP, noChecksum: true }], warning: null };
    renderRegistry(backend);
    await waitFor(() => expect(row("Amp")).toBeInTheDocument());
    expect(within(row("Amp")).getByText(/No checksum provided/)).toBeInTheDocument();

    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    let dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Amp provides no checksum for its download");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(backend.installs).toEqual([]);

    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(backend.installs).toEqual(["amp-acp"]));
  });

  it("installs an agent with a checksum without asking", async () => {
    const backend = new FakeBackend();
    renderRegistry(backend);
    await waitFor(() => expect(row("Amp")).toBeInTheDocument());
    expect(screen.queryByText("No checksum provided")).toBeNull();
    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    await waitFor(() => expect(backend.installs).toEqual(["amp-acp"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows why an install failed, cancels one on Cancel, and leaves it running when the page closes", async () => {
    const backend = new FakeBackend();
    const { unmount } = renderRegistry(backend);
    await waitFor(() => expect(row("Cline")).toBeInTheDocument());
    fireEvent.click(within(row("Cline")).getByRole("button", { name: "Update" }));
    await act(async () => backend.fail(new IpcError({ kind: "unavailable", message: "npm is required" })));
    expect(within(row("Cline")).getByRole("alert")).toHaveTextContent("npm is required");

    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Cancel" }));
    expect(backend.cancelled).toHaveLength(1);
    const cancelled = backend.cancelled[0];
    await act(async () => backend.fail(new IpcError({ kind: "cancelled", message: "cancelled" })));

    // An install keeps going after the page closes (it is a background task then).
    fireEvent.click(within(row("Amp")).getByRole("button", { name: "Install" }));
    const running = backend.installRequests.at(-1);
    unmount();
    expect(backend.cancelled).not.toContain(running);
    expect(backend.cancelled.filter((r) => r === cancelled)).toHaveLength(1);
  });

  it("follows an install started before the page opened until it ends", async () => {
    const backend = new FakeBackend();
    const onChanged = vi.fn();
    backend.registry = { agents: [{ ...AMP, installing: true }, CLINE], warning: null };
    renderRegistry(backend, onChanged);
    await waitFor(() => expect(row("Amp")).toBeInTheDocument());
    expect(within(row("Amp")).getByText("Installing Amp in the background…")).toBeInTheDocument();
    // It is stopped from the background tasks, and nothing else starts meanwhile.
    for (const name of ["Cancel", "Install", "Remove"]) {
      expect(within(row("Amp")).queryByRole("button", { name })).toBeNull();
    }
    expect(within(row("Cline")).getByRole("button", { name: "Update" })).toBeDisabled();

    backend.registry = { agents: [{ ...AMP, installed: AMP.version }, CLINE], warning: null };
    await waitFor(() => expect(within(row("Amp")).getByRole("button", { name: "Remove" })).toBeInTheDocument(), {
      timeout: 4000,
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(within(row("Cline")).getByRole("button", { name: "Update" })).toBeEnabled();
  });

  it("removes an installed agent", async () => {
    const backend = new FakeBackend();
    const onChanged = vi.fn();
    renderRegistry(backend, onChanged);
    await waitFor(() => expect(row("fast-agent")).toBeInTheDocument());
    fireEvent.click(within(row("fast-agent")).getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove fast-agent" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(within(row("fast-agent")).getByRole("button", { name: "Install" })).toBeEnabled());
    expect(backend.removed).toEqual(["fast-agent"]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("falls back to the saved list with a warning, and reports a registry it cannot load", async () => {
    const backend = new FakeBackend();
    backend.registry = { agents: AGENTS, warning: "Could not reach the ACP Registry" };
    const { unmount } = renderRegistry(backend);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Could not reach the ACP Registry"));
    unmount();

    backend.list.mockRejectedValueOnce(new IpcError({ kind: "io", message: "offline" }));
    renderRegistry(backend);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Cannot load the ACP Registry: offline"));
  });

  it("prefers the live registry update version over a stale cached provider snapshot", async () => {
    const backend = new FakeBackend();
    backend.registry = {
      agents: [
        agent({ id: "copilot", name: "GitHub Copilot", version: "1.0.114", installed: "1.0.112", update: true }),
        agent({ id: "cline", name: "Cline", version: "3.0.74", installed: "3.0.70", update: true }),
      ],
      warning: null,
    };
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("/tools/copilot/1.0.112/copilot"),
        id: "copilot",
        name: "GitHub Copilot",
        commandEditable: false,
        commandReadOnlyReason: "registry",
        source: { kind: "registry", version: "1.0.112", update: "1.0.113" },
      },
      {
        ...claudeProvider("/tools/cline/3.0.70/cline"),
        id: "cline",
        name: "Cline",
        commandEditable: false,
        commandReadOnlyReason: "registry",
        source: { kind: "registry", version: "3.0.70", update: null },
      },
    ];
    render(
      <>
        <AgentRegistryPage backend={backend} commandBackend={commands} />
        <MessagesHost />
      </>,
    );

    await waitFor(() => expect(within(row("GitHub Copilot")).getByText("1.0.114 is available")).toBeInTheDocument());
    expect(within(row("GitHub Copilot")).queryByText("1.0.113 is available")).toBeNull();
    expect(within(item("GitHub Copilot")).getByText("Update")).toBeInTheDocument();

    await waitFor(() => expect(within(item("Cline")).getByText("Update")).toBeInTheDocument());
    expect(within(row("Cline")).getByText("3.0.74 is available")).toBeInTheDocument();
    expect(within(row("Cline")).getByRole("button", { name: "Update" })).toBeEnabled();
  });
});

class FakeCommands implements CommandsBackend {
  installCli = vi.fn<CommandsBackend["installCli"]>();
  checkCli = vi.fn<CommandsBackend["checkCli"]>();
  updateCli = vi.fn<CommandsBackend["updateCli"]>();
  removeManagedCli = vi.fn<NonNullable<CommandsBackend["removeManagedCli"]>>();
  cancel = vi.fn<CommandsBackend["cancel"]>();
  list: AgentProvider[] = [];
  saved: [string, string | null][] = [];
  providers = vi.fn(async () => this.list);
  copilotAuthStatus?: () => Promise<CopilotAuthStatus>;
  claudeAuthStatus?: CommandsBackend["claudeAuthStatus"];
  loginSpawn?: CommandsBackend["loginSpawn"];
  ghLoginSpawn?: CommandsBackend["ghLoginSpawn"];
  refreshModels?: CommandsBackend["refreshModels"];
  previewCopilotModels?: CommandsBackend["previewCopilotModels"];
  chooseExecutable = vi.fn(async () => "/chosen/agent");
  executables?: CommandsBackend["executables"];
  saveCustom = vi.fn(async () => {});
  chooseIcon = vi.fn(async () => "/icons/mine.svg");
  savedIcons: [string, boolean, string | null][] = [];
  async setCustomIcon(id: string, dark: boolean, icon: string | null) {
    this.savedIcons.push([id, dark, icon]);
    this.list = this.list.map((p) => {
      if (p.id !== id) return p;
      const before = p.icon ?? { file: null, fileDark: null, url: null, urlDark: null, registryUrl: null };
      const url = icon && `data:image/svg+xml;base64,${btoa(icon)}`;
      return { ...p, icon: dark ? { ...before, fileDark: icon, urlDark: url } : { ...before, file: icon, url } };
    });
  }
  setAdditionalArgs = vi.fn<CommandsBackend["setAdditionalArgs"]>();
  removeCustom = vi.fn(async () => {});
  importAcp = vi.fn(async (): Promise<AcpImportOutcome[]> => []);
  pickAcpJson = vi.fn(async (): Promise<string | null> => null);
  modelServices?: CommandsBackend["modelServices"];
  savedEnv: [string, Record<string, string>][] = [];
  async setEnv(id: string, env: Record<string, string>) {
    this.savedEnv.push([id, env]);
    this.list = this.list.map((p) => (p.id === id ? { ...p, env } : p));
  }
  async set(id: string, command: string | null) {
    this.saved.push([id, command]);
    // What the agent list shows after the override takes effect.
    this.list = this.list.map((p) =>
      p.id === id
        ? {
            ...p,
            program: command ?? p.defaultProgram!,
            command: command ?? p.defaultProgram!,
            commandOverridden: command != null && command !== p.defaultProgram,
          }
        : p,
    );
  }
}

const claudeProvider = (command: string): AgentProvider => ({
  id: "claude",
  name: "Claude Code",
  command,
  program: command,
  args: [],
  defaultProgram: "claude",
  defaultArgs: [],
  loginHint: "Run `claude auth login` in a terminal.",
  commandOverridden: command !== "claude",
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  canCheckCliUpdate: true,
  env: {},
  config: [],
  commands: [],
  source: { kind: "builtin" },
});

describe("Providers on the phone", () => {
  function Providers() {
    const form = useSettingsFormFor("agents.modelServices", "global");
    return (
      <SettingsFormContext.Provider value={form}>
        <ModelServicesPage />
      </SettingsFormContext.Provider>
    );
  }

  afterEach(() => {
    setMachineRoute(null);
    usePairedHost.setState(null, true);
    vi.restoreAllMocks();
  });

  it.each([true, false])("identifies the host to update and loads after reconnect (direct: %s)", async (host) => {
    const load = vi.spyOn(ipcCommands, "agentModelServices").mockResolvedValue({
      status: "ok",
      data: { revision: "r", services: [], bindings: {} },
    });
    const providers = vi.spyOn(ipcCommands, "agentProviders").mockResolvedValue({ status: "ok", data: [] });
    setMachineRoute(() => null);
    usePairedHost.setState({ host, commands: ["agent_providers"] }, true);
    render(<Providers />);
    expect(
      screen.getByText(host ? /Update the remote OpenIDEA server/ : /Update OpenIDEA on the paired computer/),
    ).toBeVisible();
    expect(load).not.toHaveBeenCalled();

    // Recovery clears the session while the phone route remains installed.
    act(() => usePairedHost.setState(null, true));
    expect(load).not.toHaveBeenCalled();
    expect(providers).not.toHaveBeenCalled();
    act(() =>
      usePairedHost.setState(
        {
          host,
          commands: [
            "agent_model_services",
            "agent_set_model_services",
            "agent_test_model_service",
            "agent_test_model",
          ],
        },
        true,
      ),
    );
    expect(await screen.findByText("No providers")).toBeVisible();
    expect(load).toHaveBeenCalledOnce();
    expect(providers).toHaveBeenCalledOnce();

    const session = usePairedHost.getState()!;
    act(() => usePairedHost.setState(null, true));
    expect(screen.queryByText("No providers")).toBeNull();
    act(() => usePairedHost.setState({ ...session }, true));
    expect(await screen.findByText("No providers")).toBeVisible();
    expect(load).toHaveBeenCalledTimes(2);
    expect(providers).toHaveBeenCalledTimes(2);
  });
});

describe("Built-in executable overrides", () => {
  let dispose = () => {};
  beforeEach(() => openSettings(REGISTRY_PAGE));
  afterEach(() => {
    closeSettings();
    dispose();
  });

  const openCommands = async (commands: FakeCommands, onChanged = vi.fn(), name = "Claude Code") => {
    const backend = new FakeBackend();
    dispose = registerSettingsPage({
      id: REGISTRY_PAGE,
      title: "Agents",
      group: "Tools",
      component: () => <RegistryPage backend={backend} commandBackend={commands} onChanged={onChanged} />,
    });
    render(<SettingsDialog />);
    if (!screen.queryByRole("region", { name })) {
      fireEvent.mouseDown(await screen.findByRole("option", { name: (label) => label.startsWith(name) }));
    }
    return screen.findByRole("region", { name });
  };
  const apply = () => screen.getByRole("button", { name: "Apply" });
  const field = () => screen.getByRole("combobox", { name: "Executable" });

  it("shows the remote command before installing and enables sign-in once the CLI is found", async () => {
    enableRemote({
      target: { kind: "ssh", config: "devbox" },
      root: "/home/alice/repo",
      host: "devbox",
      os: "linux",
      commands: ["agent_cli_install"],
    });
    try {
      const commands = new FakeCommands();
      const provider = claudeProvider("claude");
      const command = "npm install -g --prefix /home/alice/.openidea/data/agents/cli/claude @anthropic-ai/claude-code";
      commands.list = [{ ...provider, installed: false, cliInstallCommand: command }];
      commands.installCli.mockResolvedValueOnce({ status: "nodeRequired" });
      let finish!: () => void;
      commands.installCli.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => {
              commands.list = [{ ...provider, canSignIn: true }];
              resolve({ status: "installed" });
            };
          }),
      );
      const panel = within(await openCommands(commands));
      expect(panel.getByText("Claude Code is not installed on devbox.")).toBeInTheDocument();
      expect(panel.getByText(command)).toBeInTheDocument();
      expect(panel.getByRole("button", { name: "Sign In…" })).toBeDisabled();
      expect(commands.installCli).not.toHaveBeenCalled();

      fireEvent.click(panel.getByRole("button", { name: "Install CLI" }));
      expect(await panel.findByRole("alert")).toHaveTextContent("Install Node.js with npm on the project host");
      const install = panel.getByRole("button", { name: "Install CLI" });
      install.focus();
      fireEvent.click(install);
      install.blur();
      expect(panel.getByRole("progressbar")).toBeInTheDocument();
      expect(commands.installCli).toHaveBeenLastCalledWith(provider.id, command, expect.any(Number));
      act(finish);
      await waitFor(() => expect(panel.getByRole("button", { name: "Sign In…" })).toHaveFocus());
      expect(panel.getByRole("button", { name: "Sign In…" })).toBeEnabled();
      expect(panel.getByRole("button", { name: "Check for updates" })).toBeEnabled();
    } finally {
      disableRemote();
    }
  });

  it("checks only on click and updates only after the user chooses the offered version", async () => {
    const commands = new FakeCommands();
    const provider = claudeProvider("claude");
    const offer = { status: "available" as const, current: "1.0.0", latest: "1.1.0", prefix: "/usr/local" };
    commands.list = [provider];
    commands.checkCli.mockResolvedValueOnce(offer);
    commands.updateCli.mockResolvedValueOnce({ status: "updated", current: "1.1.0" });
    const panel = within(await openCommands(commands));
    expect(commands.checkCli).not.toHaveBeenCalled();
    fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
    const update = await panel.findByRole("button", { name: "Update to 1.1.0" });
    expect(commands.checkCli).toHaveBeenCalledOnce();
    fireEvent.click(update);
    await panel.findByText("Updated to 1.1.0. New sessions will use this version.");
    expect(commands.updateCli).toHaveBeenCalledWith(provider.id, offer, expect.any(Number));
    expect(commands.saved).toEqual([]);
  });

  it("cancels the in-progress update by its request id", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    commands.checkCli.mockResolvedValue({ status: "available", current: "1.0.0", latest: "1.1.0", prefix: "/test" });
    let cancel!: () => void;
    commands.updateCli.mockImplementation(
      () =>
        new Promise((_, reject) => {
          cancel = () => reject(new IpcError({ kind: "cancelled", message: "cancelled" }));
        }),
    );
    const panel = within(await openCommands(commands));
    fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(await panel.findByRole("button", { name: "Update to 1.1.0" }));
    fireEvent.click(panel.getByRole("button", { name: "Cancel" }));
    expect(commands.cancel).toHaveBeenCalledWith(commands.updateCli.mock.calls[0]![2]);
    await act(async () => cancel());
    await waitFor(() => expect(panel.getByRole("button", { name: "Check for updates" })).toBeEnabled());
    expect(panel.queryByRole("alert")).toBeNull();
  });

  it("offers installing an OpenIDEA-managed copy for non-npm PATH CLIs and keeps confirmation after refresh", async () => {
    const commands = new FakeCommands();
    const provider = claudeProvider("claude");
    const managedPath = "/home/alice/.openidea/data/agents/cli/claude/bin/claude";
    const offer = {
      status: "installManaged" as const,
      current: "1.0.110",
      latest: "1.0.118",
      prefix: "/home/alice/.openidea/data/agents/cli/claude",
      managedInstall: true,
    };
    commands.list = [provider];
    commands.checkCli.mockResolvedValueOnce(offer);
    commands.updateCli.mockImplementationOnce(async () => {
      commands.list = [{ ...provider, program: managedPath, command: `${managedPath} --acp` }];
      return { status: "updated", current: "1.0.118" };
    });
    commands.removeManagedCli.mockImplementationOnce(async () => {
      commands.list = [provider];
    });
    const panel = within(await openCommands(commands));
    fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
    const installManaged = await panel.findByRole("button", { name: "Install 1.0.118 in OpenIDEA" });
    expect(
      panel.getByText(
        "Installed: 1.0.110 · npm latest: 1.0.118. OpenIDEA can install and manage 1.0.118 at /home/alice/.openidea/data/agents/cli/claude.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(installManaged);
    await panel.findByText("Updated to 1.0.118. New sessions will use this version.");
    expect(commands.updateCli).toHaveBeenCalledWith(provider.id, offer, expect.any(Number));

    const removeButton = await panel.findByRole("button", { name: "Remove OpenIDEA copy" });
    fireEvent.click(removeButton);
    await waitFor(() => expect(commands.removeManagedCli).toHaveBeenCalledWith(provider.id));
    await waitFor(() => expect(panel.queryByRole("button", { name: "Remove OpenIDEA copy" })).toBeNull());
  });

  it("offers a managed install fallback on permission errors and shows versions on unmanaged installs", async () => {
    const commands = new FakeCommands();
    const provider = claudeProvider("claude");
    const managedOffer = {
      current: "1.0.0",
      latest: "1.1.0",
      prefix: "/home/alice/.openidea/data/agents/cli/claude",
      managedInstall: true,
    };
    commands.list = [provider];
    commands.checkCli
      .mockResolvedValueOnce({
        status: "permission",
        current: "1.0.0",
        latest: "1.1.0",
        prefix: "/usr/local",
        managedOffer,
      })
      .mockResolvedValueOnce({ status: "unmanaged", current: "1.0.0", latest: "1.1.0" });
    commands.updateCli.mockResolvedValueOnce({ status: "updated", current: "1.1.0" });
    const panel = within(await openCommands(commands));

    fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
    expect(await panel.findByRole("button", { name: "View permission fixes" })).toBeInTheDocument();
    fireEvent.click(panel.getByRole("button", { name: "Install 1.1.0 in OpenIDEA" }));
    await panel.findByText("Updated to 1.1.0. New sessions will use this version.");
    expect(commands.updateCli).toHaveBeenCalledWith(provider.id, managedOffer, expect.any(Number));

    fireEvent.click(panel.getByRole("button", { name: "Check for updates" }));
    await panel.findByText(
      "Installed: 1.0.0 · npm latest: 1.1.0. This is not a global npm install OpenIDEA can update. Use its original installer.",
    );
  });

  it("follows locale changes and renders login commands as inline code", async () => {
    const commands = new FakeCommands();
    commands.list = [
      claudeProvider("claude"),
      {
        ...claudeProvider("codex"),
        id: "codex",
        name: "Codex",
        defaultProgram: "codex",
        commandOverridden: false,
        installed: false,
      },
    ];
    const section = await openCommands(commands);
    expect(within(section).getByText("claude auth login", { selector: "p code" })).toBeInTheDocument();
    expect(screen.getByText("Found on PATH")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Claude Code" })).toBeInTheDocument();
    try {
      await act(async () => {
        await setLocale("zh");
      });
      expect(screen.getByRole("option", { name: "Codex 未找到" })).toBeInTheDocument();
      await act(async () => {
        await setLocale("en");
      });
      expect(screen.getByRole("option", { name: "Codex Not found" })).toBeInTheDocument();
    } finally {
      await act(async () => {
        await setLocale("en");
      });
    }
  });

  it("reports when providers cannot be read (no trusted project)", async () => {
    const commands = new FakeCommands();
    commands.providers.mockRejectedValue(new IpcError({ kind: "unavailable", message: "restricted" }));
    render(<AgentRegistryPage backend={new FakeBackend()} commandBackend={commands} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("restricted"));
    expect(screen.queryByRole("combobox", { name: "Executable" })).toBeNull();
  });

  it("retries loading providers after an initial failure", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    commands.providers
      .mockRejectedValueOnce(new IpcError({ kind: "unavailable", message: "restricted" }))
      .mockResolvedValue(commands.list);
    render(<AgentRegistryPage backend={new FakeBackend()} commandBackend={commands} />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("restricted"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Search agents" })).toBeInTheDocument());
    expect(screen.getByRole("option", { name: "Claude Code" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(commands.providers).toHaveBeenCalledTimes(2);
  });

  it.each(["Apply", "OK"])("stages a binary path and writes it only on %s", async (button) => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    const onChanged = vi.fn();
    const section = await openCommands(commands, onChanged);
    expect(apply()).toBeDisabled();
    expect(field()).toHaveValue("");
    expect(within(section).queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.change(field(), { target: { value: "D:\\tools\\claude.exe" } });
    expect(commands.saved).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
    expect(apply()).toBeEnabled();
    expect(screen.queryByRole("option", { name: /Claude Code Custom/ })).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: button })));
    expect(commands.saved).toEqual([["claude", "D:\\tools\\claude.exe"]]);
    expect(onChanged).toHaveBeenCalledOnce();
    if (button === "Apply") {
      expect(screen.getByRole("option", { name: /Claude Code Custom/ })).toBeInTheDocument();
      expect(apply()).toBeDisabled();
    } else expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shares compatible providers on Apply without disturbing the agent environment", async () => {
    const commands = new FakeCommands();
    commands.list = [{ ...claudeProvider("claude"), env: { EXTRA: "keep" } }];
    const service = {
      id: "one",
      name: "Team",
      protocol: "anthropic" as const,
      baseUrl: "https://example.org",
      preset: "custom",
      openaiPath: "",
      anthropicPath: "",
      geminiPath: "",
      timeoutSeconds: 12,
      models: [
        { id: "alpha", protocol: "anthropic" as const, enabled: true },
        { id: "off", protocol: "anthropic" as const, enabled: false },
      ],
      hasKey: true,
      apiKey: null,
    };
    const data: AiCatalog = {
      revision: "r",
      services: [
        service,
        {
          ...service,
          id: "two",
          name: "Other",
          protocol: "responses",
          models: [{ id: "other", protocol: "responses", enabled: true }],
        },
      ],
      bindings: { "agent/opencode": { serviceId: "one", model: "alpha", protocol: "anthropic", overrides: {} } },
    };
    const save = vi.fn(async (services: AiCatalog) => services);
    commands.modelServices = { load: async () => data, save, test: vi.fn(), testModel: vi.fn() };
    await openCommands(commands);
    const picker = await screen.findByRole("button", { name: "Provider" });
    fireEvent.click(picker);
    const other = await screen.findByRole("option", { name: /Other/ });
    expect(other.querySelector('[aria-disabled="true"]')).not.toBeNull();
    expect(other).toHaveTextContent("Needs Anthropic Messages");
    fireEvent.click(other);
    expect(picker).toHaveTextContent("Use agent settings");
    fireEvent.click(await screen.findByRole("option", { name: /Team/ }));
    expect(save).not.toHaveBeenCalled();
    expect(picker).toHaveTextContent("Team");
    await act(async () => fireEvent.click(apply()));
    expect(save).toHaveBeenCalledWith({
      ...data,
      bindings: { ...data.bindings, "agent/claude": data.bindings["agent/opencode"] },
    });
    expect(commands.savedEnv).toEqual([]);
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "Use agent settings" }));
    await act(async () => fireEvent.click(apply()));
    expect(save).toHaveBeenLastCalledWith(data);
  });

  it("explains required protocol when a provider has no compatible models for Codex", async () => {
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("codex"),
        id: "codex",
        name: "Codex",
        command: "codex app-server",
        defaultProgram: "codex",
      },
    ];
    const data: AiCatalog = {
      revision: "r",
      services: [
        {
          id: "new-api",
          name: "New API",
          protocol: "chatCompletions",
          baseUrl: "https://example.org",
          preset: "newApi",
          openaiPath: "/v1",
          anthropicPath: "",
          geminiPath: "",
          timeoutSeconds: 12,
          models: [{ id: "gpt-6.3-astra", protocol: "chatCompletions", enabled: true }],
          hasKey: true,
          apiKey: null,
        },
      ],
      bindings: {},
    };
    commands.modelServices = {
      load: async () => data,
      save: vi.fn(async (services: AiCatalog) => services),
      test: vi.fn(),
      testModel: vi.fn(),
    };
    await openCommands(commands, vi.fn(), "Codex");
    expect(await screen.findByText("Requires an OpenAI Responses model in Providers.")).toBeInTheDocument();
    const picker = screen.getByRole("button", { name: "Provider" });
    fireEvent.click(picker);
    const incompatible = await screen.findByRole("option", { name: /New API/ });
    expect(incompatible.querySelector('[aria-disabled="true"]')).not.toBeNull();
    expect(incompatible).toHaveTextContent("Needs OpenAI Responses");
    fireEvent.click(incompatible);
    expect(picker).toHaveTextContent("Use agent settings");
  });

  it("writes the agent's environment variables on Apply and shows them again", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    await openCommands(commands);
    const env = () => screen.getByRole("textbox", { name: "Environment variables" });
    fireEvent.change(env(), { target: { value: "CLAUDE_CODE_ENTRYPOINT=openidea; HTTPS_PROXY=http://proxy:8080" } });
    expect(commands.savedEnv).toEqual([]);
    await act(async () => fireEvent.click(apply()));
    expect(commands.savedEnv).toEqual([
      ["claude", { CLAUDE_CODE_ENTRYPOINT: "openidea", HTTPS_PROXY: "http://proxy:8080" }],
    ]);
    expect(env()).toHaveValue("CLAUDE_CODE_ENTRYPOINT=openidea; HTTPS_PROXY=http://proxy:8080");
    fireEvent.change(env(), { target: { value: "" } });
    await act(async () => fireEvent.click(apply()));
    expect(commands.savedEnv.at(-1)).toEqual(["claude", {}]);
  });

  it("keeps the other variables whole when one is edited", async () => {
    const commands = new FakeCommands();
    const env = { NODE_PATH: "C:\\a;B=c", CERT: "-----BEGIN-----\nabc\n-----END-----\n" };
    commands.list = [{ ...claudeProvider("claude"), env: { ...env, LEVEL: "1" } }];
    await openCommands(commands);
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Environment variables" });
    fireEvent.change(field, { target: { value: field.value.replace("LEVEL=1", "LEVEL=2") } });
    await act(async () => fireEvent.click(apply()));
    expect(commands.savedEnv).toEqual([["claude", { ...env, LEVEL: "2" }]]);
  });

  it("edits agent environment variables as a name/value list", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    await openCommands(commands);
    fireEvent.click(screen.getByRole("button", { name: "Edit Environment Variables" }));
    const dialog = await screen.findByRole("dialog", { name: "Environment Variables" });
    expect(within(dialog).queryByRole("checkbox", { name: "Include system environment variables" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Variable 1 name" }), { target: { value: "NOTE" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Variable 1 value" }), {
      target: { value: ` a;b "c" ` },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Environment Variables" })).toBeNull());
    await act(async () => fireEvent.click(apply()));
    expect(commands.savedEnv).toEqual([["claude", { NOTE: ` a;b "c" ` }]]);
  });

  it("writes a Copilot GitHub account from the dropdown without storing a token or exposing the control variable", async () => {
    const commands = new FakeCommands();
    commands.copilotAuthStatus = vi.fn(async () => ({
      authenticated: true,
      login: "alice",
      authType: "gh-cli",
      statusMessage: "alice (via gh)",
      ghInstalled: true,
      ghAccounts: [
        { login: "alice", active: true },
        { login: "alice-work", active: false },
      ],
    }));
    commands.list = [
      {
        ...claudeProvider("copilot"),
        id: "copilot",
        name: "GitHub Copilot",
        command: "copilot --acp",
        defaultProgram: "copilot",
        commandReadOnlyReason: "registry",
        env: { COPILOT_TELEMETRY_OPTOUT: "1" },
      },
    ];
    await openCommands(commands, vi.fn(), "GitHub Copilot");
    const signInSection = screen.getByRole("region", { name: "Sign In" });
    const launchSection = screen.getByRole("region", { name: "Launch" });
    const account = await within(signInSection).findByRole("button", { name: "GitHub account" });
    expect(within(launchSection).queryByRole("button", { name: "GitHub account" })).toBeNull();
    await waitFor(() => expect(account).toHaveTextContent("Copilot CLI default (alice via GitHub CLI)"));
    expect(screen.queryByRole("textbox", { name: "Environment variables" })).toBeNull();
    fireEvent.click(account);
    fireEvent.click(await screen.findByRole("option", { name: "alice-work" }));
    expect(account).toHaveTextContent("alice-work");
    expect(commands.savedEnv).toEqual([]);
    expect(apply()).toBeEnabled();

    await act(async () => fireEvent.click(apply()));

    expect(commands.savedEnv).toEqual([
      [
        "copilot",
        {
          COPILOT_TELEMETRY_OPTOUT: "1",
          OPENIDEA_COPILOT_GITHUB_ACCOUNT: "alice-work",
        },
      ],
    ]);
    expect(JSON.stringify(commands.savedEnv)).not.toMatch(/gho_|ghp_|token/i);
  });

  it("hides stale Copilot models until authenticated and previews per-account models immediately on switch", async () => {
    const staleModel: AgentProvider["config"][number] = {
      id: "model",
      name: "Model",
      description: null,
      category: "model",
      current: "gemini-4-neon",
      values: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon", description: null },
        { value: "gpt-5", name: "GPT-5", description: null },
      ],
      via: "option",
    };
    const personalModel: AgentProvider["config"][number] = {
      id: "model",
      name: "Model",
      description: null,
      category: "model",
      current: "claude-sonnet-4.5",
      values: [
        { value: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", description: null },
        { value: "gpt-5", name: "GPT-5", description: null },
      ],
      via: "option",
    };
    const commands = new FakeCommands();
    commands.copilotAuthStatus = vi.fn(async () => ({
      authenticated: false,
      login: null,
      authType: null,
      statusMessage: null,
      ghInstalled: true,
      ghAccounts: [
        { login: "alice", active: true },
        { login: "alice-work", active: false },
      ],
    }));
    commands.refreshModels = vi.fn(async () => {
      const currentAccount = commands.list[0]?.env.OPENIDEA_COPILOT_GITHUB_ACCOUNT ?? "";
      return {
        provider: "copilot",
        config: [currentAccount === "alice-work" ? staleModel : personalModel],
        thoughtLevels: {},
        refreshing: false,
        refreshedAtMs: Date.now(),
        retryAtMs: null,
        error: null,
      };
    });
    commands.previewCopilotModels = vi.fn(async (account) => ({
      provider: "copilot",
      config: [account === "alice-work" ? staleModel : personalModel],
      thoughtLevels: {},
      refreshing: false,
      refreshedAtMs: Date.now(),
      retryAtMs: null,
      error: null,
    }));
    commands.list = [
      {
        ...claudeProvider("copilot"),
        id: "copilot",
        name: "GitHub Copilot",
        command: "copilot --headless --no-auto-update --stdio",
        defaultProgram: "copilot",
        installed: true,
        canSignIn: true,
        commandReadOnlyReason: "registry",
        config: [staleModel],
      },
    ];
    await openCommands(commands, vi.fn(), "GitHub Copilot");

    // Signed-out default account never leaks cached models from a previous session/account.
    await screen.findByText("Sign in above to view and choose models available for this account.");
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();

    // Selecting `alice` immediately previews `alice`'s subscription models before Apply, while keeping Apply enabled.
    const account = screen.getByRole("button", { name: "GitHub account" });
    fireEvent.click(account);
    fireEvent.click(await screen.findByRole("option", { name: "alice" }));
    const modelButton = await screen.findByRole("button", { name: "Model" });
    expect(modelButton).toHaveTextContent("Agent's default (Claude Sonnet 4.5)");
    expect(commands.previewCopilotModels).toHaveBeenCalledWith("alice", null);
    expect(commands.savedEnv).toEqual([]);
    expect(apply()).toBeEnabled();

    // Switching to `alice-work` immediately previews `alice-work`'s subscription models too.
    fireEvent.click(screen.getByRole("button", { name: "GitHub account" }));
    fireEvent.click(await screen.findByRole("option", { name: "alice-work" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Agent's default (Gemini 4 Neon)"),
    );
    expect(commands.previewCopilotModels).toHaveBeenCalledWith("alice-work", null);
    expect(commands.savedEnv).toEqual([]);

    // Applying saves the staged account without losing the loaded models.
    await act(async () => fireEvent.click(apply()));
    expect(commands.savedEnv).toEqual([["copilot", { OPENIDEA_COPILOT_GITHUB_ACCOUNT: "alice-work" }]]);
    expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Agent's default (Gemini 4 Neon)");
  });

  it("runs in-IDE Sign In and Add account PTY dialogs and selects the newly added gh account", async () => {
    const written: string[] = [];
    provideEmbeddedTerminal(async () => ({
      write: (d) => written.push(d),
      clear: vi.fn(),
      focus: vi.fn(),
      fit: vi.fn(),
      dispose: vi.fn(),
    }));
    let onLoginEvent: ((e: AgentLoginEvent) => void) | null = null;
    try {
      const commands = new FakeCommands();
      commands.loginSpawn = vi.fn(async (_id, _cols, _rows, cb) => {
        onLoginEvent = cb;
        return 101;
      });
      commands.ghLoginSpawn = vi.fn(async (_cols, _rows, cb) => {
        onLoginEvent = cb;
        return 102;
      });
      const refreshModels = vi.fn().mockResolvedValue({
        provider: "copilot",
        config: [],
        thoughtLevels: {},
        refreshing: false,
        refreshedAtMs: Date.now(),
        retryAtMs: null,
        error: null,
      });
      commands.refreshModels = refreshModels;
      commands.copilotAuthStatus = vi
        .fn<() => Promise<CopilotAuthStatus>>()
        .mockResolvedValueOnce({
          authenticated: false,
          login: null,
          authType: null,
          statusMessage: null,
          ghInstalled: true,
          ghAccounts: [{ login: "alice", active: true }],
        })
        .mockResolvedValueOnce({
          authenticated: true,
          login: "alice",
          authType: "oauth",
          statusMessage: "alice",
          ghInstalled: true,
          ghAccounts: [{ login: "alice", active: true }],
        })
        .mockResolvedValueOnce({
          authenticated: true,
          login: "alice",
          authType: "oauth",
          statusMessage: "alice",
          ghInstalled: true,
          ghAccounts: [
            { login: "alice", active: true },
            { login: "alice-work", active: false },
          ],
        });
      commands.list = [
        {
          ...claudeProvider("copilot"),
          id: "copilot",
          name: "GitHub Copilot",
          command: "copilot --headless --no-auto-update --stdio",
          defaultProgram: "copilot",
          loginHint: "Run `copilot login` in a terminal.",
          installed: true,
          canSignIn: true,
          commandReadOnlyReason: "registry",
        },
      ];
      await openCommands(commands, vi.fn(), "GitHub Copilot");

      // 1) Agent Sign In dialog (`copilot login`)
      fireEvent.click(await screen.findByRole("button", { name: "Sign In…" }));
      expect(await screen.findByRole("dialog", { name: "Sign In to GitHub Copilot" })).toBeInTheDocument();
      expect(commands.loginSpawn).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText("GitHub Enterprise host"), { target: { value: "example.ghe.com" } });
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() =>
        expect(commands.loginSpawn).toHaveBeenCalledWith(
          "copilot",
          expect.any(Number),
          expect.any(Number),
          expect.any(Function),
          "example.ghe.com",
        ),
      );
      // A failed sign-in asks for the host again, with the one typed.
      act(() => onLoginEvent?.({ type: "exited", code: 1 }));
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      expect(screen.getByLabelText("GitHub Enterprise host")).toHaveValue("example.ghe.com");
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => expect(commands.loginSpawn).toHaveBeenCalledTimes(2));
      act(() => {
        onLoginEvent?.({ type: "output", data: "Opening browser…\r\n" });
        onLoginEvent?.({ type: "exited", code: 0 });
      });
      expect(written).toContain("Opening browser…\r\n");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sign In to GitHub Copilot" })).toBeNull());
      expect(refreshModels).toHaveBeenCalledWith("copilot", null, true);

      // 2) Add GitHub CLI account (`gh auth login`) auto-selects newly added account
      fireEvent.click(await screen.findByRole("button", { name: "Add account…" }));
      expect(await screen.findByRole("dialog", { name: "Sign In to GitHub CLI" })).toBeInTheDocument();
      await waitFor(() => expect(commands.ghLoginSpawn).toHaveBeenCalled());
      act(() => {
        onLoginEvent?.({ type: "exited", code: 0 });
      });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sign In to GitHub CLI" })).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "GitHub account" })).toHaveTextContent("alice-work"),
      );
    } finally {
      provideEmbeddedTerminal(undefined);
    }
  });

  it("surfaces a device-code banner in Sign In dialog, copies locally, opens browser, and advances remote gh login", async () => {
    provideEmbeddedTerminal(async () => ({
      write: vi.fn(),
      clear: vi.fn(),
      focus: vi.fn(),
      fit: vi.fn(),
      dispose: vi.fn(),
    }));
    const openSpy = vi.spyOn(openUrlMod, "openExternalUrl").mockResolvedValue();
    const termWriteSpy = vi.spyOn(ipcCommands, "termWrite").mockResolvedValue({ status: "ok", data: null });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    enableRemote({
      target: { kind: "ssh", configId: "devbox" } as never,
      root: "/home/alice/repo",
      host: "devbox",
      os: "linux",
      commands: ["agent_gh_login_spawn", "term_write", "term_resize", "term_kill"],
    });
    let onLoginEvent: ((e: AgentLoginEvent) => void) | null = null;
    try {
      const commands = new FakeCommands();
      commands.ghLoginSpawn = vi.fn(async (_cols, _rows, cb) => {
        onLoginEvent = cb;
        return 202;
      });
      commands.copilotAuthStatus = vi.fn<() => Promise<CopilotAuthStatus>>().mockResolvedValue({
        authenticated: false,
        login: null,
        authType: null,
        statusMessage: null,
        ghInstalled: true,
        ghAccounts: [],
      });
      commands.list = [
        {
          ...claudeProvider("copilot"),
          id: "copilot",
          name: "GitHub Copilot",
          command: "copilot --headless --no-auto-update --stdio",
          defaultProgram: "copilot",
          loginHint: "Run `copilot login` in a terminal.",
          installed: true,
          canSignIn: true,
          commandReadOnlyReason: "registry",
        },
      ];
      await openCommands(commands, vi.fn(), "GitHub Copilot");

      fireEvent.click(await screen.findByRole("button", { name: "Add account…" }));
      expect(await screen.findByRole("dialog", { name: "Sign In to GitHub CLI" })).toBeInTheDocument();
      await waitFor(() => expect(commands.ghLoginSpawn).toHaveBeenCalled());

      act(() => {
        onLoginEvent?.({
          type: "output",
          data: "! First copy your one-time code: \u001b[1mWDJB-MJHT\u001b[0m\r\nPress Enter to open https://github.com/login/device in your browser... ",
        });
      });

      const banner = await screen.findByRole("region", { name: "Device verification code" });
      expect(within(banner).getByText("WDJB-MJHT")).toBeInTheDocument();
      expect(within(banner).getByText("github.com/login/device")).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(within(banner).getByRole("button", { name: "Copy Code & Open Browser" }));
      });

      expect(writeText).toHaveBeenCalledWith("WDJB-MJHT");
      expect(openSpy).toHaveBeenCalledWith("https://github.com/login/device");
      expect(termWriteSpy).toHaveBeenCalledWith(202, "\r");
      expect(within(banner).getByRole("button", { name: "Copied" })).toBeInTheDocument();

      // Clicking again does not send a second Enter for the same code.
      termWriteSpy.mockClear();
      await act(async () => {
        fireEvent.click(within(banner).getByRole("button", { name: "Copy Code & Open Browser" }));
      });
      expect(termWriteSpy).not.toHaveBeenCalled();
    } finally {
      disableRemote();
      openSpy.mockRestore();
      termWriteSpy.mockRestore();
      provideEmbeddedTerminal(undefined);
    }
  });

  it("drops OSC 10/11/12 color-query replies, buffers pre-spawn replies in FIFO order, and keeps auto-Enter intact", async () => {
    const emitTermData: { current: ((data: string) => void) | null } = { current: null };
    provideEmbeddedTerminal(async (_host, options) => {
      emitTermData.current = options.onData;
      return {
        write: vi.fn(),
        clear: vi.fn(),
        focus: vi.fn(),
        fit: vi.fn(),
        dispose: vi.fn(),
      };
    });
    const openSpy = vi.spyOn(openUrlMod, "openExternalUrl").mockResolvedValue();
    let resolveFirstWrite!: () => void;
    const termWriteSpy = vi
      .spyOn(ipcCommands, "termWrite")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstWrite = () => resolve({ status: "ok", data: null });
          }),
      )
      .mockResolvedValue({ status: "ok", data: null });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    enableRemote({
      target: { kind: "ssh", configId: "devbox" } as never,
      root: "/home/alice/repo",
      host: "devbox",
      os: "linux",
      commands: ["agent_gh_login_spawn", "term_write", "term_resize", "term_kill"],
    });
    let resolveSpawn!: (id: number) => void;
    let onLoginEvent: ((e: AgentLoginEvent) => void) | null = null;
    try {
      const commands = new FakeCommands();
      commands.ghLoginSpawn = vi.fn((_cols, _rows, cb) => {
        onLoginEvent = cb;
        return new Promise<number>((resolve) => {
          resolveSpawn = resolve;
        });
      });
      commands.copilotAuthStatus = vi.fn<() => Promise<CopilotAuthStatus>>().mockResolvedValue({
        authenticated: true,
        login: "alice",
        authType: "user",
        statusMessage: null,
        ghInstalled: true,
        ghAccounts: [{ login: "alice", active: true }],
      });
      commands.list = [
        {
          ...claudeProvider("copilot"),
          id: "copilot",
          name: "GitHub Copilot",
          command: "copilot --headless --no-auto-update --stdio",
          defaultProgram: "copilot",
          loginHint: "Run `copilot login` in a terminal.",
          installed: true,
          canSignIn: true,
          commandReadOnlyReason: "registry",
        },
      ];
      await openCommands(commands, vi.fn(), "GitHub Copilot");
      fireEvent.click(await screen.findByRole("button", { name: "Add account…" }));
      await waitFor(() => expect(commands.ghLoginSpawn).toHaveBeenCalled());

      // While spawn is still pending, xterm emits an OSC 11 color reply and a CSI 6n cursor reply.
      emitTermData.current?.("\u001b]11;rgb:ffff/ffff/ffff\u001b\\");
      emitTermData.current?.("\u001b]10;rgb:0000/0000/0000\u0007");
      emitTermData.current?.("\u001b[1;1R");
      expect(termWriteSpy).not.toHaveBeenCalled();

      // Resolving spawn flushes only the buffered CSI 6n reply (OSC 10/11 replies were dropped).
      await act(async () => {
        resolveSpawn(303);
      });
      await waitFor(() => expect(termWriteSpy).toHaveBeenCalledTimes(1));
      expect(termWriteSpy).toHaveBeenNthCalledWith(1, 303, "\u001b[1;1R");

      // Concurrent writes while the first termWrite is still in flight queue in strict FIFO order.
      emitTermData.current?.("a");
      emitTermData.current?.("b");
      expect(termWriteSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveFirstWrite();
      });
      await waitFor(() => expect(termWriteSpy).toHaveBeenCalledTimes(2));
      expect(termWriteSpy).toHaveBeenNthCalledWith(2, 303, "ab");

      // An automated CPR reply arriving while the device-code banner is visible must not suppress auto-Enter.
      act(() => {
        onLoginEvent?.({
          type: "output",
          data: "! First copy your one-time code: AB12-CD34\r\nPress Enter to open https://github.com/login/device in your browser... ",
        });
      });
      const banner = await screen.findByRole("region", { name: "Device verification code" });
      emitTermData.current?.("\u001b[5;1R");
      await waitFor(() => expect(termWriteSpy).toHaveBeenCalledWith(303, "\u001b[5;1R"));

      await act(async () => {
        fireEvent.click(within(banner).getByRole("button", { name: "Copy Code & Open Browser" }));
      });
      await waitFor(() => expect(termWriteSpy).toHaveBeenCalledWith(303, "\r"));
    } finally {
      disableRemote();
      openSpy.mockRestore();
      termWriteSpy.mockRestore();
      provideEmbeddedTerminal(undefined);
    }
  });

  it("Cancel discards command edits without writing", async () => {
    const commands = new FakeCommands();
    commands.list = [
      claudeProvider("/saved/claude"),
      {
        ...claudeProvider("codex"),
        id: "codex",
        name: "Codex",
        defaultProgram: "codex",
        commandOverridden: false,
      },
    ];
    await openCommands(commands);
    fireEvent.change(field(), { target: { value: "/unsaved/claude" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: "Codex" }));
    fireEvent.change(field(), { target: { value: "/unsaved/codex" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(commands.saved).toEqual([]);
    act(() => openSettings(REGISTRY_PAGE));
    expect(await screen.findByRole("combobox", { name: "Executable" })).toHaveValue("/saved/claude");
    expect(apply()).toBeDisabled();
  });

  it.each(["clear", "Reset"])("%s stages automatic detection until Apply", async (action) => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("/saved/claude")];
    const section = await openCommands(commands);
    if (action === "clear") fireEvent.change(field(), { target: { value: "" } });
    else fireEvent.click(within(section).getByRole("button", { name: "Reset" }));
    expect(field()).toHaveValue("");
    expect(commands.saved).toEqual([]);
    expect(screen.getByRole("option", { name: /Claude Code Custom/ })).toBeInTheDocument();
    expect(apply()).toBeEnabled();
    await act(async () => fireEvent.click(apply()));
    expect(commands.saved).toEqual([["claude", null]]);
    expect(field()).toHaveValue("");
    expect(screen.queryByRole("option", { name: /Claude Code Custom/ })).toBeNull();
    expect(apply()).toBeDisabled();
  });

  it("page Reset discards edits and returning to the saved value clears the modified state", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("/saved/claude")];
    await openCommands(commands);
    fireEvent.change(field(), { target: { value: "/edited/claude" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Reset" })[0]!);
    expect(field()).toHaveValue("/saved/claude");
    expect(apply()).toBeDisabled();
    fireEvent.change(field(), { target: { value: "/edited/claude" } });
    fireEvent.change(field(), { target: { value: "/saved/claude" } });
    expect(apply()).toBeDisabled();
    expect(commands.saved).toEqual([]);
  });

  it.each([false, true])("keeps edits across page navigation and applies with Agents mounted=%s", async (mounted) => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    await openCommands(commands);
    const off = registerSettingsPage({ id: "other", title: "Other" });
    try {
      fireEvent.change(field(), { target: { value: "/custom/claude" } });
      act(() => selectPage("other"));
      expect(apply()).toBeEnabled();
      if (mounted) {
        act(() => selectPage(REGISTRY_PAGE));
        expect(await screen.findByRole("combobox", { name: "Executable" })).toHaveValue("/custom/claude");
      }
      await act(async () => fireEvent.click(apply()));
      act(() => selectPage(REGISTRY_PAGE));
      expect(await screen.findByRole("combobox", { name: "Executable" })).toHaveValue("/custom/claude");
      expect(screen.getByRole("option", { name: /Claude Code Custom/ })).toBeInTheDocument();
      expect(commands.saved).toEqual([["claude", "/custom/claude"]]);
      expect(apply()).toBeDisabled();
    } finally {
      off();
    }
  });

  it("retains a failed command for retry and shows only the applied badge", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    const set = vi.spyOn(commands, "set").mockRejectedValueOnce(new Error("Read-only configuration"));
    await openCommands(commands);
    fireEvent.change(field(), { target: { value: " /custom/claude " } });
    await act(async () => fireEvent.click(apply()));
    expect(screen.getByRole("status")).toHaveTextContent("Read-only configuration");
    expect(field()).toHaveValue(" /custom/claude ");
    expect(screen.queryByRole("option", { name: /Claude Code Custom/ })).toBeNull();
    expect(apply()).toBeEnabled();
    await act(async () => fireEvent.click(apply()));
    expect(set).toHaveBeenCalledTimes(2);
    expect(commands.saved).toEqual([["claude", "/custom/claude"]]);
    expect(field()).toHaveValue("/custom/claude");
    expect(screen.getByRole("option", { name: /Claude Code Custom/ })).toBeInTheDocument();
  });
  it.each(["Apply", "OK"])("lists built-ins and writes two independent edits on %s", async (button) => {
    const commands = new FakeCommands();
    commands.list = [
      claudeProvider("claude"),
      {
        ...claudeProvider("codex"),
        id: "codex",
        name: "Codex",
        defaultProgram: "codex",
        commandOverridden: false,
        args: ["app-server"],
        defaultArgs: ["app-server"],
        installed: false,
      },
    ];
    const changed = vi.fn();
    await openCommands(commands, changed);
    expect(screen.getByRole("option", { name: "Claude Code" })).toBeInTheDocument();
    const codex = screen.getByRole("option", { name: "Codex Not found" });
    fireEvent.change(field(), { target: { value: "/custom/claude" } });
    fireEvent.mouseDown(codex);
    expect(screen.getByText("codex app-server")).toBeInTheDocument();
    expect(field()).toHaveAttribute("placeholder", "Auto-detect (codex)");
    fireEvent.change(field(), { target: { value: "/custom/codex" } });
    expect(commands.saved).toEqual([]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: button })));
    expect(commands.saved).toEqual([
      ["claude", "/custom/claude"],
      ["codex", "/custom/codex"],
    ]);
    expect(changed).toHaveBeenCalledTimes(2);
    if (button === "Apply") expect(screen.getByRole("option", { name: "Codex Custom" })).toBeInTheDocument();
  });

  it.each(["packageRunner", "registry"] as const)("keeps %s built-ins visible and read-only", async (reason) => {
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("npx"),
        id: "claude-acp",
        name: "Claude Code (ACP)",
        defaultProgram: "npx",
        defaultArgs: ["-y", "adapter"],
        commandEditable: false,
        commandReadOnlyReason: reason,
        source: reason === "registry" ? { kind: "registry", version: "1", update: null } : { kind: "builtin" },
      },
    ];
    render(<AgentRegistryPage backend={new FakeBackend()} commandBackend={commands} />);
    expect(await screen.findByText("npx -y adapter")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Executable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Browse…" })).toBeNull();
    expect(
      screen.getByText(
        reason === "packageRunner" ? /runs through a package runner/ : /installed from the ACP Registry/,
      ),
    ).toBeInTheDocument();
    expect(commands.saved).toEqual([]);
  });

  describe("Claude Code account", () => {
    const signedIn = (email: string | null, organization: string | null = null) => ({
      signedIn: true,
      email,
      organization,
    });
    const claude = { ...claudeProvider("claude"), canSignIn: true };

    it.each([
      [signedIn("alice@example.com", "Example"), "Signed in as alice@example.com (Example)"],
      [signedIn("alice@example.com"), "Signed in as alice@example.com"],
      [signedIn(null), "Signed in"],
    ])("shows the account and offers to switch it: %o", async (status, text) => {
      const commands = new FakeCommands();
      commands.list = [claude];
      commands.claudeAuthStatus = vi.fn(async () => status);
      const panel = within(await openCommands(commands));
      expect(await panel.findByText(text)).toBeInTheDocument();
      expect(panel.getByRole("button", { name: "Switch account…" })).toBeEnabled();
      expect(panel.queryByRole("button", { name: "Sign In…" })).toBeNull();
    });

    it.each<[string, () => Promise<{ signedIn: boolean; email: null; organization: null } | null>]>([
      ["pending", () => new Promise(() => {})],
      ["unknown", async () => null],
      ["failed", async () => Promise.reject(new Error("no such command"))],
      ["signed out", async () => ({ signedIn: false, email: null, organization: null })],
    ])("keeps Sign In while the account is %s", async (_state, status) => {
      const commands = new FakeCommands();
      commands.list = [claude];
      commands.claudeAuthStatus = vi.fn(status);
      const panel = within(await openCommands(commands));
      await waitFor(() => expect(commands.claudeAuthStatus).toHaveBeenCalledWith("claude"));
      await act(async () => {});
      expect(panel.getByRole("button", { name: "Sign In…" })).toBeEnabled();
      expect(panel.queryByText(/Signed in|no such command/)).toBeNull();
    });

    it("asks a copy for its own account and leaves other agents alone", async () => {
      const commands = new FakeCommands();
      commands.list = [
        { ...claude, id: "claude-work", name: "Claude Work", base: "claude" },
        { ...claude, id: "codex", name: "Codex" },
      ];
      commands.claudeAuthStatus = vi.fn(async (id: string) => signedIn(`${id}@example.com`));
      await openCommands(commands, vi.fn(), "Claude Work");
      expect(await screen.findByText("Signed in as claude-work@example.com")).toBeInTheDocument();
      fireEvent.mouseDown(screen.getByRole("option", { name: (label) => label.startsWith("Codex") }));
      const codex = within(await screen.findByRole("region", { name: "Codex" }));
      expect(await codex.findByRole("button", { name: "Sign In…" })).toBeInTheDocument();
      expect(commands.claudeAuthStatus).not.toHaveBeenCalledWith("codex");
    });

    it("updates the account when sign-in completes", async () => {
      provideEmbeddedTerminal(async () => ({
        write: vi.fn(),
        clear: vi.fn(),
        focus: vi.fn(),
        fit: vi.fn(),
        dispose: vi.fn(),
      }));
      let onLoginEvent: ((e: AgentLoginEvent) => void) | null = null;
      try {
        const commands = new FakeCommands();
        commands.list = [claude];
        commands.loginSpawn = vi.fn(async (_id, _cols, _rows, cb) => {
          onLoginEvent = cb;
          return 101;
        });
        commands.claudeAuthStatus = vi
          .fn<NonNullable<CommandsBackend["claudeAuthStatus"]>>()
          .mockResolvedValueOnce(signedIn("alice@example.com"))
          .mockResolvedValue(signedIn("bob@example.com"));
        await openCommands(commands);
        fireEvent.click(await screen.findByRole("button", { name: "Switch account…" }));
        await waitFor(() => expect(commands.loginSpawn).toHaveBeenCalled());
        act(() => onLoginEvent?.({ type: "exited", code: 0 }));
        expect(await screen.findByText("Signed in as bob@example.com")).toBeInTheDocument();
        expect(commands.claudeAuthStatus).toHaveBeenCalledTimes(2);
      } finally {
        provideEmbeddedTerminal(undefined);
      }
    });
  });

  it("offers the installs found and names the one auto-detection uses", async () => {
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("claude"),
        canSignIn: true,
        env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-4" },
      },
    ];
    commands.executables = vi.fn(async () => ({
      installs: [
        { path: "/home/me/.local/bin/claude", version: "2.1.3", managed: false, auto: true },
        { path: "/opt/homebrew/bin/claude", version: "1.0.9", managed: false, auto: false },
      ],
      loginProgram: "/home/me/.local/bin/claude",
    }));
    const panel = within(await openCommands(commands));
    expect(
      await panel.findByText("Empty: uses /home/me/.local/bin/claude (2.1.3). Applies to new sessions."),
    ).toBeInTheDocument();
    const hint = panel.getByText(/Sign-in executable: \/home\/me\/\.local\/bin\/claude/);
    expect(hint).toHaveTextContent("Sign in here to use the configured environment.");
    expect(hint).not.toHaveTextContent("/home/me/.claude-4");
    expect(panel.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    const popup = await screen.findByRole("listbox", { name: "Executable" });
    expect(field()).toHaveAttribute("aria-controls", popup.id);
    const list = within(popup);
    expect(list.getByRole("option", { name: /Auto-detect \(claude\)/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(list.getByRole("option", { name: /\/opt\/homebrew\/bin\/claude/ }));
    expect(field()).toHaveValue("/opt/homebrew/bin/claude");
    expect(commands.saved).toEqual([]);
    await act(async () => fireEvent.click(apply()));
    expect(commands.saved).toEqual([["claude", "/opt/homebrew/bin/claude"]]);
  });

  it("stages a browsed executable", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    await openCommands(commands);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Browse…" })));
    expect(field()).toHaveValue("/chosen/agent");
    expect(commands.saved).toEqual([]);
    await act(async () => fireEvent.click(apply()));
    expect(commands.saved).toEqual([["claude", "/chosen/agent"]]);
  });
});

describe("the agent list", () => {
  let dispose = () => {};
  beforeEach(() => openSettings(REGISTRY_PAGE));
  afterEach(() => {
    closeSettings();
    dispose();
  });
  const open = async (commands: FakeCommands, backend = new FakeBackend(), regionName = "Claude Code") => {
    dispose = registerSettingsPage({
      id: REGISTRY_PAGE,
      title: "Agents",
      component: () => <RegistryPage backend={backend} commandBackend={commands} />,
    });
    render(
      <>
        <SettingsDialog />
        <MessagesHost />
      </>,
    );
    await screen.findByRole("region", { name: regionName });
    return backend;
  };
  const model = {
    id: "model",
    name: "Model",
    description: null,
    category: "model",
    current: "sonnet",
    values: [
      { value: "sonnet", name: "Sonnet", description: null },
      { value: "opus", name: "Opus", description: null },
    ],
    via: "option",
  } as AgentProvider["config"][number];

  it("lists registry agents beside the built-ins, updates one and removes it", async () => {
    const commands = new FakeCommands();
    commands.list = [
      claudeProvider("claude"),
      {
        ...claudeProvider("cline"),
        id: "cline",
        name: "Cline",
        commandEditable: false,
        commandReadOnlyReason: "registry",
        source: { kind: "registry", version: "3.0.70", update: "3.0.74" },
      },
    ];
    const backend = await open(commands);
    fireEvent.mouseDown(screen.getByRole("option", { name: "Cline Update" }));
    const details = await screen.findByRole("region", { name: "Cline" });
    expect(within(details).getByText("ACP Registry · 3.0.70")).toBeInTheDocument();
    fireEvent.click(within(details).getByRole("button", { name: "Update" }));
    expect(backend.installs).toEqual(["cline"]);
    await act(async () => backend.finish());
    fireEvent.click(within(screen.getByRole("region", { name: "Cline" })).getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Cline" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(backend.removed).toEqual(["cline"]));
  });

  it("lists every agent, installed first, and filters them", async () => {
    const commands = new FakeCommands();
    commands.list = [
      claudeProvider("claude"),
      {
        ...claudeProvider("codex"),
        id: "codex",
        name: "Codex",
        defaultProgram: "codex",
        commandOverridden: false,
        installed: false,
      },
    ];
    await open(commands);
    await waitFor(() => expect(screen.getByRole("option", { name: /^Amp/ })).toBeInTheDocument());
    const names = screen.getAllByRole("option").map((o) => o.textContent?.trim());
    expect(names).toEqual(["Claude Code", "Cline Update", "fast-agent", "Codex Not found", "Amp"]);
    expect(screen.getByText("Installed")).toBeInTheDocument();
    expect(screen.getByText("Available")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("option", { name: /^Amp/ }));
    const amp = screen.getByRole("region", { name: "Amp" });
    expect(within(amp).getByRole("button", { name: "Install" })).toBeEnabled();
    expect(within(amp).queryByRole("region", { name: "Launch" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Search agents" }), { target: { value: "codex" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent?.trim())).toEqual(["Codex Not found"]);
    expect(screen.queryByText("Installed")).toBeNull();
  });

  it("stages the settings new tasks start with", async () => {
    const commands = new FakeCommands();
    commands.list = [{ ...claudeProvider("claude"), config: [model] }];
    await open(commands);
    const select = screen.getByRole("button", { name: "Model" });
    expect(select).toHaveTextContent("Agent's default (Sonnet)");
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole("option", { name: "Opus" }));
    expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus");
  });

  it("stages a typed model as the default and keeps it selectable", async () => {
    const commands = new FakeCommands();
    commands.list = [{ ...claudeProvider("claude"), acceptsAnyModel: true, config: [model] }];
    await open(commands);
    const type = (id: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Model" }));
      const search = screen.getByPlaceholderText("Search or enter a model ID");
      fireEvent.change(search, { target: { value: id } });
      fireEvent.keyDown(search, { key: "Enter" });
    };
    type("  ");
    expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Agent's default (Sonnet)");
    type(" relay/glm-6 ");
    expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(/^relay\/glm-6$/);
    type("opus");
    expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus");
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(screen.getByRole("option", { name: "relay/glm-6" })).toBeInTheDocument();
  });

  it("shows Cursor per-model defaults, prunes stale choices on model switch, and fetches unknown models", async () => {
    const commands = new FakeCommands();
    const refreshModels = vi.fn().mockResolvedValue({
      provider: "cursor",
      config: [],
      thoughtLevels: {
        "gemini-4-neon": [
          {
            id: "context",
            name: "Context",
            description: null,
            category: "model_config",
            current: "300k",
            defaultValue: "300k",
            via: "option",
            values: [
              { value: "300k", name: "300K", description: null },
              { value: "1m", name: "1M", description: null },
            ],
          },
        ],
      },
      refreshing: false,
      refreshedAtMs: Date.now(),
      retryAtMs: null,
      error: null,
    });
    Object.assign(commands, { refreshModels });
    commands.list = [
      {
        ...claudeProvider("cursor"),
        id: "cursor",
        name: "Cursor",
        config: [
          {
            id: "model",
            name: "Model",
            description: null,
            category: "model",
            current: "grok-4.7",
            defaultValue: "grok-4.7",
            via: "option",
            values: [
              { value: "grok-4.7", name: "Grok 4.7", description: null },
              { value: "gemini-4-neon", name: "Gemini 4 Neon", description: null },
            ],
          },
          {
            id: "openidea.cursor.approval",
            name: "Approvals",
            description: null,
            category: "approval",
            current: "bypass",
            defaultValue: "ask",
            via: "option",
            values: [
              { value: "ask", name: "Ask for approval", description: null },
              { value: "bypass", name: "Bypass approvals", description: null },
            ],
          },
        ],
        thoughtLevels: {
          "grok-4.7": [
            {
              id: "context",
              name: "Context",
              description: null,
              category: "model_config",
              current: "256k",
              defaultValue: "256k",
              via: "option",
              values: [
                { value: "256k", name: "256K", description: null },
                { value: "500k", name: "500K", description: null },
              ],
            },
            {
              id: "fast",
              name: "Fast",
              description: null,
              category: "model_config",
              current: "true",
              defaultValue: "true",
              via: "option",
              values: [
                { value: "false", name: "Off", description: null },
                { value: "true", name: "Fast", description: null },
              ],
            },
          ],
        },
      },
    ];
    await open(commands, new FakeBackend(), "Cursor");
    // Policy-overridden defaults say "Default (...)" rather than claiming to be the agent's own default.
    expect(screen.getByRole("button", { name: "Approvals" })).toHaveTextContent("Default (Bypass approvals)");
    expect(screen.getByRole("button", { name: "Fast" })).toHaveTextContent("Default (Off)");
    expect(screen.getByRole("button", { name: "Context" })).toHaveTextContent("Agent's default (256K)");

    // Pick a Grok-only context value and Fast=On, then switch to Gemini 4 Neon.
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    fireEvent.click(await screen.findByRole("option", { name: "500K" }));
    expect(screen.getByRole("button", { name: "Context" })).toHaveTextContent("500K");

    // Switch to a model whose per-model options aren't cached yet: Settings fetches them lazily.
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Gemini 4 Neon" }));
    await waitFor(() => expect(refreshModels).toHaveBeenCalledWith("cursor", "gemini-4-neon"));
    // The stale Grok-only choice (`500k`) is surfaced clearly as unavailable until reset or changed.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Context" })).toHaveTextContent("500k (unavailable)"),
    );
    expect(screen.queryByRole("button", { name: "Fast" })).toBeNull();

    // Switching back to a known model (Grok 4.7) after picking a Gemini-only value (`1m`) prunes the stale choice.
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    fireEvent.click(await screen.findByRole("option", { name: "1M" }));
    expect(screen.getByRole("button", { name: "Context" })).toHaveTextContent("1M");
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Grok 4.7" }));
    expect(screen.getByRole("button", { name: "Context" })).toHaveTextContent("Agent's default (256K)");
  });

  it("checks Qoder CN in a fresh project and follows model discovery through manual refresh", async () => {
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("qoderclicn"),
        id: "qodercn",
        name: "Qoder CN",
        canSignIn: true,
        canCheckCliUpdate: false,
        loginHint: "Run `qoderclicn login` in a terminal.",
      },
    ];
    const cli = { installs: [], loginProgram: "qoderclicn", signedIn: true };
    commands.executables = vi.fn(async () => cli);
    const catalog = {
      provider: "qodercn",
      config: [model],
      thoughtLevels: { sonnet: [], opus: [] },
      refreshing: false,
      refreshedAtMs: 1,
      retryAtMs: null,
      error: null,
    };
    const refreshModels = vi
      .fn()
      .mockResolvedValueOnce({ ...catalog, config: [], refreshing: true, refreshedAtMs: null })
      .mockResolvedValueOnce(catalog)
      .mockResolvedValue({ ...catalog, config: [{ ...model, current: "opus" }] });
    commands.refreshModels = refreshModels;
    await open(commands, new FakeBackend(), "Qoder CN");
    expect(await screen.findByText("Signed in")).toBeInTheDocument();
    const refresh = screen.getByRole("button", { name: "Refresh sign-in status and models" });
    expect(refresh).toBeDisabled();
    const picker = await screen.findByRole("button", { name: "Model" }, { timeout: 3000 });
    expect(picker).toHaveTextContent("Sonnet");
    expect(refreshModels).not.toHaveBeenCalledWith("qodercn", null, true);
    fireEvent.click(refresh);
    expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Opus");
    expect(refreshModels).toHaveBeenCalledWith("qodercn", null, true);
    expect(commands.executables).toHaveBeenCalledTimes(2);
    cli.signedIn = false;
    fireEvent.click(refresh);
    expect(await screen.findByText("Not signed in")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();
    expect(refreshModels).toHaveBeenCalledTimes(3);
  });

  it("keeps an unknown Qoder sign-in distinct from a model discovery failure", async () => {
    const commands = new FakeCommands();
    commands.list = [
      {
        ...claudeProvider("qoderclicn"),
        id: "work",
        base: "qodercn",
        name: "Work",
        canSignIn: true,
        canCheckCliUpdate: false,
      },
    ];
    commands.executables = vi.fn(async () => ({ installs: [], loginProgram: "qoderclicn" }));
    commands.refreshModels = vi.fn().mockRejectedValue(new Error("Discovery timed out"));
    await open(commands, new FakeBackend(), "Work");
    expect(await screen.findByText("Sign-in status unknown")).toBeInTheDocument();
    expect(await screen.findByText("Discovery timed out")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh sign-in status and models" })).toBeEnabled();
    expect(screen.queryByText("Not signed in")).toBeNull();
  });

  it("says when an agent's settings aren't known yet", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude")];
    await open(commands);
    expect(screen.getByText(/after its first session/)).toBeInTheDocument();
  });
});

describe("custom agents", () => {
  let dispose = () => {};
  beforeEach(() => openSettings(REGISTRY_PAGE));
  afterEach(() => {
    closeSettings();
    dispose();
  });

  const customProvider = (): AgentProvider => ({
    ...claudeProvider("/opt/mine"),
    id: "mine",
    name: "Mine",
    args: ["acp"],
    defaultProgram: null,
    defaultArgs: [],
    loginHint: null,
    commandEditable: false,
    commandReadOnlyReason: "customAgent",
    source: { kind: "custom" },
  });

  const openList = (commands: FakeCommands, backend = new FakeBackend()) => {
    dispose = registerSettingsPage({
      id: REGISTRY_PAGE,
      title: "Agents",
      group: "Tools",
      component: () => <RegistryPage backend={backend} commandBackend={commands} />,
    });
    render(
      <>
        <SettingsDialog />
        <MessagesHost />
      </>,
    );
  };

  it("adds a custom agent through the modal, suggesting the id", async () => {
    const commands = new FakeCommands();
    openList(commands);
    await waitFor(() => expect(commands.providers).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add Custom Agent…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Custom Agent" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "My Agent" } });
    expect(within(dialog).getByRole("textbox", { name: "ID" })).toHaveValue("my-agent");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Command" }), {
      target: { value: "/opt/mine" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(commands.saveCustom).toHaveBeenCalledWith({
        id: "my-agent",
        name: "My Agent",
        command: "/opt/mine",
        args: [],
        env: {},
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add Custom Agent" })).toBeNull());
    expect(commands.providers.mock.calls.length).toBeGreaterThan(1);
  });

  it("saves custom agent environment variables edited as a name/value list", async () => {
    const commands = new FakeCommands();
    openList(commands);
    await waitFor(() => expect(commands.providers).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add Custom Agent…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Custom Agent" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "My Agent" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Command" }), {
      target: { value: "/opt/mine" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit Environment Variables" }));
    const envDialog = await screen.findByRole("dialog", { name: "Environment Variables" });
    expect(within(envDialog).queryByRole("checkbox", { name: "Include system environment variables" })).toBeNull();
    fireEvent.click(within(envDialog).getByRole("button", { name: "Add" }));
    fireEvent.change(within(envDialog).getByRole("textbox", { name: "Variable 1 name" }), {
      target: { value: "NOTE" },
    });
    fireEvent.change(within(envDialog).getByRole("textbox", { name: "Variable 1 value" }), {
      target: { value: ` a;b "c" ` },
    });
    fireEvent.click(within(envDialog).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Environment Variables" })).toBeNull());
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(commands.saveCustom).toHaveBeenCalledWith({
        id: "my-agent",
        name: "My Agent",
        command: "/opt/mine",
        args: [],
        env: { NOTE: ` a;b "c" ` },
      }),
    );
  });

  it("adds a custom agent with its icon files", async () => {
    const commands = new FakeCommands();
    openList(commands);
    await waitFor(() => expect(commands.providers).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Add Custom Agent…" }));
    const dialog = await screen.findByRole("dialog", { name: "Add Custom Agent" });
    const field = (name: string) => within(dialog).getByRole("textbox", { name });
    fireEvent.change(field("Name"), { target: { value: "Mine" } });
    fireEvent.change(field("Command"), { target: { value: "/opt/mine" } });
    fireEvent.click(within(field("Icon").parentElement!.parentElement!).getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(field("Icon")).toHaveValue("/icons/mine.svg"));
    fireEvent.change(field("Icon in dark themes"), { target: { value: " /icons/dark.png " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(commands.saveCustom).toHaveBeenCalledWith(
        expect.objectContaining({ id: "mine", icon: "/icons/mine.svg", iconDark: "/icons/dark.png" }),
      ),
    );
  });

  it("chooses and clears the icons of a custom agent, and shows them", async () => {
    const commands = new FakeCommands();
    commands.list = [customProvider()];
    openList(commands);
    await waitFor(() => expect(row("Mine")).toBeInTheDocument());
    const field = (name: string) => within(row("Mine")).getByRole("textbox", { name });
    const button = (name: string, action: string) =>
      within(field(name).parentElement!.parentElement!).queryByRole("button", { name: action });
    const apply = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    const images = () =>
      [...row("Mine").querySelectorAll("header img")].map((img) => atob(img.getAttribute("src")!.split(",")[1]!));

    expect(button("Icon", "Clear")).toBeNull();
    fireEvent.click(button("Icon", "Browse…")!);
    await waitFor(() => expect(field("Icon")).toHaveValue("/icons/mine.svg"));
    fireEvent.change(field("Icon in dark themes"), { target: { value: "/icons/dark.png" } });
    expect(commands.savedIcons).toEqual([]);
    // Both are applied at once; neither overwrites the other.
    await apply();
    expect(commands.savedIcons).toEqual([
      ["mine", false, "/icons/mine.svg"],
      ["mine", true, "/icons/dark.png"],
    ]);
    await waitFor(() => expect(images()).toEqual(["/icons/mine.svg", "/icons/dark.png"]));

    fireEvent.click(button("Icon in dark themes", "Clear")!);
    await apply();
    expect(commands.savedIcons.at(-1)).toEqual(["mine", true, null]);
    await waitFor(() => expect(images()).toEqual(["/icons/mine.svg"]));
  });

  it("shows the registry's icon for an agent without a bundled logo, installed or not", async () => {
    const iconUrl = "https://cdn.example.com/new.svg";
    const backend = new FakeBackend();
    backend.registry = {
      agents: [agent({ id: "new-agent", name: "New", iconUrl }), agent({ id: "cline", name: "Cline", iconUrl })],
      warning: null,
    };
    const commands = new FakeCommands();
    const icon = { file: null, fileDark: null, url: null, urlDark: null, registryUrl: iconUrl };
    commands.list = [{ ...customProvider(), source: { kind: "registry", version: "1.0.0", update: null }, icon }];
    openList(commands, backend);
    await waitFor(() => expect(item("New")).toBeInTheDocument());
    expect(item("New").querySelector("img")).toHaveAttribute("src", iconUrl);
    expect(item("Mine").querySelector("img")).toHaveAttribute("src", iconUrl);
    expect(item("Cline").querySelector("img")).toBeNull();
  });

  it("offers no icon setting for built-in agents or on a host that cannot save it", async () => {
    const commands = new FakeCommands();
    commands.list = [claudeProvider("claude"), customProvider()];
    usePairedHost.setState({ host: true, commands: ["agent_providers"] }, true);
    try {
      openList(commands);
      await waitFor(() => expect(row("Claude Code")).toBeInTheDocument());
      expect(within(row("Claude Code")).queryByRole("textbox", { name: "Icon" })).toBeNull();
      fireEvent.click(item("Mine"));
      expect(within(row("Mine")).queryByRole("textbox", { name: "Icon" })).toBeNull();
    } finally {
      usePairedHost.setState(null, true);
    }
  });

  it("removes a custom agent after asking", async () => {
    const commands = new FakeCommands();
    commands.list = [customProvider()];
    openList(commands);
    await waitFor(() => expect(row("Mine")).toBeInTheDocument());
    fireEvent.click(within(row("Mine")).getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Mine" });
    expect(dialog).toHaveTextContent("Remove Mine and delete its agent file?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(commands.removeCustom).toHaveBeenCalledWith("mine"));
    expect(commands.providers.mock.calls.length).toBeGreaterThan(1);
  });

  it("imports acp.json and reports saved and skipped entries", async () => {
    const commands = new FakeCommands();
    commands.pickAcpJson.mockResolvedValueOnce('{"agent_servers": {}}');
    commands.importAcp.mockResolvedValueOnce([
      { name: "My Agent", id: "my-agent", saved: true, reason: "" },
      { name: "Taken", id: "taken", saved: false, reason: "there is already a custom agent 'taken'" },
    ]);
    openList(commands);
    await waitFor(() => expect(commands.providers).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Import acp.json" }));
    await screen.findByText(
      "Imported My Agent from acp.json. Skipped Taken (there is already a custom agent 'taken').",
    );
    expect(commands.importAcp).toHaveBeenCalledTimes(1);
  });

  describe("copies of a built-in agent", () => {
    const claude = (): AgentProvider => ({ ...claudeProvider("claude"), canDuplicate: true });
    const copy = (partial: Partial<AgentProvider> = {}): AgentProvider => ({
      ...claudeProvider("claude"),
      id: "claude-work",
      name: "Claude Work",
      base: "claude",
      defaultProgram: null,
      defaultArgs: [],
      commandOverridden: false,
      commandEditable: false,
      commandReadOnlyReason: "customAgent",
      canSignIn: true,
      canCheckCliUpdate: false,
      env: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" },
      source: { kind: "custom" },
      ...partial,
    });
    const duplicate = async () => {
      await waitFor(() => expect(row("Claude Code")).toBeInTheDocument());
      fireEvent.click(within(row("Claude Code")).getByRole("button", { name: "Duplicate…" }));
      return screen.findByRole("dialog", { name: "Duplicate Claude Code" });
    };
    const logo = (id: string) => {
      const expected = document.createElement("div");
      expected.innerHTML = iconMarkup(id)!;
      return expected.querySelector("svg")?.innerHTML;
    };

    it("offers Duplicate… only on agents that can be duplicated", async () => {
      const commands = new FakeCommands();
      commands.list = [
        claude(),
        { ...claudeProvider("gemini"), id: "gemini", name: "Gemini CLI", defaultProgram: "gemini" },
        customProvider(),
        copy(),
      ];
      openList(commands);
      await waitFor(() => expect(row("Claude Code")).toBeInTheDocument());
      expect(within(row("Claude Code")).getByRole("button", { name: "Duplicate…" })).toBeEnabled();
      for (const name of ["Gemini CLI", "Mine", "Claude Work"])
        expect(within(row(name)).queryByRole("button", { name: "Duplicate…" })).toBeNull();
    });

    it("suggests a free name and id, and follows the name until the id is edited", async () => {
      const commands = new FakeCommands();
      commands.list = [claude(), copy({ id: "claude-code-2", name: "Claude Code 2" })];
      openList(commands);
      const dialog = await duplicate();
      const name = within(dialog).getByRole("textbox", { name: "Name" });
      const id = within(dialog).getByRole("textbox", { name: "ID" });
      expect(name).toHaveValue("Claude Code 3");
      expect(id).toHaveValue("claude-code-3");
      expect(name).toHaveFocus();
      expect(within(dialog).queryByRole("textbox", { name: "Command" })).toBeNull();
      expect(within(dialog).queryByRole("textbox", { name: "Arguments" })).toBeNull();
      expect(dialog).toHaveTextContent("Set CLAUDE_CONFIG_DIR to give this copy its own configuration and sign-in.");
      expect(dialog).toHaveTextContent("Paths must be absolute: ~ is not expanded.");
      fireEvent.change(name, { target: { value: "Claude Work" } });
      expect(id).toHaveValue("claude-work");
      fireEvent.change(id, { target: { value: "work" } });
      fireEvent.change(name, { target: { value: "Claude at Work" } });
      expect(id).toHaveValue("work");
      fireEvent.change(id, { target: { value: "" } });
      expect(within(dialog).getByRole("button", { name: "Duplicate" })).toBeDisabled();
    });

    it("keeps the environment hint generic for an agent without a known configuration variable", async () => {
      const commands = new FakeCommands();
      commands.list = [{ ...claudeProvider("gemini"), id: "gemini", name: "Gemini CLI", canDuplicate: true }];
      openList(commands);
      await waitFor(() => expect(row("Gemini CLI")).toBeInTheDocument());
      fireEvent.click(within(row("Gemini CLI")).getByRole("button", { name: "Duplicate…" }));
      const dialog = await screen.findByRole("dialog", { name: "Duplicate Gemini CLI" });
      expect(dialog).toHaveTextContent(
        "Variables this copy starts with, such as its own configuration directory. Paths must be absolute: ~ is not expanded.",
      );
    });

    it("saves the copy with its base and no command, then selects it", async () => {
      const onChanged = vi.fn();
      const commands = new FakeCommands();
      commands.list = [claude()];
      commands.saveCustom.mockImplementation(async () => {
        commands.list = [...commands.list, copy()];
      });
      const backend = new FakeBackend();
      dispose = registerSettingsPage({
        id: REGISTRY_PAGE,
        title: "Agents",
        group: "Tools",
        component: () => <RegistryPage backend={backend} commandBackend={commands} onChanged={onChanged} />,
      });
      render(<SettingsDialog />);
      const dialog = await duplicate();
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Claude Work" } });
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Environment variables" }), {
        target: { value: "CLAUDE_CONFIG_DIR=/Users/me/.claude-work" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      await waitFor(() =>
        expect(commands.saveCustom).toHaveBeenCalledWith({
          id: "claude-work",
          name: "Claude Work",
          command: "",
          base: "claude",
          env: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" },
        }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Duplicate Claude Code" })).toBeNull());
      expect(await screen.findByRole("region", { name: "Claude Work" })).toBeInTheDocument();
      expect(item("Claude Work")).toHaveAttribute("aria-selected", "true");
      await waitFor(() => expect(screen.getByRole("listbox", { name: "Agents" })).toHaveFocus());
      expect(onChanged).toHaveBeenCalled();
    });

    it("saves a copy's environment variables edited as a name/value list", async () => {
      const commands = new FakeCommands();
      commands.list = [claude()];
      commands.saveCustom.mockImplementation(async () => {
        commands.list = [...commands.list, copy()];
      });
      openList(commands);
      const dialog = await duplicate();
      fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Claude Work" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Edit Environment Variables" }));
      const envDialog = await screen.findByRole("dialog", { name: "Environment Variables" });
      expect(within(envDialog).queryByRole("checkbox", { name: "Include system environment variables" })).toBeNull();
      fireEvent.click(within(envDialog).getByRole("button", { name: "Add" }));
      fireEvent.change(within(envDialog).getByRole("textbox", { name: "Variable 1 name" }), {
        target: { value: "NOTE" },
      });
      fireEvent.change(within(envDialog).getByRole("textbox", { name: "Variable 1 value" }), {
        target: { value: ` a;b "c" ` },
      });
      fireEvent.click(within(envDialog).getByRole("button", { name: "OK" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Environment Variables" })).toBeNull());
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      await waitFor(() =>
        expect(commands.saveCustom).toHaveBeenCalledWith({
          id: "claude-work",
          name: "Claude Work",
          command: "",
          base: "claude",
          env: { NOTE: ` a;b "c" ` },
        }),
      );
    });

    it("shows why the copy cannot be saved and keeps the dialog open", async () => {
      const commands = new FakeCommands();
      commands.list = [claude()];
      commands.saveCustom.mockRejectedValueOnce(new Error("there is already an agent 'claude-code-2'"));
      openList(commands);
      const dialog = await duplicate();
      const env = within(dialog).getByRole("textbox", { name: "Environment variables" });
      fireEvent.change(env, { target: { value: "BROKEN" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("Expected NAME=value: BROKEN");
      expect(commands.saveCustom).not.toHaveBeenCalled();
      fireEvent.change(env, { target: { value: "" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      await waitFor(() =>
        expect(within(dialog).getByRole("alert")).toHaveTextContent("there is already an agent 'claude-code-2'"),
      );
      expect(screen.getByRole("dialog", { name: "Duplicate Claude Code" })).toBeInTheDocument();
    });

    it("names the copy's base, edits its environment, signs it in and removes it", async () => {
      const commands = new FakeCommands();
      commands.list = [claude(), copy()];
      openList(commands);
      await waitFor(() => expect(row("Claude Work")).toBeInTheDocument());
      const page = row("Claude Work");
      expect(within(page).getByText("Based on Claude Code · Agent file")).toBeInTheDocument();
      expect(within(page).getByText("Runs the same command as Claude Code.")).toBeInTheDocument();
      const launch = within(page).getByRole("region", { name: "Launch" });
      expect(within(launch).getByText("claude", { selector: "code" })).toBeInTheDocument();
      expect(within(page).getByRole("button", { name: "Sign In…" })).toBeEnabled();
      const env = within(page).getByRole("textbox", { name: "Environment variables" });
      expect(env).toHaveValue("CLAUDE_CONFIG_DIR=/Users/me/.claude-work");
      fireEvent.change(env, { target: { value: "CLAUDE_CONFIG_DIR=/Users/me/.claude-other" } });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
      expect(commands.savedEnv).toEqual([["claude-work", { CLAUDE_CONFIG_DIR: "/Users/me/.claude-other" }]]);
      fireEvent.click(within(row("Claude Work")).getByRole("button", { name: "Remove" }));
      const confirm = await screen.findByRole("dialog", { name: "Remove Claude Work" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(commands.removeCustom).toHaveBeenCalledWith("claude-work"));
    });

    it("shows a copy with the logo of the agent it copies", async () => {
      const commands = new FakeCommands();
      commands.list = [claude(), copy(), customProvider()];
      openList(commands);
      await waitFor(() => expect(row("Claude Work")).toBeInTheDocument());
      expect(item("Claude Work").querySelector("svg")?.innerHTML).toBe(logo("agent-claude"));
      expect(row("Claude Work").querySelector("header svg")?.innerHTML).toBe(logo("agent-claude"));
      expect(item("Mine").querySelector("svg")?.innerHTML).toBe(logo("toolwindow-agents"));
    });
  });
});
