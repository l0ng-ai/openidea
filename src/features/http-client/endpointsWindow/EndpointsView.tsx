/**
 * Endpoints tool window: Module / Type / Framework filters, search, endpoints
 * grouped by module, and details with the generated HTTP Client request.
 */
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { editorService, notifications, useOccurrenceNavigator } from "@/workbench/contributions";
import {
  Button,
  Chip,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Menu,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  Tree,
  T,
  type MenuItem,
  type TreeHandle,
  type TreeRowState,
} from "@/ui";
import { endpointRequest, renderEndpoint } from "../endpoints";
import { appendGeneratedRequests, generatedRequestsPath } from "../generatedRequests";
import { runRequest } from "../store";
import {
  distinct,
  filterEndpoints,
  groupBy,
  moduleDir,
  navigationTarget,
  relativeTo,
  type EndpointGroup,
  type EndpointRow,
} from "./model";
import { refreshEndpoints, useEndpoints } from "./store";
import styles from "./EndpointsView.module.css";

export const ENDPOINTS_WINDOW = "endpoints";
const OPTIONS_KEY = "openidea.endpoints.view.v1";

interface ViewOptions {
  groupByFile: boolean;
  autoscroll: boolean;
  details: boolean;
}

function loadOptions(): Partial<ViewOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<ViewOptions>;
  } catch {
    return {};
  }
}

export const useEndpointsViewOptions = create<ViewOptions>(() => ({
  groupByFile: false,
  autoscroll: false,
  details: true,
  ...loadOptions(),
}));

useEndpointsViewOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

type DetailsTab = "http" | "docs";

interface ViewState {
  query: string;
  hiddenModules: Set<string>;
  hiddenTypes: Set<string>;
  hiddenFrameworks: Set<string>;
  collapsed: Set<string>;
  tab: DetailsTab;
  currentId: string | null;
  /** Show All Endpoints of Module: only the endpoints of this module folder. */
  scope: string | null;
}

export const useEndpointsView = create<ViewState>(() => ({
  query: "",
  hiddenModules: new Set(),
  hiddenTypes: new Set(),
  hiddenFrameworks: new Set(),
  collapsed: new Set(),
  tab: "http",
  currentId: null,
  scope: null,
}));

export function resetEndpointsView(): void {
  useEndpointsView.setState({
    query: "",
    hiddenModules: new Set(),
    hiddenTypes: new Set(),
    hiddenFrameworks: new Set(),
    collapsed: new Set(),
    currentId: null,
    scope: null,
  });
}

/** Only the endpoints of the module at `dir`, whatever was filtered or searched before. */
export function showModuleEndpoints(dir: string): void {
  resetEndpointsView();
  useEndpointsView.setState({ scope: dir });
}

export function useEndpointsHeaderMenu(): MenuItem[] {
  const o = useEndpointsViewOptions();
  const toggle = (key: keyof ViewOptions) => () => useEndpointsViewOptions.setState({ [key]: !o[key] });
  return [
    { id: "group", label: "Group by File", checked: o.groupByFile, run: toggle("groupByFile") },
    { id: "details", label: "Show Details", checked: o.details, run: toggle("details") },
    { id: "autoscroll", label: "Autoscroll to Source", checked: o.autoscroll, run: toggle("autoscroll") },
  ];
}

type Node =
  | { kind: "module"; key: string; name: string; endpoints: EndpointRow[] }
  | { kind: "file"; key: string; group: EndpointGroup }
  | { kind: "endpoint"; key: string; endpoint: EndpointRow };

export function openEndpointSource(e: EndpointRow, focus: boolean) {
  const { path, line, col } = navigationTarget(e);
  void editorService().openFile(path, { selection: { line, col }, focus, preview: !focus });
}

