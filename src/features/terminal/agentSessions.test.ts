import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSession, TerminalAgent } from "@/bindings";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { terminalAgentService } from "./agentSessions";

const mocks = vi.hoisted(() => ({
  agents: vi.fn(),
  show: vi.fn(),
  selectTab: vi.fn(),
  openInput: vi.fn(),
  tabs: [] as unknown[],
  openTabs: [] as unknown[],
  sessions: new Map<string, unknown>(),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: (v: unknown) => v,
  commands: { termAgents: mocks.agents },
}));
vi.mock("./loader", () => ({
  terminalRuntime: () => ({
    useTerminals: { getState: () => ({ tabs: mocks.tabs, sessions: {} }) },
    getSession: (key: string) => mocks.sessions.get(key),
    cliSession: (key: string) => mocks.sessions.get(key),
    selectTab: mocks.selectTab,
    tabTitle: (tab: { name: string }) => tab.name,
  }),
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput: mocks.openInput }),
  maybeEditorService: () => ({ openTabs: () => mocks.openTabs }),
  toolWindowService: () => ({ show: mocks.show }),
}));

function session(key: string, terminalId: number, more: { desktopPty?: boolean; bracketed?: boolean } = {}) {
  const s = {
    key,
    terminalId,
    desktopPty: more.desktopPty ?? false,
    state: { status: "running" },
    term: { modes: { bracketedPasteMode: more.bracketed ?? true } },
    send: vi.fn(),
    focus: vi.fn(),
  };
  mocks.sessions.set(key, s);
  return s;
}
const tab = (key: string, name: string) => ({ id: `tab-${key}`, name, session: key, group: "g" });
const agent = (id: number, name = "claude"): TerminalAgent => ({ id, agent: name, cwd: "/w/app" });
const list = async () => (await terminalAgentService.list())!;

beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  useRemote.setState({ session: null });
});
afterEach(() => {
  vi.clearAllMocks();
  mocks.agents.mockReset();
  mocks.tabs = [];
  mocks.openTabs = [];
  mocks.sessions.clear();
});

describe("agents in terminal tabs", () => {
  it("lists the tabs running one, in the tool window and the editor, and no plain shell", async () => {
    session("s1", 1);
    session("s2", 2);
    session("cli:1", 3);
    mocks.tabs = [tab("s1", "Local"), tab("s2", "Local (2)")];
    mocks.openTabs = [{ input: { kind: "cli", key: "cli:1", data: { name: "Agent", command: "" } } }];
    mocks.agents.mockResolvedValue([agent(2), agent(3, "codex"), agent(9)]);
    expect(await list()).toEqual([
      { key: "s2", agent: "claude", title: "Local (2)", cwd: "/w/app" },
      { key: "cli:1", agent: "codex", title: "Agent", cwd: "/w/app" },
    ]);
  });

  it("asks nothing without a running terminal, or on a server without the command", () => {
    expect(terminalAgentService.list()).toBeNull();
    // An SSH tab: its id is the desktop's, not the project host's.
    session("ssh", 1, { desktopPty: true });
    mocks.tabs = [tab("ssh", "host")];
    expect(terminalAgentService.list()).toBeNull();
    session("s1", 1);
    mocks.tabs = [tab("s1", "Local")];
    useRemote.setState({ session: { os: "linux", commands: ["term_list"] } as unknown as RemoteSession });
    expect(terminalAgentService.list()).toBeNull();
    expect(mocks.agents).not.toHaveBeenCalled();
  });

  it("lists the remote host's agents, with their remote directory", async () => {
    session("s1", 1);
    mocks.tabs = [tab("s1", "devbox")];
    useRemote.setState({ session: { os: "linux", commands: ["term_agents"] } as unknown as RemoteSession });
    mocks.agents.mockResolvedValue([{ ...agent(1), cwd: "/home/dev/app" }]);
    expect(await list()).toEqual([{ key: "s1", agent: "claude", title: "devbox", cwd: "/home/dev/app" }]);
  });

  it("on Windows needs the agent's input on show", async () => {
    usePlatform.setState({ os: "windows" });
    session("s1", 1, { bracketed: false });
    session("s2", 2);
    mocks.tabs = [tab("s1", "Local"), tab("s2", "Local (2)")];
    mocks.agents.mockResolvedValue([agent(1), agent(2)]);
    expect((await list()).map((s) => s.key)).toEqual(["s2"]);
  });

  it("types as one paste without Enter, and shows and focuses the terminal", async () => {
    const s = session("s1", 1);
    mocks.tabs = [tab("s1", "Local")];
    mocks.agents.mockResolvedValue([agent(1)]);
    const [target] = await list();
    expect(await terminalAgentService.type(target!, "@a.ts#L1-2 ")).toBe(true);
    expect(s.send).toHaveBeenCalledExactlyOnceWith("\x1b[200~@a.ts#L1-2 \x1b[201~");
    expect(mocks.selectTab).toHaveBeenCalledWith("tab-s1");
    expect(mocks.show).toHaveBeenCalledWith("terminal", true);
    await vi.waitFor(() => expect(s.focus).toHaveBeenCalled());
  });

  it("types nothing once the agent has exited or another program runs", async () => {
    const s = session("s1", 1);
    mocks.tabs = [tab("s1", "Local")];
    const target = { key: "s1", agent: "claude", title: "Local", cwd: "/w/app" };
    mocks.agents.mockResolvedValueOnce([]).mockResolvedValueOnce([agent(1, "codex")]);
    expect(await terminalAgentService.type(target, "@a.ts ")).toBe(false);
    expect(await terminalAgentService.type(target, "@a.ts ")).toBe(false);
    expect(s.send).not.toHaveBeenCalled();
    expect(mocks.show).not.toHaveBeenCalled();
  });

  it("refuses names that would press keys", async () => {
    const s = session("s1", 1);
    mocks.tabs = [tab("s1", "Local")];
    mocks.agents.mockResolvedValue([agent(1)]);
    const [target] = await list();
    for (const name of ["a\rb", "a\nb", "a\x1b[201~b", "a\x03", "a\x9b", "a\u2028b"]) {
      // oxlint-disable-next-line no-await-in-loop -- one name at a time
      await expect(terminalAgentService.type(target!, `@${name} `)).rejects.toThrow("control characters");
    }
    expect(s.send).not.toHaveBeenCalled();
  });
});
