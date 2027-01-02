import { afterEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { activate } from "../index";
import { openInFindWindow, useFindWindow } from "../find/windowStore";

let switchingTransport = false;
vi.mock(import("@/platform/remote"), async (original) => ({
  ...(await original()),
  isSwitchingTransport: () => switchingTransport,
}));
vi.mock(import("@/platform/textSearch"), async (original) => ({
  ...(await original()),
  streamSearch: async () => null,
}));

const session = (host: string) => ({ root: "/p", host, target: { kind: "ssh", config: host }, commands: [] }) as never;
const project = () => ({ root: "/p", name: "p" }) as never;
const query = {
  pattern: "foo",
  isRegex: false,
  wholeWord: false,
  caseSensitive: false,
  include: [],
  exclude: [],
  scope: { kind: "project" as const },
  maxMatches: 0,
};
let dispose: ReturnType<typeof activate>;

afterEach(() => {
  dispose?.();
  useRemote.setState({ session: null });
  useProject.setState({ project: null });
});

it("closes the results of another host whose project has the same path", () => {
  useRemote.setState({ session: session("one") });
  useProject.setState({ project: project() });
  dispose = activate();
  openInFindWindow(query, "foo");
  // The same host again, after the connection was lost: the results stay.
  useRemote.setState({ session: session("one") });
  useProject.setState({ project: project() });
  expect(useFindWindow.getState().tabs).toHaveLength(1);
  // And the same host over another transport.
  switchingTransport = true;
  useRemote.setState({ session: { ...(session("one") as object), target: { kind: "iroh", host: "one" } } as never });
  useProject.setState({ project: project() });
  switchingTransport = false;
  expect(useFindWindow.getState().tabs).toHaveLength(1);
  useRemote.setState({ session: session("two") });
  useProject.setState({ project: project() });
  expect(useFindWindow.getState().tabs).toEqual([]);
});
