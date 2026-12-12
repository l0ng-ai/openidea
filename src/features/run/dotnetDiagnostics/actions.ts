/**
 * .NET Counters (`dotnet-counters`) and Capture .NET Heap Snapshot (`dotnet-gcdump`) of a running
 * .NET program: a Run session's, or (through the action's argument) a debug session's.
 */
import { Channel } from "@tauri-apps/api/core";
import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  IpcError,
  isCancelled,
  nextRequestId,
  type DotnetCounters,
  type DotnetTarget,
  type RequestId,
  type RunConfig,
} from "@/platform/ipc";
import { toolWindowService } from "@/workbench/contributions";
import { closeStackTrace, openRunTab, updateRunTab, useStackTraces } from "../stackTrace";
import { useRun, type RunSession } from "../store";
import type { DotnetCountersTab, GcHeapTab } from "./store";

/** The argument a debug session passes: its program and the name its tabs show. */
export interface DotnetDiagnosticsRequest {
  target: DotnetTarget;
  name: string;
}

export function isDotnetRun(config: Pick<RunConfig, "kind" | "isTest">): boolean {
  return config.kind === "dotnet" && !config.isTest;
}

function dotnetRunSession(id?: string): RunSession | undefined {
  const { sessions, activeSession } = useRun.getState();
  const s = sessions.find((x) => x.id === (id ?? activeSession));
  return s && s.status === "running" && s.runId !== null && isDotnetRun(s.config) ? s : undefined;
}

function isRequest(arg: unknown): arg is DotnetDiagnosticsRequest {
  return typeof arg === "object" && arg !== null && "target" in arg && "name" in arg && typeof arg.name === "string";
}

/** A debug session's request, else the Run session `arg` names (the active tab's without one). */
function requestOf(arg: unknown): DotnetDiagnosticsRequest | undefined {
  if (isRequest(arg)) return arg;
  const s = dotnetRunSession(typeof arg === "string" ? arg : undefined);
  return s && s.runId !== null ? { target: { kind: "run", run: s.runId }, name: s.config.name } : undefined;
}

/** Requests in flight by tab: closing the tab cancels its request, which stops the tool. */
const requests = new Map<string, RequestId>();

