import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { median, percentile } from "../lib/stats.ts";
import { relativePath } from "./tools.ts";
import type { TargetSpec, TrialMetrics } from "./types.ts";

const SETTINGS: Record<string, unknown> = {
  "csharp|completion": {
    dotnet_show_completion_items_from_unimported_namespaces: true,
  },
  "csharp|inlay_hints": {
    dotnet_enable_inlay_hints_for_parameters: true,
    dotnet_enable_inlay_hints_for_literal_parameters: true,
    dotnet_enable_inlay_hints_for_object_creation_parameters: true,
    dotnet_enable_inlay_hints_for_indexer_parameters: true,
    dotnet_suppress_inlay_hints_for_parameters_that_differ_only_by_suffix: true,
    dotnet_suppress_inlay_hints_for_parameters_that_match_method_intent: true,
    dotnet_suppress_inlay_hints_for_parameters_that_match_argument_name: true,
    dotnet_enable_inlay_hints_for_other_parameters: false,
    csharp_enable_inlay_hints_for_types: true,
    csharp_enable_inlay_hints_for_implicit_variable_types: true,
    csharp_enable_inlay_hints_for_lambda_parameter_types: true,
    csharp_enable_inlay_hints_for_implicit_object_creation: false,
    csharp_enable_inlay_hints_for_collection_expressions: false,
  },
};

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface SolutionWaiter {
  resolve: (value: number) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once("exit", finish);
  });
}

function killTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
      killer.once("exit", () => resolve());
      killer.once("error", () => resolve());
      if (child.exitCode === null) child.kill();
    });
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    // The group may already be gone.
  }
  return waitForExit(child, 1500).then(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group may already be gone.
    }
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // The child may already be gone.
    }
  });
}

export class RoslynClient {
  readonly pid: number;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly t0: number;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, Pending>();
  private readonly waiters: SolutionWaiter[] = [];
  private readonly rootUri: string;
  private readonly rootName: string;
  private solutionReadyMs: number | null = null;
  private failure: Error | null = null;
  private closing = false;
  private closingPromise: Promise<void> | null = null;
  private stderr = "";
  private readonly logTail: string[] = [];

