/**
 * Subversion Working Copies Information (IDEA's tab of the version control tool window): every
 * working copy of the project with where it points, and what acts on that one working copy.
 */
import { useEffect, useState } from "react";
import type { SvnRepositoryInfo } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { T } from "@/ui";
import { displayPath } from "./compareData";
import { selectGitTab, setLogFilters } from "./logStore";
import { errorMessage } from "./ops";
import { useVcs } from "./store";
import { svnCleanup, svnRelocate } from "./svn";
import common from "./common.module.css";
import styles from "./SvnWorkingCopies.module.css";

type Read = { info: SvnRepositoryInfo } | { error: string };

/** The project's Subversion working copies, in root order. */
function useWorkingCopies(): string[] {
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  return roots.filter((root) => kinds[root] === "subversion");
}

export function SvnWorkingCopies() {
  const copies = useWorkingCopies();
  // Read again after each status refresh: an update, switch or relocate changes them.
  const version = useVcs((s) => s.version);
  const [read, setRead] = useState<Record<string, Read>>({});
  const key = copies.join("\n");
  useEffect(() => {
    let current = true;
    for (const root of key ? key.split("\n") : []) {
      call(commands.svnRepositoryInfo(root)).then(
        (info) => current && setRead((r) => ({ ...r, [root]: { info } })),
        (e: unknown) => current && setRead((r) => ({ ...r, [root]: { error: errorMessage(e) } })),
      );
    }
    return () => {
      current = false;
    };
  }, [key, version]);
  if (!copies.length) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copies</T>
      </div>
    );
  }
  return (
    <div className={styles.root}>
      {copies.map((root) => (
        <WorkingCopy key={root} root={root} read={read[root]} />
      ))}
    </div>
  );
}

function WorkingCopy({ root, read }: { root: string; read: Read | undefined }) {
  const info = read && "info" in read ? read.info : null;
  const rows: Array<[string, string]> = info
    ? [
        [tx("URL"), info.url],
        [tx("Repository Root"), info.rootUrl],
        [tx("Revision"), info.revision === null ? "" : `r${info.revision}`],
        [tx("Depth"), info.depth],
        ...(info.format ? [[tx("Format"), info.format] as [string, string]] : []),
      ]
    : [];
  const link = (label: string, run: () => void) => (
    <button type="button" className={common.linkButton} onClick={run}>
      {label}
    </button>
  );
  return (
    <section className={styles.copy} aria-label={displayPath(root)}>
      <h3 className={styles.path}>{displayPath(root)}</h3>
      {read && "error" in read ? (
        <div className={styles.error} role="alert">
          {read.error}
        </div>
      ) : (
        <dl className={styles.fields}>
          {rows.map(([name, value]) => (
            <div key={name} className={styles.field}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className={styles.actions}>
        {link(tx("Show Log"), () => {
          setLogFilters({ repositories: [root] });
          selectGitTab("log");
        })}
        {link(tx("Update Project…"), () => void executeAction("vcs.update", { repo: root }))}
        {link(tx("Cleanup"), () => void svnCleanup(root))}
        {link(tx("Relocate…"), () => void svnRelocate(root))}
      </div>
    </section>
  );
}
