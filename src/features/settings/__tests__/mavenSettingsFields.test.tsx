import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { stage, stagedValue, useSettingsDialog } from "../model/staging";

/** What `mavenLocalRepository` resolves, per (home, userSettings). */
const resolve = vi.hoisted(() => vi.fn<(home: string | null, settings: string | null) => Promise<unknown>>());
/** Paths `fsEntryKind` finds. */
const entries = vi.hoisted(() => ({}) as Record<string, "file" | "dir">);
const choosePath = vi.fn<() => Promise<string | null>>();

const ok = (data: unknown) => ({ status: "ok" as const, data });
const err = { status: "error" as const, error: { kind: "notFound", message: "missing", data: null } };

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: async () => ok([]),
      mavenLocalRepository: (home: string | null, settings: string | null) => resolve(home, settings),
      fsEntryKind: async (path: string) => (entries[path] ? ok(entries[path]) : err),
    },
  };
});
vi.mock("@/platform/choosePath", () => ({ choosePath: () => choosePath() }));

const { MavenSettingsFields } = await import("../languages/MavenSettingsFields");

const SETTINGS_KEY = "languages.java.maven.userSettings";
const REPOSITORY_KEY = "languages.java.maven.localRepository";

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "project", key);

const MAVEN_CONTEXT = { pageId: "build.maven", scope: "project" } as const;

function renderFields() {
  return render(
    <PageContext.Provider value={MAVEN_CONTEXT}>
      <MavenSettingsFields />
    </PageContext.Provider>,
  );
}

const home = () => screen.getByRole("combobox", { name: "Maven home path" }) as HTMLInputElement;
const settingsInput = () => screen.getByRole("textbox", { name: "User settings file" }) as HTMLInputElement;
const repositoryInput = () => screen.getByRole("textbox", { name: "Local repository" }) as HTMLInputElement;

/** Types a home into IDEA's editable combo and commits it with Enter. */
function enterHome(path: string) {
  fireEvent.change(home(), { target: { value: path } });
  fireEvent.keyDown(home(), { key: "Enter" });
}

beforeEach(() => {
  useSettingsDialog.setState({
    base: structuredClone(DEFAULT_SETTINGS),
    globalBase: structuredClone(DEFAULT_SETTINGS),
    staged: {},
    query: "",
  });
  entries["/opt/maven-3.9"] = "dir";
  entries["/opt/maven-3.9/bin/mvn"] = "file";
  resolve.mockReset();
  resolve.mockResolvedValue(ok("/data/m2/repository"));
  choosePath.mockReset();
});
afterEach(cleanup);

describe("Maven settings paths", () => {
  it("resolves the local repository placeholder without writing any setting", async () => {
    renderFields();
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/data/m2/repository"));
    expect(resolve).toHaveBeenCalledWith(null, null);
    expect(staged(SETTINGS_KEY)).toBe("");
    expect(staged(REPOSITORY_KEY)).toBe("");
  });

  it("recomputes the placeholder when the Maven home is entered", async () => {
    renderFields();
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/data/m2/repository"));
    resolve.mockResolvedValue(ok("/opt/maven-3.9/repository"));

    enterHome("/opt/maven-3.9");

    await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("/opt/maven-3.9", null));
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/opt/maven-3.9/repository"));
    // Entering a home fills nothing: IDEA leaves both fields to the user.
    expect(settingsInput().value).toBe("");
    expect(staged(SETTINGS_KEY)).toBe("");
  });

  it("recomputes the placeholder when the user settings file changes", async () => {
    renderFields();
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/data/m2/repository"));
    resolve.mockResolvedValue(ok("/custom/repository"));

    fireEvent.change(settingsInput(), { target: { value: "/custom/settings.xml" } });

    await waitFor(() => expect(resolve).toHaveBeenLastCalledWith(null, "/custom/settings.xml"));
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/custom/repository"));
    expect(repositoryInput().value).toBe("");
  });

  it("falls back to the static hint when the backend cannot resolve a default", async () => {
    resolve.mockResolvedValue(ok(null));
    renderFields();
    await act(async () => {});
    expect(repositoryInput().placeholder).toBe("From settings.xml, else ~/.m2/repository");
  });

  it("keeps a user-set repository untouched", async () => {
    stage("build.maven", "project", REPOSITORY_KEY, "/custom/repository");
    renderFields();
    await waitFor(() => expect(repositoryInput().placeholder).toBe("/data/m2/repository"));
    expect(repositoryInput().value).toBe("/custom/repository");
    expect(staged(REPOSITORY_KEY)).toBe("/custom/repository");
  });
});
