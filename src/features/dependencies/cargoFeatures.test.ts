import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const settingsSet = vi.fn();
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, settingsSet } };
});
const { parseCargoFeatures, registerCargoFeatures, toggleFeature, withImplied } = await import("./cargoFeatures");
const { contributedIntentions, editorContributions } = await import("@/editor/api");
const { iconAreaExtension } = await import("@/editor/core/cm/iconArea");
const { useProject } = await import("@/platform/project");

const manifest = `[package]
name = "app"
version = "0.1.0"

[features]
default = ["std"]
std = []
tls = ["dep:rustls", "std"]
"full" = [
  "tls", # with TLS
  'json',
]
json = ["serde?/derive"]

[dependencies]
rustls = { version = "0.23", optional = true }
`;
const { features } = parseCargoFeatures(manifest)!;
const names = (list: Iterable<string>) => [...list].sort();

describe("parseCargoFeatures", () => {
  it("reads the package name and each feature with its place", () => {
    const parsed = parseCargoFeatures(manifest)!;
    expect(parsed.package).toBe("app");
    expect(parsed.features.map((f) => [f.name, f.enables])).toEqual([
      ["default", ["std"]],
      ["std", []],
      ["tls", ["dep:rustls", "std"]],
      ["full", ["tls", "json"]],
      ["json", ["serde?/derive"]],
    ]);
    expect(parsed.features.map((f) => manifest.slice(f.pos).split(/\s/)[0])).toEqual([
      "default",
      "std",
      "tls",
      '"full"',
      "json",
    ]);
  });

  it.each([
    ["a header in a multi-line string", '[package]\nname = "a"\ndescription = """\n[features]\nx = []\n"""\n'],
    ["a commented table", '[package]\nname = "a"\n# [features]\n# x = []\n'],
    ["other tables", '[package]\nname = "a"\n[package.metadata.features]\nx = []\n[[features]]\ny = []\n'],
    ["a virtual workspace", '[workspace]\nmembers = ["a"]\n'],
    ["a dependency's features", '[package]\nname = "a"\n[dependencies]\nb = { version = "1", features = ["x"] }\n'],
    ["no package", "[features]\nx = []\n"],
  ])("finds no features in %s", (_, text) => {
    expect(parseCargoFeatures(text)).toBeNull();
  });

  it("reads tables in any order, spaces in a header, CRLF and an unfinished line", () => {
    const text = "[ features ] # opt in\r\na = [] # first\r\nb = [\"a\"]\r\nc\r\n[package]\r\nname = 'x-y'";
    const parsed = parseCargoFeatures(text)!;
    expect(parsed.package).toBe("x-y");
    expect(parsed.features.map((f) => [f.name, f.enables])).toEqual([
      ["a", []],
      ["b", ["a"]],
    ]);
  });
});

describe("toggleFeature", () => {
  it("adds a feature to the defaults and goes back to no choice", () => {
    expect(toggleFeature(features, undefined, "json")).toEqual(["default", "json"]);
    expect(toggleFeature(features, ["default", "json"], "json")).toBeUndefined();
  });

  it("turns off the features that need it, and keeps the others", () => {
    expect(toggleFeature(features, undefined, "std")).toEqual([]);
    expect(names(withImplied(features, ["full"]))).toEqual(["full", "json", "std", "tls"]);
    expect(toggleFeature(features, ["full"], "std")).toEqual(["json"]);
    expect(toggleFeature(features, ["full"], "tls")).toEqual(["json", "std"]);
    expect(toggleFeature(features, undefined, "default")).toEqual(["std"]);
  });

  it("turns on what a feature needs", () => {
    expect(toggleFeature(features, [], "tls")).toEqual(["tls"]);
    expect(toggleFeature(features, ["std"], "default")).toBeUndefined();
  });

  it("keeps features without a checkbox that the settings name", () => {
    expect(toggleFeature(features, ["default", "serde"], "json")).toEqual(["default", "json", "serde"]);
    expect(toggleFeature(features, ["default", "json", "serde"], "json")).toEqual(["default", "serde"]);
  });

  it("takes features that name each other, and a package without defaults", () => {
    const cycle = parseCargoFeatures('[package]\nname = "a"\n[features]\na = ["b"]\nb = ["a"]\nc = []\n')!.features;
    expect(toggleFeature(cycle, undefined, "a")).toEqual(["a"]);
    expect(toggleFeature(cycle, ["a", "c"], "b")).toEqual(["c"]);
    expect(toggleFeature(cycle, ["c"], "c")).toBeUndefined();
  });
});

