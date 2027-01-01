/** Sidebar rows: type groups, their folders (first), then loose configurations; collapsed nodes hide their children. */
import { useRunTargets } from "@/platform/pluginRunTargets";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { isImeKey } from "@/platform/ime";
import { call, commands, isTauri, type RunConfig, type RunImportSource } from "@/platform/ipc";
import { letterOf } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import {
  Button,
  Dialog,
  DialogButtons,
  Icon,
  IconButton,
  Input,
  isPopupOpen,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Toast,
  type DialogButton,
} from "@/ui";
import { TitleBar } from "@/workbench/TitleBar";
import {
  notifications,
  useRunConfigTypes,
  runConfigTypes,
  type RunConfigTypeContribution,
} from "@/workbench/contributions";
import { AddConfigPopup } from "./AddConfigPopup";
import { ConfigForm, Field } from "./ConfigForm";
import {
  commandLine,
  configIcon,
  duplicateConfig,
  groupConfigs,
  hasErrors,
  kindLabel,
  removeConfig,
  upsertConfig,
  validateConfig,
  type ConfigErrors,
} from "./configs";
import { importConfigs, importLabel, type ImportFeedback } from "./importConfigs";
import { targetName } from "./remote";
import { saveEditedConfigs, selectConfig, useRun } from "./store";
import { blankTemplate, COMPOUND, missingParams, newConfigOfType, templateId, typeFor, typeForConfig } from "./types";
import { cacheRunTemplates } from "./runTemplates";
import styles from "./Run.module.css";
import { tx } from "@/platform/i18n";

export function EditConfigsOverlay() {
  const open = useRun((s) => s.editorOpen);
  if (!open) return null;
  return <EditConfigsDialog />;
}

type Selection =
  | { type: "config"; id: string }
  | { type: "folder"; kind: string; name: string }
  | { type: "template"; kind: string };

export type TreeRow =
  | { type: "group"; key: string; kind: string; label: string; icon: string }
  | { type: "folder"; key: string; kind: string; name: string }
  | { type: "config"; key: string; config: RunConfig; depth: 1 | 2 };

export function treeRows(
  configs: readonly RunConfig[],
  extraFolders: ReadonlyArray<{ kind: string; name: string }> = [],
  collapsed: ReadonlySet<string> = new Set(),
): TreeRow[] {
  const rows: TreeRow[] = [];
  const groups = groupConfigs(configs);
  for (const f of extraFolders)
    if (!groups.some((g) => g.kind === f.kind)) groups.push({ kind: f.kind, label: kindLabel(f.kind), configs: [] });
  for (const g of groups) {
    const groupKey = `g:${g.kind}`;
    rows.push({
      type: "group",
      key: groupKey,
      kind: g.kind,
      label: g.label,
      icon: configIcon({ kind: g.kind, isTest: false }),
    });
    if (collapsed.has(groupKey)) continue;
    const folders: string[] = [];
    for (const c of g.configs) if (c.folder && !folders.includes(c.folder)) folders.push(c.folder);
    for (const f of extraFolders) if (f.kind === g.kind && !folders.includes(f.name)) folders.push(f.name);
    for (const name of folders) {
      const folderKey = `f:${g.kind}:${name}`;
      rows.push({ type: "folder", key: folderKey, kind: g.kind, name });
      if (collapsed.has(folderKey)) continue;
      for (const c of g.configs)
        if (c.folder === name) rows.push({ type: "config", key: `c:${c.id}`, config: c, depth: 2 });
    }
    for (const c of g.configs) if (!c.folder) rows.push({ type: "config", key: `c:${c.id}`, config: c, depth: 1 });
  }
  return rows;
}

/** Moves `id` before / after its neighbour among the configurations of the same type and folder. */
export function moveConfig(configs: readonly RunConfig[], id: string, delta: -1 | 1): RunConfig[] {
  const current = configs.find((c) => c.id === id);
  if (!current) return [...configs];
  const siblings = configs.filter((c) => c.kind === current.kind && (c.folder ?? "") === (current.folder ?? ""));
  const at = siblings.indexOf(current);
  const other = siblings[at + delta];
  if (!other) return [...configs];
  const out = [...configs];
  const i = out.indexOf(current);
  const j = out.indexOf(other);
  [out[i], out[j]] = [out[j]!, out[i]!];
  return out;
}

/**
 * IDEA's "Sort Configurations": orders the saved configurations of one type's top level (or one folder) by name;
 * without a scope, the top level of every type. Detected and temporary configurations keep their place: the backend
 * lists them by detection and by creation, so a sorted position would not survive a reload.
 */
