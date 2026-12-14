import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLocale, tx } from "@/platform/i18n";
import { setContext, useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { provideToolWindowService, useContributions, type ToolWindowContribution } from "@/workbench/contributions";
import { ToolWindowStripe } from "@/workbench/toolwindows/ToolWindows";
import {
  loadToolWindowLayout,
  moveToolWindow,
  resetToolWindowLayout,
  slotOfId,
  useToolWindowLayout,
} from "@/workbench/toolwindows/store";
import { handleRuntimeEvent } from "../runtimeUi";
import { clearViewBadges, setViewBadge } from "../views/viewStore";
import { registerWindowView, revealWindowView, type WindowView } from "../views/viewWindows";

const disposers: (() => void)[] = [];
const show = vi.fn();
const id = "plugin.spring.group:framework";

function add(pluginId: string, decl: Partial<WindowView> & Pick<WindowView, "id">) {
  const mount = vi.fn();
  const registration = registerWindowView(
    pluginId,
    { title: decl.id, location: "right", ...decl },
    "plugin",
    function Body() {
      useEffect(() => {
        mount();
      }, [mount]);
      return <p>{decl.id} body</p>;
    },
  );
  disposers.push(registration.dispose);
  return { ...registration, mount };
}

function WindowContents({ window }: { window: ToolWindowContribution }) {
  const Header = window.headerContent;
  return (
    <>
      {Header && <Header id={window.id} />}
      <window.component id={window.id} />
    </>
  );
}

beforeEach(() => {
  localStorage.clear();
  useContextKeys.setState({}, true);
  useProject.setState({ settings: null });
  clearViewBadges();
  show.mockClear();
  provideToolWindowService({ show } as never);
});

afterEach(() => {
  cleanup();
  clearViewBadges();
  useProject.setState({ settings: null });
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
});

it("collects one plugin's views in declaration order and renders only the selected tab", async () => {
  const first = add("spring", { id: "routes", title: "Routes", location: "left", group: "framework" });
  const second = add("spring", { id: "beans", title: "Beans", group: "framework" });
  const window = useContributions.getState().toolWindows.get(id)!;
  expect(window).toMatchObject({ title: "Routes", anchor: "left", order: 900 });
  expect(window.headerContent).toBeDefined();
  expect(window.tabsReplaceTitle).toBe(true);
  expect([...useContributions.getState().toolWindows.keys()].filter((k) => k.startsWith("plugin.spring"))).toEqual([
    id,
  ]);
  render(<WindowContents window={window} />);
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Routes", "Beans"]);
  expect(first.mount).toHaveBeenCalledOnce();
  expect(second.mount).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  expect(screen.getByText("beans body")).toBeInTheDocument();
  expect(screen.getByText("routes body")).not.toBeVisible();
});

it("keeps other plugins and ungrouped views separate, even when their ids equal a group", () => {
  add("spring", { id: "routes", group: "framework" });
  add("other", { id: "routes", group: "framework" });
  add("spring", { id: "framework" });
  expect(useContributions.getState().toolWindows.has(id)).toBe(true);
  expect(useContributions.getState().toolWindows.has("plugin.other.group:framework")).toBe(true);
  expect(useContributions.getState().toolWindows.has("plugin.spring.framework")).toBe(true);
});

it("reacts to context changes, hides empty groups, and preserves group metadata and active tabs", async () => {
  add("spring", { id: "routes", title: "Routes", group: "framework", when: "plugin.spring.ready" });
  add("spring", { id: "beans", title: "Beans", group: "framework", when: "workspaceContains:pom.xml" });
  expect(useContributions.getState().toolWindows.has(id)).toBe(false);
  act(() => setContext("workspaceContains:pom.xml", true));
  const window = useContributions.getState().toolWindows.get(id)!;
  expect(window.title).toBe("Routes");
  render(<WindowContents window={window} />);
  expect(screen.queryByRole("tab", { name: "Routes" })).toBeNull();
  expect(screen.getByText("beans body")).toBeInTheDocument();
  act(() => setContext("plugin.spring.ready", true));
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  act(() => setContext("unrelated", true));
  expect(useContributions.getState().toolWindows.get(id)).toBe(window);
  expect(screen.getByRole("tab", { name: "Beans" })).toHaveAttribute("aria-selected", "true");
  act(() => setContext("workspaceContains:pom.xml", false));
  expect(screen.getByText("routes body")).toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "Beans" })).toBeNull();
  act(() => setContext("plugin.spring.ready", false));
  expect(useContributions.getState().toolWindows.has(id)).toBe(false);
});

