/** Status bar widgets of the active text editor (design footer). */
import { Fragment, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import clsx from "clsx";
import { useShallow } from "zustand/react/shallow";
import { sourceOriginArchiveName, sourceOriginArchiveRoot, useLibrarySourceOrigin } from "@/platform/libraryOrigin";
import { executeAction } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import { basename, dirname, projectFolder, relativePath, useProject } from "@/platform/project";
import { call, commands, type LineEnding, type OutlineItem } from "@/platform/ipc";
import {
  BarButton,
  Button,
  Dialog,
  Icon,
  Menu,
  Popup,
  SelectListbox,
  showContextMenu,
  badgeKind,
  fileIconName,
  lazyComponent,
  revealHorizontally,
  type MenuItem,
} from "@/ui";
import {
  notifications,
  projectItemMenu,
  useEditorNavigation,
  useProjectViewLead,
  useProjectViewRoots,
} from "@/workbench/contributions";
import { useDistractionFree } from "@/workbench/distractionFree";
import { useFilePresentation } from "@/ui/filePresentation";
import { ENCODING_CHOICES, editorPrefs, useEditorPrefs } from "@/platform/editorSettings";
import { BUNDLED_MONO_FAMILY, monoFontFamily } from "@/platform/fonts";
import {
  bytecodeOf,
  bytecodePackage,
  effectivePomOf,
  gitRevisionOf,
  isUntitledUri,
  isVirtualUri,
  invalidateVirtualDocument,
  untitledTitle,
  virtualName,
} from "@/platform/virtualDocs";
import { isAbsolutePath } from "@/platform/paths";
import { editorController, useEditorStatus, useGotoLine, useTabs, type EditorStatus } from "../controller";
import { clearBreadcrumbOverride, useBreadcrumbOverrides } from "../breadcrumbs";
import { setLineSeparators } from "../fileAttributes";
import { languageInfo } from "../cm/languages";
import { useDocMeta, useOutline, type DocMeta } from "../model/document";
import { symbolChain } from "./outline";
import { siblingSegment } from "./navBar";
import { revealNavFolder } from "./navBarState";
import type { NavSegment } from "./navBar";
import styles from "./EditorArea.module.css";
import { tx, useTx } from "@/platform/i18n";

const NavChildrenPopup = lazyComponent(() => import("./NavBarPopup").then((m) => m.NavChildrenPopup), {
  prefetch: true,
});

function useActiveMeta() {
  const path = useEditorStatus((s) => s.status?.path ?? null);
  const meta = useDocMeta((s) => (path ? s[path] : undefined));
  return meta;
}

const NO_SYMBOLS: OutlineItem[] = [];

/**
 * The active tab's path, known as soon as the tab becomes active — before its
 * editor slot reports a status. Switching to a file that is still loading (or
 * replacing a preview tab) would otherwise leave the bar without a path.
 */
function useActiveTabInput() {
  return useTabs((s) => {
    const pane = s.panes[s.activePane];
    const tab = pane?.tabs.find((t) => t.id === pane.active);
    return tab?.input ?? null;
  });
}

/**
 * Symbols at the caret while `path` is the active editor, `null` otherwise. Selected
 * from the status store so callers re-render when the chain changes, not on every
 * keystroke or caret move.
 */
function useCaretSymbols(path: string | null, outline: readonly OutlineItem[] | undefined) {
  return useEditorStatus(
    useShallow((s) => {
      const st = s.status;
      // The active editor may show the file under another spelling of its path (a symlink).
      if (!st || (st.path !== path && (!path || useDocMeta.getState()[path]?.doc !== st.doc))) return null;
      return outline ? symbolChain(outline, st.line, st.col) : NO_SYMBOLS;
    }),
  );
}

interface Crumb {
  label: string;
  icon?: string;
  title: string;
  /** Clicking lists the segment's children (IDEA navigation bar). */
  nav?: NavSegment;
  run?: () => void;
}

/** The project (or workspace member) node: the first crumb of every navigation path. */
function projectCrumb(project: { root: string; name: string }): Crumb {
  return {
    label: project.name,
    icon: "module",
    title: project.root,
    nav: { kind: "dir", path: project.root, label: project.name, root: true },
  };
}

/** The project › dirs › file part of the navigation path (IDEA navigation bar). */
function pathCrumbs(
  project: { root: string; name: string } | null,
  path: string,
  dir = false,
  fileIcon?: string,
): Crumb[] {
  // A new-file buffer has no folder yet: only its name.
  if (isUntitledUri(path)) {
    const label = untitledTitle(path);
    return [{ label, icon: fileIconName(label), title: label }];
  }
  // A file at a Git revision: the short revision, then the file's folders in the working tree.
  const revision = gitRevisionOf(path);
  if (revision) {
    const parts = revision.path.split("/");
    const file = parts.pop()!;
    return [
      { label: revision.revision.slice(0, 8), icon: "commit", title: revision.revision },
      ...parts.map((label, i): Crumb => {
        const at = `${revision.repo}/${parts.slice(0, i + 1).join("/")}`;
        return { label, icon: "folder", title: parts.slice(0, i + 1).join("/"), nav: { kind: "dir", path: at, label } };
      }),
      { label: file, icon: fileIconName(file), title: revision.path },
    ];
  }
  // Show Bytecode's javap output: the class's package, then the document.
  const bytecode = bytecodeOf(path);
  if (bytecode) {
    const pkg = bytecodePackage(bytecode.binaryName);
    const file = virtualName(path);
    return [
      ...(pkg ? [{ label: pkg, icon: "package", title: pkg }] : []),
      { label: file, icon: fileIconName(file), title: bytecode.classFile },
    ];
  }
  // A Maven module's effective POM: where its POM is.
  const effective = effectivePomOf(path);
  if (effective && project)
    return pathCrumbs(project, isAbsolutePath(effective.pom) ? effective.pom : `${project.root}/${effective.pom}`);
  const target = dir ? path : dirname(path);
  const segments: Crumb[] = [];
  if (project && target !== project.root && !target.startsWith(project.root + "/")) project = null;
  if (project) segments.push(projectCrumb(project));
  else {
    const label = basename(target) || target;
    segments.push({ label, icon: "folder", title: target, nav: { kind: "dir", path: target, label } });
  }
  if (project && target !== project.root && target.startsWith(project.root + "/")) {
    // Every directory from the root to the file; the strip scrolls when they don't fit.
    let at = project.root;
    for (const label of relativePath(project.root, target).split("/")) {
      at = `${at}/${label}`;
      segments.push({
        label,
        icon: "folder",
        title: relativePath(project.root, at),
        nav: { kind: "dir", path: at, label },
      });
    }
  }
  if (dir) return segments;
  const file = basename(path);
  segments.push({
    label: file,
    icon: fileIcon ?? fileIconName(file),
    title: project ? relativePath(project.root, path) : path,
    nav: { kind: "file", path, label: file },
  });
  return segments;
}

function updateBreadcrumbEdges(row: HTMLDivElement) {
  row.toggleAttribute("data-crumbs-before", row.scrollLeft > 1);
  row.toggleAttribute("data-crumbs-after", row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}

function BreadcrumbStrip({
  trail,
  activateOnDown = false,
  onActivateAltDown,
  children,
  ...props
}: ComponentPropsWithoutRef<"nav"> & {
  trail: string;
  activateOnDown?: boolean;
  /** Alt+Down on a focused crumb opens its chooser (the crumb's element is passed). */
  onActivateAltDown?: (crumb: HTMLElement) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = strip.current;
    if (!row) return;
    const revealCurrent = () => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && row.contains(focused)) revealHorizontally(row, focused);
      else row.scrollLeft = row.scrollWidth;
      updateBreadcrumbEdges(row);
    };
    revealCurrent();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(revealCurrent);
    resize.observe(row);
    return () => resize.disconnect();
  }, [trail]);
  return (
    <nav
      {...props}
      onKeyDown={(e) => {
        const buttons = [...(strip.current?.querySelectorAll("button") ?? [])];
        const index = buttons.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowDown" && onActivateAltDown) {
          e.preventDefault();
          e.stopPropagation();
          onActivateAltDown?.(buttons[index]!);
          return;
        }
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        let next: number;
        if (e.key === "ArrowLeft") next = Math.max(0, index - 1);
        else if (e.key === "ArrowRight") next = Math.min(buttons.length - 1, index + 1);
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = buttons.length - 1;
        else if (e.key === "ArrowDown" && activateOnDown) {
          e.preventDefault();
          e.stopPropagation();
          buttons[index]?.click();
          return;
        } else return;
        e.preventDefault();
        e.stopPropagation();
        buttons[next]?.focus();
      }}
    >
      <div
        ref={strip}
        className={styles.crumbStrip}
        onScroll={(e) => updateBreadcrumbEdges(e.currentTarget)}
        onWheel={(e) => {
          if (e.shiftKey || e.ctrlKey || e.deltaX) return;
          const row = e.currentTarget;
          const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? row.clientWidth : 1;
          row.scrollLeft += e.deltaY * scale;
        }}
      >
        {children}
      </div>
    </nav>
  );
}