export function sortConfigs(
  configs: readonly RunConfig[],
  temporary: readonly string[],
  scope?: { kind: string; folder: string | null },
): RunConfig[] {
  const lists = new Map<string, number[]>();
  configs.forEach((c, i) => {
    if (c.detected || temporary.includes(c.id)) return;
    if (scope ? c.kind !== scope.kind || (c.folder ?? null) !== scope.folder : c.folder) return;
    const key = `${c.kind}\n${c.folder ?? ""}`;
    const slots = lists.get(key);
    if (slots) slots.push(i);
    else lists.set(key, [i]);
  });
  const out = [...configs];
  for (const slots of lists.values()) {
    const sorted = slots.map((i) => configs[i]!).sort((a, b) => a.name.localeCompare(b.name));
    slots.forEach((i, n) => (out[i] = sorted[n]!));
  }
  return out;
}

function uniqueFolder(
  kind: string,
  configs: readonly RunConfig[],
  extra: ReadonlyArray<{ kind: string; name: string }>,
): string {
  const taken = new Set([
    ...configs.filter((c) => c.kind === kind).map((c) => c.folder),
    ...extra.filter((f) => f.kind === kind).map((f) => f.name),
  ]);
  if (!taken.has("New Folder")) return "New Folder";
  for (let i = 2; ; i++) if (!taken.has(`New Folder (${i})`)) return `New Folder (${i})`;
}

const isMac = () => typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

export interface RunConfigsCloseGuard {
  hasUnapplied: () => boolean;
  isInvalid: () => boolean;
  saveForClose: () => Promise<boolean>;
  focusFirstInvalid: () => void;
}

export interface EditConfigsDialogProps {
  standalone?: boolean;
  initialTarget?: string | null;
  initialDirty?: boolean;
  requestedImport?: { source: RunImportSource; key: number } | null;
  launchKey?: number;
  onSaved?: (payload: { selectedId?: string | null; launch?: { id: string; debug: boolean } }) => Promise<void> | void;
  onRequestClose?: (force?: boolean) => void;
  closeGuardRef?: { current: RunConfigsCloseGuard | null };
}

const ENTER_OWNERS =
  'textarea, button, a[href], select, form, [contenteditable=""], [contenteditable="true"], [role="listbox"], [role="tree"], [role="grid"], [role="menu"], [role="combobox"][aria-expanded="true"]';

