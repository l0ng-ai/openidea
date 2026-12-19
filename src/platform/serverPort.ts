/**
 * The embedded web server of a running Spring Boot application, from its startup
 * line: "Tomcat started on port 8080 (http) with context path '/'",
 * "Netty started on port 8080", "Undertow started on port(s) 8080 (http)",
 * "Jetty started on port(s) 8080 (http/1.1)". Tomcat and Jetty report the servlet
 * context path on the same line; Netty and Undertow never do.
 */
const STARTED = /\b(?:Tomcat|Netty|Undertow|Jetty)\b.*?\bstarted on port(?:\(s\))?:?\s*(\d{1,5})\b/i;
const CONTEXT = /\bwith context path\s+['"]([^'"]*)['"]/i;

export interface StartedServer {
  port: number;
  /** The servlet context path, "" for the root one. */
  path: string;
}

export function startedServer(line: string): StartedServer | null {
  if (!line.includes("tarted on port")) return null;
  const m = STARTED.exec(line);
  if (!m) return null;
  const port = Number(m[1]);
  if (!(port > 0 && port < 65536)) return null;
  return { port, path: contextPath(line) };
}

/** `with context path '/api'` → `/api`; `'/'` and `''` are the root one. */
function contextPath(line: string): string {
  const path = CONTEXT.exec(line)?.[1]?.trim() ?? "";
  if (!path || path === "/") return "";
  return `${path.startsWith("/") ? "" : "/"}${path.replace(/\/+$/, "")}`;
}

/** HTTP endpoints reported during one launch. The context path belongs to the primary port. */
export interface HttpEndpoints {
  httpPort?: number;
  httpPath?: string;
  otherHttpPorts?: number[];
}

/** Spring Boot starts its application before a separate management server.
 * Keep the first address as a pair, and never infer a port from its number. */
export function nextHttpEndpoints(current: HttpEndpoints | undefined, line: string): HttpEndpoints | undefined {
  const server = startedServer(line);
  if (!server) return;
  if (!current?.httpPort) return { httpPort: server.port, httpPath: server.path };
  const { httpPort, httpPath, otherHttpPorts = [] } = current;
  if (server.port === httpPort || otherHttpPorts.includes(server.port)) return;
  return { httpPort, httpPath, otherHttpPorts: [...otherHttpPorts, server.port] };
}
