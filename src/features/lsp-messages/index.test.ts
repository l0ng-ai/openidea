import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

type Question = { id: number; server: string; message: string; actions: readonly string[] };
type Handler = (event: Question) => unknown;

const mocks = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  ask: vi.fn(),
  answer: vi.fn(async () => ({ status: "ok", data: null })),
  call: vi.fn(async () => null),
  openCodeLocation: vi.fn(async () => {}),
  openExternalUrl: vi.fn(async () => {}),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  onIdeEvent: (type: string, handler: Handler) => {
    mocks.handlers[type] = handler;
    return () => {};
  },
  commands: { lspMessageRequestAnswer: mocks.answer },
  call: mocks.call,
}));
vi.mock("@/workbench/messages", async (original) => ({
  ...(await original<object>()),
  ask: mocks.ask,
}));

vi.mock("@/editor/api", () => ({ openCodeLocation: mocks.openCodeLocation }));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: mocks.openExternalUrl }));

import { activate } from "./index";

const question = {
  id: 7,
  server: "dart",
  message: "Renamed field will be invisible in 'lib/other.dart'",
  actions: ["Rename Anyway", "Cancel"],
} as const;

let dispose: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers = {};
  useProject.setState({ project: null });
  useRemote.setState({ session: null, lost: null });
  dispose = activate();
});

afterEach(() => {
  dispose?.();
  dispose = null;
  useProject.setState({ project: null });
  useRemote.setState({ session: null, lost: null });
});

describe("language server message requests", () => {
  it("shows the server's actions and answers with the chosen one", async () => {
    mocks.ask.mockResolvedValue({ button: "0", checked: false });
    await mocks.handlers.lspMessageRequest!(question);
    expect(mocks.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "dart",
        body: question.message,
        verbatim: true,
        buttons: [
          { id: "0", label: "Rename Anyway", primary: true },
          { id: "1", label: "Cancel", primary: false },
        ],
      }),
    );
    expect(mocks.answer).toHaveBeenCalledWith(7, "Rename Anyway");
    expect(mocks.call).toHaveBeenCalled();
  });

  it("answers null when the dialog is dismissed", async () => {
    mocks.ask.mockResolvedValue({ button: "cancel", checked: false });
    await mocks.handlers.lspMessageRequest!(question);
    expect(mocks.answer).toHaveBeenCalledWith(7, null);
  });

  it("aborts pending dialogs on project switch and remote disconnect without answering", async () => {
    const proj = (root: string) => ({ name: root, root, trusted: true, isGit: false, settings: {} }) as never;
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];
    mocks.ask.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise((resolve) => resolvers.push(() => resolve({ button: "cancel", checked: false })));
    });

    useProject.setState({ project: proj("/a") });
    const first = mocks.handlers.lspMessageRequest!(question);
    expect(signals[0]?.aborted).toBe(false);
    useProject.setState({ project: proj("/b") });
    expect(signals[0]?.aborted).toBe(true);
    resolvers[0]!();
    await first;
    expect(mocks.answer).not.toHaveBeenCalled();

    const session = {
      host: "Ubuntu",
      root: "/b",
      os: "linux",
      target: { kind: "ssh" as const, config: "s1" },
      commands: [],
    };
    useRemote.setState({ session, lost: null });
    const second = mocks.handlers.lspMessageRequest!({ ...question, id: 8 });
    expect(signals[1]?.aborted).toBe(false);
    useRemote.setState({ lost: session.host });
    expect(signals[1]?.aborted).toBe(true);
    resolvers[1]!();
    await second;
    expect(mocks.answer).not.toHaveBeenCalled();
  });
});

describe("language server show document requests", () => {
  it("opens a file at the requested selection", async () => {
    await mocks.handlers.lspShowDocument!({
      uri: "file:///tmp/Expansion.swift",
      path: "/tmp/Expansion.swift",
      selection: { start: { line: 1, col: 2 }, end: { line: 3, col: 4 } },
      takeFocus: true,
    } as never);
    expect(mocks.openCodeLocation).toHaveBeenCalledWith(
      "/tmp/Expansion.swift",
      { line: 1, col: 2, endLine: 3, endCol: 4 },
      { focus: true },
    );
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it("opens a web link in the browser", async () => {
    await mocks.handlers.lspShowDocument!({
      uri: "https://example.com/docs",
      path: null,
      selection: null,
      takeFocus: false,
    } as never);
    expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://example.com/docs");
    expect(mocks.openCodeLocation).not.toHaveBeenCalled();
  });
});
