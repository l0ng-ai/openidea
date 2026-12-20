/** HTTP Client state: selected environment per file, responses, history, running request. */
import { create } from "zustand";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type HttpHistoryEntry,
  type HttpExchange,
  type HttpRequestBlock,
  type HttpScriptResult,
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

export const SERVICE_VIEW = "httpClient";
// Same bound as ide_http::history::MAX_ENTRIES. Only recent rows keep their bodies in the UI.
const HISTORY_LIMIT = 100;
const EXCHANGE_LIMIT = 4;
const ENV_KEY = "openidea.httpClient.environments";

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

function readEnvChoices(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ENV_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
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
}

interface HttpClientState {
  /** Selected environment per request file (absent: none). */
  envByFile: Record<string, string>;
  /** Environments available per request file. */
  environments: Record<string, string[]>;
  /** History entries, newest first (this session's runs included). */
  history: HttpHistoryEntry[];
  /** Loaded exchanges, most recently viewed first. */
  exchanges: HttpExchange[];
  selected: string | null;
  running: Running | null;
}

export const useHttpClient = create<HttpClientState>(() => ({
  envByFile: readEnvChoices(),
  environments: {},
  history: [],
  exchanges: [],
  selected: null,
  running: null,
}));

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

let projectGeneration = 0;

export async function loadEnvironments(path: string): Promise<string[]> {
  const generation = projectGeneration;
  try {
    const names = await call(commands.httpEnvironments(path));
    if (generation !== projectGeneration) return [];
    useHttpClient.setState((s) => ({ environments: { ...s.environments, [path]: names } }));
    return names;
  } catch (e) {
    if (generation !== projectGeneration) return [];
    notifications().notify({
      level: "warning",
      title: "HTTP Client environments",
      body: e instanceof Error ? e.message : String(e),
      key: "http-env",
    });
    return [];
  }
}

/** The environment a run of `path` uses: the selected one if it still exists. */
export function effectiveEnvironment(path: string | null, selection?: string | null): string | null {
  if (!path) return null;
  const s = useHttpClient.getState();
  const chosen = selection === undefined ? s.envByFile[path] : selection;
  const available = s.environments[path];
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
    useHttpClient.setState({ selected: id, exchanges: rememberExchange(cached, exchanges) });
    return;
  }
  useHttpClient.setState({ selected: id });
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
  useHttpClient.setState({ running: { path, index, request: nextRequestId() } });
  return mine;
}

/** One request. `envPath` is the file whose environment applies (`null`: this file). */
async function sendRequest(
  path: string | null,
  text: string,
  index: number,
  env: string | null,
  envPath: string | null,
  overrides: [string, string][],
  running: { path: string | null; index: number },
  pending?: { method: string; url: string },
): Promise<boolean> {
  const request = nextRequestId();
  useHttpClient.setState({
    running: { path: running.path, index: running.index, request, method: pending?.method, url: pending?.url },
  });
  showServiceView(SERVICE_VIEW, false);
  try {
    const generation = projectGeneration;
    const ex = await call(commands.httpExecute(request, path, text, index, env, envPath, overrides));
    if (generation !== projectGeneration) return false;
    rememberSent(ex);
    // A transport error is recorded on the exchange and does not stop a `run`.
    return true;
  } catch (e) {
    notifySendFailed(e);
    return false;
  }
}

async function environmentFor(
  path: string | null,
  batchEnvironment: string | null | undefined,
): Promise<string | null> {
  if (batchEnvironment === undefined && path && !useHttpClient.getState().environments[path])
    await loadEnvironments(path);
  return batchEnvironment === undefined ? effectiveEnvironment(path) : batchEnvironment;
}

/** Expands a `run` and sends each step. `running` stays on the caller's file and line. */
async function runDirective(
  path: string | null,
  text: string,
  index: number,
  batchEnvironment: string | null | undefined,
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
  const env = await environmentFor(path, batchEnvironment);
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
): Promise<boolean> {
  const mine = startLaunch(path, index ?? 0);
  const selection = path ? (useHttpClient.getState().envByFile[path] ?? null) : null;
  try {
    const blocks = await parseRequests(text);
    if (mine.stopped || !blocks.length) return false;
    if (index === undefined) {
      if (path && !useHttpClient.getState().environments[path]) await loadEnvironments(path);
      if (mine.stopped) return false;
      batchEnvironment = effectiveEnvironment(path, selection);
    }
    for (const block of blocks) {
      if (index !== undefined && index !== block.index) continue;
      if (mine.stopped) return false;
      if (block.kind === "run") {
        // oxlint-disable-next-line no-await-in-loop -- entries run sequentially
        if (!(await runDirective(path, text, block.index, batchEnvironment, mine))) return false;
      } else {
        // oxlint-disable-next-line no-await-in-loop -- load only for an individual request
        const env = await environmentFor(path, batchEnvironment);
        if (mine.stopped) return false;
        // oxlint-disable-next-line no-await-in-loop -- preserve request order
        if (!(await sendRequest(path, text, block.index, env, null, [], { path, index: block.index }, block)))
          return false;
      }
    }
    return !mine.stopped && (index === undefined || blocks.some((b) => b.index === index));
  } catch (e) {
    if (!mine.stopped) notifySendFailed(e);
    return false;
  } finally {
    if (launch === mine) useHttpClient.setState({ running: null });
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
    if (path && !useHttpClient.getState().environments[path]) await loadEnvironments(path);
    if (generation !== projectGeneration) return;
    const curl = await call(commands.httpCurl(path, text, index, effectiveEnvironment(path)));
    if (generation !== projectGeneration) return;
    await writeClipboardText(curl);
    if (generation !== projectGeneration) return;
    showStatusInfo("The request was copied as a cURL command");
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
  try {
    const file = await call(commands.httpEnvironmentFile(path, isPrivate));
    await editorService().openFile(file, { focus: true });
    void loadEnvironments(path);
  } catch (e) {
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
  cancelRunning();
  useHttpClient.setState({ environments: {}, history: [], exchanges: [], selected: null, running: null });
}
