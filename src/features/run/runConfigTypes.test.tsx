import { useBuildModel } from "@/platform/buildModel";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { RunConfig } from "@/platform/ipc";
import {
  provideNotificationService,
  provideToolWindowService,
  registerRunConfigType,
  registerToolWindow,
  runConfigTypes,
  type RunConfigTypeContribution,
  type ToolWindowService,
} from "@/workbench/contributions";
import { typeRows } from "./AddConfigPopup";
import { runBeforeLaunch } from "./beforeLaunch";
import { buildRows } from "./ConfigChooser";
import { ConfigForm, memberRows } from "./ConfigForm";
import { compoundChildren, compoundCycle, formatEnv, parseEnv, parsePastedEnv, validateConfig } from "./configs";
import { contextConfig } from "./context";
import { EditConfigsOverlay, moveConfig, treeRows } from "./EditConfigsDialog";
import { EnvDialog, pasteRows, rowsText } from "@/ui/EnvDialog";
import {
  CURRENT_FILE,
  prepareLaunch,
  resetRuns,
  selectConfig,
  sessionsOf,
  setBeforeLaunchRunner,
  startCompound,
  startRun,
  useRun,
} from "./store";
import {
  BUILTIN_TYPES,
  blankTemplate,
  formParams,
  missingParams,
  newConfigOfType,
  registerBuiltinTypes,
  typeFor,
  withParams,
} from "./types";

vi.mock("./dialogs", () => ({
  confirmRerun: vi.fn(async () => true),
  confirmTerminate: vi.fn(),
  promptValue: vi.fn(),
  RunDialogsOverlay: () => null,
}));

