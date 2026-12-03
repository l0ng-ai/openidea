import { describe, expect, it } from "vitest";
import { moveProblem } from "./pythonMove";

describe("move Python symbols", () => {
  it("tells what keeps the move from being submitted", () => {
    expect(moveProblem("a.py", "b.py", 0)).toBe("Select the elements to move");
    expect(moveProblem("a.py", "pkg/b", 1)).toBe("The destination must be a .py file");
    expect(moveProblem("a.py", "a.py", 1)).toBe("The destination is the file itself");
    expect(moveProblem("a.py", "pkg/b.py", 2)).toBeNull();
  });
});
