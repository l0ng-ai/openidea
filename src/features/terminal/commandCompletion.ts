/**
 * Command completion at a shell prompt (bash, zsh and fish with shell integration, which marks
 * the prompt's end). The popup opens by itself while a word is typed, as Settings › Tools ›
 * Terminal says, or on Basic Completion. Typing never runs anything: the project's host lists
 * folders. What is typed is read back from the screen, so the shell stays the one that edits it.
 */
import type { IDisposable, Terminal } from "@xterm/xterm";
import type { TerminalSuggestion } from "@/bindings";
import type { CompletionPopupMode } from "@/platform/workflowSettings";
import {
  completionInput,
  lastPart,
  textBeforeCursor,
  typedWord,
  type ShellSyntax,
  type TypedWord,
} from "./commandLine";
import type { PromptEnd } from "./smartCommands";

const DELAY_MS = 60;

export interface CompletionPopupState {
  items: { suggestion: TerminalSuggestion; input: string }[];
  index: number;
  /** The screen cell under which the names continue what is typed. */
  anchor: { x: number; y: number };
}

export interface CommandCompletionHost {
  /** Null while no prompt waits for input. */
  prompt(): PromptEnd | null;
  syntax(): ShellSyntax;
  mode(): CompletionPopupMode;
  suggest(word: TypedWord): Promise<TerminalSuggestion[]>;
  send(data: string): void;
}

export class CommandCompletion implements IDisposable {
  private state: CompletionPopupState | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly subs: IDisposable[];
  /** The user is typing a word: what the shell echoes is completed. */
  private typing = false;
  /** Opened with the shortcut: it then follows every word, whatever the setting. */
  private explicit = false;
  /** Keys went to the shell since the popup's names were looked up. */
  private stale = false;
  private line: string | null = null;
  private request = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly term: Terminal,
    private readonly host: CommandCompletionHost,
  ) {
    this.subs = [term.onWriteParsed(() => this.echoed()), term.onResize(() => this.close())];
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getState = () => this.state;

  /** Input on its way to the shell. Text and Backspace edit a word; any other key ends completion. */
  input(data: string) {
    if (data !== "\x7f" && /\p{Cc}/u.test(data)) return this.close();
    this.typing = true;
    this.stale = true;
  }

  /** Basic Completion. False when there is no prompt to complete at. */
  open(): boolean {
    const prompt = this.host.prompt();
    if (!prompt || textBeforeCursor(this.term, prompt) === null) return false;
    this.close();
    this.typing = this.explicit = true;
    this.lookUp();
    return true;
  }

  /** A key while the popup is open; false leaves it to the shell. */
  key(key: string): boolean {
    if (!this.state) return false;
    const { items, index } = this.state;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : items.length - 1;
      this.select((index + step) % items.length);
      return true;
    }
    if (key === "Escape") {
      this.close();
      return true;
    }
    if (key === "Enter" || key === "Tab") return this.accept(index);
    return false;
  }

  select(index: number) {
    if (this.state) this.show({ ...this.state, index });
  }

  /** False when the names are for text that has changed since: then the key is the shell's. */
  accept(index: number): boolean {
    const item = this.state?.items[index];
    const prompt = this.host.prompt();
    const current = !!prompt && !this.stale && textBeforeCursor(this.term, prompt) === this.line;
    this.close();
    if (!item || !current) return false;
    this.host.send(item.input);
    return true;
  }

  close() {
    this.request++;
    clearTimeout(this.timer);
    this.typing = this.explicit = this.stale = false;
    this.line = null;
    this.show(null);
  }

  dispose() {
    this.close();
    this.subs.forEach((s) => s.dispose());
  }

  private show(state: CompletionPopupState | null) {
    if (state === this.state) return;
    this.state = state;
    this.listeners.forEach((l) => l());
  }

  private echoed() {
    if (!this.typing) return;
    const prompt = this.host.prompt();
    if (!prompt) return this.close();
    if (textBeforeCursor(this.term, prompt) === this.line) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lookUp(), DELAY_MS);
  }

  private lookUp() {
    const prompt = this.host.prompt();
    const line = prompt && textBeforeCursor(this.term, prompt);
    if (line === null) return this.close();
    const request = ++this.request;
    this.line = line;
    this.stale = false;
    const syntax = this.host.syntax();
    const word = typedWord(line, syntax);
    if (!word || !(this.explicit || this.opensFor(word))) return this.show(null);
    this.host.suggest(word).then(
      (found) => {
        if (request !== this.request) return;
        // A name already typed in full leaves Enter to run the command.
        if (!this.explicit && found.some((s) => s.name === lastPart(word))) return this.show(null);
        const items = found.flatMap((suggestion) => {
          const input = completionInput(word, suggestion, syntax);
          return input ? [{ suggestion, input }] : [];
        });
        if (!items.length) return this.show(null);
        const { cursorX, cursorY } = this.term.buffer.active;
        this.show({ items, index: 0, anchor: { x: Math.max(0, cursorX - lastPart(word).length), y: cursorY } });
      },
      (error: unknown) => {
        console.error("terminal completion failed", error);
        if (request === this.request) this.close();
      },
    );
  }

  /** Not before a name is started: Enter after `ls ` or `cd src/` runs the command. */
  private opensFor(word: TypedWord): boolean {
    const mode = this.host.mode();
    return lastPart(word) !== "" && (mode === "always" || (mode === "parameters" && !word.command));
  }
}
