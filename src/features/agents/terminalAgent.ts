/**
 * "Send to Agent" with an agent CLI (`claude`, `codex`, …) running in a Terminal tab: types the `@`
 * references into its input, without Enter.
 */
import { tx } from "@/platform/i18n";
import { hostOs } from "@/platform/remote";
import { showContextMenu } from "@/ui";
import { notifications, terminalAgents, type TerminalAgentSession } from "@/workbench/contributions";
import { relativeTo } from "./composerModel";
import { providerIcon } from "./model";
import { pathTargets, selectionTarget, sendPaths, sendSelection } from "./references";
import { agentIcon, agentMessageTarget, type ReferenceTarget } from "./store";

const NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  qwen: "Qwen Code",
  opencode: "OpenCode",
  copilot: "GitHub Copilot",
  "cursor-agent": "Cursor",
};
const nameOf = ({ agent }: TerminalAgentSession) => NAMES[agent] ?? agent;

/** The target used last in this window: a terminal session's key, or the agent message. */
const MESSAGE = "message";
let lastTarget: string | null = null;

/**
 * `target` as the agent reads it: `@src/a.ts#L3-8`, relative to the directory it works in (absolute
 * outside it). Claude Code takes a path with spaces, its lines included, in double quotes. Gemini CLI
 * and its fork Qwen Code take quotes on Windows only and backslashes elsewhere, and end a bare path at
 * punctuation too. The other agents pass the text on to the model.
 */
export function terminalReference({ path, lines }: ReferenceTarget, { agent, cwd }: TerminalAgentSession): string {
  const folder = /[\\/]$/.test(path);
  const rel = relativeTo([cwd], path);
  const file = rel === null ? path : folder && rel !== "." ? `${rel}/` : rel;
  const range = !lines ? "" : lines.from === lines.to ? `#L${lines.from}` : `#L${lines.from}-${lines.to}`;
  const escapes = agent === "gemini" || agent === "qwen";
  if (escapes && hostOs() !== "windows") return `@${file.replace(/[^\p{L}\p{N}_./:@%+=~-]/gu, "\\$&")}${range}`;
  if (!(escapes ? /[^\p{L}\p{N}_./\\:@%+=~-]/u : /\s/).test(file)) return `@${file}${range}`;
  if (file.includes('"')) throw new Error(tx("The agent cannot read a path with both spaces and double quotes."));
  return `@"${file}${range}"`;
}

async function typeInto(session: TerminalAgentSession, targets: readonly ReferenceTarget[]) {
  lastTarget = session.key;
  const name = nameOf(session);
  try {
    const text = targets.map((target) => terminalReference(target, session)).join(" ");
    // The space keeps what is typed next out of the last path.
    if (await terminalAgents()?.type(session, `${text} `)) return;
    notifications().notify({ level: "warning", title: tx`${name} is no longer running in this terminal` });
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx`Cannot send to ${name}`,
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The Send to Agent action: the editor's selection, or `paths`. It goes to the only target there is:
 * the agent message typed last or a terminal's agent. With several, a popup asks, the one used last first.
 */
export async function sendToAgent(paths?: readonly string[]): Promise<void> {
  const toMessage = () => void (paths ? sendPaths(paths) : sendSelection());
  const targets = paths ? pathTargets(paths) : selectionTarget();
  const running = targets.length ? terminalAgents()?.list() : null;
  if (!running) return toMessage();
  const sessions = await running.catch(() => []);
  if (!sessions.length) return toMessage();
  const message = agentMessageTarget();
  if (!message && sessions.length === 1) return typeInto(sessions[0]!, targets);

  const choices = sessions.map((session) => ({
    id: session.key,
    label: `${nameOf(session)} — ${session.title}`,
    verbatim: true,
    icon: providerIcon(session.agent === "cursor-agent" ? "cursor" : session.agent),
    run: () => void typeInto(session, targets),
  }));
  if (message)
    choices.unshift({
      id: MESSAGE,
      label: message.task?.title || tx("New Task"),
      verbatim: true,
      icon: message.task ? agentIcon(message.task.provider) : "toolwindow-agents",
      run: () => {
        lastTarget = MESSAGE;
        toMessage();
      },
    });
  // The popup opens on its first row, so Enter sends to the target used last.
  choices.sort((a, b) => Number(b.id === lastTarget) - Number(a.id === lastTarget));
  showContextMenu("center", choices, { title: "Send to Agent", numbers: true });
}
