import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { notifyFileOperation } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { provideNotificationService, provideToolWindowService } from "@/workbench/contributions";
import { notificationServiceImpl, useNotifications } from "@/workbench/notificationStore";
import { GraphQLView } from "./GraphQLView";
import { activate } from "./index";
import { discoverSchemasNow, resetGraphQL, runQuery, useGraphQL } from "./store";

const ipc = vi.hoisted(() => ({
  findFiles: vi.fn(),
  fsReadText: vi.fn(),
  httpExecute: vi.fn(),
  cancelRequest: vi.fn(async () => undefined),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      findFiles: ipc.findFiles,
      fsReadText: ipc.fsReadText,
      httpExecute: ipc.httpExecute,
      cancelRequest: ipc.cancelRequest,
    },
  };
});

type FindResult =
  | { status: "ok"; data: Array<{ path: string; relPath: string; score: number; indices: number[] }> }
  | { status: "error"; error: { kind: "internal" | "cancelled"; message: string } };

interface Gate {
  promise: Promise<FindResult>;
  resolve: (value: FindResult) => void;
  n: number;
}

const gates: Gate[] = [];

function failure(kind: "internal" | "cancelled", message: string): FindResult {
  return { status: "error", error: { kind, message } };
}

function gateForCall(): Promise<FindResult> {
  let gate = gates.at(-1);
  if (!gate || gate.n >= 4) {
    let resolve!: (value: FindResult) => void;
    const promise = new Promise<FindResult>((done) => {
      resolve = done;
    });
    gate = { promise, resolve, n: 0 };
    gates.push(gate);
  }
  gate.n += 1;
  return gate.promise;
}

function project(root: string) {
  useProject.setState({ project: { root } as never });
}

function discoveryFailures() {
  return useNotifications.getState().items.filter((item) => item.title === "GraphQL schema discovery failed");
}

function noEndpointCount() {
  return useNotifications.getState().items.filter((item) => item.title === "No GraphQL endpoint").length;
}

const CONFIG = "schema: schema.graphql\nextensions:\n  endpoints:\n    local: http://localhost/graphql\n";
const SCHEMA = "type Query { a: Missing }";
const SCHEMA_PATH = "/a/schema.graphql";

beforeEach(() => {
  gates.length = 0;
  ipc.findFiles.mockReset();
  ipc.fsReadText.mockReset();
  ipc.httpExecute.mockReset();
  ipc.cancelRequest.mockClear();
  ipc.fsReadText.mockResolvedValue({ status: "ok", data: "" });
  ipc.httpExecute.mockResolvedValue(failure("internal", "stopped"));
  provideNotificationService(notificationServiceImpl);
  provideToolWindowService({ show() {}, hide() {}, toggle() {}, isVisible: () => false });
  useNotifications.setState({ items: [] });
  project("/p");
  resetGraphQL();
});

afterEach(async () => {
  for (const gate of gates) gate.resolve(failure("internal", "settled"));
  gates.length = 0;
  resetGraphQL();
  useProject.setState({ project: null });
  useNotifications.setState({ items: [] });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("graphql schema discovery", () => {
  it("waits for the search already running instead of reporting no endpoint", async () => {
    ipc.findFiles.mockImplementation(() => gateForCall());
    ipc.fsReadText.mockResolvedValue({ status: "ok", data: CONFIG });
    const first = runQuery("/p/query.graphql", "{ a }");
    const second = runQuery("/p/query.graphql", "{ b }");
    gates[0]?.resolve({
      status: "ok",
      data: [{ path: "/p/graphql.config.yml", relPath: "graphql.config.yml", score: 1, indices: [] }],
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect({ calls: ipc.findFiles.mock.calls.length, noEndpoint: noEndpointCount() }).toEqual({
      calls: 4,
      noEndpoint: 0,
    });
    for (const gate of gates.slice(1)) gate.resolve(failure("internal", "unused"));
    await Promise.all([first, second]);
    expect(useGraphQL.getState().projects?.[0]?.endpoints.map((endpoint) => endpoint.name)).toEqual(["local"]);
  });

  it("does not publish a search that finishes after the project changes, including back to the same root", async () => {
    ipc.findFiles.mockImplementation(() => gateForCall());
    ipc.fsReadText.mockResolvedValue({ status: "ok", data: SCHEMA });
    project("/a");
    const search = discoverSchemasNow();
    project("/b");
    resetGraphQL();
    project("/a");
    resetGraphQL();
    gates[0]?.resolve({
      status: "ok",
      data: [{ path: SCHEMA_PATH, relPath: "schema.graphql", score: 1, indices: [] }],
    });
    await search;
    expect(useGraphQL.getState().projects).toBeNull();
    expect(diagnosticsFor(SCHEMA_PATH)).toEqual([]);
  });

  it("does not notify or clear a newer search when an old one fails after reset", async () => {
    ipc.findFiles.mockImplementation(() => gateForCall());
    project("/a");
    const first = discoverSchemasNow();
    project("/b");
    resetGraphQL();
    const second = discoverSchemasNow();
    expect(useGraphQL.getState().discovery).toBe("running");
    gates[0]?.resolve(failure("internal", "no project"));
    await first;
    expect(discoveryFailures()).toEqual([]);
    expect(useGraphQL.getState().discovery).toBe("running");
    expect(useGraphQL.getState().projects).toBeNull();
    gates[1]?.resolve({ status: "ok", data: [] });
    await second;
    expect(useGraphQL.getState().projects?.[0]?.root).toBe("/b");
    expect(discoveryFailures()).toEqual([]);
  });

  it("does not start another search when discovery fails or is cancelled", async () => {
    ipc.findFiles.mockImplementation(() => {
      if (ipc.findFiles.mock.calls.length > 4) return gateForCall();
      return Promise.resolve(failure("internal", "no project"));
    });
    const view = render(<GraphQLView />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(ipc.findFiles.mock.calls.length).toBe(4);
    expect(discoveryFailures()).toHaveLength(1);
    view.unmount();

    useNotifications.setState({ items: [] });
    resetGraphQL();
    ipc.findFiles.mockReset();
    ipc.findFiles.mockImplementation(() => {
      if (ipc.findFiles.mock.calls.length > 4) return gateForCall();
      return Promise.resolve(failure("cancelled", "cancelled"));
    });
    const cancelled = render(<GraphQLView />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(ipc.findFiles.mock.calls.length).toBe(4);
    expect(discoveryFailures()).toEqual([]);
    cancelled.unmount();
  });

  it("searches again after a relevant file change once discovery has failed", async () => {
    ipc.findFiles.mockResolvedValue(failure("internal", "no project"));
    const dispose = activate();
    try {
      await discoverSchemasNow();
      expect(ipc.findFiles).toHaveBeenCalledTimes(4);
      notifyFileOperation({ kind: "created", paths: ["/p/readme.txt"] });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(ipc.findFiles).toHaveBeenCalledTimes(4);
      notifyFileOperation({ kind: "created", paths: ["/p/schema.graphql"] });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(ipc.findFiles).toHaveBeenCalledTimes(8);
    } finally {
      dispose();
    }
  });

  it("replaces the previous failure when discovery is started again", async () => {
    ipc.findFiles.mockResolvedValue(failure("internal", "no project"));
    await discoverSchemasNow();
    await discoverSchemasNow();
    const failed = discoveryFailures();
    expect(ipc.findFiles).toHaveBeenCalledTimes(8);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.key).toBe("graphql-discovery");
  });
});
