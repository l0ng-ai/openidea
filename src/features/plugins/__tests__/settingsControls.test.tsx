import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { SettingsFormContext, useSettingsPages } from "@/workbench/contributions";
import { useSettingsFormFor } from "@/features/settings/components/context";
import { closeSettings, openSettings, stagedValue, useSettingsDialog } from "@/features/settings/model/staging";
import { useProject } from "@/platform/project";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { localizeContributions } from "../pluginText";
import { projectSettings, type SettingsDecl } from "../settings";

const SVG = '<svg viewBox="0 0 16 16"><path d="M2 3h12v2H2z"/></svg>';

/** The `settings-controls` fixture's schema, as the host projects it. */
const declaration: SettingsDecl = {
  title: "Controls",
  iconRevision: "r1",
  properties: [
    {
      key: "density",
      title: "Density",
      type: "string",
      default: "comfortable",
      presentation: "segmented",
      options: ["compact", "comfortable", "custom"],
      enumOptions: [
        { value: "compact", label: "Compact", description: "Smaller rows", icon: "icons/compact.svg" },
        { value: "comfortable", label: "Comfortable" },
        { value: "custom", label: "Custom" },
      ],
    },
    {
      key: "rowHeight",
      title: "Row height",
      type: "integer",
      default: 24,
      presentation: "slider",
      minimum: 16,
      maximum: 40,
      step: 2,
      when: { key: "density", equals: "custom" },
    },
    {
      key: "folders",
      title: "Folder icons",
      type: "string",
      group: "Icons",
      default: "specific",
      presentation: "radio",
      options: ["specific", "classic", "none"],
      enumOptions: [
        { value: "specific", label: "Specific", description: "An icon for each known folder name" },
        { value: "classic", label: "Classic" },
        { value: "none", label: "None" },
      ],
    },
    {
      key: "folderColor",
      title: "Folder colour",
      type: "string",
      group: "Icons",
      default: "#3574f0",
      presentation: "color",
      when: { key: "folders", in: ["specific", "classic"] },
    },
    {
      key: "packs",
      title: "Icon packs",
      type: "array",
      group: "Icons",
      default: ["rust"],
      presentation: "checkbox-list",
      items: {
        key: "item",
        title: "item",
        type: "string",
        default: "react",
        options: ["react", "angular", "rust"],
        enumOptions: [
          { value: "react", label: "React" },
          { value: "angular", label: "Angular" },
          { value: "rust", label: "Rust", description: "Cargo and rustfmt files" },
        ],
      },
    },
    {
      key: "opacity",
      title: "Icon opacity",
      type: "number",
      group: "Icons",
      default: 0.8,
      presentation: "slider",
      minimum: 0.2,
      maximum: 1,
      step: 0.05,
    },
    {
      key: "arrows",
      title: "Tree arrows",
      type: "string",
      group: "Icons",
      default: "chevron",
      options: ["chevron", "triangle"],
      enumOptions: [
        { value: "chevron", label: "Chevrons" },
        { value: "triangle", label: "Triangles", description: "As in older IDEs" },
      ],
    },
  ],
};

const PAGE = "plugins.example-controls";
const assets = vi.fn(async (_plugin: string, _prefix: string): Promise<[string, string][]> => [
  ["settingIcon/density/0/light", SVG],
  ["settingIcon/density/0/dark", SVG.replace("M2 3", "M3 3")],
]);
let dispose: () => void;
beforeEach(() => {
  useProject.setState({ settings: null, project: null });
  openSettings();
  assets.mockClear();
  setPluginsBackend({ ...createMemoryPluginsBackend([]), assets });
  dispose = projectSettings("example.controls", declaration);
});
afterEach(() => {
  dispose();
  closeSettings();
  setPluginsBackend(null);
});

function Page({ scope = "global" }: { scope?: "global" | "project" }) {
  const form = useSettingsFormFor(PAGE, scope);
  const Component = useSettingsPages.getState().pages.get(PAGE)!.component as ComponentType;
  return (
    <SettingsFormContext.Provider value={form}>
      <Component />
    </SettingsFormContext.Provider>
  );
}

const staged = (scope: "global" | "project" = "global") =>
  (stagedValue(useSettingsDialog.getState(), scope, "plugins") as Record<string, Record<string, unknown>>)?.[
    "example.controls"
  ];

it("edits an enum with a segmented control showing labels, hints and the option's icon", async () => {
  render(<Page />);
  const group = screen.getByRole("radiogroup", { name: "Density" });
  const compact = within(group).getByRole("radio", { name: "Compact" });
  expect(within(group).getByRole("radio", { name: "Comfortable" })).toHaveAttribute("aria-checked", "true");
  expect(compact).toHaveAttribute("data-tooltip", "Smaller rows");
  expect(assets).toHaveBeenCalledWith("example.controls", "settingIcon/");
  await waitFor(() => expect(compact.querySelector("svg")).not.toBeNull());
  expect(within(group).getByRole("radio", { name: "Custom" }).querySelector("svg")).toBeNull();
  fireEvent.click(compact);
  expect(staged()).toEqual({ density: "compact" });
  // One Tab stop; the arrow keys select the next segment.
  expect(compact).toHaveAttribute("tabindex", "0");
  fireEvent.keyDown(compact, { key: "ArrowRight" });
  expect(staged()).toEqual({ density: "comfortable" });
  fireEvent.keyDown(within(group).getByRole("radio", { name: "Comfortable" }), { key: "End" });
  expect(staged()).toEqual({ density: "custom" });
});

