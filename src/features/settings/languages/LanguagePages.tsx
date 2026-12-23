/**
 * Settings › Languages & Frameworks › Go / Java / Node.js / PHP / Rust / TypeScript and
 * Build Tools › Maven: the toolchain each language's server and run configurations
 * use (applied by `ide-sdk` when language servers start and when run configurations load).
 */
import { useProject } from "@/platform/project";
import { airPromptEnabled, airPromptKey, setAirPromptEnabled } from "@/platform/goAirPrompt";
import { useRunTargets } from "@/platform/pluginRunTargets";
import { tx } from "@/platform/i18n";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  call,
  commands,
  type ContainerPhp,
  type FlutterVersion,
  type GoAirMode,
  type PhpFormatterChoice,
  type Sdk,
} from "@/platform/ipc";
import { inContainer } from "@/platform/remoteSettings";
import { IconButton, Input, type SelectOption, T } from "@/ui";
import { JAVA_LANGUAGE_LEVELS, PHP_LANGUAGE_LEVELS } from "@/platform/languageSettings";
import { FormGroup, GlobListEditor, Row, Section, Select, Toggle, type RowProps } from "../components/Form";
import { usePageContext, useSetting, useSettingsFormFor } from "../components/context";
import { PageLink } from "../pages/workflowControls";
import { SdkField, tildify, useDetected, useJdtlsJdk } from "./components";
import { isMavenThreadCount } from "./mavenThreads";
import { MavenSettingsFields } from "./MavenSettingsFields";
import { PathField, PathInput } from "./PathInput";
import styles from "./Sdk.module.css";

function FieldRow({ children, ...row }: RowProps) {
  return (
    <Row {...row}>
      <span className={styles.alignedField}>{children}</span>
    </Row>
  );
}

function SdkRow({
  k,
  label,
  hint,
  ...field
}: { k: string; label: string; hint?: string } & Omit<Parameters<typeof SdkField>[0], "value" | "onChange">) {
  const [value, set] = useSetting<string>(k);
  return (
    <Row label={label} hint={hint}>
      <SdkField {...field} value={value} onChange={set} />
    </Row>
  );
}

// ---------------------------------------------------------------------------
// Node.js

function RunTargetRow({ language }: { language: "php" | "node" }) {
  const [target, setTarget] = useSetting<string>(`languages.${language}.runTarget`);
  const targets = useRunTargets();
  const options = [
    { value: "", label: "Default run target" },
    { value: "local", label: "Local machine" },
    ...targets.map((t) => ({ value: t.id, label: tx`Run in target ${t.name}` })),
  ];
  if (target && target !== "local" && !targets.some((t) => t.id === target))
    options.push({ value: target, label: tx`Run in target ${target}` });
  return (
    <FieldRow label="Run in target">
      <Select value={target ?? ""} options={options} onChange={setTarget} aria-label="Run in target" />
    </FieldRow>
  );
}

const RUNTIME_OPTIONS: SelectOption[] = [
  { value: "", label: "Auto", detail: "deno.json → Deno, bun.lock → Bun, else Node.js" },
  { value: "node", label: "Node.js" },
  { value: "bun", label: "Bun" },
  { value: "deno", label: "Deno" },
];

