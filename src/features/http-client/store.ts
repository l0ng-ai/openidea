/** HTTP Client state: selected environment per file, responses, history, running request. */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { hostSupports } from "@/platform/hostCommands";
import {
  call,
  commands,
  isCancelled,
  isErrorKind,
  nextRequestId,
  type HttpEnvironmentSource,
  type HttpHistoryEntry,
  type HttpExchange,
  type HttpRequestBlock,
  type HttpScriptResult,
  type HttpStreamEvent,
  type RequestId,
  type RunStep,
} from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { writeClipboardText } from "@/platform/clipboard";
import {
  editorService,
  notifications,
  notifyHttpEnvironmentChanged,
  showServiceView,
  showStatusInfo,
} from "@/workbench/contributions";
import { liveBody, type BodyEvent } from "./liveBody";
import { answerSignIn } from "./signIn";

export const SERVICE_VIEW = "httpClient";
// Same bound as ide_http::history::MAX_ENTRIES. Only recent rows keep their bodies in the UI.
const HISTORY_LIMIT = 100;
const EXCHANGE_LIMIT = 4;
const ENV_KEY = "openidea.httpClient.environments";
const ENV_SOURCE_KEY = "openidea.httpClient.environmentSources";

/** Whether `path` is an HTTP Client public or private environment file. */
export const isEnvironmentFile = (path: string) => /(?:^|\/)http-client(?:\.private)?\.env\.json$/.test(path);

/** Warn when a response handler errored or a `client.test` failed; the HTTP response still shows. */
function notifyScriptResult(script: HttpScriptResult | null | undefined) {
  if (!script) return;
  const failed = script.tests.filter((t) => !t.passed);
  const count = failed.length;
  if (!script.error && !count) return;
  const lines = failed.map((t) => (t.message ? `${t.name}: ${t.message}` : t.name));
  // A later handler can break after an earlier one's tests failed: report both.
  if (script.error) lines.unshift(script.error);
  const failedTitle = count === 1 ? tx("HTTP test failed") : tx`${count} HTTP tests failed`;
  notifications().notify({
    level: "warning",
    title: script.error ? tx("Response handler error") : failedTitle,
    body: lines.join("\n"),
    key: "http-script",
  });
}

