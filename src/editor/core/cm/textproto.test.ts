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

  it("reads the fields of a message inside a list as fields", () => {
    for (const doc of [
      'items: [{ name: "x", kind: DOG }, { tags: [two] size: 3 }]\nowner: ME',
      'items [{ name: "x", kind: DOG }, { tags: [two] size: 3 }]\nowner: ME',
      'items: [< name: "x", kind: DOG >, < tags: [two] size: 3 >]\nowner: ME',
      'items: [\n  # first\n  {\n    name: "x"\n    kind: DOG\n  },\n  { tags: [two] size: 3 }\n]\nowner: ME',
    ]) {
      const seen = new Map(tokens(doc));
      for (const name of ["items", "name", "kind", "tags", "size", "owner"]) {
        expect(seen.get(name), `${name} in ${doc}`).toBe("propertyName");
      }
      for (const value of ["DOG", "two", "ME"]) {
        expect(seen.get(value), `${value} in ${doc}`).toBe("variableName.special");
      }
      expect(seen.get('"x"')).toBe("string");
      expect(seen.get("3")).toBe("number");
    }
  });

  it("reads a number after a detached minus sign", () => {
    const seen = new Map(tokens("low: - 5\nhigh: [- 7, 8]\nkind: DOG"));
    for (const number of ["5", "7", "8"]) expect(seen.get(number)).toBe("number");
    expect(seen.get("kind")).toBe("propertyName");
  });

  it("reads the f suffix of a zero as part of the number", () => {
    const seen = new Map(tokens("low: 0f [ext.x]: 010 high: 0.5f"));
    for (const number of ["0f", "010", "0.5f"]) expect(seen.get(number)).toBe("number");
    expect(seen.get("[ext.x]")).toBe("propertyName");
  });

  it("tells extension names from lists", () => {
    const seen = new Map(tokens("items: [{ [ext.tag]: true [ext.list] [{ a: B }] }]\nkind: DOG [ext.last]: 1"));
    for (const name of ["[ext.tag]", "[ext.list]", "a", "[ext.last]"]) expect(seen.get(name)).toBe("propertyName");
    expect(seen.get("B")).toBe("variableName.special");
  });

  it("recovers after a list that isn't closed yet", () => {
    const seen = new Map(tokens("pet { tags: [one }\nowner: ME\nsize: 1 ]\nkind: DOG"));
    for (const name of ["owner", "size", "kind"]) expect(seen.get(name)).toBe("propertyName");
    expect(seen.get("DOG")).toBe("variableName.special");
  });

  it("folds a line whose string has a # in it", () => {
    const fold = (doc: string) => {
      const state = EditorState.create({ doc, extensions: [textprotoSupport()] });
      const first = state.doc.line(1);
      return foldable(state, first.from, first.to);
    };
    for (const line of [`color: "#fff" tags: [`, `color: '#fff' tags: [`, `color: "\\"#" tags: [`]) {
      expect(fold(`${line}\n  "a"\n]\n`), line).toEqual({ from: line.length, to: line.length + 7 });
    }
    expect(fold(`a: "#" # tags: [\n  "a"\n]\n`)).toBeNull();
    expect(fold(`a: "[\n]\n`)).toBeNull();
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
