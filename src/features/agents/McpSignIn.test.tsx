import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpProbeResult, McpServer, McpSignIn } from "@/bindings";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import * as openUrl from "@/platform/openUrl";
import * as phoneApp from "@/platform/phoneApp";
import { SettingsPageFocusContext, type SettingsPageFocus } from "@/workbench/contributions";
import type { McpBackend } from "./mcpModel";
import { McpServersPage } from "./McpServersPage";

const server = (partial: Partial<McpServer>): McpServer => ({
  id: "user::linear",
  name: "linear",
  scope: "user",
  enabled: true,
  transport: "http",
  command: null,
  args: [],
  url: "https://mcp.example.com/mcp",
  env: [],
  headers: [],
  agents: [],
  unapproved: false,
  ...partial,
});

const probe = (error: string | null): McpProbeResult => ({
  ok: !error,
  serverName: null,
  serverVersion: null,
  protocolVersion: null,
  durationMs: 1,
  tools: error ? [] : [{ name: "list_issues", description: null }],
  error,
});

const SIGNED_IN: McpSignIn = { id: "user::linear", expired: false, issuer: "auth.example.com" };
const PAGE = "https://auth.example.com/authorize?state=1";

function backendWith(servers: McpServer[], signIns: McpSignIn[] = []) {
  let current = signIns;
  let answer: { resolve: (list: McpSignIn[]) => void; reject: (e: Error) => void } | undefined;
  const backend = {
    list: async () => servers,
    save: async () => servers,
    setEnabled: async () => servers,
    remove: async () => servers,
    importWorkspace: async () => servers,
    testServer: vi.fn(async () => probe(null)),
    signIns: vi.fn(async () => current),
    signIn: vi.fn((_id: string, onPage: Parameters<NonNullable<McpBackend["signIn"]>>[1], signal: AbortSignal) => {
      onPage(PAGE);
      return new Promise<McpSignIn[]>((resolve, reject) => {
        answer = {
          resolve: (list) => {
            current = list;
            resolve(list);
          },
          reject,
        };
        signal.addEventListener("abort", () => reject(new Error("cancelled")));
      });
    }),
    signOut: vi.fn(async (): Promise<McpSignIn[]> => (current = [])),
  } satisfies McpBackend;
  return { backend, answer: () => answer! };
}

