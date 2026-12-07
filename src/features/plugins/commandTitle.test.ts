import { afterEach, describe, expect, it } from "vitest";
import { usePluginCatalogs } from "./pluginText";
import { commandTitle, usePlugins } from "./store";

describe("commandTitle", () => {
  afterEach(() => {
    usePlugins.setState({ ui: [] });
    usePluginCatalogs.setState({ catalogs: {} });
  });

  it("uses the plugin's translation of the command title", () => {
    usePlugins.setState({
      ui: [{ pluginId: "a", point: "commands", key: "show", decl: { id: "show", title: "Note: Show" } }],
    });
    usePluginCatalogs.setState({ catalogs: { a: { "Note: Show": "筆記：顯示" }, b: { "Note: Show": "x" } } });
    expect(commandTitle("a", "show")).toBe("筆記：顯示");
  });

  it("keeps the declared title without a translation and the id without a title", () => {
    usePlugins.setState({
      ui: [{ pluginId: "a", point: "commands", key: "show", decl: { id: "show", title: "Note: Show" } }],
    });
    expect(commandTitle("a", "show")).toBe("Note: Show");
    expect(commandTitle("a", "missing")).toBe("missing");
  });
});
