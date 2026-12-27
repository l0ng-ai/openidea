import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";

// The prefetch list is module state, so every test starts from a fresh module.
async function setup() {
  vi.resetModules();
  return import("./lazy");
}

const view =
  (name: string): ComponentType =>
  () => <p>{name}</p>;

describe("prefetchLazyComponents", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("loads only the components that opted in, and the rest still load when first rendered", async () => {
    const { lazyComponent, lazyWhen, prefetchLazyComponents } = await setup();
    const warm = vi.fn(async () => view("warm"));
    const warmWhen = vi.fn(async () => view("warm when"));
    const cold = vi.fn(async () => view("cold"));
    const coldWhen = vi.fn(async () => view("cold when"));
    lazyComponent(warm, { prefetch: true });
    lazyWhen(() => false, warmWhen, { prefetch: true });
    const Cold = lazyComponent(cold);
    lazyWhen(() => true, coldWhen);

    prefetchLazyComponents();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(warm).toHaveBeenCalledTimes(1);
    expect(warmWhen).toHaveBeenCalledTimes(1);
    expect(cold).not.toHaveBeenCalled();
    expect(coldWhen).not.toHaveBeenCalled();

    render(<Cold />);
    await act(async () => {});
    expect(screen.getByText("cold")).toBeInTheDocument();
    expect(cold).toHaveBeenCalledTimes(1);
  });

  it("does not load in a hidden window until it becomes visible", async () => {
    const original = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    try {
      const { lazyComponent, prefetchLazyComponents } = await setup();
      const load = vi.fn(async () => view("warm"));
      lazyComponent(load, { prefetch: true });
      prefetchLazyComponents();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(load).not.toHaveBeenCalled();
      hidden = false;
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(document, "hidden", original);
      else delete (document as unknown as { hidden?: boolean }).hidden;
    }
  });

  it("does not load a prefetched component again when it is first rendered", async () => {
    const { lazyComponent, prefetchLazyComponents } = await setup();
    const load = vi.fn(async () => view("warm"));
    const Warm = lazyComponent(load, { prefetch: true });

    prefetchLazyComponents();
    await vi.advanceTimersByTimeAsync(60_000);
    render(<Warm />);

    expect(screen.getByText("warm")).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("preloadLazy", () => {
  it("loads a view before it is shown, once, and ignores a component that is not lazy", async () => {
    const { lazyComponent, preloadLazy } = await setup();
    const load = vi.fn(async () => view("log"));
    const Log = lazyComponent(load);
    preloadLazy(view("plain"));
    preloadLazy(undefined);
    expect(load).not.toHaveBeenCalled();
    await act(async () => preloadLazy(Log));
    render(<Log />);
    expect(screen.getByText("log")).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("tries a failed load again when the view renders", async () => {
    const { lazyComponent, preloadLazy } = await setup();
    const load = vi.fn(async () => view("log")).mockRejectedValueOnce(new Error("offline"));
    const Log = lazyComponent(load);
    await act(async () => preloadLazy(Log));
    render(<Log />);
    expect(await screen.findByText("log")).toBeInTheDocument();
  });
});
