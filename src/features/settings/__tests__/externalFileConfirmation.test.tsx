import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { pageLabels } from "../pages/registry";
import { VCS_PAGES } from "../pages/vcs";

const PAGE = VCS_PAGES.find((page) => page.id === "vcs.confirmation")!;
const CONTEXT = { pageId: PAGE.id, scope: "project" } as const;
const savedDialog = useSettingsDialog.getState();

afterEach(() => {
  cleanup();
  useSettingsDialog.setState(savedDialog, true);
});

function mount(onCreate: "ask" | "silently" | "never" = "ask") {
  const base = validateSettings({ vcs: { confirmation: { onCreate } } });
  useSettingsDialog.setState({ base, globalBase: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

describe("Settings — Version Control — Confirmation — external files", () => {
  it("is off by default and disabled unless Add silently is selected", async () => {
    mount();
    const external = screen.getByRole("checkbox", { name: "Apply to files created outside OpenIDEA" });
    expect(external).not.toBeChecked();
    expect(external).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "When files are created" }));
    await userEvent.click(await screen.findByRole("option", { name: /Add silently/ }));
    expect(external).toBeEnabled();
    await userEvent.click(external);
    expect(useSettingsDialog.getState().staged["project|vcs.confirmation.applyToExternalFiles"]?.value).toBe(true);
  });

  it("is searchable by its option label", () => {
    expect(pageLabels(PAGE.id)).toContain("Apply to files created outside OpenIDEA");
  });
});
