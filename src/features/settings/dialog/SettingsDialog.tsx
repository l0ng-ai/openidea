/**
 * Settings (⌘,): search + page tree on the left, page host with breadcrumb and
 * scope switch on the right, OK / Cancel / Apply below (macOS: Cancel / Apply / OK).
 *
 * `SettingsLayout` + `SettingsFooter` render either in the native Settings
 * window (`SettingsWindow`, desktop) or inside `SettingsDialog`, the in-page
 * fallback for the browser build and tests.
 */
import { PhoneStack } from "@/ui/PhoneStack";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { reducedMotion } from "@/platform/motion";
import { isThemeChoiceId } from "@/platform/themes";
import { applyPhoneZoom, isPhoneZoomClient, loadPhoneZoom } from "@/platform/zoom";
import { previewTheme } from "@/workbench/theme";
import { useFormFactor } from "@/platform/formFactor";
import {
  SettingsFormContext,
  SettingsPageFocusContext,
  SettingsHeaderSlotContext,
  useSettingsPages,
  type SettingsPageContribution,
} from "@/workbench/contributions";
import {
  Dialog,
  DialogButtons,
  EmptyState,
  Icon,
  useSheetNav,
  SheetNavContext,
  type SheetNav,
  IconButton,
  SearchField,
  showContextMenu,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  type DialogButton,
  type TreeHandle,
  T,
} from "@/ui";
import { PageContext, useSettingsFormFor } from "../components/context";
import { SearchLabel } from "../components/Form";
import {
  breadcrumbNodes,
  buildPageTree,
  filterPageTree,
  flatten,
  groupKey,
  titledPage,
  titleRank,
  type PageNode,
} from "../model/pages";
import {
  applySettings,
  closeSettings,
  externalKey,
  pendingChanges,
  resetPage,
  selectNextPage,
  selectPage,
  selectPreviousPage,
  setPageScope,
  setQuery,
  settingsTitle,
  SSH_SETTINGS_PAGE,
  useSettingsDialog,
  type Scope,
} from "../model/staging";
import { builtinSpec, pageLabels } from "../pages/registry";
import { PageErrorBoundary } from "./PageErrorBoundary";
import styles from "./SettingsDialog.module.css";
import { tx } from "@/platform/i18n";

/** Keys of the nodes above `key`, root first. */
function ancestorKeys(nodes: readonly PageNode[], key: string): string[] {
  for (const n of nodes) {
    if (n.key === key) return [];
    const sub = ancestorKeys(n.children, key);
    if (sub.length || n.children.some((c) => c.key === key)) return [n.key, ...sub];
  }
  return [];
}

function firstPage(nodes: readonly PageNode[]): string | null {
  const list = flatten(nodes).filter((n) => n.page);
  return (list.find((n) => n.matched) ?? list[0])?.key ?? null;
}

const GROUP_DESCRIPTIONS: Record<string, string> = {
  "Appearance & Behavior":
    "Customize IDE appearance and behavior: change themes and font size, configure system settings and notifications.",
  Editor: "Configure code editing: completion, folding, tabs, fonts, colors, code style and inspections.",
  "Build, Execution, Deployment": "Configure build tools, run configurations, debugger and deployment.",
  "Languages & Frameworks": "Configure language servers, interpreters, SDKs and framework support.",
  Python: "Configure the project interpreter and its packages, every interpreter the IDE knows, and Ruff.",
  Agents: "Install coding agents and configure how they launch, chat and connect to the IDE.",
  MCP: "Configure external MCP servers for agents and OpenIDEA's built-in IDE MCP server.",
  Tools: "Configure external tools, terminal, database and other integrations.",
  "Version Control": "Configure the settings related to version control used in your project",
};

function GroupPage({ node }: { node: PageNode }) {
  const description = GROUP_DESCRIPTIONS[node.title];
  return (
    <div className={styles.groupPage}>
      {description && (
        <p className={styles.groupDescription}>
          <T>{description}</T>
        </p>
      )}
      <div className={styles.groupLinks}>
        {node.children.map((c) => (
          <button key={c.key} type="button" className={styles.groupLink} onClick={() => selectPage(c.key)}>
            <SearchLabel text={c.title} />
          </button>
        ))}
      </div>
    </div>
  );
}

