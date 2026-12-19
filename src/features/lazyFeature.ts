/**
 * On-demand activation for non-core features.
 *
 * Registers only lightweight triggers (tool window stripe metadata, action stubs,
 * file-open/project/IDE-event listeners) at startup. When any trigger fires, the
 * feature's real module is dynamically imported and activated once; its own
 * `registerToolWindow` / `registerActions` / `registerEditorKind` calls replace
 * the stubs in place (both registries guard disposal by value identity).
 */
import { createElement, useEffect, type ComponentType } from "react";
import type { IdeEvent, ProjectInfo } from "@/bindings";
import { useEditorRegistry, type EditorDocContext } from "@/editor/api";
import {
  batchActionRegistrations,
  getAction,
  registerActions,
  registerLazyActionPrefix,
  type Action,
} from "@/platform/actions";
import { emitLocalIdeEvent, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  registerEditorKind,
  registerToolWindow,
  type EditorKindContribution,
  type ToolWindowContribution,
} from "@/workbench/contributions";

export type LazyToolWindowStub = Omit<ToolWindowContribution, "component">;
export type LazyActionStub = Omit<Action, "run">;
export type LazyEditorKindStub = Omit<EditorKindContribution, "component">;

export interface LazyFeatureSpec {
  id: string;
  load: () => Promise<{ activate: () => void | (() => void) }>;
  /** Tool window metadata shown in the stripe / View › Tool Windows before load. */
  toolWindows?: readonly LazyToolWindowStub[];
  /** Custom editor kinds whose restored/opened tabs trigger load. */
  editorKinds?: readonly LazyEditorKindStub[];
  /** Actions visible in menus / Search Everywhere / keymaps before load. */
  actions?: readonly LazyActionStub[];
  /** Action id prefixes that trigger load if invoked via `executeAction` before stubbing. */
  actionPrefixes?: readonly string[];
  /** Editor language ids that trigger load when a matching file is open. */
  languages?: readonly string[];
  /** Custom editor predicate that triggers load when a matching file is open. */
  fileTest?: (ctx: EditorDocContext) => boolean;
  /** Project predicate that triggers load when a matching project is open. */
  projectTest?: (project: ProjectInfo) => boolean;
  /** Backend `IdeEvent` types that trigger load and replay buffered events after activation. */
  ideEvents?: readonly IdeEvent["type"][];
  /** Optional custom trigger hook; return a disposer if it subscribes to anything. */
  watch?: (trigger: () => Promise<void>) => void | (() => void);
}

function makeStubComponent(trigger: () => Promise<void>): ComponentType<Record<string, unknown>> {
  return function LazyFeaturePlaceholder() {
    useEffect(() => {
      void trigger();
    }, []);
    return createElement("div", { "data-lazy-feature": "" });
  };
}

export function lazyFeature(spec: LazyFeatureSpec): () => () => void {
  return () => {
    let disposed = false;
    let activated = false;
    let loading: Promise<void> | null = null;
    let featureDisposer: (() => void) | null = null;
    const triggerDisposers: Array<() => void> = [];
    const stubDisposers: Array<() => void> = [];
    const bufferedEvents: IdeEvent[] = [];

    const stopTriggers = () => {
      for (const d of triggerDisposers.splice(0).reverse()) d();
    };

    const ensureLoaded = (): Promise<void> => {
      if (activated || disposed) return Promise.resolve();
      if (loading) return loading;
      loading = spec
        .load()
        .then((mod) => {
          if (disposed || activated) return;
          activated = true;
          stopTriggers();
          batchActionRegistrations(() => {
            const d = mod.activate();
            if (d) featureDisposer = d;
          });
          // Remove any stubs the real feature did not overwrite (if it overwrote them,
          // both registries ignore stub disposal because value identity changed).
          for (const d of stubDisposers.splice(0).reverse()) d();
          for (const ev of bufferedEvents.splice(0)) emitLocalIdeEvent(ev);
        })
        .catch((e) => {
          loading = null;
          console.error(`feature ${spec.id} failed to load`, e);
        });
      return loading;
    };

    const Placeholder = makeStubComponent(ensureLoaded);

    if (spec.toolWindows?.length) {
      for (const tw of spec.toolWindows) {
        stubDisposers.push(
          registerToolWindow({
            ...tw,
            component: Placeholder as ComponentType<{ id: string }>,
          }),
        );
      }
    }

    if (spec.editorKinds?.length) {
      for (const ek of spec.editorKinds) {
        stubDisposers.push(
          registerEditorKind({
            ...ek,
            component: Placeholder as EditorKindContribution["component"],
          }),
        );
      }
    }

    if (spec.actions?.length) {
      const stubRunById = new Map<string, Action["run"]>();
      const stubActions: Action[] = spec.actions.map((a) => {
        const run: Action["run"] = async (ctx) => {
          await ensureLoaded();
          if (disposed) return;
          const real = getAction(a.id);
          if (real && real.run !== stubRunById.get(a.id)) {
            await real.run(ctx);
          }
        };
        stubRunById.set(a.id, run);
        return { ...a, run };
      });
      stubDisposers.push(registerActions(stubActions));
    }

    if (spec.actionPrefixes?.length) {
      for (const prefix of spec.actionPrefixes) {
        triggerDisposers.push(registerLazyActionPrefix(prefix, ensureLoaded));
      }
    }

    if (spec.languages?.length || spec.fileTest) {
      const langSet = spec.languages?.length ? new Set(spec.languages) : null;
      const matches = (ctx: EditorDocContext | undefined): boolean => {
        if (!ctx) return false;
        if (langSet && langSet.has(ctx.language)) return true;
        return spec.fileTest ? spec.fileTest(ctx) : false;
      };
      const checkEditors = () => {
        const { active, editors } = useEditorRegistry.getState();
        if (matches(active?.ctx)) {
          void ensureLoaded();
          return;
        }
        for (const ed of editors) {
          if (matches(ed.ctx)) {
            void ensureLoaded();
            return;
          }
        }
      };
      triggerDisposers.push(useEditorRegistry.subscribe(checkEditors));
      checkEditors();
    }

    if (spec.projectTest) {
      const checkProject = () => {
        const project = useProject.getState().project;
        if (project && spec.projectTest!(project)) void ensureLoaded();
      };
      triggerDisposers.push(useProject.subscribe(checkProject));
      checkProject();
    }

    if (spec.ideEvents?.length) {
      for (const type of spec.ideEvents) {
        triggerDisposers.push(
          onIdeEvent(type, (ev) => {
            bufferedEvents.push(ev);
            void ensureLoaded();
          }),
        );
      }
    }

    if (spec.watch) {
      const d = spec.watch(ensureLoaded);
      if (d) triggerDisposers.push(d);
    }

    return () => {
      disposed = true;
      bufferedEvents.length = 0;
      stopTriggers();
      batchActionRegistrations(() => {
        for (const d of stubDisposers.splice(0).reverse()) d();
        featureDisposer?.();
        featureDisposer = null;
      });
    };
  };
}
