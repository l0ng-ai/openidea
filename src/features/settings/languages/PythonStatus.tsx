import { useEffect, useRef } from "react";
import { create } from "zustand";
import { executeAction, registerActions } from "@/platform/actions";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { notifications, registerEditorBanner, registerStatusItem, type EditorBanner } from "@/workbench/contributions";
import { useEditorRegistry } from "@/editor/api";
import { BarButton, Menu, type MenuItem } from "@/ui";
import { Icon } from "@/ui/icons";
import { effectivePython, interpreterTarget, targetChoices, useSdks, type Sdk } from "./api";
import { CREATE_VENV_ACTION, isCreateVenvArgs, runCreateVenvTask } from "./createVenvTask";
import { tildify } from "./components";
import { validateRunTargets } from "@/platform/remoteSettings";
import { interpreterIcon, interpreterPathKey } from "./interpreters";
import { indexedExtensions, trackStatusWidgetAvailability } from "./statusAvailability";

/** What the widget last resolved for a project, so the popup action can read it without a render. */
interface Status {
  root: string;
  configured: string;
  python: string | null;
  sdks: Sdk[];
}

const usePythonRoot = create<string | null>(() => null);
const usePopup = create<{ open: boolean; status: Status | null }>(() => ({ open: false, status: null }));
const close = () => usePopup.setState({ open: false });
const reset = () => usePopup.setState({ open: false, status: null });

/** Settings arrays default to `[]`; a stable instance keeps the store selector from re-rendering. */
const EMPTY: string[] = [];

/** Whether the widget is on screen, read straight from the stores (the action runs outside a render). */
function popupShown(): boolean {
  const project = useProject.getState();
  const root = project.project?.root;
  const configured = project.settings?.languages?.python?.interpreter ?? "";
  const status = usePopup.getState().status;
  return !!root && status?.root === root && status.configured === configured;
}
const markers = [
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "Pipfile",
  "pyrightconfig.json",
  "ty.toml",
  "uv.lock",
  "poetry.lock",
  "SConstruct",
  "SConscript",
  ".python-version",
];

export function isPythonPath(path: string): boolean {
  const name = path.replaceAll("\\", "/").split("/").at(-1)!;
  return /\.(py|pyi|pyw)$/.test(name) || markers.includes(name) || /^requirements[\w.-]*\.txt$/.test(name);
}

/**
 * The directory the interpreter lookup asks about: the open file's, when it lies in a
 * workspace member (the backend then resolves that member's settings first). Paths
 * outside the workspace or without one resolve as before (`null`).
 */
export function nearMember(projects: string[] | undefined, file: string | null | undefined): string | null {
  if (!projects?.length || !file) return null;
  const path = file.replaceAll("\\", "/");
  const dir = path.slice(0, path.lastIndexOf("/")) || null;
  if (!dir) return null;
  const member = projects
    .filter((root) => dir === root || dir.startsWith(root.replaceAll("\\", "/") + "/"))
    .sort((a, b) => b.length - a.length)[0];
  return member ? dir : null;
}

export function interpreterChoices(sdks: Sdk[], current: string | null): (Sdk | { path: string; name: string })[] {
  const choices = [...new Map(sdks.map((sdk) => [sdk.path, sdk])).values()];
  if (!current || choices.some((sdk) => sdk.path === current)) return choices;
  return [...choices, { path: current, name: current }];
}

async function hasPythonFiles(): Promise<boolean> {
  const extensions = await indexedExtensions();
  if (["py", "pyi", "pyw"].some((ext) => extensions.has(ext))) return true;
  const names = markers.filter((name) => {
    const dot = name.lastIndexOf(".");
    return dot <= 0 || extensions.has(name.slice(dot + 1));
  });
  const matches = await Promise.all(names.map((name) => call(commands.findFilesNamed(name))));
  if (matches.some((paths) => paths.length > 0)) return true;
  // requirements-dev.txt and similar names are not exact markers.
  if (!extensions.has("txt")) return false;
  return (await call(commands.findFiles("requirements", 10000))).some((file) => isPythonPath(file.path));
}

