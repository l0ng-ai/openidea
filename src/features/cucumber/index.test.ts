import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

type FsChangedEvent = {
  created: string[];
  modified: string[];
  removed: string[];
};

type StepSource = { path: string; text: string; feature: boolean };

const FEATURE_PATH = "/p/features/cart.feature";
const STEPS_PATH = "/p/steps/cart.steps.ts";
const APP_PATH = "/p/src/app.ts";

const FEATURE = `Feature: Cart
  Scenario: Empty
    Given an empty cart
`;

const STEPS = `Given('an empty cart', () => {});
`;

const hoisted = vi.hoisted(() => ({
  contributions: [] as { id: string; extensions: (ctx: unknown) => Extension }[],
  fsListeners: new Set<(event: FsChangedEvent) => void>(),
  sources: [] as StepSource[],
  cucumberSourcesCalls: 0,
  cucumberSourcesForCalls: [] as string[][],
  setFileDiagnostics: vi.fn(),
}));

vi.mock("@/editor/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/editor/api")>();
  return {
    ...actual,
    registerEditorContribution: (c: (typeof hoisted.contributions)[number]) => {
      hoisted.contributions.push(c);
      return () => {};
    },
    registerNavigationProvider: () => () => {},
  };
});

vi.mock("@/editor/lsp/diagnostics", () => ({
  setFileDiagnostics: (...args: unknown[]) => hoisted.setFileDiagnostics(...args),
}));

vi.mock("@/platform/ipc", () => ({
  commands: {
    cucumberSources: () => "cucumberSources",
    cucumberSourcesFor: (paths: string[]) => ({ cucumberSourcesFor: paths }),
  },
  call: async (command: unknown) => {
    if (command === "cucumberSources") {
      hoisted.cucumberSourcesCalls++;
      return hoisted.sources;
    }
    if (command && typeof command === "object" && "cucumberSourcesFor" in command) {
      const paths = (command as { cucumberSourcesFor: string[] }).cucumberSourcesFor;
      hoisted.cucumberSourcesForCalls.push(paths);
      return hoisted.sources.filter((s) => paths.includes(s.path));
    }
    throw new Error(`unexpected command ${String(command)}`);
  },
  onIdeEvent: (event: string, listener: (e: FsChangedEvent) => void) => {
    if (event === "fsChanged") hoisted.fsListeners.add(listener);
    return () => {
      if (event === "fsChanged") hoisted.fsListeners.delete(listener);
    };
  },
}));

vi.mock("@/workbench/contributions", () => ({
  editorService: () => ({ openFile: async () => {}, activeCursor: () => null }),
  notifications: () => ({ notify: () => {} }),
}));

import { activate } from "./index";
import { clearStepIndex } from "./stepIndex";

activate();
const contribution = hoisted.contributions.find((c) => c.id === "cucumber.undefinedSteps")!;

function emitFsChanged(event: Partial<FsChangedEvent>) {
  const full: FsChangedEvent = {
    created: event.created ?? [],
    modified: event.modified ?? [],
    removed: event.removed ?? [],
  };
  for (const listener of hoisted.fsListeners) listener(full);
}

async function settle() {
  for (let i = 0; i < 20; i++) {
    // oxlint-disable-next-line no-await-in-loop -- drain pending microtasks from the mocked IPC calls
    await Promise.resolve();
  }
}

async function flushRecheck() {
  await settle();
  await vi.advanceTimersByTimeAsync(300);
  await settle();
}

function lastDiagnostics(): { message: string }[] {
  const calls = hoisted.setFileDiagnostics.mock.calls;
  const last = calls[calls.length - 1];
  return (last?.[2] as { message: string }[]) ?? [];
}

describe("cucumber undefined steps on save", () => {
  const views: EditorView[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    clearStepIndex();
    hoisted.sources = [
      { path: FEATURE_PATH, text: FEATURE, feature: true },
      { path: STEPS_PATH, text: STEPS, feature: false },
    ];
    hoisted.cucumberSourcesCalls = 0;
    hoisted.cucumberSourcesForCalls = [];
    hoisted.setFileDiagnostics.mockClear();
  });

  afterEach(() => {
    while (views.length) views.pop()!.destroy();
    vi.useRealTimers();
  });

  function openFeature(doc = FEATURE, path = FEATURE_PATH): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [contribution.extensions({ path, virtual: false })],
      }),
    });
    views.push(view);
    return view;
  }

  it("does not rescan every Cucumber source when an unrelated script is saved", async () => {
    openFeature();
    await settle();
    expect(hoisted.cucumberSourcesCalls).toBe(1);
    expect(lastDiagnostics()).toEqual([]);

    emitFsChanged({ modified: [APP_PATH] });
    await flushRecheck();

    expect(hoisted.cucumberSourcesCalls).toBe(1);
  });

  it("rescans and updates undefined-step diagnostics when a step file changes", async () => {
    openFeature();
    await settle();
    expect(lastDiagnostics()).toEqual([]);

    hoisted.sources = [
      { path: FEATURE_PATH, text: FEATURE, feature: true },
      { path: STEPS_PATH, text: "Given('a full cart', () => {});\n", feature: false },
    ];
    emitFsChanged({ modified: [STEPS_PATH] });
    await flushRecheck();

    expect(hoisted.cucumberSourcesCalls).toBe(2);
    expect(lastDiagnostics().map((d) => d.message)).toEqual(["Undefined step reference: an empty cart"]);
  });

  it("rescans when a previously unrelated script gains its first step definition", async () => {
    openFeature();
    await settle();
    expect(lastDiagnostics()).toEqual([]);

    hoisted.sources = [
      { path: FEATURE_PATH, text: FEATURE, feature: true },
      { path: STEPS_PATH, text: STEPS, feature: false },
      { path: APP_PATH, text: "Given('an empty cart', () => {});\n", feature: false },
    ];
    emitFsChanged({ modified: [APP_PATH] });
    await flushRecheck();

    expect(hoisted.cucumberSourcesForCalls).toEqual([[APP_PATH]]);
    expect(hoisted.cucumberSourcesCalls).toBe(2);
  });
});
