/** Status bar widget listing language servers, with a popup to stop, restart or configure them. */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { getAction, executeAction } from "@/platform/actions";
import { BarButton, Button, Icon, IconButton, Popup, ProgressBar, T, fileIconName } from "@/ui";
import { useEditorRegistry } from "@/editor/api";
import { call, commands, isTauri, type ServerId } from "@/platform/ipc";
import { downloadJdkActions } from "@/platform/jdk";
import { basename, relativePath, useProject } from "@/platform/project";
import {
  STATUS_LABEL,
  canStop,
  restartServer,
  servedByOther,
  serverLabel,
  serversSummary,
  stopServer,
  useServers,
} from "./servers";
import styles from "./ServerStatus.module.css";
import { tx } from "@/platform/i18n";
import { useToolInstalls, useToolUpdates } from "@/workbench/contributions";

export function ServerStatus() {
  const map = useServers((s) => s.servers);
  const servers = useMemo(() => [...map.values()].sort((a, b) => serverLabel(a).localeCompare(serverLabel(b))), [map]);
  const root = useProject((s) => s.project?.root ?? "");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const active = useEditorRegistry((s) => s.active?.ctx);
  const [association, setAssociation] = useState<{ file: typeof active; root: string; ids: Set<ServerId> }>();
  useEffect(() => {
    if (!root || !active || !isTauri()) return;
    let current = true;
    void call(commands.lspDocumentServers(active.doc)).then(
      (ids) => {
        if (current) setAssociation({ file: active, root, ids: new Set(ids) });
      },
      () => {
        if (current) setAssociation(undefined);
      },
    );
    return () => {
      current = false;
    };
  }, [active, root, map]);
  const ids = association?.file === active && association?.root === root ? association.ids : undefined;
  const current = servers.filter((s) => ids?.has(s.id));
  const others = servers.filter((s) => !ids?.has(s.id));
  const summary = serversSummary(current.length ? current : servers);
  const currentSummary = current.length ? summary : null;
  // features/tools owns installing; without it, fall back to the manual hint text.
  const canInstall = !!getAction("tools.install");
  const canConfigure = !!getAction("tools.languageServers");
  const latestVersions = useToolUpdates((s) => s.latest);
  const installableTools = useToolUpdates((s) => s.canInstall);
  const installing = useToolInstalls((s) => s.installing);
  // Installed servers with a newer version; the same tool can back several servers.
  const updatable = canInstall ? servers.filter((s) => latestVersions[s.name]) : [];
  const label = currentSummary ? tx`Language servers: ${currentSummary.text}` : tx("Language servers");
  const updateLabel = updatable.length ? tx("Language server updates are available") : undefined;
  if (!root && !servers.length) return null;
  return (
    <>
      <BarButton
        ref={ref}
        aria-expanded={open}
        aria-label={updateLabel ? `${label}. ${updateLabel}` : label}
        tooltip={updatable.length ? "Language server updates are available" : "Language servers"}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.widgetIcons} aria-hidden>
          {/* Servers have no icons of their own: one icon for the file however many serve it; the popup names them. */}
          <Icon
            name={current.length && active ? fileIconName(basename(active.path), active.path) : "file-json"}
            size={14}
          />
          {summary && <span className={clsx(styles.dot, styles.indicator, styles[summary.tone])} />}
        </span>
        {updateLabel && <Icon name="update-available" size={12} className={styles.updateBadge} />}
      </BarButton>
      <Popup
        open={open}
        anchor={ref}
        placement="top-end"
        offset={6}
        onClose={() => setOpen(false)}
        aria-label="Language servers"
      >
        <div className={styles.panel}>
          {[
            { label: tx("Running on Current File"), entries: current },
            { label: tx("Running on Other Files"), entries: others },
          ].map(({ label, entries }) => (
            <section key={label} aria-label={label} className={styles.section}>
              <div className={styles.header}>{label}</div>
              {entries.length === 0 && (
                <div className={styles.empty}>
                  <T>No language servers</T>
                </div>
              )}
              {entries.map((s) => {
                // jdtls without a JDK new enough to run it: "Download JDK 25".
                const [jdkFix] = s.status === "misconfigured" ? downloadJdkActions(s.message) : [];
                const latest = latestVersions[s.name];
                // Installing (or updating): the progress replaces Install / Update and the manual hint.
                const install = installing[s.name];
                const name = serverLabel(s);
                return (
                  <div key={s.id} className={styles.server}>
                    <div className={styles.line}>
                      <span
                        className={clsx(
                          styles.dot,
                          styles[
                            install
                              ? "busy"
                              : s.status === "missing" && servedByOther(s, servers)
                                ? "idle"
                                : toneOf(s.status)
                          ],
                        )}
                        aria-hidden
                      />
                      <span className={styles.name}>{name}</span>
                      <span className={styles.status}>{install ? <T>Installing…</T> : tx(STATUS_LABEL[s.status])}</span>
                      <span className={styles.spacer} />
                      {install ? null : jdkFix ? (
                        <Button
                          size="small"
                          onClick={() => {
                            setOpen(false);
                            jdkFix.run();
                          }}
                        >
                          {jdkFix.label}
                        </Button>
                      ) : (
                        <>
                          {latest && updatable.includes(s) && (
                            <Button
                              size="small"
                              aria-label={tx`Update ${s.name}`}
                              title={tx`Version ${latest} is available.`}
                              // Stays open: the row turns into the install's progress.
                              onClick={() => void executeAction("tools.install", s.name)}
                            >
                              <T>Update</T>
                            </Button>
                          )}
                          {s.status === "missing" && canInstall && installableTools[s.name] === true && (
                            <Button
                              size="small"
                              aria-label={tx`Install ${s.name}`}
                              // Stays open: the row turns into the install's progress.
                              onClick={() => void executeAction("tools.install", s.name)}
                            >
                              <T>Install</T>
                            </Button>
                          )}
                          {canStop(s.status) && (
                            <IconButton
                              icon="stop"
                              size="small"
                              title={tx`Stop ${serverLabel(s)}`}
                              onClick={() => void stopServer(s.id)}
                            />
                          )}
                          {/* A missing server may have been installed outside the IDE since; restarting looks for it again. */}
                          <IconButton
                            icon="refresh"
                            size="small"
                            title={
                              s.status === "missing" ? tx`Check for ${s.name} again` : tx`Restart ${serverLabel(s)}`
                            }
                            onClick={() => void restartServer(s.id)}
                          />
                        </>
                      )}
                      {canConfigure && (
                        <IconButton
                          icon="settings"
                          size="small"
                          title={tx`Configure ${serverLabel(s)}…`}
                          onClick={() => {
                            setOpen(false);
                            void executeAction("tools.languageServers", s.name);
                          }}
                        />
                      )}
                    </div>
                    {(s.languages.length > 0 || s.root) && (
                      <div className={styles.meta}>
                        {s.languages.join(", ")}
                        {s.root && s.root !== root ? ` · ${relativePath(root, s.root) || s.root}` : ""}
                      </div>
                    )}
                    {install ? (
                      <div className={styles.progress}>
                        <ProgressBar value={install.fraction} aria-label={tx`Installing ${name}`} />
                        <div className={styles.message} title={install.message ?? undefined}>
                          {install.message ?? <T>Starting…</T>}
                        </div>
                      </div>
                    ) : (
                      s.message && (
                        <div className={clsx(styles.message, s.status === "missing" && styles.install)}>
                          {s.message}
                        </div>
                      )
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      </Popup>
    </>
  );
}

function toneOf(status: string): "ok" | "busy" | "error" | "idle" {
  if (status === "ready") return "ok";
  if (status === "starting" || status === "busy") return "busy";
  if (status === "crashed" || status === "missing" || status === "misconfigured") return "error";
  return "idle";
}
