/** The cron expressions written in `@Scheduled(cron = "…")` of Java and Kotlin sources. */
import type { CronDialect } from "./describe";

export interface CronLiteral {
  expression: string;
  /** The offset after the closing quote. */
  end: number;
  dialect: CronDialect;
}

const IMPORT =
  /^[ \t]*import\s+(org\.springframework\.scheduling\.annotation|io\.quarkus\.scheduler)\.(?:Scheduled\b|\*)/m;

// Comments, text blocks, strings and characters are matched whole, so nothing inside them counts.
const TOKEN =
  /\/\*[\s\S]*?\*\/|\/\/.*|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|@Scheduled\s*\(|\bcron\s*=|[()]|[^\s\w]|\w+/g;

export function scheduledCrons(text: string): CronLiteral[] {
  const source = IMPORT.exec(text)?.[1];
  if (!source) return [];
  const dialect = source.startsWith("io.quarkus") ? "quartz" : "spring";
  const found: CronLiteral[] = [];
  /** Open parentheses since `@Scheduled(`, 0 outside the annotation. */
  let depth = 0;
  let previous = "";
  /** The string after `cron =`, taken once the next token shows that it is the whole value. */
  let value: CronLiteral | null = null;
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (token.startsWith("/*") || token.startsWith("//")) continue;
    if (value && (token === "," || token === ")")) found.push(value);
    value = null;
    if (token.startsWith("@Scheduled")) depth = 1;
    else if (depth && token === "(") depth++;
    else if (depth && token === ")") depth--;
    else if (depth === 1 && previous.startsWith("cron") && previous.endsWith("=") && /^"(?!"")/.test(token))
      value = { expression: token.slice(1, -1), end: index + token.length, dialect };
    previous = token;
  }
  return found;
}
