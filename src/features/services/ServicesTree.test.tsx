import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import {
  ToolWindowShownProvider,
  registerServiceSelectionItems,
  useServiceProviders,
  type ServiceContext,
  type ServiceTreeItem,
} from "@/workbench/contributions";
import { ServicesTreeView } from "./ServicesTree";
import { useServicesTree } from "./tree";
import { selectedServices, selectionActions, selectionMenu } from "./selection";

const menu = vi.hoisted(() => vi.fn());
vi.mock("@/ui", async (original) => ({ ...(await original<typeof import("@/ui")>()), showContextMenu: menu }));

const roots: ServiceTreeItem[] = ["one", "two", "three"].map((key) => ({ key, label: key, icon: "run" }));
const run = vi.fn();
const stop = vi.fn();
const remove = vi.fn();
const select = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  useServicesTree.setState({ roots: {}, selectedKeys: new Set(), selectedKey: null, expanded: new Set() });
  useServiceProviders.setState({
    providers: new Map([
      [
        "test",
        {
          id: "test",
          useRoots: () => roots,
          actions: (item) => [
            { id: "run", title: "Run", icon: "run", run: () => run(item.key) },
            { id: "stop", title: "Stop", icon: "stop", disabled: item.key === "three", run: () => stop(item.key) },
          ],
          menu: (item) => [
            { id: "run", label: item.key === "two" ? "Rerun" : "Run", run: () => run(item.key) },
            { label: "Remove from Services", run: () => remove(item.key) },
          ],
          detail: ({ item }) => <div data-testid="detail">{item.label}</div>,
          select: (item) => select(item.key),
        },
      ],
    ]),
  });
});

function setup() {
  render(<ServicesTreeView />);
  const tree = screen.getByRole("tree", { name: "Services" });
  const row = (name: string) => within(tree).getByText(name);
  const selected = () =>
    within(tree)
      .getAllByRole("treeitem")
      .filter((r) => r.getAttribute("aria-selected") === "true")
      .map((r) => r.textContent);
  const toolbar = screen.getByRole("toolbar");
  return { tree, row, selected, toolbar };
}

