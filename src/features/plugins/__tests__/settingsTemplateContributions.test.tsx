import { waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import type { PluginInfo } from "@/bindings";
import { useContributedFileTemplates, useContributedSnippets } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { clearUiContributions, syncUiContributions } from "../projection";
import { activateSettingsPages } from "../settingsPages";
import { usePlugins } from "../store";

it("projects plugin snippets and file templates in standalone Settings", async () => {
  setPluginsBackend(createMemoryPluginsBackend());
  const stop = activateSettingsPages();
  try {
    await waitFor(() => expect(usePlugins.getState().loaded).toBe(true));

    const plugin = { id: "fixture", name: "Fixture Tools" } as PluginInfo;
    syncUiContributions(
      [
        {
          pluginId: plugin.id,
          point: "snippets",
          key: "snippets/plugin.json",
          decl: {
            source: "snippets/plugin.json",
            language: "html",
            entries: [{ name: "Page", prefixes: ["page"], body: "<main>$END$</main>", description: "Plugin snippet" }],
          },
        },
        {
          pluginId: plugin.id,
          point: "fileTemplates",
          key: "page",
          decl: {
            id: "page",
            name: "Plugin Page",
            extension: "html",
            body: "<!doctype html>\n<html>$END$</html>",
          },
        },
      ],
      [plugin],
    );

    expect(useContributedSnippets.getState().snippets).toEqual([
      expect.objectContaining({
        id: "plugin-snippet:fixture:snippets/plugin.json:0",
        pluginName: "Fixture Tools",
        language: "html",
        description: "Plugin snippet",
      }),
    ]);
    expect(useContributedFileTemplates.getState().templates).toEqual([
      expect.objectContaining({ id: "plugin.fixture.page", name: "Plugin Page", extension: "html" }),
    ]);
  } finally {
    clearUiContributions();
    stop();
    setPluginsBackend(null);
  }
});
