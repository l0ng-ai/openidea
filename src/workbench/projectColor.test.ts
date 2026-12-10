import { describe, expect, it } from "vitest";
import { projectInitials } from "./projectColor";

describe("projectInitials", () => {
  it("takes the first three letters and digits, the first letter uppercase", () => {
    expect(projectInitials("public")).toBe("Pub");
    expect(projectInitials("Winc")).toBe("Win");
    expect(projectInitials("idea")).toBe("Ide");
    expect(projectInitials("MyProject")).toBe("Myp");
    expect(projectInitials("OpenIDEA")).toBe("Ope");
    expect(projectInitials("py-demo")).toBe("Pyd");
    expect(projectInitials("web demo")).toBe("Web");
    expect(projectInitials("a.b.c")).toBe("Abc");
    expect(projectInitials("中文项目")).toBe("中文项");
    expect(projectInitials("123abc")).toBe("123");
    expect(projectInitials("")).toBe("?");
  });
});
