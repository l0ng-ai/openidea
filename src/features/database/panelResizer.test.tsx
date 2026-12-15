import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DataView } from "./DataView";
import type { GridColumn } from "./Grid";

const columns: GridColumn[] = [{ name: "id", type: "int4" }];

const DataViewPanel = () => (
  <DataView columns={columns} rowCount={1} value={() => "x"} panel="record" onPanelChange={() => {}} />
);

const panel = () => screen.getByRole("complementary", { name: "Value panel" });
const separator = () => screen.getByRole("separator", { name: "Resize value panel" });

/** jsdom has no layout: present the panel at the stylesheet default's midpoint, 230px. */
const atDefaultWidth = () => {
  panel().getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 230, height: 300, top: 0, left: 0, right: 230, bottom: 300, toJSON: () => ({}) }) as DOMRect;
};

const drag = (el: Element, dx: number, dy: number) => {
  fireEvent.pointerDown(el, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
  fireEvent.pointerMove(el, { buttons: 1, clientX: 100 + dx, clientY: 100 + dy, pointerId: 1 });
  fireEvent.pointerUp(el, { clientX: 100 + dx, clientY: 100 + dy, pointerId: 1 });
};

beforeEach(() => {
  localStorage.clear();
  Element.prototype.setPointerCapture ??= () => {};
});

afterEach(cleanup);

describe("DataView panel resizer", () => {
  it("resizes the panel by dragging the separator and remembers the size", () => {
    render(<DataViewPanel />);
    atDefaultWidth();
    drag(separator(), -40, 0);
    expect(panel().style.width).toBe("270px");
    expect(localStorage.getItem("openidea.database.panelSize.v1")).toBe("270");
  });

  it("never shrinks below the stylesheet's minimum", () => {
    render(<DataViewPanel />);
    atDefaultWidth();
    drag(separator(), 400, 0);
    expect(panel().style.width).toBe("160px");
  });

  it("a double-click returns the panel to the stylesheet size", () => {
    render(<DataViewPanel />);
    atDefaultWidth();
    drag(separator(), -40, 0);
    fireEvent.dblClick(separator());
    expect(panel().style.width).toBe("");
    expect(localStorage.getItem("openidea.database.panelSize.v1")).toBeNull();
  });

  it("with the panel at the bottom, dragging up grows its height", () => {
    render(<DataViewPanel />);
    atDefaultWidth();
    fireEvent.click(screen.getByRole("button", { name: "Move to Bottom" }));
    drag(separator(), 0, -50);
    expect(panel().style.height).toBe("350px");
    expect(localStorage.getItem("openidea.database.panelSize.v1")).toBe("350");
  });
});