const cfg = (id: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "x",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

let disposeTypes: () => void;
const notify = vi.fn();
const show = vi.fn();

beforeEach(() => {
  resetRuns();
  disposeTypes = registerBuiltinTypes();
  notify.mockClear();
  show.mockClear();
  provideToolWindowService({ show, isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify });
});

afterEach(() => disposeTypes());

it.each([undefined, false])(
  "respects the launch origin when a configuration requests focus (%s)",
  async (showOption) => {
    await startRun(cfg("focused", { focusToolWindow: true }), undefined, undefined, { show: showOption });
    if (showOption === false) expect(show).not.toHaveBeenCalled();
    else expect(show).toHaveBeenCalledWith("run", true);
  },
);

describe("configuration types", () => {
  it("runs a new Shell Script or npm configuration in a terminal, other new types in the plain console", () => {
    expect(newConfigOfType(typeFor("shell")!, []).emulateTerminal).toBe(true);
    expect(newConfigOfType(typeFor("npm")!, []).emulateTerminal).toBe(true);
    expect(newConfigOfType(typeFor("jar-application")!, []).emulateTerminal).toBeUndefined();
    // A template that turned it off still wins.
    const template = { ...newConfigOfType(typeFor("shell")!, []), emulateTerminal: false };
    expect(newConfigOfType(typeFor("shell")!, [], template).emulateTerminal).toBe(false);
    const npmTemplate = { ...newConfigOfType(typeFor("npm")!, []), emulateTerminal: false };
    expect(newConfigOfType(typeFor("npm")!, [], npmTemplate).emulateTerminal).toBe(false);
  });

  it("shows the JAR fields, validates the path and edits shared working directory and environment", () => {
    const type = typeFor("jar-application")!;
    const config = newConfigOfType(type, []);
    expect(missingParams(config)).toEqual({ jarPath: "Path to JAR is required" });
    const edited = withParams(config, { jarPath: "app.jar", vmOptions: "-Xmx1g", programArgs: "hello" });
    const change = vi.fn();
    render(
      <ConfigForm
        config={{ ...edited, cwd: "server", env: { MODE: "test" } }}
        all={[]}
        type={type}
        errors={{}}
        onChange={change}
        modifyRequest={0}
      />,
    );
    expect(screen.getByLabelText("Path to JAR")).toHaveValue("app.jar");
    expect(screen.getByLabelText("VM options")).toHaveValue("-Xmx1g");
    expect(screen.getByLabelText("Program arguments")).toHaveValue("hello");
    expect(screen.getByLabelText("Working directory")).toHaveValue("server");
    expect(screen.getByLabelText("Environment variables")).toHaveValue("MODE=test");
    fireEvent.change(screen.getByLabelText("Path to JAR"), { target: { value: "new.jar" } });
    expect(change.mock.calls.at(-1)?.[0]).toMatchObject({ args: ["-Xmx1g", "-jar", "new.jar", "hello"] });
  });

  it("inserts a path macro at the caret of the working directory (#4755)", () => {
    const type = typeFor("jar-application")!;
    const config = withParams(newConfigOfType(type, []), { jarPath: "app.jar" });
    const change = vi.fn();
    render(
      <ConfigForm
        config={{ ...config, cwd: "/web" }}
        all={[]}
        type={type}
        errors={{}}
        onChange={change}
        modifyRequest={0}
      />,
    );
    const field = screen.getByLabelText<HTMLInputElement>("Working directory");
    field.setSelectionRange(0, 0);
    fireEvent.click(screen.getByRole("button", { name: "Insert Macro…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /\$PROJECT_DIR\$/ }));
    expect(change.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: "$PROJECT_DIR$/web" });

    fireEvent.click(screen.getByRole("button", { name: "Insert Macro…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /\$ModuleFileDir\$/ }));
    expect(change.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: "$ModuleFileDir$/web" });
  });

  it("runs an Application with the chosen JRE and the classpath of the chosen module", () => {
    const type = typeFor("application")!;
    const base = withParams(newConfigOfType(type, []), { ...newConfigOfType(type, []).params, mainClass: "a.Main" });
    expect(base.command).toBe("java");
    expect(base.module).toBeUndefined();

    const chosen = withParams(base, { ...base.params, jre: "/jdks/temurin-8", module: "server" });
    expect(chosen.command).toBe("/jdks/temurin-8/bin/java");
    expect(chosen.module).toBe("server");
    // The project root is a module too.
    expect(withParams(chosen, { ...chosen.params, module: "." }).module).toBe("");
    // Back to the defaults: the module's JDK, and the module found again for another main class.
    const auto = withParams(chosen, { ...chosen.params, jre: "", module: "", mainClass: "b.Main" });
    expect(auto.command).toBe("java");
    expect(auto.module).toBeUndefined();

    // A configuration saved with its module shows it in the form.
    const saved = cfg("saved", {
      kind: "application",
      command: "java",
      args: ["-cp", "${classpath}", "a.Main"],
      module: "",
    });
    expect(formParams(saved)).toMatchObject({ mainClass: "a.Main", module: "." });
  });

  it("shows build module names as written in Chinese", async () => {
    const { _resetI18nForTests, setLocale, tx } = await import("@/platform/i18n");
    await setLocale("zh");
    useProject.setState({ project: { root: "/p" } as never });
    useBuildPresentation.setState({ modules: new Map([["dev", "maven"]]) });
    try {
      // Precondition: the zh catalog translates the word, so a translated label would differ.
      expect(tx("dev")).not.toBe("dev");
      const type = typeFor("application")!;
      const form = (module: string) =>
        render(
          <ConfigForm
            config={withParams(newConfigOfType(type, []), { mainClass: "a.Main", module })}
            all={[]}
            type={type}
            errors={{}}
            onChange={vi.fn()}
            modifyRequest={0}
          />,
        );
      // A saved module the build no longer has.
      const { unmount } = form("test");
      expect(screen.getByRole("button", { name: tx("Use classpath of module") })).toHaveTextContent(/^test$/);
      unmount();
      // The build's modules, loaded when the form opens.
      form("");
      fireEvent.click(screen.getByRole("button", { name: tx("Use classpath of module") }));
      expect(await screen.findByRole("option", { name: "dev" })).toBeInTheDocument();
    } finally {
      useProject.setState({ project: null });
      useBuildPresentation.setState({ modules: new Map() });
      _resetI18nForTests();
    }
  });

  it("sets the before launch build policy of a Java configuration", async () => {
    const type = typeFor("application")!;
    const config = withParams(newConfigOfType(type, []), {
      ...newConfigOfType(type, []).params,
      mainClass: "a.Main",
    });
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    fireEvent.click(await screen.findByText("Build"));
    expect(screen.getByRole("button", { name: "Build" }).textContent).toContain("Automatic");
    fireEvent.click(screen.getByRole("button", { name: "Build" }));
    fireEvent.click(await screen.findByRole("option", { name: "Rebuild" }));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ buildPolicy: "rebuild" }));
  });

  it("labels a checkbox field once, on the checkbox", () => {
    const type = typeFor("celery")!;
    const config = newConfigOfType(type, []);
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    expect(screen.getAllByText("Run Beat scheduler")).toHaveLength(1);
    fireEvent.click(screen.getByRole("checkbox", { name: "Run Beat scheduler" }));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ args: expect.arrayContaining(["-B"]) }));
  });

  it.each(["spring-boot", "tomcat"])("edits shared update policies in the %s form", async (kind) => {
    const type = typeFor(kind)!;
    const original = newConfigOfType(type, []);
    const config =
      kind === "spring-boot"
        ? withParams(original, { ...original.params, mainClass: "a.Main" })
        : withParams(original, { ...original.params, deploymentMode: "artifact", artifact: "web" });
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    expect(screen.getByRole("button", { name: "On 'Update' action" }).textContent).toContain("Show chooser");
    expect(screen.getByRole("button", { name: "On frame deactivation" }).textContent).toContain("Do nothing");
    fireEvent.click(screen.getByRole("button", { name: "On frame deactivation" }));
    fireEvent.click(await screen.findByRole("option", { name: "Update resources" }));
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ onDeactivation: "resources" }) }),
    );
  });

  it("are contributed through the registry", () => {
    expect(runConfigTypes().map((t) => t.id)).toEqual(expect.arrayContaining(BUILTIN_TYPES.map((t) => t.id)));
  });

  it.each([
    ["maven", "mvn.cmd", ["clean", "test"]],
    ["maven", "MVN.CMD", ["verify"]],
    ["maven", "mvn.bat", ["test"]],
    ["maven", "/opt/maven/bin/mvn", ["package"]],
    ["maven", String.raw`C:\tools\maven\bin\mvn.cmd`, ["test", "-Dname=two words"]],
    ["maven", "mvnw.cmd", ["test"]],
    ["gradle", "gradle.bat", ["build"]],
    ["gradle", "gradle.cmd", ["test"]],
    ["gradle", "gradlew.bat", ["test"]],
    ["pytest", "pytest.exe", ["tests/test_app.py", "-q"]],
    ["pytest", String.raw`C:\project\.venv\Scripts\PYTEST.EXE`, ["-q"]],
    ["pytest", "PYTHON.EXE", ["-m", "pytest", "tests"]],
    ["ruby", String.raw`C:\Ruby33\bin\ruby.exe`, ["-Ilib", "bin/app", "--port", "3000"]],
    ["rake", "bundle", ["exec", "rake", "--trace", "db:migrate"]],
    ["rspec", "/home/me/.rbenv/versions/3.3.1/bin/rspec", ["--fail-fast", "spec/a_spec.rb:12"]],
    ["rspec", "bundle", ["exec", "rspec", "--format", "documentation", "--fail-fast", "spec/foo_spec.rb"]],
    ["ruby", "ruby", ["-I", "lib", "-w", "bin/app", "--port", "3000"]],
    ["rake", "bundle", ["exec", "rake", "-f", "lib/tasks.rake", "--trace", "db:migrate"]],
    ["npm", String.raw`C:\Program Files\nodejs\NPM.CMD`, ["run", "test", "--", "two words"]],
    ["npm", "pnpm.COM", ["test"]],
    ["application", String.raw`C:\jdk\bin\JAVA.EXE`, ["-cp", "lib/*", "a.Main"]],
    ["spring-boot", "java.cmd", ["-cp", "lib/*", "a.App"]],
    ["godot", "GODOT.EXE", ["--path", ".", "res://a.tscn"]],
  ])("opens %s launcher %s in its form and preserves the command line", (kind, command, args) => {
    const original = cfg("windows", { kind, command, args, cwd: "C:/project" });
    const params = formParams(original);
    expect(params).not.toBeNull();
    expect(withParams(original, params!)).toMatchObject({ command, args, cwd: original.cwd });
    if (kind === "maven" || kind === "gradle") {
      expect(params!.wrapper === "true").toBe(/^(mvnw|gradlew)/.test(command));
      expect(withParams(original, { ...params!, tasks: "clean" })).toMatchObject({ command, args: ["clean"] });
    }
  });

  it("switches launchers when the wrapper or package manager selection changes", () => {
    const maven = cfg("m", { kind: "maven", command: "mvnw.cmd", args: ["test"] });
    expect(withParams(maven, { ...formParams(maven)!, wrapper: "false" }).command).toBe("mvn");
    const npm = cfg("n", { kind: "npm", command: "NPM.CMD", args: ["test"] });
    expect(formParams(npm)!.packageManager).toBe("npm");
    expect(withParams(npm, { ...formParams(npm)!, packageManager: "pnpm" }).command).toBe("pnpm");
  });

  it.each(["mvn.cmd.sh", "other.exe", "/bin/MVN"])("does not accept unrelated Maven commands: %s", (command) => {
    expect(formParams(cfg("m", { kind: "maven", command, args: ["test"] }))).toBeNull();
  });

  it("old run.toml entries edit as a Shell Script command line", () => {
    const old = cfg("user:server", { command: "cargo", args: ["run", "--bin", "my app"] });
    const params = formParams(old)!;
    expect(params).toEqual({ mode: "command", command: "cargo", args: "run --bin 'my app'" });
    expect(withParams(old, params)).toMatchObject({ command: "cargo", args: ["run", "--bin", "my app"] });
  });

  it("Godot runs the main scene or a chosen one, and reads detected configurations back", () => {
    const godot = typeFor("godot")!;
    expect(godot.debugAdapter).toBe("godot");
    const c = cfg("g", { kind: "godot" });
    expect(withParams(c, { projectDir: "game", scene: "", arguments: "" })).toMatchObject({
      command: "godot",
      args: ["--path", "."],
      cwd: "game",
    });
    expect(withParams(c, { scene: "res://one.tscn", arguments: "--debug-collisions" })).toMatchObject({
      args: ["--path", ".", "res://one.tscn", "--debug-collisions"],
      cwd: null,
    });
    const detected = cfg("godot:project", {
      kind: "godot",
      command: "/Apps/Godot.app/Contents/MacOS/Godot",
      args: ["--path", "."],
    });
    expect(godot.paramsFrom!(detected)).toEqual({
      projectDir: "",
      scene: "",
      arguments: "",
      executable: detected.command,
    });
    const scene = { ...detected, cwd: "demo", args: ["--path", ".", "res://a.tscn", "--verbose"] };
    expect(godot.paramsFrom!(scene)).toEqual({
      projectDir: "demo",
      scene: "res://a.tscn",
      arguments: "--verbose",
      executable: detected.command,
    });
    expect(godot.paramsFrom!(cfg("x", { command: "cargo" }))).toBeNull();
  });

  it("ruby types default to Bundler for rake and rspec and mark rspec as tests", () => {
    expect(newConfigOfType(typeFor("rake")!, [])).toMatchObject({ command: "bundle", args: ["exec", "rake"] });
    const ruby = newConfigOfType(typeFor("ruby")!, []);
    expect(ruby).toMatchObject({ command: "ruby", args: [] });
    expect(formParams(ruby)).toEqual({ command: "", bundler: "", rubyArgs: "", script: "", scriptArgs: "" });
    const rspec = newConfigOfType(typeFor("rspec")!, []);
    expect(rspec).toMatchObject({ command: "bundle", args: ["exec", "rspec"], isTest: true });
    expect(withParams(rspec, { bundler: "", target: "spec/a_spec.rb", options: "-fd" })).toMatchObject({
      command: "rspec",
      args: ["-fd", "spec/a_spec.rb"],
      isTest: true,
    });
    expect(formParams(cfg("r", { kind: "ruby", command: "ruby", args: ["app.rb", "-v"] }))).toEqual({
      command: "",
      bundler: "",
      rubyArgs: "",
      script: "app.rb",
      scriptArgs: "-v",
    });
  });

  it("ticking Bundler swaps the interpreter launcher for its bundle sibling, and back", () => {
    const abs = "/v/ruby/bin/ruby";
    const run = cfg("r", { kind: "ruby", command: abs, args: ["-Ilib", "test/a_test.rb"] });
    expect(withParams(run, { ...formParams(run)!, bundler: "true" })).toMatchObject({
      command: "/v/ruby/bin/bundle",
      args: ["exec", "ruby", "-Ilib", "test/a_test.rb"],
    });
    const bundled = cfg("r", { kind: "ruby", command: "/v/ruby/bin/bundle", args: ["exec", "ruby", "a.rb"] });
    expect(withParams(bundled, { ...formParams(bundled)!, bundler: "" })).toMatchObject({
      command: "/v/ruby/bin/ruby",
      args: ["a.rb"],
    });
    // A launcher of the user's own (binstub, spring) is kept.
    expect(withParams(run, { ...formParams(run)!, bundler: "true", command: "bin/spring" })).toMatchObject({
      command: "bin/spring",
    });
  });

  it("ruby types keep option values with their options and the argument order as written", () => {
    const ruby = (args: string[]) => formParams(cfg("r", { kind: "ruby", command: "ruby", args }));
    expect(ruby(["-I", "lib", "-w", "bin/app", "--port", "3000"])).toEqual({
      command: "",
      bundler: "",
      rubyArgs: "-I lib -w",
      script: "bin/app",
      scriptArgs: "--port 3000",
    });
    expect(ruby(["-W0", "--", "-weird.rb", "x"])).toMatchObject({
      rubyArgs: "-W0 --",
      script: "-weird.rb",
      scriptArgs: "x",
    });
    expect(ruby(["-e", "puts 1"])).toBeNull();
    expect(ruby(["-v"])).toBeNull();

    const rspec = (args: string[]) =>
      formParams(cfg("s", { kind: "rspec", command: "bundle", args: ["exec", "rspec", ...args] }));
    expect(rspec(["--format", "documentation", "--fail-fast", "spec/foo_spec.rb"])).toEqual({
      command: "",
      bundler: "true",
      options: "--format documentation --fail-fast",
      target: "spec/foo_spec.rb",
    });
    expect(rspec(["--tag", "~slow", "-fd", "spec/a_spec.rb:12", "spec/b_spec.rb"])).toMatchObject({
      options: "--tag ~slow -fd",
      target: "spec/a_spec.rb:12 spec/b_spec.rb",
    });
    expect(rspec(["--format", "documentation"])).toMatchObject({ options: "--format documentation", target: "" });
    expect(rspec(["--new-option", "value", "spec"])).toMatchObject({ options: "--new-option value", target: "spec" });
    expect(rspec([])).toMatchObject({ options: "", target: "" });

    const rake = (args: string[]) =>
      formParams(cfg("k", { kind: "rake", command: "bundle", args: ["exec", "rake", ...args] }));
    expect(rake(["-f", "lib/tasks.rake", "--trace", "db:migrate"])).toEqual({
      command: "",
      bundler: "true",
      options: "-f lib/tasks.rake --trace",
      task: "db:migrate",
    });
    expect(rake(["--trace", "test", "TEST=test/a_test.rb"])).toMatchObject({
      options: "--trace",
      task: "test TEST=test/a_test.rb",
    });
    expect(rake(["-T"])).toMatchObject({ options: "-T", task: "" });
  });

  it("Python runs a script or module and round-trips detected command lines", () => {
    const python = typeFor("python")!;
    expect(newConfigOfType(python, [])).toMatchObject({
      kind: "python",
      command: "python3",
      args: [],
      isTest: false,
      debugAdapter: "debugpy",
    });
    expect(missingParams(newConfigOfType(python, []), python)).toHaveProperty("script");
    expect(
      python.commandLine({ mode: "module", module: " uvicorn ", script: "ignored.py", args: "app:app --reload" }),
    ).toEqual({ command: "python3", args: ["-m", "uvicorn", "app:app", "--reload"] });

    const lines: Array<{ command: string; args: string[]; params: Record<string, string> }> = [
      {
        command: ".venv/bin/python",
        args: ["-u", "src/my app.py", "--port", "8000"],
        params: { mode: "script", script: "src/my app.py", runnerArgs: "-u", args: "--port 8000" },
      },
      {
        command: "uv",
        args: ["run", "python", "manage.py", "runserver"],
        params: { mode: "script", script: "manage.py", runnerArgs: "run python", args: "runserver" },
      },
      {
        command: "python3",
        args: ["-X", "utf8", "-m", "pkg.cli", "serve"],
        params: { mode: "module", module: "pkg.cli", runnerArgs: "-X utf8", args: "serve" },
      },
    ];
    for (const { command, args, params } of lines) {
      const config = { ...newConfigOfType(python, []), command, args, params: undefined };
      expect(formParams(config, python)).toMatchObject({ command, ...params });
    }
    // No script or module to show in the form: it stays a plain command.
    expect(
      formParams({ ...newConfigOfType(python, []), args: ["-c", "print(1)"], params: undefined }, python),
    ).toBeNull();
  });

  it("Django tests round-trip commandLine / paramsFrom and always report to the test tree", () => {
    const django = typeFor("django-test")!;
    expect(django.debugAdapter).toBe("debugpy");
    expect(newConfigOfType(django, [])).toMatchObject({
      kind: "django-test",
      command: "python3",
      args: ["manage.py", "test"],
      env: {},
      isTest: true,
      debugAdapter: "debugpy",
    });
    // No settings module: neither `--settings` nor DJANGO_SETTINGS_MODULE, manage.py's default applies.
    expect(django.commandLine({ command: "python3", settings: " " })).toEqual({
      command: "python3",
      args: ["manage.py", "test"],
    });

    const cases: Array<{ command: string; args: string[]; params: Record<string, string> }> = [
      {
        command: ".venv/bin/python",
        args: ["manage.py", "test"],
        params: { command: ".venv/bin/python", runnerArgs: "", target: "", settings: "", options: "" },
      },
      {
        command: "uv",
        args: ["run", "python", "manage.py", "test", "polls", "blog.tests.PostTests", "--settings", "mysite.test"],
        params: {
          command: "uv",
          runnerArgs: "run python",
          target: "polls blog.tests.PostTests",
          settings: "mysite.test",
          options: "",
        },
      },
      {
        command: "python3",
        args: ["manage.py", "test", "--keepdb", "--parallel", "4"],
        params: { command: "python3", runnerArgs: "", target: "", settings: "", options: "--keepdb --parallel 4" },
      },
    ];
    for (const { command, args, params } of cases) {
      const c = cfg("django:test", { kind: "django-test", command, args, detected: true });
      expect(django.paramsFrom!(c)).toEqual(params);
      expect(formParams(c)).toEqual(params);
      expect(django.commandLine(params)).toEqual({ command, args });
    }
    // Saved from the form, a plain command line becomes a test configuration.
    expect(withParams(cfg("d", { kind: "django-test" }), cases[1]!.params).isTest).toBe(true);
    // Not `manage.py test`: edited as a plain command.
    expect(
      django.paramsFrom!(cfg("d", { kind: "django-test", command: "python3", args: ["manage.py", "check"] })),
    ).toBeNull();
  });

  it("Django tests default to the host's system Python and keep stored commands", () => {
    const django = typeFor("django-test")!;
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" } as never);
    try {
      expect(django.defaults).toEqual({ command: "python" });
      expect(newConfigOfType(django, [])).toMatchObject({ command: "python", args: ["manage.py", "test"] });
      expect(django.commandLine({})).toEqual({ command: "python", args: ["manage.py", "test"] });
    } finally {
      usePlatform.setState({ os } as never);
    }
    for (const [command, args] of [
      ["python3", ["manage.py", "test", "polls"]],
      [".venv/bin/python", ["manage.py", "test"]],
      ["uv", ["run", "python", "manage.py", "test", "polls"]],
    ] as const) {
      const stored = cfg("django:stored", { kind: "django-test", command, args: [...args], detected: true });
      const params = django.paramsFrom!(stored)!;
      expect(params.command).toBe(command);
      expect(formParams(stored)).toEqual(params);
      expect(django.commandLine(params)).toEqual({ command, args });
      expect(withParams(stored, params, django)).toMatchObject({ command, args });
    }
  });

  it("Flask and FastAPI round-trip commandLine / paramsFrom", () => {
    const flask = typeFor("flask")!;
    const fastapi = typeFor("fastapi")!;
    // FLASK_APP / FLASK_DEBUG, which every Flask reads; `--app` and `--debug` need Flask 2.2.
    expect(newConfigOfType(flask, [])).toMatchObject({
      kind: "flask",
      command: "python3",
      args: ["-m", "flask", "run"],
      env: { FLASK_DEBUG: "1" },
      debugAdapter: "debugpy",
    });
    expect(newConfigOfType(fastapi, [])).toMatchObject({
      kind: "fastapi",
      args: ["-m", "uvicorn", "main:app", "--reload"],
      debugAdapter: "debugpy",
    });
    const cases: Array<{
      kind: string;
      command: string;
      args: string[];
      env?: Record<string, string>;
      params: Record<string, string>;
    }> = [
      {
        kind: "flask",
        command: "python3",
        args: ["-m", "flask", "run"],
        env: { FLASK_APP: "app", FLASK_DEBUG: "1" },
        params: { command: "python3", runnerArgs: "", app: "app", debug: "true", host: "", port: "", options: "" },
      },
      {
        kind: "flask",
        command: "uv",
        args: ["run", "python", "-m", "flask", "run", "--host", "0.0.0.0", "--port", "8080", "--cert", "adhoc"],
        env: { FLASK_APP: "hello:create_app()" },
        params: {
          command: "uv",
          runnerArgs: "run python",
          app: "hello:create_app()",
          host: "0.0.0.0",
          port: "8080",
          options: "--cert adhoc",
        },
      },
      {
        kind: "fastapi",
        command: ".venv/bin/python",
        args: ["-m", "uvicorn", "app.main:api", "--reload", "--port", "8001", "--log-level", "debug"],
        params: {
          command: ".venv/bin/python",
          runnerArgs: "",
          app: "app.main:api",
          reload: "true",
          host: "",
          port: "8001",
          options: "--log-level debug",
        },
      },
    ];
    for (const { kind, command, args, env = {}, params } of cases) {
      const type = kind === "flask" ? flask : fastapi;
      const c = cfg(kind, { kind, command, args, env: { PATH: "/bin", ...env }, detected: true });
      expect(type.paramsFrom!(c)).toEqual(params);
      expect(type.commandLine(params)).toMatchObject({ command, args });
      // Saved from the form, the variables the fields set follow them; others stay.
      expect(withParams(c, params).env).toEqual({ PATH: "/bin", ...env });
    }
    // Clearing a field removes its variable.
    const app = cfg("f", { kind: "flask", command: "python3", args: ["-m", "flask", "run"], env: { FLASK_APP: "a" } });
    expect(withParams(app, { command: "python3", app: "" }).env).toEqual({});
    // `-h` is `flask run`'s host, but uvicorn's help; `--port=…` is read too.
    expect(
      flask.paramsFrom!(cfg("f", { kind: "flask", command: "python3", args: ["-m", "flask", "run", "-h", "0.0.0.0"] })),
    ).toMatchObject({ host: "0.0.0.0", options: "" });
    expect(
      fastapi.paramsFrom!(cfg("u", { kind: "fastapi", command: "python3", args: ["-m", "uvicorn", "m:a", "-h"] })),
    ).toMatchObject({ host: "", options: "-h" });
    expect(
      flask.paramsFrom!(cfg("f", { kind: "flask", command: "python3", args: ["-m", "flask", "run", "--port=5001"] })),
    ).toMatchObject({ port: "5001", options: "" });
    // An option of the `flask` group (`--app`, `--env-file`) has no field: edited as a plain command.
    for (const group of [
      ["--app", "app"],
      ["--env-file", ".env"],
    ])
      expect(
        flask.paramsFrom!(cfg("f", { kind: "flask", command: "python3", args: ["-m", "flask", ...group, "run"] })),
      ).toBeNull();
  });

  it("parses Windows paths in the options on Windows", () => {
    const os = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" } as never);
    try {
      expect(typeFor("fastapi")!.commandLine({ app: "m:a", options: "--reload-dir C:\\proj\\app" })!.args).toEqual([
        "-m",
        "uvicorn",
        "m:a",
        "--reload-dir",
        "C:\\proj\\app",
      ]);
    } finally {
      usePlatform.setState({ os } as never);
    }
  });

  it("pytest round-trips commandLine / paramsFrom and opens implicit context configs in the form", () => {
    const pytest = typeFor("pytest")!;
    expect(pytest.debugAdapter).toBe("debugpy");
    expect(newConfigOfType(pytest, [])).toMatchObject({
      kind: "pytest",
      command: "pytest",
      args: [],
      debugAdapter: "debugpy",
      params: { command: "pytest" },
    });

    const cases: Array<{
      command: string;
      args: string[];
      params: { command: string; runnerArgs: string; target: string; options: string };
    }> = [
      {
        command: "pytest",
        args: ["tests", "-x"],
        params: { command: "pytest", runnerArgs: "", target: "tests", options: "-x" },
      },
      {
        command: "uv",
        args: ["run", "pytest", "tests/test_a.py::test_x", "-q"],
        params: { command: "uv", runnerArgs: "run pytest", target: "tests/test_a.py::test_x", options: "-q" },
      },
      {
        command: "python",
        args: ["-m", "pytest"],
        params: { command: "python", runnerArgs: "-m pytest", target: "", options: "" },
      },
      {
        command: ".venv/bin/pytest",
        args: [],
        params: { command: ".venv/bin/pytest", runnerArgs: "", target: "", options: "" },
      },
      {
        command: ".venv\\Scripts\\pytest.exe",
        args: [],
        params: { command: ".venv\\Scripts\\pytest.exe", runnerArgs: "", target: "", options: "" },
      },
    ];

    for (const { command, args, params } of cases) {
      const c = cfg("pytest", { kind: "pytest", command, args, detected: true });
      expect(pytest.paramsFrom!(c)).toEqual(params);
      expect(formParams(c)).toEqual(params);
      expect(pytest.commandLine(params)).toEqual({ command, args });
      expect(withParams(c, params)).toMatchObject({ command, args });
    }

    const implicit = contextConfig("worker/test_worker.py", [])!;
    expect(implicit).toMatchObject({
      kind: "pytest",
      command: "python3",
      args: ["-m", "pytest", "worker/test_worker.py"],
    });
    expect(formParams(implicit)).toEqual({
      command: "python3",
      runnerArgs: "-m pytest",
      target: "worker/test_worker.py",
      options: "",
    });

    const uvPy = [cfg("py", { kind: "python", command: "uv", args: ["run", "python", "-m", "app"] })];
    const uvImplicit = contextConfig("worker/test_worker.py", uvPy)!;
    expect(uvImplicit).toMatchObject({
      kind: "pytest",
      command: "uv",
      args: ["run", "python", "-m", "pytest", "worker/test_worker.py"],
    });
    expect(formParams(uvImplicit)).toEqual({
      command: "uv",
      runnerArgs: "run python -m pytest",
      target: "worker/test_worker.py",
      options: "",
    });

    expect(pytest.paramsFrom!(cfg("pytest", { kind: "pytest", command: "tox", args: [] }))).toBeNull();
  });

  it("shell script files and text derive the command line", () => {
    const c = cfg("s");
    expect(
      withParams(c, {
        mode: "file",
        path: "scripts/build.sh",
        options: "--fast",
        interpreter: "/bin/bash",
        interpreterOptions: "-e",
      }),
    ).toMatchObject({
      command: "/bin/bash",
      args: ["-e", "scripts/build.sh", "--fast"],
    });
    expect(withParams(c, { mode: "file", path: "./run.sh" })).toMatchObject({ command: "./run.sh", args: [] });
    expect(withParams(c, { mode: "text", script: "echo a && echo b" })).toMatchObject({
      command: "echo a && echo b",
      args: [],
    });
  });

  it("detected npm / Gradle configurations open in their forms when they fit", () => {
    const npm = cfg("npm:dev", {
      kind: "npm",
      command: "pnpm",
      args: ["run", "dev", "--port", "3000"],
      cwd: "web",
      detected: true,
    });
    expect(formParams(npm)).toEqual({
      packageManager: "pnpm",
      command: "run",
      script: "dev",
      arguments: "--port 3000",
      packageDir: "web",
    });
    const gradle = cfg("gradle:test", { kind: "gradle", command: "./gradlew", args: ["test"], detected: true });
    expect(formParams(gradle)).toMatchObject({ tasks: "test", wrapper: "true" });
    // An unrelated executable stays a plain command.
    expect(formParams(cfg("m", { kind: "maven", command: "/opt/tools/custom-build", args: ["package"] }))).toBeNull();
    expect(withParams(npm, { packageManager: "npm", command: "test", packageDir: "" })).toMatchObject({
      command: "npm",
      args: ["test"],
      cwd: null,
    });
  });

  it("new configurations get the type's defaults, then the template", () => {
    const template = cfg("template:npm", {
      kind: "npm",
      env: { NODE_ENV: "development" },
      params: { packageManager: "pnpm", command: "run", script: "dev" },
      beforeLaunch: [{ kind: "build", target: "" }],
      allowParallel: true,
    });
    const c = newConfigOfType(typeFor("npm")!, [], template, "Web");
    expect(c).toMatchObject({
      kind: "npm",
      name: "Unnamed",
      command: "pnpm",
      args: ["run", "dev"],
      env: { NODE_ENV: "development" },
      allowParallel: true,
      folder: "Web",
      local: true,
      beforeLaunch: [{ kind: "build", target: "" }],
    });
    expect(c.id.startsWith("user:")).toBe(true);
    expect(missingParams(newConfigOfType(typeFor("program")!, []))).toEqual({ program: "Executable is required" });
  });

  it("Add New Configuration lists, groups and filters types", () => {
    const types = [
      ...runConfigTypes(),
      { ...BUILTIN_TYPES[0]!, id: "docker-image", label: "Docker Image", group: "Docker" },
    ];
    const rows = typeRows(types, "");
    expect(rows.find((r) => r.kind === "group")).toMatchObject({ label: "Docker" });
    expect(rows.filter((r) => r.kind === "type").map((r) => (r.kind === "type" ? r.type.label : ""))).toContain(
      "Compound",
    );
    expect(typeRows(types, "grad").map((r) => r.key)).toEqual(["gradle"]);
    expect(typeRows(types, "dock").map((r) => r.key)).toEqual(["group:Docker", "docker-image"]);
  });

  it("Add New Configuration shows, sorts and searches types in the UI language", () => {
    const zh: Record<string, string> = { Compound: "复合", "Docker Image": "Docker 镜像", Docker: "Docker 组" };
    const translate = (text: string) => zh[text] ?? text;
    const types = [
      ...runConfigTypes(),
      { ...BUILTIN_TYPES[0]!, id: "docker-image", label: "Docker Image", group: "Docker" },
    ];
    const rows = typeRows(types, "", translate);
    expect(rows.find((r) => r.kind === "type" && r.type.id === "compound")).toMatchObject({ label: "复合" });
    expect(rows.find((r) => r.kind === "group")).toMatchObject({ label: "Docker 组" });
    expect(typeRows(types, "复合", translate).map((r) => r.key)).toEqual(["compound"]);
    expect(typeRows(types, "镜像", translate).map((r) => r.key)).toEqual(["group:Docker", "docker-image"]);
  });
});

