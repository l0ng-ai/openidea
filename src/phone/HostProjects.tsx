import { useState } from "react";
import { tx, useTx } from "@/platform/i18n";
import { parseRemoteLocation } from "@/platform/remote";
import { Button, IconButton, SearchField, T } from "@/ui";
import { PageBar } from "./connections";
import { projectLabels, ProjectRow, Transport } from "./WorkspaceViews";
import { isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";
import type { PhoneSession } from "./route";
import styles from "./PhoneGate.module.css";

export function HostProjects({
  host,
  session,
  projects,
  offline,
  via,
  onBack,
  onOpen,
  onRefresh,
  onAllow,
  onFolder,
  onForget,
  onPin,
  onRemove,
  onClose,
  pending,
}: {
  host: PhoneHost;
  session: PhoneSession;
  projects: Workspace[];
  offline: boolean;
  via?: string;
  onBack: () => void;
  onRefresh: () => void;
  onOpen: (w: Workspace, target?: "pending") => void;
  onAllow: (w: Workspace) => void;
  onFolder: () => void;
  onForget: () => void;
  onPin: (w: Workspace) => void;
  onRemove: (w: Workspace) => void;
  onClose: (w: Workspace) => void;
  pending: (key: string) => number;
}) {
  const t = useTx();
  const [query, setQuery] = useState("");
  const names = projectLabels(projects);
  const rows = projects.filter((w) => names.matches(w, query));
  const folders = !via && session.commands.includes("host_list_dir");
  const allow = isPairedDesktop(session) && session.commands.includes("mobile_host_allow");
  const transport = host.transport === "ssh" ? "SSH" : "P2P";
  const path = host.relayed === undefined ? transport : host.relayed ? t("P2P (Relay)") : t("P2P (Direct)");
  const detail = via ? t`${via} via ${host.name}` : `${host.name} · ${path}`;
  return (
    <>
      <PageBar title={t("Projects")} detail={detail} back={onBack}>
        <IconButton title="Refresh" icon="refresh" iconSize={18} onClick={onRefresh} />
      </PageBar>
      <div className={styles.panel}>
        {offline && (
          <div className={styles.disconnected}>
            <span role="status">
              <T>Server disconnected</T>
            </span>
            <Button onClick={onRefresh}>
              <T>Reconnect</T>
            </Button>
          </div>
        )}
        <div className={styles.pathBar}>
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder="Search projects"
            aria-label={t("Search projects")}
          />
          {folders && (
            <Button disabled={offline} icon="folder-open" onClick={onFolder}>
              <T>Open Folder</T>
            </Button>
          )}
        </div>
        <div className={styles.scroll}>
          {projects.length === 0 ? (
            <div className={styles.empty}>
              <h2>{tx`No recent projects on ${via ?? host.name}`}</h2>
              <p>
                {folders ? (
                  <T>Choose the first folder to open as a project.</T>
                ) : (
                  <T>Open a project on the computer first, or update OpenIDEA to browse folders.</T>
                )}
              </p>
            </div>
          ) : rows.length === 0 ? (
            <p>
              <T>No matching projects</T>
            </p>
          ) : (
            [true, false].map((open) => {
              const group = rows.filter((w) => w.open === open);
              if (!group.length) return null;
              return (
                <section key={String(open)}>
                  <h2 className={styles.sectionTitle}>{open ? <T>Open Projects</T> : <T>Recent Projects</T>}</h2>
                  {group.map((w) => {
                    const kind = parseRemoteLocation(w.path)?.target.kind;
                    const canAllow = !offline && allow && (kind === "ssh" || kind === "iroh");
                    return (
                      <ProjectRow
                        key={w.path}
                        workspace={w}
                        {...names.row(w)}
                        onOpen={() => onOpen(w)}
                        pending={pending(w.key)}
                        onPending={() => onOpen(w, "pending")}
                        onPin={() => onPin(w)}
                        onRemove={() => onRemove(w)}
                        onAllow={canAllow ? () => onAllow(w) : undefined}
                        onClose={open && !offline ? () => onClose(w) : undefined}
                      />
                    );
                  })}
                </section>
              );
            })
          )}
        </div>
        <div className={styles.hostFooter}>
          <Transport kind={host.transport} />
          {host.rttMs != null && !offline && (
            <span className={styles.latency}>{t`RTT ${host.rttMs === 0 ? "<1" : host.rttMs} ms`}</span>
          )}
          <Button variant="ghost" onClick={onForget}>
            <T>Forget on This Phone…</T>
          </Button>
        </div>
      </div>
    </>
  );
}
