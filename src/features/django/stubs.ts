/**
 * Without type stubs basedpyright cannot see Django's managers and model fields
 * (`Coffee.objects` is an error, `coffee.name` Unknown). django-types (stubs that need no mypy
 * plugin) fixes that: a banner on the Python files of a Django project offers to install it.
 * With a Docker, Compose or WSL interpreter it goes into the IDE's own interpreter for the type
 * checker, whose stub packages come before the container's libraries: the image stays as it is.
 */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { notifications, type EditorBanner } from "@/workbench/contributions";
import { upsertTask } from "@/workbench/tasks";

export const STUBS = "django-types";

interface StubsState {
  python: string | null;
  /** A run target's snapshot packages: `python` is then the IDE's interpreter for its libraries. */
  container: readonly string[] | null;
  /** Django is installed, stubs aren't. */
  missing: boolean;
  installing: boolean;
  /** Banner dismissed until the project is reopened. */
  ignored: boolean;
}

const initial = (): StubsState => ({
  python: null,
  container: null,
  missing: false,
  installing: false,
  ignored: false,
});
export const useStubs = create<StubsState>(initial);

/** Bumped by each reset: a check started for the previous project doesn't write into the store. */
let epoch = 0;
/** Bumped by each check: only the latest one (another interpreter's, say) writes. */
let latest = 0;
export interface StubsCheck {
  epoch: number;
  check: number;
}
/** Taken when a check starts: any check started before it no longer writes. */
export const startCheck = (): StubsCheck => ({ epoch, check: ++latest });
export const isCurrent = (token: StubsCheck) => token.epoch === epoch && token.check === latest;
export function resetStubs() {
  epoch++;
  useStubs.setState(initial());
}

/**
 * The wait before checking again while a snapshot is being taken: backs off to 30 s and gives up
 * (null) after about 30 min, beyond the snapshot's own probe and copy timeouts.
 */
export function snapshotRetryDelay(attempt: number): number | null {
  if (attempt >= 64) return null;
  return Math.min(2000 * 2 ** attempt, 30_000);
}

/** Django without django-types or django-stubs. */
export const needsStubs = (packages: readonly string[]) =>
  packages.includes("django") && !packages.some((p) => p === STUBS || p === "django-stubs");

/** A virtual environment (venv, virtualenv, conda), the only kind the banner installs into: not the system Python. */
async function isEnvironment(python: string): Promise<boolean> {
  const parts = python.replace(/\\/g, "/").split("/");
  // `env/bin/python`, `env\Scripts\python.exe`, and a Windows conda env's `env\python.exe`.
  const roots = [parts.slice(0, -2).join("/"), parts.slice(0, -1).join("/")];
  const kinds = await Promise.all(
    roots.flatMap((root) =>
      ["pyvenv.cfg", "conda-meta"].map((name) => call(commands.fsEntryKind(`${root}/${name}`)).catch(() => null)),
    ),
  );
  return kinds.some(Boolean);
}

const normalized = (name: string) => name.toLowerCase().replace(/_/g, "-");

/**
 * `python`: null when there is nothing to check, which hides the banner. `container`: the
 * packages of a run target's snapshot; `python` is then the IDE's interpreter for it, which holds the stubs.
 */
export async function checkStubs(
  python: string | null,
  container?: readonly string[],
  token: StubsCheck = startCheck(),
): Promise<void> {
  const missing =
    python !== null &&
    (await isEnvironment(python)) &&
    needsStubs([
      ...(container ?? []).map(normalized),
      ...(await call(commands.sdkPythonPackages(python, false, nextRequestId())).catch(() => [])).map((p) =>
        normalized(p.name),
      ),
    ]);
  // Without an interpreter to install into there is no banner, so the container's packages are not kept either.
  if (isCurrent(token)) useStubs.setState({ python, container: python ? (container ?? null) : null, missing });
}

export async function install() {
  const { python, installing } = useStubs.getState();
  if (!python || installing) return;
  useStubs.setState({ installing: true });
  const id = `django-types:${python}`;
  const title = tx("Installing django-types");
  const request = nextRequestId();
  const channel = new Channel<string>();
  const cancel = () => void commands.cancelRequest(request);
  channel.onmessage = (line) =>
    line.trim() && upsertTask({ id, title, message: line.trim(), fraction: null, done: false, cancel });
  upsertTask({ id, title, message: null, fraction: null, done: false, cancel });
  try {
    await call(commands.sdkPythonPip(python, STUBS, false, false, false, request, channel));
    // The type checker reads installed packages when it starts.
    await Promise.all(["basedpyright", "pyright"].map((n) => call(commands.lspRestartNamed(n)).catch(() => {})));
  } catch (e) {
    notifications().notify({ level: "error", title: tx("Cannot install django-types"), body: String(e) });
  } finally {
    upsertTask({ id, title, message: null, fraction: 1, done: true });
    useStubs.setState({ installing: false });
    await checkStubs(python, useStubs.getState().container ?? undefined);
  }
}

export function useStubsBanner(path: string): EditorBanner | null {
  const show = useStubs((s) => s.missing && !s.ignored && !s.installing);
  const container = useStubs((s) => s.container !== null);
  if (!show || !path.endsWith(".py")) return null;
  return {
    text: container
      ? "Install django-types for the IDE's type checker to complete Django model fields and managers. The image and the project are not changed"
      : "Install django-types into this project's virtual environment to complete Django model fields and managers",
    actions: [
      { label: "Install", run: () => void install() },
      { label: "Ignore", run: () => useStubs.setState({ ignored: true }) },
    ],
  };
}
