import { describe, expect, it } from "vitest";
import type { AgentTask } from "@/bindings";
import { commandTitle, shortTitle } from "./shared";

const task = { cwd: "/repo/app" } as AgentTask;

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

  it("preserves a provider title when the command is missing", () => {
    const label = "Inspect the project and report the current branch";
    expect(commandTitle(task, null, label)).toEqual({ title: label, dir: null });
  });

  it("previews the first action of a chain and keeps short commands intact", () => {
    expect(commandTitle(task, "git status && cd x && ls")).toEqual({
      title: "git status …",
      dir: null,
    });
    expect(commandTitle(task, "cd /tmp")).toEqual({ title: "cd /tmp", dir: null });
    expect(commandTitle(task, "cat /repo/app/src/a.ts")).toEqual({ title: "cat src/a.ts", dir: null });
  });
});

describe("shortTitle", () => {
  const at = (cwd: string) => ({ cwd }) as AgentTask;
  it("drops the task's folder from paths", () => {
    expect(shortTitle(at("/repo/app"), "Read /repo/app/src/index.ts")).toBe("Read src/index.ts");
    expect(shortTitle(at("/repo/app/"), "Read /repo/app/a.ts and /repo/app/b.ts")).toBe("Read a.ts and b.ts");
    // A sibling folder that only starts with the same name stays as written.
    expect(shortTitle(at("/repo/app"), "Read /repo/app-icons/a.svg")).toBe("Read /repo/app-icons/a.svg");
    expect(shortTitle(at("/"), "Read /etc/hosts")).toBe("Read /etc/hosts");
  });
  it("matches Windows paths with either separator and any letter case (#7286)", () => {
    const task = at("C:\\work\\project");
    expect(shortTitle(task, "Read C:\\work\\project\\src\\index.ts")).toBe("Read src\\index.ts");
    expect(shortTitle(task, "Read c:/work/Project/src/index.ts")).toBe("Read src/index.ts");
    expect(shortTitle(at("D:/work/project"), "Edit d:\\work\\project\\a.ts")).toBe("Edit a.ts");
    expect(shortTitle(task, "Read C:\\work\\project2\\a.ts")).toBe("Read C:\\work\\project2\\a.ts");
  });
  it("treats a Windows cd into the task folder as no folder change", () => {
    expect(commandTitle(at("C:\\work\\project"), "cd c:/work/project && dir")).toEqual({ title: "dir", dir: null });
  });
});
