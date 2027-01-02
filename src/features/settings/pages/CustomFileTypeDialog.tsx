/** New / Edit File Type: name, file name patterns, comment delimiters and keyword groups of a custom file type. */
import { useId, useState } from "react";
import { KEYWORD_GROUPS, type CustomFileType } from "@/platform/customFileTypes";
import { t, tx } from "@/platform/i18n";
import { Checkbox, Dialog, Input, SegmentedControl, T } from "@/ui";
import { FormGroup, GlobListEditor, Row } from "../components/Form";
import styles from "./CustomFileTypeDialog.module.css";

const lines = (text: string) => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  ),
];

export function CustomFileTypeDialog({
  initial,
  initialPatterns,
  isNew,
  takenNames,
  onClose,
  onSave,
}: {
  initial: CustomFileType;
  initialPatterns: string[];
  isNew: boolean;
  /** Names of the other file types. */
  takenNames: readonly string[];
  onClose: () => void;
  onSave: (type: CustomFileType, patterns: string[]) => void;
}) {
  const id = useId();
  const [type, setType] = useState(initial);
  const [patterns, setPatterns] = useState(initialPatterns);
  const [group, setGroup] = useState(0);
  const [keywords, setKeywords] = useState(() => initial.keywords.map((words) => words.join("\n")));
  const patch = (change: Partial<CustomFileType>) => setType((current) => ({ ...current, ...change }));

  const name = type.name.trim();
  const start = type.blockCommentStart.trim();
  const end = type.blockCommentEnd.trim();
  const taken = takenNames.some((other) => other.toLowerCase() === name.toLowerCase());
  const problem = taken
    ? "A file type with this name already exists."
    : !start !== !end
      ? "Block comments need both a start and an end."
      : null;

  const save = () =>
    onSave(
      {
        name,
        lineComment: type.lineComment.trim(),
        blockCommentStart: start,
        blockCommentEnd: end,
        keywords: keywords.map(lines),
        ignoreCase: type.ignoreCase,
      },
      patterns,
    );

  return (
    <Dialog
      open
      title={isNew ? "New File Type" : "Edit File Type"}
      onClose={onClose}
      width={520}
      buttons={[
        { label: "OK", role: "default", disabled: !name || !!problem, onClick: save },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <FormGroup>
          <Row label="Name" htmlFor={`${id}-name`}>
            <Input
              id={`${id}-name`}
              data-autofocus
              value={type.name}
              invalid={taken}
              aria-describedby={problem ? `${id}-problem` : undefined}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </Row>
          <Row label="Line comment" htmlFor={`${id}-line`}>
            <Input
              id={`${id}-line`}
              mono
              className={styles.delimiter}
              value={type.lineComment}
              onChange={(e) => patch({ lineComment: e.target.value })}
            />
          </Row>
          <Row label="Block comment">
            <div className={styles.block}>
              <Input
                mono
                className={styles.delimiter}
                aria-label="Block comment start"
                placeholder="start"
                value={type.blockCommentStart}
                invalid={!start && !!end}
                onChange={(e) => patch({ blockCommentStart: e.target.value })}
              />
              <Input
                mono
                className={styles.delimiter}
                aria-label="Block comment end"
                placeholder="end"
                value={type.blockCommentEnd}
                invalid={!!start && !end}
                onChange={(e) => patch({ blockCommentEnd: e.target.value })}
              />
            </div>
          </Row>
          <Row label="File name patterns" stacked hint="* matches any characters, ? one (e.g. *.foo, Jenkinsfile).">
            <GlobListEditor
              className={styles.patterns}
              value={patterns}
              onChange={setPatterns}
              placeholder="*.ext"
              aria-label="File name patterns"
            />
          </Row>
          <Row label="Keywords" stacked hint="One per line. Each group has its own color.">
            <div className={styles.keywords}>
              <SegmentedControl
                aria-label="Keyword group"
                value={String(group)}
                options={Array.from({ length: KEYWORD_GROUPS }, (_, i) => ({ value: String(i), label: String(i + 1) }))}
                onChange={(value) => setGroup(Number(value))}
              />
              <textarea
                className={styles.words}
                rows={6}
                spellCheck={false}
                aria-label={tx`Keywords of group ${group + 1}`}
                value={keywords[group]}
                onChange={(e) => setKeywords(keywords.map((words, i) => (i === group ? e.target.value : words)))}
              />
            </div>
          </Row>
          <Checkbox label="Ignore case" checked={type.ignoreCase} onChange={(ignoreCase) => patch({ ignoreCase })} />
        </FormGroup>
        {problem && (
          <div id={`${id}-problem`} className={styles.problem} role="alert">
            <T>{problem}</T>
          </div>
        )}
      </div>
    </Dialog>
  );
}
