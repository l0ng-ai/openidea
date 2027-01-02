import { useState } from "react";
import { monoFontFamily } from "@/platform/fonts";
import { useTx } from "@/platform/i18n";
import { Icon, List, T, type IconName } from "@/ui";
import { SearchLabel, Toggle } from "../../components/Form";
import { useSearchQuery, useSetting } from "../../components/context";
import { labelMatches, queryTerms } from "../../model/pages";
import styles from "./InlayHintsPanel.module.css";

interface Example {
  id: string;
  label: string;
  language: string;
  file: string;
  parts: readonly (string | { annotation: string } | { icon: IconName })[];
}

const EXAMPLES = [
  {
    id: "types",
    label: "Types",
    language: "rust",
    file: "total.rs",
    parts: ["fn checkout() {\n    let total", { annotation: ": f64" }, ' = 42.0 * 1.05;\n    println!("{total}");\n}'],
  },
  {
    id: "jsTsTypes",
    label: "JavaScript and TypeScript types",
    language: "typescript",
    file: "total.ts",
    parts: ["const total", { annotation: ": number" }, " = 42 * 1.05;\nconsole.log(total);"],
  },
  {
    id: "parameters",
    label: "Parameter names",
    language: "rust",
    file: "layout.rs",
    parts: ["fn layout() {\n    resize(", { annotation: "width:" }, "640, ", { annotation: "height:" }, "480);\n}"],
  },
  {
    id: "closingLabels",
    label: "Closing labels",
    language: "dart",
    file: "home.dart",
    parts: [
      "Widget build(BuildContext context) {\n  return Center(\n    child: Text('Hi'),\n  );",
      { annotation: "// Center" },
      "\n}",
    ],
  },
  {
    id: "urlPaths",
    label: "URL paths",
    language: "java",
    file: "OrderController.java",
    parts: ["@GetMapping(", { icon: "web" }, '"/orders")\npublic List<Order> orders() {\n    return service.all();\n}'],
  },
  {
    id: "other",
    label: "Other hints (chaining, closing labels…)",
    language: "go",
    file: "retry.go",
    parts: ["package retry\n\nconst delay = 5 * 60", { annotation: "= 300" }],
  },
] as const satisfies readonly Example[];

export const inlayHintLabels = EXAMPLES.map((example) => example.label);

export function InlayHintsPanel() {
  const t = useTx();
  const query = useSearchQuery();
  const [selection, setSelection] = useState({ query: "", index: 0 });
  const terms = queryTerms(query);
  const match = terms.length
    ? EXAMPLES.findIndex((example) => terms.every((term) => labelMatches(example.label, term)))
    : -1;
  const index = match >= 0 && selection.query !== query ? match : selection.index;
  const example = EXAMPLES[index]!;
  const [enabled] = useSetting<boolean>("editor.inlayHints");
  const [shown, setShown] = useSetting<boolean>(`editor.inlay.${example.id}`);
  const [types] = useSetting<boolean>("editor.inlay.types");
  const [disabledLanguages] = useSetting<string[]>("editor.inlay.disabledLanguages");
  const [family] = useSetting<string>("editor.fontFamily");
  const [fallback] = useSetting<string>("editor.fallbackFont");
  const [size] = useSetting<number>("editor.fontSize");
  const [lineHeight] = useSetting<number>("editor.lineHeight");
  // JavaScript and TypeScript types are type hints: the Types switch has to be on too.
  const showHint =
    enabled && shown && (example.id !== "jsTsTypes" || types) && !disabledLanguages.includes(example.language);

  return (
    <div className={styles.split}>
      <List
        className={styles.categories}
        aria-label={t("Inlay hint categories")}
        items={EXAMPLES}
        getKey={(item) => item.id}
        activeIndex={index}
        onActiveChange={(index) => setSelection({ query, index })}
        renderItem={(item) => (
          <span className={styles.category} title={t(item.label)}>
            <SearchLabel text={item.label} />
          </span>
        )}
      />
      <div className={styles.details}>
        <Toggle label={example.label} checked={shown} onChange={setShown} disabled={!enabled} />
        <section className={styles.preview} aria-label={t("Inlay hint preview")}>
          <header className={styles.previewHeader}>
            <T>Preview</T>
            <span>{example.file}</span>
          </header>
          <pre
            className={styles.code}
            style={{
              fontFamily: monoFontFamily(family, fallback, "var(--font-mono)"),
              fontSize: size,
              lineHeight: `${lineHeight}px`,
            }}
          >
            <code>
              {example.parts.map((part, i) =>
                typeof part === "string"
                  ? part
                  : showHint &&
                    ("icon" in part ? (
                      <Icon className={styles.icon} name={part.icon} size={14} key="icon" />
                    ) : (
                      // oxlint-disable-next-line react/no-array-index-key -- annotations can repeat; position is the identity
                      <span className={styles.hint} key={i}>
                        {part.annotation}
                      </span>
                    )),
              )}
            </code>
          </pre>
        </section>
      </div>
    </div>
  );
}
