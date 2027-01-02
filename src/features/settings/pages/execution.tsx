/**
 * Build, Execution, Deployment pages: Gradle, Maven, Console, Debugger (+ Data Views,
 * Stepping), Python Debugger and Run/Debug. Consumed by the run and debugger
 * features (and `ide-run` for encoding / termination timeout).
 */
import { useEffect, useId, useState } from "react";
import { javacHeapMb, WORKFLOW_LIMITS } from "@/platform/workflowSettings";
import { useTx } from "@/platform/i18n";
import { runConfigTypes, useRunConfigTypes, useSettingsPageFocus } from "@/workbench/contributions";
import { isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Button, Input, Select, type SelectOption } from "@/ui";
import { ColorSwatches, FormGroup, GlobListEditor, Row, SettingNumber, Toggle } from "../components/Form";
import { usePageContext, useSetting } from "../components/context";
import { PathInput } from "../languages/PathInput";
import { useSettingsDialog } from "../model/staging";
import { listenRunConfigTypes, type RunTypeInfo } from "../window/bridge";
import { lazyPage } from "./lazyPage";
import type { PageSpec } from "./spec";
import { ToggleNumber } from "./workflowControls";
import dataViewStyles from "./DebuggerDataViews.module.css";
import styles from "./Workflow.module.css";

const DockerSettings = lazyPage("build.docker", () => import("./DockerSettings").then((m) => m.DockerSettings));
const CMakeProfiles = lazyPage("build.cmake", () => import("./cmake").then((m) => m.CMakeProfiles));
const Toolchains = lazyPage("build.toolchains", () => import("./toolchains").then((m) => m.Toolchains));
const GradlePage = lazyPage("build.gradle", () => import("../languages/LanguagePages").then((m) => m.GradlePage));
const MavenPage = lazyPage("build.maven", () => import("../languages/LanguagePages").then((m) => m.MavenPage));

const SbtPage = lazyPage("build.sbt", () => import("../languages/LanguagePages").then((m) => m.SbtPage));

export const BUILD_GROUP = "Build, Execution, Deployment";

const L = WORKFLOW_LIMITS;

const gdbLabel = "GDB executable";
const lldbDapLabel = "LLDB DAP executable";

const builtInServerLabel = "Enable built-in server";
const externalLinksLabel = "Allow external applications to open links";

export function BuiltInServer() {
  const { scope } = usePageContext();
  const [enabled, setEnabled] = useSetting<boolean>("debugger.builtInServerEnabled", "global");
  if (!isTauri() || scope !== "global") return null;
  return (
    <Toggle
      label={builtInServerLabel}
      checked={enabled}
      onChange={setEnabled}
      hint="Lets web pages and other apps on this computer open files and links in OpenIDEA. It asks for confirmation first."
    />
  );
}

export function ExternalLinks() {
  const { scope } = usePageContext();
  const [enabled, setEnabled] = useSetting<boolean>("debugger.allowExternalLinks", "global");
  const [server] = useSetting<boolean>("debugger.builtInServerEnabled", "global");
  if (!isTauri() || scope !== "global") return null;
  return (
    <Toggle
      label={externalLinksLabel}
      checked={enabled}
      onChange={setEnabled}
      disabled={!server}
      hint="Applies to all projects. OpenIDEA asks for confirmation each time."
    />
  );
}

function GdbExecutable() {
  return (
    <PathInput
      k="debugger.cpp.gdbExecutable"
      label={gdbLabel}
      title={gdbLabel}
      placeholder="Auto"
      hint="Requires GDB 14 or newer. Leave blank for automatic discovery."
      file
    />
  );
}

function LldbDapExecutable() {
  return (
    <PathInput
      k="debugger.cpp.lldbDapExecutable"
      label={lldbDapLabel}
      title={lldbDapLabel}
      placeholder="Auto"
      hint="Leave blank for automatic discovery."
      file
    />
  );
}

export const CONSOLE_ENCODINGS: SelectOption[] = [
  "UTF-8",
  "UTF-16LE",
  "UTF-16BE",
  "ISO-8859-1",
  "windows-1250",
  "windows-1251",
  "windows-1252",
  "GBK",
  "GB18030",
  "Big5",
  "Shift_JIS",
  "EUC-JP",
  "EUC-KR",
  "KOI8-R",
].map((e) => ({ value: e, label: e }));

