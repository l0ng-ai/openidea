/**
 * Editor › File Types › Recognized File Types: languages from
 * `languages/*.toml` with their file name patterns (the definition's plus the
 * user's) and hashbang patterns, stored in `files.fileTypes`. The backend
 * detects languages with them; open editors re-detect when they change.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Checkbox, Dialog, Icon, IconButton, Input, SplitGroup, SplitHandle, SplitPanel, T, fileIconName } from "@/ui";
import { commands, isTauri, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import {
  addPattern,
  effectivePatterns,
  removePattern,
  sampleFileName,
  setHashbangs,
  type CustomFileType,
  type FileTypeAssociations,
} from "@/platform/fileTypes";
import { GlobListEditor, Row } from "../components/Form";
import { useSetting } from "../components/context";
import styles from "./FileTypes.module.css";
import { tx } from "@/platform/i18n";

function useLanguages(): LanguageInfo[] {
  const [langs, setLangs] = useState<LanguageInfo[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    void commands
      .languages()
      .then((list) => live && setLangs([...list].sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return langs;
}

/** Applies an edited pattern list as additions / removals (a pattern moves between languages). */
export function applyPatternEdit(
  assoc: FileTypeAssociations,
  langs: readonly LanguageInfo[],
  lang: LanguageInfo,
  next: readonly string[],
): FileTypeAssociations {
  const before = effectivePatterns(lang, assoc).map((p) => p.pattern);
  let out = assoc;
  for (const p of before) if (!next.includes(p)) out = removePattern(out, lang, p);
  for (const p of next) if (!before.includes(p)) out = addPattern(out, langs, lang.id, p);
  return out;
}

function customLanguage(type: CustomFileType): LanguageInfo {
  return {
    id: type.id,
    name: type.name,
    extensions: [],
    filenames: [],
    uiMode: "Custom File Type",
    lineComment: type.lineComment,
    blockComment: type.blockComment,
    indent: null,
  } as LanguageInfo;
}