function PythonStatus() {
  const root = useProject((s) => s.project?.root);
  const trusted = useProject((s) => s.project?.trusted !== false);
  const configured = useProject((s) => s.settings?.languages?.python?.interpreter ?? "");
  const visible = usePythonRoot() === root || !!configured;
  const runTargets = useProject((s) => s.settings?.runTargets);
  const hidden = useProject((s) => s.settings?.languages?.python?.hiddenInterpreters ?? EMPTY);
  const members = useProject((s) => s.project?.workspace?.projects);
  const status = usePopup((s) => s.status);
  const open = usePopup((s) => s.open);
  // A workspace member's files resolve through that member's own settings first,
  // so the widget names the interpreter the open file actually runs with.
  const near = useEditorRegistry((s) => nearMember(members, s.active?.ctx.path));
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    reset();
    if (!root || !visible || !trusted || !isTauri()) return;
    let live = true;
    let sequence = 0;
    let detected: Promise<Sdk[]> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const request = ++sequence;
      try {
        const [python, sdks] = await Promise.all([
          effectivePython(near),
          (detected ??= call(commands.sdkDetect("python"))).then((found) => [
            ...(useSdks.getState().byKind.python ?? []),
            ...found,
          ]),
        ]);
        if (live && sequence === request) usePopup.setState({ status: { root, configured, python, sdks } });
      } catch (e) {
        console.warn("Cannot refresh Python interpreter status", e);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 300);
    };
    void refresh();
    const off = [
      onIdeEvent("fsChanged", (e) => {
        if (e.created.length || e.removed.length) detected = undefined;
        if (
          e.created.length ||
          e.removed.length ||
          e.modified.some((path) => markers.includes(path.replaceAll("\\", "/").split("/").at(-1)!))
        )
          schedule();
      }),
      onIdeEvent("settingsChanged", () => {
        detected = undefined;
        schedule();
      }),
      // An environment created or added in Settings may live outside the project (conda's
      // envs directory), so no file event announces it; the configured path may not change.
      useSdks.subscribe((s, prev) => {
        if (s.byKind.python === prev.byKind.python) return;
        detected = undefined;
        schedule();
      }),
    ];
    return () => {
      live = false;
      clearTimeout(timer);
      off.forEach((dispose) => dispose());
      reset();
    };
  }, [root, visible, configured, trusted, near]);
  // The widget only renders once its project's status is in the store, so the popup action
  // sees the same state as the button without waiting for an effect to publish a flag.
  if (!popupShown() || !status) return null;
  const current = status;
  // Interpreters removed on the All Interpreters page are no longer offered.
  const ignored = new Set(hidden.map(interpreterPathKey));
  const choices = interpreterChoices(
    current.sdks.filter((sdk) => !ignored.has(interpreterPathKey(sdk.path))),
    current.python,
  );
  // Docker / Compose run targets can be the interpreter too (`target:<id>`).
  const targets = targetChoices(validateRunTargets(runTargets));
  const target = interpreterTarget(current.configured) ? current.configured.trim() : null;
  const targetLabel = target ? (targets.find((t) => t.value === target)?.label ?? target) : null;
  // A configured interpreter the backend cannot resolve (its file is gone) reads
  // as "Invalid" — PyCharm marks such SDKs instead of showing them as working.
  const invalid = !target && !!current.configured && !current.python;
  const label =
    targetLabel ??
    (invalid
      ? tx("Invalid interpreter")
      : (choices.find((sdk) => sdk.path === current.python)?.name ?? tx("No interpreter")));
  const select = (value: string) => void executeAction("python.selectInterpreter", value);
  const names = new Map<string, number>();
  for (const sdk of choices) names.set(sdk.name, (names.get(sdk.name) ?? 0) + 1);
  const items: MenuItem[] = [
    { kind: "header", label: "Python Interpreter" },
    ...choices.map((sdk): MenuItem => ({
      label: sdk.name,
      icon: interpreterIcon("source" in sdk ? sdk.source : ""),
      verbatim: true,
      // Several system interpreters share a name ("Python 3.11"); their paths tell them apart.
      shortcut: (names.get(sdk.name) ?? 0) > 1 ? tildify(sdk.path) : undefined,
      checked: !target && sdk.path === current.python,
      run: () => select(sdk.path),
    })),
    ...targets.map((t): MenuItem => ({
      label: t.label,
      verbatim: true,
      shortcut: t.detail,
      checked: t.value === target,
      run: () => select(t.value),
    })),
    { kind: "separator" },
    { kind: "action", action: "python.addInterpreter" },
    { kind: "action", action: "python.interpreterSettings" },
  ];
  return (
    <>
      <BarButton
        ref={anchor}
        tooltip={
          target
            ? (targets.find((t) => t.value === target)?.detail ?? target)
            : invalid
              ? tx("The configured interpreter does not exist")
              : (current.python ?? tx("No interpreter"))
        }
        aria-label={tx`Python Interpreter: ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => void executeAction("python.interpreterPopup")}
      >
        {!target && (!current.python || invalid) && <Icon name="warning" size={14} />}
        {label}
      </BarButton>
      <Menu
        open={open}
        onClose={close}
        anchor={anchor}
        placement="top-end"
        items={items}
        aria-label="Python Interpreter"
      />
    </>
  );
}

/**
 * A Python file of the project while no interpreter resolves for it: the project-wide banner
 * PyCharm shows, with the interpreter chooser and the settings. It follows the status widget's
 * lookup, so it appears only where that widget has answered.
 */
export function usePythonInterpreterBanner(path: string): EditorBanner | null {
  const root = useProject((s) => s.project?.root);
  const status = usePopup((s) => s.status);
  if (!root || !status || status.root !== root || status.python || interpreterTarget(status.configured)) return null;
  if (!/\.pyi?$/i.test(path) || !isSameOrInside(path, root)) return null;
  return {
    text: status.configured.trim()
      ? "Invalid Python interpreter selected for the project"
      : "No Python interpreter configured for the project",
    level: "warning",
    actions: [
      { label: "Configure Python Interpreter", run: () => void executeAction("python.interpreterPopup") },
      { label: "Interpreter Settings", run: () => void executeAction("python.interpreterSettings") },
    ],
  };
}

export function activatePythonStatus(): () => void {
  const dispose = [
    registerStatusItem({
      id: "python.interpreter",
      title: "Python Interpreter",
      align: "right",
      priority: 90,
      component: PythonStatus,
    }),
    registerEditorBanner({ id: "python.noInterpreter", order: 15, useBanner: usePythonInterpreterBanner }),
    // The widget's own rule (Python files or a configured interpreter), also while it is hidden.
    trackStatusWidgetAvailability(
      "python.interpreter",
      async () => !!useProject.getState().settings?.languages?.python?.interpreter || (await hasPythonFiles()),
      (root) => usePythonRoot.setState(root),
    ),
    registerActions([
      {
        id: "python.interpreterPopup",
        title: "Python Interpreter",
        category: "Settings",
        when: "projectOpen",
        run: () =>
          popupShown()
            ? usePopup.setState((s) => ({ open: !s.open }))
            : void executeAction("file.settings", "python.interpreter"),
      },
      {
        id: "python.selectInterpreter",
        title: "Select Python Interpreter",
        category: "Settings",
        hidden: true,
        run: async ({ arg }) => {
          const project = useProject.getState().project;
          if (!project || typeof arg !== "string" || !arg) return;
          try {
            const settings = await call(
              commands.settingsSet("project", "languages.python.interpreter", JSON.stringify(arg)),
            );
            if (useProject.getState().project === project) useProject.setState({ settings });
          } catch (e) {
            notifications().notify({ level: "error", title: "Cannot select Python interpreter", body: String(e) });
          }
        },
      },
      {
        id: CREATE_VENV_ACTION,
        title: "Create Python Environment",
        category: "Settings",
        hidden: true,
        run: async ({ arg }) => {
          if (isCreateVenvArgs(arg)) await runCreateVenvTask(arg);
        },
      },
      {
        id: "python.addInterpreter",
        title: "Add New Interpreter…",
        category: "Settings",
        when: "projectOpen",
        run: () => void executeAction("file.settings", "python.interpreter#add"),
      },
      {
        id: "python.interpreterSettings",
        title: "Interpreter Settings…",
        category: "Settings",
        when: "projectOpen",
        run: () => void executeAction("file.settings", "python.interpreter"),
      },
    ]),
  ];
  return () => {
    reset();
    dispose.reverse().forEach((d) => d());
  };
}
