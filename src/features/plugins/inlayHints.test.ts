import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginEvent } from "@/bindings";

const refreshInlayHints = vi.hoisted(() => vi.fn());
vi.mock("@/editor/lsp/inlay", () => ({ refreshInlayHints }));

import { useProject } from "@/platform/project";
import { startPluginInlayHints } from "./inlayHints";
import * as backend from "./backend";

let emit: (event: PluginEvent) => void;
let stop: () => void;

const project = (root: string, projects: string[] = [], trusted = true) =>
  useProject.setState({
    project: { root, trusted, workspace: projects.length ? { projects } : null } as never,
  });

/** Which of the open documents the last event asked again for. */
function asked(docs: { path: string; language: string }[]): string[] {
  const matches = refreshInlayHints.mock.lastCall![0] as (doc: { path: string; language: string }) => boolean;
  return docs.filter(matches).map((d) => d.path);
}

const event = (path: string | null, languages = ["yaml"], root = "/w/a"): PluginEvent => ({
  type: "inlayHintsChanged",
  pluginId: "versions",
  root,
  path,
  languages,
});

const docs = [
  { path: "/w/a/module.yaml", language: "yaml" },
  { path: "/w/a/other.yaml", language: "yaml" },
  { path: "/w/a/Main.kt", language: "kotlin" },
];

beforeEach(() => {
  refreshInlayHints.mockReset();
  vi.spyOn(backend, "pluginsBackend").mockReturnValue({
    onEvent: (fn: (event: PluginEvent) => void) => {
      emit = fn;
      return () => {};
    },
  } as never);
  project("/w/a");
  stop = startPluginInlayHints();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  useProject.setState({ project: null });
});

it("asks again in one file, or in every editor of a declared language", () => {
  emit(event("/w/a/module.yaml"));
  expect(asked(docs)).toEqual(["/w/a/module.yaml"]);
  emit(event(null));
  expect(asked(docs)).toEqual(["/w/a/module.yaml", "/w/a/other.yaml"]);
  emit(event(null, ["*"]));
  expect(asked(docs)).toHaveLength(3);
});

it("leaves the editors of another project and an untrusted one alone", () => {
  emit(event(null, ["yaml"], "/w/b"));
  expect(asked(docs)).toEqual([]);
  refreshInlayHints.mockReset();
  project("/w/a", [], false);
  emit(event(null));
  expect(refreshInlayHints).not.toHaveBeenCalled();
});
