import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addContributedIconTheme,
  useContributedIconThemes,
  type IconThemeChoice,
  type IconThemeDetails,
  type IconThemeSettingItem,
  type IconThemePreviews,
} from "@/platform/themes";
import { registerExternalIcons } from "@/ui";
import { useSettingsPages } from "@/workbench/contributions";
import { trackIconThemePages } from "../iconThemePages";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { BEHAVIOR_PAGES } from "../pages/behavior";

const savedDialog = useSettingsDialog.getState();
const KEY = "global|appearance.fileIconThemeOptions";
const PAGE = "plugins.p.t";
const staged = () => useSettingsDialog.getState().staged[KEY]?.value as Record<string, Record<string, unknown>>;

const DETAILS: IconThemeDetails = {
  groups: [{ id: "tests", name: "Tests", enabled: false }],
  choices: [
    {
      id: "arrows",
      name: "Arrows style",
      default: "plain",
      options: [
        { id: "plain", name: "Default" },
        { id: "plus", name: "Plus-Minus" },
      ],
    },
  ],
  accent: true,
  settings: [
    {
      title: "Toggles",
      items: [
        { option: "hideFiles", label: "Files on", hint: "Shows file icons", invert: true },
        { option: "hidePsiIcons", label: "Hide symbols" },
        { option: "fileIconsForCode", label: "File icons for code", hint: "Kotlin and Java files use file icons" },
      ],
    },
    { title: "Packs", items: [{ option: "groups", columns: 2 }] },
    {
      title: "Looks",
      items: [
        { option: "choice", choice: "arrows" },
        { option: "rowHeight", label: "Line height", default: 30 },
        { option: "accent", label: "Accent", default: "#112233" },
      ],
    },
  ],
};

const theme = (details: IconThemeDetails | null, previews?: IconThemeChoice["previews"]): IconThemeChoice => ({
  id: "p/t",
  label: "Atom",
  settingsPage: PAGE,
  details: async () => details,
  previews,
});

