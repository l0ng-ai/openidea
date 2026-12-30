import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CargoDependencyFeatures } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({ features: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, cargoDependencyFeatures: ipc.features } };
});

import { lspDoc } from "@/editor/lsp/lsp";
import { contributedNavigation } from "@/editor/navigationProviders";
import type { EditorDocContext } from "@/editor/api";
import { cargoFeatureCompletion, registerCargoFeatureNavigation } from "./cargoDependencyFeatures";

const range = (line: number, end: number) => ({ start: { line, col: 0 }, end: { line, col: end } });
const doc = { doc: 5, path: "/p/Cargo.toml", language: "toml", readOnly: false } as EditorDocContext;
const text = '[dependencies]\ntokio = { version = "1.0", features = ["full", "rt"] }\n';
const rt = text.indexOf("rt");
let view: EditorView;
let off: () => void;

function answer(): CargoDependencyFeatures {
  return {
    package: "tokio",
    from: rt,
    to: rt + 2,
    listed: ["full"],
    manifest: "/home/.cargo/registry/src/x/tokio-1.40.0/Cargo.toml",
    features: [
      { name: "full", enables: ["rt", "net"], range: range(3, 4) },
      { name: "net", enables: [], range: range(4, 3) },
      { name: "rt", enables: [], range: range(5, 2) },
    ],
  };
}

beforeEach(() => {
  ipc.features.mockReset().mockImplementation(async () => ({ status: "ok", data: answer() }));
  view = new EditorView({ state: EditorState.create({ doc: text, extensions: [lspDoc.of(doc)] }) });
  off = registerCargoFeatureNavigation();
});
afterEach(() => {
  off();
  view.destroy();
});

async function complete(pos: number) {
  const state = EditorState.create({ doc: text, extensions: cargoFeatureCompletion(doc) });
  const [source] = state.languageDataAt<(ctx: CompletionContext) => Promise<unknown>>("openideaCompletion", pos);
  return source!(new CompletionContext(view.state, pos, true, view));
}

it("completes the features the array doesn't list yet", async () => {
  expect(await complete(rt + 1)).toMatchObject({
    from: rt,
    to: rt + 2,
    options: [{ label: "net" }, { label: "rt" }],
  });
  expect(ipc.features).toHaveBeenCalledWith(5, rt + 1, expect.any(Number));
});

it("asks nothing outside a string", async () => {
  expect(await complete(text.indexOf("tokio") + 2)).toBeNull();
  expect(ipc.features).not.toHaveBeenCalled();
});

it("goes from a feature to its key in the dependency's manifest", async () => {
  expect(await contributedNavigation(view, rt)).toEqual({
    from: rt,
    to: rt + 2,
    targets: [{ path: answer().manifest, range: range(5, 2) }],
  });
});

it("has no target for a feature the dependency lacks", async () => {
  ipc.features.mockResolvedValue({ status: "ok", data: { ...answer(), features: [] } });
  expect(await contributedNavigation(view, rt)).toBeNull();
});
