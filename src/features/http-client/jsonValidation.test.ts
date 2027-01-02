import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestBlock } from "@/bindings";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { diagnosticInspection, HTTP_JSON_BODY_INSPECTION } from "@/platform/inspections";
import { httpEditorExtension } from "./editor";
import {
  HTTP_JSON_BODY_PRODUCER,
  httpJsonBodyDiagnostics,
  isJsonMediaType,
  looksLikeJsonTemplate,
  validateJsonTemplate,
} from "./jsonValidation";
import { parseRequests } from "./store";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  parseRequests: vi.fn().mockResolvedValue([]),
}));

function reqBlock(
  partial: Partial<HttpRequestBlock> & {
    index: number;
    method?: string;
    bodyStartLine?: number | null;
    bodyEndLine?: number | null;
    contentType?: string | null;
  },
): HttpRequestBlock {
  return {
    name: null,
    method: "POST",
    url: "https://example.com",
    line: 0,
    startLine: 0,
    endLine: partial.bodyEndLine ?? 0,
    kind: "request",
    bodyStartLine: null,
    bodyEndLine: null,
    contentType: null,
    ...partial,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(parseRequests).mockReset().mockResolvedValue([]);
  setFileDiagnostics("/project/requests.http", HTTP_JSON_BODY_PRODUCER, []);
  setFileDiagnostics("/project/virtual.http", HTTP_JSON_BODY_PRODUCER, []);
});

describe("isJsonMediaType", () => {
  it("matches single-document JSON media types and excludes NDJSON and non-JSON types", () => {
    for (const ct of [
      "application/json",
      "APPLICATION/JSON; charset=utf-8",
      "text/json",
      "application/problem+json",
      "application/vnd.api+json; profile=https://example.com",
    ]) {
      expect(isJsonMediaType(ct), ct).toBe(true);
    }
    for (const ct of [
      "",
      "application/x-ndjson",
      "application/ndjson",
      "application/stream+json",
      "application/x-stream+json",
      "application/json-seq",
      "application/graphql",
      "text/plain",
      "application/xml",
      "application/x-www-form-urlencoded",
      "application/+json",
      "+json",
    ]) {
      expect(isJsonMediaType(ct), ct).toBe(false);
    }
  });
});

describe("looksLikeJsonTemplate", () => {
  it("recognises JSON objects and arrays while ignoring non-JSON text", () => {
    for (const body of [
      "{}",
      "[]",
      "[[]]",
      "[[1, 2]]",
      "[0]",
      '{"a": 1}',
      '{"a": 1,}',
      "{a: 1}",
      "{a: {{val}}}",
      "{'a': 1}",
      '{{{key}}: "v"}',
      "[1, 2,]",
      "[{{id}}, true]",
      "[{{id}}]",
      '[{"a": 1}]',
      "[{}]",
    ]) {
      expect(looksLikeJsonTemplate(body), body).toBe(true);
    }
    for (const body of [
      "",
      "   ",
      "{{payload}}",
      "{ user { id name } }",
      "{ hero: character(id: 1) { name } }",
      "{ me: viewer { login } }",
      "{ me: __typename }",
      "{ currentVersion: version, health: status }",
      "{} is empty",
      "[ ] buy milk",
      "[0] INFO started",
      "[1]: https://example.com",
      '[[products]]\nname = "Hammer"',
      "[[WikiLink]]",
      "[INFO] request started",
      "[section]\nkey = value",
      "name=alice&age=30",
      "plain text",
      "<root/>",
      "42",
      "true",
    ]) {
      expect(looksLikeJsonTemplate(body), body).toBe(false);
    }
  });
});

