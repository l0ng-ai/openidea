import { invoke } from "@tauri-apps/api/core";

export type AgentStatus = "starting" | "running" | "needsInput" | "ready" | "failed" | "limited" | "archived";
export type InboxUrgency = "needsInput" | "ready" | "running" | "idle";

export interface AgentTaskSummary {
  id: string;
  title: string;
  provider: string;
  model: string | null;
  status: AgentStatus;
  branch: string | null;
  updatedMs: number;
  error: string | null;
}

export interface TerminalSessionInfo {
  id: number;
  title: string;
  pid: number | null;
  cwd: string;
  appTitle: string | null;
  commandRunning: boolean;
}

export interface OpenDocumentSummary {
  id: number;
  path: string;
  version: number;
  language: string;
  dirty: boolean;
  readOnly: boolean;
  untitled: boolean;
}

export interface ProjectTabSnapshot {
  path: string;
  name: string;
  branch: string | null;
  live: boolean;
  agents: AgentTaskSummary[];
  terminals: TerminalSessionInfo[];
  editors: OpenDocumentSummary[];
}

export interface RecentProject {
  path: string;
  name: string;
  openedAtMs: number;
  branch: string | null;
  missing: boolean;
}

export interface HubSnapshot {
  info: { version: string; protocol: number; hostname: string; os: string; arch: string; home: string };
  projects: ProjectTabSnapshot[];
  recent: RecentProject[];
  inbox: Array<{
    projectPath: string;
    projectName: string;
    taskId: string;
    title: string;
    provider: string;
    branch: string | null;
    status: AgentStatus;
    urgency: InboxUrgency;
    updatedMs: number;
    error: string | null;
  }>;
}

export interface PairedMachineConfig {
  id: string;
  label: string;
  host: string;
  sshPort: number;
  user: string;
  hostFingerprint: string;
  remoteDeviceId: string | null;
  serverCommand: string | null;
}

export type MachineConnectionState =
  | { status: "connected"; latencyMs: number }
  | { status: "reconnecting"; attempt: number; nextRetrySecs: number }
  | { status: "attention"; reason: string }
  | { status: "offline" };

export interface MachineView {
  config: PairedMachineConfig;
  connection: MachineConnectionState;
  snapshot: HubSnapshot | null;
  demo: boolean;
}

export interface MobileInboxItem {
  machineId: string;
  machineLabel: string;
  projectPath: string;
  projectName: string;
  taskId: string;
  title: string;
  provider: string;
  branch: string | null;
  status: AgentStatus;
  urgency: InboxUrgency;
  updatedMs: number;
  error: string | null;
  pinned: boolean;
  unread: boolean;
}

export interface DiscoveredHost {
  alias: string;
  host: string;
  user: string | null;
  port: number;
  source: string;
}

export interface CompanionStateSnapshot {
  devicePublicKey: string;
  deviceFingerprint: string;
  demoMode: boolean;
  machines: MachineView[];
  inbox: MobileInboxItem[];
  discoveredHosts: DiscoveredHost[];
}

export interface SearchHit {
  kind: "project" | "agent" | "terminal" | "editor";
  machineId: string;
  machineLabel: string;
  projectPath: string;
  projectName: string;
  title: string;
  subtitle: string;
  targetId: string;
}

export interface AgentTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  toolSummary: string | null;
  diffSummary: string | null;
}

export interface AgentDetail {
  taskId: string;
  turns: AgentTurn[];
  permission: { id: string; command: string; scope: string; resolved: string | null } | null;
  contextPercent: number;
}

export interface TerminalBuffer {
  id: number;
  title: string;
  cols: number;
  rows: number;
  output: string;
}

export interface EditorBuffer {
  path: string;
  language: string;
  originalText: string;
  currentText: string;
  dirty: boolean;
}

