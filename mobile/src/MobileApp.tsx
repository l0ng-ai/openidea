import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createMobileBackend,
  type AgentDetail,
  type CompanionStateSnapshot,
  type EditorBuffer,
  type MobileBackend,
  type SearchHit,
  type TerminalBuffer,
} from "./backend";
import { Icon } from "./icons";
import styles from "./MobileApp.module.css";

type NavTab = "inbox" | "projects" | "machines";

type ActiveSurface =
  | { kind: "agent"; machineId: string; projectPath: string; taskId: string; title: string }
  | { kind: "terminal"; machineId: string; projectPath: string; terminalId: number; title: string }
  | { kind: "editor"; machineId: string; projectPath: string; filePath: string; title: string };

export function MobileApp({ backend: injected }: { backend?: MobileBackend } = {}) {
  const backend = useMemo(() => injected ?? createMobileBackend(), [injected]);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [tab, setTab] = useState<NavTab>("inbox");
  const [state, setState] = useState<CompanionStateSnapshot | null>(null);
  const [active, setActive] = useState<ActiveSurface | null>(null);

  // Active workspace buffers
  const [agentDetail, setAgentDetail] = useState<AgentDetail | null>(null);
  const [termBuffer, setTermBuffer] = useState<TerminalBuffer | null>(null);
  const [editorBuffer, setEditorBuffer] = useState<EditorBuffer | null>(null);
  const [editorMode, setEditorMode] = useState<"code" | "diff">("diff");
  const [quickEdit, setQuickEdit] = useState(false);
  const [draftText, setDraftText] = useState("");

  // Interactive overlays & composers
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [openProjMachineId, setOpenProjMachineId] = useState<string | null>(null);
  const [qrSheetOpen, setQrSheetOpen] = useState(false);
  const [qrInput, setQrInput] = useState("");
  const [qrError, setQrError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [replyText, setReplyText] = useState("");
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeText, setComposeText] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [banner, setBanner] = useState<string | null>(null);

  useEffect(() => {
    if (theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }, [theme]);

  const refresh = useCallback(async () => {
    const next = await backend.getState();
    setState(next);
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

  const openAgent = useCallback(
    async (machineId: string, projectPath: string, taskId: string, title: string) => {
      await backend.markRead(taskId);
      const detail = await backend.getAgentDetail(taskId);
      setAgentDetail(detail);
      setActive({ kind: "agent", machineId, projectPath, taskId, title });
      setDrawerOpen(false);
      await refresh();
    },
    [backend, refresh],
  );

  const openTerminal = useCallback(
    async (machineId: string, projectPath: string, terminalId: number, title: string) => {
      const buf = await backend.getTerminalBuffer(terminalId);
      setTermBuffer(buf);
      setActive({ kind: "terminal", machineId, projectPath, terminalId, title });
      setDrawerOpen(false);
    },
    [backend],
  );

  const openEditor = useCallback(
    async (machineId: string, projectPath: string, filePath: string, title: string, mode: "code" | "diff" = "diff") => {
      const buf = await backend.getEditorBuffer(filePath);
      setEditorBuffer(buf);
      setDraftText(buf?.currentText ?? "");
      setQuickEdit(false);
      setEditorMode(mode);
      setActive({ kind: "editor", machineId, projectPath, filePath, title });
      setDrawerOpen(false);
    },
    [backend],
  );

  const handlePermission = async (decision: "approve" | "allowSession" | "deny") => {
    if (!active || active.kind !== "agent") return;
    const updated = await backend.respondPermission(active.machineId, active.taskId, decision);
    setAgentDetail(updated);
    setBanner(decision === "deny" ? "Command denied" : "Permission approved — running tests");
    await refresh();
  };

  const handleSendAgent = async (text: string) => {
    if (!active || active.kind !== "agent" || !text.trim()) return;
    const updated = await backend.sendAgentMessage(active.taskId, text.trim());
    setAgentDetail(updated);
    setReplyText("");
    setComposeText("");
    setComposeOpen(false);
  };

  const handleKeybar = async (seq: string) => {
    if (!active || active.kind !== "terminal") return;
    const updated = await backend.writeTerminal(active.terminalId, seq);
    setTermBuffer(updated);
  };

  const handleSaveEditor = async () => {
    if (!active || active.kind !== "editor") return;
    const saved = await backend.saveEditor(active.machineId, active.filePath, draftText);
    setEditorBuffer(saved);
    setQuickEdit(false);
    setBanner(`Saved ${active.title}`);
    await refresh();
  };

  const handleSearchChange = async (q: string) => {
    setSearchQuery(q);
    const hits = await backend.search(q);
    setSearchHits(hits);
  };

  const openSearch = async () => {
    setSearchOpen(true);
    const hits = await backend.search(searchQuery);
    setSearchHits(hits);
  };

  const handlePairQr = async () => {
    setQrError(null);
    try {
      const paired = await backend.pairQr(qrInput, "OpenIDEA Mobile");
      setQrSheetOpen(false);
      setQrInput("");
      setBanner(`Paired ${paired.label} over SSH`);
      await refresh();
    } catch (e) {
      setQrError(e instanceof Error ? e.message : String(e));
    }
  };

  const needsInputCount = state?.inbox.filter((i) => i.urgency === "needsInput").length ?? 0;

  const renderProjectTree = (compact?: boolean) => (
    <>
      {state?.machines.map((machine) => (
        <div key={machine.config.id} style={{ display: "flex", flexDirection: "column", gap: "var(--space-1-5)" }}>
          <div className={styles.machineHeader}>
            <span className={styles.machineName}>
              <span className={styles.dotOk} />
              {machine.config.label}
            </span>
            <span className={styles.mono}>
              {machine.connection.status === "connected" ? `${machine.connection.latencyMs} ms · SSH` : "Offline"}
            </span>
          </div>

          {machine.snapshot?.projects.map((proj) => {
            const pKey = `${machine.config.id}:${proj.path}`;
            const collapsed = Boolean(collapsedProjects[pKey]);
            return (
              <div key={pKey} className={styles.island}>
                <button
                  type="button"
                  className={styles.projectHeader}
                  onClick={() => setCollapsedProjects((prev) => ({ ...prev, [pKey]: !prev[pKey] }))}
                >
                  <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={14} />
                  <span className={`${styles.avatar} ${styles.avatarSm}`}>{proj.name.slice(0, 1).toUpperCase()}</span>
                  <span style={{ fontWeight: 600, fontSize: "13px" }}>{proj.name}</span>
                  {proj.branch && (
                    <span className={`${styles.mono} ${styles.leafMeta}`} style={{ marginLeft: "4px" }}>
                      {proj.branch}
                    </span>
                  )}
                </button>

                {!collapsed && (
                  <div className={styles.treeGroup}>
                    <div className={styles.groupHeader}>
                      <Icon name="agent" size={14} />
                      <span>Agent</span>
                      <span className={styles.leafMeta}>{proj.agents.length}</span>
                    </div>
                    {proj.agents.map((a) => {
                      const selected = active?.kind === "agent" && active.taskId === a.id;
                      return (
                        <button
                          key={a.id}
                          type="button"
                          className={`${styles.treeLeaf} ${selected ? styles.treeLeafSelected : ""}`}
                          onClick={() => void openAgent(machine.config.id, proj.path, a.id, a.title)}
                        >
                          <span className={a.status === "needsInput" ? styles.dotWarn : styles.dotOk} />
                          <span>{a.title}</span>
                          <span className={styles.leafMeta}>
                            {a.status === "needsInput" ? "Needs input" : a.status === "running" ? "Running" : "Ready"}
                          </span>
                        </button>
                      );
                    })}

                    <div className={styles.groupHeader} style={{ marginTop: "var(--space-1)" }}>
                      <Icon name="terminal" size={14} />
                      <span>Terminal</span>
                      <span className={styles.leafMeta}>{proj.terminals.length}</span>
                    </div>
                    {proj.terminals.map((t) => {
                      const selected = active?.kind === "terminal" && active.terminalId === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={`${styles.treeLeaf} ${selected ? styles.treeLeafSelected : ""}`}
                          onClick={() => void openTerminal(machine.config.id, proj.path, t.id, t.title)}
                        >
                          <Icon name="terminal" size={13} />
                          <span className={styles.mono}>{t.title}</span>
                          {!compact && <span className={`${styles.leafMeta} ${styles.mono}`}>142×40</span>}
                        </button>
                      );
                    })}

                    <div className={styles.groupHeader} style={{ marginTop: "var(--space-1)" }}>
                      <Icon name="editor" size={14} />
                      <span>Editor</span>
                      <span className={styles.leafMeta}>{proj.editors.length}</span>
                    </div>
                    {proj.editors.map((ed) => {
                      const fileName = ed.path.split("/").pop() ?? ed.path;
                      const selected = active?.kind === "editor" && active.filePath === ed.path;
                      return (
                        <button
                          key={ed.path}
                          type="button"
                          className={`${styles.treeLeaf} ${selected ? styles.treeLeafSelected : ""}`}
                          onClick={() => void openEditor(machine.config.id, proj.path, ed.path, fileName, "diff")}
                        >
                          {ed.dirty ? <span className={styles.dotDirty} /> : <Icon name="editor" size={13} />}
                          <span className={styles.mono}>{fileName}</span>
                          {ed.dirty && <span className={styles.leafMeta}>M</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </>
  );

  const openProjMachine = state?.machines.find((m) => m.config.id === openProjMachineId) ?? state?.machines[0] ?? null;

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
            fontSize: "12px",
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
            Dismiss
          </button>
        </div>
      )}

      <div className={styles.splitBody}>
        {/* Left / Primary Navigation Column */}
        <section aria-label="Navigation" className={`${styles.navColumn} ${active ? styles.navColumnHidden : ""}`}>
          <div className={styles.topBar}>
            <div className={styles.titleGroup}>
              <span>{tab === "inbox" ? "Inbox" : tab === "projects" ? "Projects" : "Machines"}</span>
              {state?.demoMode && <span className={styles.pillInfo}>Demo</span>}
            </div>
            <div className={styles.topActions}>
              {tab === "projects" && (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => setOpenProjMachineId(state?.machines[0]?.config.id ?? null)}
                >
                  <Icon name="plus" size={14} />
                  Open Project
                </button>
              )}
              {tab === "machines" && (
                <button type="button" className={styles.primaryBtn} onClick={() => setQrSheetOpen(true)}>
                  <Icon name="qr" size={14} />
                  Scan QR
                </button>
              )}
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={theme === "light" ? "Switch to Islands Dark" : "Switch to Islands Light"}
                onClick={() => setTheme((prev) => (prev === "light" ? "dark" : "light"))}
              >
                <Icon name={theme === "light" ? "moon" : "sun"} size={16} />
              </button>
            </div>
          </div>

          <button type="button" className={styles.searchTrigger} onClick={() => void openSearch()}>
            <Icon name="search" size={15} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              Search Everywhere (projects, agents, terminals, files)…
            </span>
          </button>

          {/* Compact sidebar switcher for >= 768px Split View */}
          <div className={styles.desktopOnly} role="tablist" aria-label="Sidebar sections">
            {(["inbox", "projects", "machines"] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={`${styles.segBtn} ${tab === t ? styles.segBtnActive : ""}`}
                onClick={() => setTab(t)}
              >
                {t === "inbox" ? "Inbox" : t === "projects" ? "Projects" : "Machines"}
              </button>
            ))}
          </div>

          <div className={styles.scrollArea}>
            {tab === "inbox" && (
              <>
                {(["needsInput", "ready", "running", "idle"] as const).map((bucket) => {
                  const rows = state?.inbox.filter((i) => i.urgency === bucket) ?? [];
                  if (rows.length === 0) return null;
                  const heading =
                    bucket === "needsInput"
                      ? "Needs input"
                      : bucket === "ready"
                        ? "Ready"
                        : bucket === "running"
                          ? "Running"
                          : "Idle";
                  return (
                    <div key={bucket} style={{ display: "flex", flexDirection: "column", gap: "var(--space-1)" }}>
                      <div className={styles.sectionHeader}>
                        <span>{heading}</span>
                        <span>{rows.length}</span>
                      </div>
                      <div className={styles.island}>
                        {rows.map((row) => (
                          <div
                            key={row.taskId}
                            style={{ display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)" }}
                          >
                            <button
                              type="button"
                              className={styles.inboxRow}
                              style={{ borderBottom: "none", flex: 1, minWidth: 0 }}
                              onClick={() => void openAgent(row.machineId, row.projectPath, row.taskId, row.title)}
                            >
                              <span className={styles.avatar}>{row.projectName.slice(0, 1).toUpperCase()}</span>
                              <div className={styles.rowMain}>
                                <div className={styles.rowTitle}>
                                  {row.pinned ? "Pinned · " : ""}
                                  {`${row.projectName} — ${row.title}`}
                                </div>
                                <div className={styles.rowSub}>
                                  {`${row.machineLabel} · ${row.provider}${row.branch ? ` · ${row.branch}` : ""}`}
                                </div>
                              </div>
                              {row.urgency === "needsInput" && <span className={styles.pillWarn}>Needs input</span>}
                              {row.unread && <span className={styles.dotUnread} aria-label="Unread" />}
                            </button>
                            <button
                              type="button"
                              className={styles.secondaryBtn}
                              style={{ marginRight: "var(--space-2)", height: "28px" }}
                              aria-label={`Pin ${row.title}`}
                              onClick={async () => {
                                await backend.togglePin(row.taskId);
                                await refresh();
                              }}
                            >
                              <Icon name="pin" size={13} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </>
            )}

            {tab === "projects" && renderProjectTree(false)}

            {tab === "machines" && (
              <>
                <div className={styles.sectionHeader}>
                  <span>Paired Machines (Direct SSH)</span>
                  <span>{state?.machines.length ?? 0}</span>
                </div>
                <div className={styles.island}>
                  {state?.machines.map((m) => (
                    <div key={m.config.id} className={styles.inboxRow} style={{ cursor: "default" }}>
                      <span className={styles.dotOk} />
                      <div className={styles.rowMain}>
                        <div className={styles.rowTitle}>{m.config.label}</div>
                        <div className={`${styles.rowSub} ${styles.mono}`}>
                          {`${m.config.user}@${m.config.host}:${m.config.sshPort}`}
                        </div>
                      </div>
                      <span className={styles.pillOk}>
                        {m.connection.status === "connected" ? `${m.connection.latencyMs} ms` : "Offline"}
                      </span>
                    </div>
                  ))}
                </div>

                <div className={styles.sectionHeader}>
                  <span>Discovered Hosts (SSH Config)</span>
                  <span>{state?.discoveredHosts.length ?? 0}</span>
                </div>
                <div className={styles.island}>
                  {state?.discoveredHosts.map((h) => (
                    <div key={h.alias} className={styles.inboxRow} style={{ cursor: "default" }}>
                      <Icon name="machines" size={16} />
                      <div className={styles.rowMain}>
                        <div className={styles.rowTitle}>{h.alias}</div>
                        <div
                          className={`${styles.rowSub} ${styles.mono}`}
                        >{`${h.user ?? "user"}@${h.host}:${h.port}`}</div>
                      </div>
                      <span className={styles.pillSubtle}>{h.source}</span>
                    </div>
                  ))}
                </div>

                <div
                  className={styles.island}
                  style={{ padding: "var(--space-3)", display: "flex", gap: "var(--space-2)", alignItems: "center" }}
                >
                  <Icon name="shield" size={18} />
                  <div style={{ fontSize: "12px", color: "var(--fg-secondary)", lineHeight: 1.45 }}>
                    No OpenIDEA account or relay server. Device key fingerprint:{" "}
                    <span className={styles.mono}>{state?.deviceFingerprint}</span>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>

        {/* Right / Active Workspace Detail Column */}
        <main aria-label="Workspace" className={`${styles.detailColumn} ${active ? styles.detailColumnFull : ""}`}>
          {!active ? (
            <div className={styles.emptyWorkspace}>
              <Icon name="agent" size={28} />
              <div style={{ fontWeight: 600, color: "var(--fg-strong)" }}>Select an Agent, Terminal, or Editor tab</div>
              <div style={{ fontSize: "12.5px" }}>
                Every connected machine runs openidea-server over direct SSH with passive non-resizing terminals.
              </div>
            </div>
          ) : (
            <>
              <div className={styles.wsHeader}>
                <div style={{ display: "flex", gap: "var(--space-1)" }}>
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${styles.mobileOnly}`}
                    aria-label="Back to navigation"
                    onClick={() => setActive(null)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label="Open project tree drawer"
                    onClick={() => setDrawerOpen(true)}
                  >
                    <Icon name="sidebar" size={16} />
                  </button>
                </div>

                <div className={styles.wsCenter}>
                  <div className={styles.wsTitle}>{active.title}</div>
                  <div className={styles.wsSub}>
                    {`${active.kind.toUpperCase()} · ${active.projectPath.split("/").pop() ?? active.projectPath}`}
                  </div>
                </div>

                {active.kind === "editor" ? (
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={!quickEdit && !editorBuffer?.dirty}
                    onClick={() => void handleSaveEditor()}
                  >
                    Save
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label="Search Everywhere"
                    onClick={() => void openSearch()}
                  >
                    <Icon name="search" size={16} />
                  </button>
                )}
              </div>

              {/* AGENT VIEW */}
              {active.kind === "agent" && agentDetail && (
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
                            <span className={`${styles.pillSubtle} ${styles.mono}`}>{turn.toolSummary}</span>
                          )}
                          <div>{turn.text}</div>
                          {turn.diffSummary && (
                            <button
                              type="button"
                              className={styles.diffChip}
                              onClick={() =>
                                void openEditor(
                                  active.machineId,
                                  active.projectPath,
                                  "/home/dengliu/git/openidea/crates/ide-host/src/rpc.rs",
                                  "rpc.rs",
                                  "diff",
                                )
                              }
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1-5)" }}>
                                <Icon name="diff" size={14} />
                                Worktree diff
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
                      <div
                        style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", fontWeight: 600 }}
                      >
                        <span>
                          {agentDetail.permission.resolved
                            ? `Permission: ${agentDetail.permission.resolved}`
                            : "Permission Required · Run Command"}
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
                            Approve
                          </button>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            onClick={() => void handlePermission("allowSession")}
                          >
                            Allow Session
                          </button>
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            onClick={() => void handlePermission("deny")}
                          >
                            Deny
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
                      aria-label="Reply to agent"
                      placeholder="Reply or steer agent…"
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                    />
                    <button
                      type="button"
                      className={styles.iconBtn}
                      aria-label="Open Compose sheet"
                      onClick={() => setComposeOpen(true)}
                    >
                      <Icon name="compose" size={16} />
                    </button>
                    <button type="submit" className={styles.primaryBtn} aria-label="Send message">
                      <Icon name="send" size={15} />
                    </button>
                  </form>
                </>
              )}

              {/* PASSIVE TERMINAL VIEW */}
              {active.kind === "terminal" && termBuffer && (
                <>
                  <div className={styles.passiveStrip}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1-5)" }}>
                      <span className={styles.dotOk} />
                      <span>
                        Passive view · Desktop{" "}
                        <span className={styles.mono}>{`${termBuffer.cols}×${termBuffer.rows}`}</span> (not resized)
                      </span>
                    </span>
                    <span className={styles.pillSubtle}>Wrap</span>
                  </div>
                  <pre className={`${styles.terminalOutput} ${styles.mono}`}>{termBuffer.output}</pre>
                  <div className={styles.keybar} role="toolbar" aria-label="Terminal keybar">
                    {[
                      { label: "esc", seq: "\x1b" },
                      { label: "ctrl", seq: "" },
                      { label: "tab", seq: "\t" },
                      { label: "git status", seq: "git status -sb\n## main\n$ " },
                      { label: "^C", seq: "\u0003" },
                    ].map((k) => (
                      <button
                        key={k.label}
                        type="button"
                        className={`${styles.keyBtn} ${styles.mono}`}
                        onClick={() => {
                          if (k.seq) void handleKeybar(k.seq);
                        }}
                      >
                        {k.label}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {/* EDITOR VIEW (Read + Diff Review + Quick Edit) */}
              {active.kind === "editor" && editorBuffer && (
                <>
                  <div className={styles.passiveStrip}>
                    <div className={styles.segmented} role="group" aria-label="Editor view mode">
                      <button
                        type="button"
                        className={`${styles.segBtn} ${editorMode === "code" ? styles.segBtnActive : ""}`}
                        onClick={() => setEditorMode("code")}
                      >
                        Code
                      </button>
                      <button
                        type="button"
                        className={`${styles.segBtn} ${editorMode === "diff" ? styles.segBtnActive : ""}`}
                        onClick={() => setEditorMode("diff")}
                      >
                        Diff
                      </button>
                    </div>
                    <button type="button" className={styles.secondaryBtn} onClick={() => setQuickEdit((prev) => !prev)}>
                      {quickEdit ? "Done Editing" : "Quick Edit"}
                    </button>
                  </div>

                  {quickEdit ? (
                    <textarea
                      className={`${styles.quickEditor} ${styles.mono}`}
                      aria-label="Quick edit code buffer"
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                    />
                  ) : (
                    <div className={`${styles.codeView} ${styles.mono}`}>
                      {editorMode === "code"
                        ? draftText.split("\n").map((line, i) => (
                            <div key={`code-${i + 1}-${line.slice(0, 16)}`} className={styles.codeLine}>
                              <span className={styles.lineNum}>{i + 1}</span>
                              <span>{line}</span>
                            </div>
                          ))
                        : [
                            ...editorBuffer.originalText.split("\n").map((line, i) => ({
                              key: `o-${i}`,
                              kind: draftText.includes(line) ? "ctx" : "del",
                              num: i + 1,
                              text: line,
                            })),
                            ...draftText
                              .split("\n")
                              .filter((line) => !editorBuffer.originalText.includes(line))
                              .map((line, i) => ({ key: `n-${i}`, kind: "ins", num: i + 1, text: line })),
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
                  )}
                </>
              )}
            </>
          )}
        </main>
      </div>

      {/* Bottom 3-Tab Navigation Bar (hidden on >= 768px split view or active mobile detail) */}
      {!active && (
        <nav className={`${styles.tabBar} ${styles.mobileOnly}`} aria-label="Primary navigation">
          <button
            type="button"
            className={`${styles.tabBtn} ${tab === "inbox" ? styles.tabBtnActive : ""}`}
            onClick={() => setTab("inbox")}
          >
            {needsInputCount > 0 && <span className={styles.tabBadge}>{needsInputCount}</span>}
            <Icon name="inbox" size={18} />
            <span>Inbox</span>
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${tab === "projects" ? styles.tabBtnActive : ""}`}
            onClick={() => setTab("projects")}
          >
            <Icon name="projects" size={18} />
            <span>Projects</span>
          </button>
          <button
            type="button"
            className={`${styles.tabBtn} ${tab === "machines" ? styles.tabBtnActive : ""}`}
            onClick={() => setTab("machines")}
          >
            <Icon name="machines" size={18} />
            <span>Machines</span>
          </button>
        </nav>
      )}

      {/* Slide-Over Project Tree Drawer */}
      {drawerOpen && (
        <div className={styles.drawerBackdrop} onClick={() => setDrawerOpen(false)}>
          <div className={styles.drawerCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 600, fontSize: "14px", color: "var(--fg-strong)" }}>Project Tree</span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Close drawer"
                onClick={() => setDrawerOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            {renderProjectTree(true)}
          </div>
        </div>
      )}

      {/* Open Project Bottom Sheet */}
      {openProjMachineId && openProjMachine && (
        <div className={styles.sheetBackdrop} onClick={() => setOpenProjMachineId(null)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 600, fontSize: "15px", color: "var(--fg-strong)" }}>
                {`Open Project on ${openProjMachine.config.label}`}
              </span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Close Open Project sheet"
                onClick={() => setOpenProjMachineId(null)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className={styles.sectionHeader}>
              <span>Recent Projects (recent.json)</span>
            </div>
            <div className={styles.island}>
              {(openProjMachine.snapshot?.recent ?? []).map((rec) => (
                <button
                  key={rec.path}
                  type="button"
                  className={styles.inboxRow}
                  onClick={async () => {
                    await backend.openProject(openProjMachine.config.id, rec.path);
                    setOpenProjMachineId(null);
                    setBanner(`Opened ${rec.name}`);
                    await refresh();
                  }}
                >
                  <span className={`${styles.avatar} ${styles.avatarSm}`}>{rec.name.slice(0, 1).toUpperCase()}</span>
                  <div className={styles.rowMain}>
                    <div className={styles.rowTitle}>{rec.name}</div>
                    <div
                      className={`${styles.rowSub} ${styles.mono}`}
                    >{`${rec.path}${rec.branch ? ` · ${rec.branch}` : ""}`}</div>
                  </div>
                  <span className={styles.pillInfo}>Open</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* QR Pairing Bottom Sheet */}
      {qrSheetOpen && (
        <div className={styles.sheetBackdrop} onClick={() => setQrSheetOpen(false)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 600, fontSize: "15px", color: "var(--fg-strong)" }}>Pair Machine via QR</span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Close QR sheet"
                onClick={() => setQrSheetOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div style={{ fontSize: "12.5px", color: "var(--fg-secondary)", lineHeight: 1.45 }}>
              Run <strong>Tools › Pair Mobile Device…</strong> in OpenIDEA Desktop or{" "}
              <code className={styles.mono}>openidea-server --pair-mobile</code>, then scan or paste the pairing URI
              below.
            </div>
            <input
              className={`${styles.textInput} ${styles.mono}`}
              aria-label="Pairing QR URI"
              placeholder="openidea://pair/v1?hosts=...&fp=SHA256:..."
              value={qrInput}
              onChange={(e) => setQrInput(e.target.value)}
            />
            {qrError && <div style={{ color: "var(--danger)", fontSize: "12px" }}>{qrError}</div>}
            <button type="button" className={styles.primaryBtn} onClick={() => void handlePairQr()}>
              Deploy Public Key &amp; Connect
            </button>
          </div>
        </div>
      )}

      {/* Multiline Compose Sheet */}
      {composeOpen && (
        <div className={styles.sheetBackdrop} onClick={() => setComposeOpen(false)}>
          <div className={styles.sheetCard} onClick={(e) => e.stopPropagation()}>
            <div className={styles.topBar}>
              <span style={{ fontWeight: 600, fontSize: "15px", color: "var(--fg-strong)" }}>Compose Prompt</span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Close compose"
                onClick={() => setComposeOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <textarea
              className={styles.quickEditor}
              style={{ minHeight: "120px", boxShadow: "inset 0 0 0 1px var(--border-strong)", borderRadius: "8px" }}
              aria-label="Compose multiline prompt"
              placeholder="Write a multiline prompt or paste context…"
              value={composeText}
              onChange={(e) => setComposeText(e.target.value)}
            />
            <button type="button" className={styles.primaryBtn} onClick={() => void handleSendAgent(composeText)}>
              Send to Agent
            </button>
          </div>
        </div>
      )}

      {/* Search Everywhere Overlay */}
      {searchOpen && (
        <div
          className={styles.sheetBackdrop}
          style={{ alignItems: "flex-start", paddingTop: "32px" }}
          onClick={() => setSearchOpen(false)}
        >
          <div className={styles.sheetCard} style={{ borderRadius: "12px" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", gap: "var(--space-2)", alignItems: "center" }}>
              <input
                className={styles.textInput}
                autoFocus
                aria-label="Search Everywhere input"
                placeholder="Jump to project, agent, terminal, or file…"
                value={searchQuery}
                onChange={(e) => void handleSearchChange(e.target.value)}
              />
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Close search"
                onClick={() => setSearchOpen(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className={styles.island}>
              {searchHits.map((hit) => (
                <button
                  key={`${hit.kind}:${hit.machineId}:${hit.targetId}`}
                  type="button"
                  className={styles.inboxRow}
                  onClick={() => {
                    setSearchOpen(false);
                    if (hit.kind === "agent") void openAgent(hit.machineId, hit.projectPath, hit.targetId, hit.title);
                    else if (hit.kind === "terminal")
                      void openTerminal(hit.machineId, hit.projectPath, Number(hit.targetId), hit.title);
                    else if (hit.kind === "editor")
                      void openEditor(hit.machineId, hit.projectPath, hit.targetId, hit.title, "diff");
                  }}
                >
                  <Icon
                    name={hit.kind === "agent" ? "agent" : hit.kind === "terminal" ? "terminal" : "editor"}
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
