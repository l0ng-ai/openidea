import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import * as actions from "@/platform/actions";
import { useProject } from "@/platform/project";
import * as ui from "@/ui";
import {
  commandMenuItems,
  markdownCommandGutter,
  markdownCommands as commandsIn,
  trimPrompt,
  type CommandEntry,
} from "./markdownCommands";
import { previewBlockCommands } from "@/platform/markdownCommands";
import { entryGutter } from "./npmGutter";

const markdownCommands = (text: string, accepts: (line: string) => boolean) =>
  commandsIn(text, markdownLanguage.parser.parse(text), accepts);
const accepts = (line: string) => /^(mvn|\.\/gradlew) /.test(line);

describe("Markdown commands", () => {
  it("runs shell blocks from their fence and recognized command lines from any block", () => {
    const text = [
      "## Setup",
      "```shell",
      "$ mise install   # tools",
      "",
      "mvn test",
      "```",
      "```java",
      "mvn not a command here? still a recognized line",
      "```",
      "~~~text",
      "./gradlew build",
      "~~~",
    ].join("\n");
    expect(markdownCommands(text, accepts).map((e) => [e.kind, e.line, e.lines])).toEqual([
      ["block", 1, ["mise install", "mvn test"]],
      ["line", 4, ["mvn test"]],
      ["line", 7, ["mvn not a command here? still a recognized line"]],
      ["line", 10, ["./gradlew build"]],
    ]);
  });

  it("ignores blocks without commands, other languages and unclosed fences' closing rules", () => {
    expect(markdownCommands("```bash\n# only a comment\n```", accepts)).toEqual([]);
    expect(markdownCommands("```python\nprint(1)\n```", accepts)).toEqual([]);
    // A shorter closing fence doesn't close a longer one.
    expect(markdownCommands("````sh\nls\n```\npwd\n````", accepts)[0]?.lines).toEqual(["ls", "```", "pwd"]);
  });

  it("keeps quoted # and PowerShell lines as written", () => {
    expect(trimPrompt(['echo "a # b" # note', "$ git log #x", "#!/bin/sh"])).toEqual(['echo "a # b"', "git log"]);
    expect(markdownCommands("```powershell\n$env:X = 1 # keep\n```", accepts)[0]?.lines).toEqual(["$env:X = 1 # keep"]);
  });

  it("takes only a lone $ for the prompt, not a variable's or a substitution's", () => {
    const written = ["$JAVA_HOME/bin/java -version", "${CC:-cc} main.c", "$(npm bin)/eslint .", "$'./a b'"];
    expect(trimPrompt(written)).toEqual(written);
    expect(trimPrompt(["$ $EDITOR notes.txt", "$\tls", "  $ pwd", "$", "$ # note"])).toEqual([
      "$EDITOR notes.txt",
      "ls",
      "pwd",
    ]);
  });

  it("keeps the text of a here-document as written", () => {
    const manifest = ["apiVersion: v1", "metadata:", "  name: demo # the name", "", "# labels", "  labels: {}", "EOF"];
    const block = ["$ cat <<EOF | kubectl apply -f - # apply it", ...manifest, "  kubectl get pods # check"];
    const commands = ["cat <<EOF | kubectl apply -f -", ...manifest, "kubectl get pods"];
    expect(trimPrompt(block)).toEqual(commands);
    const fenced = ["  ```sh", ...block.map((l) => l && `  ${l}`), "  ```"].join("\n");
    expect(markdownCommands(fenced, accepts)[0]?.lines).toEqual(commands);

    expect(trimPrompt(["cat <<-'END' > a.py", "\tif x:", "\t  # y", "\tEND", " ls"])).toEqual([
      "cat <<-'END' > a.py",
      "if x:",
      "  # y",
      "END",
      "ls",
    ]);
  });

  it("doesn't take other << for a here-document", () => {
    expect(trimPrompt(["cat <<<EOF", "  ls # a", "EOF"])).toEqual(["cat <<<EOF", "ls", "EOF"]);
    expect(trimPrompt(["echo $((x << n))", "  ls # a"])).toEqual(["echo $((x << n))", "ls"]);
  });

  it("runs only the commands of a console block, not what they printed", () => {
    const run = (...body: string[]) => markdownCommands(["```console", ...body, "```"].join("\n"), accepts)[0]?.lines;
    expect(run("$ git status", "On branch main", "", "$ npm run build", "> app@1.0.0 build", "> vite build")).toEqual([
      "git status",
      "npm run build",
    ]);
    expect(run("$ docker run \\", ">   --rm \\", "  alpine true", "Pulling alpine")).toEqual([
      "docker run \\",
      "--rm \\",
      "alpine true",
    ]);
    expect(run("$ cat <<EOF", "  a: 1", "EOF", "  a: 1")).toEqual(["cat <<EOF", "  a: 1", "EOF"]);
    // Without prompts every line is a command.
    expect(run("mise install", "mvn test")).toEqual(["mise install", "mvn test"]);
  });

  it("finds the blocks of list items and quotes", () => {
    const found = (...lines: string[]) =>
      markdownCommands(lines.join("\n"), accepts).map((e) => [e.kind, e.line, e.lines]);
    expect(found("10. Build", "", "    ```bash", "    mvn test", "", "      ls", "    ```", "11. Done")).toEqual([
      ["block", 2, ["mvn test", "ls"]],
      ["line", 3, ["mvn test"]],
    ]);
    expect(found("- a", "  - b", "    - ```sh", "      ls", "      ```", "  - c")).toEqual([["block", 2, ["ls"]]]);
    expect(found("-\ta", "", "\t```sh", "\tls", "\t```")).toEqual([["block", 2, ["ls"]]]);
    expect(found("> ```bash", "> mvn test", ">", ">pwd", "> ```", "> text")).toEqual([
      ["block", 0, ["mvn test", "pwd"]],
      ["line", 1, ["mvn test"]],
    ]);
    expect(found("> - a", ">   > ~~~sh", ">   > ls", ">   > ~~~")).toEqual([["block", 1, ["ls"]]]);
    // A redirection at the start of a line is the command's, not a quote's.
    expect(found("- ```sh", "  > out.txt", "  ```")).toEqual([["block", 0, ["> out.txt"]]]);
    // The block ends with its list item or quote, closed or not.
    expect(found("- ```sh", "  ls", "", "text")).toEqual([["block", 0, ["ls"]]]);
    expect(found("> ```sh", "> ls", "text", "```sh", "pwd")).toEqual([
      ["block", 0, ["ls"]],
      ["block", 3, ["pwd"]],
    ]);
  });

  it("keeps the indentation of a here-document in a list item or a quote", () => {
    const script = ["cat <<EOF", "a:", "  b: 1", "EOF", "ls"];
    const run = (first: string, rest: string) =>
      markdownCommands([`${first}\`\`\`sh`, ...script.map((l) => rest + l), `${rest}\`\`\``].join("\n"), accepts)[0]
        ?.lines;
    expect(run("1. ", "   ")).toEqual(script);
    expect(run("- a\n\n    ", "    ")).toEqual(script);
    expect(run("> ", "> ")).toEqual(script);
    expect(run("> - ", ">   ")).toEqual(script);
    // The fence and the commands may be indented differently, as long as they are in the same item or quote.
    expect(run("-\t", "    ")).toEqual(script);
    expect(run("1.\t", "\t")).toEqual(script);
    expect(run("- a\n\n\t", "    ")).toEqual(script);
    expect(run("- a\n\n\t", "\t")).toEqual(script);
    expect(run("- a\n\n  \t", "  \t")).toEqual(script);
    expect(run("> \t", "> \t")).toEqual(script);
    expect(run("- a\n\n    ", "\t")).toEqual(script);
    expect(run(">\t", ">\t")).toEqual(script);
    expect(run("> - a\n>\n> \t", "> \t")).toEqual(script);
    expect(run(">", "> ")).toEqual(script);
    expect(run("  > ", "> ")).toEqual(script);
    expect(run("-\n  ", "  ")).toEqual(script);
    // The fence's own indentation in the item or the quote.
    expect(run("- a\n\n   ", "   ")).toEqual(script);
    expect(run(">   ", ">   ")).toEqual(script);
    expect(run("> - a\n>\n>    ", ">    ")).toEqual(script);
    expect(run("- > a\n  >\n  >  ", "  >  ")).toEqual(script);
  });

  it("keeps the indentation after a tab that follows a quote's marker", () => {
    const text = ["> - ```sh", ">   cat <<EOF", ">   a:", ">\t  b: 1", ">   EOF", ">   ```"].join("\n");
    expect(markdownCommands(text, accepts)[0]?.lines).toEqual(["cat <<EOF", "a:", "  b: 1", "EOF"]);
  });

  it("keeps the tabs of a <<- here-document that go past the fence", () => {
    const text = ["- a", "", "  ```sh", "  cat <<-EOF", "\tk:", "\t  v: 1", "\tEOF", "  ls", "  ```"].join("\n");
    expect(markdownCommands(text, accepts)[0]?.lines).toEqual(["cat <<-EOF", "k:", "  v: 1", "EOF", "ls"]);
  });

  it("doesn't take indented code or inline code for a block", () => {
    expect(markdownCommands("text\n\n    ```sh\n    ls\n    ```", accepts)).toEqual([]);
    expect(markdownCommands("- a\n\n      ```sh\n      ls\n      ```", accepts)).toEqual([]);
    expect(markdownCommands("```sh ls```\n\ntext", accepts)).toEqual([]);
  });

  it("reads the language of a fence with attributes", () => {
    const runs = (info: string) => markdownCommands(`\`\`\`${info}\nls\n\`\`\``, accepts).length === 1;
    for (const info of [
      "bash{1}",
      "bash {1,3}",
      "{.bash}",
      "{ .bash }",
      "{.bash .numberLines}",
      "{#setup .bash}",
      "Bash",
    ])
      expect(runs(info), info).toBe(true);
    for (const info of ["", "{1}", "{#bash}", "{.python .bash}", "python{bash}", "bashful"])
      expect(runs(info), info).toBe(false);
  });

  it("doesn't take a variable named like a tool for its command", () => {
    expect(markdownCommands("```php\n$mvn = new Maven();\n```", accepts)).toEqual([]);
    expect(markdownCommands("```text\n$ mvn test\n```", accepts).map((e) => e.lines)).toEqual([["mvn test"]]);
  });
});

