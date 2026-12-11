import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Tree } from "../src/ui/Tree";

interface Node {
  key: string;
  label: string;
  children?: Node[];
}
const rowCount = new URLSearchParams(location.search).has("large") ? 6000 : 160;
const longLabel = `z_${"long_file_name_".repeat(16)}.ts`;
const initial: Node[] = [
  { key: "src", label: "src", children: [{ key: "child", label: "child.ts" }] },
  ...Array.from({ length: rowCount }, (_, i) => ({ key: `file-${i}`, label: `file_${i}.ts` })),
  { key: "wide", label: longLabel },
];
const shorten = (nodes: Node[]): Node[] =>
  nodes.map((node) => ({
    ...node,
    label: node.key === "wide" ? "short.ts" : node.label,
    children: node.children ? shorten(node.children) : undefined,
  }));
const getKey = (node: Node) => node.key;
const getLabel = (node: Node) => node.label;
const getChildren = (node: Node) => node.children;
const isExpandable = (node: Node) => !!node.children;

function Fixture() {
  const [roots, setRoots] = useState(initial);
  const [width, setWidth] = useState(240);
  const [font, setFont] = useState(14);
  const [indent, setIndent] = useState(16);
  const [hidden, setHidden] = useState(false);
  const [horizontal, setHorizontal] = useState(true);
  return (
    <>
      <style>{`* { box-sizing: border-box; } body { font-family: monospace; } button { margin: 4px; }`}</style>
      <button onClick={() => setRoots((nodes) => nodes.filter((node) => node.key !== "wide"))}>Delete widest</button>
      <button onClick={() => setRoots(shorten)}>Shorten same key</button>
      <button onClick={() => setRoots([])}>Empty list</button>
      <button onClick={() => setRoots(Array.from({ length: 30 }, (_, i) => ({ key: `g${i}`, label: `g${i}.ts` })))}>
        Refill list
      </button>
      <button
        onClick={() => setRoots((nodes) => [...nodes, { key: `g${nodes.length}`, label: `g${nodes.length}.ts` }])}
      >
        Grow one
      </button>
      <button onClick={() => setRoots((nodes) => [{ key: "folder", label: "folder", children: nodes }])}>
        Nest rows
      </button>
      <button onClick={() => setWidth((value) => (value === 240 ? 2400 : 240))}>Resize panel</button>
      <button onClick={() => setFont((value) => (value === 14 ? 20 : 14))}>Change font</button>
      <button onClick={() => setIndent((value) => (value === 16 ? 40 : 16))}>Change indent</button>
      <button onClick={() => setHorizontal((value) => !value)}>Toggle horizontal</button>
      <button onClick={() => setHidden((value) => !value)}>Toggle visibility</button>
      <div
        hidden={hidden}
        style={{ width, height: new URLSearchParams(location.search).has("short") ? 220 : 300, fontSize: font }}
      >
        <Tree
          aria-label="Width fixture"
          roots={roots}
          getKey={getKey}
          getLabel={getLabel}
          getChildren={getChildren}
          isExpandable={isExpandable}
          defaultExpanded={["folder"]}
          horizontalScroll={horizontal}
          overlayHorizontalScrollbar={new URLSearchParams(location.search).has("overlay")}
          indent={indent}
          speedSearchMode="filter"
          empty={new URLSearchParams(location.search).has("empty") ? <span>Nothing</span> : undefined}
        />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
