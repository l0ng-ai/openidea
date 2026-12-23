/** Level vocabulary shared by the `log` editor mode and the console line colouring (`ui/logColors`). */
export const LEVELS =
  "FATAL|CRITICAL|SEVERE|EMERG|ALERT|ERROR|ERR|WARNING|WARN|NOTICE|INFO|DEBUG|TRACE|VERBOSE|FINEST|FINER|FINE";

/** One part of a date, a time or a UTC offset. */
const STAMP = "[+-]?\\d[\\d:.,+/TZ-]{0,40}";
const LEADING_STAMP = `^(?:\\[?${STAMP}\\]?\\s+){0,4}`;
const DOTNET = `${LEADING_STAMP}(trce|dbug|info|warn|fail|crit)(?=: \\S+\\[-?\\d+\\]`;
/** The .NET console's `fail: Shop.Api[0]` alone on its line: the message follows, indented by six spaces. */
const DOTNET_ENTRY_RE = new RegExp(`${DOTNET}$)`);
const HEADERS = [
  // The .NET console, with the message on lines of its own or (SingleLine) after the category.
  new RegExp(`${DOTNET}(?:\\s|$))`),
  // Serilog: `[10:42:39 WRN] …` on the console, `2026-11-05 10:42:39.123 +00:00 [WRN] …` in files.
  new RegExp(`${LEADING_STAMP}\\[(?:${STAMP}\\s+)*(VRB|DBG|INF|WRN|ERR|FTL)(?=\\])`),
  // Monolog (Laravel, Symfony): `[2026-11-05 10:42:39] local.ERROR: …`.
  new RegExp(`${LEADING_STAMP}\\[\\d[^\\]]*\\] [^\\s[\\]]+\\.(${LEVELS}|EMERGENCY)(?=:(?:\\s|$))`),
];

/** The level a .NET, Serilog or Monolog line opens with, and its offset in the line. */
export function headerLevel(text: string): { word: string; at: number } | null {
  for (const re of HEADERS) {
    const m = re.exec(text);
    if (m) return { word: m[1]!, at: m[0].length - m[1]!.length };
  }
  return null;
}

/** Whether `text` is a .NET console header with its message on the lines below. */
export const opensDotnetEntry = (text: string) => DOTNET_ENTRY_RE.test(text);
export const DOTNET_MESSAGE_INDENT = "      ";