export function RecognizedFileTypes() {
  const desktop = isTauri();
  const container = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(true);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => setStacked(element.clientWidth < 530);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [desktop]);
  const langs = useLanguages();
  const builtinLanguages = useMemo(() => langs.filter((lang) => !lang.id.startsWith("custom-file-type-")), [langs]);
  const [assoc, setAssoc] = useSetting<FileTypeAssociations>("files.fileTypes");
  const [customTypes, setCustomTypes] = useSetting<CustomFileType[]>("files.customFileTypes");
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ type: CustomFileType; patterns: string[] } | null>(null);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? builtinLanguages.filter(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            effectivePatterns(l, assoc ?? {}).some((p) => p.pattern.toLowerCase().includes(q)),
        )
      : builtinLanguages;
  }, [builtinLanguages, filter, assoc]);
  // Keep the last explicit choice for when it becomes visible again.
  const q = filter.trim().toLowerCase();
  const shownCustom = (customTypes ?? []).filter(
    (type) =>
      !q ||
      type.name.toLowerCase().includes(q) ||
      effectivePatterns(customLanguage(type), assoc ?? {}).some((pattern) => pattern.pattern.toLowerCase().includes(q)),
  );
  const selectedCustom = shownCustom.find((type) => type.id === selectedId) ?? null;
  const selected = selectedCustom ? null : (shown.find((l) => l.id === selectedId) ?? shown[0] ?? null);
  if (!desktop) return null;
  const current = assoc ?? {};
  const hashbangs = selected ? (current[selected.id]?.hashbangs ?? []) : [];
  const custom = selectedCustom;
  const activePatterns = custom
    ? effectivePatterns(customLanguage(custom), current).map((p) => p.pattern)
    : selected
      ? effectivePatterns(selected, current).map((p) => p.pattern)
      : [];
  const allLanguages = [...builtinLanguages, ...(customTypes ?? []).map(customLanguage)];
  const openCustomEditor = (type?: CustomFileType) => {
    if (type) {
      setDraft({
        type: structuredClone(type),
        patterns: effectivePatterns(customLanguage(type), current).map((p) => p.pattern),
      });
      return;
    }
    const id = `custom-file-type-${crypto.randomUUID()}`;
    setDraft({
      type: {
        id,
        name: "Custom File Type",
        keywords: [[], [], [], []],
        ignoreCase: false,
        lineComment: null,
        blockComment: null,
      },
      patterns: [],
    });
  };
  const updateDraft = (patch: Partial<CustomFileType>) => {
    setDraft((value) => (value ? { ...value, type: { ...value.type, ...patch } } : value));
  };
  const saveCustom = () => {
    if (!draft || !draft.type.name.trim()) return;
    const exists = (customTypes ?? []).some((type) => type.id === draft.type.id);
    setCustomTypes(
      exists
        ? (customTypes ?? []).map((type) => (type.id === draft.type.id ? draft.type : type))
        : [...(customTypes ?? []), draft.type],
    );
    setAssoc(applyPatternEdit(current, allLanguages, customLanguage(draft.type), draft.patterns));
    setSelectedId(draft.type.id);
    setDraft(null);
  };
  const removeCustom = () => {
    if (!custom) return;
    const patterns = current[custom.id]?.patterns ?? [];
    const next = { ...current };
    delete next[custom.id];
    for (const pattern of patterns) {
      const restored = builtinLanguages.find(
        (lang) => lang.extensions.some((ext) => `*.${ext}` === pattern) || lang.filenames?.includes(pattern),
      );
      if (restored) addPattern(next, builtinLanguages, restored.id, pattern);
    }
    setAssoc(next);
    setCustomTypes((customTypes ?? []).filter((type) => type.id !== custom.id));
    setSelectedId(null);
  };

  return (
    <div className={styles.fileTypes} ref={container}>
      <SplitGroup orientation={stacked ? "vertical" : "horizontal"} className={styles.split}>
        <SplitPanel defaultSize="34%" minSize={stacked ? "106px" : "148px"}>
          <div className={styles.types}>
            <Input
              className={styles.filter}
              value={filter}
              placeholder="Filter file types"
              aria-label="Filter file types"
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className={styles.typeList} role="listbox" aria-label={tx("Recognized file types")}>
              {shown.map((l) => {
                const sample = sampleFileName(l);
                return (
                  <button
                    key={l.id}
                    type="button"
                    role="option"
                    aria-selected={l.id === selected?.id}
                    className={clsx(styles.type, l.id === selected?.id && styles.typeSelected)}
                    onClick={() => setSelectedId(l.id)}
                  >
                    <Icon name={sample ? fileIconName(sample) : "file-text"} size={16} />
                    <span className={styles.typeName}>{l.name}</span>
                    {current[l.id] && (
                      <span className={styles.modified}>
                        <T>modified</T>
                      </span>
                    )}
                  </button>
                );
              })}
              {shownCustom.map((type) => (
                <button
                  key={type.id}
                  type="button"
                  role="option"
                  aria-selected={type.id === selectedCustom?.id}
                  className={clsx(styles.type, type.id === selectedCustom?.id && styles.typeSelected)}
                  onClick={() => setSelectedId(type.id)}
                  onDoubleClick={() => openCustomEditor(type)}
                >
                  <Icon name="file-text" size={16} />
                  <span className={styles.typeName}>{type.name || "Custom File Type"}</span>
                  <span className={styles.modified}>
                    <T>Custom</T>
                  </span>
                </button>
              ))}
            </div>
            <div className={styles.listTools} role="toolbar" aria-label={tx("Custom file type actions")}>
              <IconButton icon="plus" title="Add Custom File Type" size="small" onClick={() => openCustomEditor()} />
              <IconButton
                icon="edit"
                title="Edit Custom File Type"
                size="small"
                disabled={!custom}
                onClick={() => custom && openCustomEditor(custom)}
              />
              <IconButton
                icon="minus"
                title="Remove Custom File Type"
                size="small"
                disabled={!custom}
                onClick={removeCustom}
              />
            </div>
          </div>
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize file type panes")} />
        <SplitPanel defaultSize="66%" minSize={stacked ? "196px" : "190px"}>
          {custom ? (
            <div className={styles.patterns} key={custom.id}>
              <Row className={styles.patternRow} label="File type" stacked>
                <strong>{custom.name || "Custom File Type"}</strong>
              </Row>
              <Row className={styles.patternRow} label="File name patterns" stacked>
                <div className={styles.summaryValue}>
                  {activePatterns.length ? (
                    activePatterns.map((pattern) => <code key={pattern}>{pattern}</code>)
                  ) : (
                    <T>No file name patterns</T>
                  )}
                </div>
              </Row>
              <Row className={styles.patternRow} label="Line comment" stacked>
                <span>{custom.lineComment || "—"}</span>
              </Row>
              <Row className={styles.patternRow} label="Block comment" stacked>
                <span>{custom.blockComment?.filter(Boolean).join(" … ") || "—"}</span>
              </Row>
              <div className={styles.note}>
                <T>Keyword groups</T>: {custom.keywords.filter((group) => group.length > 0).length}
                {custom.ignoreCase && (
                  <>
                    , <T>Ignore case</T>
                  </>
                )}
              </div>
            </div>
          ) : (
            selected && (
              <div className={styles.patterns} key={selected.id}>
                <Row
                  className={styles.patternRow}
                  label="File name patterns"
                  stacked
                  hint="* matches any characters, ? one (e.g. *.foo, Jenkinsfile)."
                >
                  <GlobListEditor
                    value={activePatterns}
                    onChange={(next) => setAssoc(applyPatternEdit(current, allLanguages, selected, next))}
                    placeholder="*.ext"
                    aria-label={tx`File name patterns of ${selected.name}`}
                  />
                </Row>
                <Row
                  className={styles.patternRow}
                  label="Hashbang patterns"
                  stacked
                  hint="Interpreters run by a #! first line, e.g. node for #!/usr/bin/env node."
                >
                  <GlobListEditor
                    value={hashbangs}
                    onChange={(next) => setAssoc(setHashbangs(current, selected.id, next))}
                    placeholder="interpreter"
                    aria-label={tx`Hashbang patterns of ${selected.name}`}
                  />
                </Row>
                {selected.firstLine && (
                  <div className={styles.note}>
                    <T>Also recognized by its first line:</T> <code className={styles.code}>{selected.firstLine}</code>
                  </div>
                )}
              </div>
            )
          )}
        </SplitPanel>
      </SplitGroup>
      <Dialog
        open={draft !== null}
        onClose={() => setDraft(null)}
        title={
          draft && (customTypes ?? []).some((type) => type.id === draft.type.id)
            ? "Edit Custom File Type"
            : "Add Custom File Type"
        }
        width={560}
        maxHeight={680}
        buttons={[
          { label: "Save", role: "default", disabled: !draft?.type.name.trim(), onClick: saveCustom },
          { label: "Cancel", role: "cancel" },
        ]}
      >
        {draft && (
          <div className={styles.editorDialog}>
            <Row className={styles.patternRow} label="Name" stacked>
              <Input
                value={draft.type.name}
                aria-label={tx("Custom file type name")}
                onChange={(e) => updateDraft({ name: e.target.value })}
              />
            </Row>
            <Row className={styles.patternRow} label="File name patterns" stacked>
              <GlobListEditor
                value={draft.patterns}
                onChange={(patterns) => setDraft((value) => (value ? { ...value, patterns } : value))}
                placeholder="*.ext"
                aria-label={tx`File name patterns of ${draft.type.name}`}
              />
            </Row>
            <Row className={styles.patternRow} label="Line comment" stacked>
              <Input
                value={draft.type.lineComment ?? ""}
                aria-label={tx("Line comment delimiter")}
                onChange={(e) => updateDraft({ lineComment: e.target.value || null })}
              />
            </Row>
            <Row className={styles.patternRow} label="Block comment" stacked>
              <div className={styles.commentPair}>
                <Input
                  value={draft.type.blockComment?.[0] ?? ""}
                  aria-label={tx("Block comment start")}
                  onChange={(e) => updateDraft({ blockComment: [e.target.value, draft.type.blockComment?.[1] ?? ""] })}
                />
                <Input
                  value={draft.type.blockComment?.[1] ?? ""}
                  aria-label={tx("Block comment end")}
                  onChange={(e) => updateDraft({ blockComment: [draft.type.blockComment?.[0] ?? "", e.target.value] })}
                />
              </div>
            </Row>
            <CustomKeywords
              type={draft.type}
              onChange={(keywords) => updateDraft({ keywords })}
              onIgnoreCase={(ignoreCase) => updateDraft({ ignoreCase })}
            />
          </div>
        )}
      </Dialog>
    </div>
  );
}

