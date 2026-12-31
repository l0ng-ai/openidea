import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_EXTERNAL_TOOL, type ExternalToolValid } from "@/platform/workflowSettings";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { TOOLS_PAGES } from "../pages/tools";

const CONTEXT = { pageId: "tools.externalTools", scope: "global" } as const;
const savedDialog = useSettingsDialog.getState();
const staged = () => useSettingsDialog.getState().staged["global|externalTools"]?.value as ExternalToolValid[];

beforeEach(() => {
  const externalTools = ["Lint", "Docs"].map((name) => ({ ...DEFAULT_EXTERNAL_TOOL, id: name, name }));
  useSettingsDialog.setState({
    globalBase: validateSettings({ externalTools }),
    base: validateSettings({}),
    staged: {},
  });
  const option = TOOLS_PAGES.find((p) => p.id === "tools.externalTools")!.sections![0]!.options[0]!;
  if (option.kind !== "custom") throw new Error("External Tools is not a custom option");
  const Editor = option.component;
  render(
    <PageContext.Provider value={CONTEXT}>
      <Editor />
    </PageContext.Provider>,
  );
});
afterEach(() => {
  cleanup();
  useSettingsDialog.setState(savedDialog, true);
});

function addFilter(pattern: string, confirm = true) {
  const list = screen.getByRole("listbox", { name: "Output filters", hidden: true });
  fireEvent.click(within(list.parentElement!).getByRole("button", { name: "Add", hidden: true }));
  const field = within(list).getByRole("textbox", { hidden: true });
  fireEvent.change(field, { target: { value: pattern } });
  if (confirm) fireEvent.keyDown(field, { key: "Enter" });
}

it("saves the filters with their tool", () => {
  addFilter("$FILE_PATH$ line $LINE$");
  expect(staged().map((t) => t.outputFilters)).toEqual([["$FILE_PATH$ line $LINE$"], []]);
  expect(screen.queryByText(/Invalid pattern/)).toBeNull();
});

it("saves a filter still being typed when another tool is selected", () => {
  addFilter("$FILE_PATH$ line $LINE$", false);
  fireEvent.mouseDown(screen.getByRole("option", { name: /Docs/ }));
  expect(staged().map((t) => t.outputFilters)).toEqual([["$FILE_PATH$ line $LINE$"], []]);
});

it.each(["$FILE_PATH$ (", "line $LINE$"])("names the filter that cannot work: %s", (pattern) => {
  addFilter(pattern);
  expect(screen.getByText(`Invalid pattern: ${pattern}`)).toBeInTheDocument();
});
