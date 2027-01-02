import { afterEach, describe, expect, it } from "vitest";
import {
  clearObjectMarks,
  isJvmDebugAdapter,
  markableObject,
  markForObjectId,
  markForValue,
  markObject,
  unmarkObject,
  useObjectMarks,
} from "../objectMarks";
import { adoptSession, handleDebugEvent, removeSession, resetSessions, useDebug } from "../state";
import { jvmObjectId, parseJvmObject } from "../values";

afterEach(() => {
  clearObjectMarks();
  resetSessions();
});

describe("parseJvmObject and jvmObjectId", () => {
  it.each([
    ["Order@1234", "Order", { head: "Order", id: "1234", rest: "" }],
    ["com.example.Order@1234", "Order", { head: "Order", id: "1234", rest: "" }],
    ["Order@1234", "com.example.Order", { head: "Order", id: "1234", rest: "" }],
    ['Order@7 "Order(1)"', "Order", { head: "Order", id: "7", rest: '"Order(1)"' }],
    ["HashMap@10 size=1", "java.util.HashMap", { head: "HashMap", id: "10", rest: "size=1" }],
    ["String[0]@9", "String[]", { head: "String[0]", id: "9", rest: "" }],
    ["int[3]@12", "int[]", { head: "int[3]", id: "12", rest: "" }],
    ['HashMap$Node@31 "a":"b"', "HashMap$Node", { head: "HashMap$Node", id: "31", rest: '"a":"b"' }],
    ['String@42 "hello"', "String", { head: "String", id: "42", rest: '"hello"' }],
  ])("parses %s (%s)", (value, typeName, expected) => {
    expect(parseJvmObject(value, typeName)).toEqual(expected);
    expect(jvmObjectId(value, typeName)).toBe(expected.id);
  });

  it("handles polymorphic declared supertypes and untyped responses only in JVM sessions", () => {
    expect(parseJvmObject("Order@1234", "java.lang.Object")).toBeNull();
    expect(parseJvmObject("Order@1234", null)).toBeNull();
    expect(parseJvmObject("Order@1234", "java.lang.Object", { allowTypeMismatch: true })).toEqual({
      head: "Order",
      id: "1234",
      rest: "",
    });
    expect(parseJvmObject("Order@1234", null, { allowTypeMismatch: true })).toEqual({
      head: "Order",
      id: "1234",
      rest: "",
    });
  });

  it.each([
    ["42", "int"],
    ["true", "boolean"],
    ["'a'", "char"],
    ["3.14", "double"],
    ["null", "Order"],
    ["null", null],
    ['"hello"', "String"],
    ['"Order@1234"', "String"],
    ["Order@1234", "String"],
    ["Order@1234", "java.lang.String"],
    ["123@456", "int"],
    ["123@456", null],
    ["{'a': 1}", "dict"],
  ])("rejects non-markable value %s (%s)", (value, typeName) => {
    expect(parseJvmObject(value, typeName, { allowTypeMismatch: true })).toBeNull();
    expect(jvmObjectId(value, typeName, true)).toBeNull();
  });
});

describe("markableObject", () => {
  const row = (overrides: Partial<{ kind: string; value: string; typeName: string | null; error: string | null }>) => ({
    kind: "var",
    value: "Order@1234",
    typeName: "Order",
    error: null,
    ...overrides,
  });

  it.each(["java-debug", "java-analyzer", "kotlin-debug-adapter", "kotlin-lsp"])(
    "allows JVM object rows for %s",
    (adapter) => {
      expect(isJvmDebugAdapter(adapter)).toBe(true);
      expect(markableObject(row({}), adapter)).toEqual({ id: "1234", display: "Order@1234" });
      expect(markableObject(row({ kind: "watch", value: "com.example.Order@99" }), adapter)).toEqual({
        id: "99",
        display: "Order@99",
      });
      expect(markableObject(row({ kind: "eval" }), adapter)).toEqual({ id: "1234", display: "Order@1234" });
    },
  );

  it.each(["debugpy", "js-debug", "lldb-dap", "gdb", "delve", "netcoredbg", "php-debug", "", null])(
    "rejects non-JVM adapter %s",
    (adapter) => {
      expect(isJvmDebugAdapter(adapter)).toBe(false);
      expect(markableObject(row({}), adapter)).toBeNull();
    },
  );

  it("rejects primitives, null, errors, and non-value rows even in java-debug", () => {
    expect(markableObject(row({ value: "42", typeName: "int" }), "java-debug")).toBeNull();
    expect(markableObject(row({ value: "null", typeName: "Order" }), "java-debug")).toBeNull();
    expect(markableObject(row({ value: '"hi"', typeName: "String" }), "java-debug")).toBeNull();
    expect(markableObject(row({ error: "Cannot evaluate" }), "java-debug")).toBeNull();
    expect(markableObject(row({ kind: "scope" }), "java-debug")).toBeNull();
    expect(markableObject(row({ kind: "message" }), "java-debug")).toBeNull();
  });
});

describe("session-scoped object marks store", () => {
  it("stores trimmed labels per session, isolates sessions, and removes empty sessions on unmark", () => {
    markObject(1, "1234", "  primary  ");
    markObject(1, "9999", "   ");
    markObject(2, "1234", "other");

    expect(useObjectMarks.getState().bySession).toEqual({
      1: { "1234": "primary" },
      2: { "1234": "other" },
    });
    expect(markForValue(useObjectMarks.getState().bySession[1], "Order@1234", "Order", true)).toBe("primary");
    expect(markForValue(useObjectMarks.getState().bySession[2], "Order@1234", "Order", true)).toBe("other");
    expect(markForObjectId(useObjectMarks.getState().bySession[1], 1234)).toBe("primary");
    expect(markForObjectId(useObjectMarks.getState().bySession[1], "toString")).toBeNull();

    unmarkObject(1, "1234");
    expect(useObjectMarks.getState().bySession[1]).toBeUndefined();
    expect(useObjectMarks.getState().bySession[2]).toEqual({ "1234": "other" });
  });

  it("clears marks on session termination, removal, fresh adoption, and reset", () => {
    adoptSession(10, { adapter: "java-debug", status: "paused" });
    adoptSession(11, { adapter: "java-debug", status: "paused" });
    markObject(10, "42", "first");
    markObject(11, "42", "second");

    handleDebugEvent(10, { kind: "terminated" });
    expect(useObjectMarks.getState().bySession[10]).toBeUndefined();
    expect(useObjectMarks.getState().bySession[11]).toEqual({ "42": "second" });

    removeSession(11);
    expect(useObjectMarks.getState().bySession[11]).toBeUndefined();

    // A stale mark left before a new session reuses an id is cleared on adoptSession.
    markObject(20, "77", "stale");
    expect(useDebug.getState().sessions[20]).toBeUndefined();
    adoptSession(20, { adapter: "java-debug", status: "running" });
    expect(useObjectMarks.getState().bySession[20]).toBeUndefined();

    markObject(20, "77", "live");
    resetSessions();
    expect(useObjectMarks.getState().bySession).toEqual({});
  });
});