function CustomKeywords({
  type,
  onChange,
  onIgnoreCase,
}: {
  type: CustomFileType;
  onChange: (keywords: string[][]) => void;
  onIgnoreCase: (ignoreCase: boolean) => void;
}) {
  const [group, setGroup] = useState(0);
  const value = type.keywords[group] ?? [];
  return (
    <div className={styles.keywordEditor}>
      <div className={styles.keywordHeader}>
        <span>
          <T>Keywords</T>
        </span>
        <div className={styles.keywordGroups} role="group" aria-label={tx("Keyword groups")}>
          {[0, 1, 2, 3].map((index) => (
            <button key={index} type="button" aria-pressed={group === index} onClick={() => setGroup(index)}>
              {index + 1}
            </button>
          ))}
        </div>
      </div>
      <textarea
        className={styles.keywordList}
        value={value.join("\n")}
        aria-label={tx`Keywords group ${group + 1}`}
        spellCheck={false}
        onChange={(e) => {
          const keywords = [...type.keywords];
          keywords[group] = [
            ...new Set(
              e.target.value
                .split(/[\n,\s]+/)
                .map((word) => word.trim())
                .filter(Boolean),
            ),
          ];
          onChange(keywords);
        }}
      />
      <Checkbox checked={type.ignoreCase} label="Ignore case" onChange={onIgnoreCase} />
    </div>
  );
}

/** Files opened in associated applications: names handed to the OS instead of an editor. */
export function AssociatedApplicationsRow() {
  const [patterns, setPatterns] = useSetting<string[]>("files.associatedApplications");
  return (
    <Row
      label="File name patterns"
      stacked
      hint="Files matching these patterns open in their system application instead of an editor."
    >
      <GlobListEditor
        value={patterns ?? []}
        onChange={setPatterns}
        placeholder="*.xlsx"
        aria-label="Files opened in associated applications"
      />
    </Row>
  );
}
