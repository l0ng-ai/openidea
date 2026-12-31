import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Settings } from "@/platform/ipc";
import { generateReleaseArt } from "@/ui/releaseArt";
import { releaseArtSeed } from "@/ui/releaseArtSeed";

const appBuildInfo = vi.fn(async () => ({
  version: "0.1.41",
  build: "99fed337097be4a73edf4b25b7280c8b8c3fc14c",
  updates: true,
}));
const appReleaseNotes = vi.fn(async (): Promise<unknown> => ({ status: "ok", data: null }));
// The backend answers with the whole settings object, the changed key included.
const settingsSet = vi.fn(async (_scope: string, key: string, value: string) => {
  const current = (useProject.getState().settings ?? { general: {} }) as Settings;
  const field = key.slice(key.indexOf(".") + 1);
  return {
    status: "ok",
    data: { ...current, general: { ...current.general, [field]: JSON.parse(value) } },
  };
});
const settingsGet = vi.fn(async (): Promise<unknown> => ({ general: { lastRunVersion: "" } }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, appBuildInfo, appReleaseNotes, settingsSet, settingsGet },
  };
});

// The Markdown pipeline has its own tests; the page only has to render what it returns.
vi.mock("@/editor/lsp/markdown", () => ({
  useMarkupHtml: ({ value }: { value: string }) => "<p>" + value + "</p>",
}));

const { useProject } = await import("@/platform/project");
const { _resetReleaseNotesForTests, recordInstalledUpdate } = await import("@/platform/releaseNotes");
const { provideEditorService } = await import("@/workbench/contributions");
const { checkAfterUpdate, openCurrentWhatsNew } = await import("../model");
const { WhatsNewPage } = await import("../WhatsNew");
const { _resetI18nForTests, setLocale } = await import("@/platform/i18n");

const openInput = vi.fn(async (_input: unknown, _options?: unknown) => {});
provideEditorService({
  openInput,
  openFile: vi.fn(),
  activePath: () => null,
  activeCursor: () => null,
  saveAll: vi.fn(),
} as never);

function settingsWith(extra: Record<string, unknown>): Settings {
  return { general: { showWhatsNewAfterUpdate: true, lastRunVersion: "0.1.40", ...extra } } as unknown as Settings;
}

beforeEach(() => {
  _resetReleaseNotesForTests();
  localStorage.clear();
  openInput.mockClear();
  settingsSet.mockClear();
  appReleaseNotes.mockClear();
  useProject.setState({ settings: settingsWith({}) });
});

afterEach(() => _resetI18nForTests());

describe("the first start after an update", () => {
  it("records the version and opens the page once", async () => {
    recordInstalledUpdate("0.1.41", "## What's new\n\n- dev containers");
    await checkAfterUpdate();
    expect(settingsSet).toHaveBeenCalledWith("global", "general.lastRunVersion", JSON.stringify("0.1.41"));
    expect(openInput).toHaveBeenCalledTimes(1);
    expect(openInput.mock.calls[0]![0]).toMatchObject({
      kind: "whatsNew",
      key: "whatsNew:0.1.41",
      data: {
        version: "0.1.41",
        build: "99fed337097be4a73edf4b25b7280c8b8c3fc14c",
        notes: "## What's new\n\n- dev containers",
      },
    });
  });

  it("does nothing on a start of the version it already ran", async () => {
    useProject.setState({ settings: settingsWith({ lastRunVersion: "0.1.41" }) });
    await checkAfterUpdate();
    expect(settingsSet).not.toHaveBeenCalled();
    expect(openInput).not.toHaveBeenCalled();
  });

  it("records the first run without opening anything", async () => {
    useProject.setState({ settings: settingsWith({ lastRunVersion: "" }) });
    await checkAfterUpdate();
    expect(settingsSet).toHaveBeenCalledWith("global", "general.lastRunVersion", JSON.stringify("0.1.41"));
    expect(openInput).not.toHaveBeenCalled();
  });

  it("records the start but stays closed when the setting is off", async () => {
    useProject.setState({ settings: settingsWith({ showWhatsNewAfterUpdate: false }) });
    await checkAfterUpdate();
    expect(settingsSet).toHaveBeenCalledWith("global", "general.lastRunVersion", JSON.stringify("0.1.41"));
    expect(openInput).not.toHaveBeenCalled();
  });

  it("does nothing in a build without an update endpoint", async () => {
    appBuildInfo.mockResolvedValueOnce({
      version: "0.1.41",
      build: "99fed337097be4a73edf4b25b7280c8b8c3fc14c",
      updates: false,
    });
    await checkAfterUpdate();
    expect(settingsSet).not.toHaveBeenCalled();
    expect(openInput).not.toHaveBeenCalled();
  });

  it("opens the running version from Help at any time", async () => {
    await openCurrentWhatsNew();
    expect(openInput).toHaveBeenCalledWith(expect.objectContaining({ kind: "whatsNew", key: "whatsNew:0.1.41" }), {
      focus: true,
    });
  });
});