export function NodePage() {
  const [runtime, setRuntime] = useSetting<string>("languages.node.runtime");
  const [pm, setPm] = useSetting<string>("languages.node.packageManager");
  const { list } = useDetected("packageManager");
  const pmOptions = useMemo<SelectOption[]>(
    () => [
      { value: "", label: "Auto", detail: "from packageManager / lock file" },
      ...(["npm", "pnpm", "yarn", "bun"] as const).map((name) => {
        const found = list.find((s) => s.name === name);
        return {
          value: name,
          verbatim: true,
          label: name,
          detail: found ? `${found.version ?? ""} ${tildify(found.path)}`.trim() : "not found",
        };
      }),
    ],
    [list],
  );
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section stackFields>
        <FieldRow
          label="Preferred runtime"
          hint="Runs JavaScript and TypeScript files from the gutter and the editor's Run action."
        >
          <Select value={runtime} options={RUNTIME_OPTIONS} onChange={setRuntime} aria-label="Preferred runtime" />
        </FieldRow>
        <FieldRow label="Package manager" hint="Used by the npm run configurations detected from package.json scripts.">
          <Select value={pm} options={pmOptions} onChange={setPm} aria-label="Package manager" />
        </FieldRow>
      </Section>
      <Section title="Node.js" stackFields>
        <SdkRow
          k="languages.node.interpreter"
          label="Node interpreter"
          kind="node"
          emptyLabel="Default"
          emptyDetail="node on PATH"
          browseTitle="Select Node.js Interpreter"
          aria-label="Node interpreter"
          hint="Runs npm scripts and Node-based language servers (vtsls, eslint, pyright…)."
        />
        <RunTargetRow language="node" />
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// PHP

const PHP_LEVEL_OPTIONS: SelectOption[] = PHP_LANGUAGE_LEVELS.map((level) =>
  level ? { value: level, label: level } : { value: "", label: "Auto", detail: "from composer.json" },
);

const PHP_FORMATTER_OPTIONS: SelectOption<PhpFormatterChoice>[] = [
  { value: "auto", label: "Auto" },
  { value: "phpCsFixer", label: "PHP-CS-Fixer" },
  { value: "pint", label: "Laravel Pint" },
  { value: "languageServer", label: "Language server" },
];

/** The `php` on `PATH` (what the Default interpreter runs), looked up while `enabled`. */
function usePathPhp(enabled: boolean): string | null {
  const [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    call(commands.sdkLocateTools(["php"], null))
      .then((r) => live && setPath(r.tools[0]?.path ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [enabled]);
  return path;
}

/**
 * The Xdebug version `php` loads, `null` for none; `undefined` while it is checked or when the check
 * fails. Checked again when detection runs again (after installing Xdebug).
 */
function useXdebug(php: Sdk | undefined): string | null | undefined {
  const [found, setFound] = useState<{ php: Sdk; xdebug: string | null } | null>(null);
  useEffect(() => {
    if (!php) return;
    let live = true;
    call(commands.sdkPhpXdebug(php.path, null))
      .then((r) => live && setFound({ php, xdebug: r.xdebug }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [php]);
  return found && found.php === php ? found.xdebug : undefined;
}

/**
 * The PHP of the Docker or Compose run target `target`, read by running it in a new container;
 * `refresh` reads it again (after the image changed).
 */
function useContainerPhp(target: string | null) {
  const [state, setState] = useState<{ target: string; info: ContainerPhp | null; error: string | null } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback((target: string, refresh: boolean) => {
    return call(commands.sdkContainerPhp(target, refresh))
      .then((info) => ({ target, info, error: null }))
      .catch((e: unknown) => ({ target, info: null, error: String((e as Error)?.message ?? e) }));
  }, []);
  useEffect(() => {
    if (!target) return;
    let live = true;
    void load(target, false).then((s) => live && setState(s));
    return () => {
      live = false;
    };
  }, [target, load]);
  const refresh = useCallback(() => {
    if (!target) return;
    setRefreshing(true);
    void load(target, true)
      .then(setState)
      .finally(() => setRefreshing(false));
  }, [target, load]);
  const same = !!target && state?.target === target;
  return {
    info: same ? state.info : null,
    error: same ? state.error : null,
    loading: (!!target && !same) || refreshing,
    refresh,
  };
}

export function PhpPage() {
  const [interpreter] = useSetting<string>("languages.php.interpreter");
  const [level, setLevel] = useSetting<string>("languages.php.languageLevel");
  const [formatter, setFormatter] = useSetting<PhpFormatterChoice>("languages.php.formatter");
  const [includePaths, setIncludePaths] = useSetting<string[]>("languages.php.includePaths");
  const [stubs, setStubs] = useSetting<string[]>("languages.php.stubs");
  const { list } = useDetected("php");
  const pathPhp = usePathPhp(!interpreter);
  // Default runs the `php` on PATH: the list is newest first, so it isn't necessarily `list[0]`.
  const selected = list.find((s) => s.path === (interpreter || pathPhp));
  const xdebug = useXdebug(selected);
  const [runTarget] = useSetting<string>("languages.php.runTarget");
  const [defaultTarget] = useSetting<string>("run.defaultTarget");
  const targets = useRunTargets();
  // PHP runs in this Docker or Compose target: its PHP is the project's, not this machine's.
  const targetId = runTarget === "local" ? "" : runTarget || defaultTarget || "";
  const containerTarget = targets.find((t) => t.id === targetId && inContainer(t)) ?? null;
  const container = useContainerPhp(containerTarget?.id ?? null);
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section stackFields>
        <FieldRow
          label="PHP language level"
          hint="The PHP version Intelephense checks the code against: newer syntax and functions are reported. Auto uses config.platform.php from composer.json, else the lowest version require.php allows."
        >
          <Select value={level} options={PHP_LEVEL_OPTIONS} onChange={setLevel} aria-label="PHP language level" />
        </FieldRow>
        <FieldRow
          label="Reformat with"
          hint="What Reformat Code and format on save run on PHP files. Auto uses PHP-CS-Fixer when the project has its configuration and vendor/bin/php-cs-fixer, else Laravel Pint when it has vendor/bin/pint and pint.json or the configuration file set below, else the language server."
        >
          <Select
            value={formatter}
            options={PHP_FORMATTER_OPTIONS}
            onChange={setFormatter}
            aria-label="Reformat with"
          />
        </FieldRow>
        <PageLink page="editor.colorScheme.php">
          <T>Configure PHP colors…</T>
        </PageLink>
        <Row
          label="Include paths"
          stacked
          hint="Folders outside the project whose classes and functions Intelephense indexes too, such as the platform a module extends. Absolute, or relative to the project."
        >
          <GlobListEditor
            value={includePaths ?? []}
            onChange={setIncludePaths}
            placeholder="/path/to/platform"
            emptyText="No include paths"
            itemLabel="Include path"
            aria-label="Include paths"
            browse={{ directory: true, title: "Choose Include Path" }}
          />
        </Row>
        <Row
          label="Additional stubs"
          stacked
          hint="Intelephense stub sets loaded on top of its defaults, such as wordpress. Each ext-* in require or require-dev of composer.json adds its own."
        >
          <GlobListEditor
            value={stubs ?? []}
            onChange={setStubs}
            placeholder="Stub name, e.g. wordpress"
            emptyText="No additional stubs"
            itemLabel="Stub"
            aria-label="Additional stubs"
          />
        </Row>
      </Section>
      <Section title="Composer" stackFields>
        <PathInput
          k="languages.php.composerJson"
          label="composer.json"
          placeholder="composer.json"
          hint="The composer.json used for the Composer install banner, Auto PHP language level, and Intelephense ext-* stubs. Empty finds composer.json automatically. Absolute, or relative to the project."
          title="Select composer.json"
          file
        />
      </Section>
      <Section title="PHPStan" stackFields>
        <PathInput
          k="languages.php.phpstanConfig"
          label="Configuration file"
          placeholder="phpstan.neon, phpstan.neon.dist or phpstan.dist.neon"
          hint="The configuration vendor/bin/phpstan checks saved files with. Empty uses phpstan.neon, phpstan.neon.dist or phpstan.dist.neon in the project root. Absolute, or relative to the project."
          title="Select PHPStan Configuration File"
          file
        />
      </Section>
      <Section title="Laravel Pint" stackFields>
        <PathInput
          k="languages.php.pintConfig"
          label="Configuration file"
          placeholder="pint.json"
          hint="The configuration vendor/bin/pint reformats PHP files with. Empty uses the pint.json next to the vendor folder. Absolute, or relative to the project."
          title="Select Laravel Pint Configuration File"
          file
        />
      </Section>
      <Section title="CLI Interpreter" stackFields>
        <RunTargetRow language="php" />
        <SdkRow
          k="languages.php.interpreter"
          label="PHP interpreter"
          kind="php"
          emptyLabel="Default"
          emptyDetail="php on PATH"
          browseTitle="Select PHP Interpreter"
          aria-label="PHP interpreter"
          hint="Runs PHP scripts, PHPUnit, Composer and artisan, and the PHP-based language servers (phpactor). Its folder is put first on PATH, so vendor/bin/phpunit and other #!/usr/bin/env php scripts use it too."
        />
        {containerTarget ? (
          <>
            <Row
              label="Version"
              hint="The PHP of the run target, which runs PHP scripts, PHPUnit, Composer, artisan, PHPStan, PHP-CS-Fixer and Laravel Pint. The interpreter above still runs the PHP-based language servers."
            >
              <span className={styles.alignedField}>
                {container.info
                  ? tx`${container.info.phpVersion}, run target ${containerTarget.name}`
                  : container.loading
                    ? tx`Starting the PHP of ${containerTarget.name}…`
                    : (container.error ?? "")}
                <IconButton
                  icon="refresh"
                  size="small"
                  title="Read the run target's PHP again"
                  disabled={container.loading}
                  onClick={container.refresh}
                />
              </span>
            </Row>
            {container.info && <Row label="Xdebug">{container.info.xdebug ?? <T>Not installed</T>}</Row>}
          </>
        ) : (
          <>
            {selected?.version && <Row label="Version">{selected.version}</Row>}
            {xdebug !== undefined && <Row label="Xdebug">{xdebug ?? <T>Not installed</T>}</Row>}
          </>
        )}
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// Ruby

export function RubyPage() {
  return (
    <div className={styles.page}>
      <Section>
        <SdkRow
          k="languages.ruby.interpreter"
          label="Ruby interpreter"
          kind="ruby"
          emptyLabel="Auto"
          emptyDetail=".ruby-version / mise / asdf, else ruby on PATH"
          browseTitle="Select Ruby Interpreter"
          aria-label="Ruby interpreter"
          hint="Runs the ruby, rake and rspec configurations and lists the standard library and gems under External Libraries. Installs from rbenv, rvm, chruby, mise and asdf are detected."
        />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rust

export function RustPage() {
  const [toolchain] = useSetting<string>("languages.rust.toolchain");
  const [checkOnSave, setCheckOnSave] = useSetting<boolean>("languages.rust.checkOnSave");
  const [checkOnTheFly, setCheckOnTheFly] = useSetting<boolean>("languages.rust.checkOnTheFly");
  const [checkCommand, setCheckCommand] = useSetting<string>("languages.rust.checkCommand");
  const [rustfmtArgs, setRustfmtArgs] = useSetting<string>("languages.rust.rustfmtArgs");
  const { list } = useDetected("rust");
  const selected = list.find((s) => s.path === toolchain);
  const argsId = useId();
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section title="Toolchain" stackFields>
        <SdkRow
          k="languages.rust.toolchain"
          label="Toolchain location"
          kind="rust"
          emptyLabel="Default"
          emptyDetail="rustup default / PATH"
          directory
          browseTitle="Select Toolchain bin Directory"
          aria-label="Toolchain location"
          hint="cargo run configurations and rust-analyzer use this toolchain (PATH, RUSTUP_TOOLCHAIN)."
        />
        <PathInput
          k="languages.rust.stdlib"
          label="Standard library"
          placeholder={selected?.extra ? tildify(selected.extra) : "Detected from the toolchain"}
          title="Select Standard Library Sources"
          hint="Sources of std for navigation and completion (RUST_SRC_PATH)."
        />
      </Section>
      <Section title="External Linters" stackFields>
        <FieldRow label="External tool">
          <Select
            value={checkCommand}
            options={[
              { value: "check", label: "Cargo Check" },
              { value: "clippy", label: "Clippy" },
            ]}
            onChange={setCheckCommand}
            aria-label="External tool"
          />
        </FieldRow>
        <Toggle
          label="Run external linter on save"
          checked={checkOnSave}
          onChange={setCheckOnSave}
          hint="rust-analyzer runs the tool after each save and reports its diagnostics."
        />
        <Toggle
          label="Run external linter on the fly"
          checked={checkOnSave && checkOnTheFly}
          disabled={!checkOnSave}
          onChange={setCheckOnTheFly}
          hint="Saves the files a moment after you stop typing in a Rust file, so the tool checks the code as you edit it."
        />
      </Section>
      <Section title="Rustfmt" stackFields>
        <FieldRow
          label="Additional arguments"
          htmlFor={argsId}
          hint="Passed to rustfmt when reformatting, e.g. --edition 2024"
        >
          <Input
            id={argsId}
            mono
            className={styles.pathInput}
            value={rustfmtArgs}
            onChange={(e) => setRustfmtArgs(e.target.value)}
          />
        </FieldRow>
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// Go

const AIR_MODE_OPTIONS: SelectOption<GoAirMode>[] = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always on" },
  { value: "off", label: "Always off" },
];

function AirPromptOption({ root, workspace }: { root: string; workspace: boolean }) {
  const { pageId, scope } = usePageContext();
  const form = useSettingsFormFor(pageId, scope);
  const key = airPromptKey(root);
  const prompt = form.useExternal(key, airPromptEnabled(key), async (enabled) => {
    setAirPromptEnabled(key, enabled);
    return enabled;
  });
  // In workspaces, only list members whose reminders have been muted.
  if (workspace && prompt.current) return null;
  return (
    <Toggle
      label="Ask to install Air when missing"
      checked={prompt.value}
      onChange={prompt.set}
      hint={workspace ? root : undefined}
    />
  );
}

export function GoPage() {
  const { scope } = usePageContext();
  const project = useProject((s) => s.project);
  const [airMode, setAirMode] = useSetting<GoAirMode>("languages.go.airMode");
  const [gofumpt, setGofumpt] = useSetting<boolean>("languages.go.gofumpt");
  const { list } = useDetected("go");
  const defaultGopath = list.find((s) => s.extra)?.extra;
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section title="GOROOT" stackFields>
        <SdkRow
          k="languages.go.goroot"
          label="GOROOT"
          kind="go"
          emptyLabel="Default"
          emptyDetail="go on PATH"
          directory
          browseTitle="Select GOROOT"
          aria-label="GOROOT"
          hint="Go SDK used by gopls and the go run / test configurations."
        />
      </Section>
      <Section title="GOPATH" stackFields>
        <PathInput
          k="languages.go.gopath"
          label="Project GOPATH"
          placeholder={defaultGopath ? tildify(defaultGopath) : "go env GOPATH"}
          title="Select GOPATH"
        />
      </Section>
      <Section title="Air hot reload" stackFields>
        <FieldRow
          label="Air mode"
          hint={
            airMode === "auto"
              ? "Air runs only when the Go module or project root contains .air.toml."
              : airMode === "off"
                ? "Air stays off even if you add .air.toml. Select Auto to resume detection."
                : "Air rebuilds and restarts the program when files change. Tests and debugging are unaffected."
          }
        >
          <Select value={airMode} options={AIR_MODE_OPTIONS} onChange={setAirMode} aria-label="Air mode" />
        </FieldRow>
        {airMode !== "off" && (
          <PathInput
            k="languages.go.airPath"
            label="Air executable"
            placeholder="Auto"
            title="Select Air Executable"
            file
          />
        )}
        {airMode === "always" && (
          <PathInput
            k="languages.go.airConfig"
            label="Configuration file"
            placeholder="Optional"
            title="Select Air Configuration File"
            hint="Relative paths start at the Go module directory. The IDE checks the module, then the project root, before using this file."
            file
          />
        )}
        {scope === "project" &&
          project &&
          [...new Set([project.root, ...(project.workspace?.projects ?? [])])].map((root) => (
            <AirPromptOption key={root} root={root} workspace={!!project.workspace} />
          ))}
      </Section>
      <Section title="Formatting" stackFields>
        <Toggle
          label="Format with gofumpt"
          checked={gofumpt}
          onChange={setGofumpt}
          hint="gopls applies gofumpt's stricter rules on top of gofmt when reformatting."
        />
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// Java

export const JAVA_LEVEL_OPTIONS: SelectOption[] = JAVA_LANGUAGE_LEVELS.map((level) =>
  level ? { value: level, label: level } : { value: "", label: "SDK default", detail: "from build / JDK" },
);

export function JavaPage() {
  const [shared, setShared] = useSetting<boolean>("languages.java.jdtlsShared");
  const { scope } = usePageContext();
  const workspace = useProject((s) => !!s.project?.workspace);
  const sharedDisabled = scope === "project" && workspace;
  const [vmArgs, setVmArgs] = useSetting<string>("languages.java.jdtlsVmArgs");
  const [languageLevel, setLanguageLevel] = useSetting<string>("languages.java.languageLevel");
  const [jdtlsJdk] = useSetting<string>("languages.java.jdtlsJdk");
  const jdtls = useJdtlsJdk(
    "Runs jdtls only; the project keeps its Project JDK. When empty, a suitable installed JDK is used first, otherwise Eclipse Temurin is downloaded automatically into a separate language-server folder. The jdtls executable itself is set in Language Servers.",
    jdtlsJdk ?? "",
  );
  const id = useId();
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section title="Project JDK" stackFields>
        <SdkRow
          k="languages.java.jdk"
          label="SDK"
          kind="jdk"
          emptyLabel="Auto"
          emptyDetail="per module, the JDK of its Java version"
          directory
          browseTitle="Select JDK Home Directory"
          aria-label="Project JDK"
          hint="Compiles and runs the project: Run/Debug and JAVA_HOME for Maven and Gradle; it also runs jdtls when new enough for it."
        />
        <FieldRow
          label="Language level"
          hint="Java source and bytecode compliance level when no build descriptor overrides it."
        >
          <Select
            value={languageLevel}
            options={JAVA_LEVEL_OPTIONS}
            onChange={setLanguageLevel}
            aria-label="Java language level"
          />
        </FieldRow>
      </Section>
      <Section title="Language Server" stackFields>
        <Toggle
          label="Share JDT LS across builds"
          checked={shared}
          onChange={setShared}
          disabled={sharedDisabled}
          hint={
            sharedDisabled
              ? "Shared JDT LS is available only in local ordinary project windows. Open a workspace member as a project to change this setting for it."
              : "Uses one JDT LS process for linked builds in each local ordinary project window. Other project windows use separate processes."
          }
        />
        <SdkRow
          k="languages.java.jdtlsJdk"
          label="JDK"
          kind="jdk"
          emptyLabel="Auto"
          emptyDetail="auto-managed; uses an installed JDK or downloads a runtime when needed"
          directory
          browseTitle="Select JDK Home Directory"
          aria-label="Language server JDK"
          hint={jdtls.hint}
          minJava={jdtls.minJava}
        />
        <FieldRow
          label="JVM options"
          htmlFor={id}
          hint="Passed to the JVM running jdtls (java.jdt.ls.vmargs), e.g. -Xmx4g. jdtls runs with -XX:+UseG1GC -XX:G1PeriodicGCInterval=60000 -XX:MinHeapFreeRatio=10 -XX:MaxHeapFreeRatio=30 -Xmx2G -Xms100m by default; an option set here replaces the default for the same setting, and another collector (e.g. -XX:+UseZGC) replaces the default collector options. A Lombok agent is added automatically: the one installed in Language Servers, else, when the project uses Lombok (its build, an inherited parent POM or Gradle build, or its sources' imports), the newest from the Maven / Gradle caches."
        >
          <Input
            id={id}
            mono
            className={styles.pathInput}
            value={vmArgs}
            placeholder="-Xmx4g"
            onChange={(e) => setVmArgs(e.target.value)}
          />
        </FieldRow>
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// Build Tools › Gradle / Maven

export function SbtPage() {
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section stackFields>
        <PathInput
          k="languages.sbt.home"
          label="sbt home"
          placeholder="Auto (sbt script of the build, else sbt on PATH)"
          title="Select sbt Home Directory"
          hint="The sbt installation, or its sbt script, used for Reload, builds and run configurations. Empty uses the build's own sbt script, else sbt on PATH."
        />
      </Section>
    </FormGroup>
  );
}

export function GradlePage() {
  const [distribution, setDistribution] = useSetting<string>("languages.java.gradle.distribution");
  const [runUsing, setRunUsing] = useSetting<string>("languages.java.gradle.runUsing");
  const local = distribution === "local";
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section stackFields>
        <PathInput
          k="languages.java.gradle.userHome"
          label="Gradle user home"
          placeholder="~/.gradle"
          title="Select Gradle User Home Directory"
          hint="Sets GRADLE_USER_HOME. Empty uses Gradle's default."
        />
      </Section>
      <Section title="Build and Run" stackFields>
        <FieldRow
          label="Build and run using"
          hint="Gradle runs a main class as a JavaExec task on its source set's runtime classpath (Gradle's resource processing included). OpenIDEA launches it on the Java language server's classpath."
        >
          <Select
            value={runUsing || "gradle"}
            onChange={setRunUsing}
            aria-label="Build and run using"
            options={[
              { value: "gradle", label: "Gradle" },
              { value: "ide", label: "OpenIDEA" },
            ]}
          />
        </FieldRow>
      </Section>
      <Section title="Gradle runtime" stackFields>
        <Row
          label="Distribution"
          hint={
            local
              ? "Uses bin/gradle (bin/gradle.bat on Windows) instead of the wrapper or pinned toolchain."
              : "Uses the Gradle wrapper when present, otherwise the project-pinned mise/asdf Gradle, then Gradle on PATH."
          }
        >
          <div className={local ? styles.localDistribution : styles.alignedField}>
            <Select
              value={distribution}
              onChange={setDistribution}
              aria-label="Distribution"
              options={[
                { value: "wrapper", label: "Gradle wrapper" },
                { value: "local", label: "Local installation" },
              ]}
            />
            {local && (
              <PathField
                k="languages.java.gradle.home"
                aria-label="Gradle home"
                placeholder="Gradle installation directory"
                title="Select Gradle Home Directory"
              />
            )}
          </div>
        </Row>
        <SdkRow
          k="languages.java.gradle.jvm"
          label="Gradle JVM"
          kind="jdk"
          emptyLabel="Project JDK"
          directory
          browseTitle="Select JDK Home Directory"
          aria-label="Gradle JVM"
          hint="JDK used for Gradle sync, tasks, run configurations and tests. An explicit JAVA_HOME in a run configuration takes precedence."
        />
      </Section>
    </FormGroup>
  );
}

export function MavenPage() {
  const { scope } = usePageContext();
  const [autoDiscover, setAutoDiscover] = useSetting<boolean>("languages.java.maven.autoDiscover");
  const [delegateBuild, setDelegateBuild] = useSetting<boolean>("languages.java.maven.delegateBuild");
  const [runTestsUsing, setRunTestsUsing] = useSetting<string>("languages.java.maven.runTestsUsing");
  const [daemon, setDaemon] = useSetting<boolean>("languages.java.maven.daemon");
  const [downloadSources, setDownloadSources] = useSetting<boolean>("languages.java.maven.downloadSources");
  const [updateSnapshots, setUpdateSnapshots] = useSetting<boolean>("languages.java.maven.updateSnapshots");
  const [threads, setThreads] = useSetting<string>("languages.java.maven.threads");
  const threadsInvalid = !!threads?.trim() && !isMavenThreadCount(threads);
  const [activeProfiles, setActiveProfiles] = useSetting<string>("languages.java.maven.activeProfiles");
  const id = useId();
  return (
    <FormGroup className={styles.toolchainSettings}>
      <Section stackFields>
        <Toggle
          label="Always update snapshots"
          checked={updateSnapshots}
          onChange={setUpdateSnapshots}
          hint="Checks remote repositories for newer SNAPSHOT dependencies on every sync, build and run (-U)."
        />
        <Row
          label="Thread count"
          htmlFor={id}
          hint={
            threadsInvalid ? (
              <span className={styles.error} role="alert">
                <T>
                  Not a thread count Maven accepts, so builds run serially. Use a number (4) or a core multiplier (2C,
                  2.5C).
                </T>
              </span>
            ) : (
              "Passed as -T to Maven builds and run configurations: a thread count (4) or a core multiplier (2C, 2.5C) for parallel builds of multi-module projects. Empty runs Maven serially."
            )
          }
        >
          <Input
            id={id}
            mono
            invalid={threadsInvalid}
            className={styles.mavenThreads}
            value={threads}
            placeholder="4, 2C"
            onChange={(e) => setThreads(e.target.value.trim())}
            aria-label="Thread count"
          />
        </Row>
      </Section>
      <Section title="Environment" stackFields>
        <MavenSettingsFields />
        <PathInput
          k="languages.java.maven.toolchains"
          label="Toolchains file"
          placeholder="~/.m2/toolchains.xml"
          title="Select Maven toolchains.xml"
          file
          hint="Passed as -t; selects the JDKs Maven compiles with."
        />
      </Section>
      <Section title="Importing" stackFields>
        {scope === "project" && (
          <Toggle
            label="Discover Maven projects automatically"
            checked={autoDiscover}
            onChange={setAutoDiscover}
            hint="When off, Maven loads only projects you add and their modules."
          />
        )}
        <Toggle
          label="Automatically download sources"
          checked={downloadSources}
          onChange={setDownloadSources}
          hint="The Java language server downloads the sources of all dependencies when it imports the project. When off, a library class opens decompiled and its Download Sources banner fetches the sources of that library only."
        />
      </Section>
      <Section title="Runner" stackFields>
        <Toggle
          label="Delegate IDE build/run actions to Maven"
          checked={delegateBuild}
          onChange={setDelegateBuild}
          hint="Run and Debug build Maven modules with Maven (the project's javac) instead of the Java language server. Editor problems still come from the language server."
        />
        <FieldRow
          label="Run tests using"
          hint="OpenIDEA runs a JUnit 4 or JUnit 5 test from the gutter on the Java language server's test classpath, without starting Maven, with the POM's Surefire configuration (argLine, system properties, environment variables, working directory). Maven runs it through Surefire, with filtered test resources."
        >
          <Select
            value={runTestsUsing || "ide"}
            onChange={setRunTestsUsing}
            aria-label="Run tests using"
            options={[
              { value: "ide", label: "OpenIDEA" },
              { value: "maven", label: "Maven" },
            ]}
          />
        </FieldRow>
        <SdkRow
          k="languages.java.maven.runnerJre"
          label="JRE"
          kind="jdk"
          emptyLabel="Use Project JDK"
          directory
          browseTitle="Select JDK Home Directory"
          aria-label="JRE"
          hint="JDK used for Maven sync, builds, goals and tests. An explicit JAVA_HOME in a run configuration takes precedence."
        />
        <FieldRow
          label="Active profiles"
          htmlFor={`${id}-profiles`}
          hint="Comma-separated profiles (-P), combined with Maven tool window choices; !id excludes a profile. A run configuration’s own -P replaces these profiles."
        >
          <Input
            id={`${id}-profiles`}
            mono
            className={styles.pathInput}
            value={activeProfiles}
            placeholder="dev,integration"
            onChange={(e) => setActiveProfiles(e.target.value)}
            aria-label="Active profiles"
          />
        </FieldRow>
      </Section>
      <Section stackFields>
        <Toggle
          label="Use Maven Daemon (mvnd)"
          checked={daemon}
          onChange={setDaemon}
          hint="Builds, sync and Maven run configurations run through mvnd for speed. It embeds its own Maven (the home and mvnw are bypassed), needs Java 17+ and builds in parallel by default. Falls back to mvn when mvnd is missing or the JDK is too old."
        />
        <PathInput
          k="languages.java.maven.mvndHome"
          label="Maven Daemon home path"
          placeholder="MVND_HOME, else auto-detected"
          title="Select Maven Daemon Home Directory"
          hint="The mvnd home (or its executable). Empty = $MVND_HOME, else mvnd on PATH."
        />
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// TypeScript

const LOG_LEVELS: SelectOption[] = [
  { value: "off", label: "Off" },
  { value: "terse", label: "Terse" },
  { value: "normal", label: "Normal" },
  { value: "requestTime", label: "Request time" },
  { value: "verbose", label: "Verbose" },
];

export function TypeScriptPage() {
  const [version, setVersion] = useSetting<string>("languages.typescript.version");
  const [memory, setMemory] = useSetting<number>("languages.typescript.tsserverMaxMemory");
  const [log, setLog] = useSetting<string>("languages.typescript.tsserverLog");
  const { list } = useDetected("typeScript");
  const workspace = list.find((s) => s.source === "workspace");
  const options = useMemo<SelectOption[]>(() => {
    const out: SelectOption[] = [
      {
        value: "auto",
        label: "Auto",
        detail: workspace
          ? tx`uses ${workspace.name} in trusted projects, else bundled`
          : "uses node_modules/typescript in trusted projects, else bundled",
      },
      { value: "bundled", label: "Bundled", detail: "the language server's own TypeScript" },
      {
        value: "workspace",
        label: workspace ? workspace.name : "node_modules/typescript",
        detail: workspace ? tildify(workspace.path) : "not installed in this project",
      },
    ];
    return out;
  }, [workspace]);
  const memoryOptions = useMemo<SelectOption[]>(
    () => [
      { value: "0", label: "Auto", detail: "8192 MB in Vue hybrid mode, else the server default" },
      { value: "4096", label: "4096 MB" },
      { value: "6144", label: "6144 MB" },
      { value: "8192", label: "8192 MB" },
      { value: "12288", label: "12288 MB" },
      { value: "16384", label: "16384 MB" },
    ],
    [],
  );
  return (
    <div className={styles.page}>
      <Section>
        <Row
          label="TypeScript"
          hint="Version used by vtsls / typescript-language-server (typescript.tsdk, tsserver.path)."
        >
          <SdkField
            kind="typeScript"
            value={version || "auto"}
            onChange={setVersion}
            extra={options}
            exclude={workspace ? [workspace.path] : []}
            directory
            browseTitle="Select TypeScript lib Directory"
            aria-label="TypeScript version"
          />
        </Row>
        <Row
          label="tsserver memory limit"
          hint="Heap limit of the TypeScript server (typescript.tsserver.maxTsServerMemory, in MB). Auto raises it for Vue projects, whose single program holds every .vue file's virtual TypeScript."
        >
          <Select
            value={String(memory ?? 0)}
            options={memoryOptions}
            onChange={(v) => setMemory(Number(v))}
            aria-label="tsserver memory limit"
          />
        </Row>
        <Row
          label="tsserver log"
          hint="tsserver's log (typescript.tsserver.log), opened by TypeScript: Open TS Server Log. Changing it restarts vtsls; Off stops writing it."
        >
          <Select value={log ?? "off"} options={LOG_LEVELS} onChange={setLog} aria-label="tsserver log" />
        </Row>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Flutter

const FLUTTER_SDK_HINT =
  "The Flutter SDK used by the Dart language server, debugger, run configurations, pub commands, the device list and Build. Empty uses flutter and dart on PATH.";

/** `flutter --version --machine` of the chosen SDK (or the one on PATH), or why there is none. */
function FlutterSdkStatus({ sdk }: { sdk: string }) {
  const [state, setState] = useState<{ sdk: string; version: FlutterVersion | null } | null>(null);
  useEffect(() => {
    let live = true;
    call(commands.sdkFlutterAt(sdk))
      .then((version) => live && setState({ sdk, version }))
      .catch(() => live && setState({ sdk, version: null }));
    return () => {
      live = false;
    };
  }, [sdk]);
  if (state?.sdk !== sdk) return <div>{tx("Checking the Flutter SDK…")}</div>;
  const { version } = state;
  const root = tildify(version?.root ?? "");
  if (!version)
    return (
      <div className={styles.error} role="alert">
        {sdk ? tx("Not a Flutter SDK: this folder has no bin/flutter.") : tx("flutter was not found on PATH.")}
      </div>
    );
  if (!version.frameworkVersion)
    return (
      <div className={styles.error} role="alert">
        {tx`flutter --version did not answer in ${root}.`}
      </div>
    );
  const { frameworkVersion: framework, channel, dartSdkVersion: dart } = version;
  const parts = [tx`Flutter ${framework}`, channel && tx`channel ${channel}`, dart && tx`Dart ${dart}`, root];
  return <div>{parts.filter(Boolean).join(" · ")}</div>;
}

export function FlutterPage() {
  const [sdk, setSdk] = useSetting<string>("languages.flutter.sdk");
  return (
    <div className={styles.page}>
      <Section>
        <Row
          label="Flutter SDK path"
          hint={
            <>
              <FlutterSdkStatus sdk={sdk ?? ""} />
              <T>{FLUTTER_SDK_HINT}</T>
            </>
          }
        >
          <SdkField
            kind="flutter"
            value={sdk ?? ""}
            onChange={setSdk}
            emptyLabel="Auto"
            emptyDetail="flutter on PATH"
            directory
            browseTitle="Select Flutter SDK Directory"
            aria-label="Flutter SDK path"
          />
        </Row>
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Unity

export function UnityPage() {
  const [refreshOnSave, setRefreshOnSave] = useSetting<boolean>("languages.unity.refreshOnSave");
  return (
    <FormGroup>
      <Section>
        <Toggle
          label="Refresh Unity assets after saving a file"
          checked={refreshOnSave}
          onChange={setRefreshOnSave}
          hint="The connected Unity Editor imports changes under Assets and Packages and compiles, unless Auto Refresh is off in its preferences."
        />
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// Zig

export function ZigPage() {
  return (
    <div className={styles.page}>
      <Section>
        <SdkRow
          k="languages.zig.zig"
          label="Zig toolchain"
          kind="zig"
          emptyLabel="Auto"
          emptyDetail="zig on PATH"
          directory
          browseTitle="Select Zig Directory"
          aria-label="Zig toolchain"
          hint="Zig whose standard library and build.zig.zon packages appear under External Libraries. ZLS must match this Zig version. PATH, Homebrew, zvm and mise / asdf installs are detected."
        />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Swift

export function SwiftPage() {
  return (
    <div className={styles.page}>
      <Section>
        <SdkRow
          k="languages.swift.xcode"
          label="Xcode"
          kind="xcode"
          emptyLabel="Default"
          emptyDetail="xcode-select"
          directory
          browseTitle="Select Xcode"
          aria-label="Xcode"
          hint="Xcode whose tools this project uses: sourcekit-lsp, xcodebuild, simctl, lldb-dap and terminals get it as DEVELOPER_DIR. Changing it restarts sourcekit-lsp."
        />
      </Section>
    </div>
  );
}
