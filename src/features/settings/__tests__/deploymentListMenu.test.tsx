import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import { useContextMenuStore } from "@/ui";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { stagedValue, useSettingsDialog } from "../model/staging";
import { DEPLOYMENT_PAGES } from "../pages/deployment";
import { preloadBuiltinPage } from "../pages/lazyPage";

const server = (id: string, name: string) => ({ ...DEFAULT_DEPLOYMENT_SERVER, id, name });
let scope: "project" | "global" = "project";
const CONTEXTS = {
  project: { pageId: "build.deployment", scope: "project" },
  global: { pageId: "build.deployment", scope: "global" },
} as const;

beforeAll(() => preloadBuiltinPage("build.deployment"));

beforeEach(() => {
  scope = "project";
  const base = structuredClone(DEFAULT_SETTINGS) as typeof DEFAULT_SETTINGS & { deployment: Record<string, unknown> };
  base.deployment = { ...base.deployment, servers: [server("a", "Alpha"), server("b", "Beta")], defaultServer: "a" };
  useSettingsDialog.setState({ base, globalBase: structuredClone(base), staged: {}, query: "" });
});
afterEach(() => {
  act(() => useContextMenuStore.setState({ menu: null }));
  cleanup();
});

function renderList() {
  const page = DEPLOYMENT_PAGES.find((p) => p.id === "build.deployment")!;
  const option = page
    .sections!.flatMap((s) => s.options)
    .find((o) => o.kind === "custom" && o.label === "Deployment servers");
  const Editor = (option as unknown as { component: ComponentType }).component;
  render(
    <PageContext.Provider value={CONTEXTS[scope]}>
      <Editor />
    </PageContext.Provider>,
  );
}

const menuItem = (label: string) => {
  const item = useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === label) as {
    run?: () => void;
    disabled?: boolean;
  };
  return item;
};
const staged = (key: string) => stagedValue(useSettingsDialog.getState(), scope, key);

it("offers Add, Duplicate, Use as Default and Remove on a server row", () => {
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("option", { name: /Beta/ })).toHaveAttribute("aria-selected", "true");
  expect(menuItem("Add")).toBeDefined();
  act(() => menuItem("Use as Default").run!());
  expect(staged("deployment.defaultServer")).toBe("b");
  fireEvent.contextMenu(screen.getByRole("option", { name: /Beta/ }));
  expect(menuItem("Use as Default")).toBeUndefined();
  expect(menuItem("Stop Using as Default")).toBeDefined();
  act(() => menuItem("Duplicate").run!());
  expect((staged("deployment.servers") as { name: string }[]).map((s) => s.name)).toEqual([
    "Alpha",
    "Beta",
    "Beta (copy)",
  ]);
  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  act(() => menuItem("Remove").run!());
  expect((staged("deployment.servers") as { name: string }[]).map((s) => s.name)).toEqual(["Beta", "Beta (copy)"]);
});

it("only adds from the empty part of the list", () => {
  renderList();
  fireEvent.contextMenu(screen.getByRole("listbox", { name: "Deployment servers" }));
  const labels = useContextMenuStore.getState().menu!.items.map((i) => ("label" in i ? i.label : i.kind));
  expect(labels).toEqual(["Add"]);
});

const group = (id: string, name: string, servers: string[]) => ({ id, name, servers });
const withGroups = (groups: ReturnType<typeof group>[]) =>
  act(() =>
    useSettingsDialog.setState((s) => ({
      base: { ...s.base, deployment: { ...s.base.deployment, groups } } as typeof s.base,
    })),
  );
const addSubmenu = () => (menuItem("Add") as unknown as { submenu: { label: string; run: () => void }[] }).submenu;
const members = () =>
  (staged("deployment.groups") as { id: string; servers: string[] }[]).map((g) => [g.id, g.servers]);

it("shows no groups message when none exist", () => {
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  expect(screen.getByText("No server groups. Use Add › Server Group to create one.")).toBeInTheDocument();
});

