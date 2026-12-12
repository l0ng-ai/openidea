import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ReviewReply, FileDiff } from "@/bindings";
import * as actions from "@/platform/actions";
import { registerEditorKind } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { focusedViewItem } from "../views/PluginView";
import { ChangeReview } from "../views/ChangeReview";

beforeEach(() => {
  vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  return registerEditorKind({
    kind: "diff",
    title: () => "Diff",
    component: ({ input }) => <pre>{JSON.stringify(input.data)}</pre>,
  });
});
afterEach(() => {
  setPluginsBackend(null);
  vi.restoreAllMocks();
});

function pending() {
  let resolve!: (reply: ReviewReply) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReviewReply>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function diff(pair: string): FileDiff {
  return {
    left: "base\n",
    right: pair === "1/2" ? "ours\n" : "theirs\n",
    leftLabel: "Stage 1",
    rightLabel: pair === "1/2" ? "Stage 2" : "Stage 3",
    title: "config.toml",
  };
}

function setup() {
  const pendingReads: ReturnType<typeof pending>[] = [];
  const pairs = new Map<string, string>();
  const closed: string[] = [];
  let next = 0;
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, id, request): Promise<ReviewReply> {
      const pair = pairs.get(id) ?? "1/2";
      switch (request.kind) {
        case "open":
          return { kind: "mounted", value: String(++next) };
        case "render":
          return {
            kind: "model",
            value: {
              directory: true,
              status: null,
              toolbar: [{ id: "switch", label: "Switch pair", icon: null, enabled: true }],
              rows: [
                {
                  item: {
                    key: "config",
                    label: "config.toml",
                    icon: null,
                    detail: null,
                    parent: null,
                    expandable: false,
                    expanded: false,
                  },
                  file: { name: "config.toml", status: "conflicted", comparisonKey: pair },
                },
              ],
            },
          };
        case "preview": {
          const read = pending();
          pendingReads.push(read);
          return read.promise;
        }
        case "activate":
          return { kind: "opened", value: { diff: diff(request.value.comparisonKey), name: null } };
        case "tree":
          if (request.value.kind === "button") pairs.set(id, pair === "1/2" ? "1/3" : "1/2");
          break;
        case "close":
          closed.push(id);
          break;
      }
      return { kind: "done" };
    },
  });
  return { pendingReads, closed };
}

async function mount() {
  const { container, unmount } = render(<ChangeReview pluginId="test" view="changes" />);
  const pane = within(container);
  const row = await pane.findByText("config.toml");
  const select = () => {
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);
  };
  return {
    container,
    unmount,
    select,
    switchPair: () => fireEvent.click(pane.getByText("Switch pair")),
    activate: () => fireEvent.keyDown(row, { key: "Enter" }),
  };
}

it.each(["success", "error"])("drops a late preview %s after switching pairs on the same row", async (outcome) => {
  const { pendingReads: reads } = setup();
  const pane = await mount();
  pane.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  pane.switchPair();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  expect(pane.container.textContent).toContain("Stage 3");
  const current = pane.container.textContent;
  await act(async () => {
    if (outcome === "error") reads[0]!.reject(new Error("obsolete"));
    else reads[0]!.resolve({ kind: "diff", value: diff("1/2") });
  });
  expect(pane.container.textContent).toBe(current);
  pane.activate();
  await waitFor(() =>
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({
        path: "plugin-diff:/review/1/1%2F3/config.toml",
        left: { type: "text", text: "base\n", label: "Stage 1" },
        right: { type: "text", text: "theirs\n", label: "Stage 3" },
      }),
    ),
  );
});

it("isolates two mounts of the same project through reversed replies and close during a read", async () => {
  const { pendingReads: reads, closed } = setup();
  const a = await mount();
  const b = await mount();
  a.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  b.switchPair();
  await waitFor(() => expect(b.container.querySelector('[aria-busy="false"]')).toBeTruthy());
  b.select();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  await act(async () => reads[0]!.resolve({ kind: "diff", value: diff("1/2") }));
  expect(a.container.textContent).toContain("Stage 2");
  expect(b.container.textContent).toContain("Stage 3");
  a.activate();
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(2));
  for (const path of ["1/1%2F2", "2/1%2F3"]) {
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({ path: `plugin-diff:/review/${path}/config.toml` }),
    );
  }
  a.switchPair();
  await waitFor(() => expect(reads).toHaveLength(3));
  a.unmount();
  expect(closed).toEqual(["1"]);
  await act(async () => reads[2]!.reject(new Error("closed")));
  expect(b.container.textContent).toContain("Stage 3");
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(3));
});

it("offers the selected row to shortcuts and the clicked row to context menus", async () => {
  setup();
  const itemMenu = vi.fn((key: string) => [{ kind: "action" as const, action: "test.inspect", args: key }]);
  const { container } = render(<ChangeReview pluginId="test" view="changes" itemMenu={itemMenu} />);
  const row = await within(container).findByText("config.toml");
  expect(focusedViewItem("test", "test.inspect", row)).toBeNull();
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.click(row);
  expect(focusedViewItem("test", "test.inspect", row)).toBe("config");
  expect(focusedViewItem("other", "test.inspect", row)).toBeNull();
  expect(focusedViewItem("test", "test.missing", row)).toBeNull();
  itemMenu.mockClear();
  expect(fireEvent.contextMenu(row)).toBe(false);
  expect(itemMenu).toHaveBeenCalledWith("config");
});
