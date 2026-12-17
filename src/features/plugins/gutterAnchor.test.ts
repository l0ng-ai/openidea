import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { gutterButtonRect, withGutterButton } from "./gutterAnchor";

describe("gutter button anchor", () => {
  const views: EditorView[] = [];
  afterEach(() => views.splice(0).forEach((v) => v.destroy()));
  const setup = () => {
    const view = new EditorView({ state: EditorState.create({ doc: "one\ntwo\nthree" }), parent: document.body });
    views.push(view);
    const button = document.createElement("button");
    document.body.append(button);
    button.getBoundingClientRect = () => new DOMRect(40, 18, 14, 14);
    return { view, button };
  };

  it("is the clicked button while its action runs, for that line only", async () => {
    const { view, button } = setup();
    let during: Array<DOMRect | null> = [];
    await withGutterButton(view, button, 1, async () => {
      during = [gutterButtonRect(view, 1), gutterButtonRect(view, 0)];
    });
    expect(during[0]).toMatchObject({ left: 40, bottom: 32 });
    expect(during[1]).toBeNull();
    expect(gutterButtonRect(view, 1)).toBeNull();
    button.remove();
  });

  it("is gone once the button is no longer shown", async () => {
    const { view, button } = setup();
    await withGutterButton(view, button, 0, async () => {
      button.remove();
      expect(gutterButtonRect(view, 0)).toBeNull();
    });
  });
});