it("keeps legacy ungrouped window ids and removes conditional views until they apply", () => {
  add("legacy", { id: "always" });
  add("legacy", { id: "maybe", when: "plugin.legacy.ready" });
  expect(useContributions.getState().toolWindows.has("plugin.legacy.always")).toBe(true);
  expect(useContributions.getState().toolWindows.has("plugin.legacy.maybe")).toBe(false);
  setContext("plugin.legacy.ready", true);
  expect(useContributions.getState().toolWindows.has("plugin.legacy.maybe")).toBe(true);
  setContext("plugin.legacy.ready", false);
  expect(useContributions.getState().toolWindows.has("plugin.legacy.maybe")).toBe(false);
});

it("reveals the requested grouped tab and never reveals hidden or removed views", () => {
  add("spring", { id: "routes", group: "framework" });
  const second = add("spring", { id: "beans", group: "framework", when: "plugin.spring.ready" });
  revealWindowView("spring", "beans");
  expect(show).not.toHaveBeenCalled();
  setContext("plugin.spring.ready", true);
  const window = useContributions.getState().toolWindows.get(id)!;
  render(<WindowContents window={window} />);
  act(() => revealWindowView("spring", "beans"));
  expect(screen.getByText("beans body")).toBeInTheDocument();
  expect(show).toHaveBeenCalledWith(id, true);
  show.mockClear();
  act(() => second.dispose());
  revealWindowView("spring", "beans");
  expect(show).not.toHaveBeenCalled();
  expect(screen.getByText("routes body")).toBeInTheDocument();
});

it("remembers the selected tab of a grouped plugin tool window across close and reopen", async () => {
  const first = add("spring", { id: "routes", title: "Routes", group: "framework" });
  const second = add("spring", { id: "beans", title: "Beans", group: "framework" });
  const window1 = useContributions.getState().toolWindows.get(id)!;
  const { unmount } = render(<WindowContents window={window1} />);
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  expect(screen.getByRole("tab", { name: "Beans" })).toHaveAttribute("aria-selected", "true");
  unmount();
  first.dispose();
  second.dispose();

  // Re-registering the plugin views in a reopened window restores the "Beans" selection.
  add("spring", { id: "routes", title: "Routes", group: "framework" });
  add("spring", { id: "beans", title: "Beans", group: "framework" });
  const window2 = useContributions.getState().toolWindows.get(id)!;
  render(<WindowContents window={window2} />);
  expect(screen.getByRole("tab", { name: "Beans" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("beans body")).toBeVisible();
  // Avoid disposing the same declaration twice.
  disposers.pop();
});

it("updates SVG icons without changing tab order and withdraws registrations on disposal", () => {
  const first = add("spring", { id: "routes", group: "framework" });
  add("spring", { id: "beans", group: "framework" });
  first.setIcon("ext:spring/view-routes");
  const window = useContributions.getState().toolWindows.get(id)!;
  expect(window.icon).toBe("ext:spring/view-routes");
  render(<WindowContents window={window} />);
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["routes", "beans"]);
  cleanup();
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  expect(useContributions.getState().toolWindows.has(id)).toBe(false);
  setContext("plugin.spring.ready", true);
  expect(useContributions.getState().toolWindows.has(id)).toBe(false);
});

it("shows plugin tab labels verbatim in a translated IDE", async () => {
  await act(() => setLocale("zh"));
  try {
    add("spring", { id: "routes", title: "Refresh", group: "framework" });
    const window = useContributions.getState().toolWindows.get(id)!;
    expect(window.verbatim).toBe(true);
    render(<WindowContents window={window} />);
    expect(screen.getByRole("tab", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: tx("Refresh") })).toBeNull();
  } finally {
    await act(() => setLocale("en"));
  }
});