/** A row of crumbs; a segment with `nav` opens a popup of its children. */
function CrumbNav({
  segments,
  className,
  inStatusBar,
}: {
  segments: Crumb[];
  className?: string;
  inStatusBar: boolean;
}) {
  const [popup, setPopup] = useState<{ nav: NavSegment; anchor: HTMLElement } | null>(null);
  return (
    <BreadcrumbStrip
      trail={segments.map((s) => s.title).join("\n")}
      activateOnDown
      className={className}
      aria-label={tx("Breadcrumbs")}
    >
      {segments.map((s, i) => {
        const current = i === segments.length - 1;
        const icon = s.nav?.kind === "dir" && !s.nav.root && !current ? undefined : s.icon;
        return (
          // oxlint-disable-next-line react/no-array-index-key -- the `…` crumb and the last directory crumb can share a title; position disambiguates them
          <Fragment key={`${i}:${s.title}`}>
            {i > 0 && <Icon name="chevron-right" size={16} className={styles.statusSep} />}
            <BarButton
              className={styles.crumbButton}
              tooltip={s.title}
              aria-current={current ? "location" : undefined}
              aria-haspopup={s.nav ? "listbox" : undefined}
              data-crumb-icon={icon ?? undefined}
              onClick={(e) => {
                const nav = s.nav;
                if (nav?.kind === "dir" && e.detail > 1) return;
                const anchor = e.currentTarget;
                if (nav) setPopup((p) => (p?.anchor === anchor ? null : { nav, anchor }));
                else s.run?.();
              }}
              onDoubleClick={() => {
                if (s.nav?.kind === "dir") revealNavFolder(s.nav.path, () => setPopup(null));
              }}
              onContextMenu={(e) => {
                // A folder or file shows the menu it has in the Project view, as in IDEA; the
                // status bar's own menu stays for the rest of the bar.
                const nav = s.nav;
                const menu = projectItemMenu();
                if (!menu || (nav?.kind !== "dir" && nav?.kind !== "file")) return;
                e.preventDefault();
                e.stopPropagation();
                setPopup(null);
                const at = { x: e.clientX, y: e.clientY };
                void menu(nav.path, nav.kind === "dir", at).then((items) => {
                  if (items.length) showContextMenu(at, items);
                });
              }}
            >
              {icon && (
                <Icon name={icon} size={s.nav?.kind === "dir" && s.nav.root ? 12 : 16} className={styles.crumbIcon} />
              )}
              <span className={styles.crumbLabel}>{s.label}</span>
            </BarButton>
          </Fragment>
        );
      })}
      {popup && (
        <NavChildrenPopup
          key={`${popup.nav.kind}:${popup.nav.path}:${popup.nav.label}`}
          segment={popup.nav}
          anchor={popup.anchor}
          openAbove={inStatusBar}
          onClose={() => setPopup(null)}
        />
      )}
    </BreadcrumbStrip>
  );
}

