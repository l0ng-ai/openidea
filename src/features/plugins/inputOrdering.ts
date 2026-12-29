import type { WorkbenchEvent } from "@/bindings";
import type { FocusedEditorContext } from "@/editor/focusedContext";
import { callDesktop, isTauri } from "@/platform/ipc";
import { guessOs } from "@/platform/platformInfo";
import { getContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { editorContext } from "./editorContext";
import { pluginsBackend } from "./backend";

// Private desktop protocol. A policy belongs to its plugin; this only associates
// the original native navigation with the callback for its editor context.
interface Bridge {
  eligible(): Promise<boolean>;
  arm(active: boolean, deliver: boolean): Promise<unknown>;
  prepare(navigation: string): Promise<unknown>;
  post(events: WorkbenchEvent[], navigation: string): Promise<string[]>;
  complete(navigation: string): Promise<unknown>;
}
interface Navigation {
  id: string;
  owner: FocusedEditorContext;
  transitioned: boolean;
  expected?: Promise<Set<string>>;
  finished: Set<string>;
  attempted: boolean;
}
const ownerEquals = (a: FocusedEditorContext | null, b: FocusedEditorContext | null) =>
  Boolean(a && b && a.view === b.view && a.doc === b.doc && a.path === b.path);

export class InputOrdering {
  private sample: FocusedEditorContext | null = null;
  private eligible = false;
  private armed = false;
  private query = 0;
  private prepared: { id: string; owner: FocusedEditorContext; retry: boolean } | null = null;
  private current: Navigation | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private bridge: Bridge,
    private focused: (sample: FocusedEditorContext) => boolean,
    private requeue: (id: string) => void,
  ) {}

  private isCurrent(navigation: Navigation) {
    return (
      this.current === navigation &&
      this.armed &&
      ownerEquals(this.sample, navigation.owner) &&
      this.focused(navigation.owner)
    );
  }

  private cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.prepared = null;
    this.current = null;
  }

  private setArmed(next: boolean, deliver = false, force = false) {
    if (!next) this.cancel();
    if (next === this.armed && !force) return;
    this.armed = next;
    void this.bridge.arm(next, deliver).catch(() => {
      this.armed = false;
      this.cancel();
    });
  }

  refresh(eligibleContext: boolean) {
    const query = ++this.query;
    if (this.sample && !this.focused(this.sample)) this.setArmed(false, this.sample.view.hasFocus);
    if (!eligibleContext) {
      this.eligible = false;
      this.setArmed(false, Boolean(this.sample?.view.hasFocus));
      return;
    }
    void this.bridge
      .eligible()
      .then((eligible) => {
        if (query !== this.query) return;
        this.eligible = eligible;
        this.setArmed(
          eligible && Boolean(this.sample && this.focused(this.sample)),
          Boolean(this.sample?.view.hasFocus),
        );
      })
      .catch(() => {
        if (query === this.query) {
          this.eligible = false;
          this.setArmed(false, Boolean(this.sample?.view.hasFocus));
        }
      });
  }

  /** Called synchronously by the one existing semantic context observer. */
  observe(sample: FocusedEditorContext | null): string | undefined {
    const same = ownerEquals(this.sample, sample);
    const changed = this.sample?.context !== sample?.context || this.sample?.language !== sample?.language;
    if (!same) this.setArmed(false);
    this.sample = sample;
    if (!sample || !this.focused(sample)) {
      this.setArmed(false);
      return;
    }
    this.setArmed(this.eligible);
    const navigation = this.current;
    if (!same || !changed || !navigation || !this.isCurrent(navigation)) return;
    if (navigation.transitioned) {
      this.complete(navigation);
      return;
    }
    navigation.transitioned = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    return navigation.id;
  }

  focusRestored() {
    if (this.sample && this.eligible && this.focused(this.sample)) this.setArmed(true, false, true);
  }

  focusLost() {
    this.setArmed(false);
  }

  /** The native gate installs the generation before forwarding the original arrow. */
  prepare(id: string, previous?: string) {
    const owner = this.sample;
    if (!this.armed || !owner || !this.focused(owner)) {
      // Native is already holding the original arrow. Decline by releasing
      // to the same owner if still valid, rather than repeatedly timing out.
      this.setArmed(false, Boolean(owner?.view.hasFocus), true);
      return;
    }
    const retry = this.current?.id === previous && this.current?.transitioned === true;
    this.cancel();
    this.prepared = { id, owner, retry };
    void this.bridge.prepare(id).catch(() => {
      if (this.prepared?.id === id) this.prepared = null;
    });
  }

  arrow(
    event: Pick<
      KeyboardEvent,
      "isTrusted" | "key" | "isComposing" | "repeat" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey" | "target"
    >,
  ) {
    const prepared = this.prepared;
    if (!prepared || !event.isTrusted) return;
    this.prepared = null;
    const sameOwner = ownerEquals(this.sample, prepared.owner) && prepared.owner.view.hasFocus;
    if (!sameOwner || !this.armed || !this.focused(prepared.owner)) {
      this.setArmed(false, sameOwner, true);
      return;
    }
    if (
      !/^Arrow(Up|Down|Left|Right)$/.test(event.key) ||
      event.isComposing ||
      prepared.owner.view.compositionStarted ||
      event.repeat ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !(event.target instanceof Node) ||
      !prepared.owner.view.contentDOM.contains(event.target)
    ) {
      void this.bridge.complete(prepared.id).catch(() => {});
      return;
    }
    const nav: Navigation = {
      id: prepared.id,
      owner: prepared.owner,
      transitioned: false,
      attempted: false,
      finished: new Set(),
    };
    this.current = nav;
    // Same-context moves are deduplicated. Only retry a switch still pending
    // at the native gate, after the new caret position has been observed.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.isCurrent(nav) || nav.transitioned) return;
      if (!prepared.retry) return this.complete(nav);
      nav.transitioned = true;
      this.requeue(nav.id);
    }, 0);
  }

  async post(events: WorkbenchEvent[], navigation?: string): Promise<void> {
    const nav = this.current;
    if (!navigation) {
      await pluginsBackend().postEvents(events);
      return;
    }
    // A delayed sample must never produce an unscoped input command.
    const admission = this.bridge.post(events, navigation);
    if (!nav || nav.id !== navigation || !this.isCurrent(nav)) {
      await admission;
      return;
    }
    const expected = admission.then((ids) => new Set(ids));
    nav.expected = expected;
    try {
      await expected;
      this.maybeComplete(nav);
    } catch {
      // A failed/unknown admission is not evidence that the plugin chose no switch.
    }
  }

  // The IPC admission only queued the event. Its actual invocation must issue
  // the command with this same token, while the native navigation is live.
  async command(navigation: string, pluginId: string): Promise<boolean> {
    const nav = this.current;
    if (!nav || nav.id !== navigation || !nav.expected || !this.isCurrent(nav)) return false;
    try {
      if (!(await nav.expected).has(pluginId) || !this.isCurrent(nav) || nav.finished.has(pluginId) || nav.attempted)
        return false;
      // One native navigation has one ordered source request.
      nav.attempted = true;
      return true;
    } catch {
      return false;
    }
  }

  finished(navigation: string, pluginId: string) {
    const nav = this.current;
    if (!nav || nav.id !== navigation || !this.isCurrent(nav)) return;
    nav.finished.add(pluginId);
    this.maybeComplete(nav);
  }

  private maybeComplete(nav: Navigation) {
    if (!nav.expected) return;
    void nav.expected
      .then((ids) => {
        if (this.isCurrent(nav) && !nav.attempted && [...ids].every((id) => nav.finished.has(id))) this.complete(nav);
      })
      .catch(() => {});
  }

  private complete(nav: Navigation) {
    if (!this.isCurrent(nav)) return;
    this.current = null;
    void this.bridge.complete(nav.id).catch(() => {});
  }

  dispose() {
    ++this.query;
    this.setArmed(false);
  }
}

