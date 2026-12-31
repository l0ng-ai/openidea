/** IDEA's "Explain shell": opens the command at the caret, or the selected one, on explainshell.com. */
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { confirm } from "@/workbench/messages";
import { shellCommands, type ShellCommand } from "./commands";

/** The light bulb parses the text after each pause in typing, on the UI thread. */
const MAX_CHARS = 1_000_000;
/** explainshell.com cuts off the rest of a longer command. */
const MAX_COMMAND = 1000;

const parsed = new WeakMap<Text, ShellCommand[]>();

/** The commands of `text`, none when its nesting is too deep to follow. */
function commandsIn(text: string): ShellCommand[] {
  try {
    return shellCommands(text);
  } catch {
    return [];
  }
}

/** The commands of `doc`, kept until the next edit, as the bulb asks on each caret move. */
export function commandsOf(doc: Text): ShellCommand[] {
  let found = parsed.get(doc);
  if (!found) parsed.set(doc, (found = doc.length > MAX_CHARS ? [] : commandsIn(doc.toString())));
  return found;
}

/** The selected text, or the command at the caret; null when explainshell.com, which reads one line without arithmetic, can't take it. */
function commandAt({ state }: EditorView): string | null {
  const { empty, from, to, head } = state.selection.main;
  let command: string | undefined;
  if (empty) command = commandsOf(state.doc).find((c) => c.from <= head && head <= c.to)?.text;
  else if (to - from <= MAX_CHARS) {
    command = state.sliceDoc(from, to).trim();
    const [first] = command.includes("\n") ? commandsIn(command) : [];
    if (first?.from === 0 && first.to === command.length) command = first.text;
  }
  return command && command.length <= MAX_COMMAND && !/\n|\$\(\(/.test(command) ? command : null;
}

export function explainShellIntentions(view: EditorView): ContributedIntention[] {
  const command = commandAt(view);
  if (command === null) return [];
  return [
    {
      id: "shell.explain",
      label: tx("Explain shell"),
      icon: "external-link",
      run: async () => {
        const agreed = await confirm({
          title: "Explain shell",
          message: tx`This command will be sent to explainshell.com: ${command}`,
          ok: "Open in Browser",
        });
        if (agreed) await openExternalUrl(`https://explainshell.com/explain?cmd=${encodeURIComponent(command)}`);
      },
    },
  ];
}
