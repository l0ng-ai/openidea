/**
 * Running shell code blocks from Markdown: shared by the editor gutter and the preview's
 * ▶ button so both accept the same languages and strip prompts and comments the same way.
 */

const SHELL = new Set(["sh", "bash", "zsh", "shell", "shellscript", "shell-script", "console"]);
const POWERSHELL = new Set(["powershell", "pwsh", "ps1"]);

/** `line` without a trailing `# comment` outside quotes. */
function stripComment(line: string): string {
  let single = false;
  let double = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'" && !double) single = !single;
    else if (c === '"' && !single) double = !double;
    else if (c === "#" && !single && !double && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i).trimEnd();
  }
  return line;
}

/** A `$` prompt; `$HOME`, `${x}` and `$(x)` start the command itself. */
const PROMPT = /^\s*\$(?=\s|$)/;

/** A here-document's redirection, `<<EOF`, `<<-EOF` or `<<'EOF'`; `<<<` is a here-string. */
const HEREDOC = /(?:^|[^<])<<(-?)[ \t]*(["']?)([A-Za-z_][\w.-]*)\2/;

/** The index of the line that ends the here-document `command` (at `index`) starts, or -1. */
function heredocEnd(lines: readonly string[], index: number, command: string): number {
  const [, dash, , word] = HEREDOC.exec(command) ?? [];
  return word ? lines.findIndex((l, i) => i > index && (dash ? l.replace(/^\t+/, "") : l) === word) : -1;
}

/**
 * Shell lines without a leading `$` prompt or trailing comments; empty lines dropped. The text of a
 * here-document is input, not commands: it stays as written, except for leading tabs, which the
 * terminal's shell would take for a completion request.
 */
export function trimPrompt(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const command = stripComment(lines[i]!.replace(PROMPT, "")).trim();
    if (!command) continue;
    out.push(command);
    const end = heredocEnd(lines, i, command);
    if (end < 0) continue;
    out.push(...lines.slice(i + 1, end + 1).map((l) => l.replace(/^\t+/, "")));
    i = end;
  }
  return out;
}

/**
 * The commands of a `console` block, a recorded session: where its commands have a `$` prompt, the
 * other lines are what they printed. A command goes on after a trailing backslash (the next line may
 * have the shell's `>` prompt) and through its here-document.
 */
function sessionCommands(lines: readonly string[]): readonly string[] {
  if (!lines.some((l) => PROMPT.test(l))) return lines;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!PROMPT.test(lines[i]!)) continue;
    out.push(lines[i]!);
    const end = heredocEnd(lines, i, stripComment(lines[i]!));
    while (i < end) out.push(lines[++i]!);
    while (end < 0 && lines[i]!.endsWith("\\") && i + 1 < lines.length) out.push(lines[++i]!.replace(/^> ?/, ""));
  }
  return out;
}

/** The runnable commands of a fenced block in `language`; empty for other languages or empty blocks. */
export function runnableCommands(language: string, lines: readonly string[]): string[] {
  const lang = language.toLowerCase();
  if (POWERSHELL.has(lang)) return lines.filter((l) => l.trim());
  if (!SHELL.has(lang)) return [];
  return trimPrompt(lang === "console" ? sessionCommands(lines) : lines);
}

/** The commands of a preview code block whose `<code>` class names `language` and whose text is `source`. */
export function previewBlockCommands(language: string | null | undefined, source: string): string[] {
  return runnableCommands((language ?? "").trim().toLowerCase(), source.split("\n"));
}
