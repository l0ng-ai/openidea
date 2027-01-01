/**
 * A Logcat message with its JVM stack frames (`at com.foo.Bar.baz(Bar.kt:42)`) and URLs as
 * links, found and resolved like the run console's (`features/run/links.ts`).
 */
import { useMemo, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { findOutputLinks, type FileTarget, type OutputLink } from "@/features/run/links";
import { nameCandidates, openTarget, openUrl } from "@/features/run/navigate";
import { locationItems } from "@/editor/lsp/navigation";
import { openPopup, type PopupPoint } from "@/editor/lsp/popupStore";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import styles from "./Logcat.module.css";

/** Stack frames and URLs only: a device's own paths (`/data/app/…/base.apk`) are not project files. */
export function messageLinks(message: string): OutputLink[] {
  return findOutputLinks(message).filter((link) => link.kind === "url" || link.target.resolve === "name");
}

/** `app/src/free` for `<root>/app/src/free/kotlin/com/acme/Tier.kt`: what tells the candidates apart. */
export function sourceSet(path: string, root: string): string {
  const relative = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const dir = relative.slice(0, relative.lastIndexOf("/"));
  const cut = ["/java/", "/kotlin/"].map((s) => `${dir}/`.indexOf(s)).filter((i) => i >= 0);
  return cut.length ? dir.slice(0, Math.min(...cut)) : dir;
}

/** One project file opens at once; several (a class in two flavors' source sets) offer a chooser. */
async function openFrame(target: FileTarget, anchor: PopupPoint) {
  const root = useProject.getState().project?.root ?? "/";
  const paths = target.className ? await nameCandidates(target) : [];
  if (paths.length < 2) return openTarget(target, root);
  const line = Math.max(0, (target.line ?? 1) - 1);
  const outer = target.className!.split("$")[0]!;
  const name = outer.slice(outer.lastIndexOf(".") + 1);
  const items = await locationItems(
    paths.map((path) => ({
      path,
      range: { start: { line, col: 0 }, end: { line, col: 0 } },
      name,
      kind: "class" as const,
      container: sourceSet(path, root),
    })),
  );
  openPopup({ kind: "list", anchor, targetKind: "targetFile", title: tx`Choose Target File`, items });
}

export function MessageText({ message }: { message: string }) {
  const links = useMemo(() => messageLinks(message), [message]);
  if (!links.length) return <>{message}</>;
  const activate = (e: MouseEvent<HTMLAnchorElement> | KeyboardEvent<HTMLAnchorElement>, link: OutputLink) => {
    e.preventDefault();
    if (e.type === "click" && window.getSelection()?.toString()) return;
    if (link.kind === "url") {
      void openUrl(link.url, true);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    void openFrame(link.target, { x: rect.left, y: rect.bottom });
  };
  const out: ReactNode[] = [];
  let pos = 0;
  for (const link of links) {
    if (link.start > pos) out.push(message.slice(pos, link.start));
    out.push(
      <a
        key={link.start}
        href={link.kind === "url" ? link.url : undefined}
        className={styles.link}
        onClick={(e) => activate(e, link)}
        onKeyDown={(e) => {
          if (e.key === "Enter") activate(e, link);
        }}
        role="link"
        tabIndex={0}
      >
        {message.slice(link.start, link.end)}
      </a>,
    );
    pos = link.end;
  }
  out.push(message.slice(pos));
  return <>{out}</>;
}
