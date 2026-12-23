import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";

type Provider = (view: EditorView, offset: number) => Promise<{ targets: { path: string; name?: string }[] } | null>;

const h = vi.hoisted(() => ({ provider: null as unknown, files: {} as Record<string, string> }));

vi.mock("@/editor/api", () => ({
  offsetsToRange: () => null,
  registerRelatedProvider: () => () => {},
  registerNavigationProvider: (p: unknown) => {
    h.provider = p;
    return () => {};
  },
}));
vi.mock("@/editor/lsp/lsp", () => ({ docOf: () => ({ path: "/app/config/routes.rb" }) }));
vi.mock("@/platform/ipc", () => ({
  commands: { fsReadText: (path: string) => path },
  call: async (path: string) => {
    if (h.files[path] === undefined) throw new Error("not found");
    return h.files[path];
  },
}));

import { activate } from "./index";

async function controllers(route: string, ...names: string[]) {
  h.files = Object.fromEntries(names.map((n) => [`/app/app/controllers/${n}_controller.rb`, "  def show\n  end\n"]));
  const deactivate = activate();
  const view = { state: EditorState.create({ doc: route }) } as EditorView;
  const result = await (h.provider as Provider)(view, route.length - 3);
  deactivate();
  return result && result.targets.map((t) => t.name);
}

describe("rails routes", () => {
  it("goes from a singular resource to the controller with either plural", async () => {
    expect(await controllers("resource :human", "humans")).toEqual(["HumansController"]);
    expect(await controllers("resource :status", "statuses")).toEqual(["StatusesController"]);
    expect(await controllers("resource :safe", "saves", "safes")).toEqual(["SavesController", "SafesController"]);
    expect(await controllers("resource :human", "users")).toBeNull();
  });

  it("goes to an action only when the controller has it", async () => {
    expect(await controllers("get 'x' => 'users#show'", "users")).toEqual(["UsersController#show"]);
    expect(await controllers("get 'x' => 'users#edit'", "users")).toBeNull();
  });
});
