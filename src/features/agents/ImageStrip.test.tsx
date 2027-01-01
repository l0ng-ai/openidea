import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePhoneRecovery } from "@/phone/session";
import { commands } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { bindMobileImages, clearMobileImages, originalImages } from "./mobileImages";
import { registerAction } from "@/platform/actions";
import { composerImageFiles, withImageNumber } from "./composerImages";
import { copyImageAction } from "./imageActions";
import { ImageStrip } from "./ImageStrip";

const mocks = vi.hoisted(() => ({ write: vi.fn().mockResolvedValue(undefined), menu: vi.fn(), notify: vi.fn() }));
vi.mock("@/platform/clipboard", () => ({ writeClipboardPng: mocks.write }));
vi.mock("@/workbench/contributions", () => ({ notifications: () => ({ notify: mocks.notify }) }));
vi.mock("@/ui", async (original) => ({ ...(await original<typeof import("@/ui")>()), showContextMenu: mocks.menu }));
const image = { mimeType: "image/png", data: "iVBORw0KGgo=", name: "preview.png" };
let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  dispose = registerAction(copyImageAction);
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function trackObjectUrls() {
  const blobs: Blob[] = [];
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL(blob: Blob) {
        return `blob:thumbnail-${blobs.push(blob)}`;
      }
      static override revokeObjectURL = revoke;
    },
  );
  return { blobs, revoke };
}

it("uses one object URL per large thumbnail and releases it on replacement and unmount", async () => {
  const { blobs, revoke } = trackObjectUrls();
  const large = { ...image, data: "AQID".repeat(96 * 1024) };
  const { rerender, unmount } = render(<ImageStrip images={[large]} />);
  expect(blobs).toHaveLength(1);
  expect(blobs[0]?.type).toBe("image/png");
  expect(blobs[0]?.size).toBe(3 * 96 * 1024);
  const bytes = await new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(blobs[0]!.slice(0, 3));
  });
  expect([...new Uint8Array(bytes)]).toEqual([1, 2, 3]);
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:thumbnail-1");
  rerender(<ImageStrip images={[{ ...large, name: "renamed.png" }]} />);
  expect(blobs).toHaveLength(1);
  expect(revoke).not.toHaveBeenCalled();
  rerender(<ImageStrip images={[{ ...large, data: large.data + "BAUG" }]} />);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:thumbnail-1");
  expect(screen.getByRole("img")).toHaveAttribute("src", "blob:thumbnail-2");
  unmount();
  expect(revoke.mock.calls).toEqual([["blob:thumbnail-1"], ["blob:thumbnail-2"]]);
});

it("uses the original pasted file after numbering without adding it to the prompt", () => {
  const { blobs } = trackObjectUrls();
  const file = new File([new Uint8Array(288 * 1024)], "preview.png", { type: "image/png" });
  const large = { ...image, data: "A".repeat(384 * 1024) };
  composerImageFiles.set(large, file);
  const numbered = withImageNumber(large, 1);
  const { unmount } = render(<ImageStrip images={[numbered]} />);
  expect(blobs[0]).toBe(file);
  expect(numbered).toEqual({ ...large, inlineNumber: 1 });
  unmount();
});

it("keeps data URLs for small images and malformed base64", () => {
  const { blobs } = trackObjectUrls();
  const { rerender } = render(<ImageStrip images={[image]} />);
  expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64," + image.data);
  const bad = { ...image, data: "!".repeat(384 * 1024) };
  rerender(<ImageStrip images={[bad]} />);
  expect(blobs).toHaveLength(0);
  expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64," + bad.data);
});

it("offers Copy Image on thumbnail right-click without opening the preview", () => {
  render(<ImageStrip images={[image]} />);
  expect(fireEvent.contextMenu(screen.getByRole("img"))).toBe(false);
  expect(mocks.menu).toHaveBeenCalledWith(expect.anything(), [
    { kind: "action", action: "agents.copyImage", arg: { image } },
  ]);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps macOS Control-click available for the context menu without opening the image", () => {
  render(<ImageStrip images={[image]} />);
  fireEvent.click(screen.getByRole("img"), { button: 0, ctrlKey: true });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.contextMenu(screen.getByRole("img"), { ctrlKey: true });
  expect(mocks.menu).toHaveBeenCalledOnce();
});

