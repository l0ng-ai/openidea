import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const boot = vi.hoisted(() => ({ agree: true, asked: [] as string[], opened: [] as string[] }));
vi.mock("@/workbench/messages", () => ({
  confirm: async ({ message }: { message: string }) => {
    boot.asked.push(message);
    return boot.agree;
  },
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: async (url: string) => void boot.opened.push(url) }));

await ensureLanguageSemantics("shellscript");

const views: EditorView[] = [];
beforeEach(() => void Object.assign(boot, { agree: true, asked: [], opened: [] }));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** Runs the intention with the caret at `^`, or the text between two of them selected; the command it sends, or null. */
async function explain(marked: string): Promise<string | null> {
  const [before, selected, after] = marked.split("^") as [string, string, string?];
  const view = new EditorView({
    state: EditorState.create({
      doc: before + selected + (after ?? ""),
      selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    }),
  });
  views.push(view);
  const intentions = languageSemantics("shellscript")?.intentions?.(view) ?? [];
  if (!intentions.length) return null;
  expect(intentions.map((i) => i.label)).toEqual(["Explain shell"]);
  await intentions[0]!.run();
  const url = boot.opened.at(-1);
  return url ? new URL(url).searchParams.get("cmd") : null;
}

describe("Explain shell", () => {
  it("asks with the command, then opens its page", async () => {
    expect(await explain("ls\ntar -xzf 'a b.tgz' | gr^ep é+1 && x=%20 # all\n")).toBe(
      "tar -xzf 'a b.tgz' | grep é+1 && x=%20",
    );
    expect(boot.asked).toEqual([
      "This command will be sent to explainshell.com: tar -xzf 'a b.tgz' | grep é+1 && x=%20",
    ]);
    expect(boot.opened).toHaveLength(1);
    expect(boot.opened[0]).toMatch(/^https:\/\/explainshell\.com\/explain\?cmd=tar%20-xzf%20/);
  });

  it("opens nothing when the question is cancelled", async () => {
    boot.agree = false;
    expect(await explain("ls ^-l")).toBeNull();
    expect(boot.asked).toHaveLength(1);
    expect(boot.opened).toEqual([]);
  });

  it("takes the command the caret touches", async () => {
    expect(await explain("^ls; pwd")).toBe("ls");
    expect(await explain("ls^; pwd")).toBe("ls");
    expect(await explain("ls;^ pwd")).toBeNull();
    expect(await explain("ls # no^te")).toBeNull();
    expect(await explain("curl \\\n  -s^ \\\n  -L x")).toBe("curl -s -L x");
  });

  it("takes the selected text, on one line", async () => {
    expect(await explain("ls | ^grep a ^| wc")).toBe("grep a");
    expect(await explain("^for x in a; do ls; done^")).toBe("for x in a; do ls; done");
    expect(await explain("^curl \\\n  -s x\n^pwd")).toBe("curl -s x");
    expect(await explain("^ls\npwd^")).toBeNull();
    expect(await explain("^for x in a; do\n  ls\ndone^")).toBeNull();
    expect(await explain("ls^  ^")).toBeNull();
  });

  it("is not offered for a command explainshell.com can't read", async () => {
    expect(await explain('echo "a\n^b"')).toBeNull();
    expect(await explain("[[ -f ^a ]]")).toBeNull();
    expect(await explain("a=(^b c)")).toBeNull();
    expect(await explain("shift ^$((OPTIND - 1))")).toBeNull();
    expect(await explain('^echo "$((1 + 2))"^')).toBeNull();
    expect(await explain(`ec^ho ${"a".repeat(995)}`)).toHaveLength(1000);
    expect(await explain(`ec^ho ${"a".repeat(996)}`)).toBeNull();
  });

  it("is not offered where nothing can be parsed", async () => {
    expect(await explain(`l^s ${"$(".repeat(50_000)}`)).toBeNull();
    expect(await explain(`l^s${" ".repeat(1_000_001)}`)).toBeNull();
  });
});