const SVG = (id: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z" data-icon="${id}"/></svg>`;

const WITH_ICONS: IconThemeDetails = {
  ...DETAILS,
  groups: [
    { id: "tests", name: "Tests", enabled: false, icon: "tests" },
    { id: "docs", name: "Docs", enabled: true },
  ],
  choices: [
    {
      id: "arrows",
      name: "Arrows style",
      default: "plain",
      options: [
        { id: "plain", name: "Default", icon: "arrow" },
        { id: "plus", name: "Plus-Minus" },
      ],
    },
  ],
  settings: DETAILS.settings.map((s) => ({
    ...s,
    items: s.items.filter((i) => ["groups", "choice"].includes(i.option)),
  })),
};

const released = vi.fn();

/** Registers the icons the way the plugin host does, under names apart from any applied theme's. */
const previews: NonNullable<IconThemeChoice["previews"]> = async (icons) => {
  const unregister = registerExternalIcons(icons.map((i) => [`ext:preview/p/t/${i}`, SVG(i)]));
  return {
    name: (icon) => `ext:preview/p/t/${icon}`,
    release: () => {
      released();
      unregister();
    },
  } satisfies IconThemePreviews;
};

/** The theme icons drawn in a control's row (the checkbox's own tick is not one). */
const shown = (control: HTMLElement) =>
  Array.from(control.closest("label")!.querySelectorAll("path[data-icon]"), (p) => p.getAttribute("data-icon"));

function select(selected: string, options: unknown = {}) {
  const base = validateSettings({ appearance: { fileIconTheme: selected, fileIconThemeOptions: options } });
  useSettingsDialog.setState({ base, globalBase: base, staged: {} });
}

const page = () => useSettingsPages.getState().pages.get(PAGE);

async function openPage() {
  await waitFor(() => expect(page()).toBeDefined());
  const Page = page()!.component!;
  const { container } = render(<Page />);
  // The page's code loads when it is first shown.
  await waitFor(() => expect(container).not.toBeEmptyDOMElement());
}

let stop: () => void = () => {};

beforeEach(() => {
  stop = trackIconThemePages();
});

afterEach(() => {
  stop();
  useSettingsDialog.setState(savedDialog);
  useContributedIconThemes.setState({ themes: [] });
});

describe("icon theme settings page", () => {
  it("is registered from the theme's settings while the theme is contributed", async () => {
    const remove = addContributedIconTheme(theme(DETAILS));
    await waitFor(() => expect(page()?.title).toBe("Atom"));
    expect(page()?.keywords).toEqual(expect.arrayContaining(["Toggles", "Files on", "Line height", "Tests"]));
    act(remove);
    expect(page()).toBeUndefined();
  });

  it("is not registered for themes without settings", async () => {
    addContributedIconTheme(theme(null));
    addContributedIconTheme({ ...theme({ ...DETAILS, settings: [] }), id: "p/u", settingsPage: "plugins.p.u" });
    await new Promise((r) => setTimeout(r, 0));
    expect(page()).toBeUndefined();
    expect(useSettingsPages.getState().pages.has("plugins.p.u")).toBe(false);
  });

  it("renders the sections and items the theme declares", async () => {
    addContributedIconTheme(theme(DETAILS));
    select("");
    await openPage();
    for (const title of ["Toggles", "Packs", "Looks"]) {
      expect(screen.getByRole("region", { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText("Shows file icons")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /saturation/i })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Files on" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Hide symbols" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "File icons for code" })).not.toBeChecked();
    expect(screen.getByText("Kotlin and Java files use file icons")).toBeInTheDocument();
  });

  it("stages the options with the theme's defaults, keeping other themes' options", async () => {
    addContributedIconTheme(theme(DETAILS));
    select("", { "q/u": { hideFiles: true } });
    await openPage();
    fireEvent.click(screen.getByRole("checkbox", { name: "Files on" }));
    expect(staged()["p/t"]).toMatchObject({ hideFiles: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Hide symbols" }));
    expect(staged()["p/t"]).toMatchObject({ hidePsiIcons: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "File icons for code" }));
    expect(staged()["p/t"]).toMatchObject({ fileIconsForCode: true });
    fireEvent.click(screen.getByRole("checkbox", { name: "Tests" }));
    expect(staged()["p/t"]).toMatchObject({ groups: { tests: true } });
    fireEvent.click(screen.getByRole("button", { name: "Arrows style" }));
    fireEvent.click(await screen.findByRole("option", { name: "Plus-Minus" }));
    expect(staged()["p/t"]).toMatchObject({ choices: { arrows: "plus" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Line height" }));
    expect(staged()["p/t"]).toMatchObject({ rowHeight: 30 });
    fireEvent.click(screen.getByRole("checkbox", { name: "Accent" }));
    expect(staged()["p/t"]).toMatchObject({ accent: "#112233" });
    expect(staged()["q/u"]).toMatchObject({ hideFiles: true });
  });

  it("is no longer part of Settings › Appearance", () => {
    addContributedIconTheme(theme(DETAILS));
    select("p/t");
    const option = BEHAVIOR_PAGES.find((p) => p.id === "appearance")!
      .sections!.flatMap((s) => s.options)
      .find((o) => o.kind === "custom" && o.label === "File icon theme")!;
    if (option.kind !== "custom") throw new Error("File icon theme row missing");
    const Row = option.component;
    render(<Row />);
    expect(screen.queryByRole("checkbox", { name: "Files on" })).toBeNull();
  });

  describe("icon previews", () => {
    const open = async (details: IconThemeDetails, loader: IconThemeChoice["previews"] = previews) => {
      addContributedIconTheme(theme(details, loader));
      select("");
      await openPage();
    };

    afterEach(() => released.mockClear());

    it("shows the icon of each pack that declares one, with the theme not selected", async () => {
      await open(WITH_ICONS);
      expect(shown(screen.getByRole("checkbox", { name: "Tests" }))).toEqual(["tests"]);
      const label = screen.getByRole("checkbox", { name: "Tests" }).closest("label")!;
      expect(label.querySelector("svg[width='16'][height='16'] path[data-icon]")).not.toBeNull();
    });

    it("keeps the labels aligned with an empty slot for packs without an icon", async () => {
      await open(WITH_ICONS);
      const docs = screen.getByRole("checkbox", { name: "Docs" }).closest("label")!;
      expect(shown(screen.getByRole("checkbox", { name: "Docs" }))).toEqual([]);
      expect(docs.textContent).toBe("Docs");
      expect(docs.querySelector("[class*=iconPackSlot]")).not.toBeNull();
    });

    it("shows the icon of the picked choice option in the dropdown and its list", async () => {
      await open(WITH_ICONS);
      const trigger = screen.getByRole("button", { name: "Arrows style" });
      expect(trigger.querySelector("path[data-icon='arrow']")).not.toBeNull();
      fireEvent.click(trigger);
      const plain = await screen.findByRole("option", { name: "Default" });
      expect(plain.querySelector("path[data-icon='arrow']")).not.toBeNull();
      expect((await screen.findByRole("option", { name: "Plus-Minus" })).querySelector("path[data-icon]")).toBeNull();
    });

    it("renders exactly as before when the theme declares no icons", async () => {
      const loader = vi.fn(previews);
      await open(DETAILS, loader);
      expect(loader).not.toHaveBeenCalled();
      const label = screen.getByRole("checkbox", { name: "Tests" }).closest("label")!;
      expect(label.querySelector("svg")).toBeNull();
      expect(label.querySelector("[class*=iconPack]")).toBeNull();
      expect(label.textContent).toBe("Tests");
      expect(screen.getByRole("button", { name: "Arrows style" }).querySelector("svg path[data-icon]")).toBeNull();
    });

    it("renders no icon for ones that could not be loaded, and still works", async () => {
      await open(WITH_ICONS, async () => ({ name: () => undefined, release: released }));
      const tests = screen.getByRole("checkbox", { name: "Tests" });
      expect(tests.closest("label")!.querySelector("svg")).toBeNull();
      fireEvent.click(tests);
      expect(staged()["p/t"]).toMatchObject({ groups: { tests: true } });
    });

    it("releases the icons when the page goes away", async () => {
      const remove = addContributedIconTheme(theme(WITH_ICONS, previews));
      await waitFor(() => expect(page()).toBeDefined());
      act(remove);
      expect(released).toHaveBeenCalledTimes(1);
    });
  });

  describe("choice presentation", () => {
    const FAMILY: IconThemeDetails = {
      ...WITH_ICONS,
      groups: [{ id: "docs", name: "Docs", enabled: true }],
      choices: [
        {
          id: "family-kt",
          name: "Kotlin",
          default: "base",
          options: [
            { id: "base", name: "Base", icon: "kt" },
            { id: "alt", name: "Alt", icon: "kt-alt" },
            { id: "alt-2", name: "Alt 2" },
          ],
        },
      ],
    };
    const withItem = (presentation?: IconThemeSettingItem["presentation"]): IconThemeDetails => ({
      ...FAMILY,
      settings: [
        {
          title: "Families",
          items: [
            { option: "groups" },
            { option: "choice", choice: "family-kt", hint: "Used by Kotlin files", presentation },
          ],
        },
      ],
    });
    const open = async (details: IconThemeDetails, options: unknown = {}) => {
      addContributedIconTheme(theme(details, previews));
      select("", options);
      await openPage();
    };

    it("renders radio buttons with each option's preview icon and stages the picked option", async () => {
      await open(withItem("radio"));
      const group = await screen.findByRole("radiogroup", { name: "Kotlin" });
      expect(screen.queryByRole("button", { name: "Kotlin" })).toBeNull();
      expect(
        within(group)
          .getAllByRole("radio")
          .map((r) => (r as HTMLInputElement).checked),
      ).toEqual([true, false, false]);
      await waitFor(() => expect(shown(within(group).getByRole("radio", { name: "Base" }))).toEqual(["kt"]));
      expect(shown(within(group).getByRole("radio", { name: "Alt" }))).toEqual(["kt-alt"]);
      expect(shown(within(group).getByRole("radio", { name: "Alt 2" }))).toEqual([]);
      expect(screen.getByText("Used by Kotlin files")).toBeInTheDocument();
      fireEvent.click(within(group).getByRole("radio", { name: "Alt" }));
      expect(staged()["p/t"]).toMatchObject({ choices: { "family-kt": "alt" } });
    });

    it("shows the stored option as selected", async () => {
      await open(withItem("radio"), { "p/t": { choices: { "family-kt": "alt-2" } } });
      const group = await screen.findByRole("radiogroup", { name: "Kotlin" });
      expect(within(group).getByRole("radio", { name: "Alt 2" })).toBeChecked();
      expect(within(group).getByRole("radio", { name: "Base" })).not.toBeChecked();
    });

    it("renders a segmented control and stages the picked option", async () => {
      await open(withItem("segmented"));
      const group = await screen.findByRole("radiogroup", { name: "Kotlin" });
      const segments = within(group).getAllByRole("radio");
      expect(segments.map((b) => b.tagName)).toEqual(["BUTTON", "BUTTON", "BUTTON"]);
      expect(within(group).getByRole("radio", { name: "Base" })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(within(group).getByRole("radio", { name: "Alt 2" }));
      expect(staged()["p/t"]).toMatchObject({ choices: { "family-kt": "alt-2" } });
    });

    it.each([undefined, "select" as const])("keeps the dropdown for presentation %s", async (presentation) => {
      await open(withItem(presentation));
      fireEvent.click(await screen.findByRole("button", { name: "Kotlin" }));
      expect(await screen.findByRole("option", { name: "Alt 2" })).toBeInTheDocument();
      expect(screen.queryByRole("radiogroup", { name: "Kotlin" })).toBeNull();
    });

    it("lists only the groups no choice owns", async () => {
      // The page gets the summary without the owned groups: `Docs` is the only one left.
      await open(withItem("radio"));
      expect(await screen.findByRole("checkbox", { name: "Docs" })).toBeInTheDocument();
      expect(screen.queryByRole("checkbox", { name: /Kotlin/ })).toBeNull();
    });

    it("renders no checkbox list when every group is owned", async () => {
      await open({ ...withItem("radio"), groups: [] });
      await screen.findByRole("radiogroup", { name: "Kotlin" });
      expect(screen.queryByRole("checkbox")).toBeNull();
    });
  });
});
