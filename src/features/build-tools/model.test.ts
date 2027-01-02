import { describe, expect, it } from "vitest";
import type { GradleModel, MavenModel, MavenPlugin, MavenProject, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { beforeLaunchBuildConfig, lineTool } from "./runAnything";
import { useBuild } from "./store";
import {
  expandableKeys,
  goalCompletions,
  gradleChildren,
  gradleRoots,
  gradleRunConfigs,
  gradleProjectKey,
  gradleTaskConfig,
  gradleTaskGroups,
  isRunnable,
  mavenChildren,
  mavenGoalConfig,
  mavenRoots,
  mavenRunConfigs,
  mavenPomAtPath,
  nextProfileChoice,
  nodeIcon,
  nodeLabel,
  parseGoalLine,
  parseTaskLine,
  profilesArg,
  profileState,
  splitArgs,
  taskCompletions,
  withGradleOptions,
  gradleHasTestTask,
  type BuildNode,
} from "./model";

it("runs the selected alternate POM relative to the Maven project's working directory", () => {
  const alternate = project({ pom: "apps/pom-xc.xml", dir: "apps" });
  const model = { profiles: [] };
  const options = { offline: false, skipTests: false, profiles: {} };
  const run = mavenGoalConfig(alternate, ["validate"], model, options);
  expect(run).toMatchObject({
    name: "pom-xc.xml (parent) [validate]",
    cwd: "apps",
    args: ["validate", "-f", "pom-xc.xml"],
  });
  const standard = project({ pom: "apps/pom.xml", dir: "apps" });
  const defaultRun = mavenGoalConfig(standard, ["validate"], model, options);
  expect(mavenRunConfigs(alternate, [defaultRun, run])).toEqual([run]);
  expect(mavenRunConfigs(standard, [defaultRun, run])).toEqual([defaultRun]);
  expect(nodeLabel({ kind: "mavenProject", project: alternate, key: "alternate" })).toBe("pom-xc.xml (parent)");
  expect(mavenGoalConfig(alternate, ["-f", "own.xml", "validate"], model, options).args).toEqual([
    "-f",
    "own.xml",
    "validate",
  ]);
});

function project(over: Partial<MavenProject>): MavenProject {
  return {
    pom: "pom.xml",
    dir: "",
    groupId: "demo",
    artifactId: "parent",
    version: "1.0",
    packaging: "pom",
    displayName: "parent",
    parent: null,
    modules: [],
    aggregated: false,
    plugins: [],
    dependencies: [],
    profiles: [],
    javaVersion: 21,
    sourceEncoding: null,
    command: "/p/mvnw",
    options: [],
    env: { JAVA_HOME: "/jdk21" },
    ...over,
  };
}

const surefire = {
  groupId: "org.apache.maven.plugins",
  artifactId: "maven-surefire-plugin",
  version: "3.2.5",
  prefix: "surefire",
  goals: ["help", "test"],
};

const maven: MavenModel = {
  projects: [
    project({ modules: ["core/pom.xml", "app/pom.xml"], displayName: "Multi Demo", profiles: ["dev", "ci"] }),
    project({
      pom: "core/pom.xml",
      dir: "core",
      artifactId: "core",
      displayName: "core",
      packaging: "jar",
      aggregated: true,
      plugins: [surefire],
      dependencies: [
        {
          groupId: "org.junit.jupiter",
          artifactId: "junit-jupiter",
          version: "5.10.2",
          type: "jar",
          classifier: null,
          scope: "test",
          optional: false,
          children: [
            {
              groupId: "org.junit.jupiter",
              artifactId: "junit-jupiter-api",
              version: "5.10.2",
              type: "jar",
              classifier: null,
              scope: "test",
              optional: false,
              children: [],
            },
          ],
        },
      ],
    }),
    project({
      pom: "app/pom.xml",
      dir: "app",
      artifactId: "app",
      displayName: "Demo App",
      packaging: "jar",
      aggregated: true,
    }),
  ],
  profiles: [
    { id: "dev", activeByDefault: true },
    { id: "ci", activeByDefault: false },
  ],
  syncedAt: null,
  stale: false,
  syncError: null,
};

const runConfig = (over: Partial<RunConfig>): RunConfig => ({
  id: "x",
  name: "x",
  kind: "maven",
  command: "mvn",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  ...over,
});

const children = (n: BuildNode) => mavenChildren(n, maven, []) ?? [];
const labels = (nodes: BuildNode[]) => nodes.map(nodeLabel);

describe("Maven tree", () => {
  it("shows profiles, then the aggregator with lifecycle, plugins and its modules", () => {
    const roots = mavenRoots(maven);
    expect(labels(roots)).toEqual(["Profiles", "Multi Demo"]);
    expect(labels(children(roots[0]!))).toEqual(["ci", "dev"]);
    const top = children(roots[1]!);
    expect(labels(top)).toEqual(["Lifecycle", "Plugins", "core", "Demo App"]);
    expect(labels(children(top[0]!))).toEqual([
      "clean",
      "validate",
      "compile",
      "test",
      "package",
      "verify",
      "install",
      "site",
      "deploy",
    ]);
    expect(nodeIcon(top[2]!)).toBe("maven-project");
    expect(nodeIcon(roots[1]!)).toBe("maven-project");
    // Lifecycle stays a folder; each phase is a gear.
    expect(nodeIcon(top[0]!)).toBe("folder");
    expect(nodeIcon(children(top[0]!)[0]!)).toBe("build-task");
  });

  it("shows a module that several aggregators list once, and keeps a listed top-level project on top", () => {
    const modules = ["core/pom.xml", "tools/pom.xml"];
    const model = {
      ...maven,
      projects: [
        project({ pom: "all/pom.xml", displayName: "all", modules }),
        project({ pom: "release/pom.xml", displayName: "release", modules: [...modules, "extra/pom.xml"] }),
        project({ pom: "core/pom.xml", displayName: "core", aggregated: true }),
        project({ pom: "tools/pom.xml", displayName: "tools", aggregated: false }),
        project({ pom: "extra/pom.xml", displayName: "extra", aggregated: true }),
      ],
    };
    const rows = mavenRoots(model).flatMap((n) => [n, ...(mavenChildren(n, model, []) ?? [])]);
    expect(labels(rows.filter((n) => n.kind === "mavenProject"))).toEqual(["all", "core", "release", "extra", "tools"]);
    const keys = rows.map((n) => n.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("sorts Maven profiles by ID ignoring case while preserving the order used for Maven arguments", () => {
    const model = {
      ...maven,
      profiles: [
        { id: "zulu", activeByDefault: false },
        { id: "Beta", activeByDefault: false },
        { id: "alpha_ci", activeByDefault: false },
        { id: "alpha", activeByDefault: true },
        { id: "alpha-edge", activeByDefault: false },
      ],
    };
    const group = mavenRoots(model)[0]!;
    expect(labels(mavenChildren(group, model, [])!)).toEqual(["alpha", "alpha-edge", "alpha_ci", "Beta", "zulu"]);
    expect(profilesArg(model.profiles, { zulu: true, alpha_ci: true, alpha: false })).toBe("zulu,alpha_ci,!alpha");
  });

  it("expands plugins to goals and dependencies to their transitive ones", () => {
    const core = children(mavenRoots(maven)[1]!)[2]!;
    const kids = children(core);
    expect(labels(kids)).toEqual(["Lifecycle", "Plugins", "Dependencies"]);
    const plugin = children(kids[1]!)[0]!;
    expect(nodeLabel(plugin)).toBe("surefire (org.apache.maven.plugins:maven-surefire-plugin:3.2.5)");
    const goals = children(plugin);
    expect(labels(goals)).toEqual(["surefire:help", "surefire:test"]);
    expect(isRunnable(goals[1]!)).toBe(true);
    expect(nodeIcon(goals[1]!)).toBe("maven-plugin-goal");
    const deps = children(kids[2]!);
    expect(labels(deps)).toEqual(["org.junit.jupiter:junit-jupiter:5.10.2"]);
    expect(labels(children(deps[0]!))).toEqual(["org.junit.jupiter:junit-jupiter-api:5.10.2"]);
    expect(isRunnable(deps[0]!)).toBe(false);
  });

  it("lists the project's maven run configurations", () => {
    const configs = [
      runConfig({ id: "a", name: "core [test]", cwd: "core", detected: false }),
      runConfig({ id: "b", name: "root", cwd: null }),
      runConfig({ id: "c", kind: "npm", cwd: "core" }),
    ];
    const top = mavenChildren(mavenRoots(maven)[1]!, maven, configs)!;
    expect(labels(top)).toEqual(["Lifecycle", "Plugins", "Run Configurations", "core", "Demo App"]);
    expect(labels(mavenChildren(top[2]!, maven, configs)!)).toEqual(["root"]);
    const runs = mavenChildren(top[3]!, maven, configs)!.find((n) => n.kind === "runConfigs")!;
    const runItems = mavenChildren(runs, maven, configs)!;
    expect(labels(runItems)).toEqual(["core [test]"]);
    expect(nodeIcon(top[2]!)).toBe("build-task");
    expect(nodeIcon(runs)).toBe("build-task");
    expect(nodeIcon(runItems[0]!)).toBe("file-maven");
  });

  it("expand all opens folders but not dependency subtrees", () => {
    const keys = expandableKeys(mavenRoots(maven), (n) => mavenChildren(n, maven, []));
    expect(keys.has("mvn:pom.xml")).toBe(true);
    expect(keys.has("mvn:core/pom.xml:deps")).toBe(true);
    expect([...keys].some((k) => k.includes("deps/"))).toBe(false);
  });
});

describe("Maven runs", () => {
  const core = maven.projects[1]!;

  it.each([["-P", "prod"], ["-Pprod"], ["--activate-profiles", "prod"], ["--activate-profiles=prod"]])(
    "keeps explicit Maven profiles %j",
    (...profiles) => {
      const goals = ["test", ...profiles];
      const config = mavenGoalConfig(core, goals, maven, {
        offline: false,
        skipTests: false,
        profiles: { ci: true, dev: false },
      });
      expect(config.args).toEqual(goals);
    },
  );

  it("passes goals, offline, skip tests and changed profiles", () => {
    expect(profilesArg(maven.profiles, {})).toBeNull();
    expect(profilesArg(maven.profiles, { ci: true, dev: false })).toBe("!dev,ci");
    expect(profilesArg(maven.profiles, { dev: true, ci: true })).toBe("dev,ci");
    expect(profilesArg(maven.profiles, { dev: true })).toBe("dev");

    const def = { id: "test3", activeByDefault: true };
    const opt = { id: "ci", activeByDefault: false };
    expect(profileState(def, {})).toBe("default");
    expect(nextProfileChoice(def, {})).toBe(false);
    expect(profileState(def, { test3: false })).toBe("disabled");
    expect(nextProfileChoice(def, { test3: false })).toBe(true);
    expect(profileState(def, { test3: true })).toBe("enabled");
    expect(nextProfileChoice(def, { test3: true })).toBeUndefined();
    expect(profileState(opt, {})).toBe("unchecked");
    expect(nextProfileChoice(opt, {})).toBe(true);
    expect(nextProfileChoice(opt, { ci: true })).toBeUndefined();

    const config = mavenGoalConfig(core, ["clean", "test"], maven, {
      offline: true,
      skipTests: false,
      profiles: { ci: true },
    });
    expect(config).toMatchObject({
      name: "core [clean,test]",
      kind: "maven",
      command: "/p/mvnw",
      args: ["clean", "test", "-o", "-Pci"],
      cwd: "core",
      env: {},
      isTest: true,
      detected: false,
    });
    const skipped = mavenGoalConfig(core, ["test"], maven, { offline: false, skipTests: true, profiles: {} });
    expect(skipped.args).toEqual(["test", "-DskipTests"]);
    expect(skipped.isTest).toBe(false);
    const root = mavenGoalConfig(maven.projects[0]!, ["clean"], maven, {
      offline: false,
      skipTests: false,
      profiles: {},
    });
    expect(root.cwd).toBeNull();
    expect(root.isTest).toBe(false);
    const external = mavenGoalConfig(
      project({
        pom: "/code/B/pom.xml",
        dir: "/code/B",
        artifactId: "b",
        displayName: "b",
        command: "/code/B/mvnw",
      }),
      ["compile"],
      maven,
      { offline: false, skipTests: false, profiles: {} },
    );
    expect(external).toMatchObject({ command: "/code/B/mvnw", cwd: "/code/B", args: ["compile"] });
    const configured = {
      ...core,
      command: "//?/UNC/server/share/maven/bin/mvn.cmd",
      options: ["-s", "/old/settings.xml", "-Dmaven.repo.local=/old/repository"],
    };
    const goal = mavenGoalConfig(configured, ["test"], maven, {
      offline: false,
      skipTests: true,
      profiles: {},
    });
    expect(goal.command).toBe("mvn");
    expect(goal.args).toEqual(["test", "-DskipTests"]);
    expect(
      mavenGoalConfig(configured, ["-s", "/own/settings.xml", "test"], maven, {
        offline: false,
        skipTests: false,
        profiles: {},
      }).args,
    ).toEqual(["-s", "/own/settings.xml", "test"]);
  });

  // #2433: the model's `JAVA_HOME` is Settings-derived; freezing it in the configuration kept an
  // outdated runner JRE even after the setting was corrected (also across a restart, since a
  // temporary configuration persisted it). The launcher resolves it from Settings instead.
  it("does not freeze the settings-derived JAVA_HOME into a generated configuration", () => {
    expect(core.env).toEqual({ JAVA_HOME: "/jdk21" });
    const goal = mavenGoalConfig(core, ["compile"], maven, { offline: false, skipTests: false, profiles: {} });
    expect(goal.env).toEqual({});
  });

  // #5570: prefix goals of the project's effective plugins (inherited ones included) run under
  // the plugin's coordinates, so plugins outside Maven's default groups resolve.
  it("resolves plugin prefix goals from the project's effective plugins", () => {
    const javaformat: MavenPlugin = {
      groupId: "io.spring.javaformat",
      artifactId: "spring-javaformat-maven-plugin",
      version: "0.0.38",
      prefix: "spring-javaformat",
      goals: ["apply", "validate"],
    };
    const versionless: MavenPlugin = {
      groupId: "com.acme",
      artifactId: "demo-maven-plugin",
      version: null,
      prefix: "demo",
      goals: ["run"],
    };
    const parentProj = project({
      pom: "pom.xml",
      dir: "",
      groupId: "com.example",
      artifactId: "parent",
      version: "1.0.0-SNAPSHOT",
      packaging: "pom",
      displayName: "parent",
      modules: ["child/pom.xml"],
      plugins: [javaformat, versionless],
    });
    const childProj = project({
      pom: "child/pom.xml",
      dir: "child",
      groupId: "com.example",
      artifactId: "child",
      version: "1.0.0-SNAPSHOT",
      displayName: "child",
      parent: "com.example:parent:1.0.0-SNAPSHOT",
      aggregated: true,
      // The effective model lists inherited plugins on the module too.
      plugins: [javaformat, versionless],
    });
    const multi: MavenModel = { ...maven, projects: [parentProj, childProj] };
    const opts = { offline: false, skipTests: false, profiles: {} };

    const fromParent = mavenGoalConfig(parentProj, ["spring-javaformat:apply"], multi, opts);
    expect(fromParent.name).toBe("parent [spring-javaformat:apply]");
    expect(fromParent.args).toEqual(["io.spring.javaformat:spring-javaformat-maven-plugin:0.0.38:apply"]);

    const fromChild = mavenGoalConfig(
      childProj,
      [
        "-s",
        "E:\\apache-maven-3.8.1\\conf\\settings.xml",
        "spring-javaformat:apply",
        "demo:run",
        "spring-javaformat:validate@fmt",
      ],
      multi,
      opts,
    );
    expect(fromChild.args).toEqual([
      "-s",
      "E:\\apache-maven-3.8.1\\conf\\settings.xml",
      "io.spring.javaformat:spring-javaformat-maven-plugin:0.0.38:apply",
      "com.acme:demo-maven-plugin:run",
      "io.spring.javaformat:spring-javaformat-maven-plugin:0.0.38:validate@fmt",
    ]);

    // Unknown prefixes, full coordinates, lifecycle phases, and -D properties stay verbatim.
    const unchanged = mavenGoalConfig(
      childProj,
      ["clean", "-Dfoo=bar:baz", "unknown:goal", "io.spring.javaformat:spring-javaformat-maven-plugin:0.0.38:validate"],
      multi,
      opts,
    );
    expect(unchanged.args).toEqual([
      "clean",
      "-Dfoo=bar:baz",
      "unknown:goal",
      "io.spring.javaformat:spring-javaformat-maven-plugin:0.0.38:validate",
    ]);
  });

  it("parses typed command lines", () => {
    expect(parseGoalLine("mvn clean install -Dmsg='a b'")).toEqual(["clean", "install", "-Dmsg=a b"]);
    expect(parseGoalLine("./mvnw -q verify")).toEqual(["-q", "verify"]);
    expect(parseTaskLine('./gradlew :app:run --args "x y"')).toEqual([":app:run", "--args", "x y"]);
    expect(splitArgs(`a "" 'b c'`)).toEqual(["a", "", "b c"]);
  });

  it("drops the Windows wrapper prefix of a typed line", () => {
    expect(parseGoalLine(".\\mvnw clean install")).toEqual(["clean", "install"]);
    expect(parseGoalLine(".\\mvnw.cmd -q verify")).toEqual(["-q", "verify"]);
    expect(parseTaskLine(".\\gradlew build")).toEqual(["build"]);
    expect(parseTaskLine(".\\gradlew.bat :app:test")).toEqual([":app:test"]);
    // Windows file names are case-insensitive.
    expect(parseGoalLine(".\\MVNW.CMD verify")).toEqual(["verify"]);
    expect(parseTaskLine("Gradlew.BAT build")).toEqual(["build"]);
    // Only a wrapper in the current directory, as `./mvnw` already is.
    expect(parseGoalLine("..\\mvnw verify")).toEqual(["..\\mvnw", "verify"]);
    expect(parseTaskLine(".\\gradlewx build")).toEqual([".\\gradlewx", "build"]);
  });

  it("drops the Maven Daemon command of a typed line", () => {
    expect(parseGoalLine("mvnd clean install")).toEqual(["clean", "install"]);
    for (const command of ["mvnd.cmd", "mvnd.exe", "mvnd.sh", "MVND.CMD"])
      expect(parseGoalLine(`${command} -q verify`)).toEqual(["-q", "verify"]);
    expect(parseGoalLine("mvnd")).toEqual([]);
    // Only as the command, and only by that name.
    expect(parseGoalLine("verify mvnd")).toEqual(["verify", "mvnd"]);
    expect(parseGoalLine("mvnd:goal verify")).toEqual(["mvnd:goal", "verify"]);
    expect(parseGoalLine("mvndx verify")).toEqual(["mvndx", "verify"]);
    // A quoted argument is one word.
    expect(parseGoalLine('"mvn clean" verify')).toEqual(["mvn clean", "verify"]);
    expect(parseGoalLine('"mvn" verify')).toEqual(["verify"]);
  });

  it("completes phases and plugin goals for the last word, history for the whole line", () => {
    const c = goalCompletions("clean te", [surefire], ["clean test -DskipTests"]);
    expect(c.map((x) => x.label)).toEqual(["test", "test-compile"]);
    expect(c[0]!.line).toBe("clean test");
    expect(goalCompletions("sure", [surefire]).map((x) => x.label)).toEqual(["surefire:help", "surefire:test"]);
    expect(goalCompletions("cl", [], ["clean install"]).map((x) => x.label)[0]).toBe("clean install");
    expect(goalCompletions("-D", [surefire])).toEqual([]);
    expect(goalCompletions("mvn clean test ", [surefire]).map((x) => x.label)).not.toContain("test");
    expect(goalCompletions("clean c", []).map((x) => x.label)).not.toContain("clean");
  });
});

describe("Gradle tree and runs", () => {
  const gradle: GradleModel = {
    dir: "",
    projects: [
      {
        path: ":",
        name: "gradle-demo",
        dir: "",
        buildFile: "build.gradle.kts",
        tasks: [
          { name: "wrapper", group: "build setup", description: null },
          { name: "init", group: "build setup", description: null },
        ],
      },
      {
        path: ":app",
        name: "app",
        dir: "app",
        buildFile: "app/build.gradle.kts",
        tasks: [
          { name: "run", group: "application", description: "Runs this project" },
          { name: "compileJava", group: "other", description: null },
          { name: "test", group: "verification", description: null },
          { name: "build", group: "build", description: null },
        ],
      },
      { path: ":libs:core", name: "core", dir: "libs/core", buildFile: null, tasks: [] },
    ],
    javaVersion: null,
    command: "/p/gradlew",
    env: {},
    syncedAt: 1,
    stale: false,
    syncError: null,
  };
  const kids = (n: BuildNode) =>
    gradleChildren(n, [gradle], [runConfig({ id: "g", name: "app [run]", kind: "gradle" })]) ?? [];

  it("nests subprojects and groups tasks, other last", () => {
    const roots = gradleRoots([gradle]);
    expect(labels(roots)).toEqual(["gradle-demo"]);
    expect(labels(kids(roots[0]!))).toEqual(["Tasks", "Run Configurations", "app", "core"]);
    const runs = kids(roots[0]!)[1]!;
    expect(nodeIcon(runs)).toBe("folder");
    expect(nodeIcon(kids(runs)[0]!)).toBe("build-task");
    const app = kids(roots[0]!)[2]!;
    const groups = kids(kids(app)[0]!);
    expect(labels(groups)).toEqual(["application", "build", "verification", "other"]);
    const rootTasks = kids(kids(roots[0]!)[0]!);
    expect(labels(rootTasks)).toEqual(["application", "build", "build setup", "verification", "other"]);
    expect(labels(kids(rootTasks[2]!))).toEqual(["init", "wrapper"]);
    expect(nodeIcon(groups[0]!)).toBe("build-task-group");
  });

  it("lists each task of the whole build once at the root and runs it by plain name", () => {
    const dupes: GradleModel = {
      ...gradle,
      projects: [
        ...gradle.projects,
        {
          path: ":libs:dup",
          name: "dup",
          dir: "libs/dup",
          buildFile: null,
          tasks: [
            { name: "build", group: "build", description: "Assembles and tests this project again." },
            { name: "clean", group: "build", description: "Deletes the build directory." },
          ],
        },
      ],
    };
    const root = gradleRoots([dupes])[0]!;
    const tasksNode = gradleChildren(root, [dupes], [])![0]!;
    const build = gradleChildren(tasksNode, [dupes], [])!.find(
      (n) => n.kind === "taskGroup" && n.group === "build",
    ) as Extract<BuildNode, { kind: "taskGroup" }>;
    const tasks = gradleChildren(build, [dupes], []) as Extract<BuildNode, { kind: "task" }>[];
    // `build` exists in :app and :libs:dup; the root shows it once (IDEA semantics) and every
    // aggregated task belongs to the root, whose plain names run in every project that has it.
    expect(tasks.map((n) => n.task.name)).toEqual(["build", "clean"]);
    expect(tasks.every((n) => n.project.path === ":")).toBe(true);
    expect(tasks[0]!.task.description).toBeNull();
    const config = gradleTaskConfig(dupes, dupes.projects[0]!, ["clean"], { offline: false, skipTests: false });
    expect(config.args).toEqual(["clean"]);
    expect(config.cwd).toBeNull();
  });

  it("keeps included-build tasks out of the main root and runs them by qualified path", () => {
    const tools = {
      path: ":tools",
      build: ":tools",
      name: "tools",
      dir: "tools",
      buildFile: null,
      tasks: [{ name: "publishPlugin", group: "publishing", description: null }],
    };
    const composite = { ...gradle, projects: [...gradle.projects, tools] };
    const tasks = gradleTaskGroups(gradle.projects[0]!, composite).flatMap((group) => group.tasks);
    expect(tasks.map((task) => task.name)).not.toContain("publishPlugin");
    expect(gradleTaskGroups(tools, composite)).toEqual([{ group: "publishing", tasks: tools.tasks }]);
    const config = gradleTaskConfig(composite, tools, ["publishPlugin"], { offline: false, skipTests: false });
    expect(config.args).toEqual([":tools:publishPlugin"]);
  });

  it("runs tasks by path from the build directory", () => {
    const app = gradle.projects[1]!;
    const config = gradleTaskConfig(gradle, app, ["test"], { offline: true, skipTests: false });
    expect(config).toMatchObject({
      name: "app [test]",
      kind: "gradle",
      command: "/p/gradlew",
      args: [":app:test", "--offline"],
      cwd: null,
      // The build model's `JAVA_HOME` comes from Settings; a task must not freeze it (#2433).
      env: {},
      isTest: true,
    });
    expect(
      gradleTaskConfig(gradle, gradle.projects[0]!, ["wrapper"], { offline: false, skipTests: false }).args,
    ).toEqual(["wrapper"]);
    expect(gradleTaskConfig(gradle, app, [":lib:jar", "--info"], { offline: false, skipTests: false }).args).toEqual([
      ":lib:jar",
      "--info",
    ]);
  });

  it("keeps option values of a typed task line unprefixed", () => {
    const app = gradle.projects[1]!;
    const run = (tasks: string[]) => gradleTaskConfig(gradle, app, tasks, { offline: false, skipTests: false });
    // `--tests` filters test classes and `--console` takes a mode: neither value is a task.
    const filtered = run(["test", "--tests", "com.example.FooTest"]);
    expect(filtered.args).toEqual([":app:test", "--tests", "com.example.FooTest"]);
    expect(filtered.name).toBe("app [test]");
    expect(filtered.isTest).toBe(true);
    expect(run(["build", "--console", "plain", "-P", "env=ci", "--max-workers", "2"]).args).toEqual([
      ":app:build",
      "--console",
      "plain",
      "-P",
      "env=ci",
      "--max-workers",
      "2",
    ]);
    expect(run(["dependencyInsight", "--dependency", "guava", "--configuration", "runtimeClasspath"]).args).toEqual([
      ":app:dependencyInsight",
      "--dependency",
      "guava",
      "--configuration",
      "runtimeClasspath",
    ]);
    // A value attached with `=` and a flag without a value leave the next task alone.
    expect(run(["test", "--tests=com.Foo", "--fail-fast", "check"]).args).toEqual([
      ":app:test",
      "--tests=com.Foo",
      "--fail-fast",
      ":app:check",
    ]);
    // A value at the end of the line is not a task either.
    expect(run(["build", "--tests"]).args).toEqual([":app:build", "--tests"]);
    expect(run(["tasks", "--group", "build"]).args).toEqual([":app:tasks", "--group", "build"]);
    // An option-like value is still the value: the task after it is prefixed.
    expect(run(["-P", "--tests", "build"]).args).toEqual(["-P", "--tests", ":app:build"]);
    // The program arguments of `run`.
    expect(run(["run", "--args", "hello"]).args).toEqual([":app:run", "--args", "hello"]);
  });

  it("runs an Android module's unit test task as a test run", () => {
    const android = { ...gradle, projects: gradle.projects.map((p, i) => ({ ...p, android: i === 1 })) };
    const isTest = (task: string, model = android) =>
      gradleTaskConfig(model, model.projects[1]!, [task], { offline: false, skipTests: false }).isTest;
    expect(isTest("testFreeDebugUnitTest")).toBe(true);
    expect(isTest(":app:testDebugUnitTest")).toBe(true);
    // Compiles the tests only.
    expect(isTest("compileDebugUnitTestKotlin")).toBe(false);
    expect(isTest("testFastUnitTest", gradle as typeof android)).toBe(false);
  });

  it("runs a Test task of any name as a test run, as the sync reports it", () => {
    const testTasks = [{ name: "unitTests", sourceFolders: ["app/src/test/java"] }];
    const synced = { ...gradle, projects: gradle.projects.map((p, i) => (i === 1 ? { ...p, testTasks } : p)) };
    const isTest = (project: number, ...tasks: string[]) =>
      gradleTaskConfig(synced, synced.projects[project]!, tasks, { offline: false, skipTests: false }).isTest;
    expect(isTest(1, "unitTests")).toBe(true);
    expect(isTest(0, "checkstyleMain", "checkstyleTest", ":app:unitTests")).toBe(true);
    // A plain name in the root project runs in every project that has the task.
    expect(isTest(0, "unitTests")).toBe(true);
    expect(isTest(0, ":libs:core:unitTests")).toBe(false);
    expect(isTest(1, "checkstyleMain")).toBe(false);
    // Left out of the run.
    expect(isTest(1, "checkstyleMain", "-x", "unitTests")).toBe(false);
    expect(isTest(1, "checkstyleMain", "--exclude-task", ":app:unitTests")).toBe(false);
  });

  it("appends -x test to task runs when Skip Tests is on", () => {
    const app = gradle.projects[1]!;
    const skipped = gradleTaskConfig(gradle, app, ["build"], { offline: false, skipTests: true });
    expect(skipped.args).toEqual([":app:build", "-x", "test"]);
    // Running `test` with Skip Tests on is not a test run for the Run window.
    const test = gradleTaskConfig(gradle, app, ["test"], { offline: false, skipTests: true });
    expect(test.args).toEqual([":app:test", "-x", "test"]);
    expect(test.isTest).toBe(false);
    // A command line that already excludes tests is not changed again (typed task names keep
    // the pre-existing project-path prefix).
    const explicit = gradleTaskConfig(gradle, app, ["build", "-x", "test"], { offline: false, skipTests: true });
    expect(explicit.args).toEqual([":app:build", "-x", ":app:test"]);
    const verbose = gradleTaskConfig(gradle, app, ["build", "--exclude-task", "test"], {
      offline: false,
      skipTests: true,
    });
    expect(verbose.args).toEqual([":app:build", "--exclude-task", ":app:test"]);
    // A build without a `test` task would fail on `-x test`.
    const noTests = {
      ...gradle,
      projects: gradle.projects.map((p) => ({ ...p, tasks: p.tasks.filter((t) => t.name !== "test") })),
    };
    expect(gradleHasTestTask([noTests])).toBe(false);
    expect(
      gradleTaskConfig(noTests, noTests.projects[1]!, ["build"], { offline: false, skipTests: true }).args,
    ).toEqual([":app:build"]);
  });

  it("applies the toolbar toggles to saved configurations started from the tree", () => {
    const saved = runConfig({ id: "g", name: "app [build]", kind: "gradle", args: ["build"] });
    expect(withGradleOptions(saved, { offline: false, skipTests: false }).args).toEqual(["build"]);
    expect(withGradleOptions(saved, { offline: true, skipTests: false }).args).toEqual(["build", "--offline"]);
    expect(withGradleOptions(saved, { offline: true, skipTests: true }).args).toEqual([
      "build",
      "--offline",
      "-x",
      "test",
    ]);
    const excluding = withGradleOptions(runConfig({ ...saved, args: ["build", "-x", "test"] }), {
      offline: false,
      skipTests: true,
    });
    expect(excluding.args).toEqual(["build", "-x", "test"]);
    expect(withGradleOptions(saved, { offline: false, skipTests: true }, false).args).toEqual(["build"]);
  });

  it("keeps identical project paths and tasks of independent builds distinct", () => {
    const builds = ["first", "second"].map((dir) => ({
      ...gradle,
      dir,
      command: `/p/${dir}/gradlew`,
      env: { JAVA_HOME: `/${dir}/jdk` },
      projects: gradle.projects.map((p) => ({ ...p, dir: `${dir}/${p.dir}`.replace(/\/$/, "") })),
    }));
    const roots = gradleRoots(builds);
    expect(new Set(roots.map((n) => n.key)).size).toBe(2);
    const tasks = roots.map((r) => {
      const app = gradleChildren(r, builds, [])!.find((n) => n.kind === "gradleProject" && n.project.path === ":app")!;
      const folder = gradleChildren(app, builds, [])![0]!;
      const group = gradleChildren(folder, builds, [])!.find(
        (n) => n.kind === "taskGroup" && n.group === "verification",
      )!;
      return gradleChildren(group, builds, [])![0]!;
    });
    expect(tasks[0]!.key).not.toBe(tasks[1]!.key);
    const runs = builds.map((b) => gradleTaskConfig(b, b.projects[1]!, ["test"], { offline: true, skipTests: false }));
    expect(runs[0]!.id).not.toBe(runs[1]!.id);
    expect(runs[1]).toMatchObject({
      command: "/p/second/gradlew",
      cwd: "second",
      // The build's `JAVA_HOME` is Settings-derived and stays out of the configuration (#2433).
      env: {},
      args: [":app:test", "--offline"],
    });
    expect(gradleProjectKey(builds[1]!, builds[1]!.projects[1]!)).toBe('gradle:["second",":app"]');
  });

  it("shows run configurations only under their owning linked build", () => {
    const nested = {
      ...gradle,
      dir: "nested",
      projects: gradle.projects.map((p) => ({ ...p, dir: `nested/${p.dir}` })),
    };
    const configs = [
      runConfig({ id: "root", kind: "gradle", cwd: "app" }),
      runConfig({ id: "nested", kind: "gradle", cwd: "nested/app" }),
      runConfig({ id: "absolute", kind: "gradle", cwd: "/p/nested/app" }),
      runConfig({ id: "other", kind: "maven", cwd: "nested" }),
    ];
    expect(gradleRunConfigs(gradle, [gradle, nested], configs, "/p").map((c) => c.id)).toEqual(["root"]);
    expect(gradleRunConfigs(nested, [gradle, nested], configs, "/p").map((c) => c.id)).toEqual(["nested", "absolute"]);
  });

  it("places a saved run under its directly linked root instead of a longer sibling composite", () => {
    const composite = {
      ...gradle,
      dir: "very-long-composite",
      projects: [{ ...gradle.projects[1]!, path: ":b:app", dir: "b/app", build: ":b" }],
    };
    const direct = { ...gradle, dir: "b", projects: [{ ...gradle.projects[1]!, dir: "b/app" }] };
    const saved = runConfig({ id: "saved", kind: "gradle", cwd: "b/app" });
    const builds = [composite, direct];
    expect(gradleRunConfigs(composite, builds, [saved], "/p")).toEqual([]);
    expect(gradleRunConfigs(direct, builds, [saved], "/p")).toEqual([saved]);
  });

  it("completes task names and paths", () => {
    const labelsOf = taskCompletions("ru", gradle).map((c) => c.label);
    expect(labelsOf).toEqual([":app:run"]);
    expect(taskCompletions("clean wr", gradle).map((c) => c.line)).toEqual(["clean wrapper"]);
    expect(taskCompletions("wrapper wr", gradle)).toEqual([]);
    expect(taskCompletions(":app:run ", gradle).map((c) => c.label)).not.toContain(":app:run");
  });

  it("builds before-launch commands for the exact project directory without falling back", () => {
    const project = useProject.getState().project;
    const { model, root } = useBuild.getState();
    const absoluteModule = { ...maven.projects[2]!, dir: "/p/app", pom: "/p/app/pom.xml" };
    useProject.setState({ project: { root: "/p", name: "Demo", trusted: true, isGit: false, settings: {} as never } });
    useBuild.setState({
      model: { maven: { ...maven, projects: [...maven.projects.slice(0, 2), absoluteModule] }, gradle: [gradle] },
      root: "/p",
    });
    try {
      expect(beforeLaunchBuildConfig("maven", 'mvn verify -Dname="demo app"', "app")).toMatchObject({
        cwd: "/p/app",
        command: "/p/mvnw",
        args: ["verify", "-Dname=demo app"],
      });
      expect(beforeLaunchBuildConfig("gradle", "./gradlew build", "app")).toMatchObject({
        command: gradle.command,
        args: [":app:build"],
      });
      expect(beforeLaunchBuildConfig("gradle", ".\\gradlew build", "app")).toMatchObject({ args: [":app:build"] });
      expect(beforeLaunchBuildConfig("maven", ".\\mvnw.cmd verify", "app")).toMatchObject({ args: ["verify"] });
      expect(beforeLaunchBuildConfig("maven", "mvnd verify", "app")).toMatchObject({ args: ["verify"] });
      expect(beforeLaunchBuildConfig("maven", "mvnd", "app")).toBeNull();
      expect(lineTool(".\\mvnw clean")).toBe("maven");
      // Run Anything and the terminal start the daemon itself.
      expect(lineTool("mvnd clean")).toBeNull();
      expect(lineTool(".\\gradlew.bat build")).toBe("gradle");
      expect(lineTool(".\\Mvnw.Cmd clean")).toBe("maven");
      expect(lineTool(".\\mvnwx clean")).toBeNull();
      for (const tool of ["maven", "gradle"] as const) {
        expect(beforeLaunchBuildConfig(tool, "test", "removed")).toBeNull();
        expect(beforeLaunchBuildConfig(tool, "  ", ".")).toBeNull();
      }
    } finally {
      useBuild.setState({ model, root });
      useProject.setState({ project });
    }
  });
});

it.each([
  ["pom.xml", "/workspace/pom.xml"],
  ["module/pom.xml", "/workspace/module/pom.xml"],
  ["/linked/pom.xml", "/linked/pom.xml"],
  ["/workspace/member/pom.xml", "/workspace/member/pom.xml"],
])("resolves the Maven model POM %s at %s", (pom, path) => {
  const projects = [project({ pom })];
  expect(mavenPomAtPath(projects, "/workspace", path)).toBe(pom);
  expect(mavenPomAtPath(projects, "/workspace", "/other/pom.xml")).toBeNull();
});