export function useVisibleEndpoints(): EndpointRow[] {
  const endpoints = useEndpoints((s) => s.endpoints);
  const query = useEndpointsView((s) => s.query);
  const hiddenModules = useEndpointsView((s) => s.hiddenModules);
  const hiddenTypes = useEndpointsView((s) => s.hiddenTypes);
  const hiddenFrameworks = useEndpointsView((s) => s.hiddenFrameworks);
  const scope = useEndpointsView((s) => s.scope);
  const project = useProject((s) => s.project);
  return useMemo(
    () =>
      filterEndpoints(
        endpoints.filter(
          (e) =>
            !hiddenModules.has(e.module) &&
            !hiddenTypes.has(e.type) &&
            !hiddenFrameworks.has(e.framework) &&
            (scope === null || moduleDir(e.file, project) === scope),
        ),
        query,
      ),
    [endpoints, query, hiddenModules, hiddenTypes, hiddenFrameworks, scope, project],
  );
}

const moduleKey = (module: string) => `module:${module}`;
const fileKey = (module: string, file: string) => `file:${module}:${file}`;

/** Collapses every module and file node of the endpoints read so far; nodes that appear later start expanded. */
function collapseAllEndpoints(): void {
  const keys = new Set<string>();
  for (const e of useEndpoints.getState().endpoints) {
    keys.add(moduleKey(e.module));
    keys.add(fileKey(e.module, e.file));
  }
  useEndpointsView.setState({ collapsed: keys });
}

export function EndpointsHeaderActions() {
  const loading = useEndpoints((s) => s.loading);
  const empty = useVisibleEndpoints().length === 0;
  return (
    <>
      <IconButton
        icon="refresh"
        size="small"
        title="Refresh"
        disabled={loading}
        onClick={() => void refreshEndpoints()}
      />
      <IconButton
        icon="expand-all"
        size="small"
        title="Expand All"
        disabled={empty}
        onClick={() => useEndpointsView.setState({ collapsed: new Set() })}
      />
      <IconButton
        icon="collapse-all"
        size="small"
        title="Collapse All"
        disabled={empty}
        onClick={collapseAllEndpoints}
      />
    </>
  );
}

