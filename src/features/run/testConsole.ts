import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { ConsoleModel, type TestDiff } from "./console";
import { nodeComparisons } from "./testing/comparison";
import { nodeStatus, type TestNode } from "./testing/results";

export function openTestDiff({ path, name, comparison }: TestDiff) {
  void executeAction("diff.compareTexts", {
    path: `${path.join("/")}.txt`,
    title: tx`Comparison Failure: ${name}`,
    left: { text: comparison.expected, label: comparison.labels?.expected ?? "Expected" },
    right: { text: comparison.actual, label: comparison.labels?.actual ?? "Actual" },
  });
}

/** Own output, then each child's. An imported file is the only copy, so keep every line. */
export function testConsole(nodes: readonly TestNode[], imported?: readonly string[]): ConsoleModel {
  const model = new ConsoleModel(imported ? { maxLines: Infinity } : {});
  function append(lines: readonly string[]) {
    if (lines.length) model.append({ kind: "stdout", text: lines.join("\n") + "\n" });
  }
  function visit(node: TestNode) {
    const { output, path, name } = node;
    let start = 0;
    if (!node.outputCleared && (output.length || node.comparison) && nodeStatus(node) === "failed") {
      for (const { after, comparison } of nodeComparisons(node)) {
        append(output.slice(start, after));
        model.showDiff({ path, name, comparison });
        start = after;
      }
    }
    append(start ? output.slice(start) : output);
    node.children.forEach(visit);
  }
  if (imported) append(imported);
  nodes.forEach(visit);
  return model;
}
