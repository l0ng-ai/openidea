import { useCallback, useEffect, useMemo, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Icon, T } from "@/ui";
import { scanPairingCode } from "../scan";
import {
  createSshCompanionBackend,
  isDesktopProvisionTicket,
  isDirectSshPairingUri,
  type AgentDetail,
  type CompanionStateSnapshot,
  type EditorBuffer,
  type MachineView,
  type ProjectTabSnapshot,
  type RunBuffer,
  type SearchHit,
  type SshCompanionBackend,
  type TerminalBuffer,
} from "./sshBackend";
import styles from "./SshCompanionView.module.css";

type StatefulTab = "agents" | "terminals" | "run";

interface ActiveProject {
  machineId: string;
  machineLabel: string;
  projectPath: string;
}

export function SshCompanionView({
  backend: injected,
  onBackToDesktopPair,
}: {
  backend?: SshCompanionBackend;
  onBackToDesktopPair?: () => void;
}) {
  const tx = useTx();
  const backend = useMemo(() => injected ?? createSshCompanionBackend(), [injected]);
  const [state, setState] = useState<CompanionStateSnapshot | null>(null);
  const [activeProject, setActiveProject] = useState<ActiveProject | null>(null);
  const [surfaceTab, setSurfaceTab] = useState<StatefulTab>("agents");

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [agentDetail, setAgentDetail] = useState<AgentDetail | null>(null);
  const [selectedTermId, setSelectedTermId] = useState<number | null>(null);
  const [termBuffer, setTermBuffer] = useState<TerminalBuffer | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [runBuffer, setRunBuffer] = useState<RunBuffer | null>(null);

  // Ephemeral on-demand Diff sheet opened from an Agent's changed-files card (never mirrors desktop editor tabs).
  const [diffSheetOpen, setDiffSheetOpen] = useState(false);
  const [diffFiles, setDiffFiles] = useState<string[]>([]);
  const [diffActivePath, setDiffActivePath] = useState<string | null>(null);
  const [diffBuffer, setDiffBuffer] = useState<EditorBuffer | null>(null);
  const [diffMode, setDiffMode] = useState<"diff" | "code">("diff");

  const [openProjMachineId, setOpenProjMachineId] = useState<string | null>(null);
  const [syncSheetOpen, setSyncSheetOpen] = useState(false);
  const [qrInput, setQrInput] = useState("");
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [replyText, setReplyText] = useState("");
  const [banner, setBanner] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const next = await backend.getState();
    setState(next);
    return next;
  }, [backend]);

  useEffect(() => {
    let mounted = true;
    void backend.getState().then((next) => {
      if (mounted) setState(next);
    });
    return () => {
      mounted = false;
    };
  }, [backend]);

  const currentMachine: MachineView | null = useMemo(
    () => (activeProject ? (state?.machines.find((m) => m.config.id === activeProject.machineId) ?? null) : null),
    [state, activeProject],
  );

  const currentProject: ProjectTabSnapshot | null = useMemo(
    () =>
      activeProject
        ? (currentMachine?.snapshot?.projects.find((p) => p.path === activeProject.projectPath) ?? null)
        : null,
    [currentMachine, activeProject],
  );

  const loadAgent = useCallback(
    async (taskId: string) => {
      setSelectedTaskId(taskId);
      await backend.markRead(taskId);
      const detail = await backend.getAgentDetail(taskId);
      setAgentDetail(detail);
    },
    [backend],
  );

  const loadTerminal = useCallback(
    async (termId: number) => {
      setSelectedTermId(termId);
      const buf = await backend.getTerminalBuffer(termId);
      setTermBuffer(buf);
    },
    [backend],
  );

  const loadRun = useCallback(
    async (runId: number) => {
      setSelectedRunId(runId);
      const buf = await backend.getRunBuffer(runId);
      setRunBuffer(buf);
    },
    [backend],
  );

  const enterProject = useCallback(
    async (
      machine: MachineView,
      projectPath: string,
      opts?: { tab?: StatefulTab; taskId?: string; termId?: number; runId?: number; closed?: boolean },
    ) => {
      let proj = machine.snapshot?.projects.find((p) => p.path === projectPath) ?? null;
      if (!proj || opts?.closed) {
        proj = await backend.openProject(machine.config.id, projectPath);
        await refresh();
      }
      setActiveProject({ machineId: machine.config.id, machineLabel: machine.config.label, projectPath: proj.path });
      const tab: StatefulTab = opts?.tab ?? "agents";
      setSurfaceTab(tab);

      const taskId = opts?.taskId ?? proj.agents[0]?.id ?? null;
      if (taskId) await loadAgent(taskId);
      else {
        setSelectedTaskId(null);
        setAgentDetail(null);
      }

      const termId = opts?.termId ?? proj.terminals[0]?.id ?? null;
      if (termId != null) await loadTerminal(termId);
      else {
        setSelectedTermId(null);
        setTermBuffer(null);
      }

      const runId = opts?.runId ?? proj.runs[0]?.id ?? null;
      if (runId != null) await loadRun(runId);
      else {
        setSelectedRunId(null);
        setRunBuffer(null);
      }
    },
    [backend, loadAgent, loadRun, loadTerminal, refresh],
  );

  const openEphemeralDiff = async () => {
    const files = (currentProject?.editors ?? []).map((e) => e.path);
    if (files.length === 0) return;
    setDiffFiles(files);
    const first = files[0]!;
    setDiffActivePath(first);
    setDiffMode("diff");
    setDiffSheetOpen(true);
    const buf = await backend.getEditorBuffer(first);
    setDiffBuffer(buf);
  };

  const selectDiffFile = async (filePath: string) => {
    setDiffActivePath(filePath);
    const buf = await backend.getEditorBuffer(filePath);
    setDiffBuffer(buf);
  };

  const handlePermission = async (decision: "approve" | "allowSession" | "deny") => {
    if (!activeProject || !selectedTaskId) return;
    const updated = await backend.respondPermission(activeProject.machineId, selectedTaskId, decision);
    setAgentDetail(updated);
    setBanner(decision === "deny" ? tx("Command denied") : tx("Permission approved"));
    await refresh();
  };

  const handleSendAgent = async (text: string) => {
    if (!selectedTaskId || !text.trim()) return;
    const updated = await backend.sendAgentMessage(selectedTaskId, text.trim());
    setAgentDetail(updated);
    setReplyText("");
  };

  const handleKeybar = async (seq: string) => {
    if (selectedTermId == null) return;
    const updated = await backend.writeTerminal(selectedTermId, seq);
    setTermBuffer(updated);
  };

  const handleStopRun = async () => {
    if (!activeProject || selectedRunId == null) return;
    const updated = await backend.stopRun(activeProject.machineId, selectedRunId);
    setRunBuffer(updated);
    await refresh();
  };

  const handleRerun = async () => {
    if (!activeProject || selectedRunId == null) return;
    const updated = await backend.rerun(activeProject.machineId, selectedRunId);
    setRunBuffer(updated);
    await refresh();
  };

  const handleSyncQr = async (raw = qrInput) => {
    const text = raw.trim();
    if (!text) return;
    setQrError(null);
    setQrBusy(true);
    try {
      if (isDesktopProvisionTicket(text)) {
        const provisioned = await backend.pairDesktopQr(text, "OpenIDEA Mobile");
        for (const cfg of provisioned) {
          void backend.connectMachine(cfg.id).catch(() => {});
        }
        const count = provisioned.length;
        setBanner(tx`Provisioned ${count} remote(s) from Desktop`);
      } else if (isDirectSshPairingUri(text)) {
        const paired = await backend.pairQr(text, "OpenIDEA Mobile");
        void backend.connectMachine(paired.id).catch(() => {});
        const label = paired.label;
        setBanner(tx`Paired ${label} over Direct SSH`);
      } else {
        throw new Error(tx("Unrecognized QR code — scan Desktop Pair QR or openidea://pair/v1"));
      }
      setSyncSheetOpen(false);
      setQrInput("");
      await refresh();
    } catch (e) {
      setQrError(e instanceof Error ? e.message : String(e));
    } finally {
      setQrBusy(false);
    }
  };

  const handleCameraScan = async () => {
    setQrError(null);
    try {
      const scanned = await scanPairingCode();
      if (scanned?.trim()) {
        setQrInput(scanned.trim());
        await handleSyncQr(scanned.trim());
      }
    } catch (e) {
      setQrError(e instanceof Error ? e.message : String(e));
    }
  };

  const openSearch = async () => {
    setSearchOpen(true);
    const hits = await backend.search(searchQuery);
    setSearchHits(hits);
  };

  const handleSearchChange = async (q: string) => {
    setSearchQuery(q);
    const hits = await backend.search(q);
    setSearchHits(hits);
  };

  const urgentItems = state?.inbox.filter((i) => i.urgency === "needsInput") ?? [];
  const urgentCount = urgentItems.length;
  const topUrgent = urgentItems[0] ?? null;
  const openProjMachine = state?.machines.find((m) => m.config.id === openProjMachineId) ?? null;

  return (
    <div className={styles.shell}>
      {banner && (
        <div
          role="status"
          style={{
            padding: "var(--space-1-5) var(--space-3)",
            background: "var(--bg-feedback-info)",
            borderBottom: "1px solid var(--border-feedback-info)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: "var(--fs-label)",
            color: "var(--fg-strong)",
          }}
        >
          <span>{banner}</span>
          <button
            type="button"
            className={styles.secondaryBtn}
            style={{ height: "24px" }}
            onClick={() => setBanner(null)}
          >
            <T>Dismiss</T>
          </button>
        </div>
      )}

      <div className={styles.splitBody}>
        {/* TOP-LEVEL ENTRANCE: REMOTES -> ACTIVE & CLOSED PROJECTS */}
        <section
          aria-label={tx("Remotes")}
          className={`${styles.navColumn} ${activeProject ? styles.navColumnHidden : ""}`}
        >
          <div className={styles.topBar}>
            <div className={styles.titleGroup}>
              <span>
                <T>Remotes</T>
              </span>
              {state?.demoMode && <span className={styles.pillInfo}>{tx("Demo")}</span>}
            </div>
            <div className={styles.topActions}>
              <button type="button" className={styles.primaryBtn} onClick={() => setSyncSheetOpen(true)}>
                <Icon name="mobile" size={14} />
                <T>Sync Desktop</T>
              </button>
              {onBackToDesktopPair && (
                <button type="button" className={styles.secondaryBtn} onClick={onBackToDesktopPair}>
                  <T>Desktop</T>
                </button>
              )}
            </div>
          </div>

          <div className={styles.scrollArea}>
            {topUrgent && (
              <button
                type="button"
                className={styles.urgentStrip}
                onClick={() => {
                  const m = state?.machines.find((x) => x.config.id === topUrgent.machineId);
                  if (m) void enterProject(m, topUrgent.projectPath, { tab: "agents", taskId: topUrgent.taskId });
                }}
              >
                <span className={styles.dotWarn} />
                <div className={styles.rowMain}>
                  <div className={styles.rowTitle}>{tx`Needs input (${urgentCount})`}</div>
                  <div
                    className={styles.rowSub}
                  >{`${topUrgent.machineLabel} / ${topUrgent.projectName} — ${topUrgent.title}`}</div>
                </div>
                <span className={styles.pillWarn}>{tx("Open")}</span>
              </button>
            )}

            {state?.machines.map((machine) => {
              const activeProjects = machine.snapshot?.projects ?? [];
              const activePaths = new Set(activeProjects.map((p) => p.path));
              const closedRecent = (machine.snapshot?.recent ?? []).filter((r) => !activePaths.has(r.path));
              const closedKnown = (machine.config.knownProjects ?? []).filter(
                (k) => !activePaths.has(k.path) && !closedRecent.some((r) => r.path === k.path),
              );
              const transportLabel =
                machine.config.transport === "directIroh" ? tx("Direct P2P · iroh") : tx("Direct SSH");

              return (
                <div key={machine.config.id} className={styles.remoteCard}>
                  <div className={styles.remoteHead}>
                    <span className={machine.connection.status === "connected" ? styles.dotOk : styles.dotOff} />
                    <div className={styles.remoteMeta}>
                      <div className={styles.remoteName}>{machine.config.label}</div>
                      <div className={`${styles.remoteSub} ${styles.mono}`}>
                        {machine.connection.status === "connected"
                          ? `${transportLabel} · ${machine.connection.latencyMs ?? machine.connection.latency_ms ?? 1} ms`
                          : tx("Offline")}
                      </div>
                    </div>
                    {machine.connection.status !== "connected" ? (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={async () => {
                          await backend.connectMachine(machine.config.id);
                          await refresh();
                        }}
                      >
                        <T>Connect</T>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={() => setOpenProjMachineId(machine.config.id)}
                      >
                        <Icon name="plus" size={13} />
                        <T>Open</T>
                      </button>
                    )}
                  </div>

                  {/* Active projects */}
                  {activeProjects.map((proj) => {
                    const selected =
                      activeProject?.machineId === machine.config.id && activeProject?.projectPath === proj.path;
                    const needsCount = proj.agents.filter((a) => a.status === "needsInput").length;
                    const agentCount = proj.agents.length;
                    const termCount = proj.terminals.length;
                    const runCount = proj.runs.length;
                    return (
                      <button
                        key={proj.path}
                        type="button"
                        className={`${styles.projectRow} ${selected ? styles.projectRowSelected : ""}`}
                        onClick={() => void enterProject(machine, proj.path)}
                      >
                        <span className={styles.avatar}>{proj.name.slice(0, 1).toUpperCase()}</span>
                        <div className={styles.rowMain}>
                          <div className={styles.rowTitle}>
                            <span>{proj.name}</span>
                            {needsCount > 0 && <span className={styles.pillWarn}>{tx`${needsCount} input`}</span>}
                          </div>
                          <div className={styles.rowSub}>
                            <span className={styles.dotOk} />
                            <span>{tx`Active · ${agentCount} agents · ${termCount} terminals · ${runCount} runs`}</span>
                          </div>
                        </div>
                        <Icon name="chevron-right" size={15} />
                      </button>
                    );
                  })}

                  {/* Closed projects (boot on demand) */}
                  {[
                    ...closedRecent.map((r) => ({ path: r.path, name: r.name, branch: r.branch })),
                    ...closedKnown.map((k) => ({ path: k.path, name: k.name, branch: null })),
                  ].map((closed) => (
                    <button
                      key={closed.path}
                      type="button"
                      className={`${styles.projectRow} ${styles.projectRowClosed}`}
                      onClick={() => void enterProject(machine, closed.path, { closed: true })}
                    >
                      <span className={`${styles.avatar} ${styles.avatarClosed}`}>
                        {closed.name.slice(0, 1).toUpperCase()}
                      </span>
                      <div className={styles.rowMain}>
                        <div className={styles.rowTitle}>{closed.name}</div>
                        <div className={styles.rowSub}>
                          <span className={styles.dotOff} />
                          <span>
                            <T>Closed · tap to start server</T>
                          </span>
                        </div>
                      </div>
                      <Icon name="chevron-right" size={15} />
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </section>

        {/* PROJECT WORKSPACE: STATEFUL [ Agents | Terminals | Run ] (NO MIRRORED EDITOR TABS) */}
        <main
          aria-label={tx("Project workspace")}
          className={`${styles.detailColumn} ${activeProject ? styles.detailColumnFull : ""}`}
        >
          {!activeProject || !currentProject ? (
            <div className={styles.emptyWorkspace}>
              <Icon name="remote" size={24} />
              <div style={{ fontWeight: 600, color: "var(--fg-strong)" }}>
                <T>Select a project under any remote</T>
              </div>
            </div>
          ) : (
            <>
              <div className={styles.wsHeader}>
                <button
                  type="button"
                  className={`${styles.iconBtn} ${styles.mobileOnly}`}
                  aria-label={tx("Back to remotes")}
                  onClick={() => setActiveProject(null)}
                >
                  <Icon name="chevron-left" size={16} />
                </button>
                <div className={styles.wsCenter}>
                  <div className={styles.wsTitle}>{currentProject.name}</div>
                  <div className={`${styles.wsSub} ${styles.mono}`}>
                    {`${activeProject.machineLabel}${currentProject.branch ? ` · ${currentProject.branch}` : ""}`}
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={tx("Search Everywhere")}
                  onClick={() => void openSearch()}
                >
                  <Icon name="search" size={16} />
                </button>
              </div>

              <div className={styles.statefulSeg} role="tablist" aria-label={tx("Stateful project tabs")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={surfaceTab === "agents"}
                  className={`${styles.segTab} ${surfaceTab === "agents" ? styles.segTabActive : ""}`}
                  onClick={() => setSurfaceTab("agents")}
                >
                  <Icon name="toolwindow-agents" size={14} />
                  <span>
                    <T>Agents</T>
                  </span>
                  <span className={styles.pillSubtle}>{currentProject.agents.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={surfaceTab === "terminals"}
                  className={`${styles.segTab} ${surfaceTab === "terminals" ? styles.segTabActive : ""}`}
                  onClick={() => setSurfaceTab("terminals")}
                >
                  <Icon name="terminal" size={14} />
                  <span>
                    <T>Terminals</T>
                  </span>
                  <span className={styles.pillSubtle}>{currentProject.terminals.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={surfaceTab === "run"}
                  className={`${styles.segTab} ${surfaceTab === "run" ? styles.segTabActive : ""}`}
                  onClick={() => setSurfaceTab("run")}
                >
                  <Icon name="play" size={14} />
                  <span>
                    <T>Run</T>
                  </span>
                  <span className={styles.pillSubtle}>{currentProject.runs.length}</span>
                </button>
              </div>

              {/* AGENTS TAB */}
              {surfaceTab === "agents" && (
                <>
                  <div className={styles.subTabStrip} role="tablist" aria-label={tx("Agent tasks")}>
                    {currentProject.agents.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        role="tab"
                        aria-selected={selectedTaskId === a.id}
                        className={`${styles.subTab} ${selectedTaskId === a.id ? styles.subTabActive : ""}`}
                        onClick={() => void loadAgent(a.id)}
                      >
                        <span className={a.status === "needsInput" ? styles.dotWarn : styles.dotOk} />
                        <span>{a.title}</span>
                      </button>
                    ))}
                  </div>

                  {!agentDetail ? (
                    <div className={styles.emptyWorkspace}>
                      <T>No active agent tasks in this project yet.</T>
                    </div>
                  ) : (
                    <>
                      <div className={styles.chatBody}>
                        {agentDetail.turns.map((turn) =>
                          turn.role === "user" ? (
                            <div key={turn.id} className={styles.userBubble}>
                              {turn.text}
                            </div>
                          ) : (
                            <div key={turn.id} className={styles.assistantTurn}>
                              {turn.toolSummary && (
                                <span
                                  className={`${styles.pillSubtle} ${styles.mono}`}
                                  style={{ alignSelf: "flex-start" }}
                                >
                                  {turn.toolSummary}
                                </span>
                              )}
                              <div>{turn.text}</div>
                              {turn.diffSummary && currentProject.editors.length > 0 && (
                                <button
                                  type="button"
                                  className={styles.diffChip}
                                  onClick={() => void openEphemeralDiff()}
                                >
                                  <span>
                                    <T>View changed files (ephemeral)</T>
                                  </span>
                                  <span className={styles.mono}>{turn.diffSummary}</span>
                                </button>
                              )}
                            </div>
                          ),
                        )}
                      </div>

                      {agentDetail.permission && (
                        <div
                          className={`${styles.approvalCard} ${agentDetail.permission.resolved ? styles.approvalResolved : ""}`}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
                            <span>
                              {agentDetail.permission.resolved
                                ? `${tx("Resolved")}: ${agentDetail.permission.resolved}`
                                : tx("Permission Required")}
                            </span>
                            <span className={styles.mono}>{agentDetail.permission.scope}</span>
                          </div>
                          <div className={`${styles.approvalCmd} ${styles.mono}`}>{agentDetail.permission.command}</div>
                          {!agentDetail.permission.resolved && (
                            <div className={styles.approvalActions}>
                              <button
                                type="button"
                                className={styles.primaryBtn}
                                onClick={() => void handlePermission("approve")}
                              >
                                <T>Approve</T>
                              </button>
                              <button
                                type="button"
                                className={styles.secondaryBtn}
                                onClick={() => void handlePermission("allowSession")}
                              >
                                <T>Allow Session</T>
                              </button>
                              <button
                                type="button"
                                className={styles.dangerBtn}
                                onClick={() => void handlePermission("deny")}
                              >
                                <T>Deny</T>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <form
                        className={styles.composer}
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleSendAgent(replyText);
                        }}
                      >
                        <input
                          className={styles.textInput}
                          aria-label={tx("Reply to agent")}
                          placeholder={tx("Reply or steer agent…")}
                          value={replyText}
                          onChange={(e) => setReplyText(e.target.value)}
                        />
                        <button type="submit" className={styles.primaryBtn}>
                          <T>Send</T>
                        </button>
                      </form>
                    </>
                  )}
                </>
              )}

              {/* TERMINALS TAB */}
              {surfaceTab === "terminals" && (
                <>
                  <div className={styles.subTabStrip} role="tablist" aria-label={tx("Terminal tabs")}>
                    {currentProject.terminals.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={selectedTermId === t.id}
                        className={`${styles.subTab} ${styles.mono} ${selectedTermId === t.id ? styles.subTabActive : ""}`}
                        onClick={() => void loadTerminal(t.id)}
                      >
                        <span className={t.commandRunning ? styles.dotOk : styles.dotOff} />
                        <span>{t.title}</span>
                      </button>
                    ))}
                  </div>

                  {!termBuffer ? (
                    <div className={styles.emptyWorkspace}>
                      <T>No active terminal tabs in this project.</T>
                    </div>
                  ) : (
                    <>
                      <div className={styles.passiveStrip}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1-5)" }}>
                          <span className={styles.dotOk} />
                          <span>
                            <T>Mirrored PTY</T> ·{" "}
                            <span className={styles.mono}>{`${termBuffer.cols}×${termBuffer.rows}`}</span>
                          </span>
                        </span>
                        <span className={styles.pillSubtle}>{tx("Desktop not resized")}</span>
                      </div>
                      <pre className={`${styles.terminalOutput} ${styles.mono}`}>{termBuffer.output}</pre>
                      <div className={styles.keybar} role="toolbar" aria-label={tx("Terminal keybar")}>
                        {[
                          { keyLabel: "esc", seq: "\x1b" },
                          { keyLabel: "ctrl", seq: "" },
                          { keyLabel: "tab", seq: "\t" },
                          { keyLabel: "^C", seq: "\u0003" },
                        ].map((k) => (
                          <button
                            key={k.keyLabel}
                            type="button"
                            className={`${styles.keyBtn} ${styles.mono}`}
                            onClick={() => {
                              if (k.seq) void handleKeybar(k.seq);
                            }}
                          >
                            {k.keyLabel}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </>
              )}

              {/* RUN / SERVICES TAB */}
              {surfaceTab === "run" && (
                <>
                  <div className={styles.subTabStrip} role="tablist" aria-label={tx("Run tabs")}>
                    {currentProject.runs.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        role="tab"
                        aria-selected={selectedRunId === r.id}
                        className={`${styles.subTab} ${selectedRunId === r.id ? styles.subTabActive : ""}`}
                        onClick={() => void loadRun(r.id)}
                      >
                        <span className={r.running ? styles.dotOk : styles.dotOff} />
                        <span>{r.name}</span>
                      </button>
                    ))}
                  </div>

                  {!runBuffer ? (
                    <div className={styles.emptyWorkspace}>
                      <T>No active Run or Service tabs in this project.</T>
                    </div>
                  ) : (
                    <>
                      <div className={styles.passiveStrip}>
                        <span
                          className={styles.mono}
                          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                        >
                          {runBuffer.command}
                        </span>
                        <div style={{ display: "flex", gap: "var(--space-1)", flexShrink: 0 }}>
                          {runBuffer.running ? (
                            <button type="button" className={styles.dangerBtn} onClick={() => void handleStopRun()}>
                              <Icon name="stop" size={12} />
                              <T>Stop</T>
                            </button>
                          ) : (
                            <button type="button" className={styles.primaryBtn} onClick={() => void handleRerun()}>
                              <Icon name="play" size={12} />
                              <T>Rerun</T>
                            </button>
                          )}
                        </div>
                      </div>
                      <pre className={`${styles.terminalOutput} ${styles.mono}`}>{runBuffer.output}</pre>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </main>
      </div>

      {/* EPHEMERAL ON-DEMAND DIFF SHEET (ZERO SYNCED EDITOR TABS) */}
      {diffSheetOpen && diffBuffer && (
        <div className={styles.sheetBackdrop} onClick={() => setDiffSheetOpen(false)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <div>
                <div style={{ fontWeight: 700, color: "var(--fg-strong)" }}>
                  <T>Changed Files</T>
                </div>
                <div style={{ fontSize: "var(--fs-label-tiny)", color: "var(--fg-muted)" }}>
                  <T>Ephemeral review · closes on Done</T>
                </div>
              </div>
              <div style={{ display: "flex", gap: "var(--space-1-5)" }}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => setDiffMode((m) => (m === "diff" ? "code" : "diff"))}
                >
                  {diffMode === "diff" ? tx("Code") : tx("Diff")}
                </button>
                <button type="button" className={styles.primaryBtn} onClick={() => setDiffSheetOpen(false)}>
                  <T>Done</T>
                </button>
              </div>
            </div>
            <div className={styles.subTabStrip} style={{ marginTop: 0 }}>
              {diffFiles.map((filePath) => {
                const name = filePath.split("/").pop() ?? filePath;
                return (
                  <button
                    key={filePath}
                    type="button"
                    className={`${styles.subTab} ${styles.mono} ${diffActivePath === filePath ? styles.subTabActive : ""}`}
                    onClick={() => void selectDiffFile(filePath)}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
            <div className={`${styles.codeView} ${styles.mono}`} style={{ maxHeight: "360px" }}>
              {diffMode === "code"
                ? diffBuffer.currentText.split("\n").map((line, i) => (
                    <div key={`c-${i + 1}-${line.slice(0, 12)}`} className={styles.codeLine}>
                      <span className={styles.lineNum}>{i + 1}</span>
                      <span>{line}</span>
                    </div>
                  ))
                : [
                    ...diffBuffer.originalText.split("\n").map((line, i) => ({
                      key: `o-${i + 1}`,
                      kind: diffBuffer.currentText.includes(line) ? "ctx" : "del",
                      num: i + 1,
                      text: line,
                    })),
                    ...diffBuffer.currentText
                      .split("\n")
                      .filter((line) => !diffBuffer.originalText.includes(line))
                      .map((line, i) => ({ key: `n-${i + 1}`, kind: "ins", num: i + 1, text: line })),
                  ].map((row) => (
                    <div
                      key={row.key}
                      className={`${styles.codeLine} ${row.kind === "ins" ? styles.diffIns : row.kind === "del" ? styles.diffDel : ""}`}
                    >
                      <span className={styles.lineNum}>{row.num}</span>
                      <span>{`${row.kind === "ins" ? "+" : row.kind === "del" ? "-" : " "} ${row.text}`}</span>
                    </div>
                  ))}
            </div>
          </div>
        </div>
      )}

      {/* OPEN PROJECT SHEET */}
      {openProjMachine && (
        <div className={styles.sheetBackdrop} onClick={() => setOpenProjMachineId(null)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 700, color: "var(--fg-strong)" }}>
                <T>Open Project</T>
              </span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={tx("Close Open Project sheet")}
                onClick={() => setOpenProjMachineId(null)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className={styles.remoteCard}>
              {(openProjMachine.snapshot?.recent ?? []).map((rec) => (
                <button
                  key={rec.path}
                  type="button"
                  className={styles.projectRow}
                  onClick={async () => {
                    setOpenProjMachineId(null);
                    await enterProject(openProjMachine, rec.path, { closed: true });
                    const name = rec.name;
                    setBanner(tx`Opened ${name}`);
                  }}
                >
                  <span className={styles.avatar}>{rec.name.slice(0, 1).toUpperCase()}</span>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitle}>{rec.name}</div>
                    <div
                      className={`${styles.rowSub} ${styles.mono}`}
                    >{`${rec.path}${rec.branch ? ` · ${rec.branch}` : ""}`}</div>
                  </div>
                  <span className={styles.pillInfo}>{tx("Open")}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 1-SCAN SYNC DESKTOP / DIRECT SSH QR SHEET */}
      {syncSheetOpen && (
        <div className={styles.sheetBackdrop} onClick={() => setSyncSheetOpen(false)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 700, color: "var(--fg-strong)" }}>
                <T>Sync Remotes via QR</T>
              </span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={tx("Close QR sheet")}
                onClick={() => setSyncSheetOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div style={{ fontSize: "var(--fs-label)", color: "var(--fg-secondary)", lineHeight: 1.45 }}>
              <T>
                Scan Desktop's Pair Mobile Device QR to auto-provision every checked remote, or paste a direct VM SSH QR
                URI.
              </T>
            </div>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={qrBusy}
              onClick={() => void handleCameraScan()}
            >
              <Icon name="mobile" size={14} />
              <T>Scan QR Code</T>
            </button>
            <input
              className={`${styles.textInput} ${styles.mono}`}
              aria-label={tx("Pairing QR code")}
              placeholder="openidea-pair:… or openidea://pair/v1?…"
              value={qrInput}
              onChange={(e) => setQrInput(e.target.value)}
            />
            {qrError && <div style={{ color: "var(--danger)", fontSize: "var(--fs-label)" }}>{qrError}</div>}
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={qrBusy || !qrInput.trim()}
              onClick={() => void handleSyncQr()}
            >
              <T>Provision & Connect</T>
            </button>
          </div>
        </div>
      )}

      {/* SEARCH EVERYWHERE SHEET */}
      {searchOpen && (
        <div
          className={styles.sheetBackdrop}
          style={{ alignItems: "flex-start", paddingTop: "32px" }}
          onClick={() => setSearchOpen(false)}
        >
          <div
            className={styles.sheetCard}
            style={{ borderRadius: "var(--radius-dialog)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", gap: "var(--space-2)", alignItems: "center" }}>
              <input
                className={styles.textInput}
                autoFocus
                aria-label={tx("Search Everywhere input")}
                placeholder={tx("Search Everywhere…")}
                value={searchQuery}
                onChange={(e) => void handleSearchChange(e.target.value)}
              />
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={tx("Close search")}
                onClick={() => setSearchOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className={styles.remoteCard}>
              {searchHits.map((hit) => (
                <button
                  key={`${hit.kind}:${hit.machineId}:${hit.targetId}`}
                  type="button"
                  className={styles.projectRow}
                  onClick={() => {
                    setSearchOpen(false);
                    const m = state?.machines.find((x) => x.config.id === hit.machineId);
                    if (!m) return;
                    if (hit.kind === "agent")
                      void enterProject(m, hit.projectPath, { tab: "agents", taskId: hit.targetId });
                    else if (hit.kind === "terminal")
                      void enterProject(m, hit.projectPath, { tab: "terminals", termId: Number(hit.targetId) });
                    else void enterProject(m, hit.projectPath);
                  }}
                >
                  <Icon
                    name={hit.kind === "agent" ? "toolwindow-agents" : hit.kind === "terminal" ? "terminal" : "folder"}
                    size={15}
                  />
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitle}>{hit.title}</div>
                    <div className={styles.rowSub}>{hit.subtitle}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