function BufferRow() {
  return (
    <ToggleNumber
      toggleKey="console.overrideBuffer"
      numberKey="console.bufferKb"
      label="Override console cycle buffer size"
      unit="KB"
      disableWhenOff
      hint="Older output is discarded"
      {...L.bufferKb}
    />
  );
}

function FoldPatterns() {
  const [patterns, set] = useSetting<string[]>("console.foldPatterns");
  // Opened as `build.console#<text>` by the console's Fold Lines Like This: add it as a pattern.
  const { focus, consume } = useSettingsPageFocus();
  // With a project open, the Global list arrives after the dialog opens (until then it is the project's).
  const { scope } = usePageContext();
  const globalPending = useSettingsDialog((s) => s.globalBase === s.base);
  const hasProject = useProject((s) => !!s.project);
  const waiting = scope === "global" && globalPending && hasProject && isTauri();
  useEffect(() => {
    if (!focus || waiting) return;
    consume();
    if (!patterns.includes(focus)) set([...patterns, focus]);
  }, [focus, consume, waiting, patterns, set]);
  return (
    <Row
      label="Fold console lines that contain"
      stacked
      hint="Runs of consecutive matching lines collapse into one expandable “<N internal lines>” row."
    >
      <GlobListEditor
        value={patterns}
        onChange={set}
        placeholder="at org.example."
        aria-label="Fold console lines that contain"
        fullWidth
      />
    </Row>
  );
}

/** The five console log levels, in severity order. */
const LOG_LEVELS = [
  { level: "error", label: "Error" },
  { level: "warn", label: "Warning" },
  { level: "info", label: "Info" },
  { level: "debug", label: "Debug" },
  { level: "trace", label: "Trace" },
] as const;

/** The level colours as presets: any level can take another level's colour. */
const LOG_COLOR_PRESETS = [
  { value: "var(--ansi-red)", label: "Red" },
  { value: "var(--ansi-yellow)", label: "Yellow" },
  { value: "var(--ansi-green)", label: "Green" },
  { value: "var(--ansi-cyan)", label: "Cyan" },
  { value: "var(--ansi-magenta)", label: "Magenta" },
];

function LogLevelColors() {
  const [enabled, setEnabled] = useSetting<boolean>("console.logColors.enabled");
  return (
    <>
      <Toggle
        label="Colour log lines by level"
        checked={enabled}
        onChange={setEnabled}
        hint="ERROR, WARN, INFO, DEBUG and TRACE lines take the colour of their level; colours the program prints itself are kept."
      />
      {enabled && (
        <FormGroup indented>
          {LOG_LEVELS.map(({ level, label }) => (
            <LogLevelRow key={level} level={level} label={label} />
          ))}
        </FormGroup>
      )}
    </>
  );
}

function LogLevelRow({ level, label }: { level: (typeof LOG_LEVELS)[number]["level"]; label: string }) {
  const [value, setValue] = useSetting<string>(`console.logColors.${level}`);
  return (
    <Row label={label}>
      <ColorSwatches value={value} presets={LOG_COLOR_PRESETS} onChange={setValue} aria-label={label} />
    </Row>
  );
}

const tooltipHint = "Hovering a variable while suspended evaluates it in the selected frame.";

function ValueTooltipRow() {
  const [enabled, setEnabled] = useSetting<boolean>("debugger.valueTooltip");
  return (
    <div className={dataViewStyles.hover}>
      <Toggle label="Show value tooltip on mouse hover" checked={enabled} onChange={setEnabled} hint={tooltipHint} />
      <SettingNumber
        k="debugger.valueTooltipDelay"
        label="Value tooltip delay (ms)"
        {...L.tooltipDelay}
        integer
        step={100}
        disabled={!enabled}
      />
    </div>
  );
}

