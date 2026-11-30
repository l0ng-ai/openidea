/** Welcome › Projects: search, New Project / Open / Clone Repository / Remote Development, and the recent projects list. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import clsx from "clsx";
import { executeAction, useActions } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { useRemoteProgress } from "@/platform/remote";
import { stageLabel } from "@/features/remote-dev/model";
import {
  Button,
  HighlightedText,
  Icon,
  IconButton,
  Kbd,
  Menu,
  type MenuItem,
  SearchField,
  Spinner,
  isPopupOpen,
  listNavigate,
  showContextMenu,
  T,
} from "@/ui";
import {
  askRemoveRecent,
  groupMenu,
  HostGroupTitle,
  ProjectBadge,
  recentMenu,
  RemoteHostPill,
  splitRemoteMatch,
  unavailableTitle,
} from "./RecentList";
import {
  openRecent,
  recentRows,
  setGroupExpanded,
  setHostGroupExpanded,
  useRecent,
  type HostGroup,
  type RecentMatch,
  type RecentRow,
} from "./recent";
import { projectWindowOverride } from "@/workbench/projectWindow";
import type { RecentProjectGroup } from "@/platform/ipc";
import styles from "./Welcome.module.css";
import { tx } from "@/platform/i18n";

function HeaderButtons() {
  const canClone = useActions((s) => s.actions.has("vcs.clone"));
  const canRemote = useActions((s) => s.actions.has("remote.connect"));
  const opening = useProject((s) => s.opening);
  const canCreate = useActions((s) => s.actions.has("file.newProject"));
  const openKey = shortcutLabel("file.openProject");
  const [moreOpen, setMoreOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const primary = [
    { id: "file.newProject", label: "New Project", icon: "plus", available: canCreate, disabled: opening },
    {
      id: "file.openProject",
      label: "Open",
      icon: "folder-open",
      title: openKey ? tx`Open (${openKey})` : undefined,
      available: true,
      disabled: opening,
    },
    { id: "vcs.clone", label: "Clone Repository", icon: "branch", available: canClone },
    { id: "remote.connect", label: "Remote Development", icon: "remote", available: canRemote, disabled: opening },
  ];
  const secondary: MenuItem[] = [
    { kind: "action", action: "file.newUntitled", label: "New File", disabled: opening },
    { kind: "action", action: "file.openFile", label: "Open File", disabled: opening },
    { kind: "separator" },
    {
      kind: "action",
      action: "file.importJetBrainsRecentProjects",
      label: "Import Recent Projects from JetBrains IDE…",
      disabled: opening,
    },
  ];
  return (
    <div className={styles.headerButtons} role="group" aria-label={tx("Project actions")}>
      {primary.map(
        ({ id, label, title, icon, available, disabled }) =>
          available && (
            <Button
              key={id}
              size="small"
              icon={icon}
              className={styles.headerAction}
              title={title ?? label}
              aria-label={tx(label)}
              disabled={disabled}
              onClick={() => void executeAction(id)}
            >
              <span className={styles.headerActionLabel}>{tx(label)}</span>
            </Button>
          ),
      )}
      <IconButton
        ref={more}
        icon="more"
        title="More Actions"
        aria-haspopup="menu"
        aria-expanded={moreOpen}
        onClick={() => setMoreOpen((open) => !open)}
      />
      <Menu
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        anchor={more}
        items={secondary}
        placement="bottom-end"
        aria-label="More Actions"
      />
    </div>
  );
}

/** Shown when there are no recent projects (IntelliJ's empty welcome). */
function Landing() {
  const canCreate = useActions((s) => s.actions.has("file.newProject"));
  const canClone = useActions((s) => s.actions.has("vcs.clone"));
  const canRemote = useActions((s) => s.actions.has("remote.connect"));
  const opening = useProject((s) => s.opening);
  const shortcut = shortcutLabel("file.openProject");
  return (
    <div className={styles.landing}>
      <div className={styles.landingTitle}>
        <T>Welcome to OpenIDEA</T>
      </div>
      <p className={styles.landingText}>
        {canCreate && canClone
          ? tx("Create a project, open a folder from disk or clone a repository from version control.")
          : canClone
            ? tx("Open a folder from disk or clone a repository from version control.")
            : tx("Open a folder from disk.")}
        <br />
        <T>You can also drop a folder onto this window.</T>
      </p>
      <div className={styles.landingActions}>
        <button type="button" className={styles.landingAction} onClick={() => void executeAction("file.newUntitled")}>
          <span className={styles.landingIcon}>
            <Icon name="file-new" size={20} />
          </span>
          <T>New File</T>
        </button>
        {canCreate && (
          <button
            type="button"
            className={styles.landingAction}
            disabled={opening}
            onClick={() => void executeAction("file.newProject")}
          >
            <span className={styles.landingIcon}>
              <Icon name="plus" size={20} />
            </span>
            <T>New Project</T>
          </button>
        )}
        <button
          type="button"
          className={styles.landingAction}
          disabled={opening}
          onClick={() => void executeAction("file.openProject")}
        >
          <span className={styles.landingIcon}>
            <Icon name="folder-open" size={20} />
          </span>
          <T>Open</T>
        </button>
        <button type="button" className={styles.landingAction} onClick={() => void executeAction("file.openFile")}>
          <span className={styles.landingIcon}>
            <Icon name="file" size={20} />
          </span>
          <T>Open File</T>
        </button>
        {canClone && (
          <button type="button" className={styles.landingAction} onClick={() => void executeAction("vcs.clone")}>
            <span className={styles.landingIcon}>
              <Icon name="branch" size={20} />
            </span>
            <T>Clone Repository</T>
          </button>
        )}
        {canRemote && (
          <button
            type="button"
            className={styles.landingAction}
            disabled={opening}
            onClick={() => void executeAction("remote.connect")}
          >
            <span className={styles.landingIcon}>
              <Icon name="remote" size={20} />
            </span>
            <T>Remote Development</T>
          </button>
        )}
      </div>
      {shortcut && (
        <div className={styles.landingHint}>
          <T>Open a folder</T> <Kbd>{shortcut}</Kbd>
        </div>
      )}
    </div>
  );
}