describe("compound configurations", () => {
  const a = cfg("a");
  const b = cfg("b");
  const inner = cfg("inner", { kind: "compound", command: "", compound: ["b", "a"] });
  const outer = cfg("outer", { kind: "compound", command: "", compound: ["a", "inner"] });

  it("flatten their members and reject cycles", () => {
    expect(compoundChildren(outer, [a, b, inner, outer]).map((c) => c.id)).toEqual(["a", "b"]);
    const loop = { ...inner, compound: ["outer"] };
    expect(compoundCycle(loop, [a, b, loop, outer])).toBe(true);
    expect(validateConfig(loop, [a, b, loop, outer]).compound).toMatch(/itself/);
    expect(validateConfig(cfg("empty", { kind: "compound", command: "" })).compound).toMatch(/at least one/);
    expect(validateConfig(outer, [a, b, inner, outer])).toEqual({});
  });

  it("run all members; the compound's sessions are theirs", async () => {
    useRun.setState({ configs: [a, b, inner, outer] });
    const sessions = await startCompound(outer);
    expect(sessions.map((s) => s.config.id).sort()).toEqual(["a", "b"]);
    expect(
      sessionsOf(outer)
        .map((s) => s.config.id)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  it("member picker lists candidates and filters them by name", () => {
    // `outer` contains `inner`, so adding it to `inner` would close a cycle.
    const rows = memberRows(inner, [a, b, inner, outer], [], "");
    expect(rows.map((r) => r.config.id)).toEqual(["a", "b"]);
    // Already-added members and the compound itself are excluded.
    expect(memberRows(inner, [a, b, inner, outer], ["a"], "").map((r) => r.config.id)).toEqual(["b"]);
    const named = cfg("named", { name: "Deploy App" });
    expect(memberRows(outer, [a, b, inner, outer, named], ["a"], "deploy").map((r) => r.config.id)).toEqual(["named"]);
    expect(memberRows(outer, [a, b, inner, outer, named], ["a"], "zzz")).toEqual([]);
  });
});

describe("before launch tasks", () => {
  it("run in order and a failure aborts", async () => {
    const dispose = registerToolWindow({
      id: "todo",
      title: "TODO",
      icon: "todo",
      anchor: "bottom",
      component: () => null,
    });
    const build = vi.fn(async () => setContext("build.lastStatus", "success"));
    const disposeBuild = registerActions([{ id: "build.buildProject", title: "Build Project", run: build }]);
    const app = cfg("app", {
      beforeLaunch: [
        { kind: "build", target: "" },
        { kind: "toolWindow", target: "todo" },
      ],
    });
    expect(await runBeforeLaunch(app, [app.id])).toBe(true);
    expect(build).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arg: { activate: false } }));
    expect(show).toHaveBeenCalledWith("todo", true);

    build.mockImplementation(async () => setContext("build.lastStatus", "failed"));
    show.mockClear();
    expect(await runBeforeLaunch(app, [app.id])).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "'app' was not started" }));

    // Another configuration that can't run (no desktop app in tests) fails the launch; cycles are refused.
    const other = cfg("other");
    useRun.setState({ configs: [app, other] });
    expect(await runBeforeLaunch(cfg("x", { beforeLaunch: [{ kind: "run", target: "other" }] }), ["x"])).toBe(false);
    expect(await runBeforeLaunch(cfg("x", { beforeLaunch: [{ kind: "run", target: "x" }] }), ["x"])).toBe(false);
    dispose();
    disposeBuild();
  });

  it("forwards the tool-window visibility choice to the before launch runner", async () => {
    const runner = vi.fn(async () => true);
    setBeforeLaunchRunner(runner);
    try {
      const app = cfg("app", { beforeLaunch: [{ kind: "run", target: "other" }] });
      expect(await prepareLaunch(app, [], false)).toBe(true);
      expect(runner).toHaveBeenCalledWith(app, ["app"], false);
    } finally {
      setBeforeLaunchRunner(null);
    }
  });

  it.each([undefined, "", "core"])("validates saved build tasks and module selection (%s)", (module) => {
    const app = cfg("app", {
      module,
      beforeLaunch: [
        { kind: "buildArtifacts", target: "" },
        { kind: "buildModule", target: module ?? "" },
      ],
    });
    expect(validateConfig(app).beforeLaunch).toBe(
      module == null ? "Select a module for the Build Module task" : undefined,
    );
    if (module != null) {
      expect(validateConfig({ ...app, module: "other" }).beforeLaunch).toContain("different module");
    }
  });

  it.each([undefined, "", "core"])("offers Build Module only with a selected module (%s)", (module) => {
    const config = cfg("app", { module, beforeLaunch: [{ kind: "buildArtifacts", target: "" }] });
    const changed = vi.fn();
    render(
      <ConfigForm config={config} all={[config]} type={undefined} errors={{}} onChange={changed} modifyRequest={0} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add task" }));
    const item = screen.getByRole("menuitem", { name: "Build Module" });
    expect(item.getAttribute("aria-disabled")).toBe(module == null ? "true" : null);
    if (module != null) {
      fireEvent.click(item);
      expect(changed).toHaveBeenCalledWith(
        expect.objectContaining({
          beforeLaunch: [...config.beforeLaunch!, { kind: "buildModule", target: module }],
        }),
      );
    }
  });

  it("refuses a removed module before dispatching its build", async () => {
    const run = vi.fn();
    const dispose = registerActions([{ id: "build.buildModule", title: "Build Module", run }]);
    useProject.setState({ project: { root: "/p" } as never });
    useBuildPresentation.setState({ modules: new Map() });
    try {
      const app = cfg("app", { module: "removed", beforeLaunch: [{ kind: "buildModule", target: "removed" }] });
      expect(await runBeforeLaunch(app, [app.id])).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("no longer exists") }),
      );
    } finally {
      dispose();
      useProject.setState({ project: null });
    }
  });

  it("runs Build Module and Build Artifacts before launch", async () => {
    const buildModule = vi.fn(async () => setContext("build.lastStatus", "success"));
    const artifacts = vi.fn(async () => setContext("build.lastStatus", "success"));
    const disposeBuild = registerActions([
      { id: "build.buildModule", title: "Build Module", run: buildModule },
      { id: "build.buildArtifacts", title: "Build Artifacts", run: artifacts },
    ]);
    useProject.setState({ project: { root: "/p" } as never });
    useBuildPresentation.setState({ modules: new Map([["core", "maven"]]) });
    const app = cfg("app", {
      module: "core",
      beforeLaunch: [
        { kind: "buildModule", target: "core" },
        { kind: "buildArtifacts", target: "" },
      ],
    });
    expect(await runBeforeLaunch(app, [app.id])).toBe(true);
    expect(buildModule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ arg: { target: "/p/core", activate: false, wait: true } }),
    );
    expect(artifacts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ arg: { activate: false, wait: true } }),
    );
    useProject.setState({ project: null });
    useBuildPresentation.setState({ modules: new Map() });
    disposeBuild();
  });

  it("shows the build policy for a Maven configuration", async () => {
    const type = typeFor("maven")!;
    const config = newConfigOfType(type, []);
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    fireEvent.click(await screen.findByText("Build"));
    expect(screen.getByRole("button", { name: "Build" })).toBeTruthy();
  });
});

