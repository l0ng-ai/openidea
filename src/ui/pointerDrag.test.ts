import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginDrag, dropZoneAt, isOutsideWindow, startPointerDrag } from "./pointerDrag";

const platform = vi.hoisted(() => ({ pointerOverOtherWindow: vi.fn(async () => false) }));
vi.mock("@/platform/dragOut", () => platform);

const fire = (type: string, buttons: number, x = 0, y = 0) =>
  window.dispatchEvent(new MouseEvent(type, { bubbles: true, buttons, clientX: x, clientY: y }));

describe("startPointerDrag with a reordered macOS tap", () => {
  beforeEach(() => {
    document.elementFromPoint = () => null; // jsdom lacks it; drop hit-testing needs it
  });
  afterEach(() => (document.body.innerHTML = ""));
  const start = () => {
    const source = document.body.appendChild(document.createElement("div"));
    const onStart = vi.fn();
    const onEnd = vi.fn();
    startPointerDrag(
      { button: 0, clientX: 0, clientY: 0, altKey: false },
      source,
      { type: "t", payload: "" },
      { onStart, onEnd },
    );
    return { onStart, onEnd };
  };

  it("leaves a finger moving across a phone row to scrolling and navigation", () => {
    const source = document.body.appendChild(document.createElement("div"));
    source.dataset.mobileShell = "";
    const onStart = vi.fn();
    startPointerDrag(
      { button: 0, clientX: 0, clientY: 0, altKey: false, pointerType: "touch" },
      source,
      { type: "t", payload: "" },
      { onStart },
    );
    fire("pointermove", 1, 40, 0);
    fire("pointerup", 0, 40, 0);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("never starts a drag from moves with no button held", () => {
    const { onStart, onEnd } = start();
    fire("pointermove", 0, 40, 0);
    fire("pointerup", 0, 40, 0);
    expect(onStart).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith(false);
    expect(document.querySelector("[aria-hidden]")).toBeNull();
  });

  it("drags and drops while the button is held", () => {
    const { onStart, onEnd } = start();
    fire("pointermove", 1, 40, 0);
    fire("pointerup", 0, 40, 0);
    expect(onStart).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith(true, expect.objectContaining({ x: 40 }));
  });

  it("keeps the drop when late moves arrive after the button was released", () => {
    const { onEnd } = start();
    fire("pointermove", 1, 40, 0);
    fire("pointermove", 0, 60, 0);
    fire("pointerup", 0, 60, 0);
    expect(onEnd).toHaveBeenCalledWith(true, expect.objectContaining({ x: 60 }));
  });

  it.each([
    ["dropped", () => fire("pointerup", 0, 40, 0)],
    ["cancelled with Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
  ])("wraps the ghost in its source's context and removes both when %s", (_, end) => {
    const source = document.body.appendChild(document.createElement("div"));
    startPointerDrag(
      { button: 0, clientX: 0, clientY: 0, altKey: false },
      source,
      { type: "t", payload: "" },
      { ghostContext: "strip editor" },
    );
    fire("pointermove", 1, 40, 0);
    const ghost = document.querySelector<HTMLElement>("[aria-hidden]")!;
    const context = ghost.parentElement!;
    expect(context.parentElement).toBe(document.body);
    expect([...context.classList]).toEqual(["strip", "editor"]);
    expect(context.style.display).toBe("contents");
    expect(ghost.style.position).toBe("fixed");
    end();
    expect(context.isConnected).toBe(false);
    expect(document.body.children).toHaveLength(1);
  });

  it("puts the ghost straight into the body without a context", () => {
    start();
    fire("pointermove", 1, 40, 0);
    expect(document.querySelector("[aria-hidden]")!.parentElement).toBe(document.body);
    fire("pointerup", 0, 40, 0);
    expect(document.querySelector("[aria-hidden]")).toBeNull();
  });

  it("uses the custom ghost node when opts.ghost provides one", () => {
    const source = document.body.appendChild(document.createElement("div"));
    source.textContent = "full-width row";
    const custom = document.createElement("div");
    custom.textContent = "id";
    startPointerDrag(
      { button: 0, clientX: 0, clientY: 0, altKey: false },
      source,
      { type: "t", payload: "" },
      {
        ghost: () => custom,
      },
    );
    fire("pointermove", 1, 40, 0);
    const ghost = document.querySelector<HTMLElement>("[aria-hidden]")!;
    expect(ghost).toBe(custom);
    expect(ghost.style.position).toBe("fixed");
    expect(ghost.style.left).toBe("0px");
    expect(ghost.style.top).toBe("0px");
    fire("pointerup", 0, 40, 0);
    expect(custom.isConnected).toBe(false);
  });

  it("clears a text selection that began before the drag threshold (#3334)", () => {
    const text = document.body.appendChild(document.createElement("p"));
    text.textContent = "dragging a file must not select this";
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const { onStart } = start();
    fire("pointermove", 1, 40, 0);
    fire("pointerup", 0, 40, 0);

    expect(onStart).toHaveBeenCalledOnce();
    expect(window.getSelection()?.rangeCount).toBe(0);
  });

  it("hands off to onLeaveWindow and cleans up the ghost when dragged outside the viewport", () => {
    const source = document.body.appendChild(document.createElement("div"));
    const onLeaveWindow = vi.fn(() => true);
    const onEnd = vi.fn();
    startPointerDrag(
      { button: 0, clientX: 10, clientY: 10, altKey: false },
      source,
      { type: "t", payload: "" },
      { onLeaveWindow, onEnd },
    );
    fire("pointermove", 1, 40, 10);
    expect(document.querySelector("[aria-hidden]")).not.toBeNull();
    fire("pointermove", 1, window.innerWidth + 10, 10);
    expect(onLeaveWindow).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledWith(true);
    expect(document.querySelector("[aria-hidden]")).toBeNull();
    fire("pointerup", 0, window.innerWidth + 10, 10);
    expect(onEnd).toHaveBeenCalledOnce();
  });
});

describe("startPointerDrag under another window in front of this one (#11531)", () => {
  let answers: Array<(over: boolean) => void> = [];
  const answer = async (over: boolean) => {
    answers.shift()!(over);
    await new Promise((resolve) => setTimeout(resolve));
  };
  beforeEach(() => {
    document.elementFromPoint = () => null;
    answers = [];
    platform.pointerOverOtherWindow.mockReset();
    platform.pointerOverOtherWindow.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  });
  afterEach(() => (document.body.innerHTML = ""));
  const start = () => {
    const source = document.body.appendChild(document.createElement("div"));
    const onLeaveWindow = vi.fn(() => true);
    const onEnd = vi.fn();
    startPointerDrag(
      { button: 0, clientX: 10, clientY: 10, altKey: false },
      source,
      { type: "t", payload: "" },
      { onLeaveWindow, onEnd },
    );
    return { onLeaveWindow, onEnd };
  };

  it("hands off to onLeaveWindow although the pointer is inside the viewport", async () => {
    platform.pointerOverOtherWindow.mockResolvedValue(true);
    const { onLeaveWindow, onEnd } = start();
    fire("pointermove", 1, 40, 10);
    await vi.waitFor(() => expect(onLeaveWindow).toHaveBeenCalledOnce());
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(true);
    expect(document.querySelector("[aria-hidden]")).toBeNull();
  });

  it("keeps the drop when the answer arrives after the release", async () => {
    const { onLeaveWindow, onEnd } = start();
    fire("pointermove", 1, 40, 10);
    fire("pointerup", 0, 40, 10);
    await answer(true);
    expect(onLeaveWindow).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(true, { x: 40, y: 10, accepted: false });
  });

  it("asks for one answer at a time", async () => {
    start();
    fire("pointermove", 1, 40, 10);
    fire("pointermove", 1, 50, 10);
    expect(platform.pointerOverOtherWindow).toHaveBeenCalledOnce();
    await answer(false);
    fire("pointermove", 1, 60, 10);
    expect(platform.pointerOverOtherWindow).toHaveBeenCalledTimes(2);
    fire("pointerup", 0, 60, 10);
  });
});

const viewport = { left: 0, top: 0, right: 1280, bottom: 800 };

describe("dropZoneAt", () => {
  const rect = { left: 100, top: 100, width: 400, height: 200 };
  it("picks the nearest edge within its outer quarter, else the middle", () => {
    expect(dropZoneAt(300, 200, rect)).toBe("center");
    expect(dropZoneAt(110, 200, rect)).toBe("left");
    expect(dropZoneAt(490, 200, rect)).toBe("right");
    expect(dropZoneAt(300, 110, rect)).toBe("top");
    expect(dropZoneAt(300, 290, rect)).toBe("bottom");
  });
});

describe("isOutsideWindow", () => {
  it("treats the viewport interior as inside (issue #454: drag a tab out)", () => {
    expect(isOutsideWindow(viewport, 640, 400)).toBe(false);
    expect(isOutsideWindow(viewport, 0, 0)).toBe(false);
    expect(isOutsideWindow(viewport, 1279, 799)).toBe(false);
  });

  it("treats every side of the viewport as outside", () => {
    expect(isOutsideWindow(viewport, -1, 400)).toBe(true);
    expect(isOutsideWindow(viewport, 1280, 400)).toBe(true);
    expect(isOutsideWindow(viewport, 640, -1)).toBe(true);
    expect(isOutsideWindow(viewport, 640, 800)).toBe(true);
  });
});

describe("beginDrag", () => {
  it("clears the selection and marks the drag until it ends (#3334)", () => {
    const text = document.body.appendChild(document.createElement("p"));
    text.textContent = "selected before the drag";
    window.getSelection()!.selectAllChildren(text);
    const end = beginDrag();
    expect(window.getSelection()?.rangeCount).toBe(0);
    expect(document.documentElement.classList.length).toBe(1);
    end();
    expect(document.documentElement.classList.length).toBe(0);
    text.remove();
  });
});