/** Forgets a request that ended, before its tab may close (which would cancel it). */
function finish(id: string, request: RequestId) {
  if (requests.get(id) === request) requests.delete(id);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A tool the IDE installs from its registry is offered instead of failing; whether it was missing. */
function promptMissingTool(e: unknown, feature: string): boolean {
  if (!(e instanceof IpcError && e.data?.type === "tool" && e.data.missing)) return false;
  void executeAction("tools.promptInstall", { name: e.data.tool, refactoring: feature });
  return true;
}

async function watchCounters(id: string, target: DotnetTarget) {
  const request = nextRequestId();
  requests.set(id, request);
  const set = (patch: Partial<DotnetCountersTab>) => updateRunTab(id, "dotnetCounters", (t) => ({ ...t, ...patch }));
  set({ status: "connecting", error: null });
  const channel = new Channel<DotnetCounters>();
  channel.onmessage = (values) => set({ values, status: "running" });
  try {
    await call(commands.dotnetCounters(request, target, channel));
    set({ status: "exited" });
  } catch (e) {
    finish(id, request);
    if (isCancelled(e)) set({ status: "stopped" });
    else if (promptMissingTool(e, tx`.NET Counters`)) closeStackTrace(id);
    else set({ status: "failed", error: message(e) });
  } finally {
    finish(id, request);
  }
}

export function stopCounters(id: string) {
  const request = requests.get(id);
  if (request !== undefined) void commands.cancelRequest(request);
}

export function restartCounters(tab: DotnetCountersTab) {
  if (!requests.has(tab.id)) void watchCounters(tab.id, tab.target);
}

function showCounters(arg: unknown) {
  const req = requestOf(arg);
  if (!req) return;
  const name = req.name;
  const id = openRunTab((id) => ({
    kind: "dotnetCounters",
    id,
    title: tx`Counters: ${name}`,
    target: req.target,
    values: null,
    status: "connecting",
    error: null,
  }));
  // A debug session's tab opens here too, so the Run tool window may be hidden.
  toolWindowService().show("run", true);
  void watchCounters(id, req.target);
}

export async function captureHeap(tab: Pick<GcHeapTab, "id" | "target">) {
  if (requests.has(tab.id)) return;
  const request = nextRequestId();
  requests.set(tab.id, request);
  const set = (patch: Partial<GcHeapTab>) => updateRunTab(tab.id, "gcHeap", (t) => ({ ...t, ...patch }));
  set({ capturing: true, error: null });
  try {
    set({ heap: await call(commands.dotnetGcdump(request, tab.target)), capturing: false });
  } catch (e) {
    finish(tab.id, request);
    if (isCancelled(e)) set({ capturing: false });
    else if (promptMissingTool(e, tx`Heap Snapshot`)) closeStackTrace(tab.id);
    else set({ capturing: false, error: message(e) });
  } finally {
    finish(tab.id, request);
  }
}

function captureHeapTab(arg: unknown) {
  const req = requestOf(arg);
  if (!req) return;
  const name = req.name;
  const id = openRunTab((id) => ({
    kind: "gcHeap",
    id,
    title: tx`Heap: ${name}`,
    target: req.target,
    heap: null,
    capturing: true,
    error: null,
    filter: "",
  }));
  toolWindowService().show("run", true);
  return captureHeap({ id, target: req.target });
}

const KEYWORDS = ["dotnet-counters", "dotnet-gcdump", "gcdump", "memory", "gc", ".net", "c#"];

export function activateDotnetDiagnostics(): () => void {
  const sync = () => setContext("run.dotnetRunning", !!dotnetRunSession());
  sync();
  const disposers = [
    useRun.subscribe(sync),
    useStackTraces.subscribe((s) => {
      for (const [id, request] of requests) {
        if (!s.tabs.some((t) => t.id === id)) {
          requests.delete(id);
          void commands.cancelRequest(request);
        }
      }
    }),
    registerActions([
      {
        id: "run.dotnetCounters",
        title: "Show .NET Counters",
        description: "Watch the CPU, memory, GC, thread pool and exception counters of the running .NET program",
        category: "Run",
        icon: "counters",
        keywords: [...KEYWORDS, "counters", "cpu"],
        when: "run.dotnetRunning",
        indicatesRunning: true,
        // `arg`: a Run tab's session id; the active tab's otherwise.
        run: ({ arg }) => showCounters(arg),
      },
      {
        id: "run.dotnetHeapSnapshot",
        title: "Capture .NET Heap Snapshot",
        description: "Write a .gcdump of the running .NET program and list its objects by type",
        category: "Run",
        icon: "heap-snapshot",
        keywords: [...KEYWORDS, "heap", "snapshot", "dump"],
        when: "run.dotnetRunning",
        indicatesRunning: true,
        run: ({ arg }) => captureHeapTab(arg),
      },
      // The debugger's: its session is the argument, whatever the Run tool window shows.
      {
        id: "run.openDotnetCounters",
        title: "Show .NET Counters",
        category: "Run",
        icon: "counters",
        hidden: true,
        run: ({ arg }) => (isRequest(arg) ? showCounters(arg) : undefined),
      },
      {
        id: "run.openDotnetHeapSnapshot",
        title: "Capture .NET Heap Snapshot",
        category: "Run",
        icon: "heap-snapshot",
        hidden: true,
        run: ({ arg }) => (isRequest(arg) ? captureHeapTab(arg) : undefined),
      },
    ]),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    for (const request of requests.values()) void commands.cancelRequest(request);
    requests.clear();
  };
}
