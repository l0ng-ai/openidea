import { describe, expect, it, vi, afterEach } from "vitest";
import { useState } from "react";
import { render, screen, waitFor, cleanup, fireEvent, within } from "@testing-library/react";
import { newConfigOfType, missingParams } from "./types";
import { validateConfig } from "./configs";
import {
  TOMCAT_BUILD_TASK,
  buildTomcatArtifact,
  isTomcatStartupLine,
  syncTomcatOutputs,
  tomcatBrowserUrl,
  tomcatDeploymentConfigs,
  tomcatDeployments,
  tomcatType,
  withTomcatDeployments,
  type TomcatDeployment,
} from "./tomcat";
import { followLaunchBuild, useBuildRun } from "@/features/build/store";
import { registerLaunchBuildFollower } from "@/workbench/contributions";
import { useTasks } from "@/workbench/tasks";
import { jdwpLaunch } from "./javaDebug";
import { TomcatSettings } from "./TomcatSettings";
import { typeRows } from "./AddConfigPopup";
import { commands, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = null;
  },
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  commands: {
    runTomcatHome: vi.fn(async () => ({
      status: "ok",
      data: {
        version: "Apache Tomcat/10.1.61",
        libraries: [
          "/opt/homebrew/opt/tomcat/libexec/lib/jsp-api.jar",
          "/opt/homebrew/opt/tomcat/libexec/lib/servlet-api.jar",
        ],
      },
    })),
    runTomcatInstallations: vi.fn(async () => ({
      status: "ok",
      data: [
        {
          path: "/opt/homebrew/opt/tomcat/libexec",
          version: "Apache Tomcat/10.1.61",
          libraries: [
            "/opt/homebrew/opt/tomcat/libexec/lib/jsp-api.jar",
            "/opt/homebrew/opt/tomcat/libexec/lib/servlet-api.jar",
          ],
        },
      ],
    })),
    runTomcatArtifacts: vi.fn(async () => ({
      status: "ok",
      data: [
        { id: "maven:pom.xml", name: "hello", module: "", tool: "maven" },
        { id: "maven:web/pom.xml", name: "web", module: "web", tool: "maven" },
      ],
    })),
    javaResolveLaunch: vi.fn(async () => ({
      status: "ok",
      data: {
        build: "succeeded",
        classPaths: ["/p/web/target/classes", "/m2/lib.jar"],
        outputDirs: ["/p/web/target/classes"],
        writtenClasses: ["/p/web/target/classes/A.class"],
        pathListSeparator: ":",
      },
    })),
    runTomcatSync: vi.fn(async () => ({
      status: "ok",
      data: { synced: true, reload: false, changedClasses: ["/p/web/target/classes/Changed.class"] },
    })),
    runTomcatBuild: vi.fn(async () => ({ status: "ok", data: null })),
  },
}));
afterEach(cleanup);

