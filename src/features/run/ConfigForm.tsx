/**
 * The right side of Run/Debug Configurations: the type's own fields, the
 * common ones, the options added through "Modify options" (⌥M) and the
 * Before launch list.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { formatBinding } from "@/platform/keymap";
import { isJvmApplication, parseJavaArgs } from "@/platform/javaLaunch";
import { withRunTarget } from "@/platform/runTargetSelection";
import { useRunTargets } from "@/platform/pluginRunTargets";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import clsx from "clsx";
import { commands, isTauri, type BuildPolicy, type ComposeOverride, type RunConfig } from "@/platform/ipc";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { relativePath, useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import { choosePath, choosePaths as chooseHostPaths } from "@/platform/choosePath";
import { txPart, useTx, useTxTemplate } from "@/platform/i18n";
import {
  Button,
  Checkbox,
  HighlightedText,
  Icon,
  IconButton,
  Input,
  List,
  listNavigate,
  Menu,
  Popup,
  SearchField,
  Select,
  T,
  fuzzyMatchHit,
  type MenuItem,
  type SelectOption,
} from "@/ui";
import { needsSudoPassword } from "@/workbench/elevation";
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { ComposePortWarning } from "./ComposePortWarning";
import { BeforeLaunchTasks } from "./BeforeLaunchTasks";
import { ExpandableTextarea } from "./ExpandableTextarea";
import { CWD_MACROS } from "./cwdMacros";
import {
  commandLine,
  compoundCycle,
  configIcon,
  formatArgs,
  editedEnv,
  formatEnv,
  kindLabel,
  parseArgs,
  type ConfigErrors,
} from "./configs";
import { gradleContainsModule } from "./gradleRun";
import { EnvDialog } from "@/ui/EnvDialog";
import { PluginArgsInput } from "./PluginArgsInput";
import { pluginOwnedConfig } from "./pluginArgsCompletion";
import { useBuildModel } from "@/platform/buildModel";
import { COMPOUND, formParams, terminalApplies, withParams } from "./types";
import { frameworkFor } from "./testing";
import { TomcatSettings } from "./TomcatSettings";
import styles from "./Run.module.css";

/**
 * Debug adapters with a real launch template (`debugger/launch.ts`, `debugger/java.ts`),
 * verified against small programs. Other language-configured adapters are appended by
 * `useLanguageAdapters()` with generic launch arguments; a configuration that names
 * an unlisted adapter keeps it as "(no launch template)".
 */
const ADAPTERS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "netcoredbg", label: "netcoredbg (.NET)" },
  { id: "java-debug", label: "java-debug (Java)" },
  { id: "kotlin-debug-adapter", label: "kotlin-lsp or kotlin-debug-adapter (Kotlin)" },
  { id: "debugpy", label: "debugpy (Python)" },
  { id: "js-debug", label: "js-debug (Node.js / TypeScript)" },
  { id: "delve", label: "Delve (Go)" },
  { id: "codelldb", label: "CodeLLDB (Rust, C, C++)" },
  { id: "lldb-dap", label: "lldb-dap (C, C++, Swift)" },
  { id: "gdb", label: "GDB (C, C++)" },
  { id: "php-debug", label: "php-debug (PHP)" },
  { id: "rdbg", label: "rdbg (Ruby)" },
  { id: "bun-dap", label: "bun-dap (Bun)" },
];

/**
 * Adapters that other language definitions configure (`[debugger]`, including
 * languages plugins contribute), offered after `ADAPTERS`. They get generic launch
 * arguments: the adapter itself must make sense of them.
 */
