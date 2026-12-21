/**
 * A .NET assembly opened as an editor tab (#8836, dotPeek's Assembly Explorer): its namespaces,
 * types and members from `ilspycmd`. Enter (or a double click) on a type or member opens it
 * decompiled to read-only C#, the way Go to Definition opens Roslyn's decompiled sources (A1);
 * Show IL opens its IL. A forwarded type opens the assembly it lives in when that sits alongside.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import type { AssemblyMember, AssemblyType, RequestId } from "@/bindings";
import { openCodeLocation } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { IpcError, call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { basename, dirname } from "@/platform/project";
import { Button, EmptyState, ProgressBar, T, Tree } from "@/ui";
import { showContextMenu, type MenuItem } from "@/ui/Menu";
import { maybeEditorService, notifications, type EditorInput } from "@/workbench/contributions";
import { upsertTaskSoon } from "@/workbench/tasks";
import { ASSEMBLY_VIEW_FOCUS, DECOMPILE, SHOW_IL, setActiveAssemblyView } from "./actions";
import { buildTree, memberNodes, nodeIcon, type AssemblyNode } from "./model";
import styles from "./AssemblyView.module.css";

const TOOL = "ilspycmd";

type State =
  | { status: "loading" }
  | { status: "ready"; types: AssemblyType[] }
  | { status: "missing" }
  | { status: "cancelled" }
  | { status: "error"; message: string };

const isMissingTool = (e: unknown) =>
  e instanceof IpcError && e.data?.type === "tool" && e.data.tool === TOOL && !!e.data.missing;

const cancel = (request: RequestId) => void commands.cancelRequest(request).catch(() => {});

let decompiles = 0;

/** Opens `node` decompiled to C# (`il`: IL), as a background task that can be cancelled. */
export async function openDecompiled(assembly: string, node: AssemblyNode, il: boolean): Promise<void> {
  if (node.kind === "namespace") return;
  if (node.kind === "type" && node.type.forwardedTo) return openForwarded(assembly, node.type.forwardedTo);
  const typeName = node.kind === "type" ? node.type.name : node.typeName;
  const member = node.kind === "member" ? node.member.name : null;
  const request = nextRequestId();
  const id = `dotnet-decompile:${++decompiles}`;
  const label = node.label;
  const title = il ? tx`Disassembling ${label}` : tx`Decompiling ${label}`;
  upsertTaskSoon({ id, title, message: null, fraction: null, done: false, cancel: () => cancel(request) });
  try {
    const target = await call(commands.assemblyDecompile(request, assembly, typeName, member, il));
    await openCodeLocation(target.path, { line: target.line, col: 0 }, { scroll: "center" });
  } catch (e) {
    if (isCancelled(e)) return;
    if (isMissingTool(e)) return void executeAction("tools.promptInstall", { name: TOOL });
    notifications().notify({
      group: "dotnet",
      level: "error",
      title: il ? tx`Cannot show the IL of ${label}` : tx`Cannot decompile ${label}`,
      body: e instanceof Error ? e.message : String(e),
    });
  } finally {
    upsertTaskSoon({ id, title, message: null, fraction: null, done: true });
  }
}

/** A forwarded type lives in another assembly: open that one when it sits beside this one. */
async function openForwarded(assembly: string, target: string): Promise<void> {
  const path = `${dirname(assembly)}/${target}.dll`;
  if (await call(commands.assemblyProbe(path)).catch(() => false)) {
    await maybeEditorService()?.openFile(path);
    return;
  }
  const name = basename(assembly);
  notifications().notify({ group: "dotnet", level: "info", title: tx`${target} is not next to ${name}` });
}

