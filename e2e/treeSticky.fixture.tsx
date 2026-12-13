import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Tree, type TreeHandle } from "../src/ui/Tree";
import { setTreeStickyScroll } from "../src/ui/treeStickyScroll";

interface Node {
  key: string;
  label: string;
  children?: Node[];
}

const params = new URLSearchParams(location.search);
const maxRows = Number(params.get("max") ?? 5);
setTreeStickyScroll({ enabled: true, maxRows });

const folder = (key: string, children: Node[]): Node => ({ key, label: key, children });
const files = (prefix: string, suffix: string) =>
  Array.from({ length: 40 }, (_, index) => ({ key: `${prefix}${index}`, label: `${prefix}${index}${suffix}` }));
/**
 * `?deep`: one folder chain deeper than the stack holds, d0 > d1 > ... > d9 > f0..f39.
 */
function deepChain(): Node {
  let chain = folder("d9", files("f", ""));
  for (let depth = 8; depth >= 0; depth--) {
    chain = folder(`d${depth}`, [chain]);
  }
  return chain;
}
const deep = params.has("deep");
const roots: Node[] = deep
  ? [deepChain()]
  : [
      folder("project", [
        folder("src", [folder("main", [folder("java", [folder("pkg", files("File", ".java"))])])]),
        folder("test", files("t", "")),
      ]),
      { key: "wide", label: `z_${"long_file_name_".repeat(16)}` },
    ];
const expanded = deep
  ? Array.from({ length: 10 }, (_, depth) => `d${depth}`)
  : ["project", "src", "main", "java", "pkg", "test"];
const getKey = (node: Node) => node.key;
const getLabel = (node: Node) => node.label;
const getChildren = (node: Node) => node.children;
const isExpandable = (node: Node) => !!node.children;

function Fixture() {
  const [hidden, setHidden] = useState(false);
  const [menu, setMenu] = useState("");
  const handle = useRef<TreeHandle>(null);
  return (
    <>
      <style>{`* { box-sizing: border-box; } body { font-family: monospace; } button { margin: 4px; }`}</style>
      <button onClick={() => setHidden((value) => !value)}>Toggle visibility</button>
      <button onClick={() => setTreeStickyScroll({ enabled: false, maxRows })}>Disable sticky</button>
      {/* The Project view scrolls the row of an inline rename or new file in, as here. */}
      <button onClick={() => handle.current?.scrollIntoView(menu)}>Scroll menu row into view</button>
      <button onClick={() => handle.current?.reveal(menu)}>Reveal menu row</button>
      <output data-testid="menu">{menu}</output>
      <div hidden={hidden} style={{ width: 240, height: 300 }}>
        <Tree
          stickyScroll
          horizontalScroll
          aria-label="Sticky fixture"
          handleRef={handle}
          roots={roots}
          getKey={getKey}
          getLabel={getLabel}
          getChildren={getChildren}
          isExpandable={isExpandable}
          defaultExpanded={expanded}
          speedSearchMode="filter"
          onContextMenu={(node) => setMenu(node?.key ?? "")}
        />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
