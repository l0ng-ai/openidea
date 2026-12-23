import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaneShownProvider } from "@/ui/paneShown";
import { useNow } from "./shared";

function Clock() {
  return <span data-testid="now">{useNow(1000)}</span>;
}

describe("useNow", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("stops ticking while its pane is hidden and catches up when shown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { getByTestId, rerender } = render(
      <PaneShownProvider value={false}>
        <Clock />
      </PaneShownProvider>,
    );
    expect(getByTestId("now").textContent).toBe("10000");
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(getByTestId("now").textContent).toBe("10000");

    rerender(
      <PaneShownProvider value>
        <Clock />
      </PaneShownProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(getByTestId("now").textContent).toBe("15000");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(getByTestId("now").textContent).toBe("16000");
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(getByTestId("now").textContent).toBe("17000");
  });
});
