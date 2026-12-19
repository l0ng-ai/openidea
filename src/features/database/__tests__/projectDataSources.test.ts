import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workbench/contributions")>();
  return { ...actual, notifications: () => ({ notify: ui.notify }) };
});
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/me" }));

import type { DataSource, ProjectInfo } from "@/bindings";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { newIdeaDataSources, offerProjectDataSources } from "../projectDataSources";

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="DataSourceManagerImpl" format="xml" multifile-model="true">
    <data-source source="LOCAL" name="app@localhost" uuid="AAAA-1">
      <driver-ref>postgresql</driver-ref>
      <jdbc-url>jdbc:postgresql://localhost:5432/app</jdbc-url>
    </data-source>
    <data-source source="LOCAL" name="cache" uuid="bbbb-2">
      <driver-ref>sqlite.xerial</driver-ref>
      <jdbc-url>jdbc:sqlite:$PROJECT_DIR$/data/cache.db</jdbc-url>
    </data-source>
  </component>
</project>`;
const LOCAL_XML = `<project version="4">
  <component name="dataSourceStorageLocal">
    <data-source name="app@localhost" uuid="aaaa-1"><user-name>dev</user-name></data-source>
  </component>
</project>`;

let files: Record<string, string>;
let saved: DataSource[][];
let existing: DataSource[];

function project(root: string, trusted = true): ProjectInfo {
  return { name: "app", displayName: "app", root, trusted, isGit: false, settings: {} } as unknown as ProjectInfo;
}

beforeEach(() => {
  localStorage.clear();
  ui.notify.mockReset();
  files = { "/work/app/.idea/dataSources.xml": XML, "/work/app/.idea/dataSources.local.xml": LOCAL_XML };
  saved = [];
  existing = [];
  vi.spyOn(commands, "fsReadText").mockImplementation(async (path) =>
    path in files ? ok(files[path]!) : ({ status: "error", error: { kind: "notFound", message: path } } as never),
  );
  vi.spyOn(commands, "dbSources").mockImplementation(async () => ok(existing) as never);
  vi.spyOn(commands, "dbConnected").mockResolvedValue(ok([]) as never);
  vi.spyOn(commands, "dbSaveSources").mockImplementation(async (sources) => {
    saved.push(sources as DataSource[]);
    existing = sources as DataSource[];
    return ok(null) as never;
  });
});

afterEach(() => {
  useProject.setState({ project: null, lightEdit: false });
  vi.restoreAllMocks();
});

describe("project data sources", () => {
  it("reads .idea/dataSources.xml as project sources with local user names and $PROJECT_DIR$ paths", async () => {
    const sources = await newIdeaDataSources("/work/app", "/home/me");
    expect(sources.map((s) => [s.id, s.name, s.driver, s.user, s.file ?? s.host, s.global])).toEqual([
      ["jetbrains-aaaa-1", "app@localhost", "postgres", "dev", "localhost", false],
      ["jetbrains-bbbb-2", "cache", "sqlite", "", "/work/app/data/cache.db", false],
    ]);
  });

  it("offers nothing without the file, or once the project lists every source", async () => {
    expect(await newIdeaDataSources("/work/other")).toEqual([]);
    existing = (await newIdeaDataSources("/work/app")).map((s) => ({ ...s }));
    expect(await newIdeaDataSources("/work/app")).toEqual([]);
  });

  it("imports on request, and neither offers nor adds the same sources when the project opens again", async () => {
    const off = offerProjectDataSources();
    useProject.setState({ project: project("/work/app") });
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledTimes(1));
    const offer = ui.notify.mock.calls[0]![0];
    expect(offer.body).toContain("app@localhost, cache");
    offer.actions[0].run();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.map((s) => s.id)).toEqual(["jetbrains-aaaa-1", "jetbrains-bbbb-2"]);

    useProject.setState({ project: null });
    useProject.setState({ project: project("/work/app") });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ui.notify).toHaveBeenCalledTimes(1);
    off();
  });

  it("does not offer ignored sources again, and waits for the project to be trusted", async () => {
    const off = offerProjectDataSources();
    useProject.setState({ project: project("/work/app", false) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ui.notify).not.toHaveBeenCalled();
    useProject.setState({ project: project("/work/app") });
    await vi.waitFor(() => expect(ui.notify).toHaveBeenCalledTimes(1));
    ui.notify.mock.calls[0]![0].actions[1].run();

    useProject.setState({ project: null });
    useProject.setState({ project: project("/work/app") });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ui.notify).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
    off();
  });
});
