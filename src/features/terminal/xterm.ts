import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from "@xterm/xterm";

export function createXterm(options: ITerminalOptions & ITerminalInitOnlyOptions): Terminal {
  const term = new Terminal({ ...options, allowProposedApi: true, mouseEventsRequireAlt: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  return term;
}