describe("environment variables", () => {
  it("format and parse the one-line field and pasted lines", () => {
    const env = { A: "1", B: "x;y\\z" };
    expect(formatEnv(env)).toBe("A=1;B=x\\;y\\\\z");
    expect(parseEnv(formatEnv(env))).toEqual([
      { key: "A", value: "1" },
      { key: "B", value: "x;y\\z" },
    ]);
    expect(parsePastedEnv('# comment\nexport A=1\nB = "two words"\n\nbad\n')).toEqual([
      { key: "A", value: "1" },
      { key: "B", value: "two words" },
    ]);
    expect(pasteRows([{ key: "A", value: "0" }], "A=1;C=3")).toEqual([
      { key: "A", value: "1" },
      { key: "C", value: "3" },
    ]);
  });

  const pasted = (text: string) => parsePastedEnv(text).map((v) => [v.key, v.value]);

  it("reads pasted .env lines without their comments and quotes", () => {
    const text = [
      "\ufeff# database",
      'TITLE="My app"   # shown in the header',
      "PORT=8080\t# local",
      "EMPTY= # optional",
      "COLOR=#fff",
      "ANCHOR=/docs#top",
      "HASH='a # b'",
      'JSON="{\\"a\\": \\"b\\"}"',
      'LINES="a\\tb\\nc"',
      "RAW='a\\nb'",
      "URL=http://${HOST}/x",
      "PATHS=a;b\\\\c",
    ].join("\r\n");
    expect(pasted(text)).toEqual([
      ["TITLE", "My app"],
      ["PORT", "8080"],
      ["EMPTY", ""],
      ["COLOR", "#fff"],
      ["ANCHOR", "/docs#top"],
      ["HASH", "a # b"],
      ["JSON", '{"a": "b"}'],
      ["LINES", "a\tb\nc"],
      ["RAW", "a\\nb"],
      ["URL", "http://${HOST}/x"],
      ["PATHS", "a;b\\\\c"],
    ]);
  });

  it("reads a pasted quoted value that spans lines", () => {
    expect(pasted('KEY="-----BEGIN KEY-----\r\nabc==\r\n# not a comment\r\n-----END KEY-----" # key\r\nB=2')).toEqual([
      ["KEY", "-----BEGIN KEY-----\nabc==\n# not a comment\n-----END KEY-----"],
      ["B", "2"],
    ]);
    expect(pasted("A=\"x\nB='y\nC=3")).toEqual([
      ["A", '"x'],
      ["B", "'y"],
      ["C", "3"],
    ]);
    expect(pasted('DIR="C:\\app\\"\nB="2"\nMSG=\'tis\nN=\'bob\'')).toEqual([
      ["DIR", '"C:\\app\\"'],
      ["B", "2"],
      ["MSG", "'tis"],
      ["N", "bob"],
    ]);
  });

  it("tells one pasted .env line from the text of the field", () => {
    expect(pasted('export TITLE="My app" # title')).toEqual([["TITLE", "My app"]]);
    expect(pasted("PORT=8080 # local\n")).toEqual([["PORT", "8080"]]);
    expect(pasted('A="x;y"')).toEqual([["A", "x;y"]]);
    expect(pasted("# A=1")).toEqual([]);
    expect(pasted("A=C:\\dir")).toEqual([["A", "C:\\dir"]]);
    expect(pasted("A=C:\\\\dir")).toEqual([["A", "C:\\dir"]]);
    expect(pasted('A="x";B=y\\;z # 1')).toEqual([
      ["A", '"x"'],
      ["B", "y;z # 1"],
    ]);
  });

  it("copies rows as lines that paste back unchanged", () => {
    const values = [
      "",
      "1",
      "a b",
      " a ",
      "a # b",
      "#a",
      "a;b",
      "a\\\\b",
      '"a"',
      "it's",
      "'",
      ' "x',
      "'a' # \"$b\"",
      "a \nb",
      "a\r\nb='",
    ];
    const rows = values.map((value, i) => ({ key: `V${i}`, value }));
    expect(pasteRows([], rowsText(rows))).toEqual(rows);
    for (const row of rows) expect(pasteRows([], rowsText([row]))).toEqual([row]);
    expect(
      rowsText([
        { key: "A", value: "a b" },
        { key: "B", value: "a # b" },
      ]),
    ).toBe("A=a b\nB='a # b'");
  });

  it("keeps a quoted value typed in the field as written", () => {
    expect(parseEnv('A="x y" # c')).toEqual([{ key: "A", value: '"x y" # c' }]);
  });

  it("keeps the line breaks of a value when another variable is edited in the field", () => {
    const type = typeFor("shell")!;
    const config = { ...newConfigOfType(type, []), env: { KEY: "a\r\nb;c", B: "2" } };
    const changed = vi.fn();
    render(<ConfigForm config={config} all={[config]} type={type} errors={{}} onChange={changed} modifyRequest={0} />);
    const field = screen.getByRole<HTMLInputElement>("textbox", { name: "Environment variables" });
    const edit = (value: string) => {
      fireEvent.change(field, { target: { value } });
      return changed.mock.lastCall![0].env;
    };
    expect(edit(`${field.value}1`)).toEqual({ KEY: "a\r\nb;c", B: "21" });
    expect(edit("KEY=ab;B=2")).toEqual({ KEY: "ab", B: "2" });
  });

  it("pastes a .env file into the Environment Variables dialog", async () => {
    const readText = vi.fn(async () => 'TITLE="My app" # title\nPORT=8080 # local\n');
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { readText } }));
    const ok = vi.fn();
    render(<EnvDialog env={{ PORT: "1" }} includeSystemEnv onOk={ok} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    expect(await screen.findByDisplayValue("My app")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(ok).toHaveBeenCalledWith({ PORT: "8080", TITLE: "My app" }, true);
    vi.unstubAllGlobals();
  });
});

