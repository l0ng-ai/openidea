/** The agent CLIs (`claude`, `codex`, …) running in terminal tabs, as targets of "Send to Agent". */
import { tx } from "@/platform/i18n";
import { hostSupports } from "@/platform/hostCommands";
import { call, commands } from "@/platform/ipc";
import { hostOs } from "@/platform/remote";
import {
  editorService,
  maybeEditorService,
  toolWindowService,
  type TerminalAgentService,
  type TerminalAgentSession,
} from "@/workbench/contributions";
import { CLI_KIND, cliTitle } from "./cli";
import { terminalRuntime } from "./loader";
import type { TerminalSession } from "./session";

interface Shown {
  session: TerminalSession;
  title: string;
  reveal: () => void;
}

/** The running sessions with a tab, in the tool window and in the editor area. */
function shownSessions(): Shown[] {
  const rt = terminalRuntime();
  if (!rt) return [];
  const { tabs, sessions } = rt.useTerminals.getState();
  const shown: Shown[] = [];
  for (const tab of tabs) {
    const session = rt.getSession(tab.session);
    if (!session) continue;
    const reveal = () => {
      rt.selectTab(tab.id);
      toolWindowService().show("terminal", true);
    };
    shown.push({ session, title: rt.tabTitle(tab, sessions, tx), reveal });
  }
  for (const { input } of maybeEditorService()?.openTabs?.() ?? []) {
    const session = input.kind === CLI_KIND ? rt.cliSession(input.key) : undefined;
    if (!session) continue;
    const reveal = () => void editorService().openInput(input, { focus: true });
    shown.push({ session, title: cliTitle(input), reveal });
  }
  // An SSH tab's programs run on another machine, whose processes the project's host cannot see.
  return shown.filter(({ session }) => session.state.status === "running" && !session.desktopPty);
}

/**
 * The agents running in `shown`. Windows has no foreground process group to ask for, so there the
 * agent must also have bracketed paste on, which a program that only prints never does.
 */
async function agentsIn(shown: readonly Shown[]): Promise<(Shown & { agent: TerminalAgentSession })[]> {
  const found = await call(commands.termAgents());
  return shown.flatMap((s) => {
    const running = found.find((a) => a.id === s.session.terminalId);
    if (!running || (hostOs() === "windows" && !s.session.term.modes.bracketedPasteMode)) return [];
    return [{ ...s, agent: { key: s.session.key, agent: running.agent, title: s.title, cwd: running.cwd } }];
  });
}

export const terminalAgentService: TerminalAgentService = {
  list() {
    const shown = shownSessions();
    // A remote server older than the command has no answer.
    if (!shown.length || !hostSupports("term_agents")) return null;
    return agentsIn(shown).then((found) => found.map(({ agent }) => agent));
  },

  async type({ key, agent }, text) {
    // A name with a newline or an escape sequence would press keys in the agent.
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text))
      throw new Error(tx("Cannot paste this path safely: its name contains control characters."));
    // Asked again right before typing: the agent may have exited while the target was chosen.
    const now = (await agentsIn(shownSessions())).find((s) => s.agent.key === key && s.agent.agent === agent);
    if (!now || now.session.state.status !== "running") return false;
    const { session } = now;
    session.send(session.term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
    now.reveal();
    // The pane mounts again once its tool window or tab is shown.
    requestAnimationFrame(() => requestAnimationFrame(() => session.focus()));
    return true;
  },
};