export interface MobileBackend {
  getState(): Promise<CompanionStateSnapshot>;
  setDemoMode(enabled: boolean): Promise<CompanionStateSnapshot>;
  pairQr(qrUri: string, deviceName: string): Promise<PairedMachineConfig>;
  removeMachine(machineId: string): Promise<boolean>;
  togglePin(taskId: string): Promise<boolean>;
  markRead(taskId: string): Promise<void>;
  openProject(machineId: string, path: string): Promise<ProjectTabSnapshot>;
  search(query: string): Promise<SearchHit[]>;
  getAgentDetail(taskId: string): Promise<AgentDetail | null>;
  respondPermission(machineId: string, taskId: string, decision: string): Promise<AgentDetail | null>;
  sendAgentMessage(taskId: string, text: string): Promise<AgentDetail | null>;
  getTerminalBuffer(terminalId: number): Promise<TerminalBuffer | null>;
  writeTerminal(terminalId: number, data: string): Promise<TerminalBuffer | null>;
  getEditorBuffer(path: string): Promise<EditorBuffer | null>;
  saveEditor(machineId: string, path: string, text: string): Promise<EditorBuffer | null>;
}

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const tauriBackend: MobileBackend = {
  getState: () => invoke("mobile_state"),
  setDemoMode: (enabled) => invoke("mobile_set_demo_mode", { enabled }),
  pairQr: (qrUri, deviceName) => invoke("mobile_pair_qr", { qrUri, deviceName }),
  removeMachine: (machineId) => invoke("mobile_remove_machine", { machineId }),
  togglePin: (taskId) => invoke("mobile_toggle_pin", { taskId }),
  markRead: (taskId) => invoke("mobile_mark_read", { taskId }),
  openProject: (machineId, path) => invoke("mobile_open_project", { machineId, path }),
  search: (query) => invoke("mobile_search", { query }),
  getAgentDetail: (taskId) => invoke("mobile_demo_agent_detail", { taskId }),
  respondPermission: (machineId, taskId, decision) =>
    invoke("mobile_demo_respond_permission", { machineId, taskId, decision }),
  sendAgentMessage: (taskId, text) => invoke("mobile_demo_send_agent", { taskId, text }),
  getTerminalBuffer: (terminalId) => invoke("mobile_demo_terminal_buffer", { terminalId }),
  writeTerminal: (terminalId, data) => invoke("mobile_demo_write_terminal", { terminalId, data }),
  getEditorBuffer: (path) => invoke("mobile_demo_editor_buffer", { path }),
  saveEditor: (machineId, path, text) => invoke("mobile_demo_save_editor", { machineId, path, text }),
};