  constructor(command: string, root: string, env: NodeJS.ProcessEnv) {
    this.t0 = performance.now();
    this.rootUri = pathToFileURL(root).href;
    this.rootName = basename(root);
    this.child = spawn(command, ["--stdio", "--autoLoadProjects", "--telemetryLevel", "off"], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    if (!this.child.pid) throw new Error("roslyn-language-server did not start");
    this.pid = this.child.pid;
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.receive(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString()}`.slice(-4000);
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error) => {
      if (!this.closing) this.fail(error);
    });
    this.child.on("exit", (code, signal) => {
      if (!this.closing) this.fail(new Error(`roslyn-language-server exited (code ${code}, signal ${signal})`));
    });
  }

  startedAt(): number {
    return this.t0;
  }

  stderrTail(): string {
    return this.stderr.trim();
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.length = 0;
  }

  private send(message: unknown) {
    if (this.closing) throw new Error("roslyn-language-server is closing");
    const body = Buffer.from(JSON.stringify(message));
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  private receive(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = /content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, end).toString())?.[1];
      if (!length) throw new Error(`bad LSP header: ${this.buffer.subarray(0, end).toString()}`);
      const start = end + 4;
      if (this.buffer.length < start + Number(length)) return;
      const message = JSON.parse(this.buffer.subarray(start, start + Number(length)).toString()) as RpcMessage;
      this.buffer = this.buffer.subarray(start + Number(length));
      this.dispatch(message);
    }
  }

  private dispatch(message: RpcMessage) {
    if (message.method && message.id !== undefined) {
      this.handleServerRequest(message.id, message.method, message.params ?? {});
    } else if (message.method) {
      this.handleNotification(message.method, message.params ?? {});
    } else if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? "Roslyn request failed"));
      else pending.resolve(message.result);
    }
  }

  private handleServerRequest(id: number | string, method: string, params: Record<string, unknown>) {
    let result: unknown = null;
    if (method === "workspace/configuration") {
      const items = Array.isArray(params.items) ? params.items : [];
      result = items.map((item) => {
        const section = (item as { section?: string }).section ?? "";
        return section ? (SETTINGS[section] ?? null) : null;
      });
    } else if (method === "workspace/workspaceFolders") {
      result = [{ uri: this.rootUri, name: this.rootName }];
    }
    try {
      this.send({ jsonrpc: "2.0", id, result });
    } catch {
      // The client is closing.
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>) {
    if (method === "workspace/projectInitializationComplete") {
      const ready = performance.now() - this.t0;
      this.solutionReadyMs = ready;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(ready);
      }
    } else if (method === "window/logMessage") {
      const text = typeof params.message === "string" ? params.message : "";
      if (text) {
        this.logTail.push(text);
        if (this.logTail.length > 40) this.logTail.shift();
      }
    }
  }

  notify(method: string, params: Record<string, unknown>) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new Error("roslyn-language-server is closing"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async initialize() {
    await this.request(
      "initialize",
      {
        processId: process.pid,
        rootUri: this.rootUri,
        capabilities: {
          workspace: {
            configuration: true,
            workspaceFolders: true,
            didChangeWatchedFiles: { dynamicRegistration: true },
          },
          textDocument: {
            completion: { completionItem: { snippetSupport: false } },
            definition: { linkSupport: false },
            publishDiagnostics: {},
          },
        },
        workspaceFolders: [{ uri: this.rootUri, name: this.rootName }],
      },
      30_000,
    );
    this.notify("initialized", {});
    this.notify("workspace/didChangeConfiguration", { settings: SETTINGS });
  }

  waitForSolutionReady(timeoutMs = 60_000): Promise<number> {
    if (this.solutionReadyMs !== null) return Promise.resolve(this.solutionReadyMs);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const waiter: SolutionWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(`workspace/projectInitializationComplete timed out after ${timeoutMs} ms`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  close(): Promise<void> {
    this.closingPromise ??= this.closeOnce();
    return this.closingPromise;
  }

  private async closeOnce() {
    this.closing = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("roslyn-language-server closed"));
    }
    this.pending.clear();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("roslyn-language-server closed"));
    }
    try {
      this.child.stdin.end();
    } catch {
      // Already closed.
    }
    await killTree(this.child);
  }
}

function execText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 5000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function treeRssMb(rows: Map<number, { parent: number; bytes: number }>, rootPid: number): number | null {
  if (!rows.has(rootPid)) return null;
  const children = new Map<number, number[]>();
  for (const [pid, row] of rows) {
    const list = children.get(row.parent) ?? [];
    list.push(pid);
    children.set(row.parent, list);
  }
  let total = 0;
  const stack = [rootPid];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rows.get(pid)?.bytes ?? 0;
    stack.push(...(children.get(pid) ?? []));
  }
  return total / (1024 * 1024);
}

export async function processTreeRssMb(rootPid: number): Promise<number | null> {
  if (process.platform === "win32") {
    const script =
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress";
    const output = await execText("powershell.exe", ["-NoProfile", "-Command", script]);
    const parsed = JSON.parse(output) as unknown;
    const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
    const map = new Map<number, { parent: number; bytes: number }>();
    for (const row of rows) {
      const pid = Number(row.ProcessId ?? row.processId ?? row.processid);
      const parent = Number(row.ParentProcessId ?? row.parentProcessId ?? row.parentprocessid);
      const bytes = Number(row.WorkingSetSize ?? row.workingSetSize ?? row.workingsetsize);
      if (Number.isFinite(pid)) map.set(pid, { parent, bytes: Number.isFinite(bytes) ? bytes : 0 });
    }
    return treeRssMb(map, rootPid);
  }
  const output = await execText("ps", ["-axo", "pid=,ppid=,rss="]);
  const map = new Map<number, { parent: number; bytes: number }>();
  for (const line of output.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const parent = Number(parts[1]);
    const rssKb = Number(parts[2]);
    if (Number.isFinite(pid) && Number.isFinite(parent) && Number.isFinite(rssKb)) {
      map.set(pid, { parent, bytes: rssKb * 1024 });
    }
  }
  return treeRssMb(map, rootPid);
}

export interface MemorySampler {
  sample(): Promise<number | null>;
  stop(): Promise<void>;
  readonly peakMb: number;
  readonly lastMb: number | null;
}

export function startMemorySampler(rootPid: number, intervalMs = 100): MemorySampler {
  let stopped = false;
  let peakMb = 0;
  let lastMb: number | null = null;
  let pending: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;
  const record = (rss: number | null) => {
    if (rss === null) return;
    lastMb = rss;
    peakMb = Math.max(peakMb, rss);
  };
  const tick = async (): Promise<void> => {
    try {
      record(await processTreeRssMb(rootPid));
    } catch {
      // A sampler failure must not break the measured trial; a missing sample fails later.
    }
    if (!stopped) {
      timer = setTimeout(() => {
        pending = tick();
      }, intervalMs);
    }
  };
  pending = tick();
  return {
    async sample() {
      const rss = await processTreeRssMb(rootPid);
      record(rss);
      return rss;
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (pending) await pending;
    },
    get peakMb() {
      return peakMb;
    },
    get lastMb() {
      return lastMb;
    },
  };
}

function completionLabels(result: unknown): string[] {
  const items = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { items?: unknown }).items)
      ? (result as { items: unknown[] }).items
      : [];
  return items
    .map((item) => (item && typeof item === "object" ? (item as { label?: unknown }).label : undefined))
    .filter((label): label is string => typeof label === "string");
}

function locationUris(result: unknown): string[] {
  const items = (Array.isArray(result) ? result : result ? [result] : []) as Array<Record<string, unknown>>;
  const out: string[] = [];
  for (const item of items) {
    const value = item.uri ?? item.targetUri ?? item.path;
    if (typeof value === "string") out.push(value);
  }
  return out;
}

function uriToPath(uri: string): string {
  return uri.startsWith("file:") ? fileURLToPath(uri) : uri;
}

async function completionRequest(
  client: RoslynClient,
  uri: string,
  position: { line: number; character: number },
  timeoutMs = 30_000,
) {
  return client.request(
    "textDocument/completion",
    { textDocument: { uri }, position, context: { triggerKind: 1 } },
    timeoutMs,
  );
}

async function definitionUntil(client: RoslynClient, root: string, uri: string, target: TargetSpec): Promise<string[]> {
  const deadline = performance.now() + 30_000;
  let found: string[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- retry until the loaded project resolves the definition
    const result = await client.request(
      "textDocument/definition",
      { textDocument: { uri }, position: target.definition.position },
      30_000,
    );
    found = locationUris(result).map((value) => relativePath(root, uriToPath(value)));
    if (found.includes(target.definition.expectedFile) || performance.now() >= deadline) return found;
    // oxlint-disable-next-line no-await-in-loop -- wait before retrying the same request
    await sleep(100);
  }
}

export interface RoslynTrialResult {
  metrics: TrialMetrics;
  typingLatenciesMs: number[];
  checks: Record<string, boolean | string>;
}

export async function measureRoslynTrial(options: {
  roslyn: string;
  env: NodeJS.ProcessEnv;
  root: string;
  target: TargetSpec;
  settleMs: number;
}): Promise<RoslynTrialResult> {
  const { roslyn, env, root, target, settleMs } = options;
  const client = new RoslynClient(roslyn, root, env);
  let sampler: MemorySampler | null = null;
  try {
    sampler = startMemorySampler(client.pid, 100);
    await client.initialize();

    const entryPath = join(root, target.entryFile);
    const entryText = readFileSync(entryPath, "utf8");
    const uri = pathToFileURL(entryPath).href;
    client.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "csharp", version: 1, text: entryText },
    });

    const firstLabels = completionLabels(await completionRequest(client, uri, target.firstCompletion.position));
    const firstCompletionMs = performance.now() - client.startedAt();
    if (!firstLabels.includes(target.firstCompletion.expectedLabel)) {
      throw new Error(
        `first completion did not contain ${target.firstCompletion.expectedLabel}: ${firstLabels.slice(0, 10).join(", ")}`,
      );
    }

    const solutionReadyMs = await client.waitForSolutionReady(60_000);
    const definitionPaths = await definitionUntil(client, root, uri, target);
    if (!definitionPaths.includes(target.definition.expectedFile)) {
      throw new Error(
        `definition resolved to ${definitionPaths.join(", ") || "nothing"}, expected ${target.definition.expectedFile}`,
      );
    }

    const lines = entryText.split("\n");
    let version = 1;
    const typingLatenciesMs: number[] = [];
    for (const suffix of target.typing.suffixes) {
      const line = target.typing.prefix + suffix;
      lines[target.typing.line] = line;
      version++;
      const started = performance.now();
      client.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: lines.join("\n") }],
      });
      let labels: string[] = [];
      const deadline = performance.now() + 30_000;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- each keystroke's completion latency is measured sequentially
        const result = await completionRequest(client, uri, {
          line: target.typing.line,
          character: line.length,
        });
        labels = completionLabels(result);
        if (labels.length && (!target.typing.expectedLabel || labels.includes(target.typing.expectedLabel))) break;
        if (performance.now() >= deadline) break;
        // oxlint-disable-next-line no-await-in-loop -- wait before retrying a transiently empty completion
        await sleep(50);
      }
      const latency = performance.now() - started;
      if (!labels.length) throw new Error(`typing completion ${JSON.stringify(suffix)} returned no items`);
      if (target.typing.expectedLabel && !labels.includes(target.typing.expectedLabel)) {
        throw new Error(
          `typing completion ${JSON.stringify(suffix)} did not contain ${target.typing.expectedLabel}: ${labels.slice(0, 10).join(", ")}`,
        );
      }
      typingLatenciesMs.push(latency);
    }

    if (settleMs > 0) await sleep(settleMs);
    const settled = await sampler.sample();
    const peak = sampler.peakMb;
    await sampler.stop();
    sampler = null;
    if (settled === null || !Number.isFinite(settled) || !Number.isFinite(peak) || peak <= 0) {
      throw new Error("could not sample Roslyn process-tree memory");
    }

    return {
      metrics: {
        firstCompletionMs,
        solutionReadyMs,
        completionTypingMs: median(typingLatenciesMs),
        completionTypingP95Ms: percentile(typingLatenciesMs, 95),
        roslynPeakRssMb: peak,
        roslynSettledRssMb: settled,
      },
      typingLatenciesMs,
      checks: {
        firstCompletion: true,
        definition: target.definition.expectedFile,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const tail = client.stderrTail();
    throw new Error(`${message}${tail ? `\nroslyn stderr: ${tail}` : ""}`, { cause: error });
  } finally {
    if (sampler) {
      try {
        await sampler.stop();
      } catch {
        // Preserve the trial error.
      }
    }
    await client.close();
  }
}
