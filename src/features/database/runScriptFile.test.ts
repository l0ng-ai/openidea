import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ui = vi.hoisted(() => ({ show: vi.fn(), notify: vi.fn() }));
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

import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideToolWindowService } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { nodeMenu } from "./treeMenu";
import { useDatabase } from "./store";
import { registerDatabaseTreeActions } from "./treeActions";

const sources = [
  { id: "a", name: "Alpha", driver: "postgres" as const },
  { id: "b", name: "Beta", driver: "postgres" as const },
];
const nodes = sources.map((source) => ({ kind: "source" as const, key: source.id, source }));
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const goodOutcome = { statement: { from: 0, to: 7, text: "SELECT 1" }, result: null, error: null };

let dispose: () => void;

beforeEach(() => {
  // `showServiceView` reaches the real service, not the mocked accessor above.
  provideToolWindowService({ show: ui.show } as never);
  setContext("projectOpen", true);
  useProject.setState({ project: { name: "p", root: "/p", trusted: true } as never });
  useDatabase.setState({
    loaded: true,
    sources,
    connected: new Set(),
    output: [],
    selectedNode: nodes[0]!,
    selectedNodes: nodes,
  });
  vi.spyOn(commands, "dbConnected").mockResolvedValue(ok([]));
  vi.spyOn(commands, "dbStatements").mockResolvedValue(ok([goodOutcome.statement]));
  vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
  dispose = registerDatabaseTreeActions();
});

afterEach(() => {
  dispose();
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

  it("runs the script on every selected data source, one after the other, closing each connection", async () => {
    const execute = vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    expect(execute.mock.calls.map(([, id]) => id)).toEqual(["a", "b"]);
    expect(disconnect.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    // One database at a time: the first one closes before the second one runs.
    expect(disconnect.mock.invocationCallOrder[0]!).toBeLessThan(execute.mock.invocationCallOrder[1]!);
    // Each database's Output pair: Connected … Disconnected.
    expect(useDatabase.getState().output.filter((l) => l.text === "Disconnected")).toHaveLength(2);
    // One balloon at the very end, not one per database.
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
    const execute = vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    expect(execute.mock.calls.map(([, id]) => id)).toEqual(["a:app", "b:report"]);
    // One balloon at the very end, not one per database.
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      { level: "info", title: "Script finished: 2 statements on 2 databases." },
    ]);
    expect(summary()).toBe("2 statements ran on 2 databases.");
  });

  it("counts the failed statements and writes the summary in Output", async () => {
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_request, id) =>
      id === "b"
        ? ok([{ statement: goodOutcome.statement, result: null, error: "relation does not exist" }])
        : ok([goodOutcome]),
    );

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBeDefined());

    const lines = useDatabase.getState().output;
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] relation does not exist"))).toBe(true);
    expect(summary()).toBe("1 statement ran on 2 databases.");
    // The failed count gets its own red line in the Output console.
    const lastLine = useDatabase.getState().output.at(-1);
    expect(lastLine?.kind).toBe("error");
    expect(lastLine?.text).toBe("1 statement failed.");
    // The failed database shows up in the closing balloon, at warning level.
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      {
        level: "warning",
        title: "Script finished: 1 statement on 2 databases.",
        emphasis: "1 statement failed.",
      },
    ]);
  });

  it("keeps going when a database fails to run the script and logs it in red", async () => {
    vi.spyOn(commands, "dbExecute").mockImplementation(async (_request, id) => {
      if (id === "a") return ok([goodOutcome]);
      throw new Error("no connection");
    });
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBeDefined());

    expect(disconnect).toHaveBeenCalledTimes(2);
    const lines = useDatabase.getState().output;
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] no connection"))).toBe(true);
    expect(summary()).toBe("1 statement ran on 2 databases.");
    expect(useDatabase.getState().output.at(-1)?.text).toBe("1 statement failed.");
  });

  it("counts a parse failure as a failed database and warns in the balloon", async () => {
    vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
    vi.spyOn(commands, "dbStatements").mockRejectedValue(new Error("syntax error at line 3"));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalled());

    const lines = useDatabase.getState().output;
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Alpha] syntax error at line 3"))).toBe(true);
    expect(lines.some((l) => l.kind === "error" && l.text.includes("[Beta] syntax error at line 3"))).toBe(true);
    // The warning level reflects the parse failure even though no statement ran, and the
    // balloon explains itself instead of only turning warning-coloured.
    expect(ui.notify.mock.calls.map(([n]) => n)).toEqual([
      {
        level: "warning",
        title: "Script finished: 0 statements on 2 databases.",
        emphasis: "syntax error at line 3",
      },
    ]);
  });

  it("keeps the batch going when a disconnect throws", async () => {
    const execute = vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
    vi.spyOn(commands, "dbDisconnect").mockRejectedValueOnce(new Error("cannot close")).mockResolvedValue(ok(null));

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    expect(useDatabase.getState().output.some((l) => l.text.includes("[Alpha] cannot close"))).toBe(true);
    expect(summary()).toBe("2 statements ran on 2 databases.");
  });

  it("leaves a connection the user already had open", async () => {
    vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
    const disconnect = vi.spyOn(commands, "dbDisconnect").mockResolvedValue(ok(null));
    useDatabase.setState({ connected: new Set(["a", "b"]) });

    act(() => void executeAction("db.runSqlScript"));
    await vi.waitFor(() => expect(summary()).toBe("2 statements ran on 2 databases."));

    // The run reuses the open consoles instead of tearing them down.
    expect(disconnect).not.toHaveBeenCalled();
    expect(useDatabase.getState().output.some((l) => l.text === "Disconnected")).toBe(false);
  });

  it("leaves a database node the user already had open", async () => {
    const execute = vi.spyOn(commands, "dbExecute").mockResolvedValue(ok([goodOutcome]));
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

    expect(execute.mock.calls.map(([, id]) => id)).toEqual(["a:app", "b:report"]);
    expect(disconnect).not.toHaveBeenCalled();
  });
});
