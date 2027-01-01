/**
 * JVM run configuration types: Application and Spring Boot
 * (`java [VM options] -cp ${classpath} <main class> [program arguments]`), and the
 * VM options Maven / Gradle configurations hand to the JVM the build forks
 * (`spring-boot:run`, tests, `bootRun`) rather than to the build tool's own JVM.
 */
import { call, commands, nextRequestId, type RunConfig, type WorkspaceSymbol } from "@/platform/ipc";
import { CLASSPATH, mavenPomModule, parseJavaArgs, TEST_CLASSPATH } from "@/platform/javaLaunch";
import { hostOs } from "@/platform/remote";
import { basename, useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import type { RunConfigTypeContribution, RunConfigTypeField } from "@/workbench/contributions";
import { formatArgs, parseArgs } from "./configs";
import { commandName } from "./commandName";
import { isGradleTestTask, useBuildModel } from "@/platform/buildModel";
import { updatePolicyDefaults, updatePolicyFields } from "./updatePolicies";
import { browserField, openBrowserAfterLaunchField } from "./browserField";

/** Whether this window's commands run on Windows: the remote server's OS in a remote window, else the desktop's. */
export const isWindows = () => hostOs() === "windows";

/** VM options / program arguments as typed; on Windows a backslash is a path separator. */
export const splitJvmArgs = (text: string | undefined, windows = isWindows()) => parseArgs(text ?? "", windows);

export const PROFILES_ARG = "--spring.profiles.active=";

const VM_OPTIONS_PLACEHOLDER = "e.g. -Xmx1g -Dkey=value --add-opens java.base/java.lang=ALL-UNNAMED";

export const vmOptionsField = (hint?: string, visible?: RunConfigTypeField["visible"]): RunConfigTypeField => ({
  key: "vmOptions",
  label: "VM options",
  control: "textarea",
  rows: 2,
  mono: true,
  placeholder: VM_OPTIONS_PLACEHOLDER,
  ...(hint ? { hint } : {}),
  ...(visible ? { visible } : {}),
});

const profilesField = (hint: string, visible?: RunConfigTypeField["visible"]): RunConfigTypeField => ({
  key: "activeProfiles",
  label: "Active profiles",
  mono: true,
  placeholder: "e.g. dev,local",
  hint,
  ...(visible ? { visible } : {}),
});

/** Main classes of the JVM configurations, offered while typing. */
function mainClasses(configs: readonly RunConfig[]): string[] {
  const out = new Set<string>();
  for (const c of configs) {
    if (c.kind !== "application" && c.kind !== "spring-boot") continue;
    const main = c.params?.mainClass || parseJavaArgs(c.args).mainClass;
    if (main) out.add(main);
  }
  return [...out];
}

const CLASS_SUGGESTION_LIMIT = 50;
const TYPE_KINDS: Readonly<Record<string, true>> = { class: true, interface: true, enum: true, struct: true };
const DOTTED_NAME = /^[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*$/u;
const PACKAGE_LINE = /^[ \t]*package[ \t]+([\p{L}\p{M}\p{N}_$.`]+)/mu;

/** The package in a symbol container; servers may put a library before it (`app.jar com.x`). */
function packageFromContainer(container: string | null): string {
  const last = (container ?? "").trim().split(/\s+/).pop() ?? "";
  return DOTTED_NAME.test(last) ? last : "";
}

/** Index symbols keep an enclosing type in `container`; only a lower-case container reads as a package. */
function packageFromIndexContainer(container: string | null): string {
  const name = packageFromContainer(container);
  if (!name) return "";
  const simple = name.slice(name.lastIndexOf(".") + 1);
  return /^[a-z_$]/.test(simple) ? name : "";
}

function qualifiedClassName(name: string, pkg: string): string {
  const simple = name.trim();
  if (!simple) return "";
  const qualified = pkg ? `${pkg}.${simple}` : simple;
  return DOTTED_NAME.test(qualified) ? qualified : "";
}

function classesFromWorkspaceSymbols(symbols: readonly WorkspaceSymbol[]): string[] {
  const out: string[] = [];
  for (const symbol of symbols) {
    if (!Object.hasOwn(TYPE_KINDS, symbol.kind)) continue;
    const name = symbol.name?.trim() ?? "";
    if (!name) continue;
    const qualified = qualifiedClassName(name, packageFromContainer(symbol.container));
    if (qualified) out.push(qualified);
  }
  return out;
}

async function workspaceClassNames(query: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  const request = nextRequestId();
  const cancel = () => {
    try {
      // Cancelling is best effort: stale results are ignored by the form anyway.
      void Promise.resolve(commands.cancelRequest(request)).catch(() => {});
    } catch {
      // A mock or disconnected host may not expose cancelRequest.
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const symbols = await call(commands.lspWorkspaceSymbols(request, query));
    return signal?.aborted ? [] : classesFromWorkspaceSymbols(symbols);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

async function sourcePackage(path: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return "";
  try {
    const text = (await call(commands.fsReadText(path))).slice(0, 20_000).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    return PACKAGE_LINE.exec(text)?.[1]?.replace(/`/g, "") ?? "";
  } catch {
    return "";
  }
}

async function indexedClassNames(query: string, signal?: AbortSignal): Promise<string[]> {
  const symbols = await call(commands.findSymbols(query, "types", CLASS_SUGGESTION_LIMIT));
  if (signal?.aborted) return [];
  const candidates = symbols.filter((symbol) => Object.hasOwn(TYPE_KINDS, symbol.kind) && !!symbol.name?.trim());
  candidates.splice(CLASS_SUGGESTION_LIMIT);
  const packages = new Map<string, Promise<string>>();
  const declaredPackage = (path: string) => {
    let pending = packages.get(path);
    if (!pending) {
      pending = sourcePackage(path, signal);
      packages.set(path, pending);
    }
    return pending;
  };
  const names = await Promise.all(
    candidates.map(async (symbol) => {
      const fromContainer = packageFromIndexContainer(symbol.container);
      const pkg = fromContainer || (await declaredPackage(String(symbol.path)));
      if (signal?.aborted) return "";
      return qualifiedClassName(symbol.name, pkg);
    }),
  );
  return names.filter(Boolean);
}

async function projectClassNames(query: string, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  let names = await workspaceClassNames(query, signal).catch(() => []);
  if (signal?.aborted) return [];
  if (!names.length) names = await indexedClassNames(query, signal).catch(() => []);
  return names;
}

/** Existing configurations' main classes followed by the project's classes matching `query`. */
async function loadMainClassSuggestions(
  query: string,
  configs: readonly RunConfig[],
  _params: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const name of mainClasses(configs)) add(name);
  const typed = query.trim();
  if (typed && !signal?.aborted) {
    for (const name of await projectClassNames(typed, signal)) add(name);
  }
  return out.slice(0, CLASS_SUGGESTION_LIMIT);
}