function FilterMenu({
  label,
  entries,
  hidden,
  onToggle,
}: {
  label: string;
  entries: string[];
  hidden: ReadonlySet<string>;
  onToggle: (entry: string) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const active = entries.some((e) => hidden.has(e));
  const items: MenuItem[] = entries.map((e) => ({
    id: e,
    label: e,
    verbatim: true,
    checked: !hidden.has(e),
    run: () => onToggle(e),
  }));
  return (
    <>
      <button
        type="button"
        className={clsx(styles.filterButton, active && styles.filterActive)}
        disabled={entries.length === 0}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <T>{label}</T>
        <Icon name="chevron-down" size={16} className={styles.filterChevron} />
      </button>
      <Menu open={!!anchor} anchor={anchor} items={items} onClose={() => setAnchor(null)} aria-label={label} />
    </>
  );
}

const toggleIn = (set: Set<string>, entry: string): Set<string> => {
  const next = new Set(set);
  if (!next.delete(entry)) next.add(entry);
  return next;
};

function FilterBar() {
  const endpoints = useEndpoints((s) => s.endpoints);
  const project = useProject((s) => s.project?.name ?? "");
  const { hiddenModules, hiddenTypes, hiddenFrameworks } = useEndpointsView();
  const details = useEndpointsViewOptions((o) => o.details);
  const scope = useEndpointsView((s) => s.scope);
  const modules = distinct([project, ...endpoints.map((e) => e.module)].filter(Boolean));
  const types = distinct(endpoints.map((e) => e.type));
  const frameworks = distinct(endpoints.map((e) => e.framework));
  const filter = (
    label: string,
    entries: string[],
    hidden: ReadonlySet<string>,
    key: "hiddenModules" | "hiddenTypes" | "hiddenFrameworks",
  ) => (
    <FilterMenu
      label={label}
      entries={entries}
      hidden={hidden}
      onToggle={(entry) => useEndpointsView.setState((s) => ({ [key]: toggleIn(s[key], entry) }))}
    />
  );
  return (
    <div className={styles.filterBar}>
      {filter("Module", modules, hiddenModules, "hiddenModules")}
      {filter("Type", types, hiddenTypes, "hiddenTypes")}
      {filter("Framework", frameworks, hiddenFrameworks, "hiddenFrameworks")}
      {scope !== null && (
        <Chip icon="module" title={tx("Show all modules")} onClick={() => useEndpointsView.setState({ scope: null })}>
          <span className={styles.scope}>
            {basename(scope)}
            <Icon name="close" size={14} />
          </span>
        </Chip>
      )}
      <span className={styles.spacer} />
      <IconButton
        icon="eye"
        size="small"
        title="Show Details"
        pressed={details}
        onClick={() => useEndpointsViewOptions.setState({ details: !details })}
      />
    </div>
  );
}

function SearchBar() {
  const query = useEndpointsView((s) => s.query);
  return (
    <div className={styles.searchBar}>
      <Icon name="search" size={16} className={styles.searchIcon} />
      <Input
        variant="bare"
        className={styles.search}
        placeholder="Search endpoints"
        aria-label="Search endpoints"
        value={query}
        onChange={(e) => useEndpointsView.setState({ query: e.target.value })}
      />
    </div>
  );
}

function methodClass(method: string): string | undefined {
  switch (method) {
    case "GET":
      return styles.get;
    case "POST":
      return styles.post;
    case "PUT":
    case "PATCH":
      return styles.put;
    case "DELETE":
      return styles.delete;
    default:
      return undefined;
  }
}

function EndpointRowView({ endpoint: e }: { endpoint: EndpointRow }) {
  return (
    <span className={styles.endpoint} title={`${e.method} ${e.path} → ${e.target}`}>
      <Icon name="toolwindow-endpoints" size={16} className={styles.endpointIcon} />
      <span className={styles.path}>{e.path}</span>
      <span className={clsx(styles.verb, methodClass(e.method))}>[{e.method}]</span>
      <span className={styles.controller}>{e.targetClass}</span>
    </span>
  );
}

function HttpClientTab({ endpoint: e }: { endpoint: EndpointRow }) {
  const [block, setBlock] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    endpointRequest(e.entry)
      .catch(() => renderEndpoint(e.entry))
      .then((text) => {
        if (live) setBlock(text);
      });
    return () => {
      live = false;
    };
  }, [e]);
  const lines = useMemo(() => {
    const seen = new Map<string, number>();
    return (block ?? "")
      .trimEnd()
      .split("\n")
      .map((line, i) => {
        const occurrence = seen.get(line) ?? 0;
        seen.set(line, occurrence + 1);
        return { key: `${line}:${occurrence}`, line, number: i };
      });
  }, [block]);
  const submit = () => {
    // As the scratch file, so the same environment resolves the host variable.
    if (block)
      void generatedRequestsPath()
        .catch(() => null)
        .then((path) => runRequest(path, block, 0));
  };
  const openInEditor = () => {
    if (!block) return;
    void appendGeneratedRequests([block]).catch((err) => {
      notifications().notify({ level: "error", title: tx("Cannot generate the HTTP request"), body: String(err) });
    });
  };
  const displayMethod = e.method === "*" ? "GET" : e.method;
  return (
    <div className={styles.httpTab}>
      <div className={styles.request} role="region" aria-label={tx("HTTP request")}>
        {!block ? (
          <div className={styles.loading}>
            <Spinner size={14} /> <T>Reading endpoints…</T>
          </div>
        ) : (
          lines.map(({ key, line, number }) => (
            <div key={key} className={clsx(styles.requestLine, number === 1 && styles.requestMain)}>
              <span className={styles.requestGutter}>
                {number === 0 && <IconButton icon="run" size="small" title="Submit Request" onClick={submit} />}
              </span>
              <span className={styles.requestText}>
                {number === 1 ? (
                  <>
                    <span className={clsx(styles.verb, methodClass(displayMethod))}>{displayMethod}</span>{" "}
                    {line.replace(/^\S+\s+/, "")}
                  </>
                ) : (
                  line
                )}
              </span>
            </div>
          ))
        )}
      </div>
      <div className={styles.detailButtons}>
        <Button disabled={!block} onClick={submit}>
          Submit Request
        </Button>
        <Button disabled={!block} onClick={openInEditor}>
          Open in Editor
        </Button>
      </div>
    </div>
  );
}