// The build feature registers it on activation.
registerLaunchBuildFollower(followLaunchBuild);
describe("Tomcat Local", () => {
  it("uses the shared list and keeps the default artifact build removable and reorderable", async () => {
    const initial = newConfigOfType(tomcatType, []);
    initial.params = { ...initial.params, tomcatHome: "/tomcat" };
    const change = vi.fn();
    function Form() {
      const [config, setConfig] = useState(initial);
      return (
        <TomcatSettings
          config={config}
          onChange={(next) => {
            change(next);
            setConfig(next);
          }}
        />
      );
    }
    render(<Form />);
    await screen.findByText(/Apache Tomcat\/10\.1\.61/);
    const list = within(screen.getByRole("list", { name: "Before launch tasks" }));
    expect(list.getByRole("button", { name: /^1\.\s?Build$/ })).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: "Add task" }));
    expect(screen.queryByRole("menuitem", { name: "Run Maven Goal" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Run Gradle Task" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Run Shell Command" }));
    fireEvent.change(list.getByRole("textbox", { name: "Before launch command 1" }), {
      target: { value: "make prep" },
    });
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        beforeLaunch: [
          { kind: "command", target: "make prep" },
          { kind: TOMCAT_BUILD_TASK, target: "" },
        ],
        params: expect.objectContaining({ buildArtifact: "true" }),
      }),
    );
    fireEvent.click(list.getByRole("button", { name: /^2\.\s?Build$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move Up" }));
    const build = list.getByRole("button", { name: /^1\.\s?Build$/ });
    fireEvent.click(
      within(build.closest('[role="listitem"]') as HTMLElement).getByRole("button", { name: "Remove Task" }),
    );
    expect(change).toHaveBeenLastCalledWith(
      expect.objectContaining({
        beforeLaunch: [{ kind: "command", target: "make prep" }],
        params: expect.objectContaining({ buildArtifact: "false" }),
      }),
    );
    fireEvent.click(list.getByRole("button", { name: "Add task" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Build" }));
    expect(list.getByRole("button", { name: /^2\.\s?Build$/ })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Focus tool window" })).toBeTruthy();
  });
  it("keeps the HTTP port empty while the user retypes it (#8967)", () => {
    const initial = newConfigOfType(tomcatType, []);
    initial.params = { ...initial.params, tomcatHome: "/tomcat" };
    function Form() {
      const [config, setConfig] = useState(initial);
      return <TomcatSettings config={config} onChange={setConfig} />;
    }
    render(<Form />);
    const port = screen.getByRole("textbox", { name: "HTTP port" }) as HTMLInputElement;
    expect(port.value).toBe("8080");
    // Deleting the last digit used to fall back to the default and put "8080" back.
    fireEvent.change(port, { target: { value: "" } });
    expect(port.value).toBe("");
    fireEvent.change(port, { target: { value: "9" } });
    expect(port.value).toBe("9");
    fireEvent.change(port, { target: { value: "9090" } });
    expect(port.value).toBe("9090");
    cleanup();
  });

  it("offers Enhanced class redefinition", () => {
    const seen: (string | undefined)[] = [];
    function Form() {
      const [config, setConfig] = useState(newConfigOfType(tomcatType, []));
      seen.push(config.params?.enhancedClassRedefinition);
      return <TomcatSettings config={config} onChange={setConfig} />;
    }
    render(<Form />);
    const option = screen.getByRole("checkbox", { name: "Enhanced class redefinition" }) as HTMLInputElement;
    expect(option.checked).toBe(false);
    fireEvent.click(option);
    expect(option.checked).toBe(true);
    expect(seen.at(-1)).toBe("true");
    cleanup();
  });

  it("saves the artifact Build next to build tool steps", () => {
    const config = newConfigOfType(tomcatType, []);
    const beforeLaunch = [
      { kind: "maven", target: "validate", projectDir: "prep" },
      { kind: "gradle", target: "prepareRelease", projectDir: "gradle-prep" },
      { kind: TOMCAT_BUILD_TASK, target: "" },
    ];
    expect(validateConfig({ ...config, beforeLaunch }).beforeLaunch).toBeUndefined();
    expect(validateConfig({ ...config, beforeLaunch: [{ kind: "maven", target: " " }] }).beforeLaunch).toBeDefined();
  });

  it("offers a Tomcat Server configuration grouped under Servers with build and browser defaults", () => {
    const config = newConfigOfType(tomcatType, []);
    expect(config.params).toMatchObject({
      httpPort: "8080",
      deployment: "artifact",
      buildArtifact: "true",
      openBrowser: "true",
    });
    expect(config.debugAdapter).toBe("java-debug");
    expect(typeRows([tomcatType], "")).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Servers" })]));
    expect(missingParams(config, tomcatType)).toHaveProperty("tomcatHome");
  });
  it("validates ports and context paths and supports manually chosen web roots", () => {
    const config = newConfigOfType(tomcatType, []);
    config.params = {
      ...config.params,
      tomcatHome: "/tomcat",
      deployment: "directory",
      deploymentPath: "/legacy/WebContent",
      contextPath: "/app",
      httpPort: "18080",
    };
    expect(missingParams(config, tomcatType)).toEqual({});
    expect(tomcatBrowserUrl(config)).toBe("http://localhost:18080/app/");
    config.params.contextPath = "/";
    expect(tomcatBrowserUrl(config)).toBe("http://localhost:18080/");
    config.params.httpPort = "65536";
    config.params.contextPath = "/../app";
    expect(missingParams(config, tomcatType)).toHaveProperty("httpPort");
    expect(missingParams(config, tomcatType)).toHaveProperty("contextPath");
  });
  it("debugs through a Tomcat JDWP launch without treating an archive as a main program", () => {
    const config = newConfigOfType(tomcatType, []);
    const debug = jdwpLaunch(config)!;
    expect(debug.command).toBe("catalina");
    expect(debug.args).toEqual(["run"]);
    expect(debug.params?.tomcatDebug).toBe("true");
    expect(debug.env.JAVA_TOOL_OPTIONS).toBeUndefined();
  });
  it("shows the installation version and defaults to the project's WAR module", async () => {
    const config = newConfigOfType(tomcatType, []);
    config.params = { ...config.params, tomcatHome: "/tomcat" };
    const change = vi.fn();
    render(<TomcatSettings config={config} onChange={change} />);
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({ artifact: "maven:pom.xml", contextPath: "/hello" }),
        }),
      ),
    );
    expect(await screen.findByText(/Apache Tomcat\/10\.1\.61/)).toBeTruthy();
  });
  it.each(["war", "directory"])(
    "does not replace a configured %s deployment during artifact discovery",
    async (deployment) => {
      const config = newConfigOfType(tomcatType, []);
      config.params = { ...config.params, deployment, deploymentPath: "/external/app", tomcatHome: "/tomcat" };
      const change = vi.fn();
      render(<TomcatSettings config={config} onChange={change} />);
      await screen.findByText(/Apache Tomcat\/10\.1\.61/);
      expect(change).not.toHaveBeenCalled();
    },
  );
  it("validates server ports and supports custom CATALINA_BASE, context descriptor, and instance options", () => {
    const config = newConfigOfType(tomcatType, []);
    config.params = {
      ...config.params,
      tomcatHome: "/tomcat",
      tomcatBase: "/custom/base",
      contextDescriptor: "/project/conf/context.xml",
      deployTomcatApps: "true",
      preserveSessions: "true",
      httpPort: "8080",
      httpsPort: "8443",
      jmxPort: "1099",
      ajpPort: "8009",
      shutdownPort: "8005",
    };
    expect(missingParams(config, tomcatType)).toEqual({});
    config.params.httpsPort = "70000";
    config.params.jmxPort = "0";
    config.params.ajpPort = "abc";
    config.params.shutdownPort = "99999";
    const errors = missingParams(config, tomcatType);
    expect(errors).toHaveProperty("httpsPort");
    expect(errors).toHaveProperty("jmxPort");
    expect(errors).toHaveProperty("ajpPort");
    expect(errors).toHaveProperty("shutdownPort");
  });
  it("auto-selects a detected local Tomcat installation when tomcatHome is blank", async () => {
    const config = newConfigOfType(tomcatType, []);
    const change = vi.fn();
    render(<TomcatSettings config={config} onChange={change} />);
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({ tomcatHome: "/opt/homebrew/opt/tomcat/libexec" }),
        }),
      ),
    );
    await waitFor(() =>
      expect(change.mock.calls.at(-1)?.[0].params).toMatchObject({
        tomcatHome: "/opt/homebrew/opt/tomcat/libexec",
        artifact: "maven:pom.xml",
      }),
    );
    expect(await screen.findByLabelText("Application server")).toBeTruthy();
  });
  it("opens Application Servers via Configure..., displays libraries, and switches between supported tabs", async () => {
    const config = newConfigOfType(tomcatType, []);
    const change = vi.fn();
    render(<TomcatSettings config={config} onChange={change} />);
    expect(screen.getByText("Warning: No artifacts configured")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fix" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Configure..." }));
    expect(await screen.findByText("Application Servers")).toBeTruthy();
    expect(await screen.findByText(/jsp-api\.jar/)).toBeTruthy();
    expect(await screen.findByText(/servlet-api\.jar/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add Application Server" }));
    expect(await screen.findByText("The selected directory is not a valid Tomcat home")).toBeTruthy();
    expect(screen.getByText("Tomcat base directory path is not specified")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New server Tomcat Home"), {
      target: { value: "/opt/homebrew/opt/tomcat/libexec" },
    });
    const cancelBtns = screen.getAllByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtns[cancelBtns.length - 1]!);

    const nameInput = screen.getByLabelText("Server name");
    fireEvent.change(nameInput, { target: { value: "Tomcat10" } });
    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          serverName: "Tomcat10",
          tomcatHome: "/opt/homebrew/opt/tomcat/libexec",
        }),
      }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Deployment" }));
    expect(screen.getByText("Deploy at the server startup")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Logs" }));
    expect(screen.getByLabelText("Console output file")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Code Coverage" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Startup/Connection" }));
    expect(screen.getByRole("option", { name: "Debug" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Run VisualGC" })).toBeNull();
    expect(screen.getByLabelText("Startup script")).toBeTruthy();
    expect(screen.getByText("Environment Variables")).toBeTruthy();
  });
  it("clears the selected server when all application server profiles are removed", async () => {
    localStorage.clear();
    const config = newConfigOfType(tomcatType, []);
    config.params = {
      ...config.params,
      tomcatHome: "/opt/homebrew/opt/tomcat/libexec",
      serverName: "Tomcat",
      tomcatBase: "/custom/base",
      tomcatLibraries: "/custom/lib.jar",
    };
    const change = vi.fn();
    render(<TomcatSettings config={config} onChange={change} />);
    await screen.findByText(/Apache Tomcat\/10\.1\.61/);
    fireEvent.click(screen.getByRole("button", { name: "Configure..." }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Application Server" }));
    expect(screen.getByText("No application server selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    const params = change.mock.calls.at(-1)?.[0].params;
    expect(params).not.toHaveProperty("tomcatHome");
    expect(params).not.toHaveProperty("serverName");
    expect(params).not.toHaveProperty("tomcatBase");
    expect(params).not.toHaveProperty("tomcatLibraries");
    expect(JSON.parse(localStorage.getItem("openidea.tomcat.servers.v1")!)).toEqual([]);
  });
  it("keeps Debug environment overrides separate from the backend JDWP agent", () => {
    const config = newConfigOfType(tomcatType, []);
    const change = vi.fn();
    render(<TomcatSettings config={config} onChange={change} />);
    expect(screen.getByRole("button", { name: "Browser" }).textContent).toContain("Default");
    expect(screen.queryByLabelText("with JavaScript debugger")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Startup/Connection" }));
    fireEvent.click(screen.getByRole("option", { name: "Debug" }));
    expect(screen.queryByDisplayValue(/agentlib:jdwp/)).toBeNull();
    fireEvent.click(
      within(screen.getByRole("toolbar", { name: "Startup environment variables" })).getByRole("button", {
        name: "Add",
      }),
    );
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ startupEnvDebug: "VAR_1=" }),
      }),
    );
  });
  it.each([undefined, false, true])("inherits the tool window setting unless overridden (%s)", (override) => {
    const previous = useProject.getState().settings;
    useProject.setState({ settings: { run: { showOnStart: false } } as never });
    try {
      const config = { ...newConfigOfType(tomcatType, []), openToolWindow: override };
      render(<TomcatSettings config={config} onChange={() => {}} />);
      expect((screen.getByRole("checkbox", { name: "Activate tool window" }) as HTMLInputElement).checked).toBe(
        override ?? false,
      );
    } finally {
      cleanup();
      useProject.setState({ settings: previous });
    }
  });
  it("reports an invalid installation in the form", async () => {
    vi.mocked(commands.runTomcatHome).mockRejectedValueOnce(new Error("missing catalina.jar"));
    const config = newConfigOfType(tomcatType, []);
    config.params = { ...config.params, tomcatHome: "/missing" };
    render(<TomcatSettings config={config} onChange={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid Tomcat installation");
  });
});

describe("updating a running Tomcat deployment", () => {
  const config = (params: Record<string, string>) => ({ ...newConfigOfType(tomcatType, []), id: "t", params });

  it("compiles the selected WAR module and copies its outputs instead of rebuilding the WAR", async () => {
    const c = config({ deployment: "artifact", artifact: "maven:web/pom.xml" });
    expect(await syncTomcatOutputs(c, false)).toEqual({
      // Only the class the sync wrote: the build reported `/p/web/target/classes/A.class` as
      // written too, but that class did not change.
      classFiles: ["/p/web/target/classes/Changed.class"],
      outputDirs: ["/p/web/target/classes"],
      reload: false,
    });
    expect(commands.javaResolveLaunch).toHaveBeenCalledWith(
      "web",
      false,
      "make",
      expect.anything(),
      false,
      false,
      expect.anything(),
    );
    expect(commands.runTomcatSync).toHaveBeenCalledWith(c, "web", ["/p/web/target/classes", "/m2/lib.jar"], false);
  });

  it("reports no class files when the sync wrote none, even if the build wrote classes", async () => {
    const c = config({ deployment: "artifact", artifact: "maven:web/pom.xml" });
    vi.mocked(commands.runTomcatSync).mockResolvedValueOnce({
      status: "ok",
      data: { synced: true, reload: false, changedClasses: [] },
    } as never);
    expect(await syncTomcatOutputs(c, false)).toEqual({
      classFiles: [],
      outputDirs: ["/p/web/target/classes"],
      reload: false,
    });
  });

  it("propagates the reload flag and falls back when an archive cannot be patched", async () => {
    const c = config({ deployment: "artifact", artifact: "maven:web/pom.xml" });
    vi.mocked(commands.runTomcatSync).mockResolvedValueOnce({
      status: "ok",
      data: { synced: true, reload: true, changedClasses: [] },
    } as never);
    expect(await syncTomcatOutputs(c, false)).toEqual({
      classFiles: [],
      outputDirs: ["/p/web/target/classes"],
      reload: true,
    });
    vi.mocked(commands.runTomcatSync).mockResolvedValueOnce({
      status: "ok",
      data: { synced: false, reload: false, changedClasses: [] },
    } as never);
    expect(await syncTomcatOutputs(c, false)).toBe(false);
  });

  it("leaves WAR files, exploded directories and failed compilations to the WAR path", async () => {
    vi.mocked(commands.runTomcatSync).mockClear();
    expect(await syncTomcatOutputs(config({ deployment: "war" }), true)).toBe(false);
    vi.mocked(commands.javaResolveLaunch).mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable" },
    } as never);
    expect(await syncTomcatOutputs(config({ deployment: "artifact" }), true)).toBe(false);
    expect(commands.runTomcatSync).not.toHaveBeenCalled();
    vi.mocked(commands.javaResolveLaunch).mockResolvedValueOnce({
      status: "ok",
      data: { build: "withErrors", classPaths: [] },
    } as never);
    await expect(syncTomcatOutputs(config({ deployment: "artifact" }), false)).rejects.toThrow();
  });
});