describe("Services selection → actions", () => {
  it.each([
    { os: "macos", modifier: "metaKey" },
    { os: "windows", modifier: "ctrlKey" },
    { os: "linux", modifier: "ctrlKey" },
  ])("$modifier on $os toggles rows and Run applies to the selection", ({ os, modifier }) => {
    const previousOs = usePlatform.getState().os;
    usePlatform.setState({ os });
    try {
      const { row, selected, toolbar } = setup();
      fireEvent.mouseDown(row("one"));
      fireEvent.mouseDown(row("two"), { [modifier]: true });
      expect(selected()).toEqual(["one", "two"]);
      expect(screen.getByTestId("detail")).toHaveTextContent("two");
      fireEvent.click(within(toolbar).getByRole("button", { name: "Run" }));
      expect(run.mock.calls).toEqual([["one"], ["two"]]);
      fireEvent.mouseDown(row("one"), { [modifier]: true });
      expect(selected()).toEqual(["two"]);
      fireEvent.mouseDown(row("two"), { [modifier]: true });
      expect(selected()).toEqual([]);
      expect(screen.queryByTestId("detail")).not.toBeInTheDocument();
    } finally {
      usePlatform.setState({ os: previousOs });
    }
  });

  it("tells the provider which node became the lead selection", () => {
    const { row } = setup();
    fireEvent.mouseDown(row("one"));
    fireEvent.mouseDown(row("two"));
    expect(select.mock.calls).toEqual([["one"], ["two"]]);
  });

  it("drops the detail pane (and what it streams) while the Services window is hidden", () => {
    const view = (shown: boolean) => (
      <ToolWindowShownProvider value={shown}>
        <ServicesTreeView />
      </ToolWindowShownProvider>
    );
    const { rerender } = render(view(true));
    fireEvent.mouseDown(within(screen.getByRole("tree", { name: "Services" })).getByText("one"));
    expect(screen.getByTestId("detail")).toHaveTextContent("one");
    rerender(view(false));
    expect(screen.queryByTestId("detail")).not.toBeInTheDocument();
    rerender(view(true));
    expect(screen.getByTestId("detail")).toHaveTextContent("one");
  });

  it("Expand All and Collapse All reach lazy nodes and tell their provider", () => {
    const expand = vi.fn();
    const lazy: ServiceTreeItem[] = [{ key: "lazy", label: "lazy", icon: "run", expandable: true, children: [] }];
    useServiceProviders.setState({
      providers: new Map([["lazy", { id: "lazy", useRoots: () => lazy, expand: (i, open) => expand(i.key, open) }]]),
    });
    render(<ServicesTreeView />);
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(useServicesTree.getState().expanded.has("lazy")).toBe(true);
    expect(expand.mock.calls).toEqual([["lazy", true]]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(expand.mock.calls).toEqual([
      ["lazy", true],
      ["lazy", false],
    ]);
  });

  it("Shift click selects a range; Stop skips disabled services", () => {
    const { row, selected, toolbar } = setup();
    fireEvent.mouseDown(row("one"));
    fireEvent.mouseDown(row("three"), { shiftKey: true });
    expect(selected()).toEqual(["one", "two", "three"]);
    fireEvent.click(within(toolbar).getByRole("button", { name: "Stop" }));
    expect(stop.mock.calls).toEqual([["one"], ["two"]]);
  });

  it("Shift arrows extend and shrink the selection used by Run", () => {
    const { tree, row, selected, toolbar } = setup();
    fireEvent.mouseDown(row("one"));
    fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(tree, { key: "ArrowDown", shiftKey: true });
    expect(selected()).toEqual(["one", "two", "three"]);
    fireEvent.keyDown(tree, { key: "ArrowUp", shiftKey: true });
    expect(selected()).toEqual(["one", "two"]);
    fireEvent.click(within(toolbar).getByRole("button", { name: "Run" }));
    expect(run.mock.calls).toEqual([["one"], ["two"]]);
  });

  it("context menu preserves selected rows and batches stable ids and menu-only actions", () => {
    const { row, selected } = setup();
    fireEvent.mouseDown(row("one"));
    fireEvent.mouseDown(row("two"), { metaKey: true });
    fireEvent.contextMenu(row("one"));
    expect(selected()).toEqual(["one", "two"]);
    const items = menu.mock.calls.at(-1)![1];
    items.find((item: { id?: string }) => item.id === "run").run();
    items.find((item: { label?: string }) => item.label === "Remove from Services").run();
    expect(run.mock.calls).toEqual([["one"], ["two"]]);
    expect(remove.mock.calls).toEqual([["one"], ["two"]]);
    fireEvent.contextMenu(row("three"));
    expect(selected()).toEqual(["three"]);
    expect(screen.getByTestId("detail")).toHaveTextContent("three");
    menu.mock.calls.at(-1)![1][0].run();
    expect(run).toHaveBeenLastCalledWith("three");
  });

  it("batches common submenu entries across providers", () => {
    const providers = ["a", "b"].map((id) => ({
      id,
      useRoots: () => [],
      menu: () => [{ label: "Prune", submenu: [{ label: "Containers", run: () => run(id) }] }],
    }));
    const items = selectionMenu(
      providers.map((p) => ({ provider: p.id, item: roots[0]!, parent: null })),
      providers,
    );
    const submenu = items[0];
    if (submenu && (submenu.kind === undefined || submenu.kind === "item")) {
      const item = submenu.submenu?.[0];
      if (item?.kind === undefined || item?.kind === "item") item?.run?.();
    }
    expect(run.mock.calls).toEqual([["a"], ["b"]]);
  });
});

it("ignores removed rows and avoids invoking a selected group's descendants twice", () => {
  const child = roots[0]!;
  const parent = { key: "group", label: "group", icon: "run", children: [child] };
  const index = new Map([
    [parent.key, { item: parent, provider: "test", parent: null }],
    [child.key, { item: child, provider: "test", parent }],
  ]);
  const selection = selectedServices(new Set([parent.key, child.key, "removed"]), index);
  const actions = selectionActions(selection, [...useServiceProviders.getState().providers.values()]);
  actions.find((a) => a.id === "stop")!.run();
  expect(stop.mock.calls).toEqual([["group"]]);
});

it("adds other features' entries for selected services, never for a group", () => {
  const context = (item: ServiceTreeItem): ServiceContext | null =>
    item.children ? null : { provider: "a", id: item.key, kind: "app", name: item.label, running: false };
  const provider = { id: "a", useRoots: () => [], menu: () => [{ label: "Own", run }], context };
  const seen: string[][] = [];
  const off = registerServiceSelectionItems({
    id: "extra",
    menu: (services) => {
      seen.push(services.map((s) => s.id));
      return [{ label: "Extra", run }];
    },
    actions: () => [{ id: "extra", title: "Extra", icon: "run", run }],
  });
  const at = (item: ServiceTreeItem) => ({ provider: "a", item, parent: null });
  expect(
    selectionMenu([at(roots[0]!), at(roots[1]!)], [provider]).map((i) => ("label" in i ? i.label : i.kind)),
  ).toEqual(["Own", "separator", "Extra"]);
  expect(seen).toEqual([["one", "two"]]);
  expect(selectionActions([at(roots[0]!)], [provider]).map((a) => a.id)).toEqual(["extra"]);
  const group = { key: "g", label: "g", icon: "run", children: [roots[0]!] };
  expect(selectionMenu([at(group)], [provider]).map((i) => ("label" in i ? i.label : i.kind))).toEqual(["Own"]);
  off();
});

it("disables actions when no selected row can run them", () => {
  const { row, toolbar } = setup();
  fireEvent.mouseDown(row("three"));
  expect(within(toolbar).getByRole("button", { name: "Stop" })).toBeDisabled();
});

it("disables dialog entries for a multi-selection", () => {
  const providers = [{ id: "a", useRoots: () => [], menu: () => [{ label: "Edit Configuration…", run }] }];
  const one = selectionMenu([{ provider: "a", item: roots[0]!, parent: null }], providers)[0] as { disabled?: boolean };
  const many = selectionMenu(
    roots.slice(0, 2).map((item) => ({ provider: "a", item, parent: null })),
    providers,
  )[0] as { disabled?: boolean };
  expect(one.disabled).toBeFalsy();
  expect(many.disabled).toBe(true);
});

it("lets a provider replace merged entries for a multi-selection of its own nodes", () => {
  const removeAll = vi.fn();
  const providers = [
    {
      id: "a",
      useRoots: () => [],
      actions: (item: ServiceTreeItem) => [
        { id: "delete", title: "Delete", icon: "trash" as const, run: () => remove(item.key) },
      ],
      menu: (item: ServiceTreeItem) => [{ id: "delete", label: "Delete…", run: () => remove(item.key) }],
      batchActions: (items: ServiceTreeItem[]) => [
        { id: "delete", title: "Delete", icon: "trash" as const, run: () => removeAll(items.map((i) => i.key)) },
      ],
      batchMenu: (items: ServiceTreeItem[]) => [
        { id: "delete", label: "Delete…", run: () => removeAll(items.map((i) => i.key)) },
      ],
    },
    { id: "b", useRoots: () => [], menu: () => [{ id: "delete", label: "Delete…", run }] },
  ];
  const at = (provider: string, item: ServiceTreeItem) => ({ provider, item, parent: null });
  const many = roots.slice(0, 2).map((item) => at("a", item));

  const entry = selectionMenu(many, providers)[0] as { disabled?: boolean; run: () => void };
  expect(entry.disabled).toBeFalsy();
  entry.run();
  selectionActions(many, providers)[0]!.run();
  expect(removeAll.mock.calls).toEqual([[["one", "two"]], [["one", "two"]]]);
  expect(remove).not.toHaveBeenCalled();

  // One node keeps its own entry; another provider's node in the selection keeps the merged one.
  selectionActions([at("a", roots[0]!)], providers)[0]!.run();
  expect(remove).toHaveBeenCalledWith("one");
  expect(
    (selectionMenu([at("a", roots[0]!), at("b", roots[1]!)], providers)[0] as { disabled?: boolean }).disabled,
  ).toBe(true);
});

it("keeps F4 and ⌘↓ local to Docker until a parent or child override replaces them", () => {
  const initial = useKeymap.getState();
  const jump = vi.fn();
  const provider = useServiceProviders.getState().providers.get("test")!;
  useServiceProviders.setState({ providers: new Map([["docker", { ...provider, id: "docker", jumpToSource: jump }]]) });
  try {
    useKeymap.setState({ preset: "eclipse-macos", overrides: {} });
    const { tree, row } = setup();
    fireEvent.mouseDown(row("two"));
    const pressBoth = () => {
      fireEvent.keyDown(tree, { key: "F4" });
      fireEvent.keyDown(tree, { key: "ArrowDown", metaKey: true });
    };
    pressBoth();
    expect(jump).toHaveBeenCalledTimes(2);
    for (const id of ["view.jumpToSource", "docker.jumpToSource"]) {
      for (const keys of [[], ["F9"]]) {
        useKeymap.setState({ overrides: { [id]: keys } });
        pressBoth();
        expect(jump).toHaveBeenCalledTimes(2);
      }
    }
    useKeymap.setState({ overrides: {} });
    pressBoth();
    expect(jump).toHaveBeenCalledTimes(4);
  } finally {
    useKeymap.setState(initial);
  }
});

it("F4 jumps to the source of a provider's node instead of activating it", () => {
  const jump = vi.fn();
  const activate = vi.fn();
  const provider = useServiceProviders.getState().providers.get("test")!;
  useServiceProviders.setState({
    providers: new Map([
      ["test", { ...provider, activate: (item) => activate(item.key), jumpToSource: (item) => jump(item.key) }],
    ]),
  });
  const { tree, row } = setup();
  fireEvent.mouseDown(row("two"));
  fireEvent.keyDown(tree, { key: "F4" });
  expect(jump.mock.calls).toEqual([["two"]]);
  expect(activate).not.toHaveBeenCalled();
});

it("renders a loading spinner instead of a static icon while a service item is loading", () => {
  const provider = useServiceProviders.getState().providers.get("test")!;
  const loadingRoots: ServiceTreeItem[] = [
    { key: "boot", label: "DemoApp", icon: "run", loading: true, detail: "Starting" },
  ];
  useServiceProviders.setState({
    providers: new Map([["test", { ...provider, useRoots: () => loadingRoots }]]),
  });
  const { tree } = setup();
  const status = within(tree).getByRole("status", { name: "Starting" });
  expect(status).toBeInTheDocument();
});