it("retains an opened tab's local state while switching tabs", async () => {
  const first = registerWindowView(
    "spring",
    { id: "draft", title: "Draft", location: "right", group: "framework" },
    "plugin",
    () => <input aria-label="Plugin draft" />,
  );
  disposers.push(first.dispose);
  add("spring", { id: "beans", title: "Beans", group: "framework" });
  const window = useContributions.getState().toolWindows.get(id)!;
  render(<WindowContents window={window} />);
  const input = screen.getByRole("textbox", { name: "Plugin draft" });
  await userEvent.type(input, "retain this draft");
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  expect(input).not.toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "Draft" }));
  expect(screen.getByRole("textbox", { name: "Plugin draft" })).toBe(input);
  expect(input).toHaveValue("retain this draft");
});

it("keeps views primary unless secondary is explicitly true in every dock", () => {
  for (const location of ["left", "right", "bottom"] as const) {
    for (const secondary of [undefined, false, true]) {
      for (const header of [undefined, "none"] as const) {
        const id = `${location}-${secondary}-${header}`;
        add("split", { id, location, secondary, header });
        expect(useContributions.getState().toolWindows.get(`plugin.split.${id}`)?.secondary).toBe(secondary === true);
      }
    }
  }
});

it("uses the first group member's split even when hidden", () => {
  add("spring", { id: "routes", group: "framework", secondary: true, when: "plugin.spring.ready" });
  add("spring", { id: "beans", group: "framework", secondary: false });
  expect(useContributions.getState().toolWindows.get(id)?.secondary).toBe(true);
  setContext("plugin.spring.ready", true);
  expect(useContributions.getState().toolWindows.get(id)?.secondary).toBe(true);
});

it("preserves a user's moved placement across registration and layout reload", () => {
  localStorage.clear();
  resetToolWindowLayout();
  loadToolWindowLayout("/plugin-split-test");
  try {
    const view = add("split", { id: "panel", location: "right", secondary: true });
    const id = "plugin.split.panel";
    expect(slotOfId(id)).toBe("right-split");
    moveToolWindow(id, "right");
    view.setIcon("folder");
    loadToolWindowLayout("/plugin-split-test");
    expect(slotOfId(id)).toBe("right");
    moveToolWindow(id, "bottom-split");
    view.setIcon("plugin");
    loadToolWindowLayout("/plugin-split-test");
    expect(slotOfId(id)).toBe("bottom-split");
  } finally {
    resetToolWindowLayout();
    localStorage.clear();
  }
});

it("discards a conditionally hidden tab and keeps it lazy when it becomes available again", async () => {
  setContext("plugin.spring.ready", true);
  add("spring", { id: "routes", title: "Routes", group: "framework" });
  add("spring", { id: "beans", title: "Beans", group: "framework", when: "plugin.spring.ready" });
  const window = useContributions.getState().toolWindows.get(id)!;
  render(<WindowContents window={window} />);
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  await userEvent.click(screen.getByRole("tab", { name: "Routes" }));
  expect(screen.getByText("beans body")).not.toBeVisible();
  act(() => setContext("plugin.spring.ready", false));
  expect(screen.queryByText("beans body")).toBeNull();
  act(() => setContext("plugin.spring.ready", true));
  expect(screen.queryByText("beans body")).toBeNull();
  await userEvent.click(screen.getByRole("tab", { name: "Beans" }));
  expect(screen.getByText("beans body")).toBeVisible();
});

