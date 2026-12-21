import { describe, expect, it } from "vitest";
import { inOrder } from "./local";

const f = (filename: string) => ({ filename });

describe("inOrder", () => {
  // GitHub lists a pull request's files by path, dotfiles first; the changes tree lists folders
  // before root files. The diff chain (F7) follows the tree.
  const api = [f(".env.example"), f(".gitignore"), f("README.md"), f("src/a.ts"), f("src/b.ts")];
  const tree = ["src/a.ts", "src/b.ts", ".env.example", ".gitignore", "README.md"];

  it("sorts the files like the given order", () => {
    expect(inOrder(api, tree).map((x) => x.filename)).toEqual(tree);
  });

  it("keeps the files' own order without one, and puts unlisted files last", () => {
    expect(inOrder(api).map((x) => x.filename)).toEqual(api.map((x) => x.filename));
    expect(inOrder(api, ["src/b.ts"]).map((x) => x.filename)).toEqual([
      "src/b.ts",
      ".env.example",
      ".gitignore",
      "README.md",
      "src/a.ts",
    ]);
  });

  it("doesn't change its input", () => {
    const input = [...api];
    inOrder(input, tree);
    expect(input).toEqual(api);
  });
});
