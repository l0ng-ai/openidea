/**
 * Serves the dev server's source maps on their own instead of inside each script. A webview keeps
 * the whole text of a script, and the inlined maps were two thirds of it: 200 MB of a window's
 * memory in `pnpm tauri dev`. A linked map is fetched by the developer tools once they are open.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

const INLINE = "\n//# sourceMappingURL=data:application/json;";
const MAP_QUERY = /[?&]source-map$/;
/** Marks the ETag of a rewritten script, so a webview's cached copy with an inlined map is not kept. */
const LINKED = "-linked";

/** `code`, the script at `url`, with its inlined map replaced by a link. */
export function linkSourceMap(code: string, url: string): string {
  const start = code.lastIndexOf(INLINE);
  // Anything after the map's line is code: the map is then not the script's own.
  if (start < 0 || code.trimEnd().includes("\n", start + 1)) return code;
  return `${code.slice(0, start)}\n//# sourceMappingURL=${url}${url.includes("?") ? "&" : "?"}source-map`;
}

/** Has `res` send `rewrite`'s version of a script it ends with in one piece, as Vite sends its modules. */
function rewriteScript(req: IncomingMessage, res: ServerResponse, rewrite: (code: string) => string) {
  const cached = req.headers["if-none-match"];
  if (cached?.endsWith(`${LINKED}"`)) req.headers["if-none-match"] = `${cached.slice(0, -LINKED.length - 1)}"`;
  else delete req.headers["if-none-match"];
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  res.end = ((body?: unknown, ...rest: unknown[]) => {
    const script = String(res.getHeader("content-type") ?? "").startsWith("text/javascript");
    const whole = !res.headersSent && !res.hasHeader("content-length");
    if (!script || !whole || !(typeof body === "string" || Buffer.isBuffer(body))) return end(body, ...rest);
    const code = body.toString();
    const rewritten = rewrite(code);
    const etag = res.getHeader("etag");
    if (rewritten !== code && typeof etag === "string") res.setHeader("etag", `${etag.slice(0, -1)}${LINKED}"`);
    return end(rewritten, ...rest);
  }) as ServerResponse["end"];
}

export function linkedSourceMapsPlugin(): Plugin {
  return {
    name: "linked-source-maps",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.originalUrl ?? req.url ?? "";
        if (!MAP_QUERY.test(url)) {
          rewriteScript(req, res, (code) => linkSourceMap(code, url));
          return next();
        }
        const script = url.replace(MAP_QUERY, "");
        void server.transformRequest(script.replace(/[?&]t=\d+/, "")).then((result) => {
          const map = result?.map;
          res.statusCode = map && "mappings" in map ? 200 : 404;
          res.setHeader("content-type", "application/json");
          res.end(res.statusCode === 200 ? JSON.stringify(map) : "");
        }, next);
      });
    },
  };
}
