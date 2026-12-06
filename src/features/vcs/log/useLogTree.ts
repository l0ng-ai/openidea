import { useEffect, useMemo, useState } from "react";
import { buildLogTree, type BranchTreeNode, type LogTreeInput } from "./branchTree";

const EMPTY: BranchTreeNode[] = [];
// Most repositories can render immediately. Large ref sets must not occupy the WebView thread.
const WORKER_THRESHOLD = 4_096;

export function useLogTree(input: LogTreeInput) {
  const large =
    input.repositories.reduce((count, r) => count + r.tags.length + r.branches.length, 0) >= WORKER_THRESHOLD;
  const smallTree = useMemo(() => (large ? null : buildLogTree(input)), [input, large]);
  const [loaded, setLoaded] = useState<{ input: LogTreeInput; tree: BranchTreeNode[] }>();
  if (!large && loaded) setLoaded(undefined);
  useEffect(() => {
    if (!large) return;
    const fallback = () => setLoaded({ input, tree: buildLogTree(input) });
    let worker: Worker | undefined;
    try {
      worker = new Worker(new URL("./branchTree.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<BranchTreeNode[]>) => {
        worker?.terminate();
        setLoaded({ input, tree: e.data });
      };
      worker.onerror = () => {
        worker?.terminate();
        fallback();
      };
      worker.postMessage(input);
    } catch {
      worker?.terminate();
      fallback();
    }
    return () => {
      if (!worker) return;
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    };
  }, [input, large]);
  return smallTree ?? (loaded?.input === input ? loaded.tree : EMPTY);
}
