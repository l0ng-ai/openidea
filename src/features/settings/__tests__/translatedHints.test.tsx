import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Settings } from "@/platform/ipc";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { EditorSections, type Item } from "../pages/editor/kit";
import { ToggleNumber } from "../pages/workflowControls";

const HINT = "Older output is discarded";
const ZH = "较早的输出将被丢弃";
const KEY = "editor.autoImport.optimizeOnTheFly";
const PAGE = { pageId: "editor.general", scope: "global" } as const;
const savedProject = useProject.getState();

beforeEach(async () => {
  useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
  await setLocale("zh");
});

afterEach(async () => {
  cleanup();
  useProject.setState(savedProject, true);
  await setLocale("en");
});

describe("hints of settings in the UI language", () => {
  it.each<Item>([
    { t: "check", key: KEY, label: "Label", hint: HINT },
    { t: "radio", key: KEY, label: "Label", options: [{ value: "a", label: "A" }], hint: HINT },
    { t: "text", key: KEY, label: "Label", hint: HINT },
  ])("translates the hint of a $t item", (item) => {
    render(
      <PageContext.Provider value={PAGE}>
        <EditorSections sections={[{ items: [item] }]} />
      </PageContext.Provider>,
    );
    expect(screen.getByText(ZH)).toBeInTheDocument();
  });

  it("translates the hint of a checkbox with a number", () => {
    render(
      <PageContext.Provider value={PAGE}>
        <ToggleNumber toggleKey={KEY} numberKey="editor.fontSize" label="Label" min={1} max={9} hint={HINT} />
      </PageContext.Provider>,
    );
    expect(screen.getByText(ZH)).toBeInTheDocument();
  });
});
