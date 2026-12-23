import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { registerMergeEditor } from "@/workbench/contributions";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { OptionsPage } from "../pages/OptionsPage";
import { pageLabels } from "../pages/registry";
import { VCS_PAGES } from "../pages/vcs";

const PAGE = VCS_PAGES.find((p) => p.id === "vcs.confirmation")!;
const CONTEXT = { pageId: PAGE.id, scope: "project" } as const;
const savedDialog = useSettingsDialog.getState();
const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  disposers.splice(0).forEach((d) => d());
  useSettingsDialog.setState(savedDialog, true);
});

function mount(mergeEditor?: string) {
  const base = validateSettings(mergeEditor === undefined ? {} : { vcs: { mergeEditor } });
  useSettingsDialog.setState({ base, globalBase: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CONTEXT}>
      <OptionsPage spec={PAGE} />
    </PageContext.Provider>,
  );
}

const enable = () =>
  disposers.push(registerMergeEditor({ id: "acme.merge", label: "Acme Merge", accepts: () => true, open: () => {} }));

describe("Settings › Version Control › Confirmation › Merge editor", () => {
  it("defaults to Built-in, and installing a plugin with a merge editor does not change it", async () => {
    enable();
    mount();
    const trigger = screen.getByRole("button", { name: "Merge editor" });
    expect(trigger).toHaveTextContent("Built-in");
    await userEvent.click(trigger);
    expect(await screen.findByRole("option", { name: /Built-in/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Acme Merge/ }));
    expect(useSettingsDialog.getState().staged["project|vcs.mergeEditor"]?.value).toBe("acme.merge");
  });

  it("shows a chosen plugin that is no longer enabled as unavailable", () => {
    mount("acme.merge");
    expect(screen.getByRole("button", { name: "Merge editor" })).toHaveTextContent("acme.merge");
    cleanup();
    enable();
    mount("acme.merge");
    expect(screen.getByRole("button", { name: "Merge editor" })).toHaveTextContent("Acme Merge");
  });

  it("is found by search", () => {
    expect(pageLabels(PAGE.id)).toContain("Merge editor");
  });
});