describe("the gutter", () => {
  let off: () => void;
  const views: EditorView[] = [];
  const setChoice = (cargoFeatures: Record<string, string[]>) =>
    useProject.setState({ settings: { languages: { rust: { cargoFeatures } } } as never });

  beforeEach(() => {
    settingsSet.mockImplementation(async (_scope: string, _key: string, value: string) => ({
      status: "ok",
      data: { languages: { rust: { cargoFeatures: JSON.parse(value) } } },
    }));
    useProject.setState({ project: { root: "/p" } as never });
    setChoice({});
    off = registerCargoFeatures();
  });
  afterEach(() => {
    views.splice(0).forEach((v) => v.destroy());
    off();
    useProject.setState({ project: null, settings: null });
    vi.clearAllMocks();
  });

  function open(path = "/p/Cargo.toml", doc = manifest) {
    const ctx = { doc: 7, path, language: "toml", uiMode: "TOML", readOnly: false };
    const contribution = editorContributions().find((c) => c.id === "cargo-features")!;
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc, extensions: [iconAreaExtension, contribution.extensions(ctx)] }),
    });
    views.push(view);
    return view;
  }
  const boxes = (view: EditorView) => [...view.dom.querySelectorAll<HTMLElement>("[role=checkbox]")];
  const checked = (view: EditorView) =>
    boxes(view)
      .filter((b) => b.getAttribute("aria-checked") === "true")
      .map((b) => b.getAttribute("aria-label"));
  const click = (view: EditorView, name: string) =>
    boxes(view)
      .find((b) => b.getAttribute("aria-label") === name)!
      .click();
  const saved = () => settingsSet.mock.calls.map(([scope, key, value]) => [scope, key, JSON.parse(value)]);

  it("shows which features are on and saves a click for the project", async () => {
    setChoice({ other: [] });
    const view = open();
    expect(boxes(view)).toHaveLength(5);
    expect(checked(view)).toEqual(["default", "std"]);
    click(view, "tls");
    await vi.waitFor(() => expect(checked(view)).toEqual(["default", "std", "tls"]));
    expect(saved()).toEqual([["project", "languages.rust.cargoFeatures", { other: [], app: ["default", "tls"] }]]);
  });

  it("returns the focus to the editor after a press from the keyboard", () => {
    const view = open();
    boxes(view)[1]!.focus();
    click(view, "std");
    expect(view.hasFocus).toBe(true);
  });

  it("keeps both of two quick clicks", async () => {
    const view = open();
    click(view, "tls");
    click(view, "json");
    await vi.waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(2));
    expect(saved()[1]![2]).toEqual({ app: ["default", "json", "tls"] });
  });

  it("drops the package's entry when its defaults are back", async () => {
    setChoice({ app: ["default", "json"] });
    const view = open();
    click(view, "json");
    await vi.waitFor(() => expect(settingsSet).toHaveBeenCalled());
    expect(saved()[0]![2]).toEqual({});
  });

  it("leaves the choice as it was when saving fails", async () => {
    settingsSet.mockResolvedValueOnce({ status: "error", error: { kind: "io", message: "read-only" } });
    const view = open();
    click(view, "json");
    await vi.waitFor(() => expect(settingsSet).toHaveBeenCalled());
    click(view, "tls");
    await vi.waitFor(() => expect(checked(view)).toEqual(["default", "std", "tls"]));
  });

  it("follows edits and has an action on the feature's line", async () => {
    const view = open();
    view.dispatch({ changes: { from: manifest.indexOf("json ="), insert: "extra = []\n" } });
    expect(boxes(view)).toHaveLength(6);
    const at = (text: string) => view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(text) } });
    at("[package]");
    expect(contributedIntentions(view)).toEqual([]);
    at("extra");
    const [action] = contributedIntentions(view);
    expect(action!.label).toBe("Enable feature extra in code analysis");
    await action!.run();
    expect(checked(view)).toEqual(["default", "std", "extra"]);
    expect(contributedIntentions(view)[0]!.label).toBe("Disable feature extra in code analysis");
  });

  it("is only in the project's own manifests", () => {
    expect(boxes(open("/p/crates/a/Cargo.toml"))).toHaveLength(5);
    expect(boxes(open("/home/.cargo/registry/src/x/Cargo.toml"))).toHaveLength(0);
    expect(boxes(open("/p/other.toml"))).toHaveLength(0);
    useProject.setState({ project: { root: "/w", workspace: { projects: ["/p"] } } as never });
    expect(boxes(open())).toHaveLength(0);
  });
});
