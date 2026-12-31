/**
 * The project's Flask application for the Python Console (PyCharm's Flask Console): the same
 * candidate files and shapes as the run-configuration detector (`crates/ide-run/src/detect.rs`),
 * as `<module>:<attribute>` (`<module>:<factory>()` for a factory) relative to the project root.
 */
import { call, commands } from "@/platform/ipc";

/** Candidate files in the project root and `src/`, in the run detector's order: file and module. */
const APPS = [
  ["app.py", "app"],
  ["wsgi.py", "wsgi"],
  ["main.py", "main"],
  ["app/main.py", "app.main"],
] as const;

const CANDIDATES = ["", "src/"].flatMap((dir) =>
  APPS.map(([file, module]) => ({ path: `${dir}${file}`, module: dir ? `src.${module}` : module })),
);

/** The names Flask calls when the environment is given a module: `module:create_app()`. */
const FACTORIES = ["create_app", "make_app"] as const;

const IDENT = /^[\p{L}\p{N}_]+$/u;
const WORD = /[\p{L}\p{N}_]/u;
const isIdent = (text: string) => IDENT.test(text);

type CodeLine = { indent: number; code: string };

/** Python lines with comments removed and string literals blanked, as the run detector reads them. */
function pythonCodeLines(text: string): CodeLine[] {
  const lines: CodeLine[] = [];
  let triple: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    let indent = 0;
    while (raw[indent] === " " || raw[indent] === "\t") indent++;
    const chars = Array.from(raw);
    let code = "";
    let quote: string | null = null;
    let i = 0;
    while (i < chars.length) {
      const c = chars[i]!;
      if (triple !== null) {
        if (c === "\\") i += 2;
        else if (c === triple && chars[i + 1] === triple && chars[i + 2] === triple) {
          triple = null;
          code += '""';
          i += 3;
        } else i += 1;
        continue;
      }
      if (quote !== null) {
        if (c === "\\") i += 2;
        else if (c === quote) {
          quote = null;
          i += 1;
        } else i += 1;
        continue;
      }
      if (c === "#") break;
      if (c === '"' || c === "'") {
        if (chars[i + 1] === c && chars[i + 2] === c) {
          triple = c;
          code += '""';
          i += 3;
        } else {
          quote = c;
          code += '""';
          i += 1;
        }
      } else {
        code += c;
        i += 1;
      }
    }
    lines.push({ indent, code: code.trim() });
  }
  return lines;
}

/** Whether `value` starts with `Flask(...)` or `flask.Flask(...)`. */
function isFlaskCall(value: string): boolean {
  const call = value.trimStart().replace(/^flask\./, "");
  return call.startsWith("Flask") && call.slice("Flask".length).trimStart().startsWith("(");
}

/** The variable a module-level `name = Flask(...)` / `name = flask.Flask(...)` assigns, if any. */
function flaskAppAttribute(text: string): string | null {
  for (const { indent, code } of pythonCodeLines(text)) {
    if (indent !== 0) continue;
    const at = code.indexOf("=");
    if (at < 0) continue;
    const variable = code.slice(0, at).trimEnd().split(":")[0]!.trimEnd();
    if (isIdent(variable) && isFlaskCall(code.slice(at + 1))) return variable;
  }
  return null;
}

/** The code of a one-line `def` suite (`def create_app(): return ...`), if any. */
function inlineBody(code: string, start: number): string | null {
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    const c = code[i];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) {
        const rest = code.slice(i + 1).trimStart();
        if (!rest.startsWith(":")) return null;
        return rest.slice(1).trim() || null;
      }
    }
  }
  return null;
}

/** The expression of a `return` statement (empty for a bare `return`), if `code` is one. */
function returnExpr(code: string): string | null {
  if (!code.startsWith("return")) return null;
  const rest = code.slice("return".length);
  const first = rest.slice(0, 1);
  if (first && WORD.test(first)) return null;
  return rest.trim();
}