/**
 * IDEA new UI navigation bar (the top of the workbench, or the status bar
 * footer via `inStatusBar`): project › dirs › file › symbols, with icons;
 * clicking a segment opens a popup of its children.
 */
export function Breadcrumbs({ className, inStatusBar = false }: { className?: string; inStatusBar?: boolean }) {
  const statusPath = useEditorStatus((s) => s.status?.path ?? null);
  const active = useActiveTabInput();
  const trail = useEditorNavigation((s) => s.trail);
  // The project view's node wins while the tree is the user's context (IDEA's bar
  // follows it, e.g. a folder selected there), then the editor's file.
  const lead = useProjectViewLead((s) => s.lead);
  const path = lead?.path ?? active?.path ?? statusPath;
  const currentProject = useProject((s) => s.project);
  const project = projectFolder(currentProject, path ?? "");
  const outline = useOutline((s) => (path ? s[path] : undefined));
  const position = useProject((s) => s.settings?.appearance?.navigationBar);
  // The status bar is the default (where the bar lived before the three-state
  // choice), so the footer instance shows unless the user moved the bar to the
  // top or hid it; the workbench top instance only renders for an explicit
  // `top` (its caller gates the same way).
  const shown = inStatusBar ? position !== "top" && position !== "hidden" : position === "top";
  const distractionFree = useDistractionFree((s) => s.active);
  const visible = shown && !distractionFree;
  // Hidden strips pass a null path so the selector returns before scanning the outline.
  const chain = useCaretSymbols(visible ? path : null, visible ? outline : undefined) ?? NO_SYMBOLS;
  const isDir = !!lead && lead.path === path && lead.dir;
  // The file crumb shows the icon the project tree and editor tabs show: a Java or Kotlin
  // file's code element (class, interface, …) once it resolves, the plain file icon before.
  const filePresentation = useFilePresentation(path && !isDir ? path : "");
  const origin = useLibrarySourceOrigin(path, visible && !isDir);
  const root = origin && sourceOriginArchiveRoot(origin);
  const libraries = useProjectViewRoots((s) => (root ? s.roots.get("externalLibraries") : undefined));
  if (!visible) return null;
  const segments: Crumb[] = [];
  if (!lead && trail && trail.inputKey === active?.key) {
    segments.push(...trail.segments.map((segment) => ({ ...segment, title: segment.label })));
  } else if (path) {
    if (origin && root) {
      const label = sourceOriginArchiveName(origin);
      const archive = root.slice(0, -1);
      const group = libraries?.children?.find((g) =>
        g.children?.some((r) => r.path === root || r.path === `${root}/` || r.path === `${origin.archive}!`),
      );
      const target = root.endsWith(".zip!") && origin.entry.startsWith(`${label}/`) ? `${root}/${label}` : root;
      segments.push({
        label,
        icon: "file-archive",
        title: `${group?.label ?? label} · ${archive}`,
        run: () => void executeAction("navigate.selectInProjectView", target),
      });
    }
    segments.push(...pathCrumbs(project, path, isDir, filePresentation.icon));
    const file = basename(path);
    const stem = file.includes(".") ? file.slice(0, file.lastIndexOf(".")) || file : file;
    if (!isDir)
      for (const item of chain.filter((it, i) => i > 0 || it.name !== stem))
        segments.push({
          label: item.name,
          icon: `symbol-${badgeKind(item.kind, path, item.flavor)}`,
          title: item.detail ?? item.name,
          nav: { kind: "symbol", path, label: item.name, item },
        });
  } else if (!inStatusBar && currentProject) {
    // The top bar keeps its row: opening, closing or switching a tab clears the
    // active editor's status for a frame, and with no editor open IDEA still
    // shows the project node instead of dropping the bar's height.
    segments.push(projectCrumb(project ?? currentProject));
  }
  if (!segments.length) return null;
  return <CrumbNav segments={segments} className={className ?? styles.status} inStatusBar={inStatusBar} />;
}

