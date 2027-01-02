import { javaLanguage } from "@codemirror/lang-java";
import type { Text } from "@codemirror/state";

/** The component names of each record in `source`, by the `typeKey` of the record. */
export function javaRecordComponents(source: Text): Map<string, string[]> {
  const records = new Map<string, string[]>();
  javaLanguage.parser.parse(source.toString()).iterate({
    enter(node) {
      if (node.name !== "RecordDeclaration") return;
      const name = node.node.getChild("Definition");
      const header = node.node.getChild("RecordHeader");
      if (!name || !header) return;
      const line = source.lineAt(name.from);
      const components = header.getChildren("RecordComponent").flatMap((component) => {
        const definition = component.getChild("Definition");
        return definition ? [source.sliceString(definition.from, definition.to)] : [];
      });
      records.set(`${line.number - 1}:${name.from - line.from}`, components);
    },
  });
  return records;
}