/** A project group: click or Enter folds it, its menu renames or removes it. */
function GroupRow({
  group,
  count,
  id,
  selected,
  onSelect,
}: {
  group: RecentProjectGroup;
  count: number;
  id: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div
      ref={ref}
      id={id}
      role="option"
      aria-selected={selected}
      aria-expanded={group.expanded}
      className={clsx(styles.project, styles.group, selected && styles.projectSelected)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        onSelect();
        void setGroupExpanded(group.name, !group.expanded);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect();
        showContextMenu(e, groupMenu(group));
      }}
    >
      <Icon name={group.expanded ? "chevron-down" : "chevron-right"} size={16} />
      <Icon name="folder" size={16} />
      <span className={styles.groupName}>{group.name}</span>
      <span className={styles.groupCount}>{count}</span>
      <IconButton
        icon="more"
        title="Group actions"
        aria-haspopup="menu"
        iconSize={16}
        className={styles.projectMore}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          onSelect();
          const r = e.currentTarget.getBoundingClientRect();
          showContextMenu({ x: r.left, y: r.bottom + 2 }, groupMenu(group));
        }}
      />
    </div>
  );
}

/** A host group (`Local` or a remote target): click or Enter folds its projects. */
function HostGroupRow({
  host,
  count,
  id,
  selected,
  onSelect,
}: {
  host: HostGroup;
  count: number;
  id: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div
      ref={ref}
      id={id}
      role="option"
      aria-selected={selected}
      aria-expanded={host.expanded}
      className={clsx(styles.project, styles.group, selected && styles.projectSelected)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        onSelect();
        setHostGroupExpanded(host.id, !host.expanded);
      }}
    >
      <Icon name={host.expanded ? "chevron-down" : "chevron-right"} size={16} />
      <HostGroupTitle host={host} iconSize={16} />
      <span className={styles.groupCount}>{count}</span>
    </div>
  );
}