describe("several Tomcat deployments", () => {
  const base = () => ({ ...newConfigOfType(tomcatType, []), id: "t", cwd: "web" });
  const web: TomcatDeployment = {
    deployment: "artifact",
    artifact: "maven:web/pom.xml",
    artifactName: "web",
    contextPath: "/web",
    module: "web",
  };
  const service: TomcatDeployment = {
    deployment: "artifact",
    artifact: "maven:pom.xml",
    artifactName: "hello",
    contextPath: "/hello",
    module: "hello",
  };

  it("keeps the first deployment in the config's own params and the others as a list", () => {
    const c = withTomcatDeployments(base(), [web, service]);
    expect(c.cwd).toBe("web");
    expect(c.params).toMatchObject({ deployment: "artifact", artifact: "maven:web/pom.xml", contextPath: "/web" });
    expect(JSON.parse(c.params!.extraDeployments!)).toEqual([service]);
    expect(tomcatDeployments(c)).toEqual([web, service]);
    // Removing the first promotes the next one.
    const promoted = withTomcatDeployments(c, [service]);
    expect(promoted.cwd).toBe("hello");
    expect(promoted.params).toMatchObject({ artifact: "maven:pom.xml", contextPath: "/hello" });
    expect(promoted.params?.extraDeployments).toBeUndefined();
    expect(tomcatDeployments(withTomcatDeployments(c, []))).toEqual([]);
  });

  it("reads a single-deployment config from before the list unchanged", () => {
    const c = { ...base(), params: { deployment: "war", deploymentPath: "/x/app.war", contextPath: "/app" } };
    expect(tomcatDeployments(c)).toEqual([
      { deployment: "war", deploymentPath: "/x/app.war", contextPath: "/app", module: "web" },
    ]);
  });

  it("builds and syncs every artifact deployment as a config of its own", async () => {
    const c = withTomcatDeployments(base(), [web, service]);
    const [first, second] = tomcatDeploymentConfigs(c);
    expect(first).toBe(c);
    expect(second?.cwd).toBe("hello");
    expect(second?.params).toMatchObject({ artifact: "maven:pom.xml", deploymentIndex: "1" });
    expect(second?.params?.extraDeployments).toBeUndefined();
    vi.mocked(commands.runTomcatSync).mockClear();
    expect(await syncTomcatOutputs(c, false)).toEqual({
      classFiles: ["/p/web/target/classes/Changed.class"],
      outputDirs: ["/p/web/target/classes"],
      reload: false,
    });
    expect(commands.runTomcatSync).toHaveBeenCalledTimes(2);
    expect(vi.mocked(commands.runTomcatSync).mock.calls[1]?.[0]).toEqual(second);
  });

  it("adds deployments to the list instead of replacing the first", async () => {
    const change = vi.fn();
    const c = withTomcatDeployments({ ...base(), params: { ...base().params, tomcatHome: "/tomcat" } }, [web]);
    render(<TomcatSettings config={c} onChange={change} />);
    await screen.findByText(/Apache Tomcat\/10\.1\.61/);
    await waitFor(() => expect(commands.runTomcatArtifacts).toHaveBeenCalled());
    await Promise.resolve();
    fireEvent.click(screen.getByRole("tab", { name: "Deployment" }));
    expect(screen.getAllByRole("option")).toHaveLength(1);
    const toolbar = screen.getByRole("toolbar", { name: "Deploy at the server startup" });
    fireEvent.click(within(toolbar).getAllByRole("button")[0]!);
    await waitFor(() => expect(change).toHaveBeenCalled());
    const next = change.mock.lastCall![0] as RunConfig;
    expect(tomcatDeployments(next).map((d) => d.artifact)).toEqual(["maven:web/pom.xml", "maven:pom.xml"]);
  });

  it("opens Project Structure › Artifacts from Fix when nothing can be deployed, then deploys the new artifact", async () => {
    const opened: unknown[] = [];
    const dispose = registerActions([
      { id: "file.projectStructure", title: "Project Structure…", run: ({ arg }) => void opened.push(arg) },
    ]);
    const artifacts = vi.mocked(commands.runTomcatArtifacts);
    artifacts.mockResolvedValueOnce({ status: "ok", data: [] });
    try {
      const change = vi.fn();
      render(<TomcatSettings config={newConfigOfType(tomcatType, [])} onChange={change} />);
      await waitFor(() => expect(artifacts).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      fireEvent.click(screen.getByRole("button", { name: "Fix" }));
      expect(opened).toEqual(["artifacts"]);
      // Applying Project Structure lists the IDE-built artifact; it becomes the deployment.
      artifacts.mockResolvedValueOnce({
        status: "ok",
        data: [{ id: "project:legacy:war exploded", name: "legacy", module: "", tool: "project" }],
      });
      useProject.setState((s) => ({
        settings: {
          ...(s.settings ?? {}),
          projectStructure: { artifacts: [{ name: "legacy:war exploded", kind: "warExploded" }] },
        } as never,
      }));
      await waitFor(() =>
        expect(change.mock.calls.at(-1)?.[0].params).toMatchObject({ artifact: "project:legacy:war exploded" }),
      );
    } finally {
      dispose();
    }
  });
});

describe("Tomcat launch build progress and startup detection", () => {
  it("streams build events to the status bar, Build window, and console report", async () => {
    useTasks.setState({ tasks: [] });
    const reported: string[] = [];
    vi.mocked(commands.runTomcatBuild).mockImplementationOnce(async (_config, _request, channel) => {
      channel.onmessage?.({ kind: "started", system: "javac", title: "EJSH:war exploded" });
      channel.onmessage?.({ kind: "progress", message: "Compiling 2 changed Java file(s)…", fraction: null });
      channel.onmessage?.({ kind: "step", command: "Lay out out/artifacts/EJSH_war_exploded", cwd: "/p" });
      expect(useTasks.getState().tasks.some((t) => t.message === "Compiling 2 changed Java file(s)…")).toBe(true);
      expect(useBuildRun.getState().status).toBe("running");
      return { status: "ok", data: null };
    });
    const c = {
      ...newConfigOfType(tomcatType, []),
      id: "t-prog",
      name: "Tomcat 10",
      params: { deployment: "artifact", artifact: "project:EJSH:war exploded", buildArtifact: "true" },
    };
    await buildTomcatArtifact(c, { report: (text) => reported.push(text) });
    expect(reported).toEqual(["Lay out out/artifacts/EJSH_war_exploded\n"]);
    expect(useBuildRun.getState().status).toBe("success");
    expect(vi.mocked(commands.runTomcatBuild)).toHaveBeenLastCalledWith(c, expect.anything(), expect.anything(), false);
  });

  it("detects localized Tomcat startup messages and ignores failure lines", () => {
    expect(isTomcatStartupLine("Server startup in [1234] milliseconds")).toBe(true);
    expect(
      isTomcatStartupLine(
        "02-Dec-2026 10:00:00.000 信息 [main] org.apache.catalina.startup.Catalina.start 服务器在[4,567]毫秒内启动",
      ),
    ).toBe(true);
    expect(isTomcatStartupLine("信息: 服务器在 1234 毫秒内启动")).toBe(true);
    expect(isTomcatStartupLine("严重 [main] org.apache.catalina.startup.Catalina.start 必需的服务组件启动失败")).toBe(
      false,
    );
    expect(isTomcatStartupLine("SEVERE: Server startup in [1234] milliseconds timed out")).toBe(false);
    expect(isTomcatStartupLine("Starting service [Catalina]")).toBe(false);
  });

  it("waits for the start line, not the earlier initialization line (#10806)", () => {
    // Tomcat 9 in Chinese: the connector binds and the server initializes long before deployment ends.
    expect(
      isTomcatStartupLine(
        "17-Dec-2026 09:28:57.140 信息 [main] org.apache.catalina.startup.Catalina.load 服务器在[1062]毫秒内初始化",
      ),
    ).toBe(false);
    expect(isTomcatStartupLine("信息: 服务器在 1062 毫秒内初始化")).toBe(false);
    expect(isTomcatStartupLine("情報: 伺服器在 [1062] 毫秒內初始化")).toBe(false);
    expect(isTomcatStartupLine("정보: 서버가 [1062] 밀리초 내에 초기화되었습니다.")).toBe(false);
    expect(
      isTomcatStartupLine(
        "17-Dec-2026 09:29:47.254 信息 [main] org.apache.catalina.startup.Catalina.start [50112]毫秒后服务器启动",
      ),
    ).toBe(true);
    expect(isTomcatStartupLine("信息: [50112]毫秒后服务器启动")).toBe(true);
    expect(isTomcatStartupLine("情報: 伺服器在 [4567] 毫秒內啟動")).toBe(true);
    expect(isTomcatStartupLine("정보: 서버가 [4567] 밀리초 내에 시작되었습니다.")).toBe(true);
    expect(
      isTomcatStartupLine(
        "INFO [main] org.apache.catalina.startup.Catalina.load Server initialization in [1062] milliseconds",
      ),
    ).toBe(false);
  });

  it("offers Enhanced class redefinition for Debug without changing the run command", () => {
    expect(tomcatType.fields.find((field) => field.key === "enhancedClassRedefinition")).toMatchObject({
      control: "checkbox",
    });
    expect(tomcatType.commandLine({ enhancedClassRedefinition: "true" })).toEqual(
      tomcatType.commandLine({ enhancedClassRedefinition: "false" }),
    );
  });

  it("trims browserUrl and normalizes trailing slashes on contextPath", () => {
    const c = {
      ...newConfigOfType(tomcatType, []),
      params: { httpPort: "9090", contextPath: "/app/", browserUrl: "  " },
    };
    expect(tomcatBrowserUrl(c)).toBe("http://localhost:9090/app/");
    c.params.browserUrl = "  http://127.0.0.1:9090/custom  ";
    expect(tomcatBrowserUrl(c)).toBe("http://127.0.0.1:9090/custom");
  });

  it("exposes a per-configuration Browser selector beside Open browser after launch", () => {
    const browserField = tomcatType.fields.find((f) => f.key === "browser");
    expect(browserField).toMatchObject({ key: "browser", label: "Browser", control: "select" });
    expect(browserField?.options).toEqual([{ value: "", label: "Default" }]);
  });
});
