import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { stage, stagedValue, useSettingsDialog } from "../model/staging";

/** Text `fsReadText` returns, per path. */
const read = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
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
      fsReadText: (path: string) => read(path),
      fsEntryKind: async (path: string) => (entries[path] ? ok(entries[path]) : err),
    },
  };
});
vi.mock("@/platform/choosePath", () => ({ choosePath: () => choosePath() }));

const { MavenSettingsFields } = await import("../languages/MavenSettingsFields");

const SETTINGS_XML = `<settings>
  <localRepository>/data/m2/repository</localRepository>
</settings>`;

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
  read.mockReset();
  read.mockResolvedValue(ok(SETTINGS_XML));
  choosePath.mockReset();
});
afterEach(cleanup);

describe("Maven settings paths", () => {
  it("fills the settings file and the local repository when a Maven home is entered", async () => {
    renderFields();
    enterHome("/opt/maven-3.9");

    await waitFor(() => expect(settingsInput().value).toBe("/opt/maven-3.9/conf/settings.xml"));
    expect(staged(SETTINGS_KEY)).toBe("/opt/maven-3.9/conf/settings.xml");

    await waitFor(() => expect(repositoryInput().value).toBe("/data/m2/repository"));
    expect(staged(REPOSITORY_KEY)).toBe("/data/m2/repository");
    expect(read).toHaveBeenCalledWith("/opt/maven-3.9/conf/settings.xml");
  });

  it("keeps user-set settings and repository paths when the home changes", async () => {
    stage("build.maven", "project", SETTINGS_KEY, "/custom/settings.xml");
    stage("build.maven", "project", REPOSITORY_KEY, "/custom/repository");
    renderFields();

    enterHome("/opt/maven-3.9");

    await waitFor(() => expect(home().value).toBe("/opt/maven-3.9"));
    expect(settingsInput().value).toBe("/custom/settings.xml");
    expect(repositoryInput().value).toBe("/custom/repository");
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps a user-set repository while still filling the settings file", async () => {
    stage("build.maven", "project", REPOSITORY_KEY, "/custom/repository");
    renderFields();

    enterHome("/opt/maven-3.9");

    await waitFor(() => expect(settingsInput().value).toBe("/opt/maven-3.9/conf/settings.xml"));
    await waitFor(() => expect(read).toHaveBeenCalledWith("/opt/maven-3.9/conf/settings.xml"));
    await act(async () => {});
    expect(repositoryInput().value).toBe("/custom/repository");
  });

  it("fills the local repository when a typed settings file loses focus", async () => {
    renderFields();

    fireEvent.change(settingsInput(), { target: { value: "/custom/settings.xml" } });
    fireEvent.blur(settingsInput());

    await waitFor(() => expect(repositoryInput().value).toBe("/data/m2/repository"));
    expect(read).toHaveBeenCalledWith("/custom/settings.xml");
  });

  it("fills the local repository when the user picks a settings file", async () => {
    choosePath.mockResolvedValue("/custom/settings.xml");
    renderFields();

    fireEvent.click(within(settingsInput().parentElement as HTMLElement).getByRole("button", { name: "Browse…" }));

    await waitFor(() => expect(settingsInput().value).toBe("/custom/settings.xml"));
    await waitFor(() => expect(repositoryInput().value).toBe("/data/m2/repository"));
    expect(read).toHaveBeenCalledWith("/custom/settings.xml");
  });
});