describe("Markdown preview commands", () => {
  it("uses the same languages and parsing as the editor gutter", () => {
    expect(previewBlockCommands("bash", "$ echo hi # note\necho there")).toEqual(["echo hi", "echo there"]);
    expect(previewBlockCommands("console", "$ ls\noutput\n$ pwd")).toEqual(["ls", "pwd"]);
    expect(previewBlockCommands("powershell", "$env:X = 1 # keep\n\n  ")).toEqual(["$env:X = 1 # keep"]);
    expect(previewBlockCommands("bash", "cat <<EOF\n  # inside\nEOF")).toEqual(["cat <<EOF", "  # inside", "EOF"]);
    expect(previewBlockCommands("bash", "# only a comment")).toEqual([]);
    expect(previewBlockCommands("Bash", "ls")).toEqual(["ls"]);
    expect(previewBlockCommands("python", "print(1)")).toEqual([]);
    expect(previewBlockCommands("json", "{}")).toEqual([]);
    expect(previewBlockCommands("mermaid", "graph TD")).toEqual([]);
    expect(previewBlockCommands(null, "ls")).toEqual([]);
  });
});

describe("Markdown command menu", () => {
  const block: CommandEntry = { kind: "block", name: "block:1", line: 1, lines: ["make build"] };
  afterEach(() => useProject.setState({ project: null, settings: null }));
  const open = (commandDirectory?: string) =>
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false },
      settings: { languages: { markdown: { commandDirectory } } } as never,
    });

  it("asks for the folder when the project and the file's folder differ", async () => {
    open();
    expect((await commandMenuItems(block, "/p/docs/README.md")).map((i) => "label" in i && i.label)).toEqual([
      "Run from Project Root Directory",
      "Run from Parent Directory of Current File (docs)",
    ]);
    expect((await commandMenuItems(block, "/p/README.md")).map((i) => "label" in i && i.label)).toEqual([
      "Run in Terminal",
    ]);
  });

  it("uses the configured folder", async () => {
    open("file");
    expect((await commandMenuItems(block, "/p/docs/README.md")).map((i) => "label" in i && i.label)).toEqual([
      "Run in Terminal",
    ]);
  });
});

