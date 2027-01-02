import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { PhoneLinkStatus } from "@/phone/PhoneLinkStatus";
import { useFormFactor } from "@/platform/formFactor";
import { groupProjects } from "@/platform/projectList";
import { phoneServes } from "@/phone/route";
import { onPhoneProjectsChanged } from "@/phone/project";
import { executeAction, useActions } from "@/platform/actions";
import { call, commands, isTauri, type OpenProject } from "@/platform/ipc";
import {
  HighlightedText,
  Icon,
  IconButton,
  PickerPopup,
  pointerRests,
  SearchField,
  showContextMenu,
  type IconName,
  T,
} from "@/ui";
import type { ProjectPopupProps } from "@/workbench/contributions";
import { askRemoveRecent, openProjectMenu, ProjectBadge, recentMenu, unavailableTitle } from "./RecentList";
import { RemoteKindTag } from "@/workbench/ProjectBadge";
import { filterRecent, loadRecent, openRecent, useRecent, type RecentMatch } from "./recent";
import styles from "./ProjectPopup.module.css";
import { tx } from "@/platform/i18n";
import { parseRemoteLocation } from "@/platform/remote";
import { projectWindowOverride, requestProjectWindow, type ProjectWindowOverride } from "@/workbench/projectWindow";

type Entry =
  | { kind: "action"; id: string; label: string; icon: IconName }
  | { kind: "project"; open: boolean; m: RecentMatch };

const ACTIONS: { id: string; label: string; icon: IconName }[] = [
  { id: "phone.projectsAndConnections", label: "Switch Project…", icon: "remote" },
  { id: "file.newProject", label: "New Project…", icon: "plus" },
  { id: "file.openProject", label: "Open…", icon: "open" },
  { id: "vcs.clone", label: "Clone Repository…", icon: "branch" },
  { id: "remote.connect", label: "Remote Development…", icon: "remote" },
  { id: "phone.closeProject", label: "Close Project", icon: "close" },
];

function useOpenProjects(): OpenProject[] {
  const [open, setOpen] = useState<OpenProject[]>([]);
  useEffect(() => {
    let request = 0;
    const load = () => {
      const id = ++request;
      void loadRecent();
      if (!isTauri()) return;
      void call(commands.windowOpenProjects())
        .then((list) => id === request && setOpen(list))
        .catch(() => undefined);
    };
    // On the phone the desktop says when a project opens or closes there.
    const off = import.meta.env.VITE_OPENIDEA_PHONE ? onPhoneProjectsChanged(load) : undefined;
    load();
    return () => {
      request++;
      off?.();
    };
  }, []);
  return open;
}

/**
 * The title bar project widget's popup: actions, open projects and a flat recent list; type to filter.
 */
