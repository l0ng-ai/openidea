import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAction, getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { registerSearchCategory } from "@/workbench/contributions";
import { activate } from "../index";
import { hideSearchEverywhere, useSearchEverywhere } from "../everywhere/store";

let dispose: (() => void) | void;

beforeEach(() => {
  dispose = activate();
  setContext("projectOpen", true);
  hideSearchEverywhere();
});

afterEach(() => {
  dispose?.();
  setContext("projectOpen", false);
});

const category = (id: string, title: string) => ({
  id: id as `plugin:${string}:${string}`,
  title,
  search: async () => ({ items: [], hasMore: false }),
  command: () => undefined,
});

describe("plugin search categories", () => {
  it("opens its own Search Everywhere tab through an action named after the category", async () => {
    const off = registerSearchCategory(category("plugin:acme:routes", "Routes"));
    const id = "navigate.searchEverywhere.plugin.acme.routes";
    expect(getAction(id)?.title).toBe("Search Everywhere: Routes");
    await executeAction(id);
    expect(useSearchEverywhere.getState()).toMatchObject({ open: true, tab: "plugin:acme:routes" });
    off();
  });

  it("drops the action when the plugin's category goes away", () => {
    const off = registerSearchCategory(category("plugin:acme:routes", "Routes"));
    expect(getAction("navigate.searchEverywhere.plugin.acme.routes")).toBeDefined();
    off();
    expect(getAction("navigate.searchEverywhere.plugin.acme.routes")).toBeUndefined();
  });

  it("keeps the built-in tabs' actions unchanged", () => {
    expect(getAction("navigate.gotoFile")).toBeDefined();
    expect(getAction("navigate.searchEverywhere")).toBeDefined();
  });
});

describe("Go to Endpoint", () => {
  it("opens Search Everywhere on the indexed request mappings", async () => {
    await executeAction("navigate.gotoEndpoint");
    expect(useSearchEverywhere.getState()).toMatchObject({ open: true, tab: "endpoints" });
  });
});
