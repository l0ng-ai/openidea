import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { allActions, executeAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { BuildModel, ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import {
  menuGroupItems,
  notifications,
  provideEditorService,
  provideNotificationService,
  type EditorService,
} from "@/workbench/contributions";
import { activate } from "./index";
import { SETTINGS_XML_TEMPLATE, mavenUserSettingsFile } from "./settingsXml";
import { useBuild } from "./store";

const fs = vi.hoisted(() => ({
  files: new Map<string, string>(),
  home: "/home/me/",
  failCreate: false,
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => fs.home }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      fsEntryKind: async (path: string) => {
        if (fs.files.has(path)) return "file";
        throw new Error(`not found: ${path}`);
      },
      fsCreateFileBytes: async (path: string, data: string) => {
        if (fs.failCreate) throw new Error("permission denied");
        if (fs.files.has(path)) throw new Error(`already exists: ${path}`);
        fs.files.set(path, atob(data));
      },
      buildSync: async () => ({}),
      runConfigs: async () => [],
    },
  };
});

const model: BuildModel = {
  maven: {
    projects: [
      {
        pom: "pom.xml",
        dir: "",
        groupId: "com.example",
        artifactId: "demo",
        version: "1.0",
        packaging: "jar",
        displayName: "demo",
        parent: null,
        modules: [],
        aggregated: false,
        plugins: [],
        dependencies: [],
        profiles: [],
        javaVersion: 21,
        sourceEncoding: null,
        command: "mvn",
        options: [],
        env: {},
      },
    ],
    profiles: [],
    syncedAt: 1,
    stale: false,
    syncError: null,
  },
  gradle: [],
};

describe("mavenUserSettingsFile", () => {
  it("resolves the configured file as the backend does, else ~/.m2/settings.xml", () => {
    expect(mavenUserSettingsFile("", "/p", "/home/me")).toBe("/home/me/.m2/settings.xml");
    expect(mavenUserSettingsFile("  ", "/p", "/home/me")).toBe("/home/me/.m2/settings.xml");
    expect(mavenUserSettingsFile("~/work/settings.xml", "/p", "/home/me")).toBe("/home/me/work/settings.xml");
    expect(mavenUserSettingsFile("conf/settings.xml", "/p", "/home/me")).toBe("/p/conf/settings.xml");
    expect(mavenUserSettingsFile("/etc/maven/settings.xml", "/p", "/home/me")).toBe("/etc/maven/settings.xml");
    expect(mavenUserSettingsFile("C:\\m2\\settings.xml", "C:/p", "C:/Users/me")).toBe("C:\\m2\\settings.xml");
    // Only `~/` is the home folder, as in the backend.
    expect(mavenUserSettingsFile("~settings.xml", "/p", "/home/me")).toBe("/p/~settings.xml");
  });
});

describe("Open settings.xml", () => {
  let dispose: () => void = () => {};
  const openFile = vi.fn(async () => {});
  const notify = vi.fn();
  let previousNotifications: ReturnType<typeof notifications>;
  const setUserSettings = (userSettings: string) =>
    useProject.setState({
      project: { root: "/p", trusted: true } as ProjectInfo,
      settings: { languages: { java: { maven: { userSettings } } } } as never,
    });

  beforeEach(() => {
    fs.files.clear();
    fs.failCreate = false;
    fs.home = "/home/me/";
    openFile.mockClear();
    notify.mockClear();
    previousNotifications = notifications();
    provideNotificationService({ notify } as never);
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);
    setContext("projectOpen", true);
    setUserSettings("");
    dispose = activate();
    act(() => useBuild.setState({ root: "/p", model }));
  });
  afterEach(() => {
    dispose();
    provideNotificationService(previousNotifications);
    setContext("projectOpen", false);
    setContext("projectRemote", false);
    useProject.setState({ project: null, settings: null } as never);
  });

  const action = () => allActions().find((a) => a.id === "maven.openSettingsXml")!;

  it("is offered for Maven projects in Find Action and on a module's pom.xml, not in remote windows", () => {
    expect(action()).toMatchObject({ title: "Open settings.xml", category: "Maven" });
    expect(isActionEnabled(action())).toBe(true);
    for (const menu of ["editor", "editorTab", "projectView"] as const)
      expect(menuGroupItems(menu, { paths: ["/p/pom.xml"] })).toContainEqual(
        expect.objectContaining({ action: "maven.openSettingsXml" }),
      );
    expect(menuGroupItems("projectView", { paths: ["/p/src/Main.java"] })).toEqual([]);

    setContext("projectRemote", true);
    useRemote.setState({ session: { root: "/p" } as never });
    expect(isActionEnabled(action())).toBe(false);
    expect(menuGroupItems("projectView", { paths: ["/p/pom.xml"] })).not.toContainEqual(
      expect.objectContaining({ action: "maven.openSettingsXml" }),
    );
    useRemote.setState({ session: null });
    setContext("projectRemote", false);
    act(() => useBuild.setState({ model: { maven: null, gradle: [] } }));
    expect(isActionEnabled(action())).toBe(false);
  });

  it("opens an existing ~/.m2/settings.xml without touching it", async () => {
    fs.files.set("/home/me/.m2/settings.xml", "<settings><offline>true</offline></settings>");
    await executeAction("maven.openSettingsXml");
    expect(openFile).toHaveBeenCalledWith("/home/me/.m2/settings.xml");
    expect(fs.files.get("/home/me/.m2/settings.xml")).toBe("<settings><offline>true</offline></settings>");
  });

  it("creates a missing file from IDEA's template, then opens it", async () => {
    await executeAction("maven.openSettingsXml");
    expect(fs.files.get("/home/me/.m2/settings.xml")).toBe(SETTINGS_XML_TEMPLATE);
    expect(SETTINGS_XML_TEMPLATE).toContain('<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"');
    expect(openFile).toHaveBeenCalledWith("/home/me/.m2/settings.xml");
  });

  it("opens the file in the IDE's path form on Windows", async () => {
    fs.home = "C:\\Users\\me\\";
    fs.files.set("C:/Users/me/.m2/settings.xml", "<settings/>");
    await executeAction("maven.openSettingsXml");
    expect(openFile).toHaveBeenCalledWith("C:/Users/me/.m2/settings.xml");
  });

  it("uses the user settings file chosen in Settings › Maven", async () => {
    setUserSettings("conf/settings.xml");
    fs.files.set("/home/me/.m2/settings.xml", "<settings/>");
    await executeAction("maven.openSettingsXml");
    expect(fs.files.get("/p/conf/settings.xml")).toBe(SETTINGS_XML_TEMPLATE);
    expect(openFile).toHaveBeenCalledWith("/p/conf/settings.xml");
  });

  it("reports a file it cannot create and opens nothing", async () => {
    fs.failCreate = true;
    await executeAction("maven.openSettingsXml");
    expect(openFile).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        title: "Cannot create settings.xml",
        body: "/home/me/.m2/settings.xml: permission denied",
      }),
    );
  });
});
