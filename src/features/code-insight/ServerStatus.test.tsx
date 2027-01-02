import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { useEditorRegistry } from "@/editor/api";
import { useProject } from "@/platform/project";
import { ServerStatus } from "./ServerStatus";
import { useServers, type ServerEntry } from "./servers";
import { useToolInstalls, useToolUpdates } from "@/workbench/contributions";

const fileIconName = vi.hoisted(() => vi.fn(() => "file-json"));
vi.mock("@/ui", async (original) => {
  const ui = await original<typeof import("@/ui")>();
  return { ...ui, fileIconName };
});

const documentServers = vi.hoisted(() => vi.fn(async (_doc: number) => ({ status: "ok", data: [1] })));
vi.mock("@/platform/ipc", async (original) => {
  const ipc = await original<typeof import("@/platform/ipc")>();
  return { ...ipc, isTauri: () => true, commands: { ...ipc.commands, lspDocumentServers: documentServers } };
});

const ISSUE_49 =
  "jdtls needs JDK 25 or newer to run (found JDK 8, 17, 21). Download JDK 25, or pick an installed one in Settings › Languages & Frameworks › Java › Language Server › JDK (it restarts automatically); the project can still target an older Java version.";

const server = (status: ServerEntry["status"], message: string | null): ServerEntry =>
  ({ id: 1, name: "jdtls", status, message, languages: ["Java"], root: null }) as unknown as ServerEntry;

afterEach(() => {
  fileIconName.mockClear();
  useServers.setState({ servers: new Map() });
  useToolUpdates.setState({ latest: {}, canInstall: {} });
  useToolInstalls.setState({ installing: {} });
  useEditorRegistry.setState({ active: null });
  useProject.setState({ project: null });
});

