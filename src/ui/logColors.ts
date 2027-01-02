/**
 * Console log-line colours by level (Settings › Build, Execution, Deployment ›
 * Console). Detection mirrors the `log` editor mode (`editor/core/cm/log.ts`):
 * explicit `level=`/`severity=` fields and `[warn]`/`<Info>` markers match in
 * any case, bare words only in upper case, so prose stays plain. .NET, Serilog and
 * Monolog lines have level words of their own, read only where those loggers put them.
 */
import { headerLevel, LEVELS } from "@/platform/logLevels";

export type LogLevel = "error" | "warn" | "info" | "debug" | "trace";

/** Explicit level fields: JSON `"level":"info"`, logfmt `level=error`, GCP `severity`. */
const KEY_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:level|lvl|severity)["']?\\s*[:=]\\s*["']?(${LEVELS})\\b`, "i");
/** Bracketed markers: Maven `[ERROR]`, log4j2 `<Info>`. */
const MARK_RE = new RegExp(`[\\[<](${LEVELS})[\\]>]`, "i");
/** Bare upper-case words at a word start (the `log` mode's rule). */
const BARE_RE = new RegExp(`(?:^|[^A-Za-z0-9_$.-])(${LEVELS})(?![A-Za-z0-9_])`);

const ALIAS: Record<string, LogLevel> = {
  FATAL: "error",
  CRITICAL: "error",
  SEVERE: "error",
  EMERG: "error",
  EMERGENCY: "error",
  FAIL: "error",
  CRIT: "error",
  FTL: "error",
  ALERT: "error",
  ERROR: "error",
  ERR: "error",
  WARNING: "warn",
  WARN: "warn",
  WRN: "warn",
  NOTICE: "warn",
  INFO: "info",
  INF: "info",
  DEBUG: "debug",
  DBUG: "debug",
  DBG: "debug",
  VERBOSE: "trace",
  TRACE: "trace",
  TRCE: "trace",
  VRB: "trace",
  FINEST: "trace",
  FINER: "trace",
  FINE: "trace",
};

export function detectLogLevel(text: string): LogLevel | null {
  // A known logger's own level is the most trusted, then an explicit declaration, a marker, a bare word.
  const word = headerLevel(text)?.word ?? (KEY_RE.exec(text) ?? MARK_RE.exec(text) ?? BARE_RE.exec(text))?.[1];
  return word ? (ALIAS[word.toUpperCase()] ?? null) : null;
}

/** A line's colour, or `undefined`: colouring off, a stream the IDE owns, or no level. */
export function logLineColor(
  text: string,
  kind: string,
  colors: { enabled: boolean } & Record<LogLevel, string>,
): string | undefined {
  if (!colors.enabled || (kind !== "stdout" && kind !== "stderr")) return undefined;
  const level = detectLogLevel(text);
  return level ? colors[level] : undefined;
}
