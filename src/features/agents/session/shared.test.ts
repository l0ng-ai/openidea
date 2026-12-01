import { describe, expect, it } from "vitest";
import type { AgentTask } from "@/bindings";
import { commandTitle, shortTitle } from "./shared";

const task = { cwd: "/repo/app" } as AgentTask;

describe("shortTitle", () => {
  const win = { cwd: "C:/repo/app" } as AgentTask;

  it("drops the task folder however the title spells its separators", () => {
    expect(shortTitle(win, "Read C:\\repo\\app\\src\\index.ts")).toBe("Read src\\index.ts");
    expect(shortTitle(win, "Read C:/repo/app/src/index.ts")).toBe("Read src/index.ts");
    expect(shortTitle(win, "cat C:\\repo\\app/src/a.ts")).toBe("cat src/a.ts");
  });

  it("compares the drive letter without case", () => {
    expect(shortTitle({ cwd: "D:/work/proj" } as AgentTask, "Read d:\\work\\proj\\notes.md")).toBe("Read notes.md");
    expect(shortTitle(win, "Read c:/repo/app/src/a.ts")).toBe("Read src/a.ts");
  });

  it("keeps sibling folders and paths outside the task as they are", () => {
    expect(shortTitle(win, "Read C:\\repo\\app-icons\\x.png")).toBe("Read C:\\repo\\app-icons\\x.png");
    expect(shortTitle(win, "Read C:\\repo\\app")).toBe("Read C:\\repo\\app");
    expect(shortTitle(win, "git status")).toBe("git status");
  });

  it("leaves a POSIX folder to its exact spelling", () => {
    expect(shortTitle(task, "cat /repo/app/src/a.ts")).toBe("cat src/a.ts");
    expect(shortTitle(task, "cat \\repo\\app\\src")).toBe("cat \\repo\\app\\src");
    expect(shortTitle(task, "cat /Repo/app/src/a.ts")).toBe("cat /Repo/app/src/a.ts");
  });
});

describe("commandTitle", () => {
  it("drops a cd into the task's own folder", () => {
    expect(commandTitle(task, "cd /repo/app && git grep -n foo")).toEqual({ title: "git grep -n foo", dir: null });
    expect(commandTitle(task, "cd . ; ls")).toEqual({ title: "ls", dir: null });
  });

  it("keeps another folder as the place the command ran", () => {
    expect(commandTitle(task, "cd /repo/app-icons && pnpm test")).toEqual({
      title: "pnpm test",
      dir: "/repo/app-icons",
    });
    expect(commandTitle(task, `cd "/repo/my app/" && ls`)).toEqual({ title: "ls", dir: "/repo/my app" });
  });

  it("leaves commands without a leading cd, or that are only a cd, as they are", () => {
    expect(commandTitle(task, "git status && cd x && ls")).toEqual({ title: "git status && cd x && ls", dir: null });
    expect(commandTitle(task, "cd /tmp")).toEqual({ title: "cd /tmp", dir: null });
    expect(commandTitle(task, "cat /repo/app/src/a.ts")).toEqual({ title: "cat src/a.ts", dir: null });
  });
});