describe("Language server status popup", () => {
  it("puts attached servers first and keeps the status widget compact across editor switches", async () => {
    useProject.setState({ project: { root: "/work" } as never });
    const file = (doc: number, path: string) => ({ ctx: { doc, path, language: "java" } }) as never;
    useEditorRegistry.setState({ active: file(10, "/work/First.java") });
    useServers.setState({
      servers: new Map([
        [1 as never, server("ready", null)],
        [2 as never, { ...server("crashed", null), id: 2 as never, name: "java-analyzer" }],
      ]),
    });
    documentServers.mockImplementation(async (doc) => ({ status: "ok", data: [doc === 10 ? 1 : 2] }));
    render(<ServerStatus />);

    const button = await screen.findByRole("button", { name: "Language servers: jdtls" });
    expect(button).toHaveTextContent(/^$/);
    fireEvent.click(button);
    expect(within(screen.getByRole("region", { name: "Running on Current File" })).getByText("jdtls")).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Running on Other Files" })).getByText("java-analyzer"),
    ).toBeVisible();

    act(() => useEditorRegistry.setState({ active: file(11, "/work/Second.java") }));
    expect(await screen.findByRole("button", { name: "Language servers: java-analyzer" })).toBeVisible();
    expect(
      within(screen.getByRole("region", { name: "Running on Current File" })).getByText("java-analyzer"),
    ).toBeVisible();

    act(() => useEditorRegistry.setState({ active: null }));
    expect(screen.getByRole("button", { name: "Language servers" })).toHaveTextContent(/^$/);
    expect(
      within(screen.getByRole("region", { name: "Running on Current File" })).getByText("No language servers"),
    ).toBeVisible();
  });

  it("shows one file icon with the status dot when several servers serve the file (#8234)", async () => {
    useProject.setState({ project: { root: "/work" } as never });
    useEditorRegistry.setState({ active: { ctx: { doc: 10, path: "/work/main.py", language: "python" } } as never });
    useServers.setState({
      servers: new Map(
        (["pyright", "ruff", "ty"] as const).map((name, i) => [
          (i + 1) as never,
          { ...server("ready", null), id: (i + 1) as never, name, languages: ["Python"] },
        ]),
      ),
    });
    documentServers.mockImplementation(async () => ({ status: "ok", data: [1, 2, 3] }));
    render(<ServerStatus />);

    const button = await screen.findByRole("button", { name: "Language servers: pyright +2" });
    const icons = button.querySelectorAll("svg");
    expect(icons).toHaveLength(1);
    expect(icons[0]!.parentElement?.lastElementChild?.className).toMatch(/indicator/);
    expect(button).toHaveTextContent(/^$/);
  });

  it("marks a server with a newer version and updates it from its row (#7365)", () => {
    const install = vi.fn();
    const off = registerAction({ id: "tools.install", title: "Install", run: ({ arg }) => install(arg) });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    useToolUpdates.setState({ latest: { jdtls: "1.64.0" } });
    render(<ServerStatus />);
    const button = screen.getByRole("button", { name: "Language servers. Language server updates are available" });
    expect(button).toHaveAttribute("data-tooltip", "Language server updates are available");
    expect(button.querySelectorAll("svg")).toHaveLength(2);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Update jdtls" }));
    expect(install).toHaveBeenCalledWith("jdtls");
    off();
  });

  it("shows the install's progress in place of Install, and stays open", () => {
    const install = vi.fn();
    const off = registerAction({ id: "tools.install", title: "Install", run: ({ arg }) => install(arg) });
    useServers.setState({
      servers: new Map([[1 as never, server("missing", "brew install jdtls")]]),
    });
    useToolUpdates.setState({ canInstall: { jdtls: true } });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /^Language servers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Install jdtls" }));
    expect(install).toHaveBeenCalledWith("jdtls");

    act(() => useToolInstalls.setState({ installing: { jdtls: { fraction: 0.4, message: "Downloading jdtls" } } }));
    expect(screen.getByText("Installing…")).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "Installing jdtls" })).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("Downloading jdtls")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Install jdtls" })).toBeNull();
    expect(screen.queryByText("brew install jdtls")).toBeNull();

    act(() => useToolInstalls.setState({ installing: {} }));
    expect(screen.getByRole("button", { name: "Install jdtls" })).toBeVisible();
    off();
  });

  it("shows no update mark without one", () => {
    const off = registerAction({ id: "tools.install", title: "Install", run: () => {} });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    render(<ServerStatus />);
    const button = screen.getByRole("button", { name: "Language servers" });
    expect(button).toHaveAttribute("data-tooltip", "Language servers");
    expect(button.querySelectorAll("svg")).toHaveLength(1);
    fireEvent.click(button);
    expect(screen.queryByRole("button", { name: "Update jdtls" })).toBeNull();
    off();
  });

  it("resolves the served file's icon from its basename and path, so plugin icons apply", async () => {
    useProject.setState({ project: { root: "/work" } as never });
    useEditorRegistry.setState({
      active: { ctx: { doc: 10, path: "/work/module.yaml", language: "yaml" } } as never,
    });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    documentServers.mockImplementation(async () => ({ status: "ok", data: [1] }));
    render(<ServerStatus />);
    await screen.findByRole("button", { name: "Language servers: jdtls" });
    // The whole path as the file name, or a missing path, would never match a plugin's
    // file-icon patterns (e.g. Amper's module.yaml brand icon).
    expect(fileIconName).toHaveBeenCalledWith("module.yaml", "/work/module.yaml");
  });

  it("offers Download JDK N when jdtls can't start for want of a JDK", () => {
    const run = vi.fn();
    const off = registerAction({ id: "java.downloadJdk", title: "Download JDK…", run: ({ arg }) => run(arg) });
    useServers.setState({ servers: new Map([[1 as never, server("misconfigured", ISSUE_49)]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Download JDK 25" }));
    expect(run).toHaveBeenCalledWith({ version: 25, languageServer: true });
    off();
  });

  it("opens a server's settings from its row", () => {
    const run = vi.fn();
    const off = registerAction({ id: "tools.languageServers", title: "Language Servers…", run: ({ arg }) => run(arg) });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Configure jdtls…" }));
    expect(run).toHaveBeenCalledWith("jdtls");
    expect(screen.queryByRole("button", { name: "Configure jdtls…" })).toBeNull();
    off();
  });

  it("keeps Restart for other failures", () => {
    useServers.setState({ servers: new Map([[1 as never, server("crashed", "exit code 1")]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.queryByRole("button", { name: /Download JDK/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Restart jdtls" })).toBeInTheDocument();
  });

  it("checks again for a missing server installed outside the IDE", () => {
    useServers.setState({ servers: new Map([[1 as never, server("missing", "brew install marksman")]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.getByRole("button", { name: "Check for jdtls again" })).toBeEnabled();
  });

  it("restarts a server that is still starting (an import can take minutes)", () => {
    useServers.setState({ servers: new Map([[1 as never, server("starting", null)]]) });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.getByRole("button", { name: "Restart jdtls" })).toBeEnabled();
  });

  it("offers Stop only for a server that is up or starting", () => {
    for (const [status, stoppable] of [
      ["ready", true],
      ["busy", true],
      ["starting", true],
      ["stopped", false],
      ["crashed", false],
      ["missing", false],
    ] as const) {
      useServers.setState({ servers: new Map([[1 as never, server(status, null)]]) });
      const { unmount } = render(<ServerStatus />);
      fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
      expect(!!screen.queryByRole("button", { name: "Stop jdtls" }), status).toBe(stoppable);
      unmount();
    }
  });

  it("hides Install for missing servers that cannot be auto-installed (#10989)", () => {
    const install = vi.fn();
    const offInstall = registerAction({ id: "tools.install", title: "Install", run: ({ arg }) => install(arg) });
    const offConfigure = registerAction({ id: "tools.languageServers", title: "Language Servers…", run: () => {} });
    useServers.setState({
      servers: new Map([
        [
          1 as never,
          {
            ...server("missing", "Install PowerShell 7 and set PSES_BUNDLE_PATH"),
            id: 1 as never,
            name: "powershell-editor-services",
            languages: ["PowerShell"],
          },
        ],
        [
          2 as never,
          {
            ...server("missing", null),
            id: 2 as never,
            name: "rust-analyzer",
            languages: ["Rust"],
          },
        ],
      ]),
    });
    useToolUpdates.setState({
      canInstall: { "powershell-editor-services": false, "rust-analyzer": true },
    });
    render(<ServerStatus />);
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.queryByRole("button", { name: "Install powershell-editor-services" })).toBeNull();
    expect(screen.getByRole("button", { name: "Configure powershell-editor-services…" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Check for powershell-editor-services again" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Install rust-analyzer" }));
    expect(install).toHaveBeenCalledWith("rust-analyzer");
    offInstall();
    offConfigure();
  });
});