/** The status bar instance of the navigation bar; renders only for `statusBar`. */
export function StatusBarBreadcrumbs() {
  return <Breadcrumbs className={`${styles.status} ${styles.statusCrumbs}`} inStatusBar />;
}

/** Writes a breadcrumb preference to the global editor settings, keeping the store in sync. */
async function setBreadcrumbsOption(option: "top" | "bottom" | "hidden"): Promise<void> {
  try {
    const save = async (key: string, value: unknown) => {
      const settings = await call(commands.settingsSet("global", `editor.${key}`, JSON.stringify(value)));
      useProject.setState({ settings });
      return settings;
    };
    if (option === "hidden") {
      await save("breadcrumbs.show", false);
      return;
    }
    const settings = await save("breadcrumbs.placement", option);
    if (!editorPrefs(settings).breadcrumbs.show) await save("breadcrumbs.show", true);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot change the setting",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Settings › Editor › General › Breadcrumbs: the code structure at the caret
 * (class › method …) above or below the editor of `tabId`.
 */
export function CodeBreadcrumbs({
  path,
  tabId,
  position,
}: {
  path: string;
  tabId: string;
  position: "top" | "bottom";
}) {
  const { breadcrumbs: prefs, fallbackFont } = useEditorPrefs();
  const forced = useBreadcrumbOverrides((s) => s[tabId]);
  const editorSettings = useProject((s) => s.settings?.editor);
  const language = useDocMeta((s) => s[path]?.language);
  const outline = useOutline((s) => s[path]);
  const [popup, setPopup] = useState<{ nav: NavSegment; anchor: HTMLElement } | null>(null);
  const [outlinedPath, setOutlinedPath] = useState<string | null>(null);
  if (outline?.length && outlinedPath !== path) setOutlinedPath(path);
  const activeTab = useTabs((s) => s.panes[s.activePane]?.active);
  const shown = forced ?? (prefs.show && (!language || !prefs.disabledLanguages.includes(language)));
  const hasOutline = !!outline?.length || outlinedPath === path;
  const visible = shown && prefs.placement === position && hasOutline;
  // Hidden strips pass a null path so the selector returns before scanning the outline,
  // and skip the slot-caret fallback below.
  let chain = useCaretSymbols(
    visible && !(activeTab && activeTab !== tabId) ? path : null,
    visible ? outline : undefined,
  );
  if (!visible) return null;
  if (!chain) {
    // Not the active editor (another split): its own caret, as of this render.
    const caret = editorController().slots.get(tabId)?.caret();
    chain = outline ? symbolChain(outline, caret?.line ?? 0, caret?.col ?? 0) : NO_SYMBOLS;
  }
  const family = editorSettings?.fontFamily;
  const fontFamily =
    (family && family !== BUNDLED_MONO_FAMILY) || fallbackFont.trim()
      ? monoFontFamily(family, fallbackFont, "var(--font-mono)")
      : undefined;
  const fontSize = editorSettings?.fontSize ?? undefined;
  const navigate = (item: OutlineItem) =>
    void editorController().openFile(path, {
      selection: { line: item.selection_range.start.line, col: item.selection_range.start.col },
    });
  // IDEA's breadcrumb chooser lives off the click: right-click or Alt+Down on a
  // crumb lists its siblings (Navigation Bar only).
  const chooseSiblings = (i: number, anchor: HTMLElement) => {
    if (!outline) return;
    setPopup({ nav: siblingSegment(path, chain, i), anchor });
  };
  const chooseBreadcrumbOption = (option: "top" | "bottom" | "hidden") => {
    clearBreadcrumbOverride(tabId);
    void setBreadcrumbsOption(option);
  };
  const breadcrumbsMenu = (): MenuItem => ({
    label: "Breadcrumbs",
    submenu: [
      { label: "Top", checked: prefs.show && prefs.placement === "top", run: () => chooseBreadcrumbOption("top") },
      {
        label: "Bottom",
        checked: prefs.show && prefs.placement === "bottom",
        run: () => chooseBreadcrumbOption("bottom"),
      },
      { label: "Don't Show", checked: !prefs.show, run: () => chooseBreadcrumbOption("hidden") },
    ],
  });
  const crumbMenu = (
    i: number,
    crumb: HTMLElement,
    e: { clientX: number; clientY: number; preventDefault: () => void; stopPropagation: () => void },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const items: MenuItem[] = [];
    if (outline) items.push({ label: "Choose Symbol…", run: () => chooseSiblings(i, crumb) }, { kind: "separator" });
    items.push(breadcrumbsMenu());
    showContextMenu(e, items);
  };
  return (
    <BreadcrumbStrip
      trail={JSON.stringify([path, fontFamily, fontSize, ...chain.map((item) => item.name)])}
      style={{ fontFamily, fontSize }}
      className={clsx(styles.codeCrumbs, position === "top" ? styles.codeCrumbsTop : styles.codeCrumbsBottom)}
      aria-label={tx("Code breadcrumbs")}
      onActivateAltDown={(crumb) => chooseSiblings(Number(crumb.dataset.crumbIndex), crumb)}
      onContextMenu={(e) => {
        e.preventDefault();
        showContextMenu(e, [breadcrumbsMenu()]);
      }}
    >
      {chain.map((item, i) => (
        <BarButton
          key={`${item.name}:${item.detail ?? ""}:${item.selection_range.start.line}:${item.selection_range.start.col}`}
          data-crumb-index={i}
          className={styles.crumbButton}
          tooltip={item.detail ?? item.name}
          aria-current={i === chain.length - 1 ? "location" : undefined}
          onClick={() => navigate(item)}
          onContextMenu={(e) => crumbMenu(i, e.currentTarget, e)}
        >
          <span className={styles.crumbLabel}>{item.name}</span>
        </BarButton>
      ))}
      {popup && (
        <NavChildrenPopup
          key={`${popup.nav.kind}:${popup.nav.path}:${popup.nav.label}`}
          segment={popup.nav}
          anchor={popup.anchor}
          openAbove={position === "bottom"}
          label={tx("Choose a symbol")}
          onClose={() => setPopup(null)}
        />
      )}
    </BreadcrumbStrip>
  );
}

function caretText(status: EditorStatus | null): string {
  if (!status) return "";
  let text = `${status.line + 1}:${status.col + 1}`;
  if (status.carets > 1) text = `${status.carets} carets`;
  else if (status.selectedChars)
    text += ` (${status.selectedChars} chars${status.selectedLines ? `, ${status.selectedLines} line break${status.selectedLines > 1 ? "s" : ""}` : ""})`;
  return text;
}

/** Updates its text from the status store directly: caret moves must not re-render the widget. */
export function CaretStatus() {
  const visible = useEditorStatus((s) => s.status !== null);
  const textRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    const update = (status: EditorStatus | null) => {
      const el = textRef.current;
      const text = caretText(status);
      if (el && el.textContent !== text) el.textContent = text;
    };
    update(useEditorStatus.getState().status);
    return useEditorStatus.subscribe((s) => update(s.status));
  }, [visible]);
  if (!visible) return null;
  return (
    <BarButton
      tooltip="Go to Line:Column"
      shortcut={shortcutLabel("navigate.gotoLine")}
      onClick={() => useGotoLine.setState({ open: true })}
    >
      <span ref={textRef} />
    </BarButton>
  );
}

