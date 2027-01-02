/**
 * Xcode tests (`xcodebuild test`): per-test results come from the run's result bundle, read with
 * `xcrun xcresulttool get test-results tests` once the process exits. XCTest and Swift Testing
 * results share one schema there.
 */
import type { Comparison } from "./comparison";
import { xctestEquality } from "./swiftComparison";
import type { TestEvent } from "./types";

interface XcresultNode {
  name?: string;
  nodeType?: string;
  nodeIdentifier?: string;
  /** `test://com.apple.xcode/<Project>/<Target>/<Suite>/<Test>`: the path after the project is the `-only-testing` identifier. */
  nodeIdentifierURL?: string;
  result?: string;
  durationInSeconds?: number;
  sourceLocation?: { filePath?: string; lineNumber?: number };
  children?: XcresultNode[];
}

/** The result bundle path xcodebuild prints at the end of a run, on the line after this one. */
const BUNDLE_HEADER = "Test session results, code coverage, and logs:";

/** Collects the result bundle path from the console output of one run. */
export class XcodeReports {
  private header = false;
  bundle: string | null = null;

  feed(line: string) {
    const text = line.trim();
    if (this.header && text.endsWith(".xcresult")) this.bundle = text;
    this.header = text === BUNDLE_HEADER;
  }
}

/** Test tree path of a test case: its `-only-testing` identifier, split at `/`. */
function testPath(node: XcresultNode, target: string): string[] {
  const url = /^test:\/\/[^/]+\/[^/]+\/(.+)$/.exec(node.nodeIdentifierURL ?? "")?.[1];
  if (url) return url.split("/").map(decodeURIComponent);
  return [target, ...(node.nodeIdentifier ?? node.name ?? "").split("/")];
}

export function xcresultEvents(json: string): TestEvent[] {
  const report = JSON.parse(json) as { testNodes?: XcresultNode[] };
  if (!Array.isArray(report.testNodes)) throw new Error("Invalid xcresulttool report");
  const events: TestEvent[] = [];
  const visit = (node: XcresultNode, target: string) => {
    if (node.nodeType !== "Test Case") {
      const inner = /test bundle$/i.test(node.nodeType ?? "") ? (node.name ?? target) : target;
      for (const child of node.children ?? []) visit(child, inner);
      return;
    }
    const path = testPath(node, target);
    const status =
      node.result === "Passed" || node.result === "Expected Failure"
        ? "passed"
        : node.result === "Skipped"
          ? "skipped"
          : "failed";
    const durationMs = node.durationInSeconds === undefined ? undefined : node.durationInSeconds * 1000;
    const details = (node.children ?? []).filter((detail) => /Message$/.test(detail.nodeType ?? ""));
    let comparison: Comparison | null | undefined;
    if (status === "failed") for (const { name } of details) comparison ??= xctestEquality(name ?? "")?.comparison;
    events.push({ type: "result", path, status, durationMs, ...(comparison ? { comparison } : {}) });
    for (const detail of details) {
      for (const line of (detail.name ?? "").split("\n")) events.push({ type: "output", path, line });
      const at = detail.sourceLocation;
      if (at?.filePath)
        events.push({ type: "location", path, location: { path: at.filePath, line: at.lineNumber, resolve: "path" } });
    }
  };
  for (const node of report.testNodes) visit(node, "");
  return events;
}

/** `-only-testing:` arguments selecting the tests (or suites, targets) at `paths`. */
export function xcodeOnlyTesting(paths: string[][]): string[] {
  return [...new Set(paths.filter((p) => p.length).map((p) => `-only-testing:${p.join("/")}`))];
}
