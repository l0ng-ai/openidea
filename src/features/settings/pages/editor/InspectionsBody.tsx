/**
 * Editor › Inspections: IDEA's inspection profile editor. `Default` is stored
 * in the IDE settings, `Project Default` in the project; copies (gear menu:
 * Duplicate / Copy to IDE·Project / Rename / Delete) at either level. The
 * chosen one is in effect for the project (editor highlighting, Problems,
 * Inspect Code).
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import {
  BUILTIN_INSPECTIONS,
  copyProfileName,
  effectiveProfileId,
  inspectionOption,
  listProfiles,
  overridesOf,
  profileDescription,
  profileLabel,
  profileLocation,
  seenDiagnosticCodes,
  useProducerNames,
  validateProfileName,
  type CustomProfiles,
  type InspectionLevel,
  type InspectionSettingsValid,
  type ProfileId,
  type ProfileLevel,
  type ProfileOverrides,
} from "@/platform/inspections";
import { readDesktopText, writeDesktopText } from "@/platform/desktopFiles";
import { notifications } from "@/workbench/contributions";
import { ask, confirm, showError } from "@/workbench/messages";
import {
  Checkbox,
  Dialog,
  IconButton,
  Input,
  SearchField,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Tree,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import { useSetting } from "../../components/context";
import { useSettingsDialog } from "../../model/staging";
import { useProject } from "@/platform/project";
import {
  AS_REPORTED,
  LEVEL_OPTIONS,
  SEVERITY_FILTER_OPTIONS,
  buildInspectionTree,
  cachedInspectionLanguages,
  canResetToEmpty,
  checkState,
  copyProfile,
  defaultSeverityOf,
  deleteProfile,
  emptyProfileOverrides,
  exportInspectionProfile,
  filterInspectionTree,
  importProfile,
  isEnabled,
  loadInspectionLanguages,
  parseInspectionProfile,
  pathToInspection,
  reconcileGroupFilter,
  renameProfile,
  setEnabled,
  setLevel,
  setOption,
  setProfileDescription,
  withProfileOverrides,
  type InspectionNode,
  type LanguageServers,
  type ParsedInspectionProfile,
  type SeverityFilter,
} from "./inspectionsModel";
import styles from "./Inspections.module.css";
import { tx, txPart } from "@/platform/i18n";
import { useLanguageListVersion } from "@/platform/languageList";

function useLanguages(): { languages: LanguageServers[]; loaded: boolean } {
  const [languages, setLanguages] = useState<LanguageServers[]>(() => cachedInspectionLanguages());
  const [loadedVersion, setLoadedVersion] = useState<number | null>(null);
  const version = useLanguageListVersion((s) => s.version);
  useEffect(() => {
    let alive = true;
    void loadInspectionLanguages().then(
      (l) => {
        if (!alive) return;
        setLanguages(l);
        setLoadedVersion(version);
      },
      () => {
        if (alive) setLoadedVersion(version);
      },
    );
    return () => {
      alive = false;
    };
  }, [version]);
  return { languages, loaded: loadedVersion === version };
}

function expandableKeys(nodes: readonly InspectionNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.children.length) out.add(n.key);
    expandableKeys(n.children, out);
  }
  return out;
}

export function InspectionsPage() {
  const pageRef = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const measure = () => setStacked(page.clientWidth < 560);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    return () => observer.disconnect();
  }, []);

  const hasProject = useProject((s) => !!s.project);
  const newProjects = useSettingsDialog((s) => s.newProjects);
  const projectAvailable = hasProject && !newProjects;
  const [chosen, setChosen] = useSetting<ProfileId>("inspections.profile", projectAvailable ? "project" : "global");
  const [ideOverrides, setIde] = useSetting<ProfileOverrides>("inspections.default", "global");
  const [projectOverrides, setProject] = useSetting<ProfileOverrides>("inspections.project", "project");
  const [ideProfiles, setIdeProfiles] = useSetting<CustomProfiles>("inspections.ideProfiles", "global");
  const [projectProfiles, setProjectProfiles] = useSetting<CustomProfiles>("inspections.projectProfiles", "project");
  const [defaultDescription, setDefaultDescription] = useSetting<string>("inspections.defaultDescription", "global");
  const [projectDescription, setProjectDescription] = useSetting<string>("inspections.projectDescription", "project");
  const settings: InspectionSettingsValid = {
    profile: chosen,
    default: ideOverrides,
    project: projectOverrides,
    defaultDescription,
    projectDescription,
    ideProfiles,
    projectProfiles,
  };
  const profileId = effectiveProfileId(settings, projectAvailable);
  const location = profileLocation(profileId);
  const overrides = overridesOf(settings, profileId);
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null);
  const descriptionId = useId();

  /** Stages the parts of `next` that changed. */
  const apply = (next: InspectionSettingsValid) => {
    if (next.default !== settings.default) setIde(next.default);
    if (next.project !== settings.project) setProject(next.project);
    if (next.ideProfiles !== settings.ideProfiles) setIdeProfiles(next.ideProfiles);
    if (next.projectProfiles !== settings.projectProfiles) setProjectProfiles(next.projectProfiles);
    if (next.defaultDescription !== settings.defaultDescription) setDefaultDescription(next.defaultDescription);
    if (next.projectDescription !== settings.projectDescription) setProjectDescription(next.projectDescription);
    if (next.profile !== settings.profile) setChosen(next.profile);
  };
  const setOverrides = (o: ProfileOverrides) => apply(withProfileOverrides(settings, profileId, o));

  // Derived before the tree memos: the compiler sees `settings`-taking calls as possible
  // mutations of `overrides`, which would invalidate the manual memoization below.
  const profiles = listProfiles(settings, projectAvailable);
  const profileOptions = profiles.map((p) => ({
    value: p.id,
    label: p.label,
    detail: p.level === "project" ? "Project" : "IDE",
  }));
  const label = profileLabel(settings, profileId);
  const otherLevel: ProfileLevel = location.level === "project" ? "ide" : "project";
  const isCopy = location.key !== null;

  const { languages, loaded: languagesLoaded } = useLanguages();
  const seen = useMemo(() => seenDiagnosticCodes(), []);
  const producerNames = useProducerNames((s) => s.names);
  const allOverrides = useMemo(
    () => [
      ideOverrides,
      projectOverrides,
      ...Object.values(ideProfiles).map((p) => p.overrides),
      ...Object.values(projectProfiles).map((p) => p.overrides),
    ],
    [ideOverrides, projectOverrides, ideProfiles, projectProfiles],
  );
  const tree = useMemo(
    () => buildInspectionTree(languages, seen, allOverrides, producerNames),
    [languages, seen, allOverrides, producerNames],
  );
  const [query, setQuery] = useState("");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [groupFilter, setGroupFilter] = useState("");
  const activeGroupFilter = reconcileGroupFilter(tree, groupFilter);
  const roots = useMemo(
    () => filterInspectionTree(tree, query, { overrides, severity: severityFilter, group: activeGroupFilter }),
    [tree, query, overrides, severityFilter, activeGroupFilter],
  );
  const groupOptions = useMemo(
    () => [{ value: "", label: "All groups" }, ...tree.map((g) => ({ value: g.name, label: g.name }))],
    [tree],
  );
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const filtering = !!query.trim() || severityFilter !== "all" || !!activeGroupFilter;
  const expanded = useMemo(() => (filtering ? expandableKeys(roots) : expandedKeys), [filtering, roots, expandedKeys]);
  const [selected, setSelected] = useState<InspectionNode | null>(null);

  // Opened as `editor.inspections#<id>` (Edit inspection profile setting): select that inspection.
  const focus = useSettingsDialog((s) => s.focus);
  const treeRef = useRef<TreeHandle | null>(null);
  const reveal = useRef<string | null>(null);
  useEffect(() => {
    const path = focus ? pathToInspection(tree, focus) : null;
    if (!path) return;
    // Expand first; the effect below selects the row once it is rendered.
    const frame = requestAnimationFrame(() => {
      reveal.current = path[path.length - 1]!;
      setQuery("");
      setSeverityFilter("all");
      setGroupFilter("");
      setExpandedKeys((prev) => new Set([...prev, ...path.slice(0, -1)]));
      useSettingsDialog.setState({ focus: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, tree]);
  useEffect(() => {
    if (!reveal.current) return;
    treeRef.current?.reveal(reveal.current);
    reveal.current = null;
  }, [expanded]);

  const resetToEmptyDisabled = useMemo(
    () => !canResetToEmpty(languagesLoaded, overrides, tree, languages),
    [languagesLoaded, overrides, tree, languages],
  );

  const confirmDelete = async () => {
    if (!(await confirm({ title: "Delete Profile", message: tx`Delete inspection profile '${label}'?`, ok: "Delete" })))
      return;
    apply(deleteProfile(settings, profileId));
  };

  const importProfileFile = async () => {
    const { open } = await import("@/platform/dialog");
    const path = await open({
      multiple: false,
      filters: [{ name: tx("OpenIDEA Inspection Profile"), extensions: ["json"] }],
    });
    if (!path) return;
    let parsed: ParsedInspectionProfile;
    try {
      parsed = parseInspectionProfile(await readDesktopText(path));
    } catch (e) {
      await showError(tx("Import Inspection Profile"), e instanceof Error ? e.message : String(e));
      return;
    }
    const level: ProfileLevel = "ide";
    let replace = false;
    if (validateProfileName(parsed.name, level, settings)) {
      const exists = Object.values(settings.ideProfiles).some((p) => p.name === parsed.name);
      const { button } = await ask({
        title: tx("Import Inspection Profile"),
        body: tx`A profile named '${parsed.name}' already exists.`,
        buttons: [
          ...(exists ? [{ id: "overwrite", label: tx("Overwrite") }] : []),
          { id: "both", label: tx("Keep Both"), primary: true },
        ],
      });
      if (button !== "overwrite" && button !== "both") return;
      replace = button === "overwrite";
    }
    apply(importProfile(settings, parsed, level, replace));
  };

  const exportProfileFile = async () => {
    const { save } = await import("@/platform/dialog");
    const path = await save({
      title: tx("Export Inspection Profile"),
      defaultPath: `${label.replace(/[/\\:*?"<>|]/g, "_")}.json`,
      filters: [{ name: tx("OpenIDEA Inspection Profile"), extensions: ["json"] }],
    });
    if (!path) return;
    try {
      await writeDesktopText(path, exportInspectionProfile(settings, profileId));
      notifications().notify({
        level: "info",
        title: tx("Inspection profile exported"),
        body: path,
        key: "inspectionProfile.export",
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot export inspection profile"),
        body: e instanceof Error ? e.message : String(e),
        key: "inspectionProfile.export",
      });
    }
  };

  const gearMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const items: MenuItem[] = [
      {
        label: "Duplicate…",
        icon: "copy",
        run: () =>
          setNameDialog({
            mode: "copy",
            level: location.level,
            initial: copyProfileName(label, location.level, settings),
          }),
      },
      {
        label: otherLevel === "project" ? "Copy to Project…" : "Copy to IDE…",
        disabled: otherLevel === "project" && !projectAvailable,
        run: () =>
          setNameDialog({
            mode: "copy",
            level: otherLevel,
            initial: validateProfileName(label, otherLevel, settings)
              ? copyProfileName(label, otherLevel, settings)
              : label,
          }),
      },
      {
        label: "Rename…",
        icon: "edit",
        disabled: !isCopy,
        run: () => setNameDialog({ mode: "rename", level: location.level, initial: label }),
      },
      { kind: "separator" },
      { label: "Import Profile…", run: () => void importProfileFile() },
      { label: "Export Profile…", run: () => void exportProfileFile() },
      { kind: "separator" },
      {
        label: "Restore Defaults",
        icon: "undo",
        disabled: !Object.keys(overrides).length,
        run: () => setOverrides({}),
      },
      {
        label: "Reset to Empty",
        icon: "minus",
        disabled: resetToEmptyDisabled,
        run: () => setOverrides(emptyProfileOverrides(tree, overrides, languages)),
      },
      // Default and Project Default cannot be deleted.
      ...(isCopy
        ? ([
            { kind: "separator" },
            { label: "Delete", icon: "trash", danger: true, run: () => void confirmDelete() },
          ] satisfies MenuItem[])
        : []),
    ];
    showContextMenu({ x: r.left, y: r.bottom + 2 }, items);
  };

  return (
    <div ref={pageRef} className={styles.page}>
      <div className={styles.profileRow}>
        <div className={styles.profileControls}>
          <span>
            <T>Profile:</T>
          </span>
          <Select
            className={styles.profileSelect}
            aria-label="Inspection profile"
            value={profileId}
            options={profileOptions}
            onChange={(v) => setChosen(v)}
            disabled={profileOptions.length < 2}
          />
          <IconButton icon="settings" title="Profile Actions" onClick={gearMenu} />
        </div>
        <span className={styles.profileLevel}>
          <T>{location.level === "project" ? "Stored in Project" : "Stored in IDE"}</T>
        </span>
      </div>

      <div className={styles.descriptionRow}>
        <label htmlFor={descriptionId}>
          <T>Description:</T>
        </label>
        <Input
          id={descriptionId}
          className={styles.descriptionInput}
          value={profileDescription(settings, profileId)}
          placeholder="Profile description"
          onChange={(e) => apply(setProfileDescription(settings, profileId, e.target.value))}
        />
      </div>

      <div className={styles.toolbar}>
        <SearchField
          className={styles.search}
          value={query}
          onChange={setQuery}
          placeholder="Search inspections"
          aria-label="Search inspections"
        />
        <Select
          className={styles.filterSelect}
          aria-label="Severity filter"
          value={severityFilter}
          options={SEVERITY_FILTER_OPTIONS}
          onChange={setSeverityFilter}
        />
        <Select
          className={styles.filterSelect}
          aria-label="Group filter"
          value={activeGroupFilter}
          options={groupOptions}
          onChange={setGroupFilter}
        />
        <IconButton icon="expand-all" title="Expand All" onClick={() => setExpandedKeys(expandableKeys(tree))} />
        <IconButton icon="collapse-all" title="Collapse All" onClick={() => setExpandedKeys(new Set())} />
        <IconButton
          icon="refresh"
          title="Reset to Default"
          disabled={!selected?.id || !overrides[selected.id]}
          onClick={() => {
            if (!selected?.id) return;
            const next = { ...overrides };
            delete next[selected.id];
            setOverrides(next);
          }}
        />
      </div>

      <SplitGroup
        id="inspection-panes"
        className={styles.split}
        orientation={stacked ? "vertical" : "horizontal"}
        storageKey="openidea.settings.inspections.layout"
      >
        <SplitPanel
          id="inspection-tree"
          defaultSize="50%"
          minSize="35%"
          className={styles.treeWrap}
          onKeyDown={(e) => {
            // Space toggles the selected inspection, as in IDEA.
            if (e.key !== " " || !selected || (e.target as HTMLElement).tagName === "INPUT") return;
            e.preventDefault();
            setOverrides(setEnabled(overrides, selected, checkState(overrides, selected) !== "on", tree));
          }}
        >
          <Tree<InspectionNode>
            aria-label="Inspections"
            handleRef={treeRef}
            roots={roots}
            getKey={(n) => n.key}
            getLabel={(n) => n.name}
            getChildren={(n) => (n.children.length ? n.children : undefined)}
            isExpandable={(n) => n.children.length > 0}
            expanded={expanded}
            onExpandedChange={(_set, node, isExpanded) => {
              if (filtering) return;
              setExpandedKeys((prev) => {
                const next = new Set(prev);
                if (isExpanded) next.add(node.key);
                else next.delete(node.key);
                return next;
              });
            }}
            multiSelect={false}
            speedSearch={false}
            onSelectionChange={(_sel, node) => setSelected(node)}
            renderNode={(n) => (
              <InspectionRow
                node={n}
                overrides={overrides}
                onToggle={(on) => setOverrides(setEnabled(overrides, n, on, tree))}
              />
            )}
            empty={
              <div className={styles.empty}>
                <T>Nothing to show</T>
              </div>
            }
          />
        </SplitPanel>
        <SplitHandle aria-label={tx("Resize inspection panes")} />
        <SplitPanel id="inspection-details" defaultSize="50%" minSize="35%">
          <Details node={selected} overrides={overrides} onChange={setOverrides} />
        </SplitPanel>
      </SplitGroup>

      {nameDialog && (
        <ProfileNameDialog
          title={nameDialog.mode === "rename" ? "Rename Profile" : "Copy Profile"}
          initial={nameDialog.initial}
          validate={(name) =>
            validateProfileName(name, nameDialog.level, settings, nameDialog.mode === "rename" ? profileId : undefined)
          }
          onCancel={() => setNameDialog(null)}
          onSubmit={(name) => {
            apply(
              nameDialog.mode === "rename"
                ? renameProfile(settings, profileId, name)
                : copyProfile(settings, profileId, name, nameDialog.level),
            );
            setNameDialog(null);
          }}
        />
      )}
    </div>
  );
}

interface NameDialogState {
  mode: "copy" | "rename";
  /** Level the (new) profile is stored at. */
  level: ProfileLevel;
  initial: string;
}

function ProfileNameDialog({
  title,
  initial,
  validate,
  onCancel,
  onSubmit,
}: {
  title: string;
  initial: string;
  validate: (name: string) => string | null;
  onCancel: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(initial);
  const id = useId();
  const error = validate(name);
  const submit = () => !error && onSubmit(name.trim());
  return (
    <Dialog
      open
      onClose={onCancel}
      title={title}
      width={380}
      buttons={[
        { label: "OK", role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.nameBody}>
        <div className={styles.nameRow}>
          <label htmlFor={id}>
            <T>Name:</T>
          </label>
          <Input
            id={id}
            autoFocus
            value={name}
            invalid={!!error}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
        </div>
        {error && name.trim() !== "" && <div className={styles.nameError}>{error}</div>}
      </div>
    </Dialog>
  );
}

function InspectionRow({
  node,
  overrides,
  onToggle,
}: {
  node: InspectionNode;
  overrides: ProfileOverrides;
  onToggle: (on: boolean) => void;
}) {
  const state = checkState(overrides, node);
  const level = node.id ? overrides[node.id]?.severity : undefined;
  const levelLabel = level ? LEVEL_OPTIONS.find((o) => o.value === level)?.label : undefined;
  return (
    <span className={styles.row}>
      <span className={clsx(styles.name, !node.id && styles.groupName, state === "off" && styles.off)}>
        <T>{node.name}</T>
      </span>
      {levelLabel && <span className={styles.level}>{levelLabel}</span>}
      <span className={styles.check}>
        <Checkbox
          checked={state === "on"}
          indeterminate={state === "mixed"}
          onChange={() => onToggle(state !== "on")}
          aria-label={tx`Enable ${txPart(node.name)}`}
        />
      </span>
    </span>
  );
}

function Details({
  node,
  overrides,
  onChange,
}: {
  node: InspectionNode | null;
  overrides: ProfileOverrides;
  onChange: (o: ProfileOverrides) => void;
}) {
  const id = node?.id;
  const defaultLevel = id ? defaultSeverityOf(id) : undefined;
  const severityOptions = defaultLevel ? LEVEL_OPTIONS.slice(1) : LEVEL_OPTIONS;
  const description = (
    <p className={styles.description}>
      <T>{node?.description ?? "Select an inspection to see its description and change its severity."}</T>
    </p>
  );
  return (
    <section className={styles.details} aria-label={tx("Inspection details")}>
      {node && (
        <h3 className={styles.detailTitle}>
          <T>{node.name}</T>
        </h3>
      )}
      {id ? (
        <SplitGroup id="inspection-rule" className={styles.split} orientation="vertical">
          <SplitPanel id="inspection-description" defaultSize="45%" minSize="25%">
            <div className={styles.descriptionPane}>{description}</div>
          </SplitPanel>
          <SplitHandle aria-label={tx("Resize inspection description")} />
          <SplitPanel id="inspection-options" defaultSize="55%" minSize="25%">
            <div className={styles.optionsPane}>
              <div className={styles.severityRow}>
                <span>
                  <T>Severity:</T>
                </span>
                <Select
                  className={styles.levelSelect}
                  aria-label="Severity"
                  value={overrides[id]?.severity ?? defaultLevel ?? AS_REPORTED}
                  options={severityOptions}
                  disabled={!isEnabled(overrides, id)}
                  onChange={(v) =>
                    onChange(setLevel(overrides, id, v === AS_REPORTED ? undefined : (v as InspectionLevel)))
                  }
                />
              </div>
              <InspectionOptions id={id} overrides={overrides} onChange={onChange} />
            </div>
          </SplitPanel>
        </SplitGroup>
      ) : (
        <div className={styles.descriptionPane}>{description}</div>
      )}
    </section>
  );
}

/** The inspection's own options (Typo: Process code / literals / comments). */
function InspectionOptions({
  id,
  overrides,
  onChange,
}: {
  id: string;
  overrides: ProfileOverrides;
  onChange: (o: ProfileOverrides) => void;
}) {
  const specs = BUILTIN_INSPECTIONS.find((b) => b.id === id)?.options;
  if (!specs?.length) return null;
  return (
    <fieldset className={styles.options} disabled={!isEnabled(overrides, id)}>
      <legend>
        <T>Options</T>
      </legend>
      {specs.map((o) => (
        <Checkbox
          key={o.key}
          label={o.label}
          checked={inspectionOption(overrides, id, o.key)}
          onChange={(on) => onChange(setOption(overrides, id, o.key, on))}
        />
      ))}
    </fieldset>
  );
}