/** The module of the project root in the `module` param (`RunConfig.module` is `""` for it). */
export const ROOT_MODULE = ".";

/** `java` in a JDK home (`params.jre`); the home itself when the path names `bin/java` already. */
export function jreJava(home: string, windows = isWindows()): string {
  const java = windows ? "java.exe" : "java";
  return /[\\/]bin[\\/]java(\.exe)?$/i.test(home) ? home : `${home.replace(/[\\/]+$/, "")}/bin/${java}`;
}

/** IDEA's JRE: the module's JDK unless one installed JDK is chosen. */
const jreField: RunConfigTypeField = {
  key: "jre",
  label: "JRE",
  control: "select",
  options: [{ value: "", label: "Default (the module's JDK)" }],
  loadOptions: async () =>
    (await call(commands.sdkDetect("jdk"))).map((jdk) => ({
      value: String(jdk.path),
      label: jdk.name,
      detail: String(jdk.path),
    })),
};

/**
 * JetBrains Runtime's `-XX:+AllowEnhancedClassRedefinition` for Debug, so Reload Changed Classes can add or
 * remove methods and fields. The host adds it only on JetBrains Runtime (other JVMs refuse to start with it).
 */
export const enhancedRedefinitionField: RunConfigTypeField = {
  key: "enhancedClassRedefinition",
  label: "Enhanced class redefinition",
  control: "checkbox",
  hint: "When debugging on JetBrains Runtime 17 or later, Reload Changed Classes can also add or remove methods and fields. Other JDKs, Java 8 included, ignore this option",
};

