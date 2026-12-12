import { afterEach, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { useFormFactor } from "@/platform/formFactor";
import { setTouchEditing, touchReadMode, useTouchEditing } from "./touchReadMode";

describe("touchReadMode", () => {
  afterEach(() => {
    setTouchEditing(false);
    useFormFactor.setState({ formFactor: "desktop", touch: false }, true);
  });

  const key = (view: EditorView, init: KeyboardEventInit) =>
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

  it("turns editing on when a hardware keyboard types, but not for shortcuts", () => {
    useFormFactor.setState({ formFactor: "tablet", touch: true }, true);
    const view = new EditorView({ doc: "x", extensions: touchReadMode, parent: document.body });
    expect(view.state.readOnly).toBe(true);

    key(view, { key: "c", ctrlKey: true });
    key(view, { key: "ArrowDown" });
    expect(useTouchEditing.getState().editing).toBe(false);

    key(view, { key: "a" });
    expect(useTouchEditing.getState().editing).toBe(true);
    expect(view.state.readOnly).toBe(false);
    view.destroy();
  });
});
