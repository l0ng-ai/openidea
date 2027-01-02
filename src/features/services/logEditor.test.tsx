import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerLogLine } from "@/platform/ipc";

const logs = vi.hoisted(() => ({ send: null as ((lines: DockerLogLine[]) => void) | null }));

vi.mock("@tauri-apps/api/core", async (original) => {
  const actual = await original<typeof import("@tauri-apps/api/core")>();
  class MockChannel<T> {
    onmessage: ((message: T) => void) | null = null;
  }
  return { ...actual, Channel: MockChannel };
});

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      dockerLogs: vi.fn(
        (
          _req,
          _ep,
          _id,
          _tail,
          _follow,
          _timestamps,
          channel: { onmessage: ((l: DockerLogLine[]) => void) | null },
        ) => {
          logs.send = (lines) => channel.onmessage?.(lines);
          return new Promise(() => {
            // The stream stays open until the tab closes.
          });
        },
      ),
      cancelRequest: vi.fn(async () => ({ status: "ok" as const, data: null })),
    },
  };
});

import { DockerLogEditor, DOCKER_LOG_EDITOR_KIND } from "./logEditor";

afterEach(() => {
  cleanup();
  logs.send = null;
});

/** jsdom has no layout: give the scroller a fixed viewport over `height()` of content. */
function fakeScroller(el: HTMLElement, height: () => number) {
  let top = 0;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 100 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: height });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    // Browsers fire a scroll event when scrollTop changes, the editor's own pins included.
    set: (v: number) => {
      const next = Math.max(0, Math.min(v, height() - 100));
      if (next === top) return;
      top = next;
      el.dispatchEvent(new Event("scroll"));
    },
  });
}

function renderLog() {
  const data = { conn: "local", containerId: "c1", containerName: "web" };
  const rendered = render(<DockerLogEditor input={{ kind: DOCKER_LOG_EDITOR_KIND, key: "log:c1", data }} />);
  const scroller = rendered.container.querySelector<HTMLElement>(".cm-scroller")!;
  let height = 1000;
  fakeScroller(scroller, () => height);
  const send = async (text: string, grow: number) => {
    height += grow;
    act(() => logs.send!([{ text } as DockerLogLine]));
    await waitFor(() => expect(rendered.container.querySelector(".cm-content")?.textContent).toContain(text));
  };
  const scrollTo = (top: number) => act(() => void (scroller.scrollTop = top));
  const grow = (by: number) => void (height += by);
  return { scroller, send, scrollTo, grow };
}

describe("Docker log editor › Scroll to End", () => {
  it("follows new output while on, as IDEA's console does", async () => {
    const { scroller, send } = renderLog();
    const button = screen.getByRole("button", { name: "Scroll to End" });
    expect(button).toHaveAttribute("aria-pressed", "true");
    await send("first", 0);
    expect(scroller.scrollTop).toBe(900);

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "false");
    await send("second", 200);
    expect(scroller.scrollTop).toBe(900);

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(scroller.scrollTop).toBe(1100);
    await send("third", 300);
    expect(scroller.scrollTop).toBe(1400);
  });

  it("turns off when scrolled up and back on at the end", async () => {
    const { scroller, send, scrollTo } = renderLog();
    const button = screen.getByRole("button", { name: "Scroll to End" });
    await send("first", 0);

    scrollTo(400);
    expect(button).toHaveAttribute("aria-pressed", "false");
    await send("second", 200);
    expect(scroller.scrollTop).toBe(400);

    scrollTo(1100);
    expect(button).toHaveAttribute("aria-pressed", "true");
    await send("third", 300);
    expect(scroller.scrollTop).toBe(1400);
  });

  it("stays off after a sideways scroll, Clear or a Timestamps restart", async () => {
    const { scroller, send, scrollTo, grow } = renderLog();
    const button = screen.getByRole("button", { name: "Scroll to End" });
    await send("first", 0);
    fireEvent.click(button);

    // Long lines without soft-wrap: a sideways scroll at the end leaves scrollTop as it was.
    fireEvent.scroll(scroller);
    expect(button).toHaveAttribute("aria-pressed", "false");

    // Clear empties the document, and the browser clamps scrollTop to 0.
    scrollTo(400);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    grow(-900);
    scrollTo(0);
    expect(button).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("switch", { name: "Timestamps" }));
    await send("restarted", 200);
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(scroller.scrollTop).toBe(0);
  });

  it("pins the end again when lines measured after the pin push it out of view", async () => {
    const { scroller, send, scrollTo, grow } = renderLog();
    const button = screen.getByRole("button", { name: "Scroll to End" });
    await send("first", 0);
    expect(scroller.scrollTop).toBe(900);

    grow(300);
    scrollTo(950);
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(scroller.scrollTop).toBe(1200);
  });
});