/** `name = value` or `name: Type = value` on one line, where `name` is an identifier. */
function assignmentParts(code: string): [string, string] | null {
  for (let i = 0; i < code.length; i++) {
    if (code[i] !== "=") continue;
    const prev = i > 0 ? code[i - 1] : undefined;
    const next = code[i + 1];
    if (next === "=" || (prev !== undefined && "=!<>+-*/%&|^@:".includes(prev))) continue;
    const variable = code.slice(0, i).trimEnd().split(":")[0]!.trimEnd();
    return isIdent(variable) ? [variable, code.slice(i + 1).trimStart()] : null;
  }
  return null;
}

/** Whether a factory body returns Flask apps only: `return Flask(...)` or `return` of an assigned one. */
function isFactoryBody(lines: readonly CodeLine[], base: number): boolean {
  let assigned: string | null = null;
  let returns = 0;
  let otherReturn = false;
  let skipIndent: number | null = null;
  for (const { indent, code } of lines) {
    if (!code) continue;
    if (skipIndent !== null) {
      if (indent > skipIndent) continue;
      skipIndent = null;
    }
    if (code.startsWith("def ") || code.startsWith("async def ") || code.startsWith("class ")) {
      skipIndent = indent;
      continue;
    }
    const expr = returnExpr(code);
    if (expr !== null) {
      returns++;
      const factory = expr !== "" && ((isIdent(expr) && assigned === expr) || isFlaskCall(expr));
      if (!factory) otherReturn = true;
      continue;
    }
    if (indent !== base) continue;
    const parts = assignmentParts(code);
    if (!parts) continue;
    const [variable, value] = parts;
    if (isFlaskCall(value)) assigned = variable;
    else if (assigned === variable) assigned = null;
  }
  return returns > 0 && !otherReturn;
}

/** The module-level `create_app` / `make_app` factory returning a Flask app, if any. */
function flaskAppFactory(text: string): string | null {
  const lines = pythonCodeLines(text);
  for (const factory of FACTORIES) {
    const prefix = `def ${factory}(`;
    const start = lines.findIndex((line) => line.indent === 0 && line.code.startsWith(prefix));
    if (start < 0) continue;
    const inline = inlineBody(lines[start]!.code, prefix.length);
    let body: readonly CodeLine[];
    let base: number;
    if (inline !== null) {
      body = [{ indent: 1, code: inline }];
      base = 1;
    } else {
      let end = lines.length;
      for (let j = start + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (next.indent === 0 && next.code.length > 0) {
          end = j;
          break;
        }
      }
      body = lines.slice(start + 1, end);
      const first = body.find((entry) => entry.code.length > 0);
      if (!first) continue;
      base = first.indent;
      if (base === 0) continue;
    }
    if (isFactoryBody(body, base)) return factory;
  }
  return null;
}

/** `<module>:<attribute>` of the project's Flask app; a module-level assignment wins over a factory. */
export function flaskAppSpec(files: Readonly<Record<string, string>>): string | null {
  for (const { path, module } of CANDIDATES) {
    const text = files[path];
    const attribute = text === undefined ? null : flaskAppAttribute(text);
    if (attribute) return `${module}:${attribute}`;
  }
  for (const { path, module } of CANDIDATES) {
    const text = files[path];
    const factory = text === undefined ? null : flaskAppFactory(text);
    if (factory) return `${module}:${factory}()`;
  }
  return null;
}

/**
 * Environment that has the console driver set Flask up (PyCharm's Flask Console), when the project
 * has a Flask app. The OPENIDEA_ prefix keeps an inherited FLASK_APP from the user's shell from
 * starting Flask setup by itself; the driver uses FLASK_APP when the environment also sets it.
 */
export async function flaskEnv(root: string | null | undefined): Promise<Record<string, string>> {
  if (!root) return {};
  const base = root.replace(/\/+$/, "");
  const texts = await Promise.all(
    CANDIDATES.map(({ path }) => call(commands.fsReadText(`${base}/${path}`)).catch(() => null)),
  );
  const files: Record<string, string> = {};
  CANDIDATES.forEach(({ path }, i) => {
    const text = texts[i];
    if (text !== null && text !== undefined) files[path] = text;
  });
  const spec = flaskAppSpec(files);
  return spec ? { OPENIDEA_FLASK_APP: spec } : {};
}