function useLanguageAdapters(): ReadonlyArray<{ id: string; label: string }> {
  const [adapters, setAdapters] = useState<ReadonlyArray<{ id: string; label: string }>>([]);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => commands.languages())
      .then((languages) => {
        const seen = new Set(ADAPTERS.map((a) => a.id));
        const found: { id: string; label: string }[] = [];
        for (const l of languages) {
          const id = l.debugAdapter?.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          found.push({ id, label: `${id} (${l.name})` });
        }
        if (live) setAdapters(found);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return adapters;
}

/** Options "Modify options" adds to the form: value fields (shown once added) and flags (chips). */
export type OptionId =
  | "allowParallel"
  | "stdinFile"
  | "envFiles"
  | "outputFile"
  | "showOnStdout"
  | "showOnStderr"
  | "beforeLaunch"
  | "buildPolicy"
  | "openToolWindow"
  | "focusToolWindow"
  | "isTest"
  | "watch"
  | "emulateTerminal"
  | "elevated";

const VALUE_OPTIONS: ReadonlySet<OptionId> = new Set([
  "stdinFile",
  "envFiles",
  "outputFile",
  "beforeLaunch",
  "buildPolicy",
]);

const OPTION_LABELS: Record<OptionId, string> = {
  allowParallel: "Allow multiple instances",
  stdinFile: "Redirect input",
  envFiles: 'Paths to ".env" files',
  outputFile: "Save console output to file",
  showOnStdout: "Show console when a message is printed to stdout",
  showOnStderr: "Show console when a message is printed to stderr",
  beforeLaunch: "Add before launch task",
  buildPolicy: "Build",
  openToolWindow: "Open run/debug tool window when started",
  focusToolWindow: "Focus run/debug tool window when started",
  isTest: "Show results in the test runner",
  watch: "Watch for changes",
  emulateTerminal: "Emulate terminal in output console",
  elevated: "Run with elevated privileges",
};

const OPTION_GROUPS: ReadonlyArray<{ label: string; options: OptionId[]; process: boolean }> = [
  {
    label: "Operating System",
    options: ["allowParallel", "stdinFile", "envFiles", "emulateTerminal", "elevated"],
    process: true,
  },
  { label: "Logs", options: ["outputFile", "showOnStdout", "showOnStderr"], process: true },
  { label: "Test", options: ["isTest", "watch"], process: true },
  {
    label: "Before Launch",
    options: ["buildPolicy", "beforeLaunch", "openToolWindow", "focusToolWindow"],
    process: false,
  },
];

/** Whether the option currently has a (non-default) value. */
export function optionSet(config: RunConfig, id: OptionId, openByDefault: boolean): boolean {
  switch (id) {
    case "allowParallel":
      return !!config.allowParallel;
    case "stdinFile":
      return !!config.stdinFile;
    case "envFiles":
      return !!config.envFiles?.length;
    case "outputFile":
      return !!config.outputFile;
    case "showOnStdout":
      return !!config.showOnStdout;
    case "showOnStderr":
      return !!config.showOnStderr;
    case "beforeLaunch":
      return !!config.beforeLaunch?.length;
    case "buildPolicy":
      return (config.buildPolicy ?? "automatic") !== "automatic";
    case "openToolWindow":
      return config.openToolWindow ?? openByDefault;
    case "focusToolWindow":
      return !!config.focusToolWindow;
    case "isTest":
      return config.isTest;
    case "watch":
      return !!config.watch;
    case "emulateTerminal":
      return !!config.emulateTerminal;
    case "elevated":
      return !!config.elevated;
  }
}

/** The patch that turns option `id` on or off. */
export function optionPatch(id: OptionId, on: boolean): Partial<RunConfig> {
  switch (id) {
    case "allowParallel":
      return { allowParallel: on };
    case "stdinFile":
      return { stdinFile: null };
    case "envFiles":
      return { envFiles: [] };
    case "outputFile":
      return { outputFile: null };
    case "beforeLaunch":
      return { beforeLaunch: [] };
    case "buildPolicy":
      return { buildPolicy: on ? "automatic" : null };
    case "showOnStdout":
      return { showOnStdout: on };
    case "showOnStderr":
      return { showOnStderr: on };
    case "openToolWindow":
      return { openToolWindow: on };
    case "focusToolWindow":
      return { focusToolWindow: on };
    case "isTest":
      return on ? { isTest: true, emulateTerminal: false } : { isTest: false };
    case "watch":
      return { watch: on };
    case "emulateTerminal":
      return on ? { emulateTerminal: true, elevated: false } : { emulateTerminal: false };
    case "elevated":
      return on ? { elevated: true, emulateTerminal: false } : { elevated: false };
  }
}

const BUILD_POLICY_OPTIONS: SelectOption[] = [
  { value: "automatic", label: "Automatic (incremental)" },
  { value: "make", label: "Build (Make)" },
  { value: "rebuild", label: "Rebuild" },
  { value: "noBuild", label: "No build" },
  { value: "makeAndContinueOnErrors", label: "Build, no error check" },
];

export interface ConfigFormProps {
  config: RunConfig;
  /** Every configuration of the dialog (compound members, before launch targets, name checks). */
  all: readonly RunConfig[];
  type: RunConfigTypeContribution | undefined;
  errors: ConfigErrors;
  /** Editing a configuration template (no name, storage or compound members). */
  template?: boolean;
  onChange: (next: RunConfig) => void;
  onFormErrors?: (errors: ConfigErrors) => void;
  /** Bumped by ⌥M to open the Modify options menu. */
  modifyRequest: number;
}

/**
 * Picks files or a directory on the project host, opened at `from`; empty when cancelled.
 * A remote window browses the remote host.
 */
async function choosePaths(opts: { directory?: boolean; multiple?: boolean; from: string | null }): Promise<string[]> {
  const options = { directory: !!opts.directory, defaultPath: opts.from ?? undefined };
  if (opts.multiple) return chooseHostPaths(options);
  const picked = await choosePath(options);
  return picked === null ? [] : [picked];
}

/** `path` relative to the project root when inside it; the root itself is "". */
function projectRelative(root: string | null, path: string): string {
  if (!root) return path;
  return path === root ? "" : relativePath(root, path);
}

/** Browse button next to a path field; it browses the project host. */
function BrowseButton({
  directory,
  title,
  from,
  onPick,
}: {
  directory?: boolean;
  title: string;
  from: string | null;
  onPick: (path: string) => void;
}) {
  if (!isTauri()) return null;
  return (
    <IconButton
      icon="folder-open"
      size="small"
      iconSize={14}
      title={title}
      onClick={() => void choosePaths({ directory, from }).then(([path]) => path !== undefined && onPick(path))}
    />
  );
}

const CWD_MACRO_LABELS: Record<(typeof CWD_MACROS)[number], string> = {
  PROJECT_DIR: "Project root",
  ContentRoot: "Content root",
  MODULE_DIR: "Module directory",
  MODULE_WORKING_DIR: "Module working directory",
  ModuleFileDir: "Module file directory",
  USER_HOME: "User home directory",
};

/** Inserts a path macro at the caret of the working directory field. */
function CwdMacroButton({
  input,
  onInsert,
}: {
  input: RefObject<HTMLInputElement | null>;
  onInsert: (v: string) => void;
}) {
  const tx = useTx();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const insert = (macro: string) => {
    const el = input.current;
    const value = el?.value ?? "";
    const from = el?.selectionStart ?? value.length;
    const to = el?.selectionEnd ?? from;
    onInsert(value.slice(0, from) + macro + value.slice(to));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(from + macro.length, from + macro.length);
    });
  };
  return (
    <>
      <IconButton
        ref={ref}
        icon="plus"
        size="small"
        iconSize={14}
        title={tx("Insert Macro…")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      />
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        placement="bottom-end"
        aria-label={tx("Macros")}
        items={CWD_MACROS.filter((m) => m !== "USER_HOME" || !isRemoteWindow()).map((m) => ({
          id: m,
          label: `$${m}$`,
          shortcut: tx(CWD_MACRO_LABELS[m]),
          run: () => insert(`$${m}$`),
        }))}
      />
    </>
  );
}

