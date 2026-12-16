import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { ConsoleModel } from "./console";
import { buildTomcatArtifact, isTomcatStartupLine, tomcatDeploymentConfigs, tomcatDeploymentUrl } from "./tomcat";
import {
  isTomcatDeployingLine,
  tomcatDeployErrorDescriptor,
  tomcatDeployingDescriptor,
  tomcatFailedContext,
  tomcatFinishedDeployment,
  tomcatUndeployingContext,
} from "./tomcatDeploymentLines";

export type TomcatTabId = "server" | "deployment" | "localhost" | "catalina";
export type TomcatLogKind = "catalina" | "localhost";
export type TomcatDeploymentStatus = "pending" | "deploying" | "deployed" | "undeploying" | "undeployed" | "failed";

export interface TomcatDeploymentItem {
  index: number;
  name: string;
  deployment: string;
  contextPath: string;
  descriptorName: string;
  url: string;
  status: TomcatDeploymentStatus;
  durationMs?: number;
  error?: string;
  busy?: boolean;
  awaiting?: "deploy" | "redeploy" | "undeploy";
}

export interface TomcatDeploymentLogEntry {
  id: number;
  time: string;
  level: "info" | "success" | "error";
  text: string;
}

export interface TomcatSessionState {
  generation: number;
  serverReady: boolean;
  startupMs?: number;
  activeTab: TomcatTabId;
  deployments: TomcatDeploymentItem[];
  log: TomcatDeploymentLogEntry[];
}

export interface TomcatLogBuffer {
  model: ConsoleModel;
  file: string | null;
  offset: number;
  version: number;
  polling: boolean;
  lastError: string | null;
}

export const useTomcatSessions = create<{ sessions: Record<string, TomcatSessionState> }>(() => ({
  sessions: {},
}));

export const useTomcatLogVersions = create<{ versions: Record<string, number> }>(() => ({
  versions: {},
}));

const logBuffers = new Map<string, TomcatLogBuffer>();
let logEntrySeq = 0;
const DEPLOYMENT_TIMEOUT_MS = 45_000;
const operationTimers = new Map<string, ReturnType<typeof setTimeout>>();
const earlyDeploymentLines = new Map<string, string[]>();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function logBufferKey(sessionId: string, generation: number, logKind: TomcatLogKind): string {
  return `${sessionId}:${generation}:${logKind}`;
}

function nowTimeLabel(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalizeContextPath(dep: RunConfig): string {
  const p = dep.params ?? {};
  if (p.contextPath) return p.contextPath;
  const name =
    p.artifactName ||
    p.deploymentPath
      ?.replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\.war$/i, "") ||
    "";
  return !name || name === "ROOT" ? "/" : `/${name}`;
}

