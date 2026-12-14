import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { foldable, syntaxTree } from "@codemirror/language";
import { textprotoSupport } from "./textproto";

const DOC = `# proto-file: example/pets.proto
owner: "Jane Smith"
pet {
  kind: DOG
  name: 'Fluffy'
  tail_wagginess: 0.65
  [ext.tag]: true
}
tags: ["one", two, 3]
`;

function tokens(doc: string): [string, string][] {
  const state = EditorState.create({ doc, extensions: [textprotoSupport()] });
  const out: [string, string][] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.from === node.to) return;
      out.push([state.sliceDoc(node.from, node.to), node.type.name]);
    },
  });
  return out;
}

describe("Protobuf text format", () => {
  it("tells field names from values", () => {
    const seen = new Map(tokens(DOC));
    expect(seen.get("# proto-file: example/pets.proto")).toBe("comment");
    expect(seen.get("owner")).toBe("propertyName");
    expect(seen.get('"Jane Smith"')).toBe("string");
    expect(seen.get("kind")).toBe("propertyName");
    expect(seen.get("DOG")).toBe("variableName.special");
    expect(seen.get("0.65")).toBe("number");
    expect(seen.get("[ext.tag]")).toBe("propertyName");
    expect(seen.get("true")).toBe("atom");
    expect(seen.get("two")).toBe("variableName.special");
    expect(seen.get("3")).toBe("number");
  });

  it("folds a message to its closing brace", () => {
    const state = EditorState.create({ doc: DOC, extensions: [textprotoSupport()] });
    const pet = state.doc.line(3);
    expect(foldable(state, pet.from, pet.to)).toEqual({ from: pet.to, to: state.doc.line(8).from });
    // A brace inside a string or a comment doesn't close the message.
    const quoted = EditorState.create({ doc: 'a {\n  b: "}"  # }\n}\n', extensions: [textprotoSupport()] });
    const first = quoted.doc.line(1);
    expect(foldable(quoted, first.from, first.to)).toEqual({ from: first.to, to: quoted.doc.line(3).from });
    expect(foldable(state, state.doc.line(2).from, state.doc.line(2).to)).toBeNull();
  });
});