function JavacHeapRow() {
  const id = useId();
  const tx = useTx();
  const [size, setSize] = useSetting<number | null | undefined>("build.javacHeapMb");
  const [draft, setDraft] = useState<{ text: string; initial: number | null } | null>(null);
  const parse = (text: string) => (/^\d+$/.test(text.trim()) ? javacHeapMb(Number(text)) : null);
  const invalid = draft !== null && draft.text.trim() !== "" && parse(draft.text) === null;
  return (
    <Row
      label="Java build process heap size (MB)"
      htmlFor={id}
      hint={
        invalid
          ? tx("Enter a positive whole number of megabytes or leave blank.")
          : tx(
              "Applies to the IDE's javac server only. With no IDE limit, it uses the heap limit in .mvn/jvm.config or defaults to 2048 MB.",
            )
      }
    >
      <Input
        id={id}
        className={styles.small}
        inputMode="numeric"
        placeholder={tx("Auto")}
        invalid={invalid}
        value={draft?.text ?? (size == null ? "" : String(size))}
        onChange={(e) => {
          const text = e.target.value;
          const initial = draft ? draft.initial : (size ?? null);
          setDraft({ text, initial });
          // An invalid suffix must not leave a partial value (e.g. 4 from "4g") staged.
          setSize(text.trim() ? (parse(text) ?? initial) : null);
        }}
        onBlur={() => setDraft(null)}
      />
    </Row>
  );
}

const detectionLabel = "Automatically detect run configurations";
const exclusionsLabel = "Excluded types";

function RunDetection() {
  const id = useId();
  const tx = useTx();
  const [enabled, setEnabled] = useSetting<boolean>("run.autoDetectConfigurations");
  const [savedTypes, setExcluded] = useSetting<string[]>("run.excludedConfigurationTypes");
  const excluded = [...new Set(savedTypes)];
  const registry = useRunConfigTypes((s) => s.types);
  const [parentTypes, setParentTypes] = useState<RunTypeInfo[]>();
  useEffect(() => listenRunConfigTypes(setParentTypes), []);
  // Detectors use raw kinds. Plugin form ids are not the kind of plugin suggestions.
  const types = (parentTypes ?? runConfigTypes(registry)).filter((t) => !t.id.startsWith("plugin:"));
  for (const [id, label] of [
    ["composer", "Composer"],
    ["deno", "Deno"],
    ["gleam", "Gleam"],
    ["just", "Just"],
    ["make", "Make"],
    ["mix", "Mix"],
    ["php", "PHP"],
    ["rebar3", "Rebar3"],
    ["sbt", "sbt"],
    ["swiftpm", "SwiftPM"],
    ["xcode-test", "Xcode Test"],
    ["zig", "Zig"],
    ["zig-application", "Zig Application"],
    ["cmake", "CMake"],
    ["cmake-application", "CMake Application"],
    ["plugin", "Plugin"],
  ] as const) {
    if (!types.some((type) => type.id === id)) types.push({ id, label, icon: "terminal" });
  }
  const options = types
    .filter((type) => !excluded.includes(type.id))
    .map(({ id, label, icon }) => ({ value: id, label, icon }));
  return (
    <>
      <Toggle label={detectionLabel} checked={enabled} onChange={setEnabled} />
      <FormGroup indented>
        <Row label={exclusionsLabel} htmlFor={id} disabled={!enabled}>
          <Select
            id={id}
            aria-label={exclusionsLabel}
            placeholder="Add type…"
            searchable
            value={null}
            options={options}
            disabled={!enabled || !options.length}
            onChange={(value) => setExcluded([...excluded, value])}
          />
          {excluded.map((value) => {
            const type = types.find((type) => type.id === value);
            const label = type ? tx(type.label) : tx("Unavailable");
            return (
              <Button
                key={value}
                size="small"
                icon="close"
                title={type?.label ?? value}
                aria-label={tx`Remove ${label}`}
                disabled={!enabled}
                onClick={() => setExcluded(excluded.filter((item) => item !== value))}
              >
                <span className={styles.excludedType}>{label}</span>
              </Button>
            );
          })}
          {excluded.length > 1 && (
            <Button size="small" variant="ghost" disabled={!enabled} onClick={() => setExcluded([])}>
              Clear
            </Button>
          )}
        </Row>
      </FormGroup>
    </>
  );
}

const BUILD_WINDOW_WHEN = [
  { value: "always", label: "Always" },
  { value: "onError", label: "Only on errors" },
  { value: "never", label: "Never" },
];

