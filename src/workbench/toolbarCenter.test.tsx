import { useState } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { centerSpacerWidth, useToolbarCenter } from "./toolbarCenter";

describe("main toolbar Center group", () => {
  const bar = { left: 0, width: 1000 };
  it("centres the group on the whole bar when the other groups leave room", () => {
    // Left group ends at 200, center group is 100 wide: it starts at 450.
    expect(centerSpacerWidth(bar, 100, 200, 600, 24)).toBe(250);
  });
  it("pushes the group against the right group when centring would overlap it", () => {
    // The spacers share 200px from 200: the right one keeps 24, so the group starts at 376, not 450.
    expect(centerSpacerWidth(bar, 100, 200, 200, 24)).toBe(176);
  });
  it("keeps the spacer's minimum after a wide left group", () => {
    expect(centerSpacerWidth(bar, 100, 500, 300, 24)).toBe(24);
  });
});

describe("useToolbarCenter", () => {
  afterEach(() => vi.unstubAllGlobals());

  function Bar({ centered }: { centered: boolean }) {
    const [bar, setBar] = useState<HTMLElement | null>(null);
    useToolbarCenter(bar, centered);
    return (
      <header ref={setBar}>
        <div data-testid="spacer" data-toolbar-spacer="" data-toolbar-center-spacer={centered ? "" : undefined} />
        {centered && (
          <>
            <div data-toolbar-center="">Build</div>
            <div data-toolbar-spacer="" />
          </>
        )}
        <div>Run</div>
      </header>
    );
  }

  it("lets the spacer flex again once the Center group goes", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const view = render(<Bar centered />);
    const spacer = view.getByTestId("spacer");
    expect(spacer.style.flex).not.toBe("");
    // Emptying the Center group (or expanding the main menu) must not leave the right group
    // pinned where the old width put it.
    act(() => view.rerender(<Bar centered={false} />));
    expect(spacer.style.flex).toBe("");
  });
});
