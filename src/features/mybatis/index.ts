import { lazyEditorExtension, registerEditorContribution } from "@/editor/api";
import { gitRevisionOf } from "@/platform/virtualDocs";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";

function activateMapperNavigation() {
  const extensions = lazyEditorExtension(
    (ctx) => !ctx.large && /\.(?:java|xml)$/i.test(ctx.path) && (!ctx.virtual || !!gitRevisionOf(ctx.path)),
    () => import("./navigation").then((m) => m.mapperNavigation),
  );
  return registerEditorContribution({
    id: "mybatis.navigation",
    order: 59,
    extensions,
    diffExtensions: extensions,
    revisionExtensions: (_, path) => extensions({ doc: -1, path, language: "", uiMode: null, readOnly: true }),
  });
}

export function activate() {
  const reset = () => {
    void import("./config").then((m) => m.invalidateBindings());
  };
  const off = [
    onIdeEvent("fsChanged", (e) => {
      if ([...e.created, ...e.removed, ...e.modified].some((p) => /(?:Config(?:uration)?|Application)\.java$/.test(p)))
        reset();
    }),
    activateMapperNavigation(),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) reset();
    }),
  ];
  return () => {
    for (const dispose of off) dispose();
    reset();
  };
}