function ProjectRow({
  m,
  id,
  selected,
  nested,
  hideHost,
  onSelect,
  onOpen,
}: {
  m: RecentMatch;
  id: string;
  selected: boolean;
  /** Listed under a group. */
  nested?: boolean;
  /** Listed under a host group header that already names the remote host. */
  hideHost?: boolean;
  onSelect: () => void;
  /** Its modifier keys pick the window ({@link projectWindowOverride}). */
  onOpen: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  const opening = useRecent((s) => s.opening === m.project.path);
  // Opening a remote project: which stage of connecting it is at.
  const progress = useRemoteProgress((s) => (opening ? s.progress : null));
  const stage = progress
    ? tx(stageLabel(progress.stage)) + (progress.fraction == null ? "" : ` ${Math.round(progress.fraction * 100)}%`)
    : null;
  const { hostMatch, locationMatch, locationText } = splitRemoteMatch(m);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <div
      ref={ref}
      id={id}
      role="option"
      aria-selected={selected}
      title={unavailableTitle(m.project) ?? m.project.path}
      className={clsx(styles.project, nested && styles.projectNested, selected && styles.projectSelected)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        onSelect();
        onOpen(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onSelect();
        showContextMenu(e, recentMenu(m.project));
      }}
    >
      <ProjectBadge
        name={m.project.name}
        path={m.project.path}
        className={styles.projectBadge}
        missing={!!m.project.missing}
      />
      <span className={styles.projectText}>
        <HighlightedText
          className={clsx(styles.projectName, m.project.missing && styles.unavailable)}
          text={m.project.name}
          indices={m.nameMatch}
          tone="strong"
        />
        {stage ? (
          <span className={styles.projectPath} role="status">
            {stage}
          </span>
        ) : (
          <>
            {!hideHost && m.remote && <RemoteHostPill remote={m.remote} hostMatch={hostMatch} />}
            <HighlightedText className={styles.projectPath} text={locationText} indices={locationMatch} />
          </>
        )}
        {m.project.branch && (
          <span className={styles.projectBranch}>
            <Icon name="branch" size={14} />
            <span className={styles.projectBranchName}>{m.project.branch}</span>
          </span>
        )}
      </span>
      {opening ? (
        <Spinner size={14} className={styles.projectSpinner} />
      ) : (
        <IconButton
          icon="more"
          title="Project actions"
          aria-haspopup="menu"
          iconSize={16}
          className={styles.projectMore}
          tabIndex={-1}
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
            const r = e.currentTarget.getBoundingClientRect();
            showContextMenu({ x: r.left, y: r.bottom + 2 }, recentMenu(m.project));
          }}
        />
      )}
    </div>
  );
}

/** Keys shared by the search field and the list. Returns true when handled. */
export function handleListKey<T>(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "shiftKey">,
  ctx: { items: readonly T[]; current: number; caretAtEnd: boolean },
): { kind: "move"; index: number } | { kind: "open" | "remove" | "menu"; match: T } | null {
  const m = ctx.items[ctx.current];
  if (e.key === "Enter") return m ? { kind: "open", match: m } : null;
  if (m && ((e.key === "Delete" && ctx.caretAtEnd) || (e.key === "Backspace" && e.metaKey)))
    return { kind: "remove", match: m };
  if (m && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) return { kind: "menu", match: m };
  const next = listNavigate(e.key, { items: ctx.items, active: ctx.current, pageSize: 8 });
  return next === null ? null : { kind: "move", index: next };
}

