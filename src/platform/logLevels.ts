/** Level vocabulary shared by the `log` editor mode and the console line colouring (`ui/logColors`). */
export const LEVELS =
  "FATAL|CRITICAL|SEVERE|EMERG|ALERT|ERROR|ERR|WARNING|WARN|NOTICE|INFO|DEBUG|TRACE|VERBOSE|FINEST|FINER|FINE";

// Sticky equivalents of the .NET, Serilog and Monolog header patterns, matched at each
// timestamp boundary. Running them at a known offset avoids re-scanning a line with
// the leading-timestamp regex's nested optional quantifiers on every streamed line.
const ONE_STAMP = /\[?[+-]?\d[\d:.,+/TZ-]{0,40}\]?\s+/y;
const STICKY_HEADERS = [
  /(trce|dbug|info|warn|fail|crit)(?=: \S+\[-?\d+\](?:\s|$))/y,
  /\[(?:[+-]?\d[\d:.,+/TZ-]{0,40}\s+)*(VRB|DBG|INF|WRN|ERR|FTL)(?=\])/y,
  new RegExp(`\\[\\d[^\\]]*\\] [^\\s[\\]]+\\.(${LEVELS}|EMERGENCY)(?=:(?:\\s|$))`, "y"),
];
const STICKY_DOTNET_ENTRY = /(trce|dbug|info|warn|fail|crit)(?=: \S+\[-?\d+\]$)/y;

/** Boundaries `LEADING_STAMP` can reach: 0, then up to four leading timestamp groups. */
function stampPositions(text: string): number[] {
  const positions = [0];
  let pos = 0;
  for (let i = 0; i < 4; i++) {
    ONE_STAMP.lastIndex = pos;
    const m = ONE_STAMP.exec(text);
    if (!m) break;
    pos = ONE_STAMP.lastIndex;
    positions.push(pos);
  }
  return positions;
}

/** The level a .NET, Serilog or Monolog line opens with, and its offset in the line. */
export function headerLevel(text: string): { word: string; at: number } | null {
  const positions = stampPositions(text);
  for (let h = 0; h < STICKY_HEADERS.length; h++) {
    const re = STICKY_HEADERS[h]!;
    // The original `{0,4}` quantifier is greedy: longest stamp prefix first.
    for (let p = positions.length - 1; p >= 0; p--) {
      const pos = positions[p]!;
      re.lastIndex = pos;
      const m = re.exec(text);
      if (m) return { word: m[1]!, at: pos + m[0].length - m[1]!.length };
    }
  }
  return null;
}

/** Whether `text` is a .NET console header with its message on the lines below. */
export function opensDotnetEntry(text: string): boolean {
  const positions = stampPositions(text);
  for (let p = positions.length - 1; p >= 0; p--) {
    STICKY_DOTNET_ENTRY.lastIndex = positions[p]!;
    if (STICKY_DOTNET_ENTRY.test(text)) return true;
  }
  return false;
}
export const DOTNET_MESSAGE_INDENT = "      ";
