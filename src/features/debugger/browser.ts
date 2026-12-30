/**
 * JavaScript Debug: js-debug starts Chrome or Edge on a URL and debugs the page's scripts
 * in their sources (through source maps), like WebStorm's JavaScript Debug configuration.
 * Only Debug applies (`debugOnly`): the server behind the URL is another configuration's.
 */
import { call, commands, type LaunchConfig, type RunConfig } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import creatorDebug from "../../../crates/ide-dap/src/cocos_debug.json";

export const JS_BROWSER = "js-browser";

type Params = Readonly<Record<string, string>>;

/** A URL the browser can open, with `http://` assumed for `localhost:5173`. */
export function browserUrl(value: string | undefined): string | null {
  const v = (value ?? "").trim();
  if (!v) return null;
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `http://${v}`;
  return /^(https?|file):\/\//i.test(url) && URL.canParse(url) ? url : null;
}

export const jsBrowserType: RunConfigTypeContribution = {
  id: JS_BROWSER,
  label: "JavaScript Debug",
  icon: "browser-chrome",
  description: "Open a page in Chrome or Edge and debug its JavaScript and TypeScript",
  defaults: { url: "http://localhost:5173", browser: "chrome" },
  debugOnly: true,
  debugAdapter: "js-debug",
  fields: [
    {
      key: "url",
      label: "URL",
      mono: true,
      required: true,
      validate: (v) => (browserUrl(v) ? null : "Enter an http, https or file URL"),
      hint: "Start the page's server first, e.g. the dev script of package.json",
    },
    {
      key: "browser",
      label: "Browser",
      control: "select",
      options: [
        { value: "chrome", label: "Chrome" },
        { value: "edge", label: "Edge" },
      ],
    },
    {
      key: "webRoot",
      label: "Web root",
      mono: true,
      placeholder: "Project root",
      hint: "Folder whose files the URL serves",
      browse: "directory",
    },
  ],
  commandLine: () => null,
};

export const isBrowserConfig = (c: Pick<RunConfig, "kind">) => c.kind === JS_BROWSER;