it("lists a checkbox per group with the server's membership, and edits it from the server side", () => {
  withGroups([group("g1", "Web", ["a"]), group("g2", "Db", []), group("g3", "Both", ["a", "b"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  const box = (name: string) => screen.getByRole("checkbox", { name });
  expect([box("Web"), box("Db"), box("Both")].map((c) => (c as HTMLInputElement).checked)).toEqual([true, false, true]);
  fireEvent.click(box("Db"));
  fireEvent.click(box("Web"));
  expect(members()).toEqual([
    ["g1", []],
    ["g2", ["a"]],
    ["g3", ["a", "b"]],
  ]);
  // The group's own list shows the same members and the row badge the count.
  fireEvent.mouseDown(screen.getByRole("option", { name: /Db/ }));
  expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Beta" })).not.toBeChecked();
});

it("Beta is in several groups only where listed", () => {
  withGroups([group("g1", "Web", ["a"]), group("g3", "Both", ["a", "b"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("checkbox", { name: "Web" })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Both" })).toBeChecked();
});

it("Add › Server on a group's menu puts the new server in that group; elsewhere it does not", () => {
  withGroups([group("g1", "Web", ["a"])]);
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Web/ }));
  const addGroupItems = addSubmenu();
  act(() => addGroupItems.find((i) => i.label === "Server")!.run());
  const servers = staged("deployment.servers") as { id: string; name: string }[];
  expect(servers).toHaveLength(3);
  expect(members()).toEqual([["g1", ["a", servers[2]!.id]]]);

  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  const plain = addSubmenu();
  act(() => plain.find((i) => i.label === "Server")!.run());
  expect(members()).toEqual([["g1", ["a", servers[2]!.id]]]);
});

it("removing a member server drops it from groups; renaming a group keeps membership", () => {
  withGroups([group("g1", "Web", ["a", "b"])]);
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  act(() => menuItem("Remove").run!());
  expect(members()).toEqual([["g1", ["b"]]]);
  fireEvent.mouseDown(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("checkbox", { name: "Web" })).toBeChecked();
});

it("renaming a group keeps its members and the server's checkbox shows the new name", () => {
  withGroups([group("g1", "Web", ["a"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Web/ }));
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Frontend" } });
  expect(members()).toEqual([["g1", ["a"]]]);
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  expect(screen.getByRole("checkbox", { name: "Frontend" })).toBeChecked();
});

it("ticks a group from the keyboard", async () => {
  withGroups([group("g1", "Web", [])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  const box = screen.getByRole("checkbox", { name: "Web" });
  box.focus();
  expect(box).toHaveFocus();
  await userEvent.keyboard(" ");
  expect(members()).toEqual([["g1", ["a"]]]);
});

it("edits membership in the Global scope too, and staged edits are discarded by Cancel", () => {
  scope = "global";
  act(() =>
    useSettingsDialog.setState((s) => ({
      globalBase: {
        ...s.globalBase,
        deployment: {
          ...s.globalBase.deployment,
          groups: [group("g1", "Web", [])],
        },
      } as typeof s.globalBase,
    })),
  );
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Web" }));
  expect(members()).toEqual([["g1", ["a"]]]);
  act(() => useSettingsDialog.setState({ staged: {} }));
  expect(members()).toEqual([["g1", []]]);
});

const setBase = (deployment: Record<string, unknown>) =>
  act(() =>
    useSettingsDialog.setState((s) => {
      const base = { ...s.base, deployment: { ...s.base.deployment, ...deployment } } as typeof s.base;
      return { base, globalBase: base };
    }),
  );
const badges = () => screen.queryAllByText("default");
const add = () => {
  fireEvent.contextMenu(screen.getByRole("listbox", { name: "Deployment servers" }));
  const items = addSubmenu();
  act(() => items.find((i) => i.label === "Server")!.run());
};
const remove = (name: RegExp) => {
  fireEvent.contextMenu(screen.getByRole("option", { name }));
  act(() => menuItem("Remove").run!());
};

it.each(["project", "global"] as const)(
  "stops using the default from the context menu, and adding or removing servers picks no new one (%s)",
  (in_) => {
    scope = in_;
    renderList();
    expect(badges()).toHaveLength(1);
    fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
    act(() => menuItem("Stop Using as Default").run!());
    // Written as an empty value: in a project it hides the global default instead of falling back to it.
    expect(useSettingsDialog.getState().staged[`${in_}|deployment.defaultServer`]?.value).toBe("");
    expect(badges()).toHaveLength(0);
    add();
    remove(/Alpha/);
    expect(staged("deployment.defaultServer")).toBe("");
    expect(badges()).toHaveLength(0);
  },
);

it("toggles the default from the toolbar with the keyboard, keeping focus on the button", async () => {
  renderList();
  screen.getByRole("button", { name: "Stop Using as Default" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(staged("deployment.defaultServer")).toBe("");
  expect(screen.getByRole("button", { name: "Use as Default" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(staged("deployment.defaultServer")).toBe("a");
});

it("stops using a default group", () => {
  setBase({ groups: [group("g1", "Web", ["a"])], defaultServer: "g1" });
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Web/ }));
  act(() => menuItem("Stop Using as Default").run!());
  expect(staged("deployment.defaultServer")).toBe("");
  expect(badges()).toHaveLength(0);
});

it("leaves no default when the default server or group is removed", () => {
  renderList();
  remove(/Alpha/);
  expect(staged("deployment.defaultServer")).toBe("");
  cleanup();
  act(() => useSettingsDialog.setState({ staged: {} }));
  setBase({ groups: [group("g1", "Web", ["a"])], defaultServer: "g1" });
  renderList();
  remove(/Web/);
  expect(staged("deployment.defaultServer")).toBe("");
});

it("shows no default badge when the stored default is empty or no longer exists", () => {
  setBase({ defaultServer: "" });
  renderList();
  expect(badges()).toHaveLength(0);
  setBase({ defaultServer: "gone" });
  expect(badges()).toHaveLength(0);
});

it("makes the first server added to an empty list the default, and not the second", () => {
  setBase({ servers: [], defaultServer: "" });
  renderList();
  add();
  const [first] = staged("deployment.servers") as { id: string }[];
  expect(staged("deployment.defaultServer")).toBe(first!.id);
  add();
  expect(staged("deployment.defaultServer")).toBe(first!.id);
});