export function ConfigForm({
  config,
  all,
  type,
  errors,
  template,
  onChange,
  onFormErrors,
  modifyRequest,
}: ConfigFormProps) {
  const openByDefault = useWorkflowSettings((s) => s.run.showOnStart);
  const runTargets = useRunTargets();
  const effectiveTarget = useProject(() => withRunTarget(config).target);
  const compose = runTargets.find((t) => t.id === effectiveTarget && t.kind === "compose");
  const languageAdapters = useLanguageAdapters();
  const tx = useTx();
  const txTemplate = useTxTemplate();
  const root = useProject((s) => s.project?.root ?? null);
  const cwdInput = useRef<HTMLInputElement>(null);
  const gradle = useBuildModel((s) => s.model?.gradle);
  const runUsing = useProject((s) => s.settings?.languages?.java?.gradle?.runUsing);
  const delegated =
    isJvmApplication(config) &&
    runUsing !== "ide" &&
    gradle?.some((g) => config.module == null || gradleContainsModule(g, root ?? "", config.module));
  const buildPolicyOptions = BUILD_POLICY_OPTIONS.filter((option) => {
    if (config.kind === "gradle" || delegated)
      return option.value !== "noBuild" && option.value !== "makeAndContinueOnErrors";
    return config.kind !== "maven" || option.value !== "noBuild";
  });
  const [shown, setShown] = useState<ReadonlySet<OptionId>>(() => new Set());
  const [argsText, setArgsText] = useState<string | null>(null);
  const setArgs = (text: string) => {
    setArgsText(text);
    const args = parseArgs(text);
    // Losing cmakeProfile makes the next refresh treat this edit as a profile switch.
    if (config.kind === "cmake") {
      update({ args });
      return;
    }
    const module = parseJavaArgs(args).mainClass === parseJavaArgs(config.args).mainClass ? config.module : undefined;
    update({ args, params: {}, module });
  };
  const [envText, setEnvText] = useState<string | null>(null);
  const [envFilesText, setEnvFilesText] = useState<string | null>(null);
  const [envOpen, setEnvOpen] = useState(false);
  const [modifyOpen, setModifyOpen] = useState(false);
  const [lastRequest, setLastRequest] = useState(modifyRequest);
  const modifyRef = useRef<HTMLButtonElement>(null);

  if (modifyRequest !== lastRequest) {
    setLastRequest(modifyRequest);
    setModifyOpen(true);
  }

  const compound = config.kind === COMPOUND;
  const fullCustomForm = config.kind === "tomcat" || (!!type?.customForm && type.customFormLayout === "full");
  const buildPolicyApplies = (c: RunConfig) => isJvmApplication(c) || c.kind === "maven" || c.kind === "gradle";
  // Compound and debug-only types (Remote JVM Debug) start no process of their own.
  const noProcess = compound || !!type?.debugOnly || !!type?.noProcess;
  const params = compound ? {} : formParams(config, type);
  const update = (patch: Partial<RunConfig>) => onChange({ ...config, ...patch });
  const setParam = (key: string, value: string) => {
    const next = { ...(params ?? {}) };
    if (value) next[key] = value;
    else delete next[key];
    onChange(withParams(config, next, type));
  };
  const isShown = (id: OptionId) => shown.has(id) || optionSet(config, id, openByDefault);

  const toggleOption = (id: OptionId) => {
    const on = !isShown(id);
    if (VALUE_OPTIONS.has(id)) {
      setShown((s) => {
        const next = new Set(s);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      });
      if (!on) update(optionPatch(id, false));
      return;
    }
    update(optionPatch(id, on));
  };

  const terminal = terminalApplies(config, type);
  const watchApplies = config.isTest && frameworkFor(config) === "js";
  const localElevation = usePlatform((s) => s.os === "windows" || s.os === "macos");
  const elevatedSupported = isRemoteWindow() ? needsSudoPassword() : localElevation;
  // A terminal has no separate input file: the two options exclude each other.
  const blocked = (id: OptionId) =>
    (id === "emulateTerminal" && (isShown("stdinFile") || !!config.elevated)) ||
    (id === "stdinFile" && !!config.emulateTerminal) ||
    (id === "elevated" && !!config.emulateTerminal);
  const menuItems: MenuItem[] = OPTION_GROUPS.filter((g) => !noProcess || !g.process).flatMap((g): MenuItem[] => [
    { kind: "header", label: g.label },
    ...g.options
      .filter(
        (id) =>
          (!compound || id === "beforeLaunch") &&
          (id !== "beforeLaunch" || !type?.ownsBeforeLaunch) &&
          (id !== "emulateTerminal" || terminal || !!config.emulateTerminal) &&
          (id !== "buildPolicy" || buildPolicyApplies(config)) &&
          (id !== "watch" || watchApplies) &&
          (id !== "elevated" || elevatedSupported || !!config.elevated),
      )
      .map((id): MenuItem => ({
        label: OPTION_LABELS[id],
        checked: isShown(id),
        disabled: !isShown(id) && blocked(id),
        run: () => toggleOption(id),
      })),
  ]);

  const adapterOptions: SelectOption[] = [
    { value: "", label: "None" },
    ...ADAPTERS.map((a) => ({ value: a.id, label: tx(a.label) })),
    ...languageAdapters.map((a) => ({ value: a.id, label: a.label, verbatim: true })),
  ];
  if (
    config.debugAdapter &&
    !ADAPTERS.some((a) => a.id === config.debugAdapter) &&
    !languageAdapters.some((a) => a.id === config.debugAdapter)
  )
    adapterOptions.push({
      value: config.debugAdapter,
      label: txTemplate(`${config.debugAdapter} (no launch template)`),
    });

  const targetOptions: SelectOption[] = [
    { value: "__default", label: "Default run target" },
    { value: "", label: "Local machine" },
    ...runTargets.map((t) => ({ value: t.id, verbatim: true, label: t.name.trim() || t.id })),
  ];
  if (config.target && !runTargets.some((t) => t.id === config.target))
    targetOptions.push({ value: config.target, label: txTemplate(`${config.target} (missing)`) });

  const chips = (
    [
      "allowParallel",
      "emulateTerminal",
      "elevated",
      "showOnStdout",
      "showOnStderr",
      "openToolWindow",
      "focusToolWindow",
      "isTest",
      "watch",
    ] as const
  ).filter(
    (id) => (!noProcess || id === "openToolWindow" || id === "focusToolWindow") && optionSet(config, id, openByDefault),
  );

  const CustomForm = type?.customForm;
  const applyConfig =
    !template && type?.applyConfig && (type.applyConfig.visible?.(config) ?? true) ? type.applyConfig : null;

  return (
    <div className={clsx(styles.configFields, fullCustomForm && styles.configFieldsTomcat)}>
      {config.detected && !template && (
        <div className={styles.notice}>
          <T>Detected from the project. Changes are saved as a user configuration that overrides it.</T>
        </div>
      )}
      {!template && (
        <div className={clsx(styles.formHeader, fullCustomForm && styles.formHeaderTomcat)}>
          <Field label={config.kind === "tomcat" ? "Name:" : "Name"} error={errors.name}>
            <div className={styles.nameControl}>
              <Input
                value={config.name}
                invalid={!!errors.name}
                aria-label="Name"
                onChange={(e) => update({ name: e.target.value })}
              />
              <div className={styles.storeProjectGroup}>
                <Checkbox
                  checked={!config.local}
                  onChange={(shared) => update({ local: !shared })}
                  label="Store as project file"
                  aria-label="Store as project file (.openidea/run.toml); otherwise in the workspace (.openidea/run.local.toml)"
                />
              </div>
            </div>
          </Field>
        </div>
      )}
      {config.kind === "tomcat" ? (
        <TomcatSettings config={config} all={all} onChange={onChange} />
      ) : CustomForm && type?.customFormLayout === "full" ? (
        <CustomForm
          config={config}
          all={all}
          errors={errors}
          template={template}
          onChange={onChange}
          onFormErrors={onFormErrors}
        />
      ) : (
        <div className={styles.formSettings}>
          {!noProcess && (
            <Field
              label="Run on"
              hint={
                config.target && !compose
                  ? "Debugging is not available on run targets."
                  : runTargets.length
                    ? undefined
                    : "Add SSH hosts in Settings › Build, Execution, Deployment › Run Targets."
              }
            >
              <Select
                value={config.target ?? "__default"}
                options={targetOptions}
                onChange={(target) => {
                  const { target: _previous, composeOverride, ...rest } = config;
                  const next: RunConfig = target === "__default" ? rest : { ...rest, target };
                  onChange(
                    composeOverride && withRunTarget(next).target === effectiveTarget
                      ? { ...next, composeOverride }
                      : next,
                  );
                }}
                aria-label="Run on"
              />
            </Field>
          )}
          {!noProcess && compose && (
            <ComposeRunFields
              key={`${config.id}:${compose.id}`}
              target={compose}
              config={config}
              all={template ? [] : all}
              onChange={onChange}
            />
          )}
          <div className={styles.formSection}>
            <span className={styles.formSectionTitle}>{tx(type?.label ?? kindLabel(config.kind))}</span>
            <button
              ref={modifyRef}
              type="button"
              className={styles.noticeLink}
              aria-haspopup="menu"
              aria-expanded={modifyOpen}
              onClick={() => setModifyOpen((v) => !v)}
            >
              <T>Modify options</T> <Icon name="chevron-down" size={12} />
            </button>
            <span className={styles.chooserMuted}>{formatBinding("Alt+M")}</span>
            <Menu
              open={modifyOpen}
              anchor={modifyRef}
              items={menuItems}
              placement="bottom-end"
              onClose={() => setModifyOpen(false)}
            />
          </div>

          {CustomForm ? (
            <CustomForm
              config={config}
              all={all}
              errors={errors}
              template={template}
              onChange={onChange}
              onFormErrors={onFormErrors}
            />
          ) : compound ? (
            template ? null : (
              <CompoundMembers
                config={config}
                all={all}
                error={errors.compound}
                onChange={(compound) => update({ compound })}
              />
            )
          ) : params && type ? (
            <>
              {type.fields
                .filter((f) => f.visible?.(params) ?? true)
                .map((f) => (
                  <Field
                    key={f.key}
                    // A checkbox carries its own label; a second one on the left would repeat it.
                    label={f.control === "checkbox" ? "" : f.label}
                    error={errors[f.key]}
                    hint={f.hint}
                    top={f.control === "textarea" || f.control === "output"}
                  >
                    <TypeField
                      field={f}
                      value={params[f.key] ?? ""}
                      params={params}
                      all={all}
                      invalid={!!errors[f.key]}
                      onChange={(v) =>
                        f.set ? onChange(withParams(config, f.set(v, params), type)) : setParam(f.key, v)
                      }
                    />
                  </Field>
                ))}
              {applyConfig && (
                <Field label="">
                  <div className={styles.inputWithButton}>
                    <Button size="small" onClick={() => void applyConfig.run(config)}>
                      <T>{applyConfig.label}</T>
                    </Button>
                  </div>
                </Field>
              )}
            </>
          ) : (
            <>
              {type && (
                <div className={styles.notice}>
                  <T>This command line doesn't fit the type's form; it is edited as a command.</T>
                </div>
              )}
              <Field label="Command" error={errors.command}>
                <Input
                  mono
                  value={config.command}
                  invalid={!!errors.command}
                  aria-label="Command"
                  placeholder="e.g. ./gradlew or cargo"
                  onChange={(e) => update({ command: e.target.value, params: {} })}
                />
              </Field>
              <Field label="Arguments">
                {pluginOwnedConfig(config) ? (
                  <PluginArgsInput
                    configId={config.id}
                    value={argsText ?? formatArgs(config.args)}
                    placeholder="Space separated; quote with ' or &quot;"
                    onChange={setArgs}
                  />
                ) : (
                  <Input
                    mono
                    aria-label="Arguments"
                    value={argsText ?? formatArgs(config.args)}
                    placeholder="Space separated; quote with ' or &quot;"
                    onChange={(e) => setArgs(e.target.value)}
                  />
                )}
              </Field>
            </>
          )}

          {!noProcess && (
            <>
              {!type?.ownsWorkingDirectory && (
                <Field label="Working directory" error={errors.cwd}>
                  <div className={styles.inputWithButton}>
                    <Input
                      ref={cwdInput}
                      mono
                      aria-label="Working directory"
                      value={config.cwd ?? ""}
                      placeholder="Project root"
                      onChange={(e) => update({ cwd: e.target.value.trim() ? e.target.value : null })}
                    />
                    <CwdMacroButton input={cwdInput} onInsert={(cwd) => update({ cwd })} />
                    <BrowseButton
                      directory
                      title="Browse…"
                      from={root}
                      onPick={(path) => update({ cwd: projectRelative(root, path) || null })}
                    />
                  </div>
                </Field>
              )}
              {!type?.ownsEnvironment && (
                <Field
                  label="Environment variables"
                  error={errors.env}
                  hint="Separate variables with semicolon: VAR=value; VAR1=value1"
                >
                  <div className={styles.inputWithButton}>
                    <Input
                      mono
                      aria-label="Environment variables"
                      value={envText ?? formatEnv(config.env)}
                      invalid={!!errors.env}
                      onChange={(e) => {
                        setEnvText(e.target.value);
                        update({ env: editedEnv(config.env, e.target.value) });
                      }}
                      onBlur={() => setEnvText(null)}
                    />
                    <IconButton
                      icon="list"
                      size="small"
                      iconSize={14}
                      title="Edit Environment Variables"
                      onClick={() => setEnvOpen(true)}
                    />
                    {isTauri() && (
                      <IconButton
                        icon="folder-open"
                        size="small"
                        iconSize={14}
                        title="Browse for .env Files"
                        onClick={() =>
                          void choosePaths({ multiple: true, from: root }).then((picked) => {
                            const current = config.envFiles ?? [];
                            const added = picked
                              .map((p) => projectRelative(root, p))
                              .filter((f) => !current.includes(f));
                            if (added.length) update({ envFiles: [...current, ...added] });
                          })
                        }
                      />
                    )}
                  </div>
                  {config.includeSystemEnv === false && (
                    <span className={styles.chooserMuted}>
                      <T>System environment variables are not passed</T>
                    </span>
                  )}
                </Field>
              )}
              {isShown("envFiles") && (
                <Field label='Paths to ".env" files' hint="Relative to the project root; separate with semicolon">
                  <Input
                    mono
                    aria-label='Paths to ".env" files'
                    value={envFilesText ?? (config.envFiles ?? []).join(";")}
                    placeholder=".env"
                    onChange={(e) => {
                      setEnvFilesText(e.target.value);
                      update({
                        envFiles: e.target.value
                          .split(";")
                          .map((p) => p.trim())
                          .filter(Boolean),
                      });
                    }}
                    onBlur={() => setEnvFilesText(null)}
                  />
                </Field>
              )}
              {isShown("stdinFile") && (
                <Field label="Redirect input from">
                  <div className={styles.inputWithButton}>
                    <Input
                      mono
                      aria-label="Redirect input from"
                      value={config.stdinFile ?? ""}
                      placeholder="File relative to the project root"
                      onChange={(e) => update({ stdinFile: e.target.value || null })}
                    />
                    <BrowseButton
                      title="Browse…"
                      from={root}
                      onPick={(path) => update({ stdinFile: projectRelative(root, path) || null })}
                    />
                  </div>
                </Field>
              )}
              {isShown("outputFile") && (
                <Field label="Save console output to file">
                  <Input
                    mono
                    aria-label="Save console output to file"
                    value={config.outputFile ?? ""}
                    placeholder="File relative to the project root"
                    onChange={(e) => update({ outputFile: e.target.value || null })}
                  />
                </Field>
              )}
              <Field label="Debug adapter">
                <Select
                  value={config.debugAdapter ?? ""}
                  options={adapterOptions}
                  onChange={(v) => update({ debugAdapter: v || null })}
                  aria-label="Debug adapter"
                />
              </Field>
            </>
          )}

          {isShown("buildPolicy") && buildPolicyApplies(config) && (
            <Field label="Build" hint="Before launch build for this Java configuration">
              <Select
                value={config.buildPolicy ?? "automatic"}
                options={buildPolicyOptions}
                onChange={(v) => update({ buildPolicy: v === "automatic" ? null : (v as BuildPolicy) })}
                aria-label="Build"
              />
            </Field>
          )}

          {isShown("beforeLaunch") && !type?.ownsBeforeLaunch && (
            <Field label="Before launch" error={errors.beforeLaunch} top>
              <BeforeLaunchTasks
                config={config}
                all={all}
                tasks={config.beforeLaunch ?? []}
                onChange={(beforeLaunch) => update({ beforeLaunch })}
              />
            </Field>
          )}

          {chips.length > 0 && (
            <div className={styles.chips}>
              {chips.map((id) => (
                <span key={id} className={styles.chip}>
                  <T>{OPTION_LABELS[id]}</T>
                  <IconButton
                    icon="close"
                    size="small"
                    iconSize={10}
                    title={tx`Remove '${txPart(OPTION_LABELS[id])}'`}
                    onClick={() => update(optionPatch(id, false))}
                  />
                </span>
              ))}
            </div>
          )}

          {config.watch && watchApplies && !noProcess && (
            <div className={styles.notice}>
              <T>Debug runs the tests once, without watching.</T>
            </div>
          )}

          {!noProcess && !template && (
            <div className={styles.editPreview}>
              <span className={styles.chooserMuted}>
                <T>Command line</T>
              </span>
              <code>{commandLine(config) || "—"}</code>
            </div>
          )}

          {envOpen && (
            <EnvDialog
              env={config.env}
              includeSystemEnv={config.includeSystemEnv !== false}
              onClose={() => setEnvOpen(false)}
              onOk={(env, includeSystemEnv) => {
                setEnvText(null);
                update({ env, includeSystemEnv });
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

const MAX_FIELD_SUGGESTIONS = 50;
const SUGGESTION_DEBOUNCE_MS = 150;

/** Sync and async suggestions: empty values dropped, duplicates and extras removed. */
function mergeSuggestions(first: readonly string[], second: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...first, ...second]) {
    if (!item.trim() || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_FIELD_SUGGESTIONS) break;
  }
  return out;
}

function TypeField({
  field,
  value,
  params,
  all,
  invalid,
  onChange,
}: {
  field: RunConfigTypeContribution["fields"][number];
  value: string;
  params: Readonly<Record<string, string>>;
  all: readonly RunConfig[];
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const root = useProject((s) => s.project?.root ?? null);
  // Settings that detection depends on (interpreters, hidden ones, project interpreter).
  const reloadSettings = useProject((s) => (field.probeOptions ? s.settings : null));
  const listId = `run-field-${field.key}`;
  const [loaded, setLoaded] = useState<ReadonlyArray<{ value: string; label: string; detail?: string }> | null>(null);
  const [probed, setProbed] = useState<ReadonlyArray<{ value: string; label: string; detail?: string }>>([]);
  const [asyncSuggestions, setAsyncSuggestions] = useState<{
    key: string;
    query: string;
    values: readonly string[];
  }>({ key: "", query: "", values: [] });
  const latest = useRef({ all, params });
  useEffect(() => {
    latest.current = { all, params };
  }, [all, params]);
  // A select that stands for other params shows the value worked out from them.
  const shown = field.control === "select" && field.value ? field.value(params) : value;
  const probes = !!field.probeOptions;
  const suggestionQuery = !field.control || field.control === "text" ? value.trim() : "";
  const loadSuggestions = field.loadSuggestions;
  const fieldKey = field.key;
  useEffect(() => {
    if (!loadSuggestions || !suggestionQuery) return;
    let live = true;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void loadSuggestions(suggestionQuery, latest.current.all, latest.current.params, controller.signal)
        .then((values) => {
          if (live && !controller.signal.aborted)
            setAsyncSuggestions({ key: fieldKey, query: suggestionQuery, values: [...values] });
        })
        .catch(() => {
          if (live && !controller.signal.aborted)
            setAsyncSuggestions({ key: fieldKey, query: suggestionQuery, values: [] });
        });
    }, SUGGESTION_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadSuggestions, fieldKey, suggestionQuery, root]);
  useEffect(() => {
    if (!field.loadOptions || probes) return;
    let live = true;
    void field
      .loadOptions(shown)
      .then((options) => live && setLoaded(options))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [field, shown, probes]);
  useEffect(() => {
    if (!field.loadOptions || !probes) return;
    let live = true;
    void field
      .loadOptions("")
      .then((options) => live && setLoaded(options))
      .catch(() => live && setLoaded([]));
    return () => {
      live = false;
    };
  }, [field, probes, root, reloadSettings]);
  useEffect(() => {
    if (!field.probeOptions || loaded === null) return;
    let live = true;
    void field
      .probeOptions(shown, loaded)
      .then((options) => live && setProbed(options))
      .catch(() => live && setProbed([]));
    return () => {
      live = false;
    };
  }, [field, shown, loaded]);
  if (field.control === "output") return <OutputField label={field.label} text={field.value?.(params) ?? ""} />;
  if (field.control === "select") {
    const detected = [...(loaded ?? []), ...probed];
    // Loaded options are detected data (JDKs, build modules), not catalog text.
    const options: SelectOption[] = [
      ...(field.options ?? []),
      ...detected
        .filter((o, i) => detected.findIndex((x) => x.value === o.value) === i)
        .map((o) => ({ ...o, verbatim: true })),
    ];
    if (shown && !options.some((o) => o.value === shown)) options.push({ value: shown, label: shown, verbatim: true });
    return (
      <Select
        value={shown || (options[0]?.value ?? "")}
        options={options}
        onChange={onChange}
        aria-label={field.label}
      />
    );
  }
  if (field.control === "checkbox")
    return <Checkbox checked={value === "true"} onChange={(on) => onChange(on ? "true" : "")} label={field.label} />;
  if (field.control === "textarea" || field.control === "arguments")
    return (
      <ExpandableTextarea
        label={field.label}
        value={value}
        placeholder={field.placeholder}
        rows={field.rows}
        commandLine={field.control === "arguments"}
        invalid={invalid}
        onChange={onChange}
      />
    );
  const syncSuggestions = field.suggestions?.(all, params) ?? [];
  const loadedSuggestions =
    asyncSuggestions.key === field.key && asyncSuggestions.query === suggestionQuery ? asyncSuggestions.values : [];
  const suggestions = mergeSuggestions(syncSuggestions, loadedSuggestions);
  const input = (
    <Input
      mono={field.mono}
      aria-label={field.label}
      value={value}
      invalid={invalid}
      placeholder={field.placeholder}
      list={suggestions.length ? listId : undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  const browse = typeof field.browse === "function" ? field.browse(params) : field.browse;
  return (
    <>
      {browse ? (
        <div className={styles.inputWithButton}>
          {input}
          <BrowseButton
            directory={browse === "directory"}
            title="Browse…"
            from={/^(\/|[A-Za-z]:[\\/])/.test(value) ? value : root}
            onPick={onChange}
          />
        </div>
      ) : (
        input
      )}
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </>
  );
}

/** Read-only text the form computes (e.g. the JDWP agent for the remote JVM), with Copy. */
function OutputField({ label, text }: { label: string; text: string }) {
  const tx = useTx();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void writeClipboardText(text)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  return (
    <div className={styles.inputWithButton}>
      <textarea
        className={styles.textarea}
        aria-label={tx(label)}
        readOnly
        spellCheck={false}
        value={text}
        rows={Math.min(4, Math.max(1, Math.ceil(text.length / 72)))}
        onFocus={(e) => e.currentTarget.select()}
      />
      <IconButton
        icon={copied ? "check" : "copy"}
        size="small"
        iconSize={14}
        title={copied ? "Copied" : "Copy"}
        onClick={copy}
        onBlur={() => setCopied(false)}
      />
    </div>
  );
}

/** Candidate rows for a compound's member picker: every config except itself and ones already added. */
export function memberRows(
  config: RunConfig,
  all: readonly RunConfig[],
  members: readonly string[],
  query: string,
): Array<{ config: RunConfig; indices: number[] | null }> {
  const q = query.trim();
  return all
    .filter(
      (c) =>
        c.id !== config.id &&
        !members.includes(c.id) &&
        !compoundCycle({ ...config, compound: [...members, c.id] }, all),
    )
    .map((c) => {
      const hit = q ? fuzzyMatchHit(c.name, q) : { indices: [], layout: false };
      return { c, indices: hit ? hit.indices : null, layout: hit?.layout ?? false };
    })
    .filter((x) => !q || x.indices)
    .sort((a, b) => Number(a.layout) - Number(b.layout))
    .map(({ c, indices }) => ({ config: c, indices }));
}

function CompoundMembers({
  config,
  all,
  error,
  onChange,
}: {
  config: RunConfig;
  all: readonly RunConfig[];
  error?: string;
  onChange: (ids: string[]) => void;
}) {
  const tx = useTx();
  const members = config.compound ?? [];
  const addRef = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const hasCandidates = memberRows(config, all, members, "").length > 0;
  return (
    <Field label="Configurations" error={error} top>
      <div className={styles.taskList} role="list" aria-label={tx("Configurations of the compound")}>
        {members.map((id) => {
          const c = all.find((x) => x.id === id);
          return (
            <div key={id} role="listitem" className={styles.taskRow}>
              <Icon name={c ? configIcon(c) : "warning"} size={13} className={styles.chooserIcon} />
              <span className={styles.taskLabel}>{c?.name ?? id}</span>
              <IconButton
                icon="minus"
                size="small"
                iconSize={12}
                title="Remove"
                onClick={() => onChange(members.filter((m) => m !== id))}
              />
            </div>
          );
        })}
        <Button
          ref={addRef}
          size="small"
          variant="ghost"
          icon="plus"
          aria-haspopup="listbox"
          aria-expanded={addOpen}
          disabled={!hasCandidates}
          onClick={() => setAddOpen(true)}
        >
          <T>Add configuration…</T>
        </Button>
        {addOpen && (
          <MemberPicker
            anchor={addRef}
            config={config}
            all={all}
            members={members}
            onAdd={(id) => onChange([...members, id])}
            onClose={() => setAddOpen(false)}
          />
        )}
      </div>
    </Field>
  );
}

const MEMBER_ROW = 24;

/** "Add configuration" picker for a compound: stays open while configs are picked, so several can be added. */
function MemberPicker({
  anchor,
  config,
  all,
  members,
  onAdd,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  config: RunConfig;
  all: readonly RunConfig[];
  members: readonly string[];
  onAdd: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const rows = useMemo(() => memberRows(config, all, members, query), [config, all, members, query]);
  const [active, setActive] = useState(0);
  const clamped = Math.min(active, rows.length - 1);

  const pick = (row: { config: RunConfig } | undefined) => {
    if (!row) return;
    onAdd(row.config.id);
    setQuery("");
    setActive(0);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      pick(rows[clamped]);
      return;
    }
    const next = listNavigate(e.key, { items: rows, active: clamped, wrap: true });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    }
  };

  return (
    <Popup
      open
      anchor={anchor}
      onClose={onClose}
      placement="bottom-start"
      aria-label="Add configuration"
      className={styles.chooser}
      trapFocus
    >
      <div className={styles.chooserSearch}>
        <SearchField
          value={query}
          onChange={(v) => {
            setQuery(v);
            setActive(0);
          }}
          placeholder="Search configurations"
          aria-label="Search configurations"
          data-autofocus=""
          onKeyDown={onKeyDown}
          variant="bare"
        />
      </div>
      <div style={{ height: Math.max(MEMBER_ROW, Math.min(rows.length * MEMBER_ROW, 10 * MEMBER_ROW)) }}>
        <List
          aria-label="Configurations"
          className={styles.chooserList}
          items={rows}
          getKey={(r) => r.config.id}
          activeIndex={clamped}
          onActiveChange={setActive}
          focusable={false}
          hoverSelects
          rowHeight={MEMBER_ROW}
          onActivate={(r) => pick(r)}
          empty={
            <span className={styles.chooserMuted}>
              <T>Nothing found</T>
            </span>
          }
          renderItem={(r) => (
            <span className={styles.chooserRow}>
              <Icon name={configIcon(r.config)} size={13} className={styles.chooserIcon} />
              <span className={styles.chooserName}>
                {r.indices?.length ? <HighlightedText text={r.config.name} indices={r.indices} /> : r.config.name}
              </span>
            </span>
          )}
        />
      </div>
    </Popup>
  );
}

function ComposeRunFields({
  target,
  config,
  all,
  onChange,
}: Pick<ConfigFormProps, "config" | "all" | "onChange"> & {
  target: ComposeOverride & { id: string };
}) {
  const tx = useTx();
  const [draft, setDraft] = useState<string | null>(null);
  const override = config.composeOverride;
  const values = override ?? target;
  return (
    <>
      <Field label="">
        <Checkbox
          label="Inherit ports and run options from target"
          checked={!override}
          onChange={(inherit) => {
            setDraft(null);
            const { composeOverride: _previous, ...rest } = config;
            onChange(
              inherit
                ? rest
                : { ...rest, composeOverride: { ports: [...target.ports], runOptions: target.runOptions } },
            );
          }}
        />
      </Field>
      <Field label="Published ports">
        <Input
          mono
          className={styles.composeValue}
          aria-label={tx("Published ports")}
          readOnly={!override}
          value={(override && draft) ?? values.ports.join(", ")}
          onBlur={() => setDraft(null)}
          onChange={(e) => {
            const text = e.target.value;
            setDraft(text);
            onChange({ ...config, composeOverride: { ...values, ports: text.split(/[\s,;]+/).filter(Boolean) } });
          }}
        />
        <ComposePortWarning config={config} all={all} target={target} />
      </Field>
      <Field label="Run options">
        <Input
          mono
          className={styles.composeValue}
          aria-label={tx("Run options")}
          readOnly={!override}
          value={values.runOptions}
          onChange={(e) => onChange({ ...config, composeOverride: { ...values, runOptions: e.target.value } })}
        />
      </Field>
    </>
  );
}

export function Field({
  label,
  error,
  hint,
  top,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  top?: boolean;
  children: ReactNode;
}) {
  const txTemplate = useTxTemplate();
  return (
    <div className={clsx(styles.field, top && styles.fieldTop)}>
      <span className={styles.fieldLabel}>{txTemplate(label)}</span>
      <div className={styles.fieldControl}>
        {children}
        {error ? (
          <span className={styles.fieldError} role="alert">
            {txTemplate(error)}
          </span>
        ) : (
          hint && <span className={styles.chooserMuted}>{txTemplate(hint)}</span>
        )}
      </div>
    </div>
  );
}