describe("the page", () => {
  const input = (notes: string | null, texts?: Record<string, string>) => ({
    kind: "whatsNew",
    key: "whatsNew:0.1.41",
    data: { version: "0.1.41", notes, texts: texts ?? null },
  });

  it("shows the version and the notes, with its checkbox on by default", () => {
    render(<WhatsNewPage input={input("- Fixed a crash")} />);
    expect(screen.getByText("OpenIDEA 0.1.41")).toBeInTheDocument();
    expect(document.body.textContent).toContain("Fixed a crash");
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("shows release art seeded by the build", async () => {
    const build = "99fed337097be4a73edf4b25b7280c8b8c3fc14c";
    const { container } = render(
      <WhatsNewPage
        input={{
          kind: "whatsNew",
          key: "whatsNew:0.1.41",
          data: { version: "0.1.41", build, notes: "- Fixed a crash", texts: null },
        }}
      />,
    );
    const art = (await waitFor(() => {
      const el = container.querySelector("[data-release-art]");
      expect(el).not.toBeNull();
      return el;
    }))!;
    expect(art).toHaveAttribute("aria-hidden", "true");
    const palette = generateReleaseArt(releaseArtSeed({ build, version: "0.1.41" })).palette;
    expect(art.innerHTML).toContain(palette.primary);
  });

  it("writes the checkbox to the setting, which the page reads back", async () => {
    const user = userEvent.setup();
    render(<WhatsNewPage input={input(null)} />);
    await user.click(screen.getByRole("checkbox"));
    expect(settingsSet).toHaveBeenCalledWith("global", "general.showWhatsNewAfterUpdate", "false");
    expect(useProject.getState().settings?.general?.showWhatsNewAfterUpdate).toBe(false);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("reads the manifest when the install recorded no notes", async () => {
    appReleaseNotes.mockResolvedValueOnce({ status: "ok", data: { en: "## From the manifest" } });
    render(<WhatsNewPage input={input(null)} />);
    await waitFor(() => expect(document.body.textContent).toContain("From the manifest"));
    expect(appReleaseNotes).toHaveBeenCalledWith("0.1.41", "github");
  });

  it("shows the notes in the configured language when the manifest carries it", async () => {
    await setLocale("zh");
    appReleaseNotes.mockResolvedValueOnce({ status: "ok", data: { en: "## From the manifest", zh: "## 来自清单" } });
    render(<WhatsNewPage input={input(null)} />);
    await waitFor(() => expect(document.body.textContent).toContain("来自清单"));
    expect(document.body.textContent).not.toContain("From the manifest");
  });

  it("shows the manifest's English notes when the configured language has no translation", async () => {
    await setLocale("zh");
    appReleaseNotes.mockResolvedValueOnce({ status: "ok", data: { en: "## From the manifest", ko: "## 새 소식" } });
    render(<WhatsNewPage input={input(null)} />);
    await waitFor(() => expect(document.body.textContent).toContain("From the manifest"));
    expect(document.body.textContent).not.toContain("새 소식");
  });

  it("shows the recorded translation of the configured language without reading the manifest", async () => {
    await setLocale("zh");
    render(<WhatsNewPage input={input("- Fixed a crash", { zh: "- 修复了一个崩溃" })} />);
    expect(document.body.textContent).toContain("修复了一个崩溃");
    expect(appReleaseNotes).not.toHaveBeenCalled();
  });

  it("shows English recorded notes while it reads the manifest for the missing language", async () => {
    await setLocale("zh");
    appReleaseNotes.mockResolvedValueOnce({ status: "ok", data: { en: "- Fixed a crash", zh: "- 修复了一个崩溃" } });
    render(<WhatsNewPage input={input("- Fixed a crash")} />);
    expect(document.body.textContent).toContain("Fixed a crash");
    await waitFor(() => expect(document.body.textContent).toContain("修复了一个崩溃"));
    expect(appReleaseNotes).toHaveBeenCalledWith("0.1.41", "github");
  });

  it("keeps the English recorded notes when the manifest has no translation either", async () => {
    await setLocale("zh");
    appReleaseNotes.mockResolvedValueOnce({ status: "ok", data: { en: "- Fixed a crash" } });
    render(<WhatsNewPage input={input("- Fixed a crash")} />);
    await waitFor(() => expect(appReleaseNotes).toHaveBeenCalledWith("0.1.41", "github"));
    expect(document.body.textContent).toContain("Fixed a crash");
  });

  it("points at the release page when there are no notes to show", async () => {
    render(<WhatsNewPage input={input(null)} />);
    await waitFor(() => expect(screen.getByText("There are no release notes for this version.")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Open Release Page" })).toBeInTheDocument();
  });
});