/**
 * IDEA's "Shorten command line". Auto keeps the command line unless it is too long for the OS, then
 * uses an @argfile (Java 9+) or a JAR manifest. With a JAR manifest on Java 8, `classpath*:` scans of
 * a package root (Spring's resource patterns) don't see the jars it lists.
 */
const shortenCommandLineField: RunConfigTypeField = {
  key: "shortenCommandLine",
  label: "Shorten command line",
  control: "select",
  hint: "On Java 8 a JAR manifest hides its jars from classpath*: scans of a package root (Spring resource patterns)",
  options: [
    { value: "", label: "Auto (only when the command line is too long)" },
    { value: "none", label: "None: java [options] className [args]" },
    { value: "jarmanifest", label: "JAR manifest: java -cp classpath.jar className [args]" },
    { value: "argfile", label: "@argfile (Java 9+): java @argfile className [args]" },
  ],
};

/** IDEA's "Use classpath of module": the module whose classpath and build the run uses. */
const moduleField: RunConfigTypeField = {
  key: "module",
  label: "Use classpath of module",
  control: "select",
  options: [{ value: "", label: "Find by main class" }],
  loadOptions: async () => buildModuleOptions(),
  set: (module, params) => {
    const next: Record<string, string> = { ...params, module };
    delete next.mavenPom;
    return next;
  },
};

function alternateMavenPoms() {
  return (useBuildModel.getState().model?.maven?.projects ?? [])
    .filter((p) => /^pom-.+\.xml$/i.test(basename(p.pom)))
    .map((p) => ({ value: p.pom, label: basename(p.pom), detail: p.dir || undefined }));
}

const mavenPomField: RunConfigTypeField = {
  key: "mavenPom",
  label: "Maven POM",
  control: "select",
  options: [{ value: "", label: "Use the module's default POM" }],
  visible: (params) => !!params.mavenPom || alternateMavenPoms().length > 0,
  loadOptions: async () => alternateMavenPoms(),
  set: (pom, params) => {
    const next = { ...params };
    if (pom) {
      next.mavenPom = pom;
      next.module = mavenPomModule(pom) || ROOT_MODULE;
    } else {
      delete next.mavenPom;
    }
    return next;
  },
};

/** The build's modules as select options (`.` for the project root). */
export function buildModuleOptions(): { value: string; label: string; detail?: string }[] {
  const root = useProject.getState().project?.root ?? "";
  return [...useBuildPresentation.getState().modules.keys()].sort().map((dir) => ({
    value: dir || ROOT_MODULE,
    label: dir ? basename(dir) : basename(root),
    detail: dir.includes("/") ? dir : undefined,
  }));
}

