import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { TOOLS_PAGES } from "../pages/tools";

const PAGE = TOOLS_PAGES.find((p) => p.id === "agents.chat")!;
const PAGE_CONTEXT = { pageId: PAGE.id, scope: "global" } as const;
const voices = [
  { name: "Samantha", lang: "en-US", localService: true },
  { name: "Kanya", lang: "th-TH", localService: true },
  { name: "Kanya", lang: "th-TH", localService: true },
] as SpeechSynthesisVoice[];
let speak: ReturnType<typeof vi.fn>;

beforeEach(() => {
  speak = vi.fn();
  vi.stubGlobal("speechSynthesis", {
    speak,
    cancel: vi.fn(),
    getVoices: () => voices,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      voice: SpeechSynthesisVoice | null = null;
      lang = "";
      rate = 1;
      constructor(public text: string) {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderPage() {
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS), project: null });
  openSettings(PAGE.id);
  render(
    <PageContext.Provider value={PAGE_CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const staged = (key: string) => stagedValue(useSettingsDialog.getState(), "global", key);

describe("Agents › General › Voice", () => {
  it("shows the settings page when WebKit has no voice change events", () => {
    vi.stubGlobal("speechSynthesis", { speak, cancel: vi.fn(), getVoices: () => voices });
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(speak).toHaveBeenCalledOnce();
  });

  it("lists this device's voices once each, after Automatic, and stores the chosen one", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Read Aloud voice" }));
    const list = screen.getByRole("listbox");
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Automatic", expect.stringContaining("Samantha"), expect.stringContaining("Kanya")]);
    fireEvent.click(within(list).getAllByRole("option")[2]!);
    expect(staged("agents.readAloudVoice")).toBe("Kanya");
  });

  it("previews the chosen voice at the chosen speed", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Read Aloud voice" }));
    fireEvent.click(within(screen.getByRole("listbox")).getAllByRole("option")[2]!);
    fireEvent.click(screen.getByRole("button", { name: "Reading speed" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "Fast (1.25×)" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(speak).toHaveBeenCalledWith(expect.objectContaining({ rate: 1.25, lang: "th-TH" }));
  });

  it("turns the dictation button and reading replies aloud on and off", () => {
    renderPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Show the dictation button in the prompt" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Read replies aloud when they finish" }));
    expect(staged("agents.dictationButton")).toBe(false);
    expect(staged("agents.readRepliesAloud")).toBe(true);
  });
});