it("copies from the full preview and confirms success without closing it", async () => {
  vi.useFakeTimers();
  render(<ImageStrip images={[image]} />);
  fireEvent.click(screen.getByRole("img"));
  const dialog = screen.getByRole("dialog", { name: "preview.png" });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Image" })));
  expect(mocks.write).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  expect(dialog).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(2000));
  expect(screen.getByRole("button", { name: "Copy Image" })).toBeInTheDocument();
  expect(fireEvent.contextMenu(dialog.querySelector("img")!)).toBe(false);
  expect(mocks.menu).toHaveBeenCalledWith(expect.anything(), [
    expect.objectContaining({ action: "agents.copyImage", arg: expect.objectContaining({ image }) }),
  ]);
});

it("closes the preview when clicking outside it but not inside", () => {
  render(<ImageStrip images={[image]} />);
  fireEvent.click(screen.getByRole("img"));
  const dialog = screen.getByRole("dialog", { name: "preview.png" });
  fireEvent.pointerDown(dialog.querySelector("img")!);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  fireEvent.pointerDown(dialog.parentElement!);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("leaves the copy action available for retry after native clipboard failure", async () => {
  mocks.write.mockRejectedValueOnce(new Error("denied"));
  render(<ImageStrip images={[image]} />);
  fireEvent.click(screen.getByRole("img"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Image" })));
  expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
  expect(mocks.notify).toHaveBeenCalledOnce();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Image" })));
  expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
});

it("moves focus into the preview and back to the thumbnail on Escape", () => {
  const behind = vi.fn();
  document.addEventListener("keydown", behind);
  try {
    render(<ImageStrip images={[image]} />);
    const thumbnail = screen.getByRole("img").closest("button")!;
    thumbnail.focus();
    fireEvent.click(thumbnail);
    const dialog = screen.getByRole("dialog", { name: "preview.png" });
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(thumbnail).toHaveFocus();
    expect(behind).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", behind);
  }
});

function setRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  const full = {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(full as DOMRect);
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: rect.width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: rect.height });
}

function parseTranslate(el: HTMLElement): { x: number; y: number } {
  const match = /translate\((-?\d+)px,\s*(-?\d+)px\)/.exec(el.style.transform);
  expect(match, `expected translate transform, got "${el.style.transform}"`).not.toBeNull();
  return { x: Number(match![1]), y: Number(match![2]) };
}

it("keeps a large preview inside the viewport when the thumbnail is in the middle", async () => {
  const origW = window.innerWidth;
  const origH = window.innerHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1440 });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 900 });
  try {
    render(<ImageStrip images={[image]} />);
    const thumbnail = screen.getByRole("img").closest("button")!;
    setRect(thumbnail, { left: 680, top: 415, width: 170, height: 95 });
    fireEvent.click(thumbnail);
    const dialog = screen.getByRole("dialog", { name: "preview.png" });
    setRect(dialog, { left: 0, top: 0, width: 960, height: 630 });
    await act(async () => {
      fireEvent.load(dialog.querySelector("img")!);
      await Promise.resolve();
    });
    const { x, y } = parseTranslate(dialog);
    expect(x).toBeGreaterThanOrEqual(12);
    expect(x + 960).toBeLessThanOrEqual(1440 - 12);
    expect(y).toBeGreaterThanOrEqual(12);
    expect(y + 630).toBeLessThanOrEqual(900 - 12);
    expect(dialog.style.opacity).toBe("");
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: origW });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: origH });
    Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: origW });
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: origH });
  }
});

it("places beside the thumbnail when neither above nor below fits but a side does", async () => {
  const origW = window.innerWidth;
  const origH = window.innerHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: 1440 });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: 900 });
  try {
    render(<ImageStrip images={[image]} />);
    const thumbnail = screen.getByRole("img").closest("button")!;
    setRect(thumbnail, { left: 260, top: 415, width: 160, height: 95 });
    fireEvent.click(thumbnail);
    const dialog = screen.getByRole("dialog", { name: "preview.png" });
    setRect(dialog, { left: 0, top: 0, width: 960, height: 630 });
    await act(async () => {
      fireEvent.load(dialog.querySelector("img")!);
      await Promise.resolve();
    });
    const { x, y } = parseTranslate(dialog);
    // Placed to the right of the thumbnail (260 + 160 + 6 = 426), vertically centered without clipping.
    expect(x).toBe(426);
    expect(y).toBeGreaterThanOrEqual(12);
    expect(y + 630).toBeLessThanOrEqual(900 - 12);
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: origW });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: origH });
    Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: origW });
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: origH });
  }
});