export function ProjectsPage() {
  const projects = useRecent((s) => s.projects);
  const groups = useRecent((s) => s.groups);
  const collapsedHosts = useRecent((s) => s.collapsedHosts);
  const loaded = useRecent((s) => s.loaded);
  const home = useRecent((s) => s.home);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const items = useMemo(
    () => recentRows(projects, groups, query, home, collapsedHosts),
    [projects, groups, query, home, collapsedHosts],
  );
  const current = Math.max(0, Math.min(active, items.length - 1));

  if (!loaded) return null;
  if (projects.length === 0) return <Landing />;

  const optionId = (i: number) => `${baseId}-p${i}`;

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const input = e.target instanceof HTMLInputElement ? e.target : null;
    const caretAtEnd =
      !input || (input.selectionStart === input.value.length && input.selectionEnd === input.value.length);
    const row = items[current];
    // A group folds with ← / → (and Enter, below), like a tree node.
    if ((!input || !input.value) && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      if (row?.kind === "group") {
        e.preventDefault();
        void setGroupExpanded(row.group.name, e.key === "ArrowRight");
        return;
      }
      if (row?.kind === "host") {
        e.preventDefault();
        setHostGroupExpanded(row.host.id, e.key === "ArrowRight");
        return;
      }
    }
    const r = handleListKey(e, { items, current, caretAtEnd });
    if (!r) {
      // Typing in the list goes to the search field.
      if (!input && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setQuery((q) => q + e.key);
        setActive(0);
        search.current?.focus();
      }
      return;
    }
    e.preventDefault();
    if (r.kind === "move") {
      setActive(r.index);
      return;
    }
    const match: RecentRow = r.match;
    if (match.kind === "group") {
      if (r.kind === "open") void setGroupExpanded(match.group.name, !match.group.expanded);
      else if (r.kind === "menu") {
        const el = document.getElementById(optionId(current))?.getBoundingClientRect();
        showContextMenu({ x: (el?.right ?? 0) - 40, y: (el?.top ?? 0) + 24 }, groupMenu(match.group));
      }
      return;
    }
    if (match.kind === "host") {
      if (r.kind === "open") setHostGroupExpanded(match.host.id, !match.host.expanded);
      return;
    }
    if (r.kind === "open") void openRecent(match.m.project, projectWindowOverride(e));
    else if (r.kind === "remove") void askRemoveRecent(match.m.project);
    else {
      const el = document.getElementById(optionId(current))?.getBoundingClientRect();
      showContextMenu({ x: (el?.right ?? 0) - 40, y: (el?.top ?? 0) + 24 }, recentMenu(match.m.project));
    }
  };

  return (
    <div className={styles.projects}>
      <div className={styles.header}>
        <SearchField
          ref={search}
          variant="bare"
          value={query}
          onChange={(q) => {
            setQuery(q);
            setActive(0);
          }}
          placeholder="Search projects"
          aria-label="Search projects"
          aria-controls={`${baseId}-list`}
          aria-activedescendant={items.length ? optionId(current) : undefined}
          autoFocus={!isPopupOpen()}
          data-autofocus
          onKeyDown={onKeyDown}
          className={styles.search}
        />
        <HeaderButtons />
      </div>
      <div
        id={`${baseId}-list`}
        role="listbox"
        aria-label={tx("Recent projects")}
        tabIndex={-1}
        className={styles.projectList}
        onKeyDown={onKeyDown}
      >
        {items.map((row, i) =>
          row.kind === "group" ? (
            <GroupRow
              key={`group:${row.group.name}`}
              group={row.group}
              count={row.count}
              id={optionId(i)}
              selected={i === current}
              onSelect={() => setActive(i)}
            />
          ) : row.kind === "host" ? (
            <HostGroupRow
              key={`host:${row.host.id}`}
              host={row.host}
              count={row.count}
              id={optionId(i)}
              selected={i === current}
              onSelect={() => setActive(i)}
            />
          ) : (
            <ProjectRow
              key={row.m.project.path}
              m={row.m}
              id={optionId(i)}
              selected={i === current}
              nested={row.group !== null || row.hostGroup != null}
              hideHost={row.hostGroup != null}
              onSelect={() => setActive(i)}
              onOpen={(e) => void openRecent(row.m.project, projectWindowOverride(e))}
            />
          ),
        )}
        {items.length === 0 && (
          <div className={styles.noMatches}>
            <T>No matching projects</T>
          </div>
        )}
      </div>
    </div>
  );
}