const EOL_LABEL: Record<LineEnding, string> = { lf: "LF", crLf: "CRLF", cr: "CR" };
const EOL_CHOICES: { id: LineEnding; label: string }[] = [
  { id: "crLf", label: "Windows (\\r\\n)" },
  { id: "lf", label: "Unix and macOS (\\n)" },
  { id: "cr", label: "Classic Mac OS (\\r)" },
];

export function LineEndingStatus() {
  const meta = useActiveMeta();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  if (!meta) return null;
  const choose = (le: LineEnding) => {
    const model = editorController().manager.get(meta.path);
    if (model) void setLineSeparators(model, le);
  };
  return (
    <>
      <BarButton
        ref={ref}
        tooltip="Line Separator"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        disabled={meta.readOnly}
      >
        {EOL_LABEL[meta.lineEnding]}
      </BarButton>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        placement="top-end"
        title="Line Separator"
        items={EOL_CHOICES.map(({ id, label }) => ({
          id,
          label,
          checked: meta.lineEnding === id ? true : undefined,
          run: () => choose(id),
        }))}
      />
    </>
  );
}

const ENCODINGS = ENCODING_CHOICES.map(([value, label]) => ({ value, label, verbatim: true }));

export function EncodingStatus() {
  const meta = useActiveMeta();
  return meta ? <EncodingPicker key={meta.doc} meta={meta} /> : null;
}