describe("Run/Debug Configurations tree", () => {
  const configs = [
    cfg("a", { kind: "npm", folder: "Web" }),
    cfg("b", { kind: "npm" }),
    cfg("c", { kind: "npm", folder: "Web" }),
    cfg("d", { kind: "shell" }),
  ];

  it("groups by type with folders first", () => {
    expect(treeRows(configs, [{ kind: "shell", name: "Empty" }]).map((r) => r.key)).toEqual([
      "g:npm",
      "f:npm:Web",
      "c:a",
      "c:c",
      "c:b",
      "g:shell",
      "f:shell:Empty",
      "c:d",
    ]);
    expect(treeRows(configs, [], new Set(["f:npm:Web"])).map((r) => r.key)).toEqual([
      "g:npm",
      "f:npm:Web",
      "c:b",
      "g:shell",
      "c:d",
    ]);
  });

  it("moves within the same type and folder", () => {
    expect(moveConfig(configs, "c", -1).map((c) => c.id)).toEqual(["c", "b", "a", "d"]);
    expect(moveConfig(configs, "b", -1).map((c) => c.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("expands and collapses folders with one click on the disclosure area", () => {
    useRun.setState({ configs: [cfg("foldered", { kind: "npm", folder: "Web" })], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);
    const folder = screen.getByRole("treeitem", { name: "Web" });
    const disclosure = folder.querySelector("[aria-hidden='true']")!;
    expect(folder).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(folder);
    expect(folder).toHaveAttribute("aria-selected", "true");
    fireEvent.click(disclosure, { clientX: 0, detail: 1 });
    expect(screen.getByRole("treeitem", { name: "Web" })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("treeitem", { name: "Web" }).querySelector("[aria-hidden='true']")!, {
      clientX: 0,
      detail: 1,
    });
    expect(screen.getByRole("treeitem", { name: "Web" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.doubleClick(screen.getByRole("treeitem", { name: "Web" }), { clientX: 100 });
    expect(screen.getByRole("treeitem", { name: "Web" })).toHaveAttribute("aria-expanded", "false");
  });

  it("adds a configuration of the picked type and edits it", async () => {
    useRun.setState({ configs: [], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);
    expect(screen.getByText("No run configurations added.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add New Configuration" }));
    fireEvent.click(await screen.findByText("Program"));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Unnamed");
    fireEvent.change(screen.getByLabelText("Executable"), { target: { value: "./server" } });
    fireEvent.change(screen.getByLabelText("Program arguments"), { target: { value: "--port 1" } });
    expect(screen.getByText("./server --port 1")).toBeTruthy();
    // Modify options adds "Redirect input".
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    fireEvent.click(await screen.findByText("Redirect input"));
    expect(screen.getByLabelText("Redirect input from")).toBeTruthy();
  });

  it("opens Add New Configuration on Ctrl+N by typed letter", () => {
    useRun.setState({ configs: [], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);
    const tree = screen.getByRole("tree", { name: "Run configurations" });
    // Dvorak: physical KeyN types "b", physical KeyL types "n".
    fireEvent.keyDown(tree, { key: "b", code: "KeyN", ctrlKey: true });
    expect(screen.queryByLabelText("Search configuration types")).toBeNull();
    fireEvent.keyDown(tree, { key: "n", code: "KeyL", ctrlKey: true });
    expect(screen.getByLabelText("Search configuration types")).toBeTruthy();
  });
});

describe("debug-only types (Remote JVM Debug)", () => {
  const remote: RunConfigTypeContribution = {
    id: "test-remote",
    label: "Test Remote",
    icon: "debug",
    defaults: { port: "5005" },
    debugOnly: true,
    debugAdapter: "java-debug",
    fields: [
      {
        key: "port",
        label: "Port",
        required: true,
        validate: (v) => (/^\d+$/.test(v) ? null : "Port must be a number"),
      },
      { key: "agent", label: "Agent", control: "output", value: (p) => `address=*:${p.port ?? ""}` },
    ],
    commandLine: () => null,
  };
  let dispose: () => void;
  beforeEach(() => {
    dispose = registerRunConfigType(remote);
  });
  afterEach(() => dispose());

  it("edit only their fields; output fields follow the form", async () => {
    useRun.setState({ configs: [], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);
    fireEvent.click(screen.getByRole("button", { name: "Add New Configuration" }));
    // The list only renders the rows in view: find the type first.
    fireEvent.change(await screen.findByLabelText("Search configuration types"), { target: { value: "Test Remote" } });
    fireEvent.click(await screen.findByText("Test Remote"));
    expect((screen.getByLabelText("Agent") as HTMLTextAreaElement).value).toBe("address=*:5005");
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "6006" } });
    expect((screen.getByLabelText("Agent") as HTMLTextAreaElement).value).toBe("address=*:6006");
    expect((screen.getByLabelText("Agent") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    // No process: no working directory, environment, debug adapter or command line.
    expect(screen.queryByLabelText("Working directory")).toBeNull();
    expect(screen.queryByLabelText("Debug adapter")).toBeNull();
    expect(screen.queryByText("Command line")).toBeNull();
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "x" } });
    expect(screen.getByRole("alert").textContent).toBe("Port must be a number");
    // Emptying the only field keeps the form: there is no command line to edit instead.
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "" } });
    expect(screen.getByRole("alert").textContent).toBe("Port is required");
    expect(screen.queryByLabelText("Command")).toBeNull();
  });

  it("are valid without a command, get the type's adapter and are not run", async () => {
    const c = newConfigOfType(remote, []);
    expect(c.debugAdapter).toBe("java-debug");
    expect(validateConfig(c, [c])).toEqual({});
    expect(await startRun(c)).toBeNull();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "'Unnamed' can only be debugged" }));
  });
});