const bridge: Bridge = {
  eligible: () => callDesktop("plugin_input_ordering_eligible", {}),
  arm: (active, deliver) => callDesktop("input_ordering_arm", { active, deliver }),
  prepare: (navigation) => callDesktop("input_ordering_prepare", { navigation }),
  post: (events, navigation) =>
    callDesktop("plugin_post_ordered_context", { events, editor: editorContext(), navigation }),
  complete: (navigation) => callDesktop("input_ordering_complete", { navigation }),
};

export function startInputOrdering(
  requeue: (id: string) => void,
): { ordering: InputOrdering; dispose(): void } | undefined {
  if (!isTauri() || guessOs() !== "macos" || isRemoteWindow()) return;
  const focused = (sample: FocusedEditorContext) => {
    const { project, opening, openingPath } = useProject.getState();
    return Boolean(
      project?.trusted &&
      !opening &&
      !openingPath &&
      !isRemoteWindow() &&
      document.hasFocus() &&
      sample.view.hasFocus &&
      getContext().vimMode !== true,
    );
  };
  const ordering = new InputOrdering(bridge, focused, requeue);
  const host = window as Window & { __openideaPrepareInputNavigation?: (navigation: string, previous: string) => void };
  const prepare = (navigation: string, previous: string) => ordering.prepare(navigation, previous);
  const arrow = (event: KeyboardEvent) => ordering.arrow(event);
  host.__openideaPrepareInputNavigation = prepare;
  window.addEventListener("keydown", arrow, true);
  return {
    ordering,
    dispose() {
      ordering.dispose();
      window.removeEventListener("keydown", arrow, true);
      if (host.__openideaPrepareInputNavigation === prepare) delete host.__openideaPrepareInputNavigation;
    },
  };
}
