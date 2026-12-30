/**
 * The embedded web server of a running Spring Boot application, from its startup
 * line: "Tomcat started on port 8080 (http) with context path '/'",
 * "Netty started on port 8080", "Undertow started on port(s) 8080 (http)",
 * "Jetty started on port(s) 8080 (http/1.1)". Tomcat and Jetty report the servlet
 * context path on the same line; Netty and Undertow never do.
 */
const STARTED = /\b(?:Tomcat|Netty|Undertow|Jetty)\b.*?\bstarted on port(?:\(s\))?:?\s*(\d{1,5})/i;
// ------------------- AI GENERATED CODE START [TAG-AICODE] -------------------
// BES reports the servlet context on its own listening line. Ignore generic listener logs.
const BES_LISTENING = /\bBesWebServer\b.*?\bServer listening on port\(s\):\s*(\d{1,5})\b/i;
// ------------------- AI GENERATED CODE END [TAG-AICODE] -------------------
const CONTEXT = /\bwith context path\s+['"]([^'"]*)['"]/i;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SPRING_BOOT_STARTING =
  /\bStarting\s+(?:AOT-processed\s+)?[\w.$]+(?:\s+v\S+)?\s+(?:using Java\b|on\s+\S+\s+with PID\b)/;
const SPRING_BOOT_STARTED = /\bStarted\s+[\w.$]+\s+in\s+\d+(?:\.\d+)?\s+seconds?\b/;
const SPRING_BOOT_FAILED = /\b(?:Application run failed|APPLICATION FAILED TO START)\b/;

export type StartupState = "starting" | "ready" | "failed";

export interface StartedServer {
  port: number;
  /** The servlet context path, "" for the root one. */
  path: string;
}

export function startedServer(line: string): StartedServer | null {
  // ------------------- AI GENERATED CODE START [TAG-AICODE] -------------------
  // Keep the fast path for unrelated console output and share port validation across servers.
  if (!line.includes("tarted on port") && !line.includes("BesWebServer")) return null;
  const m = STARTED.exec(line) ?? BES_LISTENING.exec(line);
  // ------------------- AI GENERATED CODE END [TAG-AICODE] -------------------
  if (!m) return null;
  const port = Number(m[1]);
  if (!(port > 0 && port < 65536)) return null;
  return { port, path: contextPath(line) };
}

/**
 * Spring Boot startup lifecycle transition observed on one console line:
 * `"failed"` on `Application run failed` / `APPLICATION FAILED TO START`,
 * `"ready"` on `Started <App> in <n> seconds` or an embedded server port line,
 * and `"starting"` on `Starting <App> using Java ...` (including DevTools restarts).
 */
export function springBootStartupEvent(line: string): StartupState | null {
  const clean = line.includes("\x1b") ? line.replace(ANSI_ESCAPE, "") : line;
  if (SPRING_BOOT_FAILED.test(clean)) return "failed";
  if (SPRING_BOOT_STARTED.test(clean) || startedServer(clean) !== null) return "ready";
  if (SPRING_BOOT_STARTING.test(clean)) return "starting";
  return null;
}

/** `with context path '/api'` → `/api`; `'/'` and `''` are the root one. */
function contextPath(line: string): string {
  const path = CONTEXT.exec(line)?.[1]?.trim() ?? "";
  if (!path || path === "/") return "";
  return `${path.startsWith("/") ? "" : "/"}${path.replace(/\/+$/, "")}`;
}
