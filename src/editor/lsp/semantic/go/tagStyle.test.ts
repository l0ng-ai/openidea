import "./index";
import { describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { IdentifierCase } from "@/editor/core/model/identifierCase";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { useLspPopup } from "../../popupStore";
import { languageSemantics } from "../index";
import { tagStyleChanges } from "./tagStyle";

const support = await loadSupport(findLanguageDescription("Go", "demo.go")!);

/** A state for `source`, its caret at `|`. */
function stateOf(source: string, extensions: readonly unknown[] = []) {
  const caret = source.indexOf("|");
  const state = EditorState.create({
    doc: source.replace("|", ""),
    selection: { anchor: caret },
    extensions: [support!, ...(extensions as [])],
  });
  return completedSyntaxState(state);
}

/** The source with the tags at `|` in `style`, or null when it isn't offered. */
function changed(source: string, style: IdentifierCase): string | null {
  const state = stateOf(source);
  const changes = tagStyleChanges(state, state.selection.main.head, style);
  return changes && state.update({ changes }).state.doc.toString();
}

const struct = (...fields: string[]) => `package a\n\ntype T struct {\n${fields.map((f) => `\t${f}\n`).join("")}}\n`;

function labels(view: EditorView) {
  return languageSemantics("go")!.intentions!(view).map((i) => i.label);
}

describe("Go Change field name style in tags", () => {
  it("rewrites the names of every field of the struct under the key at the caret", () => {
    const source = struct(
      'UserID int `json:"user|_id,omitempty" db:"user_id"`',
      'First string `db:"f" json:"first_name"`',
    );
    const result = (id: string, first: string) =>
      struct(`UserID int \`json:"${id},omitempty" db:"user_id"\``, `First string \`db:"f" json:"${first}"\``);
    expect(changed(source, "camel")).toBe(result("userId", "firstName"));
    expect(changed(source, "pascal")).toBe(result("UserId", "FirstName"));
    expect(changed(source, "kebab")).toBe(result("user-id", "first-name"));
    expect(changed(source, "snake")).toBeNull();
  });

  it("is offered from the start of the key to the closing quote", () => {
    for (const tag of ['`|json:"a_b" db:"c"`', '`js|on:"a_b" db:"c"`', '`json:"a_b"| db:"c"`'])
      expect(changed(struct(`A int ${tag}`), "camel")).toBe(struct('A int `json:"aB" db:"c"`'));
    for (const field of ['|A int `json:"a_b"`', 'A int `json:"a_b"  | db:"c"`', 'A int `json:"a_b"` // |x'])
      expect(changed(struct(field), "camel")).toBeNull();
  });

  it("leaves other keys, ignored fields, options, paths and prefixed names alone", () => {
    expect(changed(struct('A int `validate:"requi|red"`'), "pascal")).toBeNull();
    expect(changed(struct('A int `json:"|-"`', 'B int `json:",omitempty"`'), "pascal")).toBeNull();
    expect(changed(struct('A int `xml:"a_b>c|_d"`', 'B int `xml:"b_c,attr"`'), "camel")).toBe(
      struct('A int `xml:"a_b>c_d"`', 'B int `xml:"bC,attr"`'),
    );
    expect(changed(struct('A int `json:"@at_time"`', 'ID int `bson:"_id" json:"i|_d"`'), "camel")).toBe(
      struct('A int `json:"@at_time"`', 'ID int `bson:"_id" json:"iD"`'),
    );
    expect(changed(struct('ID int `bson:"_|id"`', 'At int `bson:"_created_at"`'), "camel")).toBe(
      struct('ID int `bson:"_id"`', 'At int `bson:"_createdAt"`'),
    );
  });

  it("keeps to the struct of the caret", () => {
    const nested = (outer: string, inner: string) =>
      struct(`A struct {\n\t\tB int \`json:"${inner}"\`\n\t} \`json:"${outer}"\``);
    expect(changed(nested("a_|b", "c_d"), "camel")).toBe(nested("aB", "c_d"));
    expect(changed(nested("a_b", "c_|d"), "camel")).toBe(nested("a_b", "cD"));
  });

  it("reaches embedded, generic, function and map fields and several names on a line", () => {
    const fields = (name: (words: string) => string) =>
      struct(
        `*pkg.Base[int] \`json:"${name("the_base")}"\``,
        `X, Y atomic.Pointer[T] \`json:"${name("x_y")}"\``,
        `F func(a int) (b string, err error) \`json:"${name("on_done")}"\``,
        `M map[string][]*T \`json:"${name("by_name")}"\` // note`,
        `C <-chan [4]int \`json:"${name("the_chan")}"\``,
      );
    const camel = (s: string) => s.replace(/_(.)/g, (_, c: string) => c.toUpperCase());
    expect(changed(fields((s) => s).replace("x_y", "x|_y"), "camel")).toBe(fields(camel));
  });

  it("is not offered when two fields would get the same name", () => {
    expect(changed(struct('A int `json:"user_|id"`', 'B int `json:"userId"`'), "camel")).toBeNull();
    expect(changed(struct('A int `json:"na|me"`', "Name string"), "pascal")).toBeNull();
    // The names were the same before.
    expect(changed(struct('A int `xml:"a_|b,attr"`', 'B int `xml:"a_b"`'), "camel")).toBe(
      struct('A int `xml:"aB,attr"`', 'B int `xml:"aB"`'),
    );
  });

  it("compares with the names encoders give the other fields", () => {
    const camel = (...fields: string[]) => changed(struct(...fields), "camel");
    const user = 'A int `json:"user_|id"`';
    // Telling `Title` and `title` apart doesn't make up for the clash.
    expect(camel(user, 'B int `json:"userId"`', 'C int `json:"Title"`', "Title string")).toBeNull();
    expect(camel('A int `yaml:"Na|me"`', "Name string")).toBeNull();
    expect(camel('A int `json:"Na|me"`', "Name string")).toBe(struct('A int `json:"name"`', "Name string"));
    // Unexported fields and the text of an element have no name of their own.
    expect(camel('URL int `json:"U|RL"`', "url int")).toBe(struct('URL int `json:"url"`', "url int"));
    const xml = (name: string) => struct(`A int \`xml:"${name},attr"\``, 'Value string `xml:",chardata"`');
    expect(changed(xml("va|lue"), "pascal")).toBe(xml("Value"));
    expect(changed(struct('A int `json:"na|me"`', 'Name string `json:",omitempty"`'), "pascal")).toBeNull();
  });

  it("is not offered when some fields of the struct would be left behind", () => {
    const user = 'A int `json:"user_|id"`';
    expect(changed(struct(user, 'B int `json:"first_name"', 'C int `json:"last_name"`', "D int"), "camel")).toBeNull();
    expect(changed(struct(user, 'B int "json:\\"first_name\\""'), "camel")).toBeNull();
    expect(changed(struct("X struct {", user, 'B int `json:"outer_name"`'), "camel")).toBeNull();
  });

  it("is offered on the first of two pairs with one key, the one Go reads", () => {
    expect(changed(struct('A int `json:"user_id" json:"x|_y"`'), "camel")).toBeNull();
    expect(changed(struct('A int `json:"user|_id" json:"x_y"`'), "camel")).toBe(
      struct('A int `json:"userId" json:"x_y"`'),
    );
  });

  it("is not offered in malformed tags, unfinished structs and strings that aren't tags", () => {
    expect(changed(struct('A int `json: "a_|b"`'), "camel")).toBeNull();
    expect(changed('package a\n\ntype T struct {\n\tA int `json:"a_|b"`\n', "camel")).toBeNull();
    expect(changed('package a\n\nvar s = `json:"a_|b"`\n', "camel")).toBeNull();
  });

  it("lists the styles that change something and applies the chosen one as one undo step", () => {
    const source = struct('UserID int `json:"user_|id"`', 'Name string `json:"name"`');
    const view = new EditorView({ state: stateOf(source, [history()]), parent: document.body });
    const [intention] = languageSemantics("go")!.intentions!(view);
    expect(intention!.label).toBe("Change field name style in tags");
    void intention!.run();
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "list") throw new Error("no popup");
    expect(popup.items.map((i) => [i.label, i.detail])).toEqual([
      ["camelCase", "userId"],
      ["PascalCase", "UserId"],
      ["kebab-case", "user-id"],
    ]);
    void popup.items[0]!.run();
    expect(view.state.doc.toString()).toBe(struct('UserID int `json:"userId"`', 'Name string `json:"name"`'));
    // Typing right after it is a step of its own.
    const { head } = view.state.selection.main;
    view.dispatch({ changes: { from: head, insert: "s" }, userEvent: "input.type" });
    undo(view);
    expect(view.state.doc.toString()).toContain('json:"userId"');
    undo(view);
    expect(view.state.doc.toString()).toBe(source.replace("|", ""));
    view.destroy();
  });

  it("rewrites the names as they are when a style is chosen", () => {
    const view = new EditorView({ state: stateOf(struct('A int `json:"user_|id"`')), parent: document.body });
    void languageSemantics("go")!.intentions!(view)[0]!.run();
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "list") throw new Error("no popup");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "package a\n" } });
    void popup.items[0]!.run();
    expect(view.state.doc.toString()).toBe("package a\n");
    view.destroy();
  });

  it("is not offered in a read-only editor or with a selection", () => {
    const source = struct('A int `json:"a_|b"`');
    const readOnly = new EditorView({ state: stateOf(source, [EditorState.readOnly.of(true)]) });
    expect(labels(readOnly)).toEqual([]);
    readOnly.destroy();
    const view = new EditorView({ state: stateOf(source) });
    expect(labels(view)).toHaveLength(1);
    const { head } = view.state.selection.main;
    view.dispatch({ selection: { anchor: head - 1, head } });
    expect(labels(view)).toEqual([]);
    view.destroy();
  });
});
