import { useId, useRef, useState, type MouseEvent } from "react";
import { buildToolProjectDirectory, useBuildModel } from "@/platform/buildModel";
import { useTx, useTxTemplate } from "@/platform/i18n";
import type { BeforeLaunchTask, BuildTool, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Dialog, Icon, IconButton, Input, Menu, Select, T, type MenuItem, type SelectOption } from "@/ui";
import { useContributions } from "@/workbench/contributions";
import { toolWindowTitle } from "@/workbench/toolwindows/title";
import { UNREAL_PROGRAM } from "./unreal";
import { TASK_LABELS, taskLabel, type BeforeLaunchKind } from "./beforeLaunch";
import { configIcon } from "./configs";
import { TOMCAT_BUILD_TASK } from "./tomcat";
import { COMPOUND } from "./types";
import styles from "./Run.module.css";

const BUILD_TOOLS = ["maven", "gradle"] as const;
const TASK_ICONS: Readonly<Partial<Record<string, string>>> = {
  build: "build-project",
  buildModule: "build-project",
  buildArtifacts: "build-rebuild",
  dotnetBuild: "build-project",
  unrealBuild: "build-project",
  unrealCook: "package",
  [TOMCAT_BUILD_TASK]: "build-project",
  run: "run",
  tool: "settings",
  command: "terminal",
  maven: "file-maven",
  gradle: "file-gradle",
};

function buildToolKind(kind: string): kind is BuildTool {
  return kind === "maven" || kind === "gradle";
}

function BuildToolTaskDialog({
  kind,
  task,
  projects,
  onClose,
  onSave,
}: {
  kind: BuildTool;
  task?: BeforeLaunchTask;
  projects: SelectOption[];
  onClose: () => void;
  onSave: (task: BeforeLaunchTask) => void;
}) {
  const tx = useTx();
  const projectId = useId();
  const lineId = useId();
  const [directory, setDirectory] = useState(task?.projectDir ?? projects[0]?.value ?? null);
  const [line, setLine] = useState(task?.target ?? "");
  const save = () => {
    if (directory && line.trim()) onSave({ kind, target: line.trim(), projectDir: directory });
  };
  return (
    <Dialog
      open
      title={TASK_LABELS[kind]}
      width={460}
      onClose={onClose}
      buttons={[
        {
          role: "default",
          label: "OK",
          disabled: !line.trim() || !projects.some((project) => project.value === directory),
          onClick: save,
        },
        { role: "cancel", label: "Cancel" },
      ]}
    >
      <div className={styles.taskDialogFields}>
        <label htmlFor={projectId}>
          {kind === "maven" ? tx("Maven project (working directory)") : tx("Gradle project")}
        </label>
        <Select id={projectId} value={directory} options={projects} onChange={setDirectory} searchable />
        <label htmlFor={lineId}>{tx("Command line")}</label>
        <Input id={lineId} mono value={line} onChange={(e) => setLine(e.target.value)} data-autofocus="" />
      </div>
    </Dialog>
  );
}