function isAbsolute(p: string) {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function webRootOf(p: Params, root: string): string {
  const dir = p.webRoot?.trim().replace(/^\.\//, "");
  if (!dir || dir === ".") return root;
  return isAbsolute(dir) ? dir : `${root.replace(/[\\/]$/, "")}/${dir}`;
}

export type DebugBrowser = "chrome" | "edge";

/** The launch request that opens `url` in `browser` and debugs the page; `webRoot` holds the page's sources. */
export function browserLaunch(name: string, url: string, browser: DebugBrowser, webRoot: string): LaunchConfig {
  return {
    name,
    adapter: "js-debug",
    request: "launch",
    program: null,
    args: [],
    cwd: webRoot,
    env: {},
    extraJson: JSON.stringify({
      type: browser === "edge" ? "pwa-msedge" : "pwa-chrome",
      url,
      webRoot,
      skipFiles: workflowSettings().debugger.skipLibraryCode ? ["**/node_modules/**"] : [],
    }),
  };
}

/** The launch request of a JavaScript Debug configuration, or null without a usable URL. */
export function browserLaunchConfig(rc: RunConfig, root: string): LaunchConfig | null {
  const p = rc.params ?? {};
  const url = browserUrl(p.url);
  if (!url) return null;
  // The session belongs to the project (its browser profile is the project's), wherever the web root is.
  const launch = browserLaunch(rc.name, url, p.browser === "edge" ? "edge" : "chrome", webRootOf(p, root));
  // A browser program named in the configuration (imported from launch.json), relative to the project.
  const program = p.runtimeExecutable?.trim();
  if (program) {
    const runtimeExecutable = isAbsolute(program) ? program : `${root.replace(/[\\/]$/, "")}/${program}`;
    launch.extraJson = JSON.stringify({ ...JSON.parse(launch.extraJson!), runtimeExecutable });
  }
  return { ...launch, cwd: root };
}

/** The browsers that stand in for each debug browser, best first: Chromium builds for Chrome. */
const DEBUG_BROWSER_PROGRAMS: Record<string, string[]> = {
  "pwa-chrome": ["chrome", "chromium", "brave"],
  "pwa-msedge": ["edge"],
};

/** A preview can launch in the other supported browser on a single-browser machine. */
export async function availablePreviewBrowser(preferred: string): Promise<string> {
  const installed = await call(commands.webBrowsers()).catch(() => []);
  const available = (type: string) => DEBUG_BROWSER_PROGRAMS[type]?.some((id) => installed.some((b) => b.id === id));
  return available(preferred) ? preferred : (Object.keys(DEBUG_BROWSER_PROGRAMS).find(available) ?? preferred);
}

/**
 * `launch` with the browser program it runs: js-debug finds only Chrome or Edge in their usual
 * places, so one installed elsewhere (Scoop) or a Chromium build in Chrome's stead is named here.
 */
export async function withBrowserExecutable(launch: LaunchConfig): Promise<LaunchConfig> {
  const extra = JSON.parse(launch.extraJson ?? "{}") as { type?: string; runtimeExecutable?: string };
  const ids = extra.type ? DEBUG_BROWSER_PROGRAMS[extra.type] : undefined;
  if (!ids || extra.runtimeExecutable) return launch;
  const browsers = await call(commands.webBrowsers()).catch(() => []);
  const executable = ids.map((id) => browsers.find((b) => b.id === id)?.executable).find(Boolean);
  return executable ? { ...launch, extraJson: JSON.stringify({ ...extra, runtimeExecutable: executable }) } : launch;
}

/** Chrome, or Edge when that is the one installed. */
export async function installedDebugBrowser(): Promise<DebugBrowser> {
  const ids = (await call(commands.webBrowsers()).catch(() => [])).map((b) => b.id);
  return !ids.includes("chrome") && ids.includes("edge") ? "edge" : "chrome";
}

// The lookahead keeps `localhost.example.com` and `127.0.0.10` from matching as their prefix.
const LOOPBACK_URL =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?![\w-]|\.\w)(?:\/[^\s"'<>`)\],]*)?/g;

/**
 * The URLs of this machine that `output` (console text without colour codes) mentions, as a
 * browser reaches them. Whether one is a page is asked of the server itself (`webServesPage`),
 * so nothing here depends on how a particular dev server words its "ready" line.
 */
export function loopbackUrls(output: string): string[] {
  const urls = [...output.matchAll(LOOPBACK_URL)].map((m) =>
    m[0]
      .replace(/[.;:!?]+$/, "")
      // A server bound to every interface is reached through localhost.
      .replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])/, "$1localhost"),
  );
  return [...new Set(urls)];
}

function jsDebugSettings(launch: LaunchConfig | null) {
  if (launch?.adapter !== "js-debug" || !launch.extraJson) return null;
  try {
    return JSON.parse(launch.extraJson) as { type?: unknown; __cocosGameView?: unknown } | null;
  } catch {
    return null;
  }
}

/** Game View uses the same adapter type as a regular Node attach. Only its picker sets this marker. */
export function isGameViewAttach(launch: LaunchConfig): boolean {
  if (launch.request !== "attach") return false;
  const options = jsDebugSettings(launch);
  return options?.type === creatorDebug.gameView.adapterType && !!options.__cocosGameView;
}

/** Whether `launch` starts a Node.js program under js-debug (an npm script, `node server.js`). */
export function isNodeLaunch(launch: LaunchConfig | null): boolean {
  return launch?.request === "launch" && jsDebugSettings(launch)?.type === "pwa-node";
}

function debugBrowser(launch: LaunchConfig | null): DebugBrowser | null {
  const type = jsDebugSettings(launch)?.type;
  return type === "pwa-chrome" ? "chrome" : type === "pwa-msedge" ? "edge" : null;
}

/** Only a browser the IDE launched can be reused and navigated on a subsequent launch. */
export function launchedBrowser(launch: LaunchConfig | null): DebugBrowser | null {
  return launch?.request === "launch" ? debugBrowser(launch) : null;
}

/** Both launch and attach create a parent session with the actual page as a child. */
export function isBrowserSession(launch: LaunchConfig | null): boolean {
  return debugBrowser(launch) !== null;
}

/** The URL a browser launch opens. */
export function launchedUrl(launch: LaunchConfig): string | null {
  try {
    const url = (JSON.parse(launch.extraJson ?? "{}") as { url?: unknown }).url;
    return typeof url === "string" ? url : null;
  } catch {
    return null;
  }
}