describe("Current File", () => {
  it("is always offered in the chooser", () => {
    expect(buildRows([], "")[0]).toMatchObject({ type: "current" });
    expect(buildRows([cfg("a")], "cur").map((r) => r.type)).toEqual(["current", "section", "edit"]);
    selectConfig(CURRENT_FILE);
    expect(useRun.getState().selectedId).toBe(CURRENT_FILE);
  });
});

describe("new Gradle wrapper default", () => {
  it.each(["wrapper", "local"] as const)(
    "follows %s distribution without changing existing choices",
    (distribution) => {
      const previous = useProject.getState().settings;
      useProject.setState({ settings: { languages: { java: { gradle: { distribution } } } } as never });
      try {
        const type = BUILTIN_TYPES.find((t) => t.id === "gradle")!;
        const config = newConfigOfType(type, [], blankTemplate(type));
        expect(config.params?.wrapper).toBe(distribution === "local" ? "false" : "true");
        expect(type.fields.some((f) => f.key === "wrapper")).toBe(true);
        const template = { ...config, params: { wrapper: "true" } };
        expect(newConfigOfType(type, [], template).params?.wrapper).toBe("true");
      } finally {
        useProject.setState({ settings: previous });
      }
    },
  );
});

it.each(["maven", "gradle", "delegated", "absolute", "legacy"])(
  "offers only supported build policies for %s",
  (tool) => {
    const kind = tool === "maven" || tool === "gradle" ? tool : "application";
    const config = cfg("main", { kind, module: tool === "legacy" ? null : "app", buildPolicy: "make" });
    const previous = useProject.getState();
    if (kind === "application") {
      useProject.setState({ project: { root: "/work" } as never, settings: null });
      useBuildModel.setState({
        model: { gradle: [{ projects: [{ dir: tool === "absolute" ? "/work/app" : "app" }] }] } as never,
      });
    }
    try {
      render(
        <ConfigForm
          config={config}
          all={[config]}
          type={typeFor(kind)}
          errors={{}}
          onChange={vi.fn()}
          modifyRequest={0}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Build" }));
      expect(screen.queryByRole("option", { name: "No build" })).toBeNull();
      expect(screen.queryByRole("option", { name: "Build, no error check" }) !== null).toBe(tool === "maven");
      expect(screen.getByRole("option", { name: "Rebuild" })).toBeTruthy();
    } finally {
      useBuildModel.setState({ model: null });
      useProject.setState(previous);
    }
  },
);

describe("detected plugin configurations in ConfigForm", () => {
  it("exposes Emulate terminal in output console and disables Redirect input when active", async () => {
    const pluginCfg = cfg("plugin:go-task:dev", {
      name: "dev",
      kind: "plugin",
      command: "task",
      args: ["dev"],
      detected: true,
      emulateTerminal: true,
    });
    const onChange = vi.fn();
    render(
      <ConfigForm
        config={pluginCfg}
        all={[pluginCfg]}
        type={typeFor(pluginCfg.kind)}
        errors={{}}
        onChange={onChange}
        modifyRequest={0}
      />,
    );
    expect(screen.getByText(/Detected from the project/)).toBeTruthy();
    expect(screen.getByText("Emulate terminal in output console")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Modify options/ }));
    const redirectItem = await screen.findByRole("menuitemcheckbox", { name: "Redirect input" });
    expect((redirectItem as HTMLButtonElement).getAttribute("aria-disabled")).toBe("true");
    const termItem = screen.getByRole("menuitemcheckbox", { name: "Emulate terminal in output console" });
    expect(termItem.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(termItem);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ emulateTerminal: false }));
  });
});