function EncodingPicker({ meta }: { meta: DocMeta }) {
  const prefs = useEditorPrefs();
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<(typeof ENCODINGS)[number] | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const canReload = meta.canReloadEncoding && !meta.dirty;
  const canConvert = !meta.readOnly;
  const apply = (encoding: string, reload: boolean) => {
    setTarget(null);
    const model = editorController().manager.get(meta.path);
    if (!model || !(reload ? canReload : canConvert)) return;
    const { backend } = editorController().manager;
    void backend
      .setEncoding(meta.doc, encoding, reload)
      .then((enc) => {
        model.setMeta({ encoding: enc.encoding, hasBom: enc.hasBom, ...(reload ? {} : { dirty: true }) });
        // Reopening the tab must fetch the re-decoded contents, not the old cache.
        if (reload && isVirtualUri(meta.path)) invalidateVirtualDocument(meta.path);
        backend.rememberEncoding?.(meta.doc).catch((e: unknown) =>
          notifications().notify({
            level: "warning",
            title: tx("The encoding was not saved to the project settings"),
            body: e instanceof Error ? e.message : String(e),
          }),
        );
      })
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: reload ? "Cannot reload with encoding" : "Cannot convert encoding",
          body: e instanceof Error ? e.message : String(e),
        }),
      );
  };
  const current = meta.encoding.toLowerCase();
  const nativeToAsciiProperties = prefs.encodings.nativeToAscii && meta.path.endsWith(".properties");
  const canToggleBom = current === "utf-8" && !nativeToAsciiProperties;
  const label = ENCODINGS.find(({ value }) => value === current)?.label ?? meta.encoding;
  const applyBom = (hasBom: boolean) => {
    const controller = editorController();
    const model = controller.manager.get(meta.path);
    if (!model) return;
    void controller.manager.backend
      .setBom(meta.doc, hasBom)
      .then(async (enc) => {
        model.setMeta({ encoding: enc.encoding, hasBom: enc.hasBom, dirty: true });
        if (controller.autoSave()) await model.save("auto");
      })
      .catch((e: unknown) =>
        notifications().notify({
          level: "error",
          title: tx("Cannot change the UTF-8 BOM"),
          body: e instanceof Error ? e.message : String(e),
        }),
      );
  };
  const chooseEncoding = (value: string) => {
    setOpen(false);
    if (value === current) return;
    ref.current?.focus({ preventScroll: true });
    setTarget(ENCODINGS.find((option) => option.value === value) ?? null);
  };
  const encodings =
    canReload || canConvert
      ? ENCODINGS
      : ENCODINGS.map((option) => ({ ...option, disabled: option.value !== current }));
  return (
    <>
      <BarButton
        ref={ref}
        tooltip="File Encoding"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {meta.hasBom ? `${label} BOM` : label}
      </BarButton>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        placement="top-end"
        aria-label={tx("File encoding")}
        className={styles.encodingPopup}
        trapFocus
      >
        <div className={styles.encodingHeading}>{tx("Change File Encoding")}</div>
        <SelectListbox
          searchable
          value={current}
          options={encodings}
          onChoose={chooseEncoding}
          aria-label="File encoding"
        />
        <div className={styles.encodingCommands}>
          {canToggleBom && (
            <Button
              variant="ghost"
              icon="file"
              disabled={meta.readOnly}
              onClick={() => {
                setOpen(false);
                applyBom(!meta.hasBom);
              }}
            >
              {meta.hasBom ? "Remove UTF-8 BOM" : "Add UTF-8 BOM"}
            </Button>
          )}
          <Button
            variant="ghost"
            icon="settings"
            onClick={() => {
              setOpen(false);
              void executeAction("file.settings", "editor.fileEncodings");
            }}
          >
            File Encodings Settings…
          </Button>
        </div>
      </Popup>
      {target && (
        <Dialog
          open
          title="Change File Encoding"
          icon="question"
          width={384}
          blockWorkbenchShortcuts
          onClose={() => setTarget(null)}
          buttons={[
            {
              label: "Reload",
              title: "Reload with Encoding",
              disabled: !canReload,
              onClick: () => apply(target.value, true),
            },
            {
              label: "Convert",
              title: "Convert to Encoding",
              disabled: !canConvert,
              onClick: () => apply(target.value, false),
            },
            { label: "Cancel", role: "cancel", autoFocus: true },
          ]}
        >
          {tx`Use ${target.label} for this file?`}
          {"\n"}
          {tx("Reload reads the file again. Convert keeps the current text and changes its encoding on save.")}
        </Dialog>
      )}
    </>
  );
}