it("fetches a nearby thumbnail once and resolves the original only on demand", async () => {
  const attachment = { ...image, data: "" };
  const ref = { entry: 53, index: 0, hash: "hash", width: 1024, height: 512 };
  bindMobileImages(
    "A",
    "child",
    [{ type: "user", text: "look", attachments: ["preview.png"], images: [attachment] }],
    [ref],
    53,
  );
  let intersect!: (near: boolean) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (records: { isIntersecting: boolean }[]) => void) {
        intersect = (near) => callback([{ isIntersecting: near }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async (_task, _child, _ref, thumbnail) => ({
    status: "ok" as const,
    data: thumbnail ? "tiny" : image.data,
  }));
  try {
    render(<ImageStrip images={[attachment]} />);
    expect(read).not.toHaveBeenCalled();
    act(() => intersect(true));
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,tiny"));
    expect(read).toHaveBeenCalledExactlyOnceWith("A", "child", expect.objectContaining(ref), true);
    act(() => intersect(false));
    act(() => intersect(true));
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,tiny"));
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("img"));
    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
        "src",
        "data:image/png;base64," + image.data,
      ),
    );
    expect(read).toHaveBeenLastCalledWith("A", "child", expect.objectContaining(ref), false);
    expect(await originalImages([attachment])).toEqual([image]);
    expect(read).toHaveBeenCalledTimes(2);
    clearMobileImages();
    await originalImages([attachment]);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    clearMobileImages();
    read.mockRestore();
    vi.unstubAllGlobals();
  }
});

function stubObserver() {
  const callbacks = new Set<(near: boolean) => void>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private notify: (near: boolean) => void;
      constructor(callback: (records: { isIntersecting: boolean }[]) => void) {
        this.notify = (near) => callback([{ isIntersecting: near }]);
        callbacks.add(this.notify);
      }
      observe() {}
      disconnect() {
        callbacks.delete(this.notify);
      }
    },
  );
  return (near: boolean) => {
    for (const cb of [...callbacks]) cb(near);
  };
}

function bindAttachment(hash: string, width = 1024, height = 512) {
  const attachment = { ...image, data: "" };
  const ref = { entry: 53, index: 0, hash, width, height };
  bindMobileImages(
    "A",
    null,
    [{ type: "user", text: "look", attachments: ["preview.png"], images: [attachment] }],
    [ref],
    53,
  );
  return { attachment, ref };
}