export function BeforeLaunchTasks({
  config,
  all,
  tasks,
  onChange,
  tomcatBuild,
}: {
  config: RunConfig;
  all: readonly RunConfig[];
  tasks: readonly BeforeLaunchTask[];
  onChange: (tasks: BeforeLaunchTask[]) => void;
  tomcatBuild?: boolean;
}) {
  const tx = useTx();
  const txTemplate = useTxTemplate();
  const externalTools = useWorkflowSettings((s) => s.externalTools);
  const toolWindows = useContributions((s) => s.toolWindows);
  const root = useProject((s) => s.project?.root);
  const model = useBuildModel((s) => (s.root === root ? s.model : null));
  const [menu, setMenu] = useState<"add" | { index: number; anchor: HTMLButtonElement } | null>(null);
  const [edit, setEdit] = useState<{ kind: BuildTool; index?: number } | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const projects: Record<BuildTool, SelectOption[]> = { maven: [], gradle: [] };
  if (root) {
    const option = (name: string, dir: string): SelectOption => {
      const value = buildToolProjectDirectory(root, dir);
      return { value, label: `${name} (${value})`, verbatim: true };
    };
    projects.maven = (model?.maven?.projects ?? []).map((project) => option(project.displayName, project.dir));
    projects.gradle = (model?.gradle ?? []).flatMap((build) =>
      build.projects.map((project) => option(project.name, project.dir)),
    );
  }

  const add = (task: BeforeLaunchTask) => {
    if (tasks.at(-1)?.kind === TOMCAT_BUILD_TASK) onChange([...tasks.slice(0, -1), task, tasks.at(-1)!]);
    else onChange([...tasks, task]);
  };
  const addTask = (kind: BeforeLaunchKind, target = "") => add({ kind, target });
  const replace = (index: number, task: BeforeLaunchTask) =>
    onChange(tasks.map((other, i) => (i === index ? task : other)));
  const runnable = all.filter((c) => c.id !== config.id && c.kind !== COMPOUND);
  const taskItems: MenuItem[] = [
    ...BUILD_TOOLS.filter((tool) => projects[tool].length).map((kind) => ({
      label: TASK_LABELS[kind],
      icon: TASK_ICONS[kind],
      run: () => setEdit({ kind }),
    })),
    {
      label: TASK_LABELS.run,
      disabled: !runnable.length,
      submenu: runnable.map((c) => ({
        label: c.name,
        verbatim: true,
        icon: configIcon(c),
        run: () => addTask("run", c.id),
      })),
    },
    ...(tomcatBuild && !tasks.some((task) => task.kind === TOMCAT_BUILD_TASK)
      ? [
          {
            label: TASK_LABELS[TOMCAT_BUILD_TASK],
            icon: TASK_ICONS[TOMCAT_BUILD_TASK],
            run: () => addTask(TOMCAT_BUILD_TASK),
          },
        ]
      : []),
    { label: TASK_LABELS.build, icon: TASK_ICONS.build, run: () => addTask("build") },
    {
      label: TASK_LABELS.buildModule,
      icon: TASK_ICONS.buildModule,
      disabled: config.module == null,
      run: () => addTask("buildModule", config.module ?? ""),
    },
    { label: TASK_LABELS.buildArtifacts, icon: TASK_ICONS.buildArtifacts, run: () => addTask("buildArtifacts") },
    ...(config.kind === "dotnet"
      ? [{ label: TASK_LABELS.dotnetBuild, icon: TASK_ICONS.dotnetBuild, run: () => addTask("dotnetBuild") }]
      : []),
    ...(config.kind === "unreal"
      ? [{ label: TASK_LABELS.unrealBuild, icon: TASK_ICONS.unrealBuild, run: () => addTask("unrealBuild") }]
      : []),
    ...(config.kind === UNREAL_PROGRAM
      ? (["unrealBuild", "unrealCook"] as const).map((kind) => ({
          label: TASK_LABELS[kind],
          icon: TASK_ICONS[kind],
          run: () => addTask(kind, config.params?.target ?? ""),
        }))
      : []),
    {
      label: TASK_LABELS.tool,
      disabled: !externalTools.length,
      submenu: externalTools.map((t) => ({ label: t.name, verbatim: true, run: () => addTask("tool", t.id) })),
    },
    { label: TASK_LABELS.command, icon: TASK_ICONS.command, run: () => addTask("command") },
    {
      label: TASK_LABELS.toolWindow,
      disabled: !toolWindows.size,
      submenu: [...toolWindows.values()]
        .map((w) => ({
          label: toolWindowTitle(w),
          verbatim: true,
          icon: w.icon,
          run: () => addTask("toolWindow", w.id),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    },
  ];

  const move = (index: number, delta: -1 | 1) => {
    const next = [...tasks];
    const to = index + delta;
    [next[index], next[to]] = [next[to]!, next[index]!];
    onChange(next);
  };
  const actions = menu === "add" ? null : menu;
  const actionKind = actions ? tasks[actions.index]?.kind : undefined;

  return (
    <div className={styles.beforeLaunchTasks} role="list" aria-label={tx("Before launch tasks")}>
      {tasks.map((task, index) => {
        const label = txTemplate(taskLabel(task, all));
        const target = task.kind === "run" ? all.find((c) => c.id === task.target) : undefined;
        const icon = target ? configIcon(target) : TASK_ICONS[task.kind];
        const prefix = (
          <>
            {icon && <Icon name={icon} size={14} />}
            <span className={styles.taskOrder}>{index + 1}.</span>
          </>
        );
        const actionProps = {
          "aria-haspopup": "menu" as const,
          "aria-expanded": actions?.index === index,
          onClick: (e: MouseEvent<HTMLButtonElement>) => setMenu({ index, anchor: e.currentTarget }),
        };
        return (
          // oxlint-disable-next-line react/no-array-index-key -- tasks of one kind can repeat; position is the identity
          <div key={index} role="listitem" className={styles.taskTag}>
            {task.kind === "command" ? (
              <>
                {prefix}
                <Input
                  mono
                  className={styles.taskCommand}
                  aria-label={txTemplate(`Before launch command ${index + 1}`)}
                  value={task.target ?? ""}
                  placeholder="Shell command, e.g. make generate"
                  onChange={(e) => replace(index, { ...task, target: e.target.value })}
                />
                <IconButton icon="more" title="Task Actions" size="small" {...actionProps} />
              </>
            ) : (
              <button type="button" className={styles.taskName} title={label} {...actionProps}>
                {prefix}
                <span className={styles.taskLabel}>{label}</span>
              </button>
            )}
            <IconButton
              icon="close"
              size="small"
              iconSize={12}
              title="Remove Task"
              onClick={() => onChange(tasks.filter((_, i) => i !== index))}
            />
          </div>
        );
      })}
      <div role="listitem">
        {tasks.length ? (
          <IconButton
            ref={addRef}
            title="Add task"
            icon="plus"
            size="small"
            aria-haspopup="menu"
            aria-expanded={menu === "add"}
            onClick={() => setMenu("add")}
          />
        ) : (
          <Button
            ref={addRef}
            size="small"
            variant="ghost"
            icon="plus"
            aria-haspopup="menu"
            aria-expanded={menu === "add"}
            onClick={() => setMenu("add")}
          >
            <T>Add task</T>
          </Button>
        )}
      </div>
      <Menu open={menu === "add"} anchor={addRef} items={taskItems} onClose={() => setMenu(null)} />
      {actions && (
        <Menu
          open
          anchor={actions.anchor}
          aria-label={tx("Task Actions")}
          items={[
            ...(actionKind && buildToolKind(actionKind)
              ? [{ label: "Edit Task", icon: "edit", run: () => setEdit({ kind: actionKind, index: actions.index }) }]
              : []),
            { label: "Move Up", icon: "arrow-up", disabled: actions.index === 0, run: () => move(actions.index, -1) },
            {
              label: "Move Down",
              icon: "arrow-down",
              disabled: actions.index === tasks.length - 1,
              run: () => move(actions.index, 1),
            },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
      {edit && (
        <BuildToolTaskDialog
          kind={edit.kind}
          task={edit.index === undefined ? undefined : tasks[edit.index]}
          projects={projects[edit.kind]}
          onClose={() => setEdit(null)}
          onSave={(task) => {
            if (edit.index === undefined) add(task);
            else replace(edit.index, task);
            setEdit(null);
          }}
        />
      )}
    </div>
  );
}
