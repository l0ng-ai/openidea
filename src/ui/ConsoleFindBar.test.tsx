import { fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConsoleFindBar } from "./ConsoleFindBar";
import { DEFAULT_FIND_OPTIONS } from "./consoleFind";

function setup() {
  const onNext = vi.fn();
  const onPrevious = vi.fn();
  const inputRef = createRef<HTMLInputElement>();
  render(
    <ConsoleFindBar
      query="needle"
      onChange={() => {}}
      options={DEFAULT_FIND_OPTIONS}
      onOptionsChange={() => {}}
      count={3}
      active={0}
      overflow={false}
      invalid={false}
      inputRef={inputRef}
      onNext={onNext}
      onPrevious={onPrevious}
      onClose={() => {}}
    />,
  );
  return { onNext, onPrevious, input: inputRef.current! };
}

describe("ConsoleFindBar", () => {
  it("steps through the matches with the arrow keys from the search field, as the editor's Find does", () => {
    const { onNext, onPrevious, input } = setup();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(onNext).toHaveBeenCalledTimes(2);
    expect(onPrevious).toHaveBeenCalledTimes(1);
  });

  it("leaves arrows with modifiers and on the buttons alone", () => {
    const { onNext, onPrevious, input } = setup();
    fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(screen.getAllByRole("button")[0]!, { key: "ArrowDown" });
    expect(onNext).not.toHaveBeenCalled();
    expect(onPrevious).not.toHaveBeenCalled();
  });
});