export const EXECUTION_PAGES: PageSpec[] = [
  {
    id: "build.docker",
    title: "Docker",
    group: BUILD_GROUP,
    order: 366,
    keywords: ["podman", "docker", "OPENIDEA_DOCKER"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "Container engine",
            keywords: ["Auto", "Podman", "Executable", "Test"],
            component: DockerSettings,
          },
        ],
      },
    ],
  },
  {
    id: "build.compiler",
    title: "Compiler",
    group: BUILD_GROUP,
    order: 355,
    projectScope: true,
    keywords: [
      "Build tool window",
      "Open Build tool window",
      "Focus Build tool window",
      "automatic build",
      "before launch",
      "Xcode",
      "code insight",
      "javac",
      "Java Compiler",
    ],
    sections: [
      {
        options: [
          {
            kind: "select",
            key: "build.openToolWindow",
            label: "Open Build tool window",
            options: BUILD_WINDOW_WHEN,
            hint: "Automatic and explicit builds. Run/Debug before-launch builds stay hidden until they fail.",
          },
          {
            kind: "select",
            key: "build.focusToolWindow",
            label: "Focus Build tool window",
            options: BUILD_WINDOW_WHEN,
            hint: "When Build opens, whether it takes keyboard focus from the editor.",
          },
          {
            kind: "custom",
            label: "Java build process heap size (MB)",
            keywords: ["javac", "JVM", "Xmx", "jvm.config"],
            component: JavacHeapRow,
          },
          {
            kind: "text",
            key: "build.javacVmOptions",
            label: "Java build process VM options",
            placeholder: "-XX:ActiveProcessorCount=4",
            hint: "Added to the JVM options in .mvn/jvm.config when the IDE's javac server starts. -XX:ActiveProcessorCount=4 limits how many CPU cores it uses.",
          },
          {
            kind: "toggle",
            key: "build.xcodeIndexBuild",
            label: "Build Xcode projects in the background for code insight",
            hint: "Until an Xcode project's first build, sourcekit-lsp can't resolve types from its other targets. Builds what Run builds, at low priority, once.",
          },
        ],
      },
      {
        title: "Java Compiler",
        options: [
          {
            kind: "text",
            key: "build.javacOptions",
            label: "Additional command line parameters",
            placeholder: "-parameters -Xlint:unchecked",
            hint: "Passed to javac when a project without Maven or Gradle builds from its Project Structure. Maven and Gradle projects take compiler arguments from their build files.",
          },
        ],
      },
    ],
  },
  {
    id: "build.cmake",
    title: "CMake",
    group: BUILD_GROUP,
    order: 357,
    projectScope: true,
    defaultScope: "project",
    keywords: [
      "profile",
      "generator",
      "Ninja",
      "Build type",
      "CMake arguments",
      "Build directory",
      "CMake options",
      "Build options",
      "Enable profile",
      "Toolchain",
      "Presets",
      "Environment",
    ],
    component: CMakeProfiles,
  },
  {
    id: "build.toolchains",
    title: "Toolchains",
    group: BUILD_GROUP,
    order: 356.5,
    keywords: ["MinGW", "MSYS2", "compiler", "gcc", "clang", "make", "ninja", "gdb", "debugger", "CMake", "C++"],
    component: Toolchains,
  },
  {
    id: "build.gradle",
    projectScope: true,
    defaultScope: "project",
    title: "Gradle",
    group: BUILD_GROUP,
    order: 358,
    keywords: [
      "Build and run using",
      "delegate",
      "JavaExec",
      "Gradle JVM",
      "JDK",
      "JAVA_HOME",
      "distribution",
      "wrapper",
      "gradlew",
      "local installation",
      "Gradle home",
      "Gradle user home",
      "GRADLE_USER_HOME",
      "mise",
      "asdf",
    ],
    component: GradlePage,
  },
  {
    id: "build.sbt",
    projectScope: true,
    defaultScope: "project",
    title: "sbt",
    group: BUILD_GROUP,
    order: 359.5,
    keywords: ["sbt home", "sbt launcher", "scala", "build.sbt"],
    component: SbtPage,
  },
  {
    id: "build.maven",
    projectScope: true,
    defaultScope: "project",
    title: "Maven",
    group: BUILD_GROUP,
    // IntelliJ IDEA: Build Tools › Maven, before Console / Debugger.
    order: 359,
    keywords: [
      "Delegate IDE build/run actions to Maven",
      "Run tests using",
      "JUnit",
      "Surefire",
      "javac",
      "ECJ",
      "JRE",
      "runner",
      "JDK",
      "JAVA_HOME",
      "maven home",
      "mvn",
      "mvnw",
      "wrapper",
      "settings.xml",
      "user settings",
      "local repository",
      "m2",
      "thread count",
      "threads",
      "-T",
      "parallel",
      "Always update snapshots",
      "SNAPSHOT",
      "-U",
      "Importing",
      "Discover Maven projects automatically",
      "Automatically download sources",
    ],
    component: MavenPage,
  },
  {
    id: "build.console",
    title: "Console",
    group: BUILD_GROUP,
    order: 360,
    projectScope: true,
    keywords: ["run output", "encoding", "fold", "buffer", "colour"],
    sections: [
      {
        options: [
          { kind: "toggle", key: "console.softWrap", label: "Use soft wraps in console" },
          { kind: "custom", label: "Override console cycle buffer size", keywords: ["KB"], component: BufferRow },
          {
            kind: "select",
            key: "console.encoding",
            label: "Default encoding",
            options: CONSOLE_ENCODINGS,
            hint: "Encoding of the output of processes started from Run configurations.",
          },
        ],
      },
      { options: [{ kind: "custom", label: "Fold console lines that contain", component: FoldPatterns }] },
      {
        options: [
          {
            kind: "custom",
            label: "Colour log lines by level",
            keywords: ["rainbow", "severity", "log level", "ANSI"],
            component: LogLevelColors,
          },
        ],
      },
    ],
  },
  {
    id: "build.debugger",
    title: "Debugger",
    group: BUILD_GROUP,
    order: 361,
    projectScope: true,
    keywords: [
      "debug",
      "breakpoint",
      "hotswap",
      "hot swap",
      "reload classes",
      "recompile",
      "built-in server",
      "port",
      "http",
    ],
    sections: [
      {
        options: [
          { kind: "toggle", key: "debugger.showOnBreakpoint", label: "Show debug window on breakpoint hit" },
          { kind: "toggle", key: "debugger.focusAppOnBreakpoint", label: "Focus application on breakpoint" },
          { kind: "toggle", key: "debugger.hideOnTermination", label: "Hide debug window on process termination" },
        ],
      },
      {
        title: "HotSwap",
        options: [
          {
            kind: "select",
            key: "debugger.hotSwapAfterCompile",
            label: "Reload classes after compilation",
            options: [
              { value: "always", label: "Always" },
              { value: "ask", label: "Ask" },
              { value: "never", label: "Never" },
            ],
            hint: "Reload changed classes into running Java debug sessions after Build Project, Build Module, or Recompile succeeds, and after saving a Java file while debugging with java-analyzer.",
          },
        ],
      },
      {
        title: "JavaScript",
        options: [
          {
            kind: "toggle",
            key: "debugger.debugServerPage",
            label: "Debug a dev server's page in the browser",
            hint: "Debugging a script that starts Vite, Next.js or another dev server also opens its page in Chrome or Edge with the debugger attached.",
          },
        ],
      },
      {
        title: "Flutter",
        options: [
          {
            kind: "toggle",
            key: "debugger.flutterHotReloadOnSave",
            label: "Hot reload on save",
            hint: "Saving a Dart file of a running Flutter debug session reloads the app, unless the file has errors.",
          },
        ],
      },
      {
        title: "Breakpoints",
        options: [
          {
            kind: "toggle",
            key: "debugger.breakpointsAnyFile",
            label: "Allow placing breakpoints in any file",
            hint: "Otherwise line breakpoints can only be set in files of languages that have a debugger.",
          },
          {
            kind: "toggle",
            key: "debugger.runToCursorInlay",
            label: "Show inlay Run to Cursor popup",
          },
          {
            kind: "toggle",
            key: "debugger.unmuteOnFinish",
            label: "Unmute breakpoints on session finish",
          },
        ],
      },
      {
        title: "Built-in Server",
        options: [
          { kind: "custom", label: builtInServerLabel, component: BuiltInServer },
          {
            kind: "number",
            key: "debugger.builtInServerPort",
            label: "Port",
            min: 1024,
            max: 65535,
            hint: "Starting loopback port for the built-in server (falls back to consecutive ports if already in use).",
          },
          {
            kind: "custom",
            label: externalLinksLabel,
            keywords: ["open-url"],
            component: ExternalLinks,
          },
        ],
      },
      {
        title: "C/C++",
        options: [
          { kind: "custom", label: gdbLabel, component: GdbExecutable },
          { kind: "custom", label: lldbDapLabel, component: LldbDapExecutable },
        ],
      },
    ],
  },
  {
    id: "build.debugger.dataViews",
    title: "Data Views",
    order: 0,
    projectScope: true,
    keywords: ["variables", "inline", "tooltip"],
    sections: [
      {
        options: [
          { kind: "toggle", key: "debugger.sortValues", label: "Sort values alphabetically" },
          { kind: "toggle", key: "debugger.hideNullElements", label: "Hide null elements in arrays and collections" },
          {
            kind: "toggle",
            key: "debugger.liveWatches",
            label: "Evaluate watches while the program runs",
            hint: "Where the debugger can do it without suspending (JavaScript). A watch with side effects runs again on each refresh.",
          },
        ],
      },
      {
        title: "Editor",
        options: [
          {
            kind: "toggle",
            key: "debugger.inlineValues",
            label: "Show values inline",
            hint: "Values of local variables are shown after the lines that use them while suspended.",
          },
          {
            kind: "custom",
            label: "Show value tooltip on mouse hover",
            keywords: ["Value tooltip delay (ms)", tooltipHint],
            component: ValueTooltipRow,
          },
          { kind: "toggle", key: "debugger.valueTooltipOnSelection", label: "Show value tooltip on code selection" },
        ],
      },
    ],
  },
  {
    id: "build.debugger.stepping",
    title: "Stepping",
    order: 1,
    projectScope: true,
    keywords: ["step into", "library", "just my code"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "debugger.skipLibraryCode",
            label: "Do not step into library scripts",
            hint: "Python: only your code (justMyCode). JavaScript: skips node_modules and Node.js internals. .NET: Just My Code; turned off, symbols for NuGet packages and the framework are downloaded from the Microsoft and NuGet symbol servers.",
          },
        ],
      },
    ],
  },
  {
    id: "build.pythonDebugger",
    title: "Python Debugger",
    group: BUILD_GROUP,
    order: 362,
    projectScope: true,
    keywords: ["debugpy", "python", "gevent", "subprocess", "return values"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "debugger.python.attachSubprocess",
            label: "Attach to subprocess automatically while debugging",
          },
          {
            kind: "toggle",
            key: "debugger.python.gevent",
            label: "Gevent compatible",
            hint: "Enable when debugging code that uses gevent monkey-patching.",
          },
          {
            kind: "toggle",
            key: "debugger.python.showReturnValues",
            label: "Show return values",
            hint: "Show the returned value as a (return) variable in the caller's locals after stepping over or out of a call.",
          },
        ],
      },
    ],
  },
  {
    id: "build.run",
    title: "Run/Debug",
    group: BUILD_GROUP,
    order: 363,
    projectScope: true,
    keywords: ["run configuration", "rerun", "stop", "terminate"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: detectionLabel,
            keywords: [exclusionsLabel, "automatic detection", "auto-detect", "pytest", "unittest"],
            component: RunDetection,
          },
        ],
      },
      {
        options: [
          { kind: "toggle", key: "run.confirmRerun", label: "Confirm rerun with process termination" },
          { kind: "toggle", key: "run.confirmTerminate", label: "Confirm closing a tab with a running process" },
          {
            kind: "toggle",
            key: "run.showOnStart",
            label: "Show Run/Debug window when a process is started",
          },
          {
            kind: "toggle",
            key: "run.pinTabs",
            label: "Make configurations pinned by default",
            hint: "A finished pinned tab stays open: a later run opens a new tab instead of taking its place.",
          },
          {
            kind: "number",
            key: "run.terminationTimeoutMs",
            label: "Time limit for Run/Debug process termination",
            ...L.terminationTimeoutMs,
            integer: true,
            step: 500,
            unit: "ms",
            hint: "After a configuration's stop command, the process gets this long to exit before it is interrupted. Press Stop again to kill a process that doesn't exit.",
          },
        ],
      },
    ],
  },
];
