/** Shared controls of the interpreter / toolchain settings pages. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon, IconButton, Input, Popup, Select, Spinner, type SelectOption } from "@/ui";
import { SelectListbox } from "@/ui/Select";
import { isImeKey } from "@/platform/ime";
import type { IconName } from "@/ui/icons";
import { useProject } from "@/platform/project";
import { call, commands, isTauri } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useSetting } from "../components/context";
import { detectSdks, rememberSdk, useSdks, type Sdk, type SdkKind } from "./api";
import { choosePath } from "@/platform/choosePath";
import { DownloadJdkDialog } from "./DownloadJdkDialog";
import styles from "./Sdk.module.css";

/**
 * Settings that only make sense per project (Project Structure): with a project
 * open they are written to `.openidea/settings.toml`. Toolchain pages instead
 * follow the page's Global / This project switch (`defaultScope: "project"`).
 */
export function useProjectSetting<T>(key: string): [T, (v: T) => void] {
  const hasProject = useProject((s) => !!s.project);
  return useSetting<T>(key, hasProject ? "project" : "global");
}

const HOME = /^(?:\/(?:Users|home)|[A-Za-z]:[\\/]Users)[\\/][^\\/]+/;

/** `~/…` for paths in the home directory. */
export function tildify(path: string): string {
  return path.replace(HOME, "~");
}

export function useDetected(kind: SdkKind): { list: Sdk[]; loading: boolean; error?: string; refresh: () => void } {
  const list = useSdks((s) => s.byKind[kind]);
  const loading = useSdks((s) => !!s.loading[kind]);
  const error = useSdks((s) => s.errors[kind]);
  useEffect(() => {
    void detectSdks(kind);
  }, [kind]);
  // A failed detection is over too: it shows no choices instead of loading forever.
  return { list: list ?? [], loading: loading || (!list && !error), error, refresh: () => void detectSdks(kind, true) };
}

export interface SdkFieldProps {
  kind: SdkKind;
  value: string;
  onChange: (path: string) => void;
  /** Label of the empty value ("Auto-detect", "Bundled"…); omitted = no empty choice. */
  emptyLabel?: string;
  emptyDetail?: string;
  /** Browse for a directory instead of a file. */
  directory?: boolean;
  browseTitle: string;
  "aria-label": string;
  /** Extra fixed choices before the detected ones (e.g. `workspace`). */
  extra?: SelectOption[];
  /**
   * Paths not offered as choices (interpreters removed from the IDE-wide list). The current
   * value stays selectable as a custom entry, so a hidden interpreter still in use does not
   * disappear from the combo.
   */
  exclude?: readonly string[];
  /** Icon of a detected choice (e.g. the interpreter's environment type). */
  optionIcon?: (sdk: Sdk) => IconName;
  /** Oldest usable Java version: older JDKs are marked, and Download JDK preselects it. */
  minJava?: number | null;
  /** The configured value no longer exists (PyCharm's "Invalid" SDK): kept selectable, marked as such. */
  invalid?: boolean;
  /**
   * IDEA's editable combo (Maven home): the path can be typed or pasted too. Returns why a committed
   * path is unusable (shown under the field, the text is kept), or `null`.
   */
  validate?: (path: string) => Promise<string | null>;
}

/** The "Download JDK…" entry of JDK combos (not a value). */
const DOWNLOAD_JDK = "\u0000download-jdk";

/** IDEA's SDK combo: detected installations, the current custom path, and a browse button; JDK combos also offer Download JDK…. */
export function SdkField({
  kind,
  value,
  onChange,
  emptyLabel,
  emptyDetail,
  directory,
  browseTitle,
  extra,
  exclude,
  optionIcon,
  minJava,
  invalid,
  validate,
  ...aria
}: SdkFieldProps) {
  const { list, loading, refresh } = useDetected(kind);
  const options = useMemo<SelectOption[]>(() => {
    const out: SelectOption[] = [];
    const norm = (path: string) => path.replace(/\\/g, "/").toLowerCase();
    const excluded = new Set((exclude ?? []).map(norm));
    if (emptyLabel !== undefined) out.push({ value: "", label: emptyLabel, detail: emptyDetail });
    out.push(...(extra ?? []));
    for (const sdk of list) {
      if (excluded.has(norm(sdk.path))) continue;
      const major = minJava ? javaMajor(sdk.version) : null;
      const tooOld = major !== null && !!minJava && major < minJava;
      const detail = tooOld ? tx`too old, needs JDK ${minJava}+ · ${tildify(sdk.path)}` : tildify(sdk.path);
      if (out.some((option) => option.value === sdk.path)) continue;
      out.push({ value: sdk.path, verbatim: true, label: sdk.name, detail, icon: optionIcon?.(sdk) });
    }
    if (value && !out.some((o) => o.value === value)) {
      out.push(
        invalid
          ? { value, label: tx`Invalid — ${tildify(value)}`, detail: tildify(value), keywords: "invalid missing" }
          : { value, label: tildify(value), detail: "custom" },
      );
    }
    if (kind === "jdk") out.push({ value: DOWNLOAD_JDK, label: "Download JDK…", icon: "plus" });
    return out;
  }, [list, value, emptyLabel, emptyDetail, extra, exclude, optionIcon, kind, minJava, invalid]);
  const [downloading, setDownloading] = useState(false);
  const [addedJdks, setAddedJdks] = useSetting<string[] | undefined>("languages.java.addedJdks", "global");
  const browse = async () => {
    const picked = await choosePath({ directory: !!directory, title: browseTitle, defaultPath: value || undefined });
    if (!picked) return;
    // A JDK picked from disk joins the global JDK list, so every project offers it.
    const jdk = kind === "jdk" ? await call(commands.sdkJdkAt(picked)).catch(() => null) : null;
    if (jdk) {
      if (!(addedJdks ?? []).includes(jdk.path)) setAddedJdks([...(addedJdks ?? []), jdk.path]);
      rememberSdk("jdk", { ...jdk, source: "added" });
    }
    onChange(jdk?.path ?? picked);
  };
  const choose = (v: string) => (v === DOWNLOAD_JDK ? setDownloading(true) : onChange(v));
  const problem = useSdkProblem(value, validate);
  const field = (
    <span className={styles.sdkField}>
      {validate ? (
        <EditableSdkCombo
          value={value}
          options={options}
          onChange={choose}
          placeholder={loading ? "Detecting…" : (emptyLabel ?? "")}
          invalid={!!problem}
          aria-label={aria["aria-label"]}
        />
      ) : (
        <Select
          className={styles.sdkSelect}
          value={value}
          options={options}
          onChange={choose}
          aria-label={aria["aria-label"]}
          placeholder={loading ? "Detecting…" : "<No interpreter>"}
        />
      )}
      {loading ? (
        <Spinner size={14} label="Detecting installations" />
      ) : (
        <IconButton icon="refresh" size="small" title="Detect again" onClick={refresh} />
      )}
      <IconButton icon="folder-open" size="small" title="Browse…" onClick={() => void browse()} />
      {downloading && (
        <DownloadJdkDialog
          initialVersion={minJava ?? undefined}
          onClose={() => setDownloading(false)}
          onDownloaded={(sdk) => {
            setDownloading(false);
            onChange(sdk.path);
          }}
        />
      )}
    </span>
  );
  return validate ? (
    <span className={styles.sdkEditable}>
      {field}
      {problem && (
        <span className={styles.sdkProblem} role="alert">
          {problem}
        </span>
      )}
    </span>
  ) : (
    field
  );
}