function DocumentationTab({ endpoint: e }: { endpoint: EndpointRow }) {
  const root = useProject((s) => s.project?.root ?? "");
  const rows: [string, string][] = [
    ["Path", e.path],
    ["Method", e.method],
    ["Handler", e.target],
    ["Framework", e.framework],
  ];
  return (
    <div className={styles.docs}>
      <dl className={styles.docList}>
        {rows.map(([k, v]) => (
          <div key={k} className={styles.docRow}>
            <dt>
              <T>{k}</T>
            </dt>
            <dd>{v}</dd>
          </div>
        ))}
        <div className={styles.docRow}>
          <dt>
            <T>Defined in</T>
          </dt>
          <dd>
            <button type="button" className={styles.link} onClick={() => openEndpointSource(e, true)}>
              {relativeTo(root, e.file)}:{e.line + 1}
            </button>
          </dd>
        </div>
      </dl>
    </div>
  );
}

function DetailsPane({ endpoint }: { endpoint: EndpointRow | null }) {
  const tab = useEndpointsView((s) => s.tab);
  return (
    <div className={styles.details}>
      <Tabs
        variant="compact"
        aria-label="Endpoint details"
        className={styles.detailTabs}
        activeId={tab}
        onSelect={(id) => useEndpointsView.setState({ tab: id as DetailsTab })}
        items={[
          { id: "http", label: "HTTP Client" },
          { id: "docs", label: "Documentation" },
        ]}
      />
      {!endpoint ? (
        <div className={styles.detailEmpty}>
          <T>Select an endpoint</T>
        </div>
      ) : tab === "http" ? (
        <HttpClientTab key={endpoint.id} endpoint={endpoint} />
      ) : (
        <DocumentationTab endpoint={endpoint} />
      )}
    </div>
  );
}

const count = (n: number) => (n === 1 ? tx`${n} endpoint` : tx`${n} endpoints`);