export function ProjectPopup({ anchor, onClose }: ProjectPopupProps) {
  const actions = useActions((s) => s.actions);
  const recent = useRecent((s) => s.projects);
  const home = useRecent((s) => s.home);
  const openProjects = useOpenProjects();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const canClose = !!import.meta.env.VITE_OPENIDEA_PHONE && phoneServes("mobile_close_project");

  const entries = useMemo<Entry[]>(() => {
    const groups = groupProjects(recent, openProjects);
    const open = filterRecent(groups.open, query, home).map((m) => ({
      kind: "project" as const,
      open: true,
      m,
    }));
    const rest = filterRecent(groups.recent, query, home).map((m) => ({ kind: "project" as const, open: false, m }));
    const acts = query ? [] : ACTIONS.filter((a) => actions.has(a.id)).map((a) => ({ kind: "action" as const, ...a }));
    return [...acts, ...open, ...rest];
  }, [actions, recent, home, openProjects, query]);
  const current = Math.min(active, entries.length - 1);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  /** `override`: the window a modifier key picked ({@link projectWindowOverride}). */
  const activate = (e: Entry | undefined, override: ProjectWindowOverride | null = null) => {
    if (!e) return;
    onClose();
    if (e.kind === "action") void executeAction(e.id);
    // An open project goes to its window; the phone opens it alongside the desktop's.
    else if (e.open && !import.meta.env.VITE_OPENIDEA_PHONE && !parseRemoteLocation(e.m.project.path))
      void requestProjectWindow(e.m.project.path, false)
        .then((outcome) => outcome.kind === "current" && openRecent(e.m.project, override))
        .catch(() => undefined);
    // Opening a remote location focuses the window already connected to it.
    else void openRecent(e.m.project, override);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
    const editing = e.target instanceof HTMLInputElement;
    const n = entries.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (n) setActive((current + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (!editing && (e.key === "Home" || e.key === "End")) {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : n - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      activate(entries[current], projectWindowOverride(e));
    } else if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
      setActive(0);
    } else if (editing) return;
    else if (e.key === "Backspace" && query) {
      e.preventDefault();
      setQuery((q) => (e.metaKey ? "" : q.slice(0, -1)));
      setActive(0);
    } else if (e.key === "Delete" || (e.key === "Backspace" && e.metaKey)) {
      const entry = entries[current];
      if (entry?.kind === "project" && !entry.open) {
        e.preventDefault();
        void askRemoveRecent(entry.m.project, onClose);
      }
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && (query || e.key !== " ")) {
      e.preventDefault();
      const ch = e.key;
      setQuery((q) => q + ch);
      setActive(0);
    }
  };

  const firstOpen = entries.findIndex((e) => e.kind === "project" && e.open);
  const firstRecent = entries.findIndex((e) => e.kind === "project" && !e.open);

  return (
    <PickerPopup open anchor={anchor} onClose={onClose} role="dialog" aria-label="Projects" className={styles.popup}>
      {phone && (
        <SearchField
          className={styles.phoneSearch}
          value={query}
          placeholder="Search projects"
          aria-label="Search projects"
          onChange={(value) => {
            setQuery(value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      )}
      <div
        ref={listRef}
        tabIndex={canClose || phone ? 0 : -1}
        data-autofocus
        onKeyDown={onKeyDown}
        className={styles.inner}
        role="listbox"
        aria-label={tx("Projects")}
      >
        {!phone && query && (
          <div className={styles.search} aria-live="polite">
            <Icon name="search" size={14} />
            <span>{query}</span>
          </div>
        )}
        {entries.map((e, i) => (
          <div key={e.kind === "action" ? e.id : `${e.open}:${e.m.project.path}`} className={styles.group}>
            {i === firstOpen && (
              <Header first={i === 0}>
                <T>Open Projects</T>
              </Header>
            )}
            {i === firstRecent && (
              <Header first={i === 0}>
                <T>Recent Projects</T>
              </Header>
            )}
            <div
              role="option"
              aria-selected={i === current}
              data-index={i}
              className={clsx(styles.row, e.kind === "project" && styles.projectRow, i === current && styles.active)}
              onMouseMove={(ev) => i !== current && !pointerRests(ev) && setActive(i)}
              onClick={(ev) => activate(e, projectWindowOverride(ev))}
              onContextMenu={(ev) => {
                if (e.kind !== "project") return;
                // Not the title bar's own menu: the popup sits inside it.
                ev.preventDefault();
                setActive(i);
                // An open project is switched to, not opened or removed: its folder actions, colour and icon.
                showContextMenu(ev, e.open ? openProjectMenu(e.m.project) : recentMenu(e.m.project, onClose, onClose));
              }}
            >
              {e.kind === "action" ? (
                <>
                  <Icon name={e.icon} size={16} className={styles.actionIcon} />
                  <span className={styles.label}>{tx(e.label)}</span>
                </>
              ) : (
                <>
                  <ProjectRow m={e.m} active={i === current} closed={canClose && !e.open} />
                  {canClose && e.open && (
                    <IconButton
                      icon="close"
                      className={styles.close}
                      title={tx("Close Project")}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onClose();
                        void executeAction("phone.closeProject", e.m.project);
                      }}
                    />
                  )}
                </>
              )}
            </div>
          </div>
        ))}
        {query && !entries.length && (
          <div className={styles.empty}>
            <T>No matching projects</T>
          </div>
        )}
      </div>
      {import.meta.env.VITE_OPENIDEA_PHONE && <PhoneLinkStatus />}
    </PickerPopup>
  );
}

function Header({ first, children }: { first: boolean; children: ReactNode }) {
  return (
    <>
      {!first && <div className={styles.separator} role="separator" />}
      <div className={styles.header}>{children}</div>
    </>
  );
}

function ProjectRow({ m, active, closed = false }: { m: RecentMatch; active: boolean; closed?: boolean }) {
  return (
    <>
      <ProjectBadge
        name={m.project.name}
        path={m.project.path}
        className={styles.badge}
        missing={!!m.project.missing}
      />
      <span
        className={styles.text}
        title={unavailableTitle(m.project) ?? (m.remote ? `${m.remote.kindLabel}: ${m.displayPath}` : undefined)}
      >
        <span className={styles.top}>
          <HighlightedText
            className={clsx(styles.name, (m.project.missing || closed) && styles.unavailable)}
            text={m.project.name}
            indices={m.nameMatch}
            tone={active ? "accent" : "strong"}
          />
          {m.remote && <RemoteKindTag kind={m.remote.kind} label={m.remote.kindLabel} />}
        </span>
        <HighlightedText className={styles.path} text={m.displayPath} indices={m.pathMatch} />
        {m.project.branch && (
          <span className={styles.metadata}>
            <Icon name="branch" size={12} />
            <span className={styles.ellipsis}>{m.project.branch}</span>
            {m.project.worktreeOf && (
              <span className={clsx(styles.ellipsis, styles.worktree)}>{tx`Worktree of ${m.project.worktreeOf}`}</span>
            )}
          </span>
        )}
      </span>
    </>
  );
}
