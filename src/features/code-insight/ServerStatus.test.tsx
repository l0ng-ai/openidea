import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { ServerStatus } from "./ServerStatus";
import { useServers, type ServerEntry } from "./servers";
import { useToolUpdates } from "@/workbench/contributions";

const ISSUE_49 =
  "jdtls needs JDK 25 or newer to run (found JDK 8, 17, 21). Download JDK 25, or pick an installed one in Settings › Languages & Frameworks › Java › Language Server › JDK (it restarts automatically); the project can still target an older Java version.";

const server = (status: ServerEntry["status"], message: string | null): ServerEntry =>
  ({ id: 1, name: "jdtls", status, message, languages: ["Java"], root: null }) as unknown as ServerEntry;

afterEach(() => {
  useServers.setState({ servers: new Map() });
  useToolUpdates.setState({ latest: {} });
});

describe("Language server status popup", () => {
  it("marks a server with a newer version and updates it from its row (#7365)", () => {
    const install = vi.fn();
    const off = registerAction({ id: "tools.install", title: "Install", run: ({ arg }) => install(arg) });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    useToolUpdates.setState({ latest: { jdtls: "1.64.0" } });
    render(<ServerStatus />);
    expect(screen.getByLabelText("Language server updates are available")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Update jdtls" }));
    expect(install).toHaveBeenCalledWith("jdtls");
    off();
  });

  it("shows no update mark without one", () => {
    const off = registerAction({ id: "tools.install", title: "Install", run: () => {} });
    useServers.setState({ servers: new Map([[1 as never, server("ready", null)]]) });
    render(<ServerStatus />);
    expect(screen.queryByLabelText("Language server updates are available")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Language servers/ }));
    expect(screen.queryByRole("button", { name: "Update jdtls" })).toBeNull();
    off();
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
});
