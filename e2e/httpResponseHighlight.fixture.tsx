import "../src/styles/tokens.css";
import "../src/styles/global.css";
import { createRoot } from "react-dom/client";
import type { HttpExchange } from "../src/platform/ipc";
import { HttpClientView } from "../src/features/http-client/HttpClientView";
import { useHttpClient } from "../src/features/http-client/store";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "light";
document.body.style.backgroundColor = "var(--bg-editor)";
document.body.style.margin = "0";

const kind = params.get("kind") ?? "json";
const bodies: Record<string, [string, string]> = {
  json: [
    "application/problem+json; charset=utf-8",
    JSON.stringify({
      type: "https://example.test/errors/quota",
      title: "Quota exceeded",
      status: 429,
      retryAfter: 30,
      items: [1, 2.5, null, true],
    }),
  ],
  xml: [
    "application/xml",
    '<?xml version="1.0"?><orders><order id="7" paid="true"><sku>A-1</sku><qty>3</qty></order></orders>',
  ],
  html: [
    "text/html",
    '<!doctype html><html><head><title>Demo</title></head><body><p class="lead">Hello</p></body></html>',
  ],
  page: [
    "text/html; charset=utf-8",
    `<!-- ErrorException: Undefined variable $user -->
<!DOCTYPE html><html lang="en"><head><title>Error</title><style>h1 { color: rgb(200, 30, 30) }</style></head>
<body><h1>Undefined variable $user</h1><p>app/Http/Controllers/UserController.php:42</p>
<img src="https://example.test/pixel.png" alt="pixel"><a href="/login">Log in</a> <a href="/login?self" target="_self">Retry</a>
<meta http-equiv="refresh" content="0;url=/login?refresh">
<script>document.querySelector("h1").textContent = "script ran"</script></body></html>`,
  ],
  big: [
    "application/json",
    JSON.stringify({
      rows: Array.from({ length: Number(params.get("rows") ?? 2000) }, (_, i) => ({
        id: i,
        name: `item-${i}`,
        ok: i % 2 === 0,
        tags: ["a", "b"],
        score: i / 7,
      })),
    }),
  ],
};
const [contentType, body] = bodies[kind]!;
const exchange: HttpExchange = {
  entry: {
    id: "e1",
    timeMs: 0,
    name: null,
    method: "GET",
    url: "https://example.test/api",
    status: 200,
    totalMs: 12,
    file: null,
    error: null,
  },
  request: { name: null, method: "GET", url: "https://example.test/api", headers: [], body: null },
  response: {
    status: 200,
    statusText: "OK",
    version: "HTTP/1.1",
    headers: [["content-type", contentType]],
    contentType,
    redirects: [],
    body,
    size: body.length,
    truncated: false,
    ttfbMs: 4,
    totalMs: 12,
  },
};
useHttpClient.setState({ history: [exchange.entry], exchanges: [exchange], selected: "e1" });
(window as unknown as { t0: number }).t0 = performance.now();
createRoot(document.getElementById("root")!).render(<HttpClientView />);
