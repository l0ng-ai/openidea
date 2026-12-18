import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  CONVERSATION_WIDTH_LIMITS,
  conversationColumnGeometry,
  conversationWidthHandleGeometry,
  type ConversationPaneMetrics,
  type ConversationWidthState,
} from "../conversationWidth";
import { ConversationWidthHandles } from "./ConversationWidthHandles";
import styles from "../Session.module.css";

interface HarnessProps {
  width?: number;
  fit?: boolean;
  availableWidth?: number;
  onPreview?: (next: ConversationWidthState) => void;
  onCancelPreview?: () => void;
  onCommit?: (next: ConversationWidthState) => void;
}

const noop = () => {};

function Harness({
  width = 600,
  fit = false,
  availableWidth = 1000,
  onPreview = noop,
  onCancelPreview = noop,
  onCommit = noop,
}: HarnessProps) {
  const host = useRef<HTMLDivElement>(null);
  const bindStream = (el: HTMLDivElement | null) => {
    if (el) Object.defineProperty(el, "clientWidth", { configurable: true, value: availableWidth });
  };
  return (
    <div ref={host}>
      <div ref={bindStream} data-conversation-stream="" style={{ paddingLeft: "12px", paddingRight: "36px" }} />
      <ConversationWidthHandles
        hostRef={host}
        width={width}
        fit={fit}
        onPreview={onPreview}
        onCancelPreview={onCancelPreview}
        onCommit={onCommit}
      />
    </div>
  );
}

const handles = () => screen.getAllByRole("separator", { name: "Resize conversation width" });
const handle = (side: "left" | "right") => handles().find((el) => el.getAttribute("data-side") === side)!;

function pointer(type: string, init: MouseEventInit & { button?: number } = {}) {
  return new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
}