it("renders plugin view badges via StripeBadge and respects showToolWindowBadges", () => {
  add("linter", { id: "findings", title: "Findings", location: "left" });
  const tw = useContributions.getState().toolWindows.get("plugin.linter.findings")!;
  expect(tw.useBadge).toBeDefined();

  render(<ToolWindowStripe side="left" visible={useToolWindowLayout.getState().visible} windows={[tw]} />);
  const button = screen.getByRole("button", { name: "Findings" });
  expect(button).toHaveTextContent("");

  act(() => handleRuntimeEvent({ type: "viewBadgeChanged", pluginId: "linter", view: "findings", badge: "12" }));
  expect(button).toHaveTextContent("12");

  // Numbers above 99 render as "99+".
  act(() => handleRuntimeEvent({ type: "viewBadgeChanged", pluginId: "linter", view: "findings", badge: "150" }));
  expect(button).toHaveTextContent("99+");

  // Respects Settings > Appearance > Tool Windows > Show tool window badges.
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: false } } }));
  expect(button).not.toHaveTextContent("99+");
  act(() => useProject.setState({ settings: { appearance: { showToolWindowBadges: true } } }));
  expect(button).toHaveTextContent("99+");

  // Short text badges display verbatim; "0", "", and null clear the badge.
  act(() => handleRuntimeEvent({ type: "viewBadgeChanged", pluginId: "linter", view: "findings", badge: "!" }));
  expect(button).toHaveTextContent("!");
  act(() => handleRuntimeEvent({ type: "viewBadgeChanged", pluginId: "linter", view: "findings", badge: "0" }));
  expect(button).not.toHaveTextContent("!");
  expect(button).not.toHaveTextContent("0");

  act(() => setViewBadge("linter", "findings", "5"));
  expect(button).toHaveTextContent("5");
  act(() => handleRuntimeEvent({ type: "viewBadgeChanged", pluginId: "linter", view: "findings", badge: null }));
  expect(button).not.toHaveTextContent("5");
});

it("shows member badges on grouped tabs and aggregates visible members on the stripe icon", () => {
  add("spring", { id: "routes", title: "Routes", location: "left", group: "framework" });
  add("spring", { id: "beans", title: "Beans", location: "left", group: "framework", when: "plugin.spring.ready" });
  setContext("plugin.spring.ready", true);

  const tw = useContributions.getState().toolWindows.get(id)!;
  render(
    <>
      <ToolWindowStripe side="left" visible={useToolWindowLayout.getState().visible} windows={[tw]} />
      <WindowContents window={tw} />
    </>,
  );

  const stripeButton = screen.getByRole("button", { name: "Routes" });
  act(() => {
    setViewBadge("spring", "routes", "3");
    setViewBadge("spring", "beans", "5");
  });
  expect(screen.getByRole("tab", { name: /Routes/ })).toHaveTextContent("Routes3");
  expect(screen.getByRole("tab", { name: /Beans/ })).toHaveTextContent("Beans5");
  expect(stripeButton).toHaveTextContent("8");

  // Numeric sum above 99 caps at "99+".
  act(() => {
    setViewBadge("spring", "routes", "60");
    setViewBadge("spring", "beans", "50");
  });
  expect(stripeButton).toHaveTextContent("99+");

  // Hiding a member removes its contribution from the stripe badge.
  act(() => setContext("plugin.spring.ready", false));
  expect(stripeButton).toHaveTextContent("60");

  // Mixed text + numeric falls back to the first visible badged member's badge.
  act(() => {
    setContext("plugin.spring.ready", true);
    setViewBadge("spring", "routes", "!");
    setViewBadge("spring", "beans", "4");
  });
  expect(stripeButton).toHaveTextContent("!");

  // Clearing all hides the stripe badge.
  act(() => {
    setViewBadge("spring", "routes", null);
    setViewBadge("spring", "beans", "");
  });
  expect(stripeButton).toHaveTextContent("");
});