it("hides a setting while its condition is false and shows it when it holds", () => {
  render(<Page />);
  expect(screen.queryByRole("slider", { name: "Row height" })).not.toBeInTheDocument();
  expect(screen.queryByText("Row height")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
  const slider = screen.getByRole("slider", { name: "Row height" });
  expect(slider).toHaveValue("24");
  fireEvent.change(slider, { target: { value: "30" } });
  expect(staged()).toMatchObject({ density: "custom", rowHeight: 30 });
  // `in`: shown for either value, hidden for the others.
  expect(screen.getByRole("textbox", { name: "Folder colour" })).toHaveValue("#3574f0");
  fireEvent.click(screen.getByRole("radio", { name: "Classic" }));
  expect(screen.getByRole("textbox", { name: "Folder colour" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("radio", { name: "None" }));
  expect(screen.queryByRole("textbox", { name: "Folder colour" })).not.toBeInTheDocument();
});

it("edits radio buttons with their hints, and a number slider rounded to its step", () => {
  render(<Page />);
  const specific = screen.getByRole("radio", { name: "Specific" });
  expect(specific).toBeChecked();
  expect(specific).toHaveAccessibleDescription("An icon for each known folder name");
  fireEvent.click(screen.getByRole("radio", { name: "Classic" }));
  expect(staged()).toEqual({ folders: "classic" });
  const opacity = screen.getByRole("slider", { name: "Icon opacity" });
  expect(opacity).toHaveAttribute("aria-valuetext", "0.80");
  fireEvent.change(opacity, { target: { value: "0.35000000000000003" } });
  expect(staged()).toMatchObject({ opacity: 0.35 });
});

it("takes only #rrggbb colours", () => {
  render(<Page />);
  const hex = screen.getByRole("textbox", { name: "Folder colour" });
  fireEvent.change(hex, { target: { value: "#12" } });
  expect(hex).toHaveAttribute("aria-invalid", "true");
  expect(staged()).toBeUndefined();
  fireEvent.change(hex, { target: { value: "#A1B2C3" } });
  expect(staged()).toEqual({ folderColor: "#a1b2c3" });
  expect(screen.getByRole("button", { name: "Color picker" })).toHaveAttribute("aria-haspopup", "dialog");
});

it("edits a string list as a checkbox per enum value, in the enum's order", () => {
  render(<Page />);
  const packs = screen.getByRole("group", { name: "Icon packs" });
  expect(within(packs).getByRole("checkbox", { name: "Rust" })).toBeChecked();
  expect(within(packs).getByRole("checkbox", { name: "Rust" })).toHaveAccessibleDescription("Cargo and rustfmt files");
  fireEvent.click(within(packs).getByRole("checkbox", { name: "React" }));
  expect(staged()).toEqual({ packs: ["react", "rust"] });
  fireEvent.click(within(packs).getByRole("checkbox", { name: "Rust" }));
  expect(staged()).toEqual({ packs: ["react"] });
  // Not a table: no Add button.
  expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
});

it("labels drop-down options with enumOptions", () => {
  render(<Page />);
  expect(screen.getByRole("button", { name: "Tree arrows" })).toHaveTextContent("Chevrons");
});

it("keeps a value the controls can't take out of the page: the default shows instead", () => {
  useProject.setState({
    settings: {
      plugins: { "example.controls": { opacity: 5, folderColor: "red", packs: ["rust", "rust"], density: "huge" } },
    } as never,
  });
  openSettings();
  render(<Page />);
  expect(screen.getByRole("slider", { name: "Icon opacity" })).toHaveValue("0.8");
  expect(screen.getByRole("textbox", { name: "Folder colour" })).toHaveValue("#3574f0");
  expect(screen.getByRole("radio", { name: "Comfortable" })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("checkbox", { name: "Rust" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "React" })).not.toBeChecked();
});

it("stages the new controls in the project scope as overrides", () => {
  render(<Page scope="project" />);
  fireEvent.click(screen.getByRole("radio", { name: "Compact" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Angular" }));
  expect(staged("project")).toEqual({ density: "compact", packs: ["angular", "rust"] });
  expect(staged("global")).toBeUndefined();
});

it("indexes option labels and hints, and translates them with the plugin's catalog", () => {
  const page = useSettingsPages.getState().pages.get(PAGE)!;
  expect(page.keywords).toEqual(expect.arrayContaining(["Chevrons", "Triangles", "As in older IDEs", "Rust"]));
  const [localized] = localizeContributions(
    [{ point: "settings", pluginId: "example.controls", decl: declaration } as never],
    { "example.controls": { Chevrons: "折线箭头", Rust: "Rust 语言", "Smaller rows": "行更矮" } },
  );
  const decl = (localized as { decl: SettingsDecl }).decl;
  expect(decl.properties[6]!.enumOptions![0]!.label).toBe("折线箭头");
  expect(decl.properties[0]!.enumOptions![0]!.description).toBe("行更矮");
  expect(decl.properties[4]!.items!.enumOptions![2]!.label).toBe("Rust 语言");
  // Values stay as declared: they are what the plugin reads.
  expect(decl.properties[6]!.options).toEqual(["chevron", "triangle"]);
});

it("renders an enum without the new fields as the drop-down it always was", () => {
  dispose();
  assets.mockClear();
  dispose = projectSettings("example.controls", {
    title: "Controls",
    properties: [{ key: "shell", title: "Shell", type: "string", default: "sh", options: ["sh", "bash"] }],
  });
  render(<Page />);
  expect(screen.getByRole("button", { name: "Shell" })).toHaveTextContent("sh");
  expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
  expect(assets).not.toHaveBeenCalled();
});
