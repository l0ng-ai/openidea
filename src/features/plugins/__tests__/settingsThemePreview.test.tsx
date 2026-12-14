import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { Select } from "@/ui";
import { previewTheme, themeSelectOptions, useThemeChoices } from "@/workbench/theme";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { activateSettingsPages } from "../settingsPages";
import { usePlugins } from "../store";

function ThemePicker() {
  return (
    <Select
      aria-label="Theme"
      options={themeSelectOptions(useThemeChoices())}
      value="light"
      onPreview={previewTheme}
      onChange={() => {}}
    />
  );
}

it("previews plugin themes in standalone Settings by pointer and keyboard without selecting them", async () => {
  setPluginsBackend(createMemoryPluginsBackend());
  const stop = activateSettingsPages();
  const root = document.documentElement;
  try {
    await waitFor(() => expect(usePlugins.getState().loaded).toBe(true));
    render(<ThemePicker />);
    fireEvent.click(screen.getByRole("button", { name: "Theme" }));
    const list = screen.getByRole("listbox");
    fireEvent.pointerMove(screen.getByRole("option", { name: /Harbor Night/ }));
    expect(root.dataset.pluginTheme).toBe("theme-harbor-night/harbor-night");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(root.dataset.pluginTheme).toBeUndefined();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(root.dataset.pluginTheme).toBe("theme-harbor-night/harbor-night");
    fireEvent.keyDown(list, { key: "Escape" });
    expect(root.dataset.pluginTheme).toBeUndefined();
    expect(usePlugins.getState().activeTheme).toBeNull();
  } finally {
    stop();
    setPluginsBackend(null);
  }
});
