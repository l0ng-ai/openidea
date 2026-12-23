import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ roots: (): unknown => ({ roots: [], detected: [] }) }));
vi.mock("@/platform/ipc", async (original) => {
  const ipc = await original<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    isTauri: () => true,
    commands: {
      ...ipc.commands,
      projectRoots: async () => ({ status: "ok", data: state.roots() }),
      projectWorkspaceMembers: async () => ({ status: "ok", data: [] }),
    },
  };
});

import { emitLocalIdeEvent } from "./ipc";
import { useProject } from "./project";
import { inLinkedModule, initProjectRoots, listingLibraries, loadProjectRoots, useProjectRoots } from "./projectRoots";

const send = (linkedModules?: string[]) =>
  (state.roots = () => ({
    roots: [],
    detected: (linkedModules ?? []).map((m) => ({ path: m.slice(1), kind: "source", detectedFrom: `${m}/pom.xml` })),
    linkedModules,
  }));
const file = "/work/linked/src/Foo.java";
const open = (settings = {}) => useProject.setState({ project: { root: "/work/app", settings } as never });
const list = () => listingLibraries()();

beforeEach(() => {
  open();
  useProjectRoots.setState({ librariesListed: true });
});
afterEach(() => {
  useProject.setState({ project: null, opening: false });
  useProjectRoots.setState({ root: null, detected: [], attached: [], linkedModules: [], librariesListed: false });
});

it("knows the linked folders the host sends, and none from an earlier remote server", async () => {
  send(["/work/linked"]);
  await loadProjectRoots();
  expect(inLinkedModule(file)).toBe(true);
  expect(inLinkedModule("/work/linkeder/src/Foo.java")).toBe(false);
  send(undefined);
  await loadProjectRoots();
  expect(inLinkedModule(file)).toBe(false);
});

const settled = () => new Promise((r) => setTimeout(r));

it("asks again for a project of the same path on another host", async () => {
  send(["/work/linked"]);
  const dispose = initProjectRoots();
  await settled();
  list();
  expect(inLinkedModule(file)).toBe(true);
  const listed = listingLibraries();
  useProject.setState({ opening: true });
  open({ other: true });
  await settled();
  // The modules are the new host's, but the libraries are still the one's before.
  listed();
  expect(useProjectRoots.getState().linkedModules).toEqual(["/work/linked"]);
  expect(inLinkedModule(file)).toBe(false);
  useProject.setState({ opening: false });
  list();
  expect(inLinkedModule(file)).toBe(true);
  dispose();
});

it("takes no modules from a host being connected to, and asks again when that is cancelled", async () => {
  send([]);
  const dispose = initProjectRoots();
  await settled();
  list();
  send(["/work/linked"]);
  useProject.setState({ opening: true });
  for (const root of ["/work/app", "/work/remote"])
    emitLocalIdeEvent({ type: "projectRootsChanged", root: root as never });
  // An update of the open project isn't another one.
  useProject.setState((s) => ({ project: { ...s.project!, trusted: true } }));
  await settled();
  // The detected folders follow, as for any project.
  expect(useProjectRoots.getState().detected).toHaveLength(1);
  expect(inLinkedModule(file)).toBe(false);
  useProject.setState({ opening: false });
  await vi.waitFor(() => expect(inLinkedModule(file)).toBe(true));
  dispose();
});

it("keeps the modules when connecting to another host is cancelled", async () => {
  send(["/work/linked"]);
  const dispose = initProjectRoots();
  await settled();
  list();
  send([]);
  useProject.setState({ opening: true });
  await settled();
  useProject.setState({ opening: false });
  await settled();
  expect(inLinkedModule(file)).toBe(true);
  dispose();
});

it("knows no module's files while the libraries are listed anew", async () => {
  send(["/work/linked"]);
  const dispose = initProjectRoots();
  await settled();
  list();
  expect(inLinkedModule(file)).toBe(true);
  // They are registered batch by batch: one in the module can be missing for a while.
  const listed = listingLibraries();
  expect(inLinkedModule(file)).toBe(false);
  listed();
  expect(inLinkedModule(file)).toBe(true);
  dispose();
});

it("doesn't take libraries listed by a host being connected to for the open project's", async () => {
  send(["/work/linked"]);
  const dispose = initProjectRoots();
  await vi.waitFor(() => expect(inLinkedModule(file)).toBe(true));
  useProject.setState({ opening: true });
  const listed = listingLibraries();
  useProject.setState({ opening: false });
  listed();
  expect(inLinkedModule(file)).toBe(false);
  list();
  expect(inLinkedModule(file)).toBe(true);
  dispose();
});

it("knows the libraries of a project opened in place, in either order of the listeners", async () => {
  send(["/work/linked"]);
  let listed = () => {};
  const first = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) listed = listingLibraries();
  });
  const dispose = initProjectRoots();
  useProject.setState({ opening: true });
  useProject.setState({ project: { root: "/work/next", settings: {} } as never });
  useProject.setState({ opening: false });
  await settled();
  expect(inLinkedModule(file)).toBe(false);
  listed();
  expect(inLinkedModule(file)).toBe(true);
  first();
  dispose();
});