describe("Markdown command gutter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useProject.setState({ project: null, settings: null });
  });

  it("drops the blocks found in a text that was edited meanwhile", async () => {
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false },
      settings: {} as never,
    });
    let finish!: (entries: { name: string; line: number }[]) => void;
    const search = vi.fn(() => new Promise<{ name: string; line: number }[]>((resolve) => (finish = resolve)));
    const ctx = { doc: 1, path: "/p/README.md", language: "markdown", uiMode: null, readOnly: false } as const;
    const view = new EditorView({
      doc: "a\nb",
      parent: document.body,
      extensions: [iconAreaExtension, entryGutter(ctx, /\.md$/, search, async () => [])],
    });
    const settle = () => new Promise((r) => setTimeout(r));
    const buttons = () => view.dom.querySelectorAll("button[aria-label=\"Run 'x'\"]").length;
    try {
      await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1));
      view.dispatch({ changes: { from: 0, insert: "new\n" } });
      finish([{ name: "x", line: 1 }]);
      await settle();
      expect(buttons()).toBe(0);
      await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
      finish([{ name: "x", line: 1 }]);
      await vi.waitFor(() => expect(buttons()).toBe(1));
      view.dispatch({ changes: { from: 0, insert: "c" } });
      await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(3));
    } finally {
      view.destroy();
    }
    const dispatch = vi.spyOn(view, "dispatch");
    finish([]);
    await settle();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("runs a block's current commands after it is edited", async () => {
    useProject.setState({
      project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false },
      settings: {} as never,
    });
    const show = vi.spyOn(ui, "showContextMenu").mockImplementation(() => {});
    const run = vi.spyOn(actions, "executeAction").mockResolvedValue(undefined as never);
    const view = new EditorView({
      doc: "```sh\nls\n```",
      parent: document.body,
      extensions: [
        iconAreaExtension,
        markdownCommandGutter({ doc: 1, path: "/p/README.md", language: "markdown", uiMode: null, readOnly: false }),
      ],
    });
    const button = () => view.dom.querySelector<HTMLButtonElement>('button[aria-label="Run in Terminal"]');
    try {
      await vi.waitFor(() => expect(button()).not.toBeNull());
      view.dispatch({ changes: { from: 6, to: 8, insert: "pwd" } });
      await new Promise((r) => setTimeout(r, 400));
      button()!.click();
      await vi.waitFor(() => expect(show).toHaveBeenCalled());
      const [item] = show.mock.calls[0]![1];
      (item as { run: () => void }).run();
      expect(run).toHaveBeenCalledWith("terminal.runLines", { lines: ["pwd"], cwd: "/p" });
    } finally {
      view.destroy();
    }
  });
});