describe("ConversationWidthHandles", () => {
  it("places two vertical separators on the column edges and updates them with the pane", () => {
    const { rerender } = render(<Harness width={600} fit={false} availableWidth={1000} />);
    const left = handle("left");
    const right = handle("right");
    expect(handles()).toHaveLength(2);
    expect(left).toHaveAttribute("aria-orientation", "vertical");
    expect(left).toHaveAttribute("aria-valuemin", String(CONVERSATION_WIDTH_LIMITS.min));
    expect(left).toHaveAttribute("aria-valuemax", "952");
    expect(left).toHaveAttribute("aria-valuenow", "600");
    expect(right).toHaveAttribute("aria-valuenow", "600");
    expect(left).toHaveAttribute("tabindex", "0");
    expect(left).toHaveClass(styles.widthHandle!);
    expect(left).toHaveClass(styles.widthHandleLeft!);
    expect(right).toHaveClass(styles.widthHandleRight!);
    expect(left).not.toHaveAttribute("data-dragging");

    const wrapper = left.parentElement!;
    const metrics: ConversationPaneMetrics = {
      paneWidth: 1000,
      available: 952,
      paddingLeft: 12,
      paddingRight: 36,
      navSize: 24,
    };
    const geometry = conversationColumnGeometry({ width: 600, fit: false }, metrics);
    const handleGeometry = conversationWidthHandleGeometry(geometry, metrics);
    expect(geometry.left).toBe(200);
    expect(geometry.right).toBe(800);
    expect(handleGeometry).toEqual({ left: 180, right: 808 });
    expect(wrapper.style.getPropertyValue("--conversation-left-handle-left")).toBe(`${handleGeometry.left}px`);
    expect(wrapper.style.getPropertyValue("--conversation-right-handle-left")).toBe(`${handleGeometry.right}px`);
    expect(wrapper.style.getPropertyValue("--width-handle-hit")).toBe("12px");

    rerender(<Harness width={600} fit={false} availableWidth={1200} />);
    fireEvent(window, new Event("resize"));
    expect(handle("left")).toHaveAttribute("aria-valuemax", "1152");
    expect(handle("left")).toHaveAttribute("aria-valuenow", "600");
    expect(handle("left").parentElement!.style.getPropertyValue("--conversation-left-handle-left")).toBe("280px");
    expect(handle("left").parentElement!.style.getPropertyValue("--conversation-right-handle-left")).toBe("908px");

    rerender(<Harness width={600} fit={true} availableWidth={1000} />);
    fireEvent(window, new Event("resize"));
    expect(handle("left")).toHaveAttribute("aria-valuemax", "952");
    expect(handle("left")).toHaveAttribute("aria-valuenow", "952");
    // The fitted column reaches the pane edges, so the handles sit against the column edges.
    expect(handle("left").parentElement!.style.getPropertyValue("--conversation-left-handle-left")).toBe("0px");
    expect(handle("left").parentElement!.style.getPropertyValue("--conversation-right-handle-left")).toBe("952px");
  });

  it("hides the handles when the pane is too narrow to resize", () => {
    const { rerender } = render(<Harness width={300} availableWidth={320} />);
    expect(screen.queryAllByRole("separator")).toHaveLength(0);
    rerender(<Harness width={300} availableWidth={400} />);
    fireEvent(window, new Event("resize"));
    expect(handles()).toHaveLength(2);
    rerender(<Harness width={300} availableWidth={320} />);
    fireEvent(window, new Event("resize"));
    expect(screen.queryAllByRole("separator")).toHaveLength(0);
  });

  it("previews outward drags from both edges, commits the latest state and clears the drag state", () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onCancelPreview = vi.fn();
    render(
      <Harness width={600} fit={false} onPreview={onPreview} onCancelPreview={onCancelPreview} onCommit={onCommit} />,
    );
    const right = handle("right");
    fireEvent(right, pointer("pointerdown", { button: 0, clientX: 500 }));
    expect(right).toHaveAttribute("data-dragging");
    fireEvent(right, pointer("pointermove", { clientX: 550 }));
    expect(onPreview).toHaveBeenLastCalledWith({ width: 700, fit: false });
    // Moving back to the same target does not preview twice.
    fireEvent(right, pointer("pointermove", { clientX: 550 }));
    expect(onPreview).toHaveBeenCalledTimes(1);
    fireEvent(right, pointer("pointermove", { clientX: 676 }));
    expect(onPreview).toHaveBeenLastCalledWith({ width: 952, fit: true });
    fireEvent(right, pointer("pointerup", { clientX: 676 }));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({ width: 952, fit: true });
    expect(onCancelPreview).not.toHaveBeenCalled();
    expect(right).not.toHaveAttribute("data-dragging");

    const left = handle("left");
    fireEvent(left, pointer("pointerdown", { button: 0, clientX: 500 }));
    fireEvent(left, pointer("pointermove", { clientX: 450 }));
    expect(onPreview).toHaveBeenLastCalledWith({ width: 700, fit: false });
    fireEvent(left, pointer("pointerup", { clientX: 450 }));
    expect(onCommit).toHaveBeenLastCalledWith({ width: 700, fit: false });
  });

  it("clamps drags at the minimum and ignores secondary buttons and stray pointers", () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onCancelPreview = vi.fn();
    render(
      <Harness width={600} fit={false} onPreview={onPreview} onCancelPreview={onCancelPreview} onCommit={onCommit} />,
    );
    const right = handle("right");
    fireEvent(right, pointer("pointerdown", { button: 2, clientX: 500 }));
    fireEvent(right, pointer("pointermove", { clientX: 600 }));
    expect(onPreview).not.toHaveBeenCalled();
    expect(right).not.toHaveAttribute("data-dragging");

    fireEvent(right, pointer("pointerdown", { button: 0, clientX: 500 }));
    fireEvent(right, pointer("pointermove", { clientX: -500 }));
    expect(onPreview).toHaveBeenLastCalledWith({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
    fireEvent(right, pointer("pointerup", { clientX: -500 }));
    expect(onCommit).toHaveBeenCalledWith({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
  });

  it("cancels the preview on pointer cancel and when a drag never moved", () => {
    const onCommit = vi.fn();
    const onCancelPreview = vi.fn();
    const onPreview = vi.fn();
    render(<Harness onPreview={onPreview} onCancelPreview={onCancelPreview} onCommit={onCommit} />);
    const right = handle("right");
    fireEvent(right, pointer("pointerdown", { button: 0, clientX: 500 }));
    fireEvent(right, pointer("pointermove", { clientX: 550 }));
    fireEvent(right, pointer("pointercancel", { clientX: 550 }));
    expect(onCancelPreview).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    expect(right).not.toHaveAttribute("data-dragging");

    fireEvent(right, pointer("pointerdown", { button: 0, clientX: 500 }));
    fireEvent(right, pointer("pointerup", { clientX: 500 }));
    expect(onCancelPreview).toHaveBeenCalledTimes(2);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("forwards wheel scrolling over the handles to the conversation stream", () => {
    const { container } = render(<Harness />);
    const stream = container.querySelector<HTMLElement>("[data-conversation-stream]")!;
    const right = handle("right");
    fireEvent.wheel(right, { deltaY: 120, deltaMode: 0 });
    expect(stream.scrollTop).toBe(120);
    fireEvent.wheel(right, { deltaY: 3, deltaMode: 1 });
    expect(stream.scrollTop).toBe(168);
    fireEvent.wheel(right, { deltaY: 0, deltaMode: 0 });
    expect(stream.scrollTop).toBe(168);
  });

  it("resizes with the arrow keys, Home, End and double-click", () => {
    const onCommit = vi.fn();
    const { rerender } = render(<Harness width={600} fit={false} onCommit={onCommit} />);
    const right = handle("right");
    fireEvent.keyDown(right, { key: "ArrowRight" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 620, fit: false });
    fireEvent.keyDown(right, { key: "ArrowLeft" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 580, fit: false });
    fireEvent.keyDown(right, { key: "Home" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
    fireEvent.keyDown(right, { key: "End" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 600, fit: true });
    fireEvent.keyDown(handle("left"), { key: "ArrowLeft" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 620, fit: false });
    fireEvent.keyDown(handle("left"), { key: "ArrowRight" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 580, fit: false });
    fireEvent.keyDown(right, { key: "a" });
    expect(onCommit).toHaveBeenCalledTimes(6);
    fireEvent.doubleClick(right);
    expect(onCommit).toHaveBeenLastCalledWith({ width: 900, fit: false });

    rerender(<Harness width={952} fit={true} onCommit={onCommit} />);
    const fitted = handle("right");
    onCommit.mockClear();
    fireEvent.keyDown(fitted, { key: "ArrowRight" });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.keyDown(fitted, { key: "ArrowLeft" });
    expect(onCommit).toHaveBeenLastCalledWith({ width: 932, fit: false });
    fireEvent.doubleClick(fitted);
    expect(onCommit).toHaveBeenLastCalledWith({ width: 900, fit: false });
  });
});