export function AssemblyView({ input }: { input: EditorInput }) {
  const path = input.path ?? "";
  const file = basename(path);
  const [state, setState] = useState<State>({ status: "loading" });
  const [members, setMembers] = useState<ReadonlyMap<string, readonly AssemblyMember[]>>(new Map());
  const [attempt, setAttempt] = useState(0);
  const reload = () => {
    setState({ status: "loading" });
    setAttempt((n) => n + 1);
  };
  const [installing, setInstalling] = useState(false);
  const loading = useRef<RequestId | null>(null);
  const lead = useRef<AssemblyNode | null>(null);
  const root = useRef<HTMLDivElement>(null);

  // The editor area focuses the tab's host element: hand focus on to the tree (or the Install
  // button), also once the types arrive while the host still has it.
  useEffect(() => {
    const el = root.current;
    const host = el?.closest<HTMLElement>("[data-editor-focus]");
    if (!el || !host) return;
    const forward = () => el.querySelector<HTMLElement>("[role=tree], button")?.focus({ preventScroll: true });
    const onFocus = (e: FocusEvent) => e.target === host && forward();
    host.addEventListener("focus", onFocus);
    if (document.activeElement === host) forward();
    return () => host.removeEventListener("focus", onFocus);
  }, [state.status]);

  useEffect(() => {
    const request = nextRequestId();
    loading.current = request;
    let live = true;
    call(commands.assemblyTypes(request, path)).then(
      (types) => live && setState({ status: "ready", types }),
      (e: unknown) => {
        if (!live) return;
        if (isCancelled(e)) setState({ status: "cancelled" });
        else if (isMissingTool(e)) setState({ status: "missing" });
        else setState({ status: "error", message: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      live = false;
      cancel(request);
    };
  }, [path, attempt]);

  const roots = useMemo(() => (state.status === "ready" ? buildTree(state.types) : []), [state]);
  const memberRows = useMemo(() => {
    const rows = new Map<string, AssemblyNode[]>();
    for (const [type, list] of members) rows.set(type, memberNodes(type, list));
    return rows;
  }, [members]);

  const loadMembers = useCallback(
    async (node: AssemblyNode) => {
      if (node.kind !== "type" || members.has(node.type.name)) return;
      const name = node.type.name;
      try {
        const list = await call(commands.assemblyMembers(nextRequestId(), path, name));
        setMembers((m) => new Map(m).set(name, list));
      } catch (e) {
        // The type still lists its nested types; members appear empty.
        if (!isCancelled(e)) setMembers((m) => new Map(m).set(name, []));
        if (isMissingTool(e)) setState({ status: "missing" });
      }
    },
    [members, path],
  );

  const activate = useCallback((node: AssemblyNode, il = false) => void openDecompiled(path, node, il), [path]);

  // The view Decompile / Show IL act on from the keyboard: the one focused last.
  const view = useMemo(() => ({ lead: () => lead.current, open: activate }), [activate]);
  useEffect(() => () => setActiveAssemblyView(null, view), [view]);

  const contextMenu = (node: AssemblyNode | null, _selection: Set<string>, e: MouseEvent) => {
    if (!node || node.kind === "namespace") return;
    lead.current = node;
    const items: MenuItem[] = [
      { kind: "action", action: DECOMPILE, arg: node },
      { kind: "action", action: SHOW_IL, arg: node, disabled: node.kind === "type" && !!node.type.forwardedTo },
    ];
    showContextMenu(e, items);
  };

  const install = async () => {
    setInstalling(true);
    try {
      await executeAction("tools.install", TOOL);
    } finally {
      setInstalling(false);
      reload();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // The context-menu key / Shift+F10 opens the menu on the lead row.
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      const node = lead.current;
      const row = (e.target as HTMLElement).querySelector?.("[aria-selected='true']") as HTMLElement | null;
      if (!node || !row) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      contextMenu(node, new Set(), { clientX: r.left + 24, clientY: r.bottom } as MouseEvent);
    }
  };

  let body;
  switch (state.status) {
    case "loading":
      body = (
        <>
          <ProgressBar aria-label={tx`Loading assembly`} />
          <EmptyState
            title={tx`Loading types…`}
            actions={
              <Button onClick={() => loading.current !== null && cancel(loading.current)}>
                <T>Cancel</T>
              </Button>
            }
          />
        </>
      );
      break;
    case "cancelled":
      body = (
        <EmptyState
          title={tx`Loading was cancelled`}
          actions={
            <Button onClick={reload}>
              <T>Reload</T>
            </Button>
          }
        />
      );
      break;
    case "missing":
      body = (
        <EmptyState
          title={tx`ILSpy is not installed`}
          actions={
            <Button variant="primary" disabled={installing} onClick={() => void install()}>
              <T>Install ILSpy</T>
            </Button>
          }
        >
          <T>Browsing assemblies uses ilspycmd, installed as a .NET tool (needs the .NET 10 SDK).</T>
        </EmptyState>
      );
      break;
    case "error":
      body = <EmptyState title={tx`Cannot open the assembly`}>{state.message}</EmptyState>;
      break;
    case "ready":
      body = (
        <Tree<AssemblyNode>
          className={styles.tree}
          roots={roots}
          getKey={(n) => n.key}
          getLabel={(n) => (n.kind === "namespace" ? n.name : n.label)}
          getIcon={(n) => nodeIcon(n)}
          getDetail={(n) => {
            const forwardedTo = n.kind === "type" ? n.type.forwardedTo : null;
            return forwardedTo ? tx`forwarded to ${forwardedTo}` : undefined;
          }}
          getChildren={(n) =>
            n.kind === "namespace"
              ? n.children
              : n.kind === "type"
                ? memberRows.has(n.type.name)
                  ? [...n.nested, ...memberRows.get(n.type.name)!]
                  : undefined
                : undefined
          }
          isExpandable={(n) => n.kind === "namespace" || (n.kind === "type" && !n.type.forwardedTo)}
          loadChildren={loadMembers}
          activateExpandable={(n) => n.kind === "type"}
          onActivate={(n) => activate(n)}
          onSelectionChange={(_, node) => {
            lead.current = node;
          }}
          onContextMenu={contextMenu}
          speedSearch
          horizontalScroll
          autoFocus
          focusContext={ASSEMBLY_VIEW_FOCUS}
          aria-label={tx`Types of ${file}`}
          empty={<T>This assembly defines no types</T>}
        />
      );
      break;
  }
  return (
    <div ref={root} className={styles.view} onKeyDown={onKeyDown} onFocus={() => setActiveAssemblyView(view)}>
      {body}
    </div>
  );
}