/** Why the committed `value` is unusable, per `validate`; `null` while checked, when fine or empty. */
function useSdkProblem(value: string, validate?: (path: string) => Promise<string | null>): string | null {
  const [problem, setProblem] = useState<{
    value: string;
    text: string | null;
  } | null>(null);
  useEffect(() => {
    if (!validate || !value) return;
    let live = true;
    validate(value)
      .then((text) => live && setProblem({ value, text }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [value, validate]);
  return value && problem?.value === value ? problem.text : null;
}

/**
 * The text field of IDEA's editable combo: Enter, blur or a paste commits the typed path (trimmed;
 * empty is the empty choice), Escape restores the saved one, ↑ / ↓ and the chevron open the list.
 */
function EditableSdkCombo({
  value,
  options,
  onChange,
  placeholder,
  invalid,
  ...aria
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder: string;
  invalid: boolean;
  "aria-label": string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const pasted = useRef(false);
  const commit = (text: string | null) => {
    setDraft(null);
    const next = text?.trim();
    if (next !== undefined && next !== value) onChange(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      commit(draft);
    } else if (e.key === "Escape" && draft !== null) {
      // Only an edit is undone here; an untouched field lets Escape close the dialog.
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey) {
      e.preventDefault();
      commit(draft);
      setOpen(true);
    }
  };
  return (
    <span ref={anchor} className={styles.sdkCombo}>
      <Input
        mono
        className={styles.sdkComboInput}
        invalid={invalid}
        value={draft ?? value}
        placeholder={placeholder}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="none"
        aria-label={aria["aria-label"]}
        onChange={(e) => {
          if (pasted.current) {
            pasted.current = false;
            commit(e.target.value);
          } else setDraft(e.target.value);
        }}
        onPaste={() => (pasted.current = true)}
        onBlur={() => !open && commit(draft)}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        tabIndex={-1}
        className={styles.sdkComboArrow}
        aria-label={tx("Show list")}
        // Keeps focus (and the draft) in the text field.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (!open) commit(draft);
          setOpen(!open);
        }}
      >
        <Icon name="chevron-down" size={14} />
      </button>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        matchWidth
        role="presentation"
        className={styles.sdkComboPopup}
      >
        <SelectListbox
          value={value}
          options={options}
          aria-label={aria["aria-label"]}
          onChoose={(v) => {
            setOpen(false);
            onChange(v);
          }}
        />
      </Popup>
    </span>
  );
}

/** Feature release of a JDK version string: `21.0.3` → 21, `1.8.0_392` → 8. */
export function javaMajor(version: string | null | undefined): number | null {
  const m = /^(\d+)(?:\.(\d+))?/.exec(version ?? "");
  if (!m) return null;
  const major = Number(m[1]) === 1 && m[2] ? Number(m[2]) : Number(m[1]);
  return Number.isFinite(major) ? major : null;
}

/** The Java version the installed jdtls needs; `null` until known (or not installed). */
function useJdtlsRequiredJava(): number | null {
  const [required, setRequired] = useState<number | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.jdtlsRequiredJava())
      .then((r) => live && setRequired(r))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return required;
}

/**
 * The language server JDK row's hint, stating the installed jdtls' Java requirement
 * and whether the chosen JDK (`value`) meets it, and that requirement for [`SdkField`]'s `minJava`.
 */
export function useJdtlsJdk(hint: string, value: string): { hint: string; minJava: number | null } {
  const required = useJdtlsRequiredJava();
  const { list } = useDetected("jdk");
  if (!required) return { hint, minJava: null };
  const major = javaMajor(list.find((sdk) => sdk.path === value)?.version);
  const tooOld = major !== null && major < required;
  const need = tooOld
    ? tx`The installed jdtls needs JDK ${required} or newer; the selected JDK ${major} is too old for it.`
    : tx`The installed jdtls needs JDK ${required} or newer.`;
  return { hint: `${tx(hint)} ${need}`, minJava: required };
}
