import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "./actions";
import { dispatchAfterFeatureStages } from "./dispatcherStages";
import { useKeymap } from "./keymap";
import { beginFeaturesReady, finishFeaturesReady, finishInteractiveReady } from "./startupReadiness";

const initialKeymap = useKeymap.getState();
let cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.forEach((d) => d());
  cleanups = [];
  useKeymap.setState(initialKeymap);
});

const press = (init: KeyboardEventInit) =>
  window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

/** A task later: an install that a readiness promise queued has run. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A key handler a feature of a later stage registers on `window`, ahead of nothing yet. */
function laterStageHandler(seen: string[] = []) {
  const handler = vi.fn((e: KeyboardEvent) => {
    seen.push("later feature");
    e.stopImmediatePropagation();
  });
  window.addEventListener("keydown", handler, true);
  cleanups.push(() => window.removeEventListener("keydown", handler, true));
  return handler;
}

describe("dispatcher after feature stages", () => {
  it("is installed again after a later stage, behind the key handlers that stage registered", async () => {
    const seen: string[] = [];
    const run = vi.fn(() => void seen.push("IDE action"));
    cleanups.push(registerAction({ id: "test.stageAction", title: "Stage", run }));
    useKeymap.setState({ overrides: { "test.stageAction": ["F13"] } });
    beginFeaturesReady();
    cleanups.push(() => finishFeaturesReady());
    cleanups.push(dispatchAfterFeatureStages(() => {}));
    finishInteractiveReady();
    await settled();
    // The terminal registers its capture-phase handler when the later features activate.
    laterStageHandler(seen);
    // Until that stage is through, the dispatcher is ahead of the handler and runs the action.
    press({ key: "F13", code: "F13" });
    expect(seen).toEqual(["IDE action", "later feature"]);
    finishFeaturesReady();
    await settled();
    // Installed again: the handler is ahead once more and keeps the key from the keymap.
    press({ key: "F13", code: "F13" });
    expect(seen).toEqual(["IDE action", "later feature", "later feature"]);
  });

  it("replays a key held for a later feature only after the dispatcher was installed again", async () => {
    useKeymap.setState({ overrides: { "test.lateStageAction": ["F14"] } });
    beginFeaturesReady();
    cleanups.push(() => finishFeaturesReady());
    cleanups.push(dispatchAfterFeatureStages(() => {}));
    finishInteractiveReady();
    await settled();
    // Pressed while its feature is still loading.
    press({ key: "F14", code: "F14" });
    // The feature loads: its capture-phase handler, then its action.
    const later = laterStageHandler();
    const run = vi.fn();
    cleanups.push(registerAction({ id: "test.lateStageAction", title: "Late", run }));
    finishFeaturesReady();
    await vi.waitFor(() => expect(later).toHaveBeenCalledOnce());
    // The replayed press met the handler first, as one after startup would.
    expect(run).not.toHaveBeenCalled();
  });
});