/** In-memory browser Demo Mode backend mirroring `crates/ide-mobile::demo` for web/Playwright preview. */
export function createBrowserDemoBackend(): MobileBackend {
  let demoMode = true;
  const pinned = new Set<string>();
  const read = new Set<string>();

  const machines: MachineView[] = [
    {
      config: {
        id: "demo-linux-devbox",
        label: "linux-devbox",
        host: "100.84.12.9",
        sshPort: 22,
        user: "dengliu",
        hostFingerprint: "SHA256:9kF4vL8rDemoHostKey",
        remoteDeviceId: "mob-demo-1",
        serverCommand: null,
      },
      connection: { status: "connected", latencyMs: 12 },
      demo: true,
      snapshot: {
        info: {
          version: "0.1.59",
          protocol: 1,
          hostname: "linux-devbox",
          os: "linux",
          arch: "x86_64",
          home: "/home/dengliu",
        },
        projects: [
          {
            path: "/home/dengliu/git/openidea",
            name: "openidea",
            branch: "main",
            live: true,
            agents: [
              {
                id: "task-daemon-mux",
                title: "fix-daemon-mux",
                provider: "Claude Code",
                model: "claude-sonnet-4",
                status: "needsInput",
                branch: "wt/daemon-mux",
                updatedMs: 1765200500000,
                error: null,
              },
              {
                id: "task-qr-pair",
                title: "mobile-qr-pair",
                provider: "Codex",
                model: "gpt-5-codex",
                status: "ready",
                branch: "wt/qr-pair",
                updatedMs: 1765200380000,
                error: null,
              },
            ],
            terminals: [
              {
                id: 1,
                title: "cargo-nextest",
                pid: 42110,
                cwd: "/home/dengliu/git/openidea",
                appTitle: "cargo nextest",
                commandRunning: true,
              },
              {
                id: 2,
                title: "zsh",
                pid: 42188,
                cwd: "/home/dengliu/git/openidea",
                appTitle: null,
                commandRunning: false,
              },
            ],
            editors: [
              {
                id: 10,
                path: "/home/dengliu/git/openidea/crates/ide-host/src/rpc.rs",
                version: 4,
                language: "rust",
                dirty: true,
                readOnly: false,
                untitled: false,
              },
              {
                id: 11,
                path: "/home/dengliu/git/openidea/crates/ide-host/src/daemon.rs",
                version: 2,
                language: "rust",
                dirty: false,
                readOnly: false,
                untitled: false,
              },
            ],
          },
          {
            path: "/home/dengliu/git/api-gateway",
            name: "api-gateway",
            branch: "feat/retry",
            live: true,
            agents: [
              {
                id: "task-rate-limit",
                title: "rate-limiter-tests",
                provider: "Copilot",
                model: "gpt-5",
                status: "ready",
                branch: "feat/retry",
                updatedMs: 1765200100000,
                error: null,
              },
            ],
            terminals: [],
            editors: [],
          },
        ],
        recent: [
          {
            path: "/home/dengliu/git/openidea-kubernetes",
            name: "openidea-kubernetes",
            openedAtMs: 1765190000000,
            branch: "release/0.4",
            missing: false,
          },
          {
            path: "/home/dengliu/git/ml-eval-bench",
            name: "ml-eval-bench",
            openedAtMs: 1765180000000,
            branch: "exp/kv-cache",
            missing: false,
          },
        ],
        inbox: [],
      },
    },
    {
      config: {
        id: "demo-macbook-pro",
        label: "macbook-pro",
        host: "mbp.local",
        sshPort: 22,
        user: "dengliu",
        hostFingerprint: "SHA256:4mZ2xP9qLocalMacKey",
        remoteDeviceId: "mob-demo-2",
        serverCommand: null,
      },
      connection: { status: "connected", latencyMs: 4 },
      demo: true,
      snapshot: {
        info: {
          version: "0.1.59",
          protocol: 1,
          hostname: "macbook-pro",
          os: "macos",
          arch: "aarch64",
          home: "/Users/dengliu",
        },
        projects: [
          {
            path: "/Users/dengliu/git/k8s-plugin",
            name: "k8s-plugin",
            branch: "release/0.4",
            live: true,
            agents: [
              {
                id: "task-helm-diff",
                title: "helm-dry-run-diff",
                provider: "Codex",
                model: "gpt-5-codex",
                status: "running",
                branch: "release/0.4",
                updatedMs: 1765199900000,
                error: null,
              },
            ],
            terminals: [
              {
                id: 3,
                title: "pnpm test",
                pid: 19201,
                cwd: "/Users/dengliu/git/k8s-plugin",
                appTitle: "vitest",
                commandRunning: true,
              },
            ],
            editors: [],
          },
        ],
        recent: [],
        inbox: [],
      },
    },
  ];

  const agentDetails = new Map<string, AgentDetail>([
    [
      "task-daemon-mux",
      {
        taskId: "task-daemon-mux",
        contextPercent: 38,
        turns: [
          {
            id: "t1",
            role: "user",
            text: "Allow desktop and mobile clients to attach to openidea-server concurrently without evicting desktop with SESSION_REPLACED.",
            toolSummary: null,
            diffSummary: null,
          },
          {
            id: "t2",
            role: "assistant",
            text: "Added companion peer fan-out with a 512-event replay buffer in PeerSlot, plus passive non-resizing terminal streaming so phone viewers never shrink desktop PTYs.",
            toolSummary: "Edited rpc.rs, daemon.rs, ide-terminal/src/lib.rs · 3 files",
            diffSummary: "+94 −21 · 3 files",
          },
        ],
        permission: {
          id: "perm-1",
          command: "cargo nextest run -p ide-host -- daemon",
          scope: "wt/daemon-mux",
          resolved: null,
        },
      },
    ],
    [
      "task-qr-pair",
      {
        taskId: "task-qr-pair",
        contextPercent: 24,
        turns: [
          {
            id: "q1",
            role: "user",
            text: "Implement 1-scan QR code SSH public key pairing with 120s TTL and atomic authorized_keys write.",
            toolSummary: null,
            diffSummary: null,
          },
          {
            id: "q2",
            role: "assistant",
            text: "Implemented mobile_pair.rs with constant-time keyed BLAKE3 mutual authentication, out-of-band host fingerprint pinning, and immediate listener teardown.",
            toolSummary: "Created mobile_pair.rs, ops/mobile.rs · 4 files",
            diffSummary: "+118 −14 · 4 files",
          },
        ],
        permission: null,
      },
    ],
    [
      "task-rate-limit",
      {
        taskId: "task-rate-limit",
        contextPercent: 19,
        turns: [
          {
            id: "r1",
            role: "assistant",
            text: "All 18 token-bucket retry tests passed on linux-devbox.",
            toolSummary: "cargo test -p rate-limiter · 18 passed",
            diffSummary: "+62 −9 · 2 files",
          },
        ],
        permission: null,
      },
    ],
    [
      "task-helm-diff",
      {
        taskId: "task-helm-diff",
        contextPercent: 45,
        turns: [
          {
            id: "h1",
            role: "assistant",
            text: "Running Helm server-side dry-run diff tests on macbook-pro…",
            toolSummary: "pnpm test · running",
            diffSummary: null,
          },
        ],
        permission: null,
      },
    ],
  ]);

  const terminals = new Map<number, TerminalBuffer>([
    [
      1,
      {
        id: 1,
        title: "cargo-nextest",
        cols: 142,
        rows: 40,
        output: [
          "dengliu@linux-devbox ~/git/openidea main",
          "$ cargo nextest run -p ide-host -- daemon",
          "  PASS [0.04s] ide-host attach_reuses_socket",
          "  PASS [0.05s] ide-host multi_peer_fanout",
          "  PASS [0.06s] ide-host passive_term_no_resize",
          "  PASS [0.03s] ide-host replay_cursor_resync",
          "Summary [0.42s] 12 passed, 0 failed, 0 skipped",
          "$ ",
        ].join("\n"),
      },
    ],
    [
      2,
      {
        id: 2,
        title: "zsh",
        cols: 142,
        rows: 40,
        output: "dengliu@linux-devbox ~/git/openidea main\n$ ",
      },
    ],
    [
      3,
      {
        id: 3,
        title: "pnpm test",
        cols: 120,
        rows: 36,
        output: "vitest run — 42 passed (1.18s)\n$ ",
      },
    ],
  ]);

  const editors = new Map<string, EditorBuffer>([
    [
      "/home/dengliu/git/openidea/crates/ide-host/src/rpc.rs",
      {
        path: "/home/dengliu/git/openidea/crates/ide-host/src/rpc.rs",
        language: "rust",
        originalText: [
          "#[derive(Default)]",
          "pub struct PeerSlot {",
          "    inner: RwLock<Option<(u64, Peer)>>,",
          "    seq: AtomicU64,",
          "}",
        ].join("\n"),
        currentText: [
          "#[derive(Default)]",
          "pub struct PeerSlot {",
          "    inner: RwLock<Option<(u64, Peer)>>,",
          "    companions: RwLock<HashMap<u64, Peer>>,",
          "    replay: Mutex<VecDeque<SequencedEvent>>,",
          "    seq: AtomicU64,",
          "}",
        ].join("\n"),
        dirty: true,
      },
    ],
    [
      "/home/dengliu/git/openidea/crates/ide-host/src/daemon.rs",
      {
        path: "/home/dengliu/git/openidea/crates/ide-host/src/daemon.rs",
        language: "rust",
        originalText: 'pub const COMPANION_MAGIC: BuildId = *b"OPENIDEA_COMP_01";\n',
        currentText: 'pub const COMPANION_MAGIC: BuildId = *b"OPENIDEA_COMP_01";\n',
        dirty: false,
      },
    ],
  ]);

  const urgencyRank: Record<InboxUrgency, number> = { needsInput: 0, ready: 1, running: 2, idle: 3 };
  const urgencyOf = (status: AgentStatus): InboxUrgency => {
    if (status === "needsInput") return "needsInput";
    if (status === "ready" || status === "failed" || status === "limited") return "ready";
    if (status === "starting" || status === "running") return "running";
    return "idle";
  };

  const buildState = (): CompanionStateSnapshot => {
    const inbox: MobileInboxItem[] = [];
    for (const m of machines) {
      if (!m.snapshot) continue;
      for (const proj of m.snapshot.projects) {
        for (const a of proj.agents) {
          const urgency = urgencyOf(a.status);
          inbox.push({
            machineId: m.config.id,
            machineLabel: m.config.label,
            projectPath: proj.path,
            projectName: proj.name,
            taskId: a.id,
            title: a.title,
            provider: a.provider,
            branch: a.branch,
            status: a.status,
            urgency,
            updatedMs: a.updatedMs,
            error: a.error,
            pinned: pinned.has(a.id),
            unread: urgency === "ready" && !read.has(a.id),
          });
        }
      }
    }
    inbox.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (urgencyRank[a.urgency] !== urgencyRank[b.urgency]) return urgencyRank[a.urgency] - urgencyRank[b.urgency];
      return b.updatedMs - a.updatedMs;
    });
    return {
      devicePublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOpenIdeaMobileDemoKey",
      deviceFingerprint: "SHA256:7xK9mN2pMobileEnclaveKey",
      demoMode,
      machines: structuredClone(machines),
      inbox,
      discoveredHosts: [{ alias: "gpu-box-01", host: "100.84.12.44", user: "dengliu", port: 22, source: "ssh_config" }],
    };
  };

  return {
    getState: async () => buildState(),
    setDemoMode: async (enabled) => {
      demoMode = enabled;
      return buildState();
    },
    pairQr: async (qrUri) => {
      const trimmed = qrUri.trim();
      if (!trimmed.startsWith("openidea://pair/v1?") && !trimmed.startsWith("ssh://")) {
        throw new Error("Invalid QR URI — expected openidea://pair/v1?... or ssh://...");
      }
      const cfg: PairedMachineConfig = {
        id: `paired-${Date.now()}`,
        label: "paired-devbox",
        host: "100.84.12.99",
        sshPort: 22,
        user: "dengliu",
        hostFingerprint: "SHA256:VerifiedFromQrScan",
        remoteDeviceId: "mob-paired",
        serverCommand: null,
      };
      machines.unshift({
        config: cfg,
        connection: { status: "connected", latencyMs: 9 },
        demo: false,
        snapshot: {
          info: {
            version: "0.1.59",
            protocol: 1,
            hostname: cfg.label,
            os: "linux",
            arch: "x86_64",
            home: "/home/dengliu",
          },
          projects: [],
          recent: [],
          inbox: [],
        },
      });
      return cfg;
    },
    removeMachine: async (machineId) => {
      const idx = machines.findIndex((m) => m.config.id === machineId);
      if (idx >= 0) {
        machines.splice(idx, 1);
        return true;
      }
      return false;
    },
    togglePin: async (taskId) => {
      if (pinned.has(taskId)) {
        pinned.delete(taskId);
        return false;
      }
      pinned.add(taskId);
      return true;
    },
    markRead: async (taskId) => {
      read.add(taskId);
    },
    openProject: async (machineId, projectPath) => {
      const m = machines.find((x) => x.config.id === machineId);
      if (!m?.snapshot) throw new Error("Machine not found");
      const existing = m.snapshot.projects.find((p) => p.path === projectPath);
      if (existing) return structuredClone(existing);
      const name = projectPath.split("/").filter(Boolean).pop() ?? projectPath;
      const recent = m.snapshot.recent.find((r) => r.path === projectPath);
      const proj: ProjectTabSnapshot = {
        path: projectPath,
        name,
        branch: recent?.branch ?? "main",
        live: true,
        agents: [],
        terminals: [],
        editors: [],
      };
      m.snapshot.projects.push(proj);
      return structuredClone(proj);
    },
    search: async (query) => {
      const q = query.trim().toLowerCase();
      const hits: SearchHit[] = [];
      for (const m of machines) {
        if (!m.snapshot) continue;
        for (const p of m.snapshot.projects) {
          const ok = (s: string) => !q || s.toLowerCase().includes(q);
          for (const a of p.agents) {
            if (ok(a.title) || ok(p.name) || ok(a.provider)) {
              hits.push({
                kind: "agent",
                machineId: m.config.id,
                machineLabel: m.config.label,
                projectPath: p.path,
                projectName: p.name,
                title: a.title,
                subtitle: `Agent · ${a.provider} · ${m.config.label}`,
                targetId: a.id,
              });
            }
          }
          for (const t of p.terminals) {
            if (ok(t.title) || ok(p.name)) {
              hits.push({
                kind: "terminal",
                machineId: m.config.id,
                machineLabel: m.config.label,
                projectPath: p.path,
                projectName: p.name,
                title: t.title,
                subtitle: `Terminal · ${p.name} · ${m.config.label}`,
                targetId: String(t.id),
              });
            }
          }
          for (const e of p.editors) {
            const name = e.path.split("/").pop() ?? e.path;
            if (ok(name) || ok(e.path)) {
              hits.push({
                kind: "editor",
                machineId: m.config.id,
                machineLabel: m.config.label,
                projectPath: p.path,
                projectName: p.name,
                title: name,
                subtitle: `Editor · ${p.name} · ${m.config.label}`,
                targetId: e.path,
              });
            }
          }
        }
      }
      return hits;
    },
    getAgentDetail: async (taskId) => structuredClone(agentDetails.get(taskId) ?? null),
    respondPermission: async (machineId, taskId, decision) => {
      const detail = agentDetails.get(taskId);
      if (!detail) return null;
      if (detail.permission) detail.permission.resolved = decision;
      detail.turns.push({
        id: `resp-${detail.turns.length + 1}`,
        role: "assistant",
        text:
          decision === "deny"
            ? "Command denied by user. Waiting for next instruction."
            : "Permission approved — ran `cargo nextest run -p ide-host -- daemon`: 12 passed, 0 failed.",
        toolSummary: `Decision: ${decision}`,
        diffSummary: null,
      });
      const m = machines.find((x) => x.config.id === machineId);
      for (const p of m?.snapshot?.projects ?? []) {
        for (const a of p.agents) {
          if (a.id === taskId) a.status = "ready";
        }
      }
      return structuredClone(detail);
    },
    sendAgentMessage: async (taskId, text) => {
      const detail = agentDetails.get(taskId);
      if (!detail) return null;
      detail.turns.push({
        id: `u-${detail.turns.length + 1}`,
        role: "user",
        text,
        toolSummary: null,
        diffSummary: null,
      });
      return structuredClone(detail);
    },
    getTerminalBuffer: async (terminalId) => structuredClone(terminals.get(terminalId) ?? null),
    writeTerminal: async (terminalId, data) => {
      const buf = terminals.get(terminalId);
      if (!buf) return null;
      buf.output += data === "\u0003" ? "^C\n$ " : data;
      return structuredClone(buf);
    },
    getEditorBuffer: async (filePath) => structuredClone(editors.get(filePath) ?? null),
    saveEditor: async (machineId, filePath, text) => {
      const buf = editors.get(filePath);
      if (!buf) return null;
      buf.currentText = text;
      buf.dirty = false;
      const m = machines.find((x) => x.config.id === machineId);
      for (const p of m?.snapshot?.projects ?? []) {
        for (const e of p.editors) {
          if (e.path === filePath) e.dirty = false;
        }
      }
      return structuredClone(buf);
    },
  };
}

export function createMobileBackend(): MobileBackend {
  return hasTauriRuntime() ? tauriBackend : createBrowserDemoBackend();
}