export function EndpointsView() {
  const { endpoints: all, loading, loaded, error } = useEndpoints();
  const root = useProject((s) => s.project?.root ?? null);
  const endpoints = useVisibleEndpoints();
  const methodWidth = useMemo(
    () => endpoints.reduce((width, e) => Math.max(width, e.method.length + 2), 0),
    [endpoints],
  );
  const { groupByFile: grouped, details } = useEndpointsViewOptions();
  const collapsed = useEndpointsView((s) => s.collapsed);
  const currentId = useEndpointsView((s) => s.currentId);
  const current = useMemo(() => endpoints.find((e) => e.id === currentId) ?? null, [endpoints, currentId]);
  const tree = useRef<TreeHandle>(null);

  useEffect(() => {
    void refreshEndpoints();
  }, [root]);

  useOccurrenceNavigator(ENDPOINTS_WINDOW, (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    const n = step?.node as Node | undefined;
    if (!step || n?.kind !== "endpoint") return null;
    openEndpointSource(n.endpoint, focus);
    return step;
  });

  const roots = useMemo<Node[]>(
    () =>
      groupBy(endpoints, (e) => e.module).map((g) => ({
        kind: "module",
        key: moduleKey(g.key),
        name: g.key,
        endpoints: g.endpoints,
      })),
    [endpoints],
  );
  const getChildren = useCallback(
    (n: Node): Node[] | undefined => {
      const leaf = (e: EndpointRow): Node => ({ kind: "endpoint", key: e.id, endpoint: e });
      if (n.kind === "module")
        return grouped
          ? groupBy(n.endpoints, (e) => e.file).map((g) => ({ kind: "file", key: fileKey(n.name, g.key), group: g }))
          : n.endpoints.map(leaf);
      if (n.kind === "file") return n.group.endpoints.map(leaf);
      return undefined;
    },
    [grouped],
  );
  const expanded = useMemo(() => {
    const keys = new Set<string>();
    for (const m of roots) {
      if (m.kind !== "module" || collapsed.has(m.key)) continue;
      keys.add(m.key);
      if (grouped)
        for (const g of groupBy(m.endpoints, (e) => e.file)) {
          const key = fileKey(m.name, g.key);
          if (!collapsed.has(key)) keys.add(key);
        }
    }
    return keys;
  }, [roots, collapsed, grouped]);

  const renderNode = (n: Node, _state: TreeRowState) => {
    if (n.kind === "module")
      return (
        <span className={styles.groupRow}>
          <Icon name="module" size={16} className={styles.groupIcon} />
          <span className={styles.groupName}>{n.name}</span>
          <span className={styles.count}>{count(n.endpoints.length)}</span>
        </span>
      );
    if (n.kind === "file")
      return (
        <span className={styles.groupRow}>
          <Icon name="file" size={16} className={styles.groupIcon} />
          <span className={styles.groupName}>{basename(n.group.key)}</span>
          <span className={styles.count}>{count(n.group.endpoints.length)}</span>
        </span>
      );
    return <EndpointRowView endpoint={n.endpoint} />;
  };

  const empty = error ? (
    <EmptyState icon="toolwindow-endpoints" title="Endpoints unavailable">
      {error}
    </EmptyState>
  ) : loading || !loaded ? (
    <div className={styles.loading}>
      <Spinner size={14} /> <T>Reading endpoints…</T>
    </div>
  ) : all.length ? (
    <EmptyState icon="toolwindow-endpoints" title="No endpoints match the filters" />
  ) : (
    <EmptyState icon="toolwindow-endpoints" title="No endpoints found" />
  );

  return (
    <div className={styles.view} style={{ "--endpoint-method-width": `${methodWidth}ch` } as CSSProperties}>
      <FilterBar />
      <SearchBar />
      <div className={styles.body}>
        <SplitGroup orientation="vertical" storageKey="openidea.endpoints.split">
          <SplitPanel id="endpoints" minSize={120} className={styles.panel}>
            <Tree<Node>
              handleRef={tree}
              roots={roots}
              getKey={(n) => n.key}
              getLabel={(n) =>
                n.kind === "module"
                  ? n.name
                  : n.kind === "file"
                    ? basename(n.group.key)
                    : `${n.endpoint.path} ${n.endpoint.method}`
              }
              getChildren={getChildren}
              isExpandable={(n) => n.kind !== "endpoint"}
              expanded={expanded}
              onExpandedChange={(_next, node, isExpanded) =>
                useEndpointsView.setState((s) => {
                  const c = new Set(s.collapsed);
                  if (isExpanded) c.delete(node.key);
                  else c.add(node.key);
                  return { collapsed: c };
                })
              }
              renderNode={renderNode}
              onActivate={(n) => {
                if (n.kind === "endpoint") openEndpointSource(n.endpoint, true);
              }}
              onSelectionChange={(_sel, node) => {
                if (node?.kind !== "endpoint") return;
                useEndpointsView.setState({ currentId: node.endpoint.id });
                if (useEndpointsViewOptions.getState().autoscroll) openEndpointSource(node.endpoint, false);
              }}
              activateExpandable={false}
              multiSelect={false}
              aria-label="Endpoints"
              empty={empty}
            />
          </SplitPanel>
          {details && (
            <>
              <SplitHandle />
              <SplitPanel id="details" minSize={120} defaultSize="40%" className={styles.panel}>
                <DetailsPane endpoint={current} />
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    </div>
  );
}
