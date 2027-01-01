/**
 * Tools pages: Terminal, Actions on Save, External Tools and Agents › Chat. Consumed
 * by the terminal feature, the editor save participants, the run feature
 * (External Tools actions) and the agent task editor.
 */

import { FontPicker } from "../components/FontPicker";
import { useSettingFocus } from "../components/settingFocus";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { quotePath } from "@/platform/commandLine";
import { compileOutputFilter } from "@/platform/outputFilters";
import { choosePath } from "@/platform/choosePath";
import { open } from "@/platform/dialog";
import { commands, isTauri } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { hostOs, useRemote } from "@/platform/remote";
import { playTerminalBell } from "@/platform/sound";
import {
  DEFAULT_EXTERNAL_TOOL,
  EXTERNAL_TOOL_MACROS,
  WORKFLOW_LIMITS,
  type ExternalToolValid,
} from "@/platform/workflowSettings";
import { Button, Checkbox, hasIcon, IconButton, Input, Menu, type SelectOption, Slider, T } from "@/ui";
import {
  FormGroup,
  GlobListEditor,
  NumberInput,
  Row,
  SearchLabel,
  Section,
  Select,
  SettingSelect,
  Toggle,
} from "../components/Form";
import { useLabelMatch, usePageContext, useSetting, useSettingsFormFor } from "../components/context";
import { selectPage, setQuery } from "../model/staging";
import { MirrorPrefixRow } from "./DownloadSources";
import { ReadAloudVoice } from "./ReadAloudVoice";
import type { OptionSpec, PageSpec } from "./spec";
import { BoundToggle, Grid, PageLink, TableEditor } from "./workflowControls";
import styles from "./Workflow.module.css";
import terminalStyles from "./TerminalSettings.module.css";
import { tx } from "@/platform/i18n";
import { DEFAULT_WORKFLOW, TERMINAL_MAX_FPS_OPTIONS } from "@/platform/workflowSettings";
import { AGENT_IDLE_RELEASE_LIMITS } from "@/platform/agentSettings";
import { DEFAULT_SETTINGS } from "../model/schema";
import { updateWebSettings, useWebSettings, type DefaultBrowserSetting } from "@/platform/webSettings";
import { browserDisplayName, loadInstalledBrowsers, useInstalledBrowsers } from "@/platform/webBrowsers";

export const TOOLS_GROUP = "Tools";

const COMPLETION_POPUP_OPTIONS = [
  { value: "parameters", label: "Only for parameters" },
  { value: "always", label: "Always" },
  { value: "never", label: "Never" },
];

const SEND_KEY_OPTIONS = [
  { value: "enter", label: "Enter" },
  { value: "modEnter", label: "⌘Enter" },
];
const APP_TITLE_OPTIONS = [
  { value: "running", label: "When command is running" },
  { value: "always", label: "Always" },
  { value: "off", label: "Never" },
];
const WHILE_RUNNING_OPTIONS = [
  { value: "queue", label: "Queues the message for after the turn" },
  { value: "steer", label: "Sends it into the turn" },
];
const READ_ALOUD_SPEED_OPTIONS = [
  { value: "slow", label: "Slow (0.8×)" },
  { value: "normal", label: "Normal" },
  { value: "fast", label: "Fast (1.25×)" },
  { value: "faster", label: "Faster (1.5×)" },
  { value: "fastest", label: "Fastest (2×)" },
];
const NETWORK_RETRY_WINDOW_OPTIONS = [
  { value: "off", label: "Off (ask to resume)" },
  { value: "15m", label: "15 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "4h", label: "4 hours" },
  { value: "24h", label: "24 hours" },
];
const RESUME_INTERRUPTED_OPTIONS = [
  { value: "ask", label: "Ask to resume" },
  { value: "restart", label: "Auto-resume after IDE update or restart" },
  { value: "window", label: "Auto-resume within recovery window" },
  { value: "off", label: "Never auto-resume" },
];
const TOOL_CALL_OPTIONS = [
  { value: "grouped", label: "Grouped by what they did" },
  { value: "each", label: "One per line" },
];
const CONVERSATION_WIDTH_OPTIONS = [
  { value: "normal", label: "Normal" },
  { value: "wide", label: "Wide" },
  { value: "full", label: "Full" },
];
const THINKING_OPTIONS = [
  { value: "auto", label: "Open while it streams" },
  { value: "expanded", label: "Always open" },
  { value: "collapsed", label: "Folded" },
];

const L = WORKFLOW_LIMITS;
const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);

// ---------------------------------------------------------------------------
// Terminal

function TerminalTextSetting({
  k,
  label,
  placeholder,
  hint,
  mono,
}: {
  k: string;
  label: string;
  placeholder?: string;
  hint?: ReactNode;
  mono?: boolean;
}) {
  const [value, set] = useSetting<string>(k);
  const id = useId();
  return (
    <Row label={label} htmlFor={id} hint={hint} className={terminalStyles.textRow}>
      <Input
        id={id}
        mono={mono}
        className={terminalStyles.field}
        value={value}
        placeholder={placeholder}
        onChange={(e) => set(e.target.value)}
      />
    </Row>
  );
}

function StartDirectoryRow() {
  return (
    <TerminalTextSetting
      k="terminal.startDirectory"
      label="Start directory"
      placeholder="Project root"
      mono
      hint="Relative paths resolve against the project root. “Open in Terminal” still opens the chosen folder."
    />
  );
}

/** The placeholder is the name an empty field gives new tabs (`defaultTabBase` of the terminal). */
function TabNameRow() {
  const host = useRemote((s) => s.session?.host);
  return <TerminalTextSetting k="terminal.tabName" label="Default Tab name" placeholder={host || "Local"} />;
}

const ENV_COLUMNS = [
  { key: "name", title: "Name", placeholder: "NAME", mono: true },
  { key: "value", title: "Value", placeholder: "value", mono: true },
];

function EnvRow() {
  const [env, setEnv] = useSetting<Record<string, string>>("terminal.env");
  return (
    <Row label="Environment variables" stacked hint="Added to the environment of new terminal sessions.">
      <TableEditor
        rows={Object.entries(env).map(([name, value]) => ({ name, value }))}
        columns={ENV_COLUMNS}
        onChange={(rows) => setEnv(Object.fromEntries(rows.map((r) => [r.name ?? "", r.value ?? ""])))}
        empty="No variables"
        aria-label="Environment variables"
      />
    </Row>
  );
}