function ScopeSwitch({ pageId, scope }: { pageId: string; scope: Scope }) {
  const options: Array<[Scope, string]> = [
    ["global", "Global"],
    ["project", "This project"],
  ];
  return (
    <div className={styles.scope} role="radiogroup" aria-label={tx("Settings scope")}>
      {options.map(([value, label]) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={scope === value}
          className={clsx(styles.scopeButton, scope === value && styles.scopeOn)}
          onClick={() => setPageScope(pageId, value)}
        >
          {tx(label)}
        </button>
      ))}
    </div>
  );
}

function PageHost({
  node,
  page,
  tree,
  dirty,
  onReset,
}: {
  node: PageNode | undefined;
  page: SettingsPageContribution | undefined;
  /** Root of the (unfiltered) page tree, for breadcrumb links. */
  tree: PageNode[];
  dirty: boolean;
  onReset: () => void;
}) {
  const pageId = node?.key ?? "";
  const query = useSettingsDialog((s) => s.query);
  const bodyRef = useRef<HTMLDivElement>(null);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const hasProject = useProject((s) => !!s.project);
  const newProjects = useSettingsDialog((s) => s.newProjects);
  const history = useSettingsDialog((s) => s.history);
  // Scroll the first matching option into view when the page or search text changes, not on edits.
  useEffect(() => {
    const body = bodyRef.current;
    if (!query || !body) return;
    const match = () => body.querySelector<HTMLElement>("[data-search-match]");
    if (!phone) {
      match()?.scrollIntoView?.({ block: "center", inline: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
      return;
    }
    // A lazy page can mount while the keyboard is retracting. Follow its first match
    // through viewport resizes until the reader takes over.
    const reveal = () => {
      const first = match();
      if (!first) return;
      observer.disconnect();
      first.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
    };
    const observer = new MutationObserver(reveal);
    observer.observe(body, { childList: true, subtree: true });
    const resize = new ResizeObserver(reveal);
    resize.observe(body);
    const stop = () => {
      observer.disconnect();
      resize.disconnect();
      body.removeEventListener("pointerdown", stop, true);
      body.removeEventListener("wheel", stop, true);
      body.removeEventListener("keydown", stop, true);
    };
    body.addEventListener("pointerdown", stop, true);
    body.addEventListener("wheel", stop, true);
    body.addEventListener("keydown", stop, true);
    return stop;
  }, [pageId, query, phone]);
  const spec = page ? builtinSpec(page.id) : undefined;
  const projectScope = !!(spec?.projectScope ?? page?.projectScope) && hasProject && !newProjects;
  const scopeKey = spec?.scopeGroup ?? pageId;
  const defaultScope = spec?.defaultScope ?? page?.defaultScope;
  const chosen = useSettingsDialog((s) => s.scopes[scopeKey]) ?? defaultScope;
  const scope: Scope = projectScope && chosen === "project" ? "project" : "global";
  // Where a project value is the norm, say what the global one is for.
  const globalNote = newProjects || (projectScope && scope === "global" && defaultScope === "project");
  const ctx = useMemo(() => ({ pageId, scope }), [pageId, scope]);
  const form = useSettingsFormFor(pageId, scope);
  const focus = useSettingsDialog((s) => s.focus);
  const pageFocus = useMemo(() => ({ focus, consume: () => useSettingsDialog.setState({ focus: null }) }), [focus]);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  if (!node) return <EmptyState title="Nothing found" icon="search" />;
  const Body = page?.component;
  // IDEA's breadcrumb: the entries before the current page are links back up the tree.
  const crumbs = breadcrumbNodes(tree, node.key);
  const parents = crumbs.slice(0, -1);
  const phoneAppearance = phone && pageId === "appearance";
  return (
    <PageContext.Provider value={ctx}>
      <SettingsFormContext.Provider value={form}>
        <SettingsPageFocusContext.Provider value={pageFocus}>
          <SettingsHeaderSlotContext.Provider value={headerSlot}>
            <div className={styles.pageHeader}>
              <div
                className={styles.crumbs}
                aria-label={tx("Breadcrumb")}
                title={crumbs.map((c) => tx(c.title)).join(" › ")}
              >
                {parents.length > 0 && (
                  <span className={styles.parentCrumbs}>
                    {parents.map((c, i) => (
                      // oxlint-disable-next-line react/no-array-index-key -- crumb labels can repeat; position is the identity
                      <span key={i} className={styles.crumb}>
                        <button type="button" className={styles.crumbLink} onClick={() => selectPage(c.key)}>
                          <span className={styles.crumbLabel}>
                            <T>{c.title}</T>
                          </span>
                        </button>
                        <Icon name="chevron-right" size={12} className={styles.crumbSep} />
                      </span>
                    ))}
                  </span>
                )}
                <span className={clsx(styles.crumbLabel, styles.currentCrumb)} aria-current="page">
                  <T>{node.title}</T>
                </span>
              </div>
              {phoneAppearance && (
                <span className={styles.appearanceNote}>
                  <T>Menu and window options apply to the desktop IDE.</T>
                </span>
              )}
              <div ref={setHeaderSlot} className={styles.headerSlot} />
              {(dirty || phoneAppearance) && (
                <button type="button" className={styles.reset} onClick={onReset} disabled={!dirty}>
                  <T>Reset</T>
                </button>
              )}
              {projectScope && !spec?.ownScopeSwitch && <ScopeSwitch pageId={scopeKey} scope={scope} />}
              <span className={styles.history}>
                <IconButton
                  icon="arrow-left"
                  title="Back"
                  size="small"
                  disabled={history.index <= 0}
                  onClick={() => selectPreviousPage()}
                />
                <IconButton
                  icon="arrow-right"
                  title="Forward"
                  size="small"
                  disabled={history.index >= history.stack.length - 1}
                  onClick={() => selectNextPage()}
                />
              </span>
            </div>
            {scope === "project" && (
              <div className={styles.scopeNote}>
                <Icon name="info" size={14} />
                {pageId === "build.deployment" ? (
                  <T>
                    New servers, groups and the default are saved for this project. Changes to a global server apply to
                    all projects.
                  </T>
                ) : (
                  <T>Saved to .openidea/settings.toml in this project; overrides the global value.</T>
                )}
              </div>
            )}
            {globalNote && (
              <div className={styles.scopeNote}>
                <Icon name="info" size={14} />
                {pageId === "build.deployment" ? (
                  <T>Global servers are available in every project unless a project server has the same name.</T>
                ) : (
                  <T>Saved to the global settings: used by new projects and by projects without their own value.</T>
                )}
              </div>
            )}
            <div className={clsx(styles.pageViewport, query && styles.searching)}>
              {query && !phone && <div className={styles.searchScrim} data-search-scrim aria-hidden="true" />}
              <div ref={bodyRef} className={clsx(styles.pageBody, page?.bleed && styles.pageBodyBleed)}>
                <PageErrorBoundary pageId={pageId}>{Body ? <Body /> : <GroupPage node={node} />}</PageErrorBoundary>
              </div>
            </div>
          </SettingsHeaderSlotContext.Provider>
        </SettingsPageFocusContext.Provider>
      </SettingsFormContext.Provider>
    </PageContext.Provider>
  );
}

export function SettingsDialog() {
  const open = useSettingsDialog((s) => s.open);
  if (!open) return null;
  return <SettingsDialogInner />;
}

export function useSettingsTitle(): string {
  return useSettingsDialog((s) => settingsTitle(s.newProjects));
}

function SettingsDialogInner() {
  return (
    <Dialog
      open
      onClose={closeSettings}
      title={useSettingsTitle()}
      width={980}
      className={styles.dialog}
      footerStart={<SettingsStatus />}
      buttons={useSettingsButtons()}
    >
      <SettingsLayout />
    </Dialog>
  );
}

/** Page tree + current page; reads the shared settings staging store. */
export function SettingsLayout() {
  const pages = useSettingsPages((s) => s.pages);
  const { pageId, query, staged, stagedSecrets, stagedExternal, saving, pagesLoading } = useSettingsDialog();
  const treeRef = useRef<TreeHandle>(null);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [showPage, setShowPage] = useState(false);

  // The phone stack unmounts Appearance on Back. Its preview belongs to the draft.
  const draftTheme = staged["global|appearance.theme"]?.value;
  useEffect(() => {
    if (!phone || !isThemeChoiceId(draftTheme)) return;
    previewTheme(draftTheme);
    return () => previewTheme(null);
  }, [phone, draftTheme]);

  const draftPhoneZoom = stagedExternal[externalKey("appearance", "phone.zoom")]?.value;
  useEffect(() => {
    if (!isPhoneZoomClient()) return;
    applyPhoneZoom(typeof draftPhoneZoom === "number" ? draftPhoneZoom : loadPhoneZoom());
  }, [draftPhoneZoom]);
  useEffect(
    () => () => {
      if (isPhoneZoomClient()) applyPhoneZoom(loadPhoneZoom());
    },
    [],
  );

  const tree = useMemo(() => buildPageTree(pages.values()), [pages]);
  const filtered = useMemo(() => filterPageTree(tree, query, pageLabels), [tree, query]);
  const all = useMemo(() => flatten(tree), [tree]);
  const visible = useMemo(() => flatten(filtered), [filtered]);
  const rootKeys = useMemo(() => new Set(tree.map((n) => n.key)), [tree]);
  const expanded = useMemo(() => new Set(visible.filter((n) => n.children.length).map((n) => n.key)), [visible]);

  const current = all.find((n) => n.key === pageId) ?? all.find((n) => n.page);
  const pageTitle = current?.page ? current.title : undefined;
  const sheetNav = useMemo(
    () =>
      phone && showPage && pageTitle
        ? { back: () => setShowPage(false), backLabel: "Settings", title: tx(pageTitle) }
        : null,
    [phone, showPage, pageTitle],
  );
  // A list inside a page can temporarily own the same Back button and edge swipe.
  const [detailNav, setDetailNav] = useState<SheetNav | null>(null);
  useSheetNav(detailNav ?? sheetNav);
  const dirtyPages = useMemo(() => {
    const pages = new Set(Object.values(staged).map((c) => c.page));
    if (Object.keys(stagedSecrets).length) pages.add(SSH_SETTINGS_PAGE);
    for (const c of Object.values(stagedExternal)) pages.add(c.page);
    return pages;
  }, [staged, stagedSecrets, stagedExternal]);
  const pageDirty = !!current && dirtyPages.has(current.key);

  const onQuery = (q: string) => {
    setQuery(q);
    const filtered = filterPageTree(tree, q, pageLabels);
    const next = flatten(filtered);
    // A page named like the query wins over pages that only mention it.
    const titled = titledPage(filtered, q);
    const rank = (n: PageNode | undefined) => (n ? (titleRank(n, q) ?? 2) : 2);
    if (titled && titled.key !== current?.key && rank(titled) < rank(current)) {
      selectPage(titled.key);
      return;
    }
    if (q && current && !next.some((n) => n.key === current.key && n.matched)) {
      const first = firstPage(next);
      if (first) selectPage(first);
    }
  };

  if (pagesLoading) {
    return (
      <div className={styles.layout}>
        <div className={styles.loading}>
          <Spinner size={16} /> <T>Loading…</T>
        </div>
      </div>
    );
  }

  const navigation = (
    <>
      <SearchField
        data-autofocus
        className={styles.search}
        value={query}
        onChange={onQuery}
        placeholder={phone ? "Search settings" : ""}
        aria-label="Search settings"
        onKeyDown={(e) => {
          // IDEA: Esc clears the filter before it closes the dialog; ↑/↓ move through the pages, focus stays here.
          if (e.key === "Escape" && query) {
            e.preventDefault();
            e.stopPropagation();
            onQuery("");
          } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            treeRef.current?.moveSelection(e.key === "ArrowDown" ? 1 : -1);
          }
        }}
      />
      {phone && dirtyPages.size > 0 && (
        <div className={styles.draftNote} role="status">
          <T>Tap the checkmark to save. Closing discards your changes.</T>
        </div>
      )}
      <div className={styles.tree}>
        <Tree<PageNode>
          rowHeight={phone ? 44 : undefined}
          handleRef={treeRef}
          aria-label="Settings pages"
          roots={filtered}
          getKey={(n) => n.key}
          getLabel={(n) => tx(n.title)}
          getChildren={(n) => (n.children.length ? n.children : undefined)}
          isExpandable={(n) => n.children.length > 0}
          defaultExpanded={current ? ancestorKeys(tree, current.key) : []}
          expanded={query ? expanded : undefined}
          indent={16}
          selected={current ? new Set([current.key]) : new Set()}
          onSelectionChange={(_sel, node) => {
            if (!node) return;
            selectPage(node.key);
            if (phone && node.page) setShowPage(true);
          }}
          onContextMenu={(node, _selected, event) => {
            if (!node) return;
            showContextMenu(event, [
              { label: tx("Copy Settings Path"), run: () => void executeAction("settings.copyPath", node.key) },
            ]);
          }}
          multiSelect={false}
          speedSearch={false}
          empty={
            <div className={styles.noMatch}>
              <T>No matches</T>
            </div>
          }
          renderNode={(n) => (
            <span
              className={clsx(
                styles.node,
                rootKeys.has(n.key) && styles.topLevel,
                dirtyPages.has(n.key) && styles.dirty,
              )}
            >
              <SearchLabel text={n.title} />
            </span>
          )}
        />
      </div>
    </>
  );
  const page = (
    <PageHost
      node={current}
      page={current?.page}
      tree={tree}
      dirty={pageDirty && !saving}
      onReset={() => current && resetPage(current.key)}
      key={current?.key ?? groupKey("")}
    />
  );

  // A phone shows the page list, then one page; the dialog's header leads back to the list.
  if (phone) {
    const detail =
      showPage && current?.page ? (
        <SheetNavContext.Provider value={setDetailNav}>
          <div className={styles.phonePage} data-showing-detail={detailNav ? "" : undefined}>
            {page}
          </div>
        </SheetNavContext.Provider>
      ) : null;
    return (
      <PhoneStack detail={detail}>
        <div className={styles.phoneList}>{navigation}</div>
      </PhoneStack>
    );
  }

  return (
    <SplitGroup id="settings" orientation="horizontal" storageKey="openidea.settings.layout" className={styles.layout}>
      <SplitPanel id="navigation" defaultSize="22.5%" minSize="160px" maxSize="40%" className={styles.sidebar}>
        {navigation}
      </SplitPanel>
      <SplitHandle aria-label={tx("Settings pages")} />
      <SplitPanel id="content" minSize="60%" className={styles.main}>
        {page}
      </SplitPanel>
    </SplitGroup>
  );
}

/** OK / Cancel / Apply, ordered per platform by the dialog primitive. */
function useSettingsButtons(): DialogButton[] {
  const { staged, stagedSecrets, stagedExternal, base, globalBase, desktopBase, saving } = useSettingsDialog();
  const pending = useMemo(
    () => pendingChanges({ base, globalBase, desktopBase, staged }).length > 0,
    [base, globalBase, desktopBase, staged],
  );
  const ok = async () => {
    if (await applySettings()) closeSettings();
  };
  // On a phone ✓ applies and closes: no separate Apply.
  const phone = useFormFactor((s) => s.formFactor === "phone");
  return [
    { label: "OK", role: "default", disabled: saving, onClick: () => void ok() },
    { label: "Cancel", role: "cancel", onClick: closeSettings },
    ...(phone
      ? []
      : [
          {
            label: "Apply",
            disabled: (!pending && !Object.keys(stagedSecrets).length && !Object.keys(stagedExternal).length) || saving,
            onClick: () => void applySettings(),
          },
        ]),
  ];
}

function SettingsStatus() {
  const error = useSettingsDialog((s) => s.error);
  return (
    <span className={styles.footerStatus} role="status">
      {error && (
        <span className={styles.error}>
          <Icon name="error" size={14} /> {tx`Could not save: ${error}`}
        </span>
      )}
    </span>
  );
}

/** Error status + buttons, for the native Settings window. */
export function SettingsFooter() {
  return (
    <>
      <SettingsStatus />
      <DialogButtons buttons={useSettingsButtons()} onCancel={closeSettings} />
    </>
  );
}
