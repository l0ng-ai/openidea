import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { FileDiff, ReviewModel, ReviewReply, ReviewRequest, ReviewTarget } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx, VerbatimTextContext } from "@/platform/i18n";
import { editorService, useContributions } from "@/workbench/contributions";
import {
  Button,
  EmptyState,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  fileIconName,
  showContextMenu,
  type TreeHandle,
} from "@/ui";
import { pluginsBackend } from "../backend";
import { usePluginT } from "../pluginText";
import { bindReviewControls, runReviewAction } from "./reviewActions";
import { openPluginReviewDiff, pluginDiffData, reviewDiffPath, reviewDiffPrefix } from "./contentTab";
import { viewItemProps } from "./focusedItem";
import { PluginView, openItemMenu, treeNodes, type PluginViewProps, type TreeNode } from "./PluginView";
import { currentViewLocation, useViewLocation, useViewRevision } from "./viewStore";
import toolbarStyles from "@/ui/Toolbar.module.css";
import styles from "./ChangeReview.module.css";
import viewStyles from "./PluginView.module.css";

type Request = (request: ReviewRequest) => Promise<ReviewReply>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ChangeReviewProps = PluginViewProps & {
  reviewInEditor?: boolean;
  embeddedTab?: string;
  revealFile?: { comparisonKey: string };
};

export function ChangeReview(props: ChangeReviewProps) {
  const location = useViewLocation();
  return (
    <VerbatimTextContext.Provider value={true}>
      <ReviewMount key={JSON.stringify([props.pluginId, props.view, location])} {...props} />
    </VerbatimTextContext.Provider>
  );
}

function ReviewMount(props: ChangeReviewProps) {
  const { pluginId, view } = props;
  const [mount, setMount] = useState<string | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const backend = pluginsBackend();
    let closed = false;
    let id: string | undefined;
    function close() {
      if (id) void backend.review(pluginId, view, id, { kind: "close" }).catch(console.warn);
    }
    void backend.review(pluginId, view, "", { kind: "open" }).then(
      (reply) => {
        if (reply.kind === "mounted") id = reply.value;
        if (closed) close();
        else setMount(id ?? null);
      },
      (e: unknown) => {
        if (!closed) setError(message(e));
      },
    );
    return () => {
      closed = true;
      close();
    };
  }, [pluginId, view]);
  const request = useMemo(
    () => (mount ? (action: ReviewRequest) => pluginsBackend().review(pluginId, view, mount, action) : null),
    [pluginId, view, mount],
  );
  if (error) return <EmptyState title={tx("The plugin could not show this view")}>{error}</EmptyState>;
  if (mount === null)
    return props.embeddedTab ? (
      <EmptyState title={tx("The plugin could not show this view")} />
    ) : (
      <PluginView {...props} />
    );
  if (!mount || !request) return <EmptyState title={tx("Loading")} />;
  return <ReviewPane {...props} mount={mount} request={request} />;
}

function snapshot(diff: FileDiff, name: string, mount: string, comparison: string) {
  const data = pluginDiffData(diff, name, name);
  return {
    ...data,
    path: reviewDiffPath(data.path, mount, comparison),
  };
}