function descriptorForContext(contextPath: string): string {
  if (!contextPath || contextPath === "/") return "ROOT";
  return contextPath.replace(/^\/+/, "").replace(/\//g, "#");
}

function deploymentLabel(dep: RunConfig, fallbackName: string): string {
  const p = dep.params ?? {};
  if (p.artifactName?.trim()) return p.artifactName.trim();
  if (p.deploymentPath?.trim()) {
    const base = p.deploymentPath.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop();
    if (base) return base;
  }
  if (p.artifact?.trim()) return p.artifact.trim();
  return fallbackName;
}

function initialDeployments(config: RunConfig): TomcatDeploymentItem[] {
  return tomcatDeploymentConfigs(config).map((dep, index) => {
    const contextPath = normalizeContextPath(dep);
    return {
      index,
      name: deploymentLabel(dep, config.name),
      deployment: dep.params?.deployment ?? "artifact",
      contextPath,
      descriptorName: descriptorForContext(contextPath),
      url: tomcatDeploymentUrl(config, dep, index),
      status: "pending",
    };
  });
}

function clearSessionLogBuffers(sessionId: string) {
  const prefix = `${sessionId}:`;
  const removedKeys: string[] = [];
  for (const key of logBuffers.keys()) {
    if (key.startsWith(prefix)) {
      logBuffers.delete(key);
      removedKeys.push(key);
    }
  }
  if (removedKeys.length) {
    useTomcatLogVersions.setState((s) => {
      const versions = { ...s.versions };
      for (const k of removedKeys) delete versions[k];
      return { versions };
    });
  }
}

function bumpLogVersion(key: string, buf: TomcatLogBuffer) {
  buf.version += 1;
  useTomcatLogVersions.setState((s) => ({
    versions: { ...s.versions, [key]: buf.version },
  }));
}

function appendLog(
  entries: readonly TomcatDeploymentLogEntry[],
  level: TomcatDeploymentLogEntry["level"],
  text: string,
): TomcatDeploymentLogEntry[] {
  const next = [...entries, { id: ++logEntrySeq, time: nowTimeLabel(), level, text }];
  return next.length > 300 ? next.slice(-300) : next;
}

function updateSession(sessionId: string, updater: (current: TomcatSessionState) => TomcatSessionState): void {
  useTomcatSessions.setState((s) => {
    const current = s.sessions[sessionId];
    if (!current) return s;
    return { sessions: { ...s.sessions, [sessionId]: updater(current) } };
  });
}

function ensureSession(sessionId: string, config: RunConfig): TomcatSessionState {
  const existing = useTomcatSessions.getState().sessions[sessionId];
  if (existing) return existing;
  initTomcatSession(sessionId, config, 0);
  return useTomcatSessions.getState().sessions[sessionId]!;
}

export function initTomcatSession(sessionId: string, config: RunConfig, generation: number): void {
  clearSessionLogBuffers(sessionId);
  clearOperationTimers(sessionId);
  earlyDeploymentLines.delete(sessionId);
  const prevTab = useTomcatSessions.getState().sessions[sessionId]?.activeTab ?? "server";
  const initial: TomcatSessionState = {
    generation,
    serverReady: false,
    activeTab: prevTab,
    deployments: initialDeployments(config),
    log: [
      {
        id: ++logEntrySeq,
        time: nowTimeLabel(),
        level: "info",
        text: tx`Starting Tomcat server ${config.name}…`,
      },
    ],
  };
  useTomcatSessions.setState((s) => ({
    sessions: { ...s.sessions, [sessionId]: initial },
  }));
}

export function setTomcatActiveTab(sessionId: string, activeTab: TomcatTabId): void {
  updateSession(sessionId, (cur) => (cur.activeTab === activeTab ? cur : { ...cur, activeTab }));
}

export function clearTomcatDeploymentLog(sessionId: string): void {
  updateSession(sessionId, (cur) => ({ ...cur, log: [] }));
}

function parseMs(raw: string): number | undefined {
  const n = Number(raw.replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

export function onTomcatOutputLine(sessionId: string, config: RunConfig, rawLine: string, replay = false): void {
  const session = ensureSession(sessionId, config);
  const line = rawLine.replace(ANSI_RE, "").trim();
  if (!line) return;

  // An artifact's actual context can become known only once the backend has prepared its WAR.
  const rememberEarlyLine = (descriptor: string) => {
    if (replay || session.deployments.some((d) => d.descriptorName === descriptor)) return;
    const lines = earlyDeploymentLines.get(sessionId) ?? [];
    if (lines.length === 100) lines.shift();
    lines.push(line);
    earlyDeploymentLines.set(sessionId, lines);
  };
  const deploying = isTomcatDeployingLine(line) ? tomcatDeployingDescriptor(line) : undefined;
  if (deploying !== undefined) {
    const descriptor = deploying;
    rememberEarlyLine(descriptor);
    updateSession(sessionId, (cur) => {
      const target = cur.deployments.find((d) => d.descriptorName === descriptor);
      if (!target) return cur;
      return {
        ...cur,
        deployments: cur.deployments.map((d) =>
          d.descriptorName === descriptor ? { ...d, status: "deploying", error: undefined, durationMs: undefined } : d,
        ),
        log: appendLog(cur.log, "info", tx`Deploying ${target.name} (${target.contextPath})…`),
      };
    });
    return;
  }

  const finished = tomcatFinishedDeployment(line);
  if (finished) {
    const descriptor = finished.descriptor;
    rememberEarlyLine(descriptor);
    const durationMs = parseMs(finished.durationMs);
    updateSession(sessionId, (cur) => {
      const target = cur.deployments.find((d) => d.descriptorName === descriptor);
      if (!target || target.status === "failed") return cur;
      const ms = durationMs ?? 0;
      return {
        ...cur,
        deployments: cur.deployments.map((d) =>
          d.descriptorName === descriptor
            ? { ...d, status: "deployed", durationMs, error: undefined, busy: false, awaiting: undefined }
            : d,
        ),
        log: appendLog(cur.log, "success", tx`Deployed ${target.name} in ${ms} ms`),
      };
    });
    return;
  }

  const failed = tomcatDeployErrorDescriptor(line);
  const failedContext = tomcatFailedContext(line);
  if (failed !== undefined || failedContext !== undefined) {
    const descriptor = failed ?? descriptorForContext(failedContext || "/");
    rememberEarlyLine(descriptor);
    updateSession(sessionId, (cur) => {
      const target = cur.deployments.find((d) => d.descriptorName === descriptor);
      if (!target) return cur;
      return {
        ...cur,
        deployments: cur.deployments.map((d) =>
          d === target ? { ...d, status: "failed", error: line, busy: false, awaiting: undefined } : d,
        ),
        log: appendLog(cur.log, "error", tx`Failed to deploy ${target.name}`),
      };
    });
    return;
  }

  const undeploying = tomcatUndeployingContext(line);
  if (undeploying !== undefined) {
    const ctx = undeploying || "/";
    rememberEarlyLine(descriptorForContext(ctx));
    updateSession(sessionId, (cur) => {
      const target = cur.deployments.find((d) => d.contextPath === ctx);
      if (!target) return cur;
      return {
        ...cur,
        deployments: cur.deployments.map((d) =>
          d === target
            ? {
                ...d,
                status: d.awaiting === "redeploy" ? "deploying" : "undeployed",
                durationMs: undefined,
                error: undefined,
                busy: d.awaiting === "redeploy",
                awaiting: d.awaiting === "redeploy" ? "redeploy" : undefined,
              }
            : d,
        ),
        log: appendLog(cur.log, "info", tx`Undeployed ${target.name} (${target.contextPath})`),
      };
    });
    return;
  }

  const startup = /Server startup in \[?([0-9,]+)\]? (?:ms|milliseconds)\b/i.exec(line);
  if (isTomcatStartupLine(line)) {
    const startupMs = startup ? parseMs(startup[1]!) : undefined;
    updateSession(sessionId, (cur) => ({
      ...cur,
      serverReady: true,
      startupMs,
      log: appendLog(
        cur.log,
        "success",
        startupMs == null ? tx("Connected to server") : tx`Connected to server (${startupMs} ms)`,
      ),
    }));
    if (earlyDeploymentLines.has(sessionId)) void refreshTomcatDeployments(sessionId, config);
  }
}

export function onTomcatSessionExit(sessionId: string, exitCode: number | null, stopped: boolean): void {
  clearOperationTimers(sessionId);
  earlyDeploymentLines.delete(sessionId);
  updateSession(sessionId, (cur) => {
    const text = stopped
      ? tx`Server stopped`
      : exitCode === 0 || exitCode === null
        ? tx`Server disconnected`
        : tx`Server exited with code ${exitCode}`;
    const level: TomcatDeploymentLogEntry["level"] = stopped || exitCode === 0 || exitCode === null ? "info" : "error";
    return {
      ...cur,
      serverReady: false,
      deployments: cur.deployments.map((d) => ({
        ...d,
        status: d.status === "failed" || (d.status === "deploying" && !stopped) ? "failed" : "undeployed",
        busy: false,
        awaiting: undefined,
        durationMs: undefined,
      })),
      log: appendLog(cur.log, level, text),
    };
  });
}

export async function refreshTomcatDeployments(sessionId: string, config: RunConfig): Promise<void> {
  if (!isTauri()) return;
  const generation = useTomcatSessions.getState().sessions[sessionId]?.generation;
  try {
    const states = await call(commands.runTomcatDeployments(config));
    const depConfigs = tomcatDeploymentConfigs(config);
    updateSession(sessionId, (cur) =>
      cur.generation !== generation
        ? cur
        : {
            ...cur,
            deployments: cur.deployments.map((item) => {
              const info = states.find((state) => state.index === item.index);
              if (!info || item.busy) return item;
              return {
                ...item,
                ...info,
                url: tomcatDeploymentUrl(config, depConfigs[item.index] ?? config, item.index, info.contextPath),
              };
            }),
          },
    );
    const latest = useTomcatSessions.getState().sessions[sessionId];
    if (latest?.generation === generation && latest?.serverReady) {
      const early = earlyDeploymentLines.get(sessionId) ?? [];
      earlyDeploymentLines.delete(sessionId);
      for (const line of early) onTomcatOutputLine(sessionId, config, line, true);
    }
  } catch {
    /* server base directory may not be prepared yet */
  }
}

function clearOperationTimers(sessionId: string) {
  for (const [key, timer] of operationTimers) {
    if (!key.startsWith(`${sessionId}:`)) continue;
    clearTimeout(timer);
    operationTimers.delete(key);
  }
}

export async function runTomcatDeploymentOp(
  sessionId: string,
  config: RunConfig,
  index: number,
  action: "deploy" | "redeploy" | "undeploy",
): Promise<void> {
  const cur = ensureSession(sessionId, config);
  const item = cur.deployments.find((d) => d.index === index);
  if (!cur.serverReady || !item || item.busy) return;
  const key = `${sessionId}:${index}`;
  const pendingText =
    action === "undeploy"
      ? tx`Undeploying ${item.name} (${item.contextPath})…`
      : action === "redeploy"
        ? tx`Redeploying ${item.name} (${item.contextPath})…`
        : tx`Deploying ${item.name} (${item.contextPath})…`;

  clearTimeout(operationTimers.get(key));
  operationTimers.delete(key);
  updateSession(sessionId, (s) => ({
    ...s,
    deployments: s.deployments.map((d) =>
      d.index === index ? { ...d, busy: true, awaiting: action, error: undefined } : d,
    ),
    log: appendLog(s.log, "info", pendingText),
  }));

  const stillPending = (s: TomcatSessionState) =>
    s.generation === cur.generation &&
    s.serverReady &&
    s.deployments.some((d) => d.index === index && d.awaiting === action);
  try {
    if (action !== "undeploy")
      await buildTomcatArtifact(config, { deploymentIndex: index, fullWar: action === "redeploy" });
    const state = useTomcatSessions.getState().sessions[sessionId];
    if (!state || !stillPending(state)) return;
    const res = await call(commands.runTomcatDeploymentAction(config, index, action));
    updateSession(sessionId, (s) => {
      if (!stillPending(s)) return s;
      return {
        ...s,
        deployments: s.deployments.map((d) =>
          d.index === index
            ? {
                ...d,
                name: res.name,
                deployment: res.deployment,
                contextPath: res.contextPath,
                descriptorName: res.descriptorName,
                status: action === "undeploy" ? "undeploying" : "deploying",
                durationMs: undefined,
              }
            : d,
        ),
      };
    });
    const after = useTomcatSessions.getState().sessions[sessionId];
    if (!after || !stillPending(after)) return;
    operationTimers.set(
      key,
      setTimeout(() => {
        operationTimers.delete(key);
        updateSession(sessionId, (s) => {
          if (!stillPending(s)) return s;
          const error = tx`Tomcat did not confirm the deployment change for ${item.name}.`;
          return {
            ...s,
            deployments: s.deployments.map((d) =>
              d.index === index ? { ...d, status: "pending", busy: false, awaiting: undefined, error } : d,
            ),
            log: appendLog(s.log, "error", error),
          };
        });
      }, DEPLOYMENT_TIMEOUT_MS),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    updateSession(sessionId, (s) => {
      if (!stillPending(s)) return s;
      return {
        ...s,
        deployments: s.deployments.map((d) =>
          d.index === index ? { ...d, busy: false, awaiting: undefined, error: message } : d,
        ),
        log: appendLog(s.log, "error", message),
      };
    });
  }
}

export function tomcatLogBuffer(sessionId: string, generation: number, logKind: TomcatLogKind): TomcatLogBuffer {
  const key = logBufferKey(sessionId, generation, logKind);
  let buf = logBuffers.get(key);
  if (!buf) {
    buf = {
      model: new ConsoleModel(),
      file: null,
      offset: 0,
      version: 0,
      polling: false,
      lastError: null,
    };
    logBuffers.set(key, buf);
  }
  return buf;
}

export function clearTomcatLog(sessionId: string, generation: number, logKind: TomcatLogKind): void {
  const key = logBufferKey(sessionId, generation, logKind);
  const buf = tomcatLogBuffer(sessionId, generation, logKind);
  buf.model.clear();
  bumpLogVersion(key, buf);
}

export async function pollTomcatLog(
  sessionId: string,
  generation: number,
  config: RunConfig,
  logKind: TomcatLogKind,
): Promise<void> {
  if (!isTauri()) return;
  const key = logBufferKey(sessionId, generation, logKind);
  const buf = tomcatLogBuffer(sessionId, generation, logKind);
  if (buf.polling) return;
  buf.polling = true;
  try {
    const chunk = await call(commands.runTomcatLog(config, logKind, buf.file, buf.offset));
    if (logBuffers.get(key) !== buf) return;
    let changed = false;
    const nextFile = chunk.file ?? null;
    if (buf.file !== nextFile) {
      buf.file = nextFile;
      changed = true;
    }
    if (chunk.reset) {
      buf.model.clear();
      changed = true;
    }
    if (chunk.text) {
      buf.model.append({ kind: "stdout", text: chunk.text });
      buf.model.flush();
      changed = true;
    }
    buf.offset = chunk.nextOffset;
    if (buf.lastError !== null) {
      buf.lastError = null;
      changed = true;
    }
    if (changed) bumpLogVersion(key, buf);
  } catch (e) {
    if (logBuffers.get(key) !== buf) return;
    const msg = e instanceof Error ? e.message : String(e);
    if (buf.lastError !== msg) {
      buf.lastError = msg;
      bumpLogVersion(key, buf);
    }
  } finally {
    buf.polling = false;
  }
}

export function disposeTomcatSession(sessionId: string): void {
  clearSessionLogBuffers(sessionId);
  clearOperationTimers(sessionId);
  earlyDeploymentLines.delete(sessionId);
  useTomcatSessions.setState((s) => {
    if (!(sessionId in s.sessions)) return s;
    const sessions = { ...s.sessions };
    delete sessions[sessionId];
    return { sessions };
  });
}

export function resetTomcatSessions(): void {
  for (const timer of operationTimers.values()) clearTimeout(timer);
  operationTimers.clear();
  earlyDeploymentLines.clear();
  logBuffers.clear();
  useTomcatLogVersions.setState({ versions: {} });
  useTomcatSessions.setState({ sessions: {} });
}
