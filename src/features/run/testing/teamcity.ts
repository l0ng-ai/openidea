/**
 * TeamCity service messages (`##teamcity[testStarted name='…' …]`): PHPUnit's `--teamcity` output and
 * the Gradle test init script (`gradleTests.gradle`) report each test with them.
 */
import { TestStdout } from "./types";

const MESSAGE_START = /^\s*##teamcity\[(\w+)/;

/** TeamCity escapes: `|n` `|r` `|'` `|[` `|]` `||` and `|0xNNNN`. */
function unescape(value: string): string {
  return value.replace(/\|(0x[0-9a-fA-F]{4}|.)/g, (_, c: string) => {
    if (c.startsWith("0x")) return String.fromCharCode(Number.parseInt(c, 16));
    return c === "n" ? "\n" : c === "r" ? "\r" : c;
  });
}

export interface ServiceMessage {
  kind: string;
  attrs: Record<string, string>;
}

/** The service message on `line`, or null for any other output. */
export function serviceMessage(line: string): ServiceMessage | null {
  const attrs: Record<string, string> = {};
  const kind = readMessage(line, attrs);
  return kind ? { kind, attrs } : null;
}

// A repeated alternative per character exhausts WebKit's regexp stack on large comparisons.
// Validate the same syntax for the console, without decoding values it will discard.
function readMessage(line: string, attrs?: Record<string, string>): string | null {
  const start = MESSAGE_START.exec(line);
  if (!start) return null;
  const attribute = /\s+([\w.-]+)='/y;
  let pos = start[0].length;
  while (pos < line.length) {
    attribute.lastIndex = pos;
    const key = attribute.exec(line);
    if (!key) break;
    const valueStart = attribute.lastIndex;
    pos = valueStart;
    while (pos < line.length && line[pos] !== "'") {
      if (line[pos] === "|") {
        pos++;
        if (/[\r\n\u2028\u2029]/.test(line[pos] ?? "")) return null;
      }
      pos++;
    }
    if (pos >= line.length) return null;
    if (attrs) attrs[key[1]!] = unescape(line.slice(valueStart, pos));
    pos++;
  }
  return /^\s*\]\s*$/.test(line.slice(pos)) ? start[1]! : null;
}

/**
 * Console text of a run reporting through service messages: the messages feed the test tree. With
 * `testOutput`, a test's own stdout / stderr (`testStdOut`, `testStdErr`) and its failure are shown in
 * the console too, so the run reads like the program's output with no test selected (OpenIDEA's JUnit
 * runner and the Gradle init script report them only through these messages), `testStdErr` as stderr.
 */
export class TeamcityOutput extends TestStdout {
  constructor(feedLine: (line: string) => void, testOutput = false) {
    super(feedLine, (line) => {
      if (!testOutput) return readMessage(line) ? "" : line + "\n";
      const message = serviceMessage(line);
      if (!message) return line + "\n";
      if (message.kind === "testStdOut") return message.attrs.out ?? "";
      if (message.kind === "testStdErr") return { kind: "stderr", text: message.attrs.out ?? "" };
      if (message.kind !== "testFailed") return "";
      const failure = (message.attrs.details || message.attrs.message || "").replace(/\n$/, "");
      return failure ? failure + "\n" : "";
    });
  }
}