/** Indentation widget: per-file override, or open the Code Style settings. */
export function IndentStatus() {
  const meta = useActiveMeta();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  if (!meta) return null;
  const { tabSize, insertSpaces } = meta.indent;
  const language = languageInfo(meta.language)?.name;
  const title = language ? tx`${language} Code Style` : tx("Code Style");
  const spaces = (width: number) => (width === 1 ? tx`${width} space` : tx`${width} spaces`);
  const tabs = tx`Tab (${tabSize})`;
  const widths = [...new Set(insertSpaces ? [2, 4, 8, tabSize] : [2, 4, 8])].sort((a, b) => a - b);
  const label = insertSpaces ? spaces(tabSize) : tabs;
  const set = (indent: { tabSize: number; insertSpaces: boolean }) =>
    editorController().manager.setIndent(meta.path, indent);
  const choice = (id: string, text: string, indent: { tabSize: number; insertSpaces: boolean }) => ({
    id,
    label: text,
    checked: indent.tabSize === tabSize && indent.insertSpaces === insertSpaces,
    run: () => set(indent),
  });
  return (
    <>
      <BarButton
        ref={ref}
        tooltip="Indentation"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </BarButton>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={ref}
        placement="top-end"
        title={title}
        aria-label="Indentation"
        items={[
          ...widths.map((width) => choice(`s${width}`, spaces(width), { tabSize: width, insertSpaces: true })),
          choice("tab", tabs, { tabSize, insertSpaces: false }),
          { kind: "separator" },
          {
            id: "configure",
            label: "Configure Indents…",
            run: () => void executeAction("file.settings", "editor.codeStyle"),
          },
        ]}
      />
    </>
  );
}

/** IDEA's read-only attribute widget: the lock toggles the file's writable bit (asking first). */
export function ReadOnlyStatus() {
  const meta = useActiveMeta();
  if (!meta || isVirtualUri(meta.path) || meta.banner === "binary" || meta.banner === "tooLarge") return null;
  const label = meta.readOnly ? "Make file writable" : "Make file read-only";
  return (
    <BarButton
      tooltip={label}
      aria-label={label}
      aria-pressed={meta.readOnly}
      onClick={() => void executeAction("file.toggleReadOnly")}
    >
      <span className={styles.lock}>
        <Icon name={meta.readOnly ? "lock" : "unlock"} size={14} />
      </span>
    </BarButton>
  );
}