describe("validateJsonTemplate", () => {
  it("accepts valid RFC 8259 JSON, variable placeholders, and deep nesting", () => {
    for (const body of [
      "{}",
      "[]",
      '{"str":"a\\nb\\u0041","num":-0.5e+2,"big":123456789012345678901234567890,"ok":true,"no":false,"n":null}',
      '{"id": {{userId}}, "name": "{{userName}}", "delta": -{{offset}}, {{dynKey}}: [{{item}}], "r": {{ $random.integer(1, 3) }}}',
      '{{{key}}: "v"}',
      "{{entirePayload}}",
      "[".repeat(2000) + "]".repeat(2000),
    ]) {
      expect(validateJsonTemplate(body), body).toBeNull();
    }
  });

  it("reports exact spans and actionable messages for common JSON mistakes", () => {
    const trailingObj = '{\n  "a": 1,\n}';
    const errObj = validateJsonTemplate(trailingObj);
    expect(errObj).toEqual({
      from: trailingObj.indexOf(","),
      to: trailingObj.indexOf(",") + 1,
      message: "Trailing comma before '}'",
    });

    const trailingArr = "[1, 2,]";
    const errArr = validateJsonTemplate(trailingArr);
    expect(errArr).toEqual({
      from: trailingArr.lastIndexOf(","),
      to: trailingArr.lastIndexOf(",") + 1,
      message: "Trailing comma before ']'",
    });

    expect(validateJsonTemplate('{"a": foo}')).toMatchObject({
      from: 6,
      to: 9,
      message: "Invalid JSON value 'foo' (string values must be double-quoted)",
    });
    expect(validateJsonTemplate("{'a': 1}")?.message).toBe("Expected double-quoted property name");
    expect(validateJsonTemplate("{\"a\": 'x'}")?.message).toBe("Strings in JSON must use double quotes");
    expect(validateJsonTemplate('{"a" 1}')?.message).toBe("Expected ':' after property name");
    expect(validateJsonTemplate('{"a": 1 "b": 2}')?.message).toBe("Expected ',' or '}'");
    expect(validateJsonTemplate("[1 2]")?.message).toBe("Expected ',' or ']'");
    expect(validateJsonTemplate('{"a": 01}')?.message).toBe("Invalid JSON number '01'");
    expect(validateJsonTemplate('{"a": 1e+}')?.message).toBe("Invalid JSON number '1e+'");
    expect(validateJsonTemplate('{"a": 1"b": 2}')?.message).toBe("Expected ',' or '}'");
    expect(validateJsonTemplate('{"a": true"b": 2}')?.message).toBe("Expected ',' or '}'");
    expect(validateJsonTemplate("[1[2]]")?.message).toBe("Expected ',' or ']'");
    expect(validateJsonTemplate('{{"a": 1,}}')?.message).toBe("Expected double-quoted property name");
    expect(validateJsonTemplate('{"user": {{"name": "Alice",}}}')?.message).toBe(
      "Expected double-quoted property name",
    );
    expect(validateJsonTemplate('{"a": {{x}, "b": unquoted}}}')?.message).toBe("Unterminated variable placeholder");
    expect(validateJsonTemplate('{"outer": {"a": {{x}, "b": unquoted}}')?.message).toBe(
      "Unterminated variable placeholder",
    );
    expect(validateJsonTemplate('{"a": "\\x"}')?.message).toBe("Invalid escape sequence in string");
    expect(validateJsonTemplate('{"a": "\\u12"}')?.message).toBe("Invalid unicode escape in string");
    expect(validateJsonTemplate('{"a": "hi\t"}')?.message).toBe("Unescaped control character in string");
    expect(validateJsonTemplate('{"a": "unterminated')?.message).toBe("Unterminated string literal");
    expect(validateJsonTemplate('{"a": {{unclosed}')?.message).toBe("Unterminated variable placeholder");
    expect(validateJsonTemplate('{"a": 1} extra')?.message).toBe("Unexpected trailing characters after JSON value");
    expect(validateJsonTemplate('{"a": 1')?.message).toBe("Unexpected end of JSON input, expected '}'");
    expect(validateJsonTemplate("[1")?.message).toBe("Unexpected end of JSON input, expected ']'");
  });
});

