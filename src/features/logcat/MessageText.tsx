/**
 * A Logcat message with its JVM stack frames (`at com.foo.Bar.baz(Bar.kt:42)`) and URLs as
 * links, found and resolved like the run console's (`features/run/links.ts`).
 */
import { useMemo, type MouseEvent, type ReactNode } from "react";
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

/** One project file opens at once; several (a class in two flavors' source sets) offer a chooser. */
async function openFrame(target: FileTarget, anchor: PopupPoint) {
  const root = useProject.getState().project?.root ?? "/";
  const paths = target.className ? await nameCandidates(target) : [];
  if (paths.length < 2) return openTarget(target, root);
  const line = Math.max(0, (target.line ?? 1) - 1);
  const items = await locationItems(
    paths.map((path) => ({ path, range: { start: { line, col: 0 }, end: { line, col: 0 } } })),
  );
  openPopup({ kind: "list", anchor, title: tx`Choose Target File`, items });
}

export function MessageText({ message }: { message: string }) {
  const links = useMemo(() => messageLinks(message), [message]);
  if (!links.length) return <>{message}</>;
  const activate = (e: MouseEvent<HTMLAnchorElement>, link: OutputLink) => {
    e.preventDefault();
    if (window.getSelection()?.toString()) return;
    if (link.kind === "url") {
      void openUrl(link.url);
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
        role="link"
        tabIndex={-1}
      >
        {message.slice(link.start, link.end)}
      </a>,
    );
    pos = link.end;
  }
  out.push(message.slice(pos));
  return <>{out}</>;
}