function jvmApplicationType(spring: boolean): RunConfigTypeContribution {
  return {
    id: spring ? "spring-boot" : "application",
    label: spring ? "Spring Boot" : "Application",
    icon: spring ? "spring-boot" : "class",
    description: spring ? "Run a Spring Boot application" : "Run a Java main class",
    defaults: { classpath: CLASSPATH, ...(spring ? updatePolicyDefaults : {}) },
    debugAdapter: "java-debug",
    fields: [
      {
        key: "mainClass",
        label: "Main class",
        mono: true,
        required: true,
        placeholder: "e.g. com.example.Application",
        suggestions: mainClasses,
        loadSuggestions: loadMainClassSuggestions,
      },
      vmOptionsField(),
      { key: "programArgs", label: "Program arguments", control: "arguments", mono: true },
      ...(spring ? [profilesField("Comma separated; passed as --spring.profiles.active")] : []),
      ...(spring ? updatePolicyFields(false) : []),
      ...(spring ? [openBrowserAfterLaunchField, browserField] : []),
      jreField,
      enhancedRedefinitionField,
      moduleField,
      mavenPomField,
      shortenCommandLineField,
      {
        key: "classpath",
        label: "Classpath",
        control: "select",
        options: [
          { value: CLASSPATH, label: "Runtime classpath of the module" },
          { value: TEST_CLASSPATH, label: "Test classpath of the module" },
        ],
      },
    ],
    commandLine(p) {
      const main = p.mainClass?.trim() ?? "";
      const profiles = spring ? (p.activeProfiles?.trim() ?? "") : "";
      return {
        command: p.jre ? jreJava(p.jre) : p.executable || "java",
        args: [
          ...splitJvmArgs(p.vmOptions),
          "-cp",
          p.classpath || CLASSPATH,
          ...(main ? [main] : []),
          ...(profiles ? [PROFILES_ARG + profiles] : []),
          ...splitJvmArgs(p.programArgs),
        ],
      };
    },
    // Configurations detected or saved before these fields existed: `java [vm] -cp <cp> Main [args]`.
    paramsFrom(c) {
      if (!/^java$/i.test(commandName(c.command))) return null;
      const parsed = parseJavaArgs(c.args);
      const classpath =
        parsed.classpath === "runtime"
          ? CLASSPATH
          : parsed.classpath === "test"
            ? TEST_CLASSPATH
            : parsed.explicitClasspath;
      if (!parsed.mainClass || classpath === null) return null;
      let rest = parsed.programArgs;
      let activeProfiles = "";
      if (spring && rest[0]?.startsWith(PROFILES_ARG)) {
        activeProfiles = rest[0].slice(PROFILES_ARG.length);
        rest = rest.slice(1);
      }
      return {
        ...(c.command !== "java" ? { executable: c.command } : {}),
        ...(c.module != null ? { module: c.module || ROOT_MODULE } : {}),
        mainClass: parsed.mainClass,
        vmOptions: formatArgs(parsed.vmArgs),
        programArgs: formatArgs(rest),
        classpath,
        ...(activeProfiles ? { activeProfiles } : {}),
      };
    },
  };
}

export const applicationType = jvmApplicationType(false);
export const springBootType = jvmApplicationType(true);

export const jarApplicationType: RunConfigTypeContribution = {
  id: "jar-application",
  label: "JAR Application",
  icon: "file-binary",
  description: "Run an executable JAR",
  debugAdapter: "java-debug",
  fields: [
    { key: "jarPath", label: "Path to JAR", mono: true, required: true, browse: "file" },
    vmOptionsField(),
    { key: "programArgs", label: "Program arguments", control: "arguments", mono: true },
    { ...jreField, options: [{ value: "", label: "Default (the project's JDK)" }] },
  ],
  commandLine(p) {
    return {
      command: p.jre ? jreJava(p.jre) : p.executable || "java",
      args: [...splitJvmArgs(p.vmOptions), "-jar", p.jarPath?.trim() ?? "", ...splitJvmArgs(p.programArgs)],
    };
  },
  paramsFrom(c) {
    if (!/^java$/i.test(commandName(c.command))) return null;
    const parsed = parseJavaArgs(c.args);
    if (parsed.jarPath === undefined) return null;
    return {
      ...(c.command !== "java" ? { executable: c.command } : {}),
      jarPath: parsed.jarPath,
      vmOptions: formatArgs(parsed.vmArgs),
      programArgs: formatArgs(parsed.programArgs),
    };
  },
};