describe("httpJsonBodyDiagnostics", () => {
  it("validates explicit JSON bodies and headerless JSON-like bodies from backend HttpRequestBlocks", () => {
    const src = [
      "@host = example.com",
      "POST https://{{host}}/one",
      "Content-Type: application/json",
      "",
      "{",
      '  "name": "alice",',
      "}",
      "",
      "> {%",
      '  client.test("ok", function() {});',
      "%}",
      "",
      "### Headerless JSON-like body",
      "POST https://{{host}}/two",
      "",
      "{",
      '  "count": {{count}},',
      '  "status": active',
      "}",
      "",
      "### Valid headerless JSON with variables",
      "POST https://{{host}}/three",
      "",
      '{"id": {{id}}, "name": "{{name}}"}',
      "",
      "### Custom method with +json suffix",
      "PROPFIND https://{{host}}/four",
      "Content-Type: application/vnd.api+json; charset=utf-8",
      "",
      "[1, 2,]",
      "",
      "### gRPC JSON body",
      "GRPC localhost:9003/example.Greeter/SayHello",
      "",
      "{\"name\": 'world'}",
    ].join("\n");

    const blocks: HttpRequestBlock[] = [
      reqBlock({ index: 0, line: 1, bodyStartLine: 4, bodyEndLine: 6, contentType: "application/json" }),
      reqBlock({ index: 1, line: 13, bodyStartLine: 15, bodyEndLine: 18 }),
      reqBlock({ index: 2, line: 21, bodyStartLine: 23, bodyEndLine: 23 }),
      reqBlock({
        index: 3,
        method: "PROPFIND",
        line: 26,
        bodyStartLine: 29,
        bodyEndLine: 29,
        contentType: "application/vnd.api+json; charset=utf-8",
      }),
      reqBlock({ index: 4, method: "GRPC", line: 32, bodyStartLine: 34, bodyEndLine: 34 }),
    ];

    const diags = httpJsonBodyDiagnostics(Text.of(src.split("\n")), blocks);
    expect(diags).toHaveLength(4);
    expect(diags[0]).toMatchObject({
      severity: "error",
      source: "HTTP Client",
      code: null,
      message: "Trailing comma before '}'",
      range: { start: { line: 5, col: 17 }, end: { line: 5, col: 18 } },
    });
    expect(diagnosticInspection(HTTP_JSON_BODY_PRODUCER, diags[0]!)).toEqual({
      id: HTTP_JSON_BODY_INSPECTION,
      name: "Invalid JSON request body",
    });
    expect(diags[1]).toMatchObject({
      message: "Invalid JSON value 'active' (string values must be double-quoted)",
      range: { start: { line: 17, col: 12 }, end: { line: 17, col: 18 } },
    });
    expect(diags[2]).toMatchObject({
      message: "Trailing comma before ']'",
      range: { start: { line: 29, col: 5 }, end: { line: 29, col: 6 } },
    });
    expect(diags[3]).toMatchObject({
      message: "Strings in JSON must use double quotes",
      range: { start: { line: 34, col: 9 }, end: { line: 34, col: 16 } },
    });
  });

  it("ignores non-JSON Content-Types, NDJSON, GraphQL, file includes, run entries, and non-JSON text", () => {
    const src = [
      "POST https://example.com/ndjson",
      "Content-Type: application/x-ndjson",
      "",
      '{"a":1}',
      '{"a":2}',
      "",
      "### Spring WebFlux stream+json",
      "POST https://example.com/events",
      "Content-Type: application/stream+json",
      "",
      '{"id":1}',
      '{"id":2}',
      "",
      "### GraphQL",
      "POST https://example.com/graphql",
      "",
      "{ user { id name } }",
      "",
      "### Form",
      "POST https://example.com/form",
      "Content-Type: application/x-www-form-urlencoded",
      "",
      "a=1&b=2",
      "",
      "### Plain text",
      "POST https://example.com/plain",
      "Content-Type: text/plain",
      "",
      '{"broken": }',
      "",
      "### File include",
      "POST https://example.com/file",
      "Content-Type: application/json",
      "",
      "< ./payload.json",
      "",
      "### Dynamic media type & parameterized non-JSON Content-Types",
      "POST https://example.com/dyn",
      "Content-Type: {{contentType}}",
      "",
      '{"a":1}',
      '{"b":2}',
      "",
      "### Parameterized NDJSON",
      "POST https://example.com/ndjson-param",
      "Content-Type: application/x-ndjson; charset={{charset}}",
      "",
      '{"a":1}',
      '{"b":2}',
      "",
      "### Parameterized plain text",
      "POST https://example.com/plain-param",
      "Content-Type: text/plain; charset={{encoding}}",
      "",
      '{"broken": }',
      "",
      "### GraphQL method and aliases",
      "GRAPHQL https://example.com/graphql",
      "",
      "{ hero: character(id: 1) { name } }",
      "",
      "### WebSocket multi-message frames",
      "WEBSOCKET ws://localhost:8080/events",
      "",
      '{"type": "subscribe"}',
      "===",
      '{"type": "ping"}',
      "=== wait-for-server",
      '{"type": "done"}',
      "",
      "### gRPC client-streaming frames",
      "GRPC localhost:9003/example.Greeter/Chat",
      "",
      '{"name": "one"}',
      "===",
      '{"name": "two"}',
    ].join("\n");

    const blocks: HttpRequestBlock[] = [
      reqBlock({ index: 0, bodyStartLine: 3, bodyEndLine: 4, contentType: "application/x-ndjson" }),
      reqBlock({ index: 1, bodyStartLine: 10, bodyEndLine: 11, contentType: "application/stream+json" }),
      reqBlock({ index: 2, bodyStartLine: 16, bodyEndLine: 16 }),
      reqBlock({ index: 3, bodyStartLine: 22, bodyEndLine: 22, contentType: "application/x-www-form-urlencoded" }),
      reqBlock({ index: 4, bodyStartLine: 28, bodyEndLine: 28, contentType: "text/plain" }),
      // File include: backend omits bodyStartLine/bodyEndLine.
      reqBlock({ index: 5, bodyStartLine: null, bodyEndLine: null, contentType: "application/json" }),
      reqBlock({ index: 6, bodyStartLine: 40, bodyEndLine: 41, contentType: "{{contentType}}" }),
      reqBlock({
        index: 7,
        bodyStartLine: 47,
        bodyEndLine: 48,
        contentType: "application/x-ndjson; charset={{charset}}",
      }),
      reqBlock({ index: 8, bodyStartLine: 54, bodyEndLine: 54, contentType: "text/plain; charset={{encoding}}" }),
      reqBlock({ index: 9, method: "GRAPHQL", bodyStartLine: 59, bodyEndLine: 59 }),
      reqBlock({ index: 10, method: "WEBSOCKET", bodyStartLine: 64, bodyEndLine: 68 }),
      reqBlock({ index: 11, method: "GRPC", bodyStartLine: 73, bodyEndLine: 75 }),
      reqBlock({ index: 12, kind: "run", method: "RUN" }),
    ];

    expect(httpJsonBodyDiagnostics(Text.of(src.split("\n")), blocks)).toEqual([]);
  });

  it("validates JSON bodies when Content-Type has templated parameters and per-frame in WebSocket/gRPC", () => {
    const src = [
      "POST https://example.com/param",
      "Content-Type: application/json; charset={{charset}}",
      "",
      "not json at all",
      "",
      "### WebSocket invalid second frame",
      "WEBSOCKET ws://localhost:8080/events",
      "",
      '{"type": "subscribe"}',
      "===",
      '{"type": "ping",}',
    ].join("\n");

    const blocks: HttpRequestBlock[] = [
      reqBlock({ index: 0, bodyStartLine: 3, bodyEndLine: 3, contentType: "application/json; charset={{charset}}" }),
      reqBlock({ index: 1, method: "WEBSOCKET", bodyStartLine: 8, bodyEndLine: 10 }),
    ];

    const diags = httpJsonBodyDiagnostics(Text.of(src.split("\n")), blocks);
    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({
      range: { start: { line: 3, col: 0 }, end: { line: 3, col: 3 } },
    });
    expect(diags[1]).toMatchObject({
      message: "Trailing comma before '}'",
      range: { start: { line: 10, col: 15 }, end: { line: 10, col: 16 } },
    });
  });
});

