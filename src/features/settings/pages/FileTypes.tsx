/**
 * Editor › File Types › Recognized File Types: languages from
 * `languages/*.toml` with their file name patterns (the definition's plus the
 * user's) and hashbang patterns, stored in `files.fileTypes`. The backend
 * detects languages with them; open editors re-detect when they change.
 * The user's own types (`files.customFileTypes`) are added, edited and removed here too, in the
 * Global scope: they are the application's, a project only changes their patterns.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Icon, IconButton, Input, SplitGroup, SplitHandle, SplitPanel, T, fileIconName } from "@/ui";
import { commands, isTauri, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import {
  addPattern,
  effectivePatterns,
  removePattern,
  sampleFileName,
  setHashbangs,
  type FileTypeAssociations,
} from "@/platform/fileTypes";
import {
  EMPTY_CUSTOM_FILE_TYPE,
  customLanguageInfo,
  newCustomFileTypeId,
  removeAssociations,
  validateCustomFileTypes,
  withCustomFileTypes,
  type CustomFileType,
} from "@/platform/customFileTypes";
import { GlobListEditor, Row } from "../components/Form";
import { usePageContext, useSetting } from "../components/context";
import { CustomFileTypeDialog } from "./CustomFileTypeDialog";
import styles from "./FileTypes.module.css";
import { tx } from "@/platform/i18n";

const CUSTOM_KEY = "files.customFileTypes";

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
  const editable = usePageContext().scope === "global";
  const definitions = useLanguages();
  const [rawCustom, setCustom] = useSetting<unknown>(CUSTOM_KEY);
  const custom = useMemo(() => validateCustomFileTypes(rawCustom), [rawCustom]);
  const langs = useMemo(
    () => withCustomFileTypes(definitions, custom).sort((a, b) => a.name.localeCompare(b.name)),
    [definitions, custom],
  );
  /** The type in the dialog: `id` is null for a new one. */
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const [assoc, setAssoc] = useSetting<FileTypeAssociations>("files.fileTypes");
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? langs.filter(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            effectivePatterns(l, assoc ?? {}).some((p) => p.pattern.toLowerCase().includes(q)),
        )
      : langs;
  }, [langs, filter, assoc]);
  // Keep the last explicit choice for when it becomes visible again.
  const selected = shown.find((l) => l.id === selectedId) ?? shown[0] ?? null;
  if (!desktop) return null;
  const current = assoc ?? {};
  const patterns = selected ? effectivePatterns(selected, current).map((p) => p.pattern) : [];
  const hashbangs = selected ? (current[selected.id]?.hashbangs ?? []) : [];
  const own = editable && selected && custom[selected.id] ? selected : null;
  const toolTitle = (title: string) =>
    editable ? title : "Custom file types apply to all projects: change them in the Global scope";

  const save = (id: string, type: CustomFileType, next: string[]) => {
    const lang = customLanguageInfo(id, type);
    setCustom({ ...custom, [id]: type });
    setAssoc(applyPatternEdit(current, [...langs.filter((l) => l.id !== id), lang], lang, next));
    setSelectedId(id);
    setFilter("");
    setEditing(null);
  };
  const remove = (id: string) => {
    const { [id]: _, ...rest } = custom;
    setCustom(rest);
    setAssoc(removeAssociations(current, definitions, id));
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
            <div className={styles.toolbar} role="toolbar" aria-label={tx("Custom file types")}>
              <IconButton
                icon="plus"
                title={toolTitle("Add File Type…")}
                size="small"
                disabled={!editable}
                onClick={() => setEditing({ id: null })}
              />
              <IconButton
                icon="minus"
                title={toolTitle("Remove File Type")}
                size="small"
                disabled={!own}
                onClick={() => own && remove(own.id)}
              />
              <IconButton
                icon="edit"
                title={toolTitle("Edit File Type…")}
                size="small"
                disabled={!own}
                onClick={() => own && setEditing({ id: own.id })}
              />
            </div>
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
                    onDoubleClick={() => editable && custom[l.id] && setEditing({ id: l.id })}
                  >
                    <Icon name={sample ? fileIconName(sample) : "file-text"} size={16} />
                    <span className={styles.typeName}>{l.name}</span>
                    {current[l.id] && !custom[l.id] && (
                      <span className={styles.modified}>
                        <T>modified</T>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize file type panes")} />
        <SplitPanel defaultSize="66%" minSize={stacked ? "196px" : "190px"}>
          {selected && (
            <div className={styles.patterns} key={selected.id}>
              <Row
                className={styles.patternRow}
                label="File name patterns"
                stacked
                hint="* matches any characters, ? one (e.g. *.foo, Jenkinsfile)."
              >
                <GlobListEditor
                  value={patterns}
                  onChange={(next) => setAssoc(applyPatternEdit(current, langs, selected, next))}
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
          )}
        </SplitPanel>
      </SplitGroup>
      {editing && (
        <CustomFileTypeDialog
          initial={(editing.id !== null && custom[editing.id]) || EMPTY_CUSTOM_FILE_TYPE}
          initialPatterns={editing.id === null ? [] : (current[editing.id]?.patterns ?? [])}
          isNew={editing.id === null}
          takenNames={langs.filter((l) => l.id !== editing.id).map((l) => l.name)}
          onClose={() => setEditing(null)}
          onSave={(type, next) =>
            save(
              editing.id ??
                newCustomFileTypeId(
                  type.name,
                  langs.map((l) => l.id),
                ),
              type,
              next,
            )
          }
        />
      )}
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
