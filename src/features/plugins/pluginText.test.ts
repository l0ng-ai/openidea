import { describe, expect, it } from "vitest";
import type { UiContribution, View } from "@/bindings";
import { localizeContributions, localizeView, pickCatalogTag, translatorOf } from "./pluginText";

const fr = { Refresh: "Actualiser", "Word Tools": "Outils de mots", Cancel: "Annuler" };

describe("pickCatalogTag", () => {
  it.each([
    [["fr", "zh-CN"], "fr", "fr"],
    [["fr", "zh-CN"], "zh", "zh-CN"],
    [["zh"], "zh", "zh"],
    [["zh-TW"], "zh", "zh-TW"],
    [["pt-br"], "pt", "pt-br"],
    [["fr"], "en", undefined],
    [[], "fr", undefined],
  ])("%j for %s is %s", (tags, locale, expected) => {
    expect(pickCatalogTag(tags, locale)).toBe(expected);
  });
});

describe("localizeContributions", () => {
  const item = (pluginId: string, point: string, decl: Record<string, unknown>): UiContribution => ({
    pluginId,
    point,
    key: String(decl.id),
    decl,
  });

  it("localizes search category titles without changing their identity", () => {
    const out = localizeContributions([item("a", "searchCategories", { id: "routes", title: "Refresh" })], { a: fr });
    expect(out[0]).toMatchObject({ key: "routes", decl: { id: "routes", title: "Actualiser" } });
  });

  it("translates titles and setting labels of the plugin's own declarations only", () => {
    const items = [
      item("a", "commands", { id: "x", title: "Refresh", category: "Word Tools" }),
      item("a", "settings", {
        id: "s",
        title: "Word Tools",
        properties: [{ key: "k", title: "Cancel", enum: ["Refresh"] }],
      }),
      item("a", "menus", { id: "m", menu: "tools", command: "Refresh" }),
      item("b", "commands", { id: "y", title: "Refresh" }),
    ];
    const out = localizeContributions(items, { a: fr });
    expect(out[0]!.decl).toMatchObject({ title: "Actualiser", category: "Outils de mots" });
    expect(out[1]!.decl).toMatchObject({
      title: "Outils de mots",
      properties: [{ title: "Annuler", enum: ["Refresh"] }],
    });
    expect(out[2]).toBe(items[2]);
    expect(out[3]).toBe(items[3]);
  });

  it("translates page, group, table-column and action text without changing values", () => {
    const field = {
      key: "Refresh",
      type: "array",
      title: "Word Tools",
      group: "Refresh",
      default: [{ name: "Cancel" }],
      items: {
        type: "object",
        title: "Word Tools",
        properties: [{ key: "name", title: "Cancel", description: "Refresh", options: ["Cancel"], default: "Cancel" }],
      },
    };
    const declaration = {
      title: "Word Tools",
      group: "languages",
      properties: [field],
      pages: [
        { id: "Refresh", title: "Cancel", properties: [field], actions: [{ title: "Refresh", command: "Refresh" }] },
      ],
    };
    const out = localizeContributions([item("a", "settings", declaration)], {
      a: { ...fr, languages: "Langues" },
    })[0]!.decl;
    expect(out).toMatchObject({
      title: "Outils de mots",
      group: "languages",
      pages: [
        {
          id: "Refresh",
          title: "Annuler",
          actions: [{ title: "Actualiser", command: "Refresh" }],
          properties: [
            {
              key: "Refresh",
              title: "Outils de mots",
              group: "Actualiser",
              default: [{ name: "Cancel" }],
              items: {
                properties: [
                  { key: "name", title: "Annuler", description: "Actualiser", options: ["Cancel"], default: "Cancel" },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(declaration.pages[0]!.title).toBe("Cancel");
  });

  it("keeps the names of secrets and translates their labels", () => {
    const secret = item("a", "secrets", { id: "k", name: "Refresh", label: "Cancel", description: "Refresh" });
    expect(localizeContributions([secret], { a: fr })[0]!.decl).toMatchObject({
      name: "Refresh",
      label: "Annuler",
      description: "Actualiser",
    });
  });

  it("translates a context menu entry's submenu label", () => {
    const items = [item("a", "menus", { id: "m", menu: "editor.context", command: "x", submenu: "Refresh" })];
    expect(localizeContributions(items, { a: fr })[0]!.decl).toMatchObject({ submenu: "Actualiser" });
  });

  it("translates an indexed marker tooltip without changing its key prefixes", () => {
    const decl = { id: "m", icon: "icons/m.svg", markers: ["Refresh"], tooltip: "Refresh" };
    expect(localizeContributions([item("a", "markerIcons", decl)], { a: fr })[0]!.decl).toEqual({
      ...decl,
      tooltip: "Actualiser",
    });
  });

  it("gives a tools menu entry the translated title of its command", () => {
    const items = [
      item("a", "commands", { id: "x", title: "Refresh" }),
      item("a", "menus", { id: "m", menu: "tools", command: "x" }),
    ];
    expect(localizeContributions(items, { a: fr })[1]!.decl).toMatchObject({ commandTitle: "Actualiser" });
  });

  it("ignores catalog entries inherited from Object.prototype", () => {
    const items = [item("a", "commands", { id: "x", title: "constructor", category: "__proto__" })];
    expect(localizeContributions(items, { a: fr })[0]!.decl).toMatchObject({
      title: "constructor",
      category: "__proto__",
    });
    expect(translatorOf({ a: fr }, "constructor")("Refresh")).toBe("Refresh");
    expect(translatorOf({ a: fr }, "a")("toString")).toBe("toString");
  });

  it("translates variable prompts without translating variable names or filenames", () => {
    const items = [
      item("a", "fileTemplates", {
        id: "repo",
        name: "Word Tools",
        fileName: "Refresh",
        variables: [{ name: "Refresh", prompt: "Cancel" }],
      }),
    ];
    expect(localizeContributions(items, { a: fr })[0]!.decl).toMatchObject({
      name: "Outils de mots",
      fileName: "Refresh",
      variables: [{ name: "Refresh", prompt: "Annuler" }],
    });
  });

  it("returns the declarations as they are without a catalog", () => {
    const items = [item("a", "commands", { id: "x", title: "Refresh" })];
    expect(localizeContributions(items, {})).toBe(items);
  });
});

describe("localizeView", () => {
  const t = translatorOf({ a: fr }, "a");
  const view = (body: View["body"]): View => ({
    toolbar: [{ id: "r", label: "Refresh", icon: null, enabled: true }],
    body,
    status: "Cancel",
  });

  it("translates buttons, tree items, fields and status, and keeps unknown text", () => {
    const tree = localizeView(
      view({
        kind: "tree",
        value: [
          { key: "1", parent: null, label: "Refresh", icon: null, detail: "other", expandable: false, expanded: false },
        ],
      }),
      t,
    );
    expect(tree.toolbar[0]!.label).toBe("Actualiser");
    expect(tree.status).toBe("Annuler");
    expect(tree.body).toMatchObject({ value: [{ label: "Actualiser", detail: "other" }] });

    const form = localizeView(
      view({ kind: "form", value: [{ key: "k", label: "Cancel", value: { kind: "text", value: "Cancel" } }] }),
      t,
    );
    expect(form.body).toMatchObject({ value: [{ label: "Annuler", value: { kind: "text", value: "Cancel" } }] });
  });

  it("leaves html bodies alone", () => {
    expect(localizeView(view({ kind: "html", value: "<p>Refresh</p>" }), t).body).toEqual({
      kind: "html",
      value: "<p>Refresh</p>",
    });
  });
});