export function EditConfigsDialog({
  standalone = false,
  initialTarget,
  initialDirty = false,
  requestedImport,
  launchKey = 0,
  onSaved,
  onRequestClose,
  closeGuardRef,
}: EditConfigsDialogProps = {}) {
  const os = usePlatform((s) => s.os);
  const ownTitleBar = usePlatform((s) => s.overlayTitleBar || s.framelessTitleBar);
  const initialConfigs = useRun((s) => s.configs);
  const temporary = useRun((s) => s.temporary);
  const storeTarget = useRun((s) => s.editTarget ?? s.selectedId);
  const target = standalone ? (initialTarget ?? useRun.getState().selectedId) : storeTarget;
  const types = useRunConfigTypes((s) => s.types);
  const [draft, setDraft] = useState<RunConfig[]>(() => initialConfigs.map((c) => structuredClone(c)));
  const [selection, setSelection] = useState<Selection | null>(() => {
    const id = initialConfigs.some((c) => c.id === target) ? target : initialConfigs[0]?.id;
    return id ? { type: "config", id } : null;
  });
  const [mode, setMode] = useState<"configs" | "templates">("configs");
  const [templates, setTemplates] = useState<RunConfig[] | null>(() => (isTauri() ? null : []));
  const [templatesDirty, setTemplatesDirty] = useState(false);
  const [extraFolders, setExtraFolders] = useState<Array<{ kind: string; name: string }>>([]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  // "Modify Run Configuration…": the would-be configuration is saved on OK even when unedited.
  const [dirty, setDirty] = useState(() => (standalone ? initialDirty : useRun.getState().editDirty));
  const [removedDetectedIds, setRemovedDetectedIds] = useState<string[]>([]);
  const [formErrorsById, setFormErrorsById] = useState<Record<string, ConfigErrors>>({});
  const setFormErrors = useCallback((id: string, next: ConfigErrors) => {
    setFormErrorsById((prev) => {
      const existing = prev[id];
      const keys = Object.keys(next);
      if (keys.length === 0) {
        if (!existing) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      }
      if (existing && Object.keys(existing).length === keys.length && keys.every((k) => existing[k] === next[k])) {
        return prev;
      }
      return { ...prev, [id]: next };
    });
  }, []);
  const [saving, setSaving] = useState(false);
  const runTargets = useRunTargets();
  const [adding, setAdding] = useState<{ x: number; y: number } | null>(null);
  const [modifyRequest, setModifyRequest] = useState(0);
  const [draggingConfigId, setDraggingConfigId] = useState<string | null>(null);
  const [dropFolderKey, setDropFolderKey] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const pointerDrag = useRef<{ id: string; pointerId: number; x: number; y: number; active: boolean } | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.runTemplates())
      .then((t) => {
        if (!live) return;
        setTemplates(t);
        cacheRunTemplates(t);
      })
      .catch(() => live && setTemplates([]));
    return () => {
      live = false;
    };
  }, []);

  // "Import from .vscode/launch.json": offered only when the project has the file.
  const [importSources, setImportSources] = useState<RunImportSource[]>([]);
  const [importing, setImporting] = useState(false);
  const [importFeedback, setImportFeedback] = useState<ImportFeedback | null>(null);
  const [toastHovered, setToastHovered] = useState(false);
  useEffect(() => {
    if (!importFeedback || importFeedback.sticky || toastHovered) return;
    const timer = setTimeout(() => setImportFeedback(null), 5000);
    return () => clearTimeout(timer);
  }, [importFeedback, toastHovered]);
  const runImport = async (source: RunImportSource, from: readonly RunConfig[]) => {
    setImporting(true);
    try {
      const added = await importConfigs(source, from, setImportFeedback);
      if (!added?.length) return;
      // An imported configuration may take a detected one's id to override it: it replaces that
      // row instead of showing twice.
      const ids = new Set(added.map((c) => c.id));
      setDraft((d) => [...d.filter((c) => !ids.has(c.id)), ...added]);
      setMode("configs");
      setSelection({ type: "config", id: added[0]!.id });
      setDirty(true);
    } finally {
      setImporting(false);
    }
  };
  // "Import Run Configurations from…" (Find Action): on opening, or while the dialog is open.
  const requested = useRun((s) => s.editImport);
  useEffect(() => {
    if (standalone) return;
    // Consumed from the store, not the render's value: StrictMode runs this twice on mount.
    const pending = useRun.getState().editImport;
    if (!pending) return;
    useRun.setState({ editImport: null });
    void runImport(pending, draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs per request, with the draft of that moment
  }, [requested, standalone]);

  const lastImportKeyRef = useRef(-1);
  useEffect(() => {
    if (!standalone || !requestedImport || requestedImport.key === lastImportKeyRef.current) return;
    lastImportKeyRef.current = requestedImport.key;
    void runImport(requestedImport.source, draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs per standalone import request
  }, [standalone, requestedImport?.source, requestedImport?.key]);

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    call(commands.runImportSources())
      .then((s) => live && setImportSources(s))
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the dialog opens
  }, []);

  const close = (force = false) =>
    standalone ? onRequestClose?.(force) : useRun.setState({ editorOpen: false, editTarget: null });
  const current = selection?.type === "config" ? (draft.find((c) => c.id === selection.id) ?? null) : null;
  const templateFor = (kind: string): RunConfig | null => {
    const t = typeFor(kind);
    return templates?.find((x) => x.kind === kind) ?? (t ? blankTemplate(t) : null);
  };
  const currentTemplate = selection?.type === "template" ? templateFor(selection.kind) : null;

  const errorsById = useMemo(() => {
    const out: Record<string, ConfigErrors> = {};
    for (const c of draft) {
      if (c.detected) continue;
      const type = typeForConfig(c, types);
      const paramErrs = missingParams(c, type);
      const formErrs = formErrorsById[c.id] ?? {};
      const e: ConfigErrors = { ...validateConfig(c, draft), ...paramErrs, ...formErrs };
      if (Object.keys(paramErrs).length || Object.keys(formErrs).length) delete e.command;
      if (hasErrors(e)) out[c.id] = e;
    }
    return out;
  }, [draft, formErrorsById, types]);
  // Only configurations added or changed here keep the dialog from saving: one that was already
  // invalid when it opened (an older temporary, a project file) doesn't block the others.
  // What the form on screen reports about itself (a plugin's `setErrors`) blocks too.
  const [opened] = useState(() => new Map(initialConfigs.map((c) => [c.id, JSON.stringify(c)])));
  const [savedUnedited, setSavedUnedited] = useState(() =>
    (standalone ? initialDirty : useRun.getState().editDirty) ? target : null,
  );
  const prevLaunchKeyRef = useRef(launchKey);
  useEffect(() => {
    if (!standalone || launchKey === prevLaunchKeyRef.current) return;
    prevLaunchKeyRef.current = launchKey;
    if (!initialTarget) return;
    const latest = useRun.getState().configs.find((c) => c.id === initialTarget);
    if (latest) {
      setDraft((d) => {
        const idx = d.findIndex((c) => c.id === latest.id);
        if (idx === -1) return [...d, structuredClone(latest)];
        if (initialDirty && d[idx]!.detected && !latest.detected) {
          return d.map((c, i) => (i === idx ? { ...c, detected: false } : c));
        }
        return d;
      });
    }
    setMode("configs");
    setSelection({ type: "config", id: initialTarget });
    if (initialDirty) {
      setDirty(true);
      setSavedUnedited(initialTarget);
    }
  }, [standalone, launchKey, initialTarget, initialDirty]);
  const shownId = mode === "configs" && selection?.type === "config" ? selection.id : null;
  const blocking = useMemo(
    () =>
      draft
        .filter(
          (c) =>
            errorsById[c.id] &&
            (c.id === savedUnedited ||
              (c.id === shownId && formErrorsById[c.id]) ||
              opened.get(c.id) !== JSON.stringify(c)),
        )
        .map((c) => c.id),
    [draft, errorsById, formErrorsById, opened, savedUnedited, shownId],
  );
  const invalid = blocking.length > 0;
  const errors = (current && errorsById[current.id]) ?? {};
  const cannotLaunch = invalid || (!!current && !!errorsById[current.id]);
  const currentType = current ? typeForConfig(current, types) : undefined;
  const currentTemplateType = currentTemplate ? typeFor(currentTemplate.kind) : undefined;

  const replace = (next: RunConfig) => {
    setDraft((d) => upsertConfig(d, next));
    setDirty(true);
  };

  const add = (type: RunConfigTypeContribution) => {
    const folder = selection?.type === "folder" && selection.kind === type.id ? selection.name : null;
    const c = newConfigOfType(type, draft, templateFor(type.id), folder);
    setDraft((d) => [...d, c]);
    setSelection({ type: "config", id: c.id });
    setMode("configs");
    setDirty(true);
  };

  const openAdd = (anchor?: HTMLElement | null) => {
    const r = (anchor ?? addRef.current)?.getBoundingClientRect();
    setAdding(r ? { x: r.left, y: r.bottom + 2 } : { x: window.innerWidth / 2 - 120, y: 120 });
  };

  const duplicate = () => {
    if (!current) return;
    const c = duplicateConfig(current, draft);
    setDraft((d) => [...d, c]);
    setSelection({ type: "config", id: c.id });
    setDirty(true);
  };

  const remove = () => {
    if (selection?.type === "folder") {
      // Removing a folder keeps its configurations (they move up a level), as in IDEA.
      setDraft((d) =>
        d.map((c) =>
          c.kind === selection.kind && c.folder === selection.name ? { ...c, folder: null, detected: false } : c,
        ),
      );
      setExtraFolders((f) => f.filter((x) => !(x.kind === selection.kind && x.name === selection.name)));
      setSelection(null);
      setDirty(true);
      return;
    }
    if (!current) return;
    if (current.detected && !temporary.includes(current.id)) {
      setRemovedDetectedIds((ids) => [...ids, current.id]);
    }
    const index = draft.findIndex((c) => c.id === current.id);
    const next = removeConfig(draft, current.id);
    setDraft(next);
    setFormErrors(current.id, {});
    const neighbour = next[Math.min(index, next.length - 1)];
    setSelection(neighbour ? { type: "config", id: neighbour.id } : null);
    setDirty(true);
  };

  const newFolder = () => {
    const kind = current?.kind ?? (selection?.type === "folder" ? selection.kind : null);
    if (!kind) return;
    const name = uniqueFolder(kind, draft, extraFolders);
    setExtraFolders((f) => [...f, { kind, name }]);
    // IDEA moves the selected configuration into the new folder.
    if (current) replace({ ...current, folder: name });
    setSelection({ type: "folder", kind, name });
  };

  const renameFolder = (kind: string, from: string, to: string) => {
    setDraft((d) =>
      d.map((c) => (c.kind === kind && c.folder === from ? { ...c, folder: to || null, detected: false } : c)),
    );
    setExtraFolders((f) => f.map((x) => (x.kind === kind && x.name === from ? { kind, name: to } : x)));
    setSelection({ type: "folder", kind, name: to });
    setDirty(true);
  };

  const move = (delta: -1 | 1) => {
    if (!current) return;
    setDraft((d) => moveConfig(d, current.id, delta));
    setDirty(true);
  };

  const sort = () => {
    const scope =
      selection?.type === "folder"
        ? { kind: selection.kind, folder: selection.name }
        : current
          ? { kind: current.kind, folder: current.folder ?? null }
          : undefined;
    const next = sortConfigs(draft, temporary, scope);
    if (next.every((c, i) => c === draft[i])) return;
    setDraft(next);
    setDirty(true);
  };

  const updateTemplate = (next: RunConfig) => {
    setTemplates((list) => [
      ...(list ?? []).filter((t) => t.kind !== next.kind),
      { ...next, id: templateId(next.kind), detected: false },
    ]);
    setTemplatesDirty(true);
  };

  const save = async (andClose: boolean, launchAfter?: { id: string; debug: boolean }): Promise<boolean> => {
    if (invalid) {
      const firstBad = blocking[0];
      if (firstBad) {
        setMode("configs");
        setSelection({ type: "config", id: firstBad });
      }
      return false;
    }
    setSaving(true);
    try {
      if (dirty) await saveEditedConfigs(draft, removedDetectedIds);
      if (templatesDirty && templates) {
        await call(commands.runSaveTemplates(templates));
        cacheRunTemplates(templates);
      }
      setRemovedDetectedIds([]);
      setDirty(false);
      setTemplatesDirty(false);
      if (standalone) {
        if (launchAfter) {
          await onSaved?.({ selectedId: launchAfter.id, launch: launchAfter });
          close(true);
        } else if (andClose) {
          await onSaved?.({ selectedId: current?.id ?? null });
          close(true);
        } else {
          await onSaved?.({});
        }
      } else if (andClose) {
        if (current) selectConfig(current.id);
        close(true);
      }
      return true;
    } catch (e) {
      notifications().notify({
        group: "run",
        level: "error",
        title: "Cannot save run configurations",
        body: e instanceof Error ? e.message : String(e),
      });
      return false;
    } finally {
      setSaving(false);
    }
  };

  /** The dialog's Run / Debug: apply, close and launch the selected configuration. */
  const launch = async (debug: boolean) => {
    if (!current) return;
    if (standalone) {
      await save(true, { id: current.id, debug });
      return;
    }
    if (!(await save(true))) return;
    void executeAction(debug ? "run.debugConfig" : "run.runConfig", current.id);
  };

  const rows = treeRows(draft, extraFolders, collapsed);
  const toggle = (key: string) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const startPointerDrag = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (e.button !== 0) return;
    pointerDrag.current = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, active: false };
  };
  const movePointerDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pointerDrag.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      drag.active = true;
      setDraggingConfigId(drag.id);
    }
    const target = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-run-config-drop]") : null;
    const config = draft.find((x) => x.id === drag.id);
    const kind = target?.dataset.runConfigKind;
    const folder = target?.dataset.runConfigFolder;
    setDropFolderKey(
      config && target?.dataset.runConfigDrop === "folder" && kind === config.kind && folder
        ? `f:${kind}:${folder}`
        : null,
    );
    e.preventDefault();
  };
  const finishPointerDrag = (e: ReactPointerEvent<HTMLDivElement>, canceled = false) => {
    const drag = pointerDrag.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    pointerDrag.current = null;
    setDraggingConfigId(null);
    setDropFolderKey(null);
    if (!drag.active || canceled) return;

    const target = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-run-config-drop]") : null;
    const config = draft.find((x) => x.id === drag.id);
    const kind = target?.dataset.runConfigKind;
    if (config && target && (!kind || kind === config.kind)) {
      replace({ ...config, folder: target.dataset.runConfigFolder ?? null });
    }
  };

  // IDEA: ⌘N / Alt+Insert adds a configuration, ⌥M opens "Modify options".
  const onKeyDown = (e: KeyboardEvent) => {
    const add =
      (letterOf(e) === "N" && !e.altKey && (isMac() ? e.metaKey || e.ctrlKey : e.ctrlKey)) ||
      (e.altKey && e.key === "Insert");
    if (add && mode === "configs") {
      e.preventDefault();
      openAdd();
      return;
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === "KeyM" && (current || currentTemplate)) {
      e.preventDefault();
      setModifyRequest((n) => n + 1);
    }
  };

  const templateTypes = runConfigTypes(types).filter((t) => t.id !== COMPOUND);
  const canRemove = selection?.type === "folder" || !!current;

  const addingRef = useRef(adding);
  const closeRef = useRef(close);
  const saveRef = useRef(save);
  const canOkRef = useRef(!saving && !invalid);
  const hasUnappliedRef = useRef(dirty || templatesDirty);
  const invalidRef = useRef(invalid);
  const firstBadRef = useRef<string | null>(blocking[0] ?? null);
  addingRef.current = adding;
  closeRef.current = close;
  saveRef.current = save;
  canOkRef.current = !saving && !invalid;
  hasUnappliedRef.current = dirty || templatesDirty;
  invalidRef.current = invalid;
  firstBadRef.current = blocking[0] ?? null;

  useEffect(() => {
    if (!standalone || !closeGuardRef) return;
    closeGuardRef.current = {
      hasUnapplied: () => hasUnappliedRef.current,
      isInvalid: () => invalidRef.current,
      saveForClose: async () => saveRef.current(false),
      focusFirstInvalid: () => {
        const firstBad = firstBadRef.current;
        if (firstBad) {
          setMode("configs");
          setSelection({ type: "config", id: firstBad });
        }
      },
    };
    return () => {
      closeGuardRef.current = null;
    };
  }, [standalone, closeGuardRef]);

  useEffect(() => {
    if (!standalone) return;
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        closeRef.current(false);
        return;
      }
      if (e.key === "Escape") {
        if (isPopupOpen() || addingRef.current || document.querySelector('[role="dialog"]')) return;
        e.preventDefault();
        closeRef.current(false);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        if (isPopupOpen() || addingRef.current || document.querySelector('[role="dialog"]')) return;
        const t = e.target instanceof Element ? e.target : null;
        if (!mod && t?.closest(ENTER_OWNERS)) return;
        if (!canOkRef.current) return;
        e.preventDefault();
        void saveRef.current(true);
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [standalone]);

  const footerStart = (
    <span className={styles.footerRun}>
      <Button
        icon="run"
        disabled={!current || saving || cannotLaunch || mode !== "configs"}
        onClick={() => void launch(false)}
      >
        <T>Run</T>
      </Button>
      <Button
        icon="debug"
        disabled={!current || saving || cannotLaunch || mode !== "configs"}
        onClick={() => void launch(true)}
      >
        <T>Debug</T>
      </Button>
      {invalid && (
        <span className={styles.footerError}>
          <Icon name="error" size={13} /> <T>Fix the highlighted fields</T>
        </span>
      )}
    </span>
  );

  const dialogButtons: readonly DialogButton[] = [
    { label: "OK", role: "default", disabled: saving || invalid, onClick: () => void save(true) },
    { label: "Cancel", role: "cancel" },
    { label: "Apply", disabled: !(dirty || templatesDirty) || saving || invalid, onClick: () => void save(false) },
  ];

  const splitContent = (
    <div className={clsx(styles.editBody, standalone && styles.editWindowBody)} onKeyDown={onKeyDown}>
      <SplitGroup
        id="run-configurations"
        orientation="horizontal"
        storageKey="openidea.run-configurations.layout"
        className={styles.editSplit}
      >
        <SplitPanel
          id="run-config-navigation"
          defaultSize="30%"
          minSize="160px"
          maxSize="45%"
          className={styles.editSidebar}
        >
          {mode === "configs" ? (
            <>
              <div className={styles.editToolbar} role="toolbar" aria-label={tx("Configurations")}>
                <IconButton
                  ref={addRef}
                  icon="plus"
                  size="small"
                  iconSize={14}
                  title="Add New Configuration"
                  onClick={() => openAdd()}
                />
                <IconButton
                  icon="minus"
                  size="small"
                  iconSize={14}
                  title={
                    selection?.type === "folder"
                      ? "Remove Folder"
                      : current && !current.detected && !current.id.startsWith("user:")
                        ? "Remove Override (restore detected)"
                        : "Remove Configuration"
                  }
                  disabled={!canRemove}
                  onClick={remove}
                />
                <IconButton
                  icon="copy"
                  size="small"
                  iconSize={13}
                  title="Copy Configuration"
                  disabled={!current}
                  onClick={duplicate}
                />
                <IconButton
                  icon="folder"
                  size="small"
                  iconSize={13}
                  title="Create New Folder"
                  disabled={!current && selection?.type !== "folder"}
                  onClick={newFolder}
                />
                <IconButton
                  icon="sort"
                  size="small"
                  iconSize={13}
                  title="Sort Configurations"
                  disabled={!draft.length}
                  onClick={sort}
                />
                <IconButton
                  icon="arrow-up"
                  size="small"
                  iconSize={13}
                  title="Move Up"
                  disabled={!current}
                  onClick={() => move(-1)}
                />
                <IconButton
                  icon="arrow-down"
                  size="small"
                  iconSize={13}
                  title="Move Down"
                  disabled={!current}
                  onClick={() => move(1)}
                />
              </div>
              <div
                className={styles.editList}
                role="tree"
                tabIndex={0}
                aria-label={tx("Run configurations")}
                data-run-config-drop="root"
                onPointerMove={movePointerDrag}
                onPointerUp={finishPointerDrag}
                onPointerCancel={(e) => finishPointerDrag(e, true)}
                onKeyDown={(e) => {
                  if (e.key === "Delete" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && canRemove) {
                    e.preventDefault();
                    e.stopPropagation();
                    remove();
                  }
                }}
              >
                {rows.map((r) => {
                  if (r.type === "group")
                    return (
                      <button
                        key={r.key}
                        type="button"
                        role="treeitem"
                        aria-expanded={!collapsed.has(r.key)}
                        className={styles.editItem}
                        style={{ paddingLeft: 6 }}
                        title={tx(r.label)}
                        onClick={() => toggle(r.key)}
                        data-run-config-drop="root"
                      >
                        <Icon name={collapsed.has(r.key) ? "chevron-right" : "chevron-down"} size={12} />
                        <Icon name={r.icon} size={13} className={styles.chooserIcon} />
                        <span className={clsx(styles.chooserName, styles.editGroupName)}>
                          <T>{r.label}</T>
                        </span>
                      </button>
                    );
                  if (r.type === "folder") {
                    const sel = selection?.type === "folder" && selection.kind === r.kind && selection.name === r.name;
                    return (
                      <button
                        key={r.key}
                        type="button"
                        role="treeitem"
                        aria-selected={sel}
                        aria-expanded={!collapsed.has(r.key)}
                        className={clsx(
                          styles.editItem,
                          sel && styles.editItemSelected,
                          dropFolderKey === r.key && styles.editItemDropTarget,
                        )}
                        style={{ paddingLeft: 22 }}
                        title={r.name}
                        data-run-config-drop="folder"
                        data-run-config-kind={r.kind}
                        data-run-config-folder={r.name}
                        onClick={(e) => {
                          if (e.detail === 0) {
                            setSelection({ type: "folder", kind: r.kind, name: r.name });
                            return;
                          }
                          const rect = e.currentTarget.getBoundingClientRect();
                          if (e.clientX <= rect.left + 34) toggle(r.key);
                          else setSelection({ type: "folder", kind: r.kind, name: r.name });
                        }}
                        onDoubleClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          if (e.clientX > rect.left + 34) toggle(r.key);
                        }}
                      >
                        <span className={styles.editDisclosure} aria-hidden="true">
                          <Icon name={collapsed.has(r.key) ? "chevron-right" : "chevron-down"} size={12} />
                        </span>
                        <Icon name="folder" size={13} className={styles.chooserIcon} />
                        <span className={styles.chooserName}>{r.name}</span>
                      </button>
                    );
                  }
                  const c = r.config;
                  const isTomcat = c.kind === "tomcat";
                  const name = c.name || tx("Unnamed");
                  const target = c.target ? targetName(c, runTargets) : null;
                  const scope = !c.detected && !isTomcat ? (c.local ? "local" : "user") : null;
                  const tomcatNoArtifact =
                    isTomcat &&
                    ((c.params?.deployment ?? "artifact") === "artifact"
                      ? !c.params?.artifact
                      : !c.params?.deploymentPath?.trim());
                  return (
                    <button
                      key={r.key}
                      type="button"
                      role="treeitem"
                      aria-selected={current?.id === c.id}
                      className={clsx(
                        styles.editItem,
                        current?.id === c.id && styles.editItemSelected,
                        draggingConfigId === c.id && styles.editItemDragging,
                      )}
                      style={{ paddingLeft: r.depth === 2 ? 50 : 34 }}
                      onClick={() => setSelection({ type: "config", id: c.id })}
                      title={[name + (target ? ` @ ${target}` : "") + (scope ? ` (${scope})` : ""), commandLine(c)]
                        .filter(Boolean)
                        .join("\n")}
                      draggable={false}
                      onPointerDown={(e) => startPointerDrag(e, c.id)}
                    >
                      <span className={styles.tomcatTreeIconWrap}>
                        <Icon
                          name={configIcon(c)}
                          size={13}
                          className={clsx(styles.chooserIcon, temporary.includes(c.id) && styles.chooserTemporary)}
                        />
                        {tomcatNoArtifact && (
                          <Icon name="close" size={9} className={styles.tomcatTreeErrorBadge} label="Invalid" />
                        )}
                      </span>
                      <span className={styles.chooserName}>{c.name || <T>Unnamed</T>}</span>
                      {target && <span className={clsx(styles.chooserMuted, styles.editTarget)}>@ {target}</span>}
                      {errorsById[c.id] && <Icon name="error" size={12} className={styles.failed} label="Invalid" />}
                      {scope && <span className={styles.chooserMuted}>{scope}</span>}
                    </button>
                  );
                })}
                {draft.length === 0 && (
                  <div className={styles.editEmpty}>
                    <T>No run configurations added.</T>
                    <span>
                      <button type="button" className={styles.noticeLink} onClick={(e) => openAdd(e.currentTarget)}>
                        <T>Add new…</T>
                      </button>{" "}
                      <span className={styles.chooserMuted}>{isMac() ? "⌘N" : "Alt+Insert"}</span>
                    </span>
                  </div>
                )}
              </div>
              <button
                type="button"
                className={clsx(styles.noticeLink, styles.editFooterLink)}
                onClick={() => {
                  setMode("templates");
                  const first = templateTypes[0];
                  setSelection(first ? { type: "template", kind: first.id } : null);
                }}
              >
                <T>Edit configuration templates…</T>
              </button>
              {importSources.map((source) => (
                <button
                  key={source}
                  type="button"
                  className={clsx(styles.noticeLink, styles.editFooterLink, styles.editImportLink)}
                  disabled={importing}
                  onClick={() => void runImport(source, draft)}
                >
                  {importLabel(source)}
                </button>
              ))}
            </>
          ) : (
            <>
              <div className={styles.editToolbar}>
                <span className={styles.formSectionTitle}>
                  <T>Templates</T>
                </span>
              </div>
              <div className={styles.editList} role="listbox" aria-label={tx("Configuration templates")}>
                {templateTypes.map((t) => {
                  const sel = selection?.type === "template" && selection.kind === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="option"
                      aria-selected={sel}
                      className={clsx(styles.editItem, sel && styles.editItemSelected)}
                      onClick={() => setSelection({ type: "template", kind: t.id })}
                    >
                      <Icon name={t.icon} size={13} className={styles.chooserIcon} />
                      <span className={styles.chooserName}>{tx(t.label)}</span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className={clsx(styles.noticeLink, styles.editFooterLink)}
                onClick={() => {
                  setMode("configs");
                  setSelection(draft[0] ? { type: "config", id: draft[0].id } : null);
                }}
              >
                <T>Back to configurations</T>
              </button>
            </>
          )}
        </SplitPanel>
        <SplitHandle aria-label={tx("Run configurations")} />
        <SplitPanel id="run-config-content" minSize="55%" className={styles.editDetails}>
          <div
            className={clsx(
              styles.editForm,
              ((mode === "configs" && (current?.kind === "tomcat" || currentType?.customFormLayout === "full")) ||
                (mode === "templates" && currentTemplateType?.customFormLayout === "full")) &&
                styles.editFormTomcat,
            )}
          >
            {mode === "templates" ? (
              currentTemplate ? (
                <>
                  <div className={styles.notice}>
                    <T>New configurations of this type start with these values.</T>
                  </div>
                  <ConfigForm
                    key={`template:${currentTemplate.kind}`}
                    config={currentTemplate}
                    all={draft}
                    type={currentTemplateType}
                    errors={{}}
                    template
                    modifyRequest={modifyRequest}
                    onChange={updateTemplate}
                  />
                </>
              ) : (
                <div className={styles.editEmpty}>
                  <T>Select a configuration type</T>
                </div>
              )
            ) : current ? (
              <ConfigForm
                key={current.id}
                config={current}
                all={draft}
                type={currentType}
                errors={errors}
                modifyRequest={modifyRequest}
                onChange={replace}
                onFormErrors={(errs) => setFormErrors(current.id, errs)}
              />
            ) : selection?.type === "folder" ? (
              <FolderName
                key={`${selection.kind}:${selection.name}`}
                name={selection.name}
                onRename={(to) => renameFolder(selection.kind, selection.name, to)}
              />
            ) : (
              <div className={styles.editEmpty}>
                <button type="button" className={styles.noticeLink} onClick={(e) => openAdd(e.currentTarget)}>
                  <T>Add new run configuration…</T>
                </button>
                <T>or select run configuration to edit</T>
              </div>
            )}
          </div>
        </SplitPanel>
      </SplitGroup>
      {importFeedback && (
        <div
          className={styles.editFloatingToast}
          onPointerEnter={() => setToastHovered(true)}
          onPointerLeave={() => setToastHovered(false)}
        >
          <Toast
            level={importFeedback.toastLevel}
            title={importFeedback.title}
            body={importFeedback.body}
            onClose={() => setImportFeedback(null)}
          />
        </div>
      )}
    </div>
  );

  if (standalone) {
    return (
      <section
        className={clsx(styles.editWindow, os === "linux" && styles.editWindowEdge)}
        aria-label={tx("Run/Debug Configurations")}
      >
        {ownTitleBar && <TitleBar minimal dialog maximize title={tx("Run/Debug Configurations")} />}
        {splitContent}
        <footer className={styles.editWindowFooter}>
          <div className={styles.editWindowFooterStart}>{footerStart}</div>
          <DialogButtons buttons={dialogButtons} onCancel={() => close(true)} />
        </footer>
        {adding && <AddConfigPopup anchor={adding} onPick={add} onClose={() => setAdding(null)} />}
      </section>
    );
  }

  return (
    <Dialog
      open
      onClose={close}
      title="Run/Debug Configurations"
      width={860}
      resizable="both"
      minWidth={640}
      className={styles.editDialog}
      footerStart={footerStart}
      buttons={dialogButtons}
    >
      {splitContent}
      {adding && <AddConfigPopup anchor={adding} onPick={add} onClose={() => setAdding(null)} />}
    </Dialog>
  );
}

/** Renames on every edit that leaves a name (an emptied field keeps the old one). */
function FolderName({ name, onRename }: { name: string; onRename: (to: string) => void }) {
  const [text, setText] = useState(name);
  return (
    <Field label="Folder name" error={text.trim() ? undefined : "Name is required"}>
      <Input
        aria-label="Folder name"
        value={text}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onBlur={() => text.trim() && text.trim() !== name && onRename(text.trim())}
        onKeyDown={(e) => {
          if (e.key === "Enter" && text.trim() && text.trim() !== name) {
            e.preventDefault();
            onRename(text.trim());
          }
        }}
      />
    </Field>
  );
}