describe("httpEditorExtension live JSON diagnostics", () => {
  const ctx = (path: string, virtual = false) => ({
    doc: 1,
    path,
    language: "http",
    uiMode: null,
    readOnly: false,
    virtual,
  });

  it("publishes diagnostics from backend parseRequests, updates after edits, clears on parse error, and ref-counts split views", async () => {
    vi.useFakeTimers();
    const path = "/project/requests.http";
    const badDoc = 'POST https://example.com\nContent-Type: application/json\n\n{"a": 1,}';
    const parsedBlock = reqBlock({
      index: 0,
      line: 0,
      startLine: 0,
      endLine: 3,
      bodyStartLine: 3,
      bodyEndLine: 3,
      contentType: "application/json",
    });
    vi.mocked(parseRequests).mockResolvedValue([parsedBlock]);

    const view1 = new EditorView({
      state: EditorState.create({ doc: badDoc, extensions: httpEditorExtension(ctx(path)) }),
    });
    const view2 = new EditorView({
      state: EditorState.create({ doc: badDoc, extensions: httpEditorExtension(ctx(path)) }),
    });

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnosticsFor(path)).toEqual([
        expect.objectContaining({
          code: null,
          source: "HTTP Client",
          message: "Trailing comma before '}'",
        }),
      ]);

      // Closing one split view must keep diagnostics alive for the remaining view.
      view2.destroy();
      expect(diagnosticsFor(path)).toHaveLength(1);

      // Removing the trailing comma clears the diagnostic after the debounce + parseRequests round-trip.
      const comma = badDoc.indexOf(",");
      view1.dispatch({ changes: { from: comma, to: comma + 1 } });
      await vi.advanceTimersByTimeAsync(350);
      expect(diagnosticsFor(path)).toEqual([]);

      // Re-introducing an error re-publishes it.
      view1.dispatch({ changes: { from: comma, insert: "," } });
      await vi.advanceTimersByTimeAsync(350);
      expect(diagnosticsFor(path)).toHaveLength(1);

      // When backend parsing fails (e.g. unclosed pre-request script), stale diagnostics clear.
      vi.mocked(parseRequests).mockRejectedValueOnce(new Error("pre-request script is not closed"));
      view1.dispatch({ changes: { from: 0, insert: "\n" } });
      await vi.advanceTimersByTimeAsync(350);
      expect(diagnosticsFor(path)).toEqual([]);
    } finally {
      view1.destroy();
      view2.destroy();
    }

    expect(diagnosticsFor(path)).toEqual([]);
    expect(HTTP_JSON_BODY_PRODUCER).toBe("http-json-body");
  });

  it("does not publish diagnostics for virtual editors", async () => {
    vi.useFakeTimers();
    const path = "/project/virtual.http";
    vi.mocked(parseRequests).mockResolvedValue([reqBlock({ index: 0, line: 0, bodyStartLine: 2, bodyEndLine: 2 })]);
    const view = new EditorView({
      state: EditorState.create({
        doc: 'POST https://example.com\n\n{"a": 1,}',
        extensions: httpEditorExtension(ctx(path, true)),
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(diagnosticsFor(path)).toEqual([]);
    } finally {
      view.destroy();
    }
  });
});
