import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ui = vi.hoisted(() => ({ show: vi.fn(), notify: vi.fn(), pickItems: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/contributions")>();
  return { ...actual, toolWindowService: () => ({ show: ui.show }), notifications: () => ({ notify: ui.notify }) };
});
vi.mock("@/platform/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/dialog")>();
  return { ...actual, open: vi.fn(async () => "/p/schema.sql" as never) };
});
vi.mock("@/platform/desktopFiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/desktopFiles")>();
  return { ...actual, readDesktopText: vi.fn(async () => "SELECT 1;") };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));
vi.mock("@/workbench/inputDialogs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/inputDialogs")>();
  return { ...actual, pickItems: ui.pickItems };
});

import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { readDesktopText } from "@/platform/desktopFiles";
import { commands, IpcError, type ExecutionEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { menuGroupItems, provideToolWindowService } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { nodeMenu } from "./treeMenu";
import { activate } from "./index";
import { cancelConsole, useDatabase } from "./store";

const sources = [
  { id: "a", name: "Alpha", driver: "postgres" as const },
  { id: "b", name: "Beta", driver: "postgres" as const },
];
const nodes = sources.map((source) => ({ kind: "source" as const, key: source.id, source }));
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const goodOutcome = { statement: { from: 0, to: 7, text: "SELECT 1" }, result: null, error: null };

let dispose: () => void;

type StreamChannel = { onmessage: (event: ExecutionEvent) => void };

function mockFileStream(
  handler: (request: number, id: string, path: string, channel: StreamChannel) => void | Promise<void>,
) {
  return vi.spyOn(commands, "dbExecuteFileStream").mockImplementation((async (
    request: number,
    id: string,
    path: string,
    _maxRows: number,
    _schema: string | null,
    _cellLimit: number | null,
    channel: StreamChannel,
  ) => {
    await handler(request, id, path, channel);
    return ok(null);
  }) as never);
}

beforeEach(() => {
  ui.show.mockReset();
  ui.notify.mockReset();
  ui.pickItems.mockReset();
  vi.mocked(readDesktopText).mockClear();
  provideToolWindowService({ show: ui.show } as never);
  setContext("projectOpen", true);
  useRemote.setState({ session: null });
  useProject.setState({ project: { name: "p", root: "/p", trusted: true } as never });
  useDatabase.setState({
    loaded: true,
    sources,
    connected: new Set(),
    consoles: {},
    output: [],
    running: {},
    executions: {},
    selectedSource: null,
    selectedNode: nodes[0]!,
    selectedNodes: nodes,
  });
  vi.spyOn(commands, "dbSources").mockResolvedValue(ok(sources) as never);
  vi.spyOn(commands, "dbSourceFolders").mockResolvedValue(ok([]));
  vi.spyOn(commands, "dbConsoles").mockResolvedValue(ok([]));
  vi.spyOn(commands, "dbConsolesDir").mockResolvedValue(ok("/consoles"));
  vi.spyOn(commands, "dbConnected").mockResolvedValue(ok([]));
  vi.spyOn(commands, "dbStatements").mockResolvedValue(ok([goodOutcome.statement]));
  vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
  vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
  dispose = activate();
});

afterEach(() => {
  dispose();
  useRemote.setState({ session: null });
  vi.restoreAllMocks();
});

/** The summary line the script writes to the Output console. */
function summary() {
  return useDatabase.getState().output.find((l) => l.text.includes("ran on"))?.text;
}

describe("Run SQL Script on a selection", () => {
  it("offers SQL Scripts when several data sources are selected", () => {
    const menu = nodeMenu(nodes[0]!, nodes);
    const scripts = menu.find((item) => "submenu" in item && item.label === "SQL Scripts") as
      | { label: string; submenu: MenuItem[] }
      | undefined;
    expect(scripts?.submenu.some((item) => "action" in item && item.action === "db.runSqlScript")).toBe(true);
  });

  it("streams the script file on each selected data source without reading file text into WebView JS", async () => {
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
    const statementsSpy = vi.spyOn(commands, "dbStatements");

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));

    expect(readDesktopText).not.toHaveBeenCalled();
    expect(statementsSpy).not.toHaveBeenCalled();
    expect(stream.mock.calls.map(([, id, path]) => [id, path])).toEqual([
      ["a", "/p/schema.sql"],
      ["b", "/p/schema.sql"],
    ]);
    expect(disconnect.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    // One database at a time: the first one closes before the second one runs.
    expect(disconnect.mock.invocationCallOrder[0]!).toBeLessThan(stream.mock.invocationCallOrder[1]!);
    expect(useDatabase.getState().output.filter((l) => l.text === "Disconnected")).toHaveLength(2);
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      { level: "info", title: "Script finished: 2 statements on 2 databases." },
    ]);
    expect(summary()).toBe("2 statements ran on 2 databases.");
  });

  it("runs the script on every selected database node", async () => {
    const databases = [
      { kind: "database" as const, key: "a:app", id: "a:app", name: "app", current: true },
      { kind: "database" as const, key: "b:report", id: "b:report", name: "report", current: true },
    ];
    useDatabase.setState({ selectedNode: databases[0]!, selectedNodes: databases });
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));

    expect(stream.mock.calls.map(([, id]) => id)).toEqual(["a:app", "b:report"]);
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      { level: "info", title: "Script finished: 2 statements on 2 databases." },
    ]);
    expect(summary()).toBe("2 statements ran on 2 databases.");
  });

  it("runs a script picked on a schema node in that schema", async () => {
    const schemas = [
      { kind: "schema" as const, key: "a/sales", id: "a", schema: "sales" },
      { kind: "schema" as const, key: "b/hr", id: "b", schema: "hr" },
    ];
    useDatabase.setState({ selectedNode: schemas[0]!, selectedNodes: schemas });
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));

    expect(stream.mock.calls.map(([, id]) => id)).toEqual(["a", "b"]);
    expect(stream.mock.calls.map(([, , , , schema]) => schema)).toEqual(["sales", "hr"]);
  });

  it("keeps the schema when one data source is selected under a schema node", async () => {
    const schema = { kind: "schema" as const, key: "a/sales", id: "a", schema: "sales" };
    useDatabase.setState({ selectedNode: schema, selectedNodes: [schema] });
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(1));

    expect(stream.mock.calls.map(([, id]) => id)).toEqual(["a"]);
    expect(stream.mock.calls.map(([, , , , s]) => s)).toEqual(["sales"]);
  });

  it("still runs without a schema on a source selection", async () => {
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));

    expect(stream.mock.calls.map(([, , , , schema]) => schema)).toEqual([null, null]);
  });

  it("counts the failed statements and writes the summary in Output", async () => {
    mockFileStream((_req, id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({
        type: "completed",
        index: 0,
        outcome:
          id === "b"
            ? { statement: goodOutcome.statement, result: null, error: "relation does not exist" }
            : goodOutcome,
      });
      ch.onmessage({ type: "done", error: null });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBeDefined());

    const lines = useDatabase.getState().output;
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] relation does not exist"))).toBe(true);
    expect(summary()).toBe("1 statement ran on 2 databases.");
    const lastLine = useDatabase.getState().output.at(-1);
    expect(lastLine?.kind).toBe("error");
    expect(lastLine?.text).toBe("1 statement failed.");
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      {
        level: "warning",
        title: "Script finished: 1 statement on 2 databases.",
        body: "1 statement failed.",
      },
    ]);
  });

  it("keeps going when a database fails to run the script and logs it in red", async () => {
    mockFileStream((_req, id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      if (id === "a") {
        ch.onmessage({ type: "started", index: 0 });
        ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
        ch.onmessage({ type: "done", error: null });
      } else {
        throw new Error("no connection");
      }
    });
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBeDefined());

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(disconnect.mock.calls.map(([id]) => id)).toEqual(["a"]);
    const lines = useDatabase.getState().output;
    expect(lines.every((l) => l.path === "/p/schema.sql")).toBe(true);
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] no connection"))).toBe(true);
    expect(summary()).toBe("1 statement ran on 2 databases.");
    expect(useDatabase.getState().output.at(-1)?.text).toBe("1 statement failed.");
  });

  it("counts a pre-execution failure as a failed database and warns in the balloon", async () => {
    mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({
        type: "done",
        error: { kind: "invalidInput", message: "syntax error at line 3" },
      });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalled());

    const lines = useDatabase.getState().output;
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Alpha] syntax error at line 3"))).toBe(true);
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] syntax error at line 3"))).toBe(true);
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      {
        level: "warning",
        title: "Script finished: 0 statements on 2 databases.",
        body: "syntax error at line 3",
      },
    ]);
  });

  it("keeps the batch going when a disconnect throws", async () => {
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });
    vi.spyOn(commands, "dbDisconnect").mockRejectedValueOnce(new Error("cannot close")).mockResolvedValue(ok(null));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(stream).toHaveBeenCalledTimes(2));

    expect(useDatabase.getState().output.some((l) => l.text.includes("[Alpha] cannot close"))).toBe(true);
    expect(summary()).toBe("2 statements ran on 2 databases.");
  });

  it("leaves a connection the user already had open", async () => {
    mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
    useDatabase.setState({ connected: new Set(["a", "b"]) });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBe("2 statements ran on 2 databases."));

    expect(disconnect).not.toHaveBeenCalled();
    expect(useDatabase.getState().output.some((l) => l.text === "Disconnected")).toBe(false);
  });

  it("leaves a database node the user already had open", async () => {
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
    const databases = [
      { kind: "database" as const, key: "a:app", id: "a:app", name: "app", current: true },
      { kind: "database" as const, key: "b:report", id: "b:report", name: "report", current: true },
    ];
    useDatabase.setState({
      selectedNode: databases[0]!,
      selectedNodes: databases,
      connected: new Set(["a:app", "b:report"]),
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBe("2 statements ran on 2 databases."));

    expect(stream.mock.calls.map(([, id]) => id)).toEqual(["a:app", "b:report"]);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("cancels an in-flight file script cleanly without advancing to the remaining databases", async () => {
    const cancel = vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
    let finish!: (event: ExecutionEvent) => void;
    const stream = mockFileStream(async (_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 2 });
      ch.onmessage({ type: "started", index: 0 });
      await new Promise<void>((resolve) => {
        finish = (ev) => {
          ch.onmessage(ev);
          resolve();
        };
      });
    });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect("/p/schema.sql" in useDatabase.getState().running).toBe(true));
    expect(useDatabase.getState().executions["/p/schema.sql"]?.statements).toBe(2);

    act(() => cancelConsole("/p/schema.sql"));
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ type: "done", error: { kind: "cancelled", message: "Cancelled" } });
    });

    await vi.waitFor(() => expect(useDatabase.getState().running).toEqual({}));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(useDatabase.getState().output.some((l) => l.text === "Cancelled")).toBe(true);
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("falls back to reading desktop text when a legacy remote host lacks db_execute_file_stream", async () => {
    useRemote.setState({
      session: {
        target: { kind: "ssh", id: "h" },
        root: "/r",
        host: "h",
        os: "linux",
        commands: ["db_execute"],
      } as never,
    });
    const plsql = { from: 0, to: 10, text: "BEGIN NULL; END;" };
    vi.spyOn(commands, "dbStatements").mockResolvedValue(ok([plsql]));
    const stream = vi.spyOn(commands, "dbExecuteFileStream");
    const execute = vi
      .spyOn(commands, "dbExecute")
      .mockResolvedValue(ok([{ statement: plsql, result: null, error: null }]));
    useDatabase.setState({ selectedNode: nodes[0]!, selectedNodes: [nodes[0]!] });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    expect(stream).not.toHaveBeenCalled();
    expect(readDesktopText).toHaveBeenCalledWith("/p/schema.sql");
    expect(execute.mock.calls[0]?.[2]).toEqual([plsql]);
    expect(summary()).toBe("1 statement ran on 1 database.");
  });

  it("falls back on remote protocol unavailable before events arrive", async () => {
    useRemote.setState({
      session: {
        target: { kind: "ssh", id: "h" },
        root: "/r",
        host: "h",
        os: "linux",
        commands: ["db_execute_file_stream", "db_execute"],
      } as never,
    });
    vi.spyOn(commands, "dbExecuteFileStream").mockRejectedValueOnce(
      new IpcError({ kind: "protocol", message: "command db_execute_file_stream is not available remotely" }),
    );
    const readRemote = vi.spyOn(commands, "fsReadText").mockResolvedValue(ok("SELECT 1;"));
    const execute = vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
    useDatabase.setState({ consoles: { "/r/schema.sql": "a" } });

    act(() => void executeAction("db.runSqlScriptFile", "/r/schema.sql"));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    expect(readRemote).toHaveBeenCalledWith("/r/schema.sql");
    expect(readDesktopText).not.toHaveBeenCalled();
    expect(summary()).toBe("1 statement ran on 1 database.");
  });
  it("warns when result delivery from backend stream is incomplete", async () => {
    vi.useFakeTimers();
    try {
      mockFileStream((_req, _id, _path, ch) => {
        ch.onmessage({ type: "prepared", total: 1 });
        ch.onmessage({ type: "started", index: 0 });
        ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      });
      useDatabase.setState({ selectedNode: nodes[0]!, selectedNodes: [nodes[0]!] });

      const pending = executeAction("db.runSqlScript");
      await vi.advanceTimersByTimeAsync(15_500);
      await pending;

      expect(ui.notify).toHaveBeenLastCalledWith({
        level: "warning",
        title: "Script finished: 1 statement on 1 database.",
        body: "SQL result delivery was incomplete. The final execution status is unknown.",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Project view Run SQL Script menu & action", () => {
  it("contributes Run SQL Script only for single .sql or .ddl files", () => {
    expect(menuGroupItems("projectView", { paths: ["/p/seed.sql"], dirs: [false] })).toMatchObject([
      { kind: "action", action: "db.runSqlScriptFile", arg: "/p/seed.sql", label: "Run SQL Script" },
      { kind: "separator" },
    ]);
    expect(menuGroupItems("projectView", { paths: ["/p/init.DDL"], dirs: [false] })).toMatchObject([
      { kind: "action", action: "db.runSqlScriptFile", arg: "/p/init.DDL", label: "Run SQL Script" },
      { kind: "separator" },
    ]);
    expect(menuGroupItems("projectView", { paths: ["/p/main.ts"], dirs: [false] })).toEqual([]);
    expect(menuGroupItems("projectView", { paths: ["/p/seed.sql"], dirs: [true] })).toEqual([]);
    expect(menuGroupItems("projectView", { paths: ["/p/a.sql", "/p/b.sql"], dirs: [false, false] })).toEqual([]);
  });

  it("prompts to choose a data source when multiple sources exist, or uses a bound/single source", async () => {
    const stream = mockFileStream((_req, _id, _path, ch) => {
      ch.onmessage({ type: "prepared", total: 1 });
      ch.onmessage({ type: "started", index: 0 });
      ch.onmessage({ type: "completed", index: 0, outcome: goodOutcome });
      ch.onmessage({ type: "done", error: null });
    });

    ui.pickItems.mockResolvedValueOnce(["b"]);
    await act(async () => executeAction("db.runSqlScriptFile", "/p/load.sql"));
    expect(ui.pickItems).toHaveBeenCalledWith({
      title: "Run SQL Script",
      items: [
        { key: "a", label: "Alpha", description: "postgres" },
        { key: "b", label: "Beta", description: "postgres" },
      ],
      multiple: false,
    });
    expect(stream.mock.calls.at(-1)?.[1]).toBe("b");

    ui.pickItems.mockClear();
    useDatabase.setState({ consoles: { "/p/load.sql": "a" } });
    await act(async () => executeAction("db.runSqlScriptFile", "/p/load.sql"));
    expect(ui.pickItems).not.toHaveBeenCalled();
    expect(stream.mock.calls.at(-1)?.[1]).toBe("a");

    useDatabase.setState({ sources: [], consoles: {} });
    await act(async () => executeAction("db.runSqlScriptFile", "/p/load.sql"));
    expect(ui.notify).toHaveBeenLastCalledWith({
      level: "warning",
      title: "No data sources",
      body: "Add a data source in the Database tool window first.",
    });
  });
});
