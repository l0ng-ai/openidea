import { findConsoleJson, type ConsoleJson } from "@/features/run/consoleJson";
import { stringText } from "./valueText";

/** debugpy leaves out the middle of a string longer than this, js-debug of one over 100,000. */
const SHORTENED_FROM = 65_000;
/** A string literal, also after a C pointer, the type of a Java object or the `b` of Python's bytes. */
const LITERAL = /^(b|0x[\da-fA-F]+ |[\w.$]+@\w+ )?((["'`])[^]*\3)$/;
/** A byte outside ASCII in Python's bytes, not the second half of `\\x`. */
const RAW_BYTE = /(?:^|[^\\])(?:\\\\)*\\x/;

/**
 * The JSON object, or list with one, that an expression evaluated to. JSON text comes as a string
 * literal: java-debug puts `"` around the text and escapes nothing, the escapes of others are resolved.
 */
export function findResultJson(result: string): ConsoleJson | null {
  const [, type, literal] = LITERAL.exec(result.trim()) ?? [];
  if (!literal) {
    // Strings inside a list or an object are escaped and may be shortened.
    const found = findConsoleJson(result);
    return found?.prefix ? null : found;
  }
  const unescaped = literal.startsWith('"') ? findConsoleJson(literal.slice(1, -1)) : null;
  if (unescaped) return unescaped;
  if (literal.length >= SHORTENED_FROM && /\.{3}|…/.test(literal)) return null;
  if (type === "b" && RAW_BYTE.test(literal)) return null;
  return findConsoleJson(stringText(literal));
}
