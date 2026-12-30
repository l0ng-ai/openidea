/**
 * PowerShell completes the typed line inside its session, the only place that knows its cmdlets,
 * parameters and current location. A key its shell integration binds asks for it
 * (`POWERSHELL_INIT` in ide-terminal), and an OSC 133 mark brings the reply.
 */
import type { TerminalSuggestionKind } from "@/bindings";
import type { CompletionPopupMode } from "@/platform/workflowSettings";

/** Ctrl+Alt+Shift+F10 to F12. `shortcut` is Basic Completion; the others never run a program's own completer. */
export const POWERSHELL_COMPLETION_KEYS: Record<Exclude<CompletionPopupMode, "never"> | "shortcut", string> = {
  parameters: "\x1b[21;8~",
  always: "\x1b[23;8~",
  shortcut: "\x1b[24;8~",
};
/** `OSC 133;OpenIDEA;Completion;<base64>` answers a key. */
export const POWERSHELL_COMPLETION_MARK = "OpenIDEA;Completion;";

export interface ShellCompletion {
  /** The text before the cursor that was completed. */
  line: string;
  /** Characters at its end that the names continue. */
  typed: number;
  items: { name: string; kind: TerminalSuggestionKind; description: string | null; input: string }[];
}

const KINDS: Record<string, TerminalSuggestionKind> = {
  Command: "command",
  ProviderContainer: "directory",
  ProviderItem: "file",
};

/** The reply's lines: the typed line, where the completed word starts, its length, then the matches. */
export function parsePowerShellCompletion(data: string): ShellCompletion {
  const text = new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
  const [line = "", start = "", length = "", ...rows] = text.split("\n");
  // Only what ends at the cursor can be replaced by typing.
  const word = line.slice(Number(start));
  if (Number(start) + Number(length) !== line.length) return { line, typed: 0, items: [] };
  let typed = word.length;
  const items = rows.flatMap((row) => {
    const [type = "", completion = "", label = "", about = ""] = row.split("\t");
    const kind = KINDS[type] ?? "argument";
    const path = kind === "directory" || kind === "file";
    if (path) typed = word.length - Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) - 1;
    // Typing goes on in the folder; not past a closing quote.
    const replacement = kind === "directory" && !/['"]$/.test(completion) ? `${completion}\\` : completion;
    if (replacement === word) return [];
    const input = replacement.startsWith(word)
      ? replacement.slice(word.length)
      : "\x7f".repeat([...word].length) + replacement;
    const name = type.startsWith("Parameter") ? completion : label;
    return [{ name, kind, description: path || about === name ? null : about || null, input }];
  });
  return { line, typed, items };
}