function ReviewPane({
  pluginId,
  view,
  itemMenu,
  reviewInEditor,
  embeddedTab,
  revealFile,
  mount,
  request,
}: ChangeReviewProps & {
  mount: string;
  request: Request;
}) {
  const t = usePluginT(pluginId);
  const [model, setModel] = useState<ReviewModel>();
  const [selected, setSelected] = useState<string>();
  const [previewEnabled, setPreviewEnabled] = useState(!reviewInEditor);
  const previewInEditor = reviewInEditor && !previewEnabled;
  const [preview, setPreview] = useState<FileDiff | string>();
  const [error, setError] = useState<string>();
  const [reveal, setReveal] = useState<string>();
  const tree = useRef<TreeHandle>(null);
  const options = useRef<HTMLButtonElement>(null);
  const Diff = useContributions((state) => state.editorKinds.get("diff")?.component);
  const revision = useViewRevision(pluginId, embeddedTab ?? view);
  const location = useViewLocation();
  const live = useRef(false);
  const generation = useRef(0);
  // A collapse may also select its parent in the same event. Only another
  // refresh can supersede the pending render and its busy state.
  const refreshGeneration = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const queue = useRef(Promise.resolve());
  const files = useMemo(
    () => new Map(model?.rows.flatMap(({ item, file }) => (file ? [[item.key, file] as const] : []))),
    [model],
  );
  const roots = useMemo(() => treeNodes(model?.rows.map((row) => row.item) ?? []), [model]);
  const file = selected && files.get(selected);
  const target = useMemo(
    () => (selected && file ? { rowKey: selected, comparisonKey: file.comparisonKey } : null),
    [selected, file],
  );

  // Serialize stateful guest events. A slow preview never holds up the next UI selection.
  function enqueue(action: () => Promise<void>, owner = generation) {
    const mine = owner.current;
    queue.current = queue.current
      .then(() => {
        if (live.current && location === currentViewLocation()) return action();
      })
      .catch((e: unknown) => {
        if (live.current && mine === owner.current && location === currentViewLocation()) setError(message(e));
      });
  }

  function invalidate() {
    generation.current++;
    setPreview(undefined);
    setError(undefined);
  }

  function refresh(action?: ReviewRequest) {
    invalidate();
    const mine = ++refreshGeneration.current;
    setRefreshing(true);
    enqueue(async () => {
      try {
        if (action) await request(action);
        if (!live.current || mine !== refreshGeneration.current) return;
        const result = await request({ kind: "render" });
        if (!live.current || mine !== refreshGeneration.current) return;
        if (result.kind !== "model") throw new Error(tx("The plugin returned an unexpected response."));
        const data = result.value;
        setModel(data);
        setSelected((key) => {
          if (data.rows.some((row) => row.item.key === key)) return key;
          return embeddedTab && !action ? data.rows.find((row) => row.file)?.item.key : undefined;
        });
        if (action?.kind === "locate") {
          const row = data.rows.find((r) => r.file?.comparisonKey === action.value);
          if (!row) {
            setError(tx("File not found"));
            return;
          }
          setSelected(row.item.key);
          setReveal(row.item.key);
        }
      } finally {
        if (live.current && mine === refreshGeneration.current) setRefreshing(false);
      }
    }, refreshGeneration);
  }

  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      generation.current++;
    };
  }, []);
  const lastReveal = useRef<typeof revealFile>(undefined);
  useEffect(() => {
    if (revealFile && (!model || lastReveal.current !== revealFile)) {
      lastReveal.current = revealFile;
      setPreviewEnabled(true);
      refresh({ kind: "locate", value: revealFile.comparisonKey });
    } else refresh();
  }, [revision, revealFile]);

  useEffect(() => {
    if (!target || !previewEnabled || refreshing) return;
    let cancelled = false;
    const mine = generation.current;
    setPreview(undefined);
    const current = () =>
      !cancelled && live.current && mine === generation.current && location === currentViewLocation();
    void request({ kind: "preview", value: target }).then(
      (reply) => {
        if (current() && (reply.kind === "message" || reply.kind === "diff")) setPreview(reply.value);
      },
      (e: unknown) => {
        if (current()) setPreview(message(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [request, target, previewEnabled, location, refreshing]);

  useLayoutEffect(() => {
    if (reveal && tree.current?.reveal(reveal)) {
      if (!embeddedTab) tree.current.focus();
      setReveal(undefined);
    }
  }, [reveal, model, embeddedTab]);

  function select(key: string) {
    if (refreshing || key === selected) return;
    invalidate();
    setSelected(key);
    enqueue(async () => {
      await request({ kind: "tree", value: { kind: "select", key } });
    });
  }

  function activate(key: string, preview = false) {
    const entry = files.get(key);
    if (refreshing || !entry) return;
    const value: ReviewTarget = { rowKey: key, comparisonKey: entry.comparisonKey };
    const mine = generation.current;
    setError(undefined);
    enqueue(async () => {
      if (mine !== generation.current) return;
      // Selection and activation share this queue. Keep the exact snapshot already
      // opened by the first press, including its discussion session and drafts.
      if (previewInEditor) {
        const editor = editorService();
        const prefix = reviewDiffPrefix(mount, value.comparisonKey);
        const existing = editor
          .openTabs?.()
          .find(({ input }) => input.kind === "diff" && input.path?.startsWith(prefix));
        if (existing) {
          await editor.openInput(existing.input, { preview, focus: !preview });
          return;
        }
      }
      const backend = pluginsBackend();
      const reply = await request({ kind: "activate", value });
      if (!live.current || mine !== generation.current || location !== currentViewLocation()) {
        if (reply.kind === "discussion") await backend.closeDiffReview(reply.value.session);
        return;
      }
      if (reply.kind === "discussion") {
        await openPluginReviewDiff(reply.value, { mount, comparison: value.comparisonKey, preview });
      } else if (reply.kind === "opened") {
        const data = snapshot(reply.value.diff, reply.value.name ?? entry.name, mount, value.comparisonKey);
        await executeAction("vcs.openDiff", preview ? { ...data, preview, focus: false } : data);
      }
    });
  }

  function locateOpened() {
    const active = editorService().activeInput?.();
    const prefix = `plugin-diff:/review/${mount}/`;
    if (active?.kind !== "diff") return;
    const path = active.path;
    if (typeof path !== "string" || !path.startsWith(prefix)) return;
    const key = path.slice(prefix.length).split("/")[0];
    if (key) refresh({ kind: "locate", value: decodeURIComponent(key) });
  }
  useLayoutEffect(() => {
    if (!model) return;
    return bindReviewControls(mount, {
      preview: previewEnabled,
      directory: model.directory,
      togglePreview() {
        if (previewInEditor) generation.current++;
        setPreview(undefined);
        setPreviewEnabled((on) => !on);
      },
      locate: locateOpened,
      groupByDirectory: () => refresh({ kind: "groupByDirectory", value: !model.directory }),
      expandAll: () => refresh({ kind: "expandAll" }),
      collapseAll: () => refresh({ kind: "collapseAll" }),
    });
  });

  if (!model) {
    if (!error) return <EmptyState title={tx("Loading")} />;
    return <EmptyState title={error} actions={<Button onClick={() => refresh()}>{tx("Retry")}</Button>} />;
  }
  const expanded = new Set(model.rows.filter((r) => r.item.expanded).map((r) => r.item.key));
  const identity = JSON.stringify([pluginId, embeddedTab ?? view]);
  const togglePreview = () => runReviewAction("togglePreview", mount);

  const fileTree = (
    <Tree<TreeNode>
      handleRef={tree}
      aria-label={tx("Changes")}
      roots={roots}
      getKey={(node) => node.item.key}
      getLabel={(node) => node.item.label}
      getChildren={(node) => (node.children.length ? node.children : node.item.expandable ? undefined : [])}
      isExpandable={(node) => !!node.children.length || node.item.expandable}
      getIcon={(node, isExpanded) => {
        const file = files.get(node.item.key);
        if (file) return fileIconName(node.item.label);
        if (node.item.icon === "folder") return isExpanded ? "folder-open" : "folder";
        return node.item.icon ?? undefined;
      }}
      getDetail={(node) => node.item.detail}
      getTooltip={(node) => files.get(node.item.key)?.name}
      getColor={(node) => {
        const status = files.get(node.item.key)?.status;
        if (!status) return undefined;
        if (status === "conflicted") return "var(--vcs-conflict)";
        if (status === "renamed" || status === "copied" || status === "typeChanged") return "var(--vcs-modified)";
        return `var(--vcs-${status})`;
      }}
      expanded={expanded}
      selected={new Set(selected ? [selected] : [])}
      onExpandedChange={(_, node, isExpanded) =>
        refresh({ kind: "tree", value: { kind: isExpanded ? "expand" : "collapse", key: node.item.key } })
      }
      onSelectionChange={(_, node, reason) => {
        if (!node) return;
        select(node.item.key);
        if (previewInEditor && reason !== "contextMenu") activate(node.item.key, true);
      }}
      onActivate={(node) => activate(node.item.key)}
      onContextMenu={itemMenu ? (node, _, e) => node && openItemMenu(e, itemMenu, node.item.key) : undefined}
      multiSelect={false}
      speedSearchField
      className={styles.tree}
    />
  );
  return (
    <div
      {...viewItemProps(pluginId, itemMenu, selected)}
      className={styles.root}
      data-focus-scope
      data-readonly-review={mount}
      aria-busy={refreshing}
    >
      <div
        className={clsx(styles.toolbar, !embeddedTab && toolbarStyles.toolWindowToolbar)}
        role="toolbar"
        aria-label={tx("Changes")}
      >
        {model.toolbar.map((button) =>
          button.icon ? (
            <IconButton
              key={button.id}
              icon={button.icon}
              title={t(button.label)}
              size="small"
              disabled={!button.enabled}
              onClick={() => refresh({ kind: "tree", value: { kind: "button", id: button.id } })}
            />
          ) : (
            <Button
              key={button.id}
              variant="ghost"
              size="small"
              disabled={!button.enabled}
              onClick={() => refresh({ kind: "tree", value: { kind: "button", id: button.id } })}
            >
              {t(button.label)}
            </Button>
          ),
        )}
        <IconButton
          ref={options}
          icon="eye"
          title={tx("View Options")}
          size="small"
          aria-haspopup="menu"
          onClick={() => {
            const rect = options.current?.getBoundingClientRect();
            if (rect)
              showContextMenu({ x: rect.left, y: rect.bottom }, [
                { kind: "header", label: tx("Group By") },
                {
                  label: tx("Directory"),
                  checked: model.directory,
                  run: () => runReviewAction("groupByDirectory", mount),
                },
                { kind: "separator" },
                {
                  label: tx("Show Diff Preview"),
                  checked: previewEnabled,
                  run: togglePreview,
                },
              ]);
          }}
        />
        <IconButton
          icon="editor-preview"
          title={tx("Preview Diff")}
          size="small"
          pressed={previewEnabled}
          onClick={togglePreview}
        />
        <IconButton
          icon="locate"
          title={tx("Select Opened File")}
          size="small"
          onClick={() => runReviewAction("locate", mount)}
        />
        <IconButton
          icon="expand-all"
          title={tx("Expand All")}
          size="small"
          onClick={() => runReviewAction("expandAll", mount)}
        />
        <IconButton
          icon="collapse-all"
          title={tx("Collapse All")}
          size="small"
          onClick={() => runReviewAction("collapseAll", mount)}
        />
      </div>
      {error && (
        <div className={viewStyles.error} role="alert">
          {error}
        </div>
      )}
      <div className={styles.content}>
        {previewEnabled ? (
          <SplitGroup
            orientation={embeddedTab ? "horizontal" : "vertical"}
            storageKey={`openidea.plugins.readonlyReview.${identity}`}
          >
            <SplitPanel id={`${identity}-tree`} defaultSize={embeddedTab ? "28%" : "50%"} minSize="100px">
              {fileTree}
            </SplitPanel>
            <SplitHandle />
            <SplitPanel id={`${identity}-preview`} minSize="100px">
              {preview && typeof preview !== "string" && file && target && Diff ? (
                <Diff
                  key={target.comparisonKey}
                  input={{
                    kind: "diff",
                    key: target.comparisonKey,
                    data: { ...snapshot(preview, file.name, mount, target.comparisonKey), embedded: true },
                  }}
                />
              ) : (
                <EmptyState
                  title={
                    typeof preview === "string"
                      ? preview
                      : target
                        ? tx("Loading")
                        : tx("Select a file to preview its diff")
                  }
                />
              )}
            </SplitPanel>
          </SplitGroup>
        ) : (
          fileTree
        )}
      </div>
      {model.status && <div className={viewStyles.status}>{t(model.status)}</div>}
    </div>
  );
}
