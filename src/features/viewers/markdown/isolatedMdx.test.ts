import { afterEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { answerIsolatedMdx, type MdxReply } from "./isolatedMdx";

const compiler = vi.hoisted(() => ({ createDefaultMdxFs: vi.fn(), resolveAndBundleMdx: vi.fn() }));
vi.mock("./mdxCompiler", () => compiler);

const original = useProject.getState().project;
const filePath = "/workspace/docs.mdx";

afterEach(() => {
  useProject.setState({ project: original });
  vi.clearAllMocks();
});

it("compiles the editor's current MDX document under the workspace roots and sends it in bounded chunks", async () => {
  useProject.setState({ project: { root: "/workspace", trusted: true } as typeof original });
  const sourceText = "# Current editor buffer";
  const fs = { allowedRoots: ["/workspace"] };
  const bundle = {
    entryId: filePath,
    dependencyCount: 0,
    frontmatter: {},
    modules: { [filePath]: { kind: "factory", cjsCode: "x".repeat(1024 * 1024), deps: {} } },
  };
  compiler.createDefaultMdxFs.mockReturnValue(fs);
  compiler.resolveAndBundleMdx.mockResolvedValue(bundle);
  const chunks: MdxReply[] = [];

  await answerIsolatedMdx(
    { kind: "bundle" },
    filePath,
    () => sourceText,
    () => true,
    async (part) => {
      chunks.push(part);
    },
  );

  expect(compiler.createDefaultMdxFs).toHaveBeenCalledExactlyOnceWith(["/workspace"]);
  expect(compiler.resolveAndBundleMdx).toHaveBeenCalledExactlyOnceWith({ entryPath: filePath, sourceText, fs });
  expect(chunks.map(({ done }) => done)).toEqual([false, true]);
  expect(chunks[0]?.chunk).toHaveLength(1024 * 1024);
  expect(JSON.parse(chunks.map(({ chunk }) => chunk).join(""))).toEqual({ result: bundle });
});

it.each([
  [false, true],
  [true, false],
])("does not read from an inactive or untrusted MDX preview (trusted=%s, visible=%s)", async (trusted, visible) => {
  useProject.setState({ project: { root: "/workspace", trusted } as typeof original });
  const source = vi.fn(() => "# Markdown");
  const reply = vi.fn(async () => {});
  await answerIsolatedMdx({ kind: "bundle" }, filePath, source, () => visible, reply);

  expect(source).not.toHaveBeenCalled();
  expect(compiler.createDefaultMdxFs).not.toHaveBeenCalled();
  expect(compiler.resolveAndBundleMdx).not.toHaveBeenCalled();
  expect(reply).not.toHaveBeenCalled();
});