it("retries transient thumbnail failures with backoff and renders once a retry succeeds", async () => {
  vi.useFakeTimers();
  const { attachment } = bindAttachment("retry-backoff");
  const intersect = stubObserver();
  let calls = 0;
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async () => {
    calls++;
    if (calls < 3) {
      return { status: "error", error: { kind: "unavailable", message: "Server disconnected", data: null } };
    }
    return { status: "ok", data: "recovered" };
  });
  try {
    const { container } = render(<ImageStrip images={[attachment]} />);
    await act(async () => {
      intersect(true);
      await Promise.resolve();
    });
    expect(calls).toBe(1);
    expect(container.querySelector("img")).toBeNull();
    // First retry after 1s backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(calls).toBe(2);
    expect(container.querySelector("img")).toBeNull();
    // Second retry after 3s backoff succeeds.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(calls).toBe(3);
    expect(container.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,recovered");
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});

it("shows a retry state after exhausting retries and retries in place on click", async () => {
  vi.useFakeTimers();
  const { attachment } = bindAttachment("retry-click");
  const intersect = stubObserver();
  let fail = true;
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async (_t, _s, _r, thumbnail) => {
    if (fail) {
      return { status: "error", error: { kind: "unavailable", message: "Relay throttled", data: null } };
    }
    return { status: "ok", data: thumbnail ? "tiny" : image.data };
  });
  try {
    render(<ImageStrip images={[attachment]} />);
    await act(async () => {
      intersect(true);
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
    const retryButton = screen.getByRole("button", { name: "Retry loading preview.png" });
    expect(retryButton).toHaveTextContent("Retry");
    // Clicking the failed thumbnail retries in place without opening the preview dialog.
    fail = false;
    await act(async () => {
      fireEvent.click(retryButton);
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,tiny");
    // Once loaded, clicking opens the full preview as usual.
    await act(async () => {
      fireEvent.click(screen.getByRole("img"));
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64," + image.data,
    );
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});

it("retries failed visible thumbnails automatically when phone recovery, remote recovery, or online fires", async () => {
  vi.useFakeTimers();
  const { attachment } = bindAttachment("retry-reconnect");
  const intersect = stubObserver();
  let fail = true;
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async () => {
    if (fail) {
      return { status: "error", error: { kind: "cancelled", message: "Server disconnected", data: null } };
    }
    return { status: "ok", data: "after-reconnect" };
  });
  try {
    render(<ImageStrip images={[attachment]} />);
    await act(async () => {
      intersect(true);
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(screen.getByRole("button", { name: "Retry loading preview.png" })).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(3);

    // Phone recovery completes while the thumbnail is visible.
    fail = false;
    usePhoneRecovery.setState({ current: { phase: "connecting", leave: () => {}, retry: () => {} } });
    await act(async () => {
      usePhoneRecovery.setState({ current: null });
      await Promise.resolve();
    });
    expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,after-reconnect");
    expect(read).toHaveBeenCalledTimes(4);

    // Remote recovery and browser online also wake sleeping backoff retries immediately.
    clearMobileImages();
    fail = true;
    await act(async () => {
      intersect(false);
      intersect(true);
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(5);
    fail = false;
    useRemote.setState({ lost: "devbox" });
    await act(async () => {
      useRemote.setState({ lost: null });
      await Promise.resolve();
    });
    expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,after-reconnect");
    expect(read).toHaveBeenCalledTimes(6);
  } finally {
    usePhoneRecovery.setState({ current: null });
    useRemote.setState({ lost: null });
    clearMobileImages();
    read.mockRestore();
  }
});

it("does not auto-retry permanent thumbnail errors and still opens preview on click", async () => {
  vi.useFakeTimers();
  const { attachment } = bindAttachment("permanent-error");
  const intersect = stubObserver();
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async (_t, _s, _r, thumbnail) => {
    if (thumbnail) {
      return { status: "error", error: { kind: "invalidInput", message: "Cannot preview this image", data: null } };
    }
    return { status: "ok", data: image.data };
  });
  try {
    render(<ImageStrip images={[attachment]} />);
    await act(async () => {
      intersect(true);
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // Permanent error stopped after the initial attempt with no backoff or Retry button.
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry loading preview.png" })).not.toBeInTheDocument();
    // Clicking still opens the preview, which fetches the original image directly.
    await act(async () => {
      fireEvent.click(screen.getByRole("button"));
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
      "src",
      "data:image/png;base64," + image.data,
    );
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});

it("resets concurrency slots on clearMobileImages so stalled requests do not block a new session", async () => {
  const first = bindAttachment("stalled-1").attachment;
  const second = bindAttachment("stalled-2").attachment;
  const third = bindAttachment("fresh-3").attachment;
  const intersect = stubObserver();
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation((_t, _s, ref) => {
    if (ref.hash.startsWith("stalled-")) return new Promise(() => {});
    return Promise.resolve({ status: "ok", data: "fresh" });
  });
  try {
    const view1 = render(<ImageStrip images={[first, second]} />);
    act(() => intersect(true));
    expect(read).toHaveBeenCalledTimes(2);
    view1.unmount();

    // Switching projects clears mobile image state; new thumbnails must not wait on the 2 stalled slots.
    clearMobileImages();
    render(<ImageStrip images={[third]} />);
    act(() => intersect(true));
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,fresh"));
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});

it("offers a Retry button when the full image preview fails to load", async () => {
  const { attachment } = bindAttachment("preview-retry");
  const intersect = stubObserver();
  let failFull = true;
  const read = vi.spyOn(commands, "agentEntryImage").mockImplementation(async (_t, _s, _r, thumbnail) => {
    if (thumbnail) return { status: "ok", data: "tiny" };
    if (failFull) {
      return { status: "error", error: { kind: "unavailable", message: "Server disconnected", data: null } };
    }
    return { status: "ok", data: image.data };
  });
  try {
    render(<ImageStrip images={[attachment]} />);
    act(() => intersect(true));
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "data:image/png;base64,tiny"));
    fireEvent.click(screen.getByRole("img"));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Cannot load the image: Server disconnected"),
    );
    failFull = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog").querySelector("img")).toHaveAttribute(
        "src",
        "data:image/png;base64," + image.data,
      ),
    );
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});

it("keeps narrow failed thumbnails icon-only with an accessible retry label", async () => {
  vi.useFakeTimers();
  // Tall narrow tool screenshot (846x6478 -> ~21px wide at 160px height).
  const { attachment } = bindAttachment("narrow-retry", 846, 6478);
  const intersect = stubObserver();
  const read = vi.spyOn(commands, "agentEntryImage").mockResolvedValue({
    status: "error",
    error: { kind: "unavailable", message: "Server disconnected", data: null },
  });
  try {
    render(<ImageStrip images={[attachment]} />);
    await act(async () => {
      intersect(true);
      await vi.advanceTimersByTimeAsync(4_000);
    });
    const retryButton = screen.getByRole("button", { name: "Retry loading preview.png" });
    expect(retryButton).not.toHaveTextContent("Retry");
  } finally {
    clearMobileImages();
    read.mockRestore();
  }
});