const section = () => screen.findByTestId("mcp-sign-in");
const button = async (name: string) => within(await section()).findByRole("button", { name });

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("sign-in to a remote MCP server", () => {
  it("waits for the browser, then lists the tools and offers to sign out", async () => {
    const open = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue();
    const { backend, answer } = backendWith([server({})]);
    render(<McpServersPage backend={backend} />);
    expect(await section()).toHaveTextContent("Not signed in");

    fireEvent.click(await button("Sign In…"));
    expect(await section()).toHaveTextContent("Waiting for sign-in in the browser…");
    fireEvent.click(await button("Open Page Again"));
    expect(open).toHaveBeenCalledWith(PAGE);

    await act(async () => answer().resolve([SIGNED_IN]));
    expect(await section()).toHaveTextContent("Signed in at auth.example.com");
    expect(backend.testServer).toHaveBeenCalledWith("user::linear");
    expect(await screen.findByText("list_issues")).toBeInTheDocument();

    fireEvent.click(await button("Sign Out"));
    await waitFor(async () => expect(await section()).toHaveTextContent("Not signed in"));
    expect(screen.queryByText("list_issues"), "the tools of the ended sign-in").toBeNull();
  });

  it("takes the address the browser ended up at when it can't come back", async () => {
    const { backend, answer } = backendWith([server({})]);
    const take = vi.fn((address: string) => address === "http://127.0.0.1:50000/callback?code=1&state=1");
    const signIn = backend.signIn.getMockImplementation()!;
    backend.signIn.mockImplementation((id, onPage, signal) => signIn(id, (url) => onPage(url, take), signal));
    render(<McpServersPage backend={backend} />);
    fireEvent.click(await button("Sign In…"));
    const field = await screen.findByRole("textbox", { name: "Address of the page" });
    expect(await button("Finish Sign-In")).toBeDisabled();
    fireEvent.change(field, { target: { value: PAGE } });
    fireEvent.click(await button("Finish Sign-In"));
    expect(screen.getByRole("alert")).toHaveTextContent("not the address this sign-in ended at");
    fireEvent.change(field, { target: { value: "http://127.0.0.1:50000/callback?code=1&state=1" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(await button("Finish Sign-In"));
    expect(take).toHaveBeenCalledTimes(2);
    await act(async () => answer().resolve([SIGNED_IN]));
    expect(await section()).toHaveTextContent("Signed in at auth.example.com");
    expect(screen.queryByRole("textbox", { name: "Address of the page" })).toBeNull();
  });

  it("can be cancelled, and shows why it failed", async () => {
    const { backend, answer } = backendWith([server({})]);
    render(<McpServersPage backend={backend} />);
    fireEvent.click(await button("Sign In…"));
    fireEvent.click(await button("Cancel"));
    expect(await button("Sign In…")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(await button("Sign In…"));
    await act(async () => answer().reject(new Error("Sign-in was cancelled in the browser")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in was cancelled in the browser");
    fireEvent.click(await button("Sign In…"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when a sign-in is required or expired", async () => {
    const { backend } = backendWith([server({})]);
    backend.testServer.mockResolvedValue(probe("HTTP 401 Unauthorized"));
    const { unmount } = render(<McpServersPage backend={backend} />);
    fireEvent.click(await screen.findByRole("button", { name: "Test Connection" }));
    await waitFor(async () => expect(await section()).toHaveTextContent("Sign-in required"));
    unmount();

    // The test is what finds out that the server takes the sign-in no longer.
    const signedIn = backendWith([server({})], [SIGNED_IN]).backend;
    signedIn.testServer.mockImplementation(async () => {
      signedIn.signIns.mockResolvedValue([{ ...SIGNED_IN, expired: true }]);
      return probe("HTTP 401 Unauthorized");
    });
    render(<McpServersPage backend={signedIn} />);
    expect(await section()).toHaveTextContent("Signed in at auth.example.com");
    fireEvent.click(await screen.findByRole("button", { name: "Test Connection" }));
    await waitFor(async () => expect(await section()).toHaveTextContent("Sign-in expired"));
    expect(await button("Sign In…")).toBeInTheDocument();
  });

  it("opens at the server a notification is about", async () => {
    const servers = [server({ id: "user::first", name: "first" }), server({})];
    const { backend } = backendWith(servers, [{ ...SIGNED_IN, expired: true }]);
    const consume = vi.fn();
    const at = (target: SettingsPageFocus) => (
      <SettingsPageFocusContext.Provider value={target}>
        <McpServersPage backend={backend} />
      </SettingsPageFocusContext.Provider>
    );
    const { rerender } = render(at({ focus: null, consume }));
    fireEvent.change(await screen.findByPlaceholderText("Search MCP servers..."), { target: { value: "first" } });
    rerender(at({ focus: "user::linear", consume }));
    await waitFor(async () => expect(await section()).toHaveTextContent("Sign-in expired"));
    expect(consume).toHaveBeenCalled();
  });

  it.each([
    ["its own Authorization header", { headers: [{ name: "authorization", value: "Bearer x" }] }],
    ["no approval yet", { unapproved: true, enabled: false }],
    ["a local command", { transport: "stdio" as const, command: "npx", url: null }],
  ])("is not offered for a server with %s", async (_name, partial) => {
    const { backend } = backendWith([server(partial)]);
    render(<McpServersPage backend={backend} />);
    await screen.findByRole("heading", { name: "linear" });
    await waitFor(() => expect(backend.signIns).toHaveBeenCalled());
    expect(screen.queryByTestId("mcp-sign-in")).toBeNull();
  });

  it("is not offered by a host of an older version, and points the phone app to the desktop app", async () => {
    const old = backendWith([server({})]).backend;
    old.signIns.mockRejectedValue(new Error("unknown command"));
    const { unmount } = render(<McpServersPage backend={old} />);
    await screen.findByRole("heading", { name: "linear" });
    expect(screen.queryByTestId("mcp-sign-in")).toBeNull();
    unmount();

    vi.spyOn(phoneApp, "isPhoneApp").mockReturnValue(true);
    render(<McpServersPage backend={backendWith([server({})]).backend} />);
    expect(await section()).toHaveTextContent("open this project in the OpenIDEA desktop app");
    expect(within(await section()).queryByRole("button")).toBeNull();
  });
});

describe("errors in another language", () => {
  beforeEach(async () => {
    await act(() => setLocale("ru"));
  });
  afterEach(() => act(() => _resetI18nForTests()));

  it("translates why a sign-in failed", async () => {
    vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue();
    const { backend, answer } = backendWith([server({})]);
    render(<McpServersPage backend={backend} />);
    fireEvent.click(await button("Войти…"));
    await act(async () => answer().reject(new Error("mcp.example.com didn't register OpenIDEA: no (HTTP 400)")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "mcp.example.com не зарегистрировал OpenIDEA: no (HTTP 400)",
    );
  });

  it.each([
    ["connection closed\nnpm error 404\nnpm error more", "Соединение закрыто\nnpm error 404\nnpm error more"],
    [
      "Timed out after 20s waiting for MCP handshake:\nstarting\nstill starting",
      "Сервер не ответил как MCP-сервер за 20 с:\nstarting\nstill starting",
    ],
    ["the server's own words", "the server's own words"],
  ])("translates a failed test and keeps what the server printed: %j", async (error, shown) => {
    const { backend } = backendWith([server({ transport: "stdio", command: "npx", url: null })]);
    backend.testServer.mockResolvedValue(probe(error));
    render(<McpServersPage backend={backend} />);
    fireEvent.click(await screen.findByRole("button", { name: "Проверить подключение" }));
    expect((await screen.findByRole("alert")).textContent).toBe(shown);
  });
});
