import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "zustand";
import { registerAction, registerActions, useActions } from "./actions";
import { holdRegistrations, registryStore } from "./registryStore";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const store = () => create<{ n: number }>(registryStore(() => ({ n: 0 })));

it("notifies at once while nothing is held", () => {
  const use = store();
  const heard = vi.fn();
  use.subscribe(heard);
  use.setState({ n: 1 });
  expect(heard).toHaveBeenCalledExactlyOnceWith({ n: 1 }, { n: 0 });
});

it("holds notifications but not the state, and tells what changed since the last one", () => {
  const use = store();
  const heard = vi.fn();
  const stop = use.subscribe(heard);
  const release = holdRegistrations();
  use.setState({ n: 1 });
  use.setState({ n: 2 });
  expect(use.getState().n).toBe(2);
  expect(heard).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(heard).toHaveBeenCalledExactlyOnceWith({ n: 2 }, { n: 0 });
  use.setState({ n: 3 });
  release();
  expect(heard).toHaveBeenLastCalledWith({ n: 3 }, { n: 2 });
  expect(heard).toHaveBeenCalledTimes(2);
  stop();
  use.setState({ n: 4 });
  expect(heard).toHaveBeenCalledTimes(2);
});

it("waits for every hold", () => {
  const use = store();
  const heard = vi.fn();
  use.subscribe(heard);
  const first = holdRegistrations();
  const second = holdRegistrations();
  use.setState({ n: 1 });
  first();
  first();
  expect(heard).not.toHaveBeenCalled();
  second();
  expect(heard).toHaveBeenCalledOnce();
});

it("shows held actions to readers, and gives subscribers a new map", () => {
  const maps: unknown[] = [];
  const stop = useActions.subscribe((s) => maps.push(s.actions));
  const before = useActions.getState().actions;
  const release = holdRegistrations();
  const action = (id: string) => ({ id, title: id, run: () => {} });
  const removeA = registerAction(action("held.a"));
  const read = useActions.getState().actions;
  const removeRest = registerActions([action("held.b"), action("held.c")]);
  removeA();
  expect([...useActions.getState().actions.keys()].filter((id) => id.startsWith("held."))).toEqual([
    "held.b",
    "held.c",
  ]);
  expect(before.has("held.b")).toBe(false);
  release();
  expect(maps).toHaveLength(1);
  expect(maps[0]).toBe(useActions.getState().actions);
  expect(maps[0]).not.toBe(read);
  removeRest();
  expect(maps).toHaveLength(2);
  stop();
});
