import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { PageContext } from "../components/context";
import { GoPage } from "../languages/LanguagePages";
import { stagedValue, useSettingsDialog } from "../model/staging";
import { LANGUAGE_PAGES } from "../pages/languages";

const page = LANGUAGE_PAGES.find((p) => p.id === "languages.go")!;
const context = { pageId: page.id, scope: page.defaultScope! } as const;

afterEach(cleanup);

it("stages Air mode for this project and keeps the paths when switching modes", async () => {
  expect(page.defaultScope).toBe("project");
  render(
    <PageContext.Provider value={context}>
      <GoPage />
    </PageContext.Provider>,
  );
  const mode = screen.getByRole("button", { name: "Air mode" });
  const choose = (name: string) => {
    fireEvent.click(mode);
    fireEvent.click(screen.getByRole("option", { name }));
  };
  expect(mode).toHaveTextContent("Auto");
  expect(screen.queryByLabelText("Configuration file")).toBeNull();
  await userEvent.type(screen.getByLabelText("Air executable"), "Go Tools/air");
  choose("Always on");
  fireEvent.change(screen.getByLabelText("Configuration file"), { target: { value: "dev.toml" } });
  const state = useSettingsDialog.getState();
  expect(stagedValue(state, "project", "languages.go")).toMatchObject({
    airMode: "always",
    airPath: "Go Tools/air",
    airConfig: "dev.toml",
  });
  expect(stagedValue(state, "global", "languages.go")).toMatchObject({ airMode: "auto", airPath: "", airConfig: "" });
  choose("Always off");
  expect(stagedValue(useSettingsDialog.getState(), "project", "languages.go.airMode")).toBe("off");
  expect(screen.queryByLabelText("Air executable")).toBeNull();
  expect(screen.queryByLabelText("Configuration file")).toBeNull();
  choose("Auto");
  expect(stagedValue(useSettingsDialog.getState(), "project", "languages.go.airMode")).toBe("auto");
  expect(screen.getByLabelText("Air executable")).toHaveValue("Go Tools/air");
  expect(screen.queryByLabelText("Configuration file")).toBeNull();
  choose("Always on");
  expect(screen.getByLabelText("Configuration file")).toHaveValue("dev.toml");
});