function readStoredMap(key: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

interface Running {
  path: string | null;
  index: number;
  request: RequestId;
  /** The request line as written, once parsed. */
  method?: string;
  url?: string;
  /** Live exchange populated once response headers arrive while the body is streaming. */
  live?: HttpExchange;
  /** The page the user signs in on in the browser, while the request waits for that. */
  signInUrl?: string;
}

interface HttpClientState {
  /** Selected environment per request file (absent: none). */
  envByFile: Record<string, string>;
  /** Explicitly selected environment source directory per request file (absent: default). */
  envSourceByFile: Record<string, string>;
  /** Environments available per request file (from its active source). */
  environments: Record<string, string[]>;
  /** Environment sources discovered per request file, ordered nearest first. */
  environmentSources: Record<string, HttpEnvironmentSource[]>;
  /** History entries, newest first (this session's runs included). */
  history: HttpHistoryEntry[];
  /** Loaded exchanges, most recently viewed first. */
  exchanges: HttpExchange[];
  selected: string | null;
  running: Running | null;
  /** Whether the response pane follows the active running/streaming request instead of a history item. */
  viewingLive: boolean;
}

export const useHttpClient = create<HttpClientState>(() => ({
  envByFile: readStoredMap(ENV_KEY),
  envSourceByFile: readStoredMap(ENV_SOURCE_KEY),
  environments: {},
  environmentSources: {},
  history: [],
  exchanges: [],
  selected: null,
  running: null,
  viewingLive: false,
}));

/** The active source among `sources`: the explicit choice if still present, else the nearest one. */
export function activeEnvironmentSource(
  sources: readonly HttpEnvironmentSource[] | undefined,
  chosenSource?: string | null,
): HttpEnvironmentSource | null {
  if (!sources?.length) return null;
  if (chosenSource) {
    const matched = sources.find((src) => src.dir === chosenSource);
    if (matched) return matched;
  }
  return sources[0]!;
}

export function setEnvironment(path: string, env: string | null) {
  let changed = false;
  useHttpClient.setState((s) => {
    const prev = s.envByFile[path] ?? null;
    if (prev === (env ?? null)) return s;
    changed = true;
    const envByFile = { ...s.envByFile };
    if (env) envByFile[path] = env;
    else delete envByFile[path];
    try {
      localStorage.setItem(ENV_KEY, JSON.stringify(envByFile));
    } catch {
      // Per-viewer convenience only.
    }
    return { envByFile };
  });
  if (changed) notifyHttpEnvironmentChanged(path, env ?? null);
}

export function setEnvironmentSource(path: string, dir: string | null) {
  const prevEffectiveEnv = effectiveEnvironment(path);
  let sourceError: string | null = null;
  useHttpClient.setState((s) => {
    const prev = s.envSourceByFile[path] ?? null;
    if (prev === (dir ?? null)) return s;
    const envSourceByFile = { ...s.envSourceByFile };
    if (dir) envSourceByFile[path] = dir;
    else delete envSourceByFile[path];
    try {
      localStorage.setItem(ENV_SOURCE_KEY, JSON.stringify(envSourceByFile));
    } catch {
      // Per-viewer convenience only.
    }
    const sources = s.environmentSources[path];
    if (!sources) return { envSourceByFile };
    const active = activeEnvironmentSource(sources, dir);
    sourceError = active?.error ?? null;
    return {
      envSourceByFile,
      environments: { ...s.environments, [path]: active?.environments ?? [] },
    };
  });
  if (sourceError) {
    notifications().notify({
      level: "warning",
      title: "HTTP Client environments",
      body: sourceError,
      key: "http-env",
    });
  }
  const nextEffectiveEnv = effectiveEnvironment(path);
  if (nextEffectiveEnv !== prevEffectiveEnv) notifyHttpEnvironmentChanged(path, nextEffectiveEnv);
}

let projectGeneration = 0;
const loadSeqByPath = new Map<string, number>();
const inFlightLoads = new Map<string, Promise<string[]>>();

/** Falls back to `httpEnvironments` when talking to an older remote server without `httpEnvironmentSources`. */
async function fetchEnvironmentSources(path: string): Promise<HttpEnvironmentSource[] | null> {
  try {
    return await call(commands.httpEnvironmentSources(path));
  } catch (e) {
    if (
      isErrorKind(e, "notFound") ||
      ((isErrorKind(e, "protocol") || isErrorKind(e, "unavailable")) &&
        e instanceof Error &&
        (e.message.includes("is not available remotely") ||
          e.message.includes("command http_environment_sources is not available")))
    ) {
      return null;
    }
    throw e;
  }
}

export function loadEnvironments(path: string): Promise<string[]> {
  const generation = projectGeneration;
  const seq = (loadSeqByPath.get(path) ?? 0) + 1;
  loadSeqByPath.set(path, seq);
  const isCurrent = () => generation === projectGeneration && loadSeqByPath.get(path) === seq;
  const awaitLatest = (): Promise<string[]> =>
    generation === projectGeneration ? (inFlightLoads.get(path) ?? Promise.resolve([])) : Promise.resolve([]);

  const run = (async (): Promise<string[]> => {
    try {
      const sources = await fetchEnvironmentSources(path);
      if (!isCurrent()) return await awaitLatest();
      if (sources === null) {
        const names = await call(commands.httpEnvironments(path, null));
        if (!isCurrent()) return await awaitLatest();
        useHttpClient.setState((s) => ({ environments: { ...s.environments, [path]: names } }));
        return names;
      }
      const active = activeEnvironmentSource(sources, useHttpClient.getState().envSourceByFile[path]);
      const names = active?.environments ?? [];
      useHttpClient.setState((s) => ({
        environmentSources: { ...s.environmentSources, [path]: sources },
        environments: { ...s.environments, [path]: names },
      }));
      if (active?.error) {
        notifications().notify({
          level: "warning",
          title: "HTTP Client environments",
          body: active.error,
          key: "http-env",
        });
      }
      return names;
    } catch (e) {
      if (!isCurrent()) return await awaitLatest();
      notifications().notify({
        level: "warning",
        title: "HTTP Client environments",
        body: e instanceof Error ? e.message : String(e),
        key: "http-env",
      });
      return [];
    } finally {
      if (isCurrent()) inFlightLoads.delete(path);
    }
  })();

  inFlightLoads.set(path, run);
  return run;
}

/** The explicit environment source directory for `path` if multiple sources exist and it is among them, else null. */
export function effectiveEnvironmentSource(path: string | null, selection?: string | null): string | null {
  if (!path) return null;
  const s = useHttpClient.getState();
  const chosen = selection === undefined ? s.envSourceByFile[path] : selection;
  if (!chosen) return null;
  const sources = s.environmentSources[path];
  if (sources === undefined) return s.environments[path] !== undefined ? null : chosen;
  if (sources.length > 1 && sources.some((src) => src.dir === chosen)) return chosen;
  return null;
}

/** The environment a run of `path` uses: the selected one if it still exists in the active source. */
export function effectiveEnvironment(
  path: string | null,
  selection?: string | null,
  sourceSelection?: string | null,
): string | null {
  if (!path) return null;
  const s = useHttpClient.getState();
  const chosen = selection === undefined ? s.envByFile[path] : selection;
  const sources = s.environmentSources[path];
  const available = sources
    ? (activeEnvironmentSource(sources, sourceSelection === undefined ? s.envSourceByFile[path] : sourceSelection)
        ?.environments ?? [])
    : s.environments[path];
  if (chosen && (!available || available.includes(chosen))) return chosen;
  return null;
}

function rememberExchange(exchange: HttpExchange, recent: HttpExchange[]) {
  return [exchange, ...recent.filter((e) => e.entry.id !== exchange.entry.id)].slice(0, EXCHANGE_LIMIT);
}

export async function refreshHistory() {
  try {
    const history = await call(commands.httpHistory());
    useHttpClient.setState({ history });
  } catch {
    // No project.
  }
}

export async function selectEntry(id: string) {
  const { exchanges } = useHttpClient.getState();
  const cached = exchanges.find((e) => e.entry.id === id);
  if (cached) {
    useHttpClient.setState({ selected: id, viewingLive: false, exchanges: rememberExchange(cached, exchanges) });
    return;
  }
  useHttpClient.setState({ selected: id, viewingLive: false });
  try {
    const ex = await call(commands.httpHistoryGet(id));
    useHttpClient.setState((s) => (s.selected === id ? { exchanges: rememberExchange(ex, s.exchanges) } : s));
  } catch (e) {
    if (useHttpClient.getState().selected !== id) return;
    notifications().notify({
      level: "error",
      title: "Cannot open the response",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Switches the response pane back to the active streaming/running request. */
export function selectRunning() {
  useHttpClient.setState((s) => (s.running ? { viewingLive: true } : s));
}

export async function clearHistory() {
  await call(commands.httpHistoryClear());
  useHttpClient.setState({ history: [], exchanges: [], selected: null });
}

export function parseRequests(text: string): Promise<HttpRequestBlock[]> {
  return call(commands.httpRequests(text));
}

function rememberSent(ex: HttpExchange) {
  useHttpClient.setState((s) => ({
    history: [ex.entry, ...s.history.filter((h) => h.id !== ex.entry.id)].slice(0, HISTORY_LIMIT),
    exchanges: rememberExchange(ex, s.exchanges),
    selected: ex.entry.id,
    viewingLive: false,
  }));
  notifyScriptResult(ex.script);
}

export function notifySendFailed(e: unknown) {
  if (isCancelled(e)) return;
  notifications().notify({
    level: "error",
    title: "Cannot send the request",
    body: e instanceof Error ? e.message : String(e),
    key: "http-run",
  });
}

/** The latest launch. Stop, or a newer one, marks it so a `run` sends nothing further. */
let launch = { stopped: false };

function startLaunch(path: string | null, index: number) {
  stopLaunch();
  const mine = { stopped: false };
  launch = mine;
  useHttpClient.setState({ running: { path, index, request: nextRequestId() }, viewingLive: true });
  return mine;
}

/** True when a remote server predates `http_execute_stream` and needs the legacy `http_execute` call. */
function isStreamUnavailable(e: unknown): boolean {
  // Only an answer given before the request was sent: anything else would send it a second time.
  return (
    (isErrorKind(e, "protocol") || isErrorKind(e, "unavailable")) &&
    e instanceof Error &&
    e.message.startsWith("command http_execute_stream is not available")
  );
}

/** Applies one streamed header or body-chunk update to the active running exchange. */
function applyStreamEvent(request: RequestId, path: string | null, startedAt: number, event: BodyEvent) {
  useHttpClient.setState((s) => {
    if (s.running?.request !== request) return s;
    if (event.type === "head") {
      const live: HttpExchange = {
        entry: {
          id: `live-${request}`,
          timeMs: startedAt,
          name: event.request.name,
          method: event.request.method,
          url: event.request.url,
          status: event.status,
          totalMs: event.ttfbMs,
          file: path,
          error: null,
        },
        request: event.request,
        response: {
          status: event.status,
          statusText: event.statusText,
          version: event.version,
          headers: event.headers,
          contentType: event.contentType,
          redirects: event.redirects,
          body: event.binary ? null : "",
          size: 0,
          truncated: false,
          stopped: false,
          ttfbMs: event.ttfbMs,
          totalMs: event.ttfbMs,
        },
      };
      return { running: { ...s.running, live } };
    }
    const prev = s.running.live;
    if (!prev?.response) return s;
    const prevResponse = prev.response;
    const nextSize = event.size ?? prevResponse.size ?? 0;
    const nextTotalMs = event.elapsedMs ?? prevResponse.totalMs;
    let nextBody = prevResponse.body;
    if (event.text != null) {
      nextBody = (prevResponse.body ?? "") + event.text;
    } else if (prevResponse.body === "" && !event.truncated && nextSize > 0) {
      nextBody = null;
    }
    const live: HttpExchange = {
      ...prev,
      entry: { ...prev.entry, totalMs: nextTotalMs },
      response: {
        ...prevResponse,
        body: nextBody,
        size: nextSize,
        truncated: event.truncated,
        totalMs: nextTotalMs,
      },
    };
    return { running: { ...s.running, live } };
  });
}

/** Sends one request, streaming when the host supports it and falling back to `httpExecute` on older remotes. */
async function executeRequest(
  request: RequestId,
  path: string | null,
  text: string,
  index: number,
  env: string | null,
  envPath: string | null,
  overrides: [string, string][],
  envDir: string | null,
  generation: number,
): Promise<HttpExchange> {
  if (!hostSupports("http_execute_stream")) {
    return await call(commands.httpExecute(request, path, text, index, env, envPath, overrides, envDir));
  }
  const startedAt = Date.now();
  const live = liveBody((event) => {
    if (generation === projectGeneration) applyStreamEvent(request, path, startedAt, event);
  });
  const signIn = new AbortController();
  const showSignIn = (signInUrl?: string) =>
    useHttpClient.setState((s) => (s.running?.request === request ? { running: { ...s.running, signInUrl } } : s));
  const channel = new Channel<HttpStreamEvent>((event) => {
    if (event.type === "signIn") void answerSignIn(event, showSignIn, signIn.signal).finally(() => showSignIn());
    else live.push(event);
  });
  try {
    return await call(commands.httpExecuteStream(request, path, text, index, env, envPath, overrides, envDir, channel));
  } catch (e) {
    if (isStreamUnavailable(e)) {
      return await call(commands.httpExecute(request, path, text, index, env, envPath, overrides, envDir));
    }
    throw e;
  } finally {
    live.dispose();
    signIn.abort();
  }
}

/** One request. `envPath` is the file whose environment applies (`null`: this file). */
async function sendRequest(
  path: string | null,
  text: string,
  index: number,
  env: string | null,
  envPath: string | null,
  overrides: [string, string][],
  envDir: string | null,
  running: { path: string | null; index: number },
  pending?: { method: string; url: string },
): Promise<boolean> {
  const request = nextRequestId();
  useHttpClient.setState({
    running: { path: running.path, index: running.index, request, method: pending?.method, url: pending?.url },
    viewingLive: true,
  });
  showServiceView(SERVICE_VIEW, false);
  try {
    const generation = projectGeneration;
    const ex = await executeRequest(request, path, text, index, env, envPath, overrides, envDir, generation);
    if (generation !== projectGeneration) return false;
    rememberSent(ex);
    // A transport error is recorded on the exchange and does not stop a `run`.
    return true;
  } catch (e) {
    notifySendFailed(e);
    return false;
  }
}

export async function ensureEnvironmentsLoaded(path: string | null): Promise<void> {
  if (!path) return;
  const pending = inFlightLoads.get(path);
  if (pending) {
    await pending;
    return;
  }
  const s = useHttpClient.getState();
  if (!s.environmentSources[path] && !s.environments[path]) await loadEnvironments(path);
}

async function environmentFor(
  path: string | null,
  batchEnvironment: string | null | undefined,
  batchSource: string | null | undefined,
): Promise<{ env: string | null; envDir: string | null }> {
  if (batchEnvironment === undefined || batchSource === undefined) await ensureEnvironmentsLoaded(path);
  const envDir = batchSource === undefined ? effectiveEnvironmentSource(path) : batchSource;
  const env = batchEnvironment === undefined ? effectiveEnvironment(path, undefined, envDir) : batchEnvironment;
  return { env, envDir };
}

/** Expands a `run` and sends each step. `running` stays on the caller's file and line. */
async function runDirective(
  path: string | null,
  text: string,
  index: number,
  batchEnvironment: string | null | undefined,
  batchSource: string | null | undefined,
  mine: { stopped: boolean },
): Promise<boolean> {
  const request = nextRequestId();
  useHttpClient.setState({ running: { path, index, request } });
  let steps: RunStep[];
  try {
    steps = await call(commands.httpRunSteps(request, path, text, index));
  } catch (e) {
    if (!mine.stopped) notifySendFailed(e);
    return false;
  }
  if (mine.stopped) return false;
  const { env, envDir } = await environmentFor(path, batchEnvironment, batchSource);
  for (const step of steps) {
    if (mine.stopped) return false;
    // oxlint-disable-next-line no-await-in-loop -- the pending line needs this step's method before it is sent
    const blocks = await parseRequests(step.text).catch(() => []);
    if (mine.stopped) return false;
    const block = blocks.find((item) => item.index === step.index);
    // oxlint-disable-next-line no-await-in-loop -- steps run in order; a failure stops the rest
    const sent = await sendRequest(
      step.file,
      step.text,
      step.index,
      env,
      path,
      step.overrides,
      envDir,
      { path, index },
      block ? { method: block.method, url: block.url } : undefined,
    );
    // A step that answered as Stop was pressed still ends the run.
    if (!sent || mine.stopped) return false;
  }
  return !mine.stopped;
}

/** The same launch owns preparation, expansion and every send until the batch ends. */
async function runSelection(
  path: string | null,
  text: string,
  index?: number,
  batchEnvironment?: string | null,
  batchSource?: string | null,
): Promise<boolean> {
  const mine = startLaunch(path, index ?? 0);
  const state = useHttpClient.getState();
  const selection = path ? (state.envByFile[path] ?? null) : null;
  const sourceSelection = path ? (state.envSourceByFile[path] ?? null) : null;
  try {
    const blocks = await parseRequests(text);
    if (mine.stopped || !blocks.length) return false;
    if (index === undefined) {
      await ensureEnvironmentsLoaded(path);
      if (mine.stopped) return false;
      batchSource = effectiveEnvironmentSource(path, sourceSelection);
      batchEnvironment = effectiveEnvironment(path, selection, batchSource);
    }
    for (const block of blocks) {
      if (index !== undefined && index !== block.index) continue;
      if (mine.stopped) return false;
      if (block.kind === "run") {
        // oxlint-disable-next-line no-await-in-loop -- entries run sequentially
        if (!(await runDirective(path, text, block.index, batchEnvironment, batchSource, mine))) return false;
      } else {
        // oxlint-disable-next-line no-await-in-loop -- load only for an individual request
        const { env, envDir } = await environmentFor(path, batchEnvironment, batchSource);
        if (mine.stopped) return false;
        // oxlint-disable-next-line no-await-in-loop -- preserve request order
        if (!(await sendRequest(path, text, block.index, env, null, [], envDir, { path, index: block.index }, block)))
          return false;
      }
    }
    return !mine.stopped && (index === undefined || blocks.some((b) => b.index === index));
  } catch (e) {
    if (!mine.stopped) notifySendFailed(e);
    return false;
  } finally {
    if (launch === mine) useHttpClient.setState({ running: null, viewingLive: false });
  }
}

export function runRequest(
  path: string | null,
  text: string,
  index: number,
  batchEnvironment?: string | null,
): Promise<boolean> {
  return runSelection(path, text, index, batchEnvironment);
}

/** Convert to cURL and Copy: request `index` of `text`, with the file's environment applied. */
export async function copyAsCurl(path: string | null, text: string, index: number): Promise<void> {
  const generation = projectGeneration;
  try {
    await ensureEnvironmentsLoaded(path);
    if (generation !== projectGeneration) return;
    const envDir = effectiveEnvironmentSource(path);
    const curl = await call(
      commands.httpCurl(path, text, index, effectiveEnvironment(path, undefined, envDir), envDir),
    );
    if (generation !== projectGeneration) return;
    await writeClipboardText(curl);
    if (generation !== projectGeneration) return;
    showStatusInfo(tx("The request was copied as a cURL command"));
  } catch (e) {
    if (generation !== projectGeneration) return;
    notifications().notify({
      level: "error",
      title: "Cannot convert the request to cURL",
      body: e instanceof Error ? e.message : String(e),
      key: "http-curl",
    });
  }
}

/** A pasted `curl …` command as request text; null when it isn't one. */
export function requestFromCurl(command: string): Promise<string | null> {
  return commands.httpFromCurl(command);
}

/** Add Environment to Public / Private File: opens the env file that applies to `path`, created if missing. */
export async function openEnvironmentFile(path: string, isPrivate: boolean): Promise<void> {
  const generation = projectGeneration;
  try {
    await ensureEnvironmentsLoaded(path);
    if (generation !== projectGeneration) return;
    const file = await call(commands.httpEnvironmentFile(path, isPrivate, effectiveEnvironmentSource(path)));
    if (generation !== projectGeneration) return;
    await editorService().openFile(file, { focus: true });
    void loadEnvironments(path);
  } catch (e) {
    if (generation !== projectGeneration) return;
    notifications().notify({
      level: "error",
      title: "Cannot create the environment file",
      body: e instanceof Error ? e.message : String(e),
      key: "http-env-file",
    });
  }
}

/** Runs every request of the file in order with the starting environment. */
export async function runAll(path: string | null, text: string): Promise<void> {
  await runSelection(path, text);
}

function stopLaunch() {
  launch.stopped = true;
  const r = useHttpClient.getState().running;
  if (r) void commands.cancelRequest(r.request);
}

export function cancelRunning() {
  stopLaunch();
}

/** The window switched projects: history, responses and environments belong to the previous one. */
export function resetHttpClient() {
  projectGeneration++;
  loadSeqByPath.clear();
  inFlightLoads.clear();
  cancelRunning();
  useHttpClient.setState({
    environments: {},
    environmentSources: {},
    history: [],
    exchanges: [],
    selected: null,
    running: null,
    viewingLive: false,
  });
}