describe("Run/Debug Configuration pointer drag", () => {
  it("moves a configuration between folders and the top level", () => {
    const boot = cfg("boot", { kind: "spring-boot" });
    const maven = cfg("maven", { kind: "maven" });
    useRun.setState({ configs: [boot, maven], loaded: true, editorOpen: true });
    render(<EditConfigsOverlay />);

    fireEvent.click(screen.getByRole("button", { name: "Create New Folder" }));

    const drag = (source: HTMLElement, target: HTMLElement, pointerId: number) => {
      fireEvent.pointerDown(source, { button: 0, pointerId, clientX: 5, clientY: 5 });
      fireEvent.pointerMove(target, { buttons: 1, pointerId, clientX: 20, clientY: 20 });
      if (target.dataset.runConfigDrop === "folder") expect(target.className).toContain("editItemDropTarget");
      fireEvent.pointerUp(target, { button: 0, pointerId, clientX: 20, clientY: 20 });
    };
    const bootItem = screen.getByRole("treeitem", { name: /boot/ });
    const tree = screen.getByRole("tree", { name: "Run configurations" });
    drag(bootItem, tree, 1);
    expect(screen.getByRole("treeitem", { name: /boot/ })).toHaveStyle({ paddingLeft: "34px" });

    const topLevelBoot = screen.getByRole("treeitem", { name: /boot/ });
    const folder = screen.getByRole("treeitem", { name: "New Folder" });
    drag(topLevelBoot, folder, 2);
    expect(screen.getByRole("treeitem", { name: /boot/ })).toHaveStyle({ paddingLeft: "50px" });

    const mavenGroup = screen.getByRole("treeitem", { name: "Maven" });
    drag(screen.getByRole("treeitem", { name: /boot/ }), mavenGroup, 3);
    expect(screen.getByRole("treeitem", { name: /boot/ })).toHaveStyle({ paddingLeft: "34px" });
  });
});
