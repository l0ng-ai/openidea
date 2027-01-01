import type { UnityConsoleEntry } from "@/platform/ipc";
import type { LogLevel } from "@/ui/logColors";

/** One line appended to a Run console for a captured Unity Editor Console entry. */
export interface UnityConsoleLine {
  kind: "stdout" | "stderr";
  level: LogLevel;
  text: string;
}

function linesOf(text: string | null | undefined): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The console lines of a captured Unity Console entry: its message and stack frames as written,
 * so the shared Run console link matcher makes workspace frames clickable. Warnings and errors
 * carry their level for colouring and the shared console level filters.
 */
export function unityConsoleLines(entry: UnityConsoleEntry): UnityConsoleLine[] {
  const level: LogLevel = entry.level === "error" ? "error" : entry.level === "warning" ? "warn" : "info";
  const kind = entry.level === "error" ? "stderr" : "stdout";
  const lines = [...linesOf(entry.message), ...linesOf(entry.stackTrace)];
  return lines.map((line) => ({ kind, level, text: `${line}\n` }));
}
