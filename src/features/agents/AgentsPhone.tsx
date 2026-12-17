/** One Agents page per project. Keep the list and the live session behind their pickers. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useActiveWorkspace, type TaskTarget, type Workspace } from "@/platform/phoneWorkspace";
import { Sheet } from "@/phone/WorkspaceViews";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { Icon } from "@/ui";
import { PhoneStack } from "@/ui/PhoneStack";
import { usePaneShown } from "@/workbench/contributions";
import { useOwnToolWindowHeader, useToolWindowPageNav } from "@/workbench/toolwindows/ToolWindows";
import { HomeEditor } from "./HomeEditor";
import { SESSION_KIND, sessionKey } from "./model";
import { PhoneTaskList, TaskMenuButton } from "./PhoneTaskList";
import { PhoneSession } from "./phoneTasks";
import { SessionEditor } from "./SessionEditor";
import { SessionPreview } from "./SessionPreview";
import { closeInline, closePreview, openHome, openTask, useAgents } from "./store";
import styles from "./AgentsPhone.module.css";

/** The latest lines of a session, as its own page with the shell's back button (a phone). */
function PreviewPage({ task }: { task: string }) {
  return (
    <div className={styles.page}>
      <SessionPreview task={task} className={styles.previewList} />
    </div>
  );
}

export function AgentsPhone() {
  const workspace = useActiveWorkspace((s) => s.current);
  return <Workbench key={workspace?.key} workspace={workspace} />;
}

type Origin = TaskTarget | "workspace" | "home";

function Workbench({ workspace }: { workspace: Workspace | null }) {
  useOwnToolWindowHeader(true);
  const tx = useTx();
  const shown = usePaneShown();
  const projectName = useProject((s) => s.project?.name);
  const previous = useActiveWorkspace((s) => s.previous);
  const target = useActiveWorkspace((s) => s.target);
  const loaded = useAgents((s) => s.loaded && !s.error);
  const docked = useAgents((s) => (loaded ? s.docked : null));
  const homeOpen = useAgents((s) => loaded && s.homeOpen);
  const previewTask = useAgents((s) => (loaded ? s.previewTask : null));
  const previewTitle = useAgents((s) => (previewTask ? (s.tasks.get(previewTask)?.title ?? null) : null));
  const title = useAgents((s) => (docked ? s.tasks.get(docked)?.title : null));
  const [picker, setPicker] = useState(false);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [selected, setSelected] = useState<TaskTarget | null>(null);
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [returned, setReturned] = useState<string | null>(null);
  const originTitle = useAgents((s) => (origin && typeof origin === "object" ? s.tasks.get(origin.task)?.title : null));
  const titleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLButtonElement | null>(null);
  const detail = workspace ? `${workspace.name} · ${workspace.hostName}` : projectName;
  const pick = useCallback(() => setPicker(true), []);
  const dismissPicker = useCallback(() => {
    setPicker(false);
    // A touch in WebKit doesn't focus the opener, so the sheet can't restore it itself.
    requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true }));
  }, []);
  const back = useCallback(() => {
    setSelected(null);
    setOrigin(null);
    setReturned(null);
    closeInline();
    requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
  }, []);
  const select = useCallback(
    (next: TaskTarget) => {
      const current = useAgents.getState().docked;
      dismissPicker();
      setReturned(null);
      if (next.task !== current) {
        setOrigin((first) => {
          if (first && typeof first === "object" && first.task === next.task) return null;
          return first ?? (current ? { task: current } : null);
        });
      }
      setSelected(next);
      openTask(next.task);
    },
    [dismissPicker],
  );

  useLayoutEffect(() => {
    if (!shown || !loaded || !target || useActiveWorkspace.getState().target !== target) return;
    const { viewingTask } = useActiveWorkspace.getState();
    let active = true;
    queueMicrotask(() => {
      if (!active || useActiveWorkspace.getState().target !== target) return;
      useActiveWorkspace.setState({ target: null });
      setOrigin(viewingTask ? { task: viewingTask } : homeOpen ? "home" : previous ? "workspace" : null);
      select(target);
    });
    return () => {
      active = false;
    };
  }, [target, shown, loaded, homeOpen, previous, select]);
  useLayoutEffect(() => {
    if (!workspace || !shown || !docked || !title) return;
    useActiveWorkspace.setState({ viewingTask: docked });
    return () => {
      if (useActiveWorkspace.getState().viewingTask === docked) useActiveWorkspace.setState({ viewingTask: null });
    };
  }, [workspace, shown, docked, title]);

  const nav = useMemo(() => {
    if (previewTask) return { title: tx("Preview"), detail: previewTitle ?? undefined, back: closePreview };
    if (homeOpen) return { title: tx("New Task"), detail, back };
    if (!docked) return null;
    return {
      title: (
        <button
          type="button"
          ref={titleRef}
          className={styles.title}
          aria-haspopup="dialog"
          aria-expanded={picker}
          aria-description={tx("Switch Task")}
          title={tx("Switch Task")}
          onClick={pick}
        >
          <span>
            <span>{title ?? tx("Agents")}</span>
            <Icon name="chevron-down" size={13} />
          </span>
          {detail && <small>{detail}</small>}
        </button>
      ),
      back,
      actions: title ? <TaskMenuButton key={docked} id={docked} /> : null,
    };
  }, [previewTask, previewTitle, homeOpen, docked, title, tx, pick, picker, back, detail]);
  useToolWindowPageNav(nav);

  const session = useMemo(() => {
    if (!workspace) return null;
    const returnName = origin === "workspace" ? previous?.hostName : origin === "home" ? tx("New Task") : originTitle;
    const returnTo =
      origin && returnName && !(typeof origin === "object" && origin.task === docked)
        ? {
            name: returnName,
            run: (answered: boolean) => {
              if (origin === "workspace") {
                void executeAction("phone.previousWorkspace");
                return;
              }
              setOrigin(null);
              setSelected(null);
              if (origin === "home") openHome();
              else {
                setReturned(answered ? origin.task : null);
                openTask(origin.task);
              }
            },
          }
        : undefined;
    return {
      workspace,
      target: selected?.task === docked ? selected : null,
      pick,
      select,
      returnTo,
      returned: !!returned && returned === docked,
    };
  }, [workspace, origin, previous, originTitle, docked, selected, pick, select, returned, tx]);
  const page = previewTask ? (
    <PreviewPage task={previewTask} />
  ) : homeOpen ? (
    <HomeEditor docked />
  ) : docked ? (
    <PhoneSession.Provider value={session}>
      <SessionEditor
        docked
        input={{ kind: SESSION_KIND, key: sessionKey(docked), data: { task: docked, title: title ?? undefined } }}
      />
    </PhoneSession.Provider>
  ) : null;
  return (
    <>
      <PhoneStack detail={page}>
        <PhoneTaskList
          key={pendingOnly ? "pending" : "all"}
          pendingOnly={pendingOnly}
          toggleFilter={() => setPendingOnly((v) => !v)}
          onSelect={(next, row) => {
            listRef.current = row;
            select(next);
          }}
        />
      </PhoneStack>
      {shown && docked && picker && (
        <Sheet title={tx("Switch Task")} onDismiss={dismissPicker}>
          <div className={styles.sheetMeta}>{detail}</div>
          <PhoneTaskList current={docked} onSelect={select} />
        </Sheet>
      )}
    </>
  );
}