/**
 * One value for a Maven property holding JVM arguments (`spring-boot.run.jvmArguments`,
 * `argLine`): the plugins split it on whitespace, honouring "…" and '…'.
 */
export function joinPropertyArgs(args: readonly string[]): string {
  return args
    .map((a) => {
      if (a && !/[\s"']/.test(a)) return a;
      return a.includes('"') ? `'${a}'` : `"${a}"`;
    })
    .join(" ");
}

const words = (tasks: string | undefined) => (tasks ?? "").split(/\s+/).filter(Boolean);

const isSpringBootRun = (goal: string) =>
  goal === "spring-boot:run" || /:spring-boot-maven-plugin:[^:]*:run$/.test(goal);
const isMavenTestGoal = (goal: string) =>
  /^(test|verify|integration-test|surefire:test|failsafe:integration-test)$/.test(goal);
const isBootRun = (task: string) => /(^|:)bootRun$/.test(task);
const isGradleJvmTask = (task: string) => isGradleTestTask(task) || /(^|:)(bootRun|run|check)$/.test(task);

/** What a build tool configuration does with VM options and Spring Boot profiles. */
export interface ForkedJvm {
  fields: readonly RunConfigTypeField[];
  /** Arguments appended to the build tool's command line. */
  args(params: Readonly<Record<string, string>>): string[];
  prepareLaunch?(config: RunConfig): Promise<RunConfig>;
}

export const mavenForkedJvm: ForkedJvm = {
  fields: [
    vmOptionsField("Passed to the JVM that spring-boot:run or the tests start, not to Maven", (p) =>
      words(p.tasks).some((g) => isSpringBootRun(g) || isMavenTestGoal(g)),
    ),
    profilesField("Comma separated; passed as -Dspring-boot.run.profiles", (p) => words(p.tasks).some(isSpringBootRun)),
  ],
  args(p) {
    const goals = words(p.tasks);
    const vm = splitJvmArgs(p.vmOptions);
    const out: string[] = [];
    if (goals.some(isSpringBootRun)) {
      if (vm.length) out.push(`-Dspring-boot.run.jvmArguments=${joinPropertyArgs(vm)}`);
      const profiles = p.activeProfiles?.trim();
      if (profiles) out.push(`-Dspring-boot.run.profiles=${profiles}`);
    } else if (vm.length && goals.some(isMavenTestGoal)) {
      out.push(`-DargLine=${joinPropertyArgs(vm)}`);
    }
    return out;
  },
};

/** VM options (and profiles, as `-Dspring.profiles.active`) of a Gradle configuration's forked JVMs. */
export function gradleJvmArgs(p: Readonly<Record<string, string>>): string[] {
  const tasks = words(p.tasks);
  if (!tasks.some(isGradleJvmTask)) return [];
  const profiles = tasks.some(isBootRun) ? p.activeProfiles?.trim() : "";
  return [...splitJvmArgs(p.vmOptions), ...(profiles ? [`-Dspring.profiles.active=${profiles}`] : [])];
}

export const gradleForkedJvm: ForkedJvm = {
  fields: [
    vmOptionsField("Passed to the JVMs the tasks start (bootRun, run, test), not to Gradle", (p) =>
      words(p.tasks).some(isGradleJvmTask),
    ),
    profilesField("Comma separated; passed as -Dspring.profiles.active", (p) => words(p.tasks).some(isBootRun)),
  ],
  // Gradle has no command-line switch for them: an init script adds them to the JavaExec / Test tasks.
  args: () => [],
  async prepareLaunch(config) {
    const jvmArgs = gradleJvmArgs(config.params ?? {});
    if (!jvmArgs.length) return config;
    if (config.target) throw new Error("VM options of Gradle configurations are not applied on run targets");
    const script = await call(commands.runGradleJvmArgsScript(jvmArgs));
    return { ...config, args: ["--init-script", script, ...config.args] };
  },
};