function ShellPathRow() {
  const [value, set] = useSetting<string>("terminal.shellPath");
  const [detected, setDetected] = useState<string | null>(null);
  const [shells, setShells] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const windows = hostOs() === "windows";
  useEffect(() => {
    if (!isTauri()) return;
    void commands.termDefaultShell().then(setDetected, () => undefined);
    void commands.termAvailableShells().then(setShells, () => undefined);
  }, []);
  const browse = async () => {
    const path = await choosePath({ directory: false, title: "Shell Path" });
    if (path) set(quotePath(path, windows));
  };
  return (
    <Row
      label="Shell path"
      htmlFor={id}
      hint="A command line, e.g. /bin/zsh --login. Leave empty to use the login shell."
      className={terminalStyles.textRow}
    >
      <div className={terminalStyles.shellControls}>
        <Input
          id={id}
          mono
          value={value}
          placeholder={detected ?? "Login shell"}
          onChange={(e) => set(e.target.value)}
        />
        <IconButton
          ref={menuRef}
          icon="chevron-down"
          size="small"
          title="Installed Shells"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={shells.length === 0}
          onClick={() => setOpen((o) => !o)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Browse"
          disabled={!isTauri()}
          onClick={() => void browse()}
        />
      </div>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={menuRef}
        placement="bottom-end"
        aria-label="Installed shells"
        items={shells.map((p) => ({
          id: p,
          verbatim: true,
          label: p,
          checked: quotePath(p, windows) === value,
          run: () => set(quotePath(p, windows)),
        }))}
      />
    </Row>
  );
}

const CURSOR_SHAPES: SelectOption[] = [
  { value: "block", label: "Block" },
  { value: "underline", label: "Underline" },
  { value: "bar", label: "Vertical" },
];

function CursorRow() {
  const [shape, setShape] = useSetting<string>("terminal.cursorShape");
  const [blink, setBlink] = useSetting<boolean>("terminal.cursorBlink");
  const matched = useLabelMatch("Blinking cursor");
  return (
    <Row label="Cursor shape">
      <Select value={shape} options={CURSOR_SHAPES} onChange={setShape} aria-label="Cursor shape" />
      <span className={clsx(styles.inlineRow, matched && styles.matched)}>
        <Checkbox checked={blink} onChange={setBlink} label={<SearchLabel text="Blinking cursor" />} />
      </span>
    </Row>
  );
}

/** Keymap filtered to the Terminal actions. */
function TerminalKeybindingsLink() {
  return (
    <button
      type="button"
      className={styles.link}
      onClick={() => {
        selectPage("keymap");
        setQuery("Terminal");
      }}
    >
      <T>Configure terminal keybindings</T>
    </button>
  );
}

function TerminalBell() {
  const [enabled, setEnabled] = useSetting<boolean>("terminal.audibleBell");
  const [volume, setVolume] = useSetting<number>("terminal.bellVolume");
  const bellMatch = useLabelMatch("Audible bell");
  const volumeMatch = useLabelMatch("Bell volume");
  const previewMatch = useLabelMatch("Preview bell");
  const matched = bellMatch || volumeMatch || previewMatch;
  return (
    <div className={clsx(styles.inlineRow, matched && styles.matched)} data-search-match={matched || undefined}>
      <Checkbox checked={enabled} onChange={setEnabled} label={<SearchLabel text="Audible bell" />} />
      <span className={terminalStyles.bellControls}>
        <Slider
          aria-label="Bell volume"
          min={L.terminalBellVolume.min}
          max={L.terminalBellVolume.max}
          value={volume}
          unit="%"
          disabled={!enabled}
          onChange={setVolume}
        />
        <IconButton
          icon="speaker"
          title="Preview bell"
          disabled={!enabled || volume === 0}
          onClick={() => playTerminalBell(volume)}
        />
      </span>
    </div>
  );
}

function TerminalOptions() {
  return (
    <>
      <div className={terminalStyles.options}>
        <Grid
          left={
            <>
              <BoundToggle k="terminal.keepSshTabName" label="Keep SSH connection name as tab name" />
              <TerminalBell />
              <BoundToggle k="terminal.closeOnExit" label="Close session when it ends" />
              <BoundToggle k="terminal.mouseReporting" label="Mouse reporting" />
              <BoundToggle k="terminal.copyOnSelection" label="Copy to clipboard on selection" />
              <BoundToggle
                k="terminal.osc52Clipboard"
                label="Let programs copy to the clipboard (OSC 52)"
                hint="For tmux, Neovim and other programs, also over SSH. Programs can't read the clipboard."
              />
              <BoundToggle k="terminal.pasteOnMiddleClick" label="Paste on middle mouse button click" />
              <BoundToggle k="terminal.rightClickPaste" label="Paste on right click" />
              <BoundToggle
                k="terminal.escapeToEditor"
                label="Move focus to the Editor with Escape"
                hint="Otherwise Escape goes to the shell."
              />
            </>
          }
          right={
            <>
              <BoundToggle
                k="terminal.overrideIdeShortcuts"
                label="Override IDE shortcuts"
                hint={<TerminalKeybindingsLink />}
              />
              <BoundToggle k="terminal.shellIntegration" label="Shell integration" />
              <BoundToggle k="terminal.highlightHyperlinks" label="Highlight hyperlinks" />
              <BoundToggle
                k="terminal.runCommandsUsingIde"
                label="Run commands using IDE"
                hint="Highlights typed commands the IDE recognises (pytest, npm run, Gradle tasks…), so Run Highlighted Command Using IDE runs them in the Run tool window."
              />
              {isMac && <BoundToggle k="terminal.optionAsMeta" label="Use Option as Meta key" />}
            </>
          }
        />
      </div>
      <SettingSelect
        k="terminal.completionPopup"
        label="Show completion popup automatically"
        hint="In bash, zsh and fish with shell integration. The Basic Completion shortcut opens it at any time."
        options={COMPLETION_POPUP_OPTIONS}
      />
      <SettingSelect
        k="terminal.maxFps"
        label="Maximum refresh rate"
        hint="Caps how often fast output is sent and painted in the terminal and the Run and Debug consoles. Hidden windows always paint more slowly."
        options={TERMINAL_MAX_FPS_OPTIONS}
      />
    </>
  );
}

function TerminalFont() {
  const sectionRef = useRef<HTMLDivElement>(null);
  const [useEditor, setUseEditor] = useSetting<boolean>("terminal.useEditorFont");
  const [family, setFamily] = useSetting<string>("terminal.fontFamily");
  const [size, setSize] = useSetting<number>("terminal.fontSize");
  const [lineHeight, setLineHeight] = useSetting<number>("terminal.lineHeight");
  const [fallback, setFallback] = useSetting<string>("terminal.fallbackFontFamily");
  const [columnWidth, setColumnWidth] = useSetting<number>("terminal.columnWidth");
  // With "Use editor font" the terminal draws with Editor › Font's family and size, and its
  // fallback unless the terminal names its own: the disabled fields show them.
  const [editorFamily] = useSetting<string>("editor.fontFamily");
  const [editorSize] = useSetting<number>("editor.fontSize");
  const [editorFallback] = useSetting<string>("editor.fallbackFont");
  const matched = useLabelMatch("Use editor font");
  const monoMatched = useLabelMatch("Show only monospaced fonts");
  const [monoSetting, setMonoOnly] = useSetting<boolean>("editor.onlyMonospacedFonts");
  const monoOnly = monoSetting !== false;

  useSettingFocus("font", sectionRef, (root) =>
    useEditor
      ? root.querySelector<HTMLElement>('input[type="checkbox"]:not(:disabled)')
      : root.querySelector<HTMLElement>("[data-terminal-font-size] input:not(:disabled)"),
  );

  return (
    <div ref={sectionRef}>
      <div className={clsx(styles.inlineRow, matched && styles.matched)}>
        <Checkbox checked={useEditor} onChange={setUseEditor} label={<SearchLabel text="Use editor font" />} />
        <span className={styles.note}>
          <T>configured in</T>{" "}
          <PageLink page="editor.font">
            <T>Editor › Font</T>
          </PageLink>
        </span>
      </div>
      <div className={terminalStyles.families}>
        <Row label="Font" stacked disabled={useEditor}>
          <span className={terminalStyles.fontPicker}>
            <FontPicker
              value={useEditor ? editorFamily : family}
              onChange={setFamily}
              monoOnly={monoOnly}
              disabled={useEditor}
              label="Terminal font"
              defaultFamily={DEFAULT_WORKFLOW.terminal.fontFamily}
            />
            <span className={monoMatched ? styles.matched : undefined}>
              <Checkbox
                checked={monoOnly}
                onChange={setMonoOnly}
                disabled={useEditor}
                label={<SearchLabel text="Show only monospaced fonts" />}
              />
            </span>
          </span>
        </Row>
        <Row label="Fallback font" stacked hint="Used for characters the main font lacks.">
          <FontPicker
            value={fallback}
            onChange={setFallback}
            allowEmpty
            label="Terminal fallback font"
            defaultFamily={useEditor && editorFallback ? editorFallback : undefined}
          />
        </Row>
      </div>
      <div className={terminalStyles.metrics}>
        <div data-terminal-font-size="">
          <Row label="Size" disabled={useEditor}>
            <NumberInput
              value={useEditor ? editorSize : size}
              onChange={setSize}
              {...L.terminalFontSize}
              step={1}
              unit="px"
              disabled={useEditor}
              aria-label="Terminal font size"
            />
          </Row>
        </div>
        <Row label="Line height">
          <NumberInput
            value={lineHeight}
            onChange={setLineHeight}
            {...L.terminalLineHeight}
            step={0.1}
            aria-label="Terminal line height"
          />
        </Row>
        <Row label="Column width">
          <NumberInput
            value={columnWidth}
            onChange={setColumnWidth}
            {...L.terminalColumnWidth}
            step={0.1}
            aria-label="Terminal column width"
          />
        </Row>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agents › Chat

function ChatTextFont() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [useUi, setUseUi] = useSetting<boolean>("agents.chatUseUiFont");
  const [family, setFamily] = useSetting<string>("agents.chatFontFamily");
  const [fallback, setFallback] = useSetting<string>("agents.chatFontFallback");
  const [size, setSize] = useSetting<number>("agents.chatFontSize");
  // With "Use interface font" the chat draws with Appearance's font: the disabled fields show it.
  const [customUi] = useSetting<boolean>("appearance.useCustomFont");
  const [uiFamily] = useSetting<string>("appearance.uiFontFamily");
  const [uiFallback] = useSetting<string>("appearance.uiFontFallback");
  const [uiSize] = useSetting<number>("appearance.uiFontSize");
  const ui = customUi
    ? { family: uiFamily, fallback: uiFallback, size: uiSize }
    : {
        family: DEFAULT_SETTINGS.appearance.uiFontFamily,
        fallback: DEFAULT_SETTINGS.appearance.uiFontFallback,
        size: DEFAULT_SETTINGS.appearance.uiFontSize,
      };
  const matched = useLabelMatch("Use interface font");

  useSettingFocus(
    "font",
    rootRef,
    (root) =>
      useUi
        ? root.querySelector<HTMLElement>('input[type="checkbox"]')
        : root.querySelector<HTMLElement>('input[aria-label="Chat font size"]'),
    (root) => root.closest("section") ?? root,
  );

  return (
    <div ref={rootRef}>
      <div className={clsx(styles.inlineRow, matched && styles.matched)}>
        <Checkbox checked={useUi} onChange={setUseUi} label={<SearchLabel text="Use interface font" />} />
        <span className={styles.note}>
          <T>configured in</T>{" "}
          <PageLink page="appearance">
            <T>Appearance</T>
          </PageLink>
        </span>
      </div>
      <div className={terminalStyles.families}>
        <Row label="Font" stacked disabled={useUi}>
          <FontPicker
            value={useUi ? ui.family : family}
            onChange={setFamily}
            disabled={useUi}
            label="Chat font"
            defaultFamily={DEFAULT_SETTINGS.agents.chatFontFamily}
          />
        </Row>
        <Row label="Fallback font" stacked hint="Used for characters the main font lacks." disabled={useUi}>
          <FontPicker
            value={useUi ? ui.fallback : fallback}
            onChange={setFallback}
            allowEmpty
            disabled={useUi}
            label="Chat fallback font"
          />
        </Row>
      </div>
      <div className={terminalStyles.metrics}>
        <Row label="Size" disabled={useUi}>
          <NumberInput
            value={useUi ? ui.size : size}
            onChange={setSize}
            {...L.agentChatFontSize}
            step={1}
            unit="px"
            disabled={useUi}
            aria-label="Chat font size"
          />
        </Row>
      </div>
    </div>
  );
}

function ChatCodeFont() {
  const [useDefault, setUseDefault] = useSetting<boolean>("agents.codeUseDefaultFont");
  const [family, setFamily] = useSetting<string>("agents.codeFontFamily");
  const [fallback, setFallback] = useSetting<string>("agents.codeFontFallback");
  const [size, setSize] = useSetting<number>("agents.codeFontSize");
  const matched = useLabelMatch("Use default code font");
  const monoMatched = useLabelMatch("Show only monospaced fonts");
  const [monoSetting, setMonoOnly] = useSetting<boolean>("editor.onlyMonospacedFonts");
  const monoOnly = monoSetting !== false;
  return (
    <>
      <div className={clsx(styles.inlineRow, matched && styles.matched)}>
        <Checkbox checked={useDefault} onChange={setUseDefault} label={<SearchLabel text="Use default code font" />} />
        <span className={styles.note}>JetBrains Mono</span>
      </div>
      <div className={terminalStyles.families}>
        <Row label="Font" stacked disabled={useDefault}>
          <span className={terminalStyles.fontPicker}>
            <FontPicker
              value={useDefault ? DEFAULT_SETTINGS.agents.codeFontFamily : family}
              onChange={setFamily}
              monoOnly={monoOnly}
              disabled={useDefault}
              label="Chat code font"
              defaultFamily={DEFAULT_SETTINGS.agents.codeFontFamily}
            />
            <span className={monoMatched ? styles.matched : undefined}>
              <Checkbox
                checked={monoOnly}
                onChange={setMonoOnly}
                disabled={useDefault}
                label={<SearchLabel text="Show only monospaced fonts" />}
              />
            </span>
          </span>
        </Row>
        <Row label="Fallback font" stacked hint="Used for characters the main font lacks." disabled={useDefault}>
          <FontPicker
            value={useDefault ? DEFAULT_SETTINGS.agents.codeFontFallback : fallback}
            onChange={setFallback}
            allowEmpty
            disabled={useDefault}
            label="Chat code fallback font"
          />
        </Row>
      </div>
      <div className={terminalStyles.metrics}>
        <Row label="Size" disabled={useDefault}>
          <NumberInput
            value={useDefault ? DEFAULT_SETTINGS.agents.codeFontSize : size}
            onChange={setSize}
            {...L.agentCodeFontSize}
            step={1}
            unit="px"
            disabled={useDefault}
            aria-label="Chat code font size"
          />
        </Row>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Actions on Save

const SAVE_ACTIONS = [
  {
    k: "editor.formatOnSave",
    label: "Reformat code",
    hint: "Formats the whole file with the language server's formatter.",
  },
  {
    k: "actionsOnSave.optimizeImports",
    label: "Optimize imports",
    hint: "Uses the language server or a tool such as Ruff to organize imports.",
  },
  {
    k: "actionsOnSave.rearrange",
    label: "Rearrange code",
    hint: "Moves class members into arrangement order (Python, TypeScript, JavaScript).",
  },
  {
    k: "actionsOnSave.cleanup",
    label: "Run code cleanup",
    hint: "Applies the language server's fix-all action (source.fixAll).",
  },
];

function SaveActionRow({ k, label, hint }: (typeof SAVE_ACTIONS)[number]) {
  const [enabled, setEnabled] = useSetting<boolean>(k);
  return (
    <tr>
      <td>
        <Toggle label={label} hint={hint} checked={!!enabled} onChange={setEnabled} />
      </td>
      <td>
        {enabled && (
          <div className={styles.saveActivation}>
            <T>Save or Save All</T>
          </div>
        )}
      </td>
    </tr>
  );
}

function ActionsOnSave() {
  return (
    <div className={styles.saveActions}>
      <div className={styles.tableBox}>
        <table className={clsx(styles.table, styles.saveActionsTable)} aria-label={tx("Actions on Save")}>
          <colgroup>
            <col />
            <col className={styles.saveActivationColumn} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">
                <T>Action</T>
              </th>
              <th scope="col">
                <T>Activated on</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {SAVE_ACTIONS.map((action) => (
              <SaveActionRow key={action.k} {...action} />
            ))}
          </tbody>
        </table>
      </div>
      <div className={styles.note}>
        <T>Trailing spaces and the final line break are configured in</T>{" "}
        <PageLink page="editor.general">
          <T>Editor › General</T>
        </PageLink>
        .
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// External Tools

function MacroButton({ onInsert }: { onInsert: (macro: string) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button ref={ref} size="small" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <T>Insert Macro…</T>
      </Button>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        placement="bottom-end"
        aria-label="Macros"
        items={EXTERNAL_TOOL_MACROS.map((m) => ({
          id: m.name,
          verbatim: true,
          label: m.name,
          shortcut: m.description,
          run: () => onInsert(m.name),
        }))}
      />
    </>
  );
}

function ToolField({
  label,
  value,
  onChange,
  macros,
  placeholder,
  className,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  macros?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const insert = (macro: string) => {
    const field = input.current;
    const from = field?.selectionStart ?? value.length;
    const to = field?.selectionEnd ?? from;
    onChange(value.slice(0, from) + macro + value.slice(to));
    requestAnimationFrame(() => {
      field?.focus();
      const arg = macro.indexOf("(");
      const end = from + macro.length;
      field?.setSelectionRange(arg < 0 ? end : from + arg + 1, arg < 0 ? end : end - 2);
    });
  };
  return (
    <Row label={label} htmlFor={id} className={className}>
      <span className={styles.toolField}>
        <Input
          ref={input}
          id={id}
          mono={macros}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
        {macros && <MacroButton onInsert={insert} />}
      </span>
    </Row>
  );
}

let toolSeq = 0;
const newToolId = () => `tool-${Date.now().toString(36)}-${++toolSeq}`;

function ExternalToolsEditor() {
  const [tools, setTools] = useSetting<ExternalToolValid[]>("externalTools");
  const [selected, setSelected] = useState<string | null>(tools[0]?.id ?? null);
  const current = tools.find((t) => t.id === selected) ?? null;
  const index = current ? tools.indexOf(current) : -1;
  const advancedMatch = useLabelMatch("Advanced options");
  const synchronizeMatch = useLabelMatch("Synchronize files after execution");
  const consoleMatch = useLabelMatch("Open console for tool output");
  const filtersMatch = useLabelMatch("Output filters");
  const invalidFilters = current?.outputFilters.filter((f) => !compileOutputFilter(f)) ?? [];

  const update = (patch: Partial<ExternalToolValid>) => {
    if (!current) return;
    setTools(tools.map((t) => (t.id === current.id ? { ...t, ...patch } : t)));
  };
  const add = (base?: ExternalToolValid) => {
    const tool: ExternalToolValid = base
      ? { ...base, id: newToolId(), name: `${base.name} (copy)` }
      : { ...DEFAULT_EXTERNAL_TOOL, id: newToolId(), name: `Tool ${tools.length + 1}` };
    setTools([...tools, tool]);
    setSelected(tool.id);
  };
  const remove = () => {
    if (!current) return;
    const rest = tools.filter((t) => t.id !== current.id);
    setTools(rest);
    setSelected(rest[Math.min(index, rest.length - 1)]?.id ?? null);
  };
  const move = (d: -1 | 1) => {
    const j = index + d;
    if (index < 0 || j < 0 || j >= tools.length) return;
    const next = [...tools];
    [next[index], next[j]] = [next[j]!, next[index]!];
    setTools(next);
  };

  return (
    <div className={styles.toolsLayout}>
      <div className={styles.tableBox}>
        <div className={styles.toolbar} role="toolbar" aria-label={tx("External tools actions")}>
          <IconButton icon="plus" title="Add" size="small" onClick={() => add()} />
          <IconButton icon="minus" title="Remove" size="small" disabled={!current} onClick={remove} />
          <IconButton
            icon="copy"
            title="Copy"
            size="small"
            disabled={!current}
            onClick={() => current && add(current)}
          />
          <IconButton icon="arrow-up" title="Move Up" size="small" disabled={index <= 0} onClick={() => move(-1)} />
          <IconButton
            icon="arrow-down"
            title="Move Down"
            size="small"
            disabled={index < 0 || index >= tools.length - 1}
            onClick={() => move(1)}
          />
        </div>
        <div className={styles.toolList} role="listbox" aria-label={tx("External tools")}>
          {tools.length === 0 && (
            <div className={clsx(styles.toolRow, styles.empty)}>
              <T>No external tools. Click + to add one.</T>
            </div>
          )}
          {tools.map((t) => (
            <div
              key={t.id}
              role="option"
              aria-selected={t.id === selected}
              className={clsx(styles.toolRow, t.id === selected && styles.toolRowSelected)}
              onMouseDown={() => {
                // Save an output filter still being typed: its field goes away with the tool.
                if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                setSelected(t.id);
              }}
            >
              <Checkbox
                aria-label={tx`Enable ${t.name}`}
                checked={t.enabled}
                onChange={(on) => setTools(tools.map((x) => (x.id === t.id ? { ...x, enabled: on } : x)))}
              />
              <span className={styles.toolName} title={t.name}>
                {t.name}
              </span>
              <span className={styles.toolGroup} title={t.group}>
                {t.group}
              </span>
            </div>
          ))}
        </div>
      </div>
      {current && (
        <>
          <div className={styles.toolIdentity}>
            <ToolField label="Name" value={current.name} onChange={(name) => update({ name })} />
            <ToolField
              label="Group"
              value={current.group}
              onChange={(group) => update({ group })}
              placeholder="External Tools"
            />
            <ToolField
              label="Description"
              value={current.description}
              onChange={(description) => update({ description })}
              className={styles.toolDescription}
            />
          </div>
          <Section title="Tool Settings">
            <ToolField
              label="Program"
              value={current.program}
              onChange={(program) => update({ program })}
              macros
              placeholder="e.g. /usr/bin/env"
            />
            <ToolField
              label="Arguments"
              value={current.arguments}
              onChange={(args) => update({ arguments: args })}
              macros
            />
            <ToolField
              label="Working directory"
              value={current.workingDirectory}
              onChange={(workingDirectory) => update({ workingDirectory })}
              macros
              placeholder="$ProjectFileDir$"
            />
          </Section>
          <details
            className={styles.toolOptions}
            open={advancedMatch || synchronizeMatch || consoleMatch || filtersMatch || undefined}
          >
            <summary>
              <SearchLabel text="Advanced options" />
            </summary>
            <FormGroup indented>
              <Toggle
                checked={current.synchronizeAfter}
                onChange={(synchronizeAfter) => update({ synchronizeAfter })}
                label="Synchronize files after execution"
              />
              <Toggle
                checked={current.openConsole}
                onChange={(openConsole) => update({ openConsole })}
                label="Open console for tool output"
              />
              <Row
                label="Output filters"
                stacked
                hint={
                  <>
                    {tx(
                      "Regular expressions with $FILE_PATH$, $LINE$ and $COLUMN$. Matching output becomes a link to the file.",
                    )}
                    {invalidFilters.length > 0 && (
                      <span className={styles.error}> {tx`Invalid pattern: ${invalidFilters.join(", ")}`}</span>
                    )}
                  </>
                }
              >
                <GlobListEditor
                  key={current.id}
                  value={current.outputFilters}
                  onChange={(outputFilters) => update({ outputFilters })}
                  placeholder="$FILE_PATH$:$LINE$:$COLUMN$.*"
                  aria-label="Output filters"
                  fullWidth
                />
              </Row>
            </FormGroup>
          </details>
        </>
      )}
      <div className={styles.note}>
        <T>
          {
            "Enabled tools appear in Find Action (⇧⌘A) under “External Tools” and can get shortcuts in Keymap. Output is shown in the Run tool window."
          }
        </T>
      </div>
    </div>
  );
}

const dictationOptions: OptionSpec[] = import.meta.env.VITE_OPENIDEA_PHONE
  ? []
  : [
      {
        kind: "toggle",
        key: "agents.dictationButton",
        label: "Show the dictation button in the prompt",
        hint: "Starts the system's dictation on macOS and Windows. Its language and shortcut are set in the system's keyboard settings.",
      },
    ];

function browserOptionIcon(id: string): string {
  return hasIcon(`browser-${id}`) ? `browser-${id}` : "web";
}

function DefaultBrowserOption() {
  const page = usePageContext();
  const form = useSettingsFormFor(page.pageId, page.scope);
  const saved = useWebSettings((s) => s.defaultBrowser);
  const installed = useInstalledBrowsers((s) => s.list);
  const pathId = useId();
  useEffect(() => {
    void loadInstalledBrowsers();
  }, []);
  const browser = form.useExternal<DefaultBrowserSetting>("defaultBrowser", saved, async (value) => {
    updateWebSettings({ defaultBrowser: value });
    return value;
  });

  const selectedValue =
    browser.value.mode === "detected" && browser.value.browserId
      ? `detected:${browser.value.browserId}`
      : browser.value.mode === "custom"
        ? "custom"
        : "system";

  const options: SelectOption<string>[] = [
    { value: "system", label: "System default", icon: "web" },
    ...installed.map((b) => ({
      value: `detected:${b.id}`,
      label: b.name,
      verbatim: true,
      icon: browserOptionIcon(b.id),
      ...(b.executable ? { detail: b.executable, verbatimDetail: true } : {}),
    })),
  ];
  if (
    browser.value.mode === "detected" &&
    browser.value.browserId &&
    !installed.some((b) => b.id === browser.value.browserId)
  ) {
    const id = browser.value.browserId;
    options.push({
      value: `detected:${id}`,
      label: `${browserDisplayName(id)} (${tx("not installed")})`,
      verbatim: true,
      icon: browserOptionIcon(id),
    });
  }
  options.push({ value: "custom", label: "Custom path", icon: "folder-open" });

  const browse = async () => {
    // The browser starts on this desktop, also from a remote window.
    const picked = await open({ directory: false, title: tx("Select Browser Executable") });
    if (picked) browser.set({ mode: "custom", customPath: picked });
  };

  const { os } = usePlatform.getState();
  const placeholder =
    os === "macos"
      ? "/Applications/Google Chrome.app"
      : os === "windows"
        ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
        : "/usr/bin/google-chrome";

  return (
    <>
      <Row
        label="Default browser"
        hint="Used by Open in Browser for running web apps, console links, and HTML files when no specific browser is chosen."
      >
        <Select
          aria-label="Default browser"
          value={selectedValue}
          options={options}
          onChange={(next) => {
            if (next === "system") {
              browser.set({ mode: "system" });
            } else if (next === "custom") {
              browser.set({ mode: "custom", customPath: browser.value.customPath ?? "" });
            } else if (next.startsWith("detected:")) {
              browser.set({ mode: "detected", browserId: next.slice("detected:".length) });
            }
          }}
        />
      </Row>
      {browser.value.mode === "custom" && (
        <Row
          label="Browser executable"
          htmlFor={pathId}
          hint="Path to a browser executable or macOS .app bundle. Falls back to the system default browser if unavailable."
          className={terminalStyles.textRow}
        >
          <div className={terminalStyles.shellControls}>
            <Input
              id={pathId}
              mono
              value={browser.value.customPath ?? ""}
              placeholder={placeholder}
              onChange={(e) => browser.set({ mode: "custom", customPath: e.target.value })}
            />
            <IconButton
              icon="folder-open"
              size="small"
              title="Browse…"
              aria-label="Browse"
              disabled={!isTauri()}
              onClick={() => void browse()}
            />
          </div>
        </Row>
      )}
    </>
  );
}

function BrowserPopupOption() {
  const page = usePageContext();
  const form = useSettingsFormFor(page.pageId, page.scope);
  const saved = useWebSettings((s) => s.showBrowserPopup);
  const popup = form.useExternal("showBrowserPopup", saved, async (value) => {
    updateWebSettings({ showBrowserPopup: value });
    return value;
  });
  return <Toggle label="Show browser popup in the editor" checked={popup.value} onChange={popup.set} />;
}

export const TOOLS_PAGES: PageSpec[] = [
  {
    id: "tools.database",
    title: "Database",
    group: TOOLS_GROUP,
    order: 603,
    sections: [
      {
        title: "Query Output",
        options: [
          {
            kind: "select",
            key: "database.outputDestination",
            label: "Show query results in",
            options: [
              { value: "databaseOutput", label: "Database Output" },
              { value: "services", label: "Services" },
            ],
          },
        ],
      },
      {
        title: "Data Editor and Viewer",
        options: [
          {
            kind: "toggle",
            key: "database.alternateRowColors",
            label: "Alternate row colors",
          },
        ],
      },
    ],
  },
  {
    id: "tools.terminal",
    title: "Terminal",
    group: TOOLS_GROUP,
    order: 600,
    projectScope: true,
    keywords: ["shell", "console", "zsh", "bash", "pty"],
    sections: [
      {
        title: "Project Settings",
        options: [
          { kind: "custom", label: "Start directory", component: StartDirectoryRow },
          { kind: "custom", label: "Environment variables", keywords: ["env"], component: EnvRow },
          {
            kind: "toggle",
            key: "terminal.useProjectSdks",
            label: "Use project SDKs in new terminals",
            hint: "Adds selected SDK directories to the start of PATH unless you set PATH above. Python virtualenv activation is configured separately.",
          },
        ],
      },
      {
        title: "Font",
        options: [
          {
            kind: "custom",
            label: "Use editor font",
            keywords: ["Font", "Show only monospaced fonts", "Size", "Line height", "Fallback font", "Column width"],
            component: TerminalFont,
          },
        ],
      },
      {
        title: "Application Settings",
        options: [
          { kind: "custom", label: "Shell path", component: ShellPathRow },
          { kind: "custom", label: "Default Tab name", component: TabNameRow },
          {
            kind: "select",
            key: "terminal.appTitleAsTabName",
            label: "Use application title as tab name",
            options: APP_TITLE_OPTIONS,
          },
          {
            kind: "custom",
            label: "Audible bell",
            keywords: [
              "Bell volume",
              "Preview bell",
              "Keep SSH connection name as tab name",
              "Close session when it ends",
              "Mouse reporting",
              "Copy to clipboard on selection",
              "Let programs copy to the clipboard (OSC 52)",
              "Paste on middle mouse button click",
              "Override IDE shortcuts",
              "Shell integration",
              "Highlight hyperlinks",
              "Use Option as Meta key",
              "Move focus to the Editor with Escape",
              "Configure terminal keybindings",
              "Maximum refresh rate",
            ],
            component: TerminalOptions,
          },
          {
            kind: "custom",
            label: "Cursor shape",
            keywords: ["Block", "Underline", "Vertical", "Blinking cursor"],
            component: CursorRow,
          },
        ],
      },
    ],
  },
  {
    id: "tools.actionsOnSave",
    title: "Actions on Save",
    group: TOOLS_GROUP,
    order: 601,
    projectScope: true,
    keywords: [
      "save",
      "format on save",
      "reformat",
      "organize imports",
      "cleanup",
      ...SAVE_ACTIONS.map((a) => a.label),
    ],
    component: ActionsOnSave,
  },
  {
    id: "tools.externalDiff",
    title: "External Diff Tools",
    group: TOOLS_GROUP,
    order: 605,
    keywords: ["diff", "compare", "Beyond Compare", "meld", "kdiff3", "opendiff", "FileMerge"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "externalDiff.enabled",
            label: "Use external diff tool",
            hint: "Diff viewers offer Show Diff in External Tool.",
          },
          { kind: "text", key: "externalDiff.path", label: "Path to executable", placeholder: "/usr/local/bin/bcomp" },
          {
            kind: "text",
            key: "externalDiff.parameters",
            label: "Parameters",
            placeholder: "%1 %2 %3",
            hint: "%1 – the left file, %2 – the right file, %3 – the diff's title.",
          },
        ],
      },
    ],
  },
  {
    id: "agents.chat",
    title: "General",
    group: "Agents",
    order: 450,
    alignFields: true,
    keywords: [
      "agent",
      "general",
      "chat",
      "claude",
      "codex",
      "usage",
      "quota",
      "rate limit",
      "cost",
      "tokens",
      "meter",
      "send",
      "open file",
      "active file",
      "editor context",
      "reasoning",
      "resume",
      "interrupted",
      "recovery",
      "idle",
      "timeout",
      "release",
      "cache",
      "prompt cache",
      "network",
      "offline",
      "width",
      "font",
      "voice",
      ...(import.meta.env.VITE_OPENIDEA_PHONE ? [] : ["dictation", "microphone"]),
      "read aloud",
      "speech",
      "text to speech",
      "tts",
    ],
    sections: [
      {
        title: "Session Recovery",
        options: [
          {
            kind: "select",
            key: "agents.networkRetryWindow",
            label: "Auto-retry window on network drop",
            options: NETWORK_RETRY_WINDOW_OPTIONS,
            hint: "While offline, active turns pause and automatically resume once connectivity returns within this window.",
          },
          {
            kind: "select",
            key: "agents.resumeInterrupted",
            label: "When reopening a project with interrupted tasks",
            options: RESUME_INTERRUPTED_OPTIONS,
            hint: "Tasks waiting for tool permission or sharing a local checkout always ask before resuming.",
          },
          {
            kind: "number",
            key: "agents.idleReleaseMinutes",
            label: "Stop idle resumable agents after",
            ...AGENT_IDLE_RELEASE_LIMITS,
            integer: true,
            unit: "min",
            hint: "Resumable agents restart automatically on your next message. 0 keeps them running until archived, the window closes, or OpenIDEA quits.",
          },
          {
            kind: "toggle",
            key: "agents.confirmTerminateOnClose",
            label: "Confirm before closing window with running agent tasks",
          },
        ],
      },
      {
        title: "Review",
        options: [
          {
            kind: "toggle",
            key: "agents.reviewEdits",
            label: "Review edits in the editor",
            hint: "Highlights the agent's edits so you can keep or undo each one; the agent doesn't wait for you. Works in modes that approve everything, and in Accept edits in Claude Code and Auto Edit in Gemini CLI. Modes that ask before each write are left out: you have already approved the edit.",
          },
        ],
      },
      {
        title: "Sending",
        options: [
          { kind: "select", key: "agents.sendWith", label: "Send messages with", options: SEND_KEY_OPTIONS },
          {
            kind: "select",
            key: "agents.whileRunning",
            label: "While the agent works, sending",
            options: WHILE_RUNNING_OPTIONS,
            hint: "For the other choice, press ⌘↵ (or ⌘⇧↵ when sending with ⌘↵).",
          },
          {
            kind: "toggle",
            key: "agents.attachOpenFile",
            label: "Attach the open editor file",
            hint: "Shows the active editor file in the composer and sends its path with the prompt. Remove the chip to omit it for a message.",
          },
        ],
      },
      {
        title: "Voice",
        options: [
          ...dictationOptions,
          {
            kind: "custom",
            label: "Read Aloud voice",
            keywords: ["voice", "speech", "text to speech", "tts", "Automatic", "Preview"],
            component: ReadAloudVoice,
          },
          {
            kind: "select",
            key: "agents.readAloudSpeed",
            label: "Reading speed",
            options: READ_ALOUD_SPEED_OPTIONS,
          },
          {
            kind: "toggle",
            key: "agents.readRepliesAloud",
            label: "Read replies aloud when they finish",
            hint: "In the task you're looking at.",
          },
        ],
      },
      {
        title: "Conversation",
        options: [
          {
            kind: "select",
            key: "agents.toolCalls",
            label: "Tool calls",
            options: TOOL_CALL_OPTIONS,
          },
          {
            kind: "select",
            key: "agents.thinking",
            label: "Reasoning",
            options: THINKING_OPTIONS,
          },
          { kind: "toggle", key: "agents.expandToolOutput", label: "Show tool output without opening it" },
          {
            kind: "toggle",
            key: "agents.smoothText",
            label: "Reveal streaming text smoothly",
            hint: "Text appears at a steady pace instead of in bursts.",
          },
          {
            kind: "select",
            key: "agents.conversationWidth",
            label: "Conversation width",
            options: CONVERSATION_WIDTH_OPTIONS,
            hint: "Wide and Full fit more on each line, which helps with larger text.",
          },
          {
            kind: "toggle",
            key: "agents.optimizePromptButton",
            label: "Show the Optimize Prompt button",
            hint: "Sits left of Send in the message box.",
          },
        ],
      },
      {
        title: "Session Info",
        options: [
          { kind: "toggle", key: "agents.showContextUsage", label: "Context window usage" },
          {
            kind: "toggle",
            key: "agents.showUsageLimits",
            label: "Usage limits",
            hint: "Show subscription limits reported by the agent in chat.",
          },
          {
            kind: "toggle",
            key: "agents.showCost",
            label: "Session cost",
            hint: "As the agent reports it, at API pricing.",
          },
        ],
      },
      {
        title: "Claude Code",
        options: [
          {
            kind: "toggle",
            key: "agents.showClaudeStatusLine",
            label: "Show Claude Code status line",
            hint: "Runs the statusLine command from your Claude Code settings. Nothing runs in untrusted projects.",
          },
        ],
      },
      {
        title: "Navigation",
        options: [
          {
            kind: "select",
            key: "agents.navigation.click",
            label: "Clicking a task in another project",
            hint: "Focus the window already showing it, or switch this window to its project.",
            options: [
              { value: "window", label: "Focus its window" },
              { value: "project", label: "Switch this window to its project" },
            ],
          },
          {
            kind: "toggle",
            key: "agents.navigation.followWorktree",
            label: "Follow agent worktree",
            hint: "Follow the active agent task's worktree in the Projects explorer and Git views",
          },
        ],
      },
      {
        title: "Status Bar",
        options: [
          {
            kind: "toggle",
            key: "agents.statusBar.show",
            label: "Show agents in the status bar",
          },
          {
            kind: "toggle",
            key: "agents.statusBar.onlyWhenActive",
            label: "Only while agents are active",
            hint: "Hide the item when no task needs attention or is running.",
          },
          {
            kind: "select",
            key: "agents.statusBar.scope",
            label: "Count tasks from",
            options: [
              { value: "current", label: "This project" },
              { value: "all", label: "All projects" },
            ],
          },
        ],
      },
      {
        title: "Panel",
        options: [
          {
            kind: "select",
            key: "agents.panel.scope",
            label: "Agents panel lists tasks from",
            options: [
              { value: "current", label: "This project" },
              { value: "all", label: "All projects" },
            ],
          },
        ],
      },
      {
        title: "Placement",
        options: [
          {
            kind: "select",
            key: "agents.placement.topMenu",
            label: "Agents menu in the top bar",
            options: [
              { value: "left-before-project", label: "Before the project selector" },
              { value: "current", label: "Right side (current)" },
            ],
            hint: "Applies until you drag it somewhere else; a saved toolbar layout always wins.",
          },
          {
            kind: "select",
            key: "agents.placement.panel",
            label: "Agents panel side",
            options: [
              { value: "left", label: "Left" },
              { value: "current", label: "Right (current)" },
            ],
            hint: "Applies to projects where you have not moved the panel yourself.",
          },
        ],
      },
      {
        title: "Font",
        options: [
          {
            kind: "custom",
            label: "Use interface font",
            keywords: ["Chat text", "Font", "Fallback font", "Size"],
            component: ChatTextFont,
          },
        ],
      },
      {
        title: "Code Font",
        options: [
          {
            kind: "custom",
            label: "Use default code font",
            keywords: ["Code", "Font", "Fallback font", "Size", "Show only monospaced fonts", "monospace"],
            component: ChatCodeFont,
          },
        ],
      },
    ],
  },
  {
    id: "tools.externalTools",
    title: "External Tools",
    group: TOOLS_GROUP,
    order: 602,
    keywords: ["program", "arguments", "macro", "working directory", "command"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "External Tools",
            keywords: [
              "Program",
              "Arguments",
              "Working directory",
              "Insert Macro",
              "Advanced options",
              "Synchronize files after execution",
              "Open console for tool output",
              "Output filters",
            ],
            component: ExternalToolsEditor,
          },
        ],
      },
    ],
  },
  {
    id: "tools.downloadSources",
    title: "Download Mirrors",
    group: TOOLS_GROUP,
    order: 590,
    keywords: [
      "mirror",
      "download",
      "github",
      "proxy",
      "slow",
      "language server",
      "accelerate",
      "registry",
      "npm",
      "maven central",
      "nexus",
      "artifactory",
    ],
    sections: [
      {
        title: "GitHub",
        options: [
          {
            kind: "custom",
            label: "Mirror prefix for GitHub downloads",
            keywords: ["https://gh-proxy.com/", "info"],
            component: MirrorPrefixRow,
          },
        ],
      },
      {
        title: "Package Registries",
        options: [
          {
            kind: "toggle",
            key: "toolDownloads.configuredRegistriesOnly",
            label: "Use only the configured package registries",
            hint: "For a company registry such as Nexus or Artifactory: installing tools and agents never retries against the public npm registry when the configured one refuses or misses a package, and the IDE fetches nothing from Maven Central, npm, PyPI or crates.io itself (the JUnit launcher, dependency version completion).",
          },
        ],
      },
    ],
  },
  {
    id: "tools.mobilePairing",
    title: "Mobile Pairing",
    group: TOOLS_GROUP,
    order: 591,
    keywords: ["phone", "mobile", "pair", "pairing", "relay", "iroh", "qr", "ios", "android", "self-hosted"],
    sections: [
      {
        title: "Pairing Relay",
        options: [
          {
            kind: "text",
            key: "mobile.relayUrls",
            label: "Relay URLs",
            placeholder: "https://relay.example:3340",
            hint: "Relay servers that phones and this computer pair through, separated by commas. Defaults to the built-in relay (https://122.51.164.233); run your own relay to cut latency or when the built-in one is unreachable. The server and the phone read their own configuration. Takes effect after a restart.",
          },
        ],
      },
    ],
  },
  {
    id: "tools.webBrowsers",
    title: "Web Browsers and Preview",
    group: TOOLS_GROUP,
    order: 607,
    keywords: [
      "browser",
      "browsers",
      "default browser",
      "system default",
      "custom path",
      "chrome",
      "firefox",
      "edge",
      "safari",
      "popup",
      "floating",
      "preview",
      "html",
      "editor",
      "toolbar",
      "bar",
      "open in browser",
    ],
    sections: [
      {
        title: "Web Browsers",
        options: [
          {
            kind: "custom",
            label: "Default browser",
            keywords: ["default browser", "system default", "custom path", "executable", "chrome", "edge", "firefox"],
            component: DefaultBrowserOption,
          },
        ],
      },
      {
        title: "Preview",
        options: [
          {
            kind: "custom",
            label: "Show browser popup in the editor",
            keywords: ["floating browser bar", "browser popup", "HTML editor", "preview button"],
            component: BrowserPopupOption,
          },
        ],
      },
    ],
  },
];
