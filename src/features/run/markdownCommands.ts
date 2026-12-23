/**
 * Run icons in Markdown files, like IDEA's Markdown command runner: ▶ on a shell
 * code block's opening fence runs the block in a new terminal tab, and ▶ on a
 * line of any code block runs it when a Run Anything provider recognizes the
 * command (`mvn test`, `./gradlew build`, a run configuration's name).
 */
import type { Extension } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { markdownCommandSettings } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { runAnythingProviderList } from "@/workbench/contributions";
import { entryGutter, type ScriptEntry } from "./npmGutter";

const SHELL = new Set(["sh", "bash", "zsh", "shell", "shellscript", "shell-script", "console"]);
const POWERSHELL = new Set(["powershell", "pwsh", "ps1"]);
/** The language of an info string: `bash`, `bash{1,3}`, or Pandoc's `{.bash .numberLines}`. */
const LANGUAGE = /^\{(?:[^}]*?\s)??\.([^\s{}]+)|^([^\s{}]+)/;

export interface CommandEntry extends ScriptEntry {
  kind: "block" | "line";
  /** What runs: the block's commands, or the line's. */
  lines: string[];
}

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

/** The column of `pos` within the innermost quote on its line; a tab goes to the next multiple of 4. */
function columnOf(text: string, pos: number): number {
  let column = 0;
  let quote = 0;
  for (let i = text.lastIndexOf("\n", pos - 1) + 1; i < pos; i++) {
    column += text[i] === "\t" ? 4 - (column % 4) : 1;
    // The space after a quote's marker belongs to the marker.
    if (text[i] === ">") quote = column + (/[ \t]/.test(text[i + 1]!) ? 1 : 0);
  }
  return column - quote;
}

/**
 * The lines of the fenced code block `block` without quote markers and what indents them up to the
 * fence's column. A tab that goes past that column stays, as `<<-` here-documents need theirs.
 */
function fencedLines(text: string, block: SyntaxNode): string[] {
  const fence = columnOf(text, block.from);
  let code = "";
  for (const part of block.getChildren("CodeText")) {
    let at = part.from;
    for (const line of text.slice(part.from, part.to).split("\n")) {
      let from = at;
      if (at > part.from) code += "\n";
      if (line) {
        while (/[ \t]/.test(text[from]!) && columnOf(text, from + 1) <= fence) from++;
        // Around a tab that reaches the content of a list item, the parser leaves out more than the indentation.
        while (/[ \t]/.test(text[from - 1] ?? "") && columnOf(text, from) > fence) from--;
      }
      code += text.slice(from, at + line.length);
      at += line.length + 1;
    }
  }
  return code.split("\n");
}

/**
 * The runnable places of Markdown `text`, parsed as `tree`: shell code blocks (on their opening
 * fence) and code block lines `accepts` recognizes as commands.
 */
export function markdownCommands(text: string, tree: Tree, accepts: (line: string) => boolean): CommandEntry[] {
  const out: CommandEntry[] = [];
  let line = 0;
  let counted = 0;
  tree.iterate({
    enter: ({ name, node }) => {
      if (name !== "FencedCode") return;
      for (let at = text.indexOf("\n", counted); at >= 0 && at < node.from; at = text.indexOf("\n", counted)) {
        line++;
        counted = at + 1;
      }
      const info = node.getChild("CodeInfo");
      const [, pandoc, plain] = (info && LANGUAGE.exec(text.slice(info.from, info.to))) ?? [];
      const language = (pandoc ?? plain ?? "").toLowerCase();
      const body = fencedLines(text, node);
      if (SHELL.has(language) || POWERSHELL.has(language)) {
        const commands = POWERSHELL.has(language)
          ? body.filter((l) => l.trim())
          : trimPrompt(language === "console" ? sessionCommands(body) : body);
        if (commands.length) out.push({ kind: "block", name: `block:${line}`, line, lines: commands });
      }
      body.forEach((raw, k) => {
        const [command] = trimPrompt([raw]);
        if (command && accepts(command))
          out.push({ kind: "line", name: `line:${command}`, line: line + 1 + k, lines: [command] });
      });
      return false;
    },
  });
  return out;
}

/** Whether a Run Anything provider runs `line` as a command it recognizes. */
function accepted(line: string): boolean {
  return runAnythingProviderList().some((p) => !!p.accepts?.(line));
}

async function runLine(line: string) {
  for (const p of runAnythingProviderList()) if (p.accepts?.(line) && p.execute && (await p.execute(line))) return;
}

const parentDir = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || "/";

/** The folders a block may run in: the setting's, or both when it asks and they differ. */
function directories(path: string): { project: string; file: string } | string | null {
  const { project, settings } = useProject.getState();
  if (!project?.root) return null;
  const file = parentDir(path);
  const choice = markdownCommandSettings(settings).commandDirectory;
  if (choice === "file") return file;
  if (choice === "project" || file === project.root) return project.root;
  return { project: project.root, file };
}

function runBlock(lines: string[], cwd: string) {
  void executeAction("terminal.runLines", { lines, cwd });
}

export async function commandMenuItems(entry: ScriptEntry, path: string): Promise<MenuItem[]> {
  const command = entry as CommandEntry;
  if (command.kind === "line") {
    const line = command.lines[0]!;
    return [{ label: tx`Run '${line}'`, icon: "run", run: () => void runLine(line) }];
  }
  const dirs = directories(path);
  if (!dirs) return [];
  const shown = typeof dirs === "string" ? "" : dirs.file.slice(dirs.project.length + 1) || dirs.file;
  if (typeof dirs === "string")
    return [{ label: tx`Run in Terminal`, icon: "terminal", run: () => runBlock(command.lines, dirs) }];
  return [
    { label: tx`Run from Project Root Directory`, icon: "terminal", run: () => runBlock(command.lines, dirs.project) },
    {
      label: tx`Run from Parent Directory of Current File (${shown})`,
      icon: "terminal",
      run: () => runBlock(command.lines, dirs.file),
    },
  ];
}

export function markdownCommandGutter(ctx: EditorDocContext): Extension {
  const { project, settings } = useProject.getState();
  if (!project?.trusted || !markdownCommandSettings(settings).runCommands) return [];
  return entryGutter(
    ctx,
    /\.(md|markdown)$/i,
    async (text) => {
      const { markdownLanguage } = await import("@codemirror/lang-markdown");
      return markdownCommands(text, markdownLanguage.parser.parse(text), accepted);
    },
    commandMenuItems,
    (entry) => {
      const command = entry as CommandEntry;
      return command.kind === "block" ? tx`Run in Terminal` : tx`Run '${command.lines[0]!}'`;
    },
  );
}
