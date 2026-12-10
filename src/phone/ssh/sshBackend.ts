import { invokeLocal } from "@/platform/tauriCore";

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

export interface RunInfo {
  id: number;
  configId: string;
  name: string;
  pid: number | null;
  running: boolean;
  pty: boolean;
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
  runs: RunInfo[];
  editors: OpenDocumentSummary[];
}

export interface RecentProjectEntry {
  path: string;
  name: string;
  openedAtMs: number;
  branch: string | null;
  missing: boolean;
}

export interface HubSnapshot {
  info: { version: string; protocol: number; hostname: string; os: string; arch: string; home: string };
  projects: ProjectTabSnapshot[];
  recent: RecentProjectEntry[];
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

export interface ProvisionedProject {
  path: string;
  name: string;
  openedAtMs: number;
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
  irohAddr?: unknown;
  transport?: string | null;
  knownProjects?: ProvisionedProject[];
}

export type MachineConnectionState =
  | { status: "connected"; latencyMs?: number; latency_ms?: number }
  | { status: "reconnecting"; attempt: number; nextRetrySecs?: number; next_retry_secs?: number }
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

export interface RunBuffer {
  id: number;
  name: string;
  command: string;
  running: boolean;
  exitCode: number | null;
  output: string;
}

export interface EditorBuffer {
  path: string;
  language: string;
  originalText: string;
  currentText: string;
  dirty: boolean;
}

export interface SshCompanionBackend {
  getState(): Promise<CompanionStateSnapshot>;
  pairQr(qrUri: string, deviceName: string): Promise<PairedMachineConfig>;
  pairDesktopQr(ticket: string, deviceName: string): Promise<PairedMachineConfig[]>;
  connectMachine(machineId: string): Promise<HubSnapshot>;
  markRead(taskId: string): Promise<void>;
  openProject(machineId: string, path: string): Promise<ProjectTabSnapshot>;
  search(query: string): Promise<SearchHit[]>;
  getAgentDetail(taskId: string): Promise<AgentDetail | null>;
  respondPermission(machineId: string, taskId: string, decision: string): Promise<AgentDetail | null>;
  sendAgentMessage(taskId: string, text: string): Promise<AgentDetail | null>;
  getTerminalBuffer(terminalId: number): Promise<TerminalBuffer | null>;
  writeTerminal(terminalId: number, data: string): Promise<TerminalBuffer | null>;
  getRunBuffer(runId: number): Promise<RunBuffer | null>;
  stopRun(machineId: string, runId: number): Promise<RunBuffer | null>;
  rerun(machineId: string, runId: number): Promise<RunBuffer | null>;
  getEditorBuffer(path: string): Promise<EditorBuffer | null>;
}

/** Whether `text` is a direct-SSH QR pairing URI (`openidea://pair/v1?…` or `ssh://…`). */
export function isDirectSshPairingUri(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("openidea://pair/v1?") || trimmed.startsWith("ssh://");
}

/** Whether `text` is a Desktop 1-scan provisioning ticket (`openidea-pair:…`). */
export function isDesktopProvisionTicket(text: string): boolean {
  return text.trim().startsWith("openidea-pair:");
}

function hasTauriMobileRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const tauriSshBackend: SshCompanionBackend = {
  getState: () => invokeLocal("ssh_mobile_state"),
  pairQr: (qrUri, deviceName) => invokeLocal("ssh_mobile_pair_qr", { qrUri, deviceName }),
  pairDesktopQr: (ticket, deviceName) => invokeLocal("ssh_mobile_pair_desktop_qr", { ticket, deviceName }),
  connectMachine: (machineId) => invokeLocal("ssh_mobile_connect_machine", { machineId }),
  markRead: (taskId) => invokeLocal("ssh_mobile_mark_read", { taskId }),
  openProject: (machineId, path) => invokeLocal("ssh_mobile_open_project", { machineId, path }),
  search: (query) => invokeLocal("ssh_mobile_search", { query }),
  getAgentDetail: (taskId) => invokeLocal("ssh_mobile_demo_agent_detail", { taskId }),
  respondPermission: (machineId, taskId, decision) =>
    invokeLocal("ssh_mobile_demo_respond_permission", { machineId, taskId, decision }),
  sendAgentMessage: (taskId, text) => invokeLocal("ssh_mobile_demo_send_agent", { taskId, text }),
  getTerminalBuffer: (terminalId) => invokeLocal("ssh_mobile_demo_terminal_buffer", { terminalId }),
  writeTerminal: (terminalId, data) => invokeLocal("ssh_mobile_demo_write_terminal", { terminalId, data }),
  getRunBuffer: (runId) => invokeLocal("ssh_mobile_demo_run_buffer", { runId }),
  stopRun: (machineId, runId) => invokeLocal("ssh_mobile_demo_stop_run", { machineId, runId }),
  rerun: (machineId, runId) => invokeLocal("ssh_mobile_demo_rerun", { machineId, runId }),
  getEditorBuffer: (path) => invokeLocal("ssh_mobile_demo_editor_buffer", { path }),
};

/** Stateful browser Demo Mode backend mirroring `crates/ide-mobile::demo` for tests and web preview. */
export function createBrowserSshDemoBackend(): SshCompanionBackend {
  const read = new Set<string>();
  const d = (s: string) => s;

  const machines: MachineView[] = [
    {
      config: {
        id: "demo-linux-devbox",
        label: d("devbox-1"),
        host: "100.84.12.9",
        sshPort: 22,
        user: "dev",
        hostFingerprint: "SHA256:9kF4vL8rDemoHostKey",
        remoteDeviceId: "mob-demo-1",
        serverCommand: null,
        transport: "directSsh",
        knownProjects: [],
      },
      connection: { status: "connected", latencyMs: 12 },
      demo: true,
      snapshot: {
        info: {
          version: "0.1.59",
          protocol: 1,
          hostname: "devbox-1",
          os: "linux",
          arch: "x86_64",
          home: "/home/dev",
        },
        projects: [
          {
            path: "/home/dev/git/openidea",
            name: "openidea",
            branch: "main",
            live: true,
            agents: [
              {
                id: "task-daemon-mux",
                title: d("fix-daemon-mux"),
                provider: "Claude Code",
                model: "claude-sonnet-4",
                status: "needsInput",
                branch: "wt/daemon-mux",
                updatedMs: 1765200500000,
                error: null,
              },
              {
                id: "task-qr-pair",
                title: d("mobile-qr-pair"),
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
                title: d("cargo-nextest"),
                pid: 42110,
                cwd: "/home/dev/git/openidea",
                appTitle: "cargo nextest",
                commandRunning: true,
              },
              {
                id: 2,
                title: d("zsh"),
                pid: 42188,
                cwd: "/home/dev/git/openidea",
                appTitle: null,
                commandRunning: false,
              },
            ],
            runs: [
              {
                id: 101,
                configId: "cargo-dev-server",
                name: "dev-server :8080",
                pid: 43012,
                running: true,
                pty: false,
              },
              {
                id: 102,
                configId: "cargo-nextest",
                name: "ide-host tests",
                pid: null,
                running: false,
                pty: false,
              },
            ],
            editors: [
              {
                id: 10,
                path: "/home/dev/git/openidea/crates/ide-host/src/rpc.rs",
                version: 4,
                language: "rust",
                dirty: true,
                readOnly: false,
                untitled: false,
              },
              {
                id: 11,
                path: "/home/dev/git/openidea/crates/ide-host/src/daemon.rs",
                version: 2,
                language: "rust",
                dirty: false,
                readOnly: false,
                untitled: false,
              },
            ],
          },
          {
            path: "/home/dev/git/api-gateway",
            name: "api-gateway",
            branch: "feat/retry",
            live: true,
            agents: [
              {
                id: "task-rate-limit",
                title: d("rate-limiter-tests"),
                provider: "Copilot",
                model: "gpt-5",
                status: "ready",
                branch: "feat/retry",
                updatedMs: 1765200100000,
                error: null,
              },
            ],
            terminals: [],
            runs: [],
            editors: [],
          },
        ],
        recent: [
          {
            path: "/home/dev/git/openidea-kubernetes",
            name: "openidea-kubernetes",
            openedAtMs: 1765190000000,
            branch: "release/0.4",
            missing: false,
          },
          {
            path: "/home/dev/git/ml-eval-bench",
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
        label: d("macbook-pro"),
        host: "mbp.local",
        sshPort: 22,
        user: "dev",
        hostFingerprint: "SHA256:4mZ2xP9qLocalMacKey",
        remoteDeviceId: "mob-demo-2",
        serverCommand: null,
        transport: "directIroh",
        knownProjects: [],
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
          home: "/Users/dev",
        },
        projects: [
          {
            path: "/Users/dev/git/k8s-plugin",
            name: "k8s-plugin",
            branch: "release/0.4",
            live: true,
            agents: [
              {
                id: "task-helm-diff",
                title: d("helm-dry-run-diff"),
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
                title: d("pnpm test"),
                pid: 19201,
                cwd: "/Users/dev/git/k8s-plugin",
                appTitle: "vitest",
                commandRunning: true,
              },
            ],
            runs: [
              {
                id: 103,
                configId: "vitest-watch",
                name: "vitest watch",
                pid: 19244,
                running: true,
                pty: false,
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
            text: d("Allow phone and desktop to mirror live Agents, Terminals, and Run tabs concurrently."),
            toolSummary: null,
            diffSummary: null,
          },
          {
            id: "t2",
            role: "assistant",
            text: d(
              "Added companion peer fan-out with a 512-event replay buffer in PeerSlot plus non-resizing passive terminal streaming.",
            ),
            toolSummary: "rpc.rs, daemon.rs · 3 files",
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
            text: d("Add 1-scan Desktop remote auto-provisioning with direct SSH and optional VM iroh."),
            toolSummary: null,
            diffSummary: null,
          },
          {
            id: "q2",
            role: "assistant",
            text: d(
              "Desktop installs only the phone's own Ed25519 public key on checked remotes and returns pinned host fingerprints.",
            ),
            toolSummary: "mobile.rs, mobile_hub.rs · 4 files",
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
            text: d("All 18 token-bucket retry tests passed on devbox-1."),
            toolSummary: "cargo test · 18 passed",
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
            text: d("Running Helm dry-run diff tests on macbook-pro…"),
            toolSummary: "pnpm test",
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
        title: d("cargo-nextest"),
        cols: 142,
        rows: 40,
        output: [
          "dev@devbox-1 ~/git/openidea main",
          "$ cargo nextest run -p ide-host -- daemon",
          "  PASS [0.04s] attach_reuses_socket",
          "  PASS [0.05s] multi_peer_fanout",
          "  PASS [0.06s] passive_term_no_resize",
          "Summary [0.42s] 12 passed, 0 failed",
          "$ ",
        ].join("\n"),
      },
    ],
    [2, { id: 2, title: d("zsh"), cols: 142, rows: 40, output: "dev@devbox-1 ~/git/openidea main\n$ " }],
    [3, { id: 3, title: d("pnpm test"), cols: 120, rows: 36, output: "vitest run — 42 passed (1.18s)\n$ " }],
  ]);

  const runs = new Map<number, RunBuffer>([
    [
      101,
      {
        id: 101,
        name: "dev-server :8080",
        command: "openidea-server --web --port 8080",
        running: true,
        exitCode: null,
        output: "[15:02:11] Listening on http://127.0.0.1:8080\n[15:02:14] Companion peer attached\n",
      },
    ],
    [
      102,
      {
        id: 102,
        name: "ide-host tests",
        command: "cargo nextest run -p ide-host --lib mobile_hub",
        running: false,
        exitCode: 0,
        output: "Summary [0.31s] 5 passed, 0 failed — exited with code 0\n",
      },
    ],
    [
      103,
      {
        id: 103,
        name: "vitest watch",
        command: "pnpm vitest --watch",
        running: true,
        exitCode: null,
        output: "DEV v5.0.5 — 42 passed (1.18s)\n",
      },
    ],
  ]);

  const editors = new Map<string, EditorBuffer>([
    [
      "/home/dev/git/openidea/crates/ide-host/src/rpc.rs",
      {
        path: "/home/dev/git/openidea/crates/ide-host/src/rpc.rs",
        language: "rust",
        originalText: "pub struct PeerSlot {\n    inner: RwLock<Option<(u64, Peer)>>,\n    seq: AtomicU64,\n}\n",
        currentText:
          "pub struct PeerSlot {\n    inner: RwLock<Option<(u64, Peer)>>,\n    companions: RwLock<HashMap<u64, Peer>>,\n    replay: Mutex<VecDeque<SequencedEvent>>,\n    seq: AtomicU64,\n}\n",
        dirty: true,
      },
    ],
    [
      "/home/dev/git/openidea/crates/ide-host/src/daemon.rs",
      {
        path: "/home/dev/git/openidea/crates/ide-host/src/daemon.rs",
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
            pinned: false,
            unread: urgency === "ready" && !read.has(a.id),
          });
        }
      }
    }
    inbox.sort((a, b) => urgencyRank[a.urgency] - urgencyRank[b.urgency] || b.updatedMs - a.updatedMs);
    return {
      devicePublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOpenIdeaMobileDemoKey",
      deviceFingerprint: "SHA256:7xK9mN2pMobileEnclaveKey",
      demoMode: true,
      machines: structuredClone(machines),
      inbox,
      discoveredHosts: [{ alias: "gpu-vm-02", host: "100.84.12.44", user: "dev", port: 22, source: "ssh_config" }],
    };
  };

  return {
    getState: async () => buildState(),
    pairQr: async (qrUri) => {
      if (!isDirectSshPairingUri(qrUri)) {
        throw new Error("Expected openidea://pair/v1?... or ssh://...");
      }
      const cfg: PairedMachineConfig = {
        id: `paired-${Date.now()}`,
        label: d("paired-vm"),
        host: "100.84.12.99",
        sshPort: 22,
        user: "dev",
        hostFingerprint: "SHA256:VerifiedFromQrScan",
        remoteDeviceId: "mob-paired",
        serverCommand: null,
        transport: "directSsh",
        knownProjects: [],
      };
      machines.unshift({
        config: cfg,
        connection: { status: "connected", latencyMs: 9 },
        demo: false,
        snapshot: {
          info: { version: "0.1.59", protocol: 1, hostname: cfg.label, os: "linux", arch: "x86_64", home: "/home/dev" },
          projects: [],
          recent: [],
          inbox: [],
        },
      });
      return cfg;
    },
    pairDesktopQr: async (ticket) => {
      if (!isDesktopProvisionTicket(ticket)) {
        throw new Error("Expected openidea-pair:...");
      }
      const cfg: PairedMachineConfig = {
        id: `desktop-prov-${Date.now()}`,
        label: d("gpu-vm-02"),
        host: "100.84.12.44",
        sshPort: 22,
        user: "dev",
        hostFingerprint: "SHA256:DesktopProvisionedKey",
        remoteDeviceId: null,
        serverCommand: null,
        transport: "directSsh",
        knownProjects: [{ path: "/home/dev/git/train-cluster", name: "train-cluster", openedAtMs: 1765200000000 }],
      };
      machines.push({
        config: cfg,
        connection: { status: "connected", latencyMs: 18 },
        demo: false,
        snapshot: {
          info: { version: "0.1.59", protocol: 1, hostname: cfg.label, os: "linux", arch: "x86_64", home: "/home/dev" },
          projects: [],
          recent: [
            {
              path: "/home/dev/git/train-cluster",
              name: "train-cluster",
              openedAtMs: 1765200000000,
              branch: "main",
              missing: false,
            },
          ],
          inbox: [],
        },
      });
      return [cfg];
    },
    connectMachine: async (machineId) => {
      const m = machines.find((x) => x.config.id === machineId);
      if (!m?.snapshot) throw new Error("Remote not found");
      m.connection = { status: "connected", latencyMs: 11 };
      return structuredClone(m.snapshot);
    },
    markRead: async (taskId) => {
      read.add(taskId);
    },
    openProject: async (machineId, projectPath) => {
      const m = machines.find((x) => x.config.id === machineId);
      if (!m?.snapshot) throw new Error("Remote not found");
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
        runs: [],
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
          if (ok(p.name) || ok(p.path)) {
            hits.push({
              kind: "project",
              machineId: m.config.id,
              machineLabel: m.config.label,
              projectPath: p.path,
              projectName: p.name,
              title: p.name,
              subtitle: `${m.config.label}${p.branch ? ` · ${p.branch}` : ""}`,
              targetId: p.path,
            });
          }
          for (const a of p.agents) {
            if (ok(a.title) || ok(p.name)) {
              hits.push({
                kind: "agent",
                machineId: m.config.id,
                machineLabel: m.config.label,
                projectPath: p.path,
                projectName: p.name,
                title: a.title,
                subtitle: `${a.provider} · ${m.config.label}`,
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
                subtitle: `${p.name} · ${m.config.label}`,
                targetId: String(t.id),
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
        text: d(decision === "deny" ? "Command denied." : "Permission approved — 12 passed, 0 failed."),
        toolSummary: decision,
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
    getRunBuffer: async (runId) => structuredClone(runs.get(runId) ?? null),
    stopRun: async (machineId, runId) => {
      const buf = runs.get(runId);
      if (!buf) return null;
      buf.running = false;
      buf.exitCode = 130;
      buf.output += "[stopped by user — exit code 130]\n";
      const m = machines.find((x) => x.config.id === machineId);
      for (const p of m?.snapshot?.projects ?? []) {
        for (const r of p.runs) {
          if (r.id === runId) r.running = false;
        }
      }
      return structuredClone(buf);
    },
    rerun: async (machineId, runId) => {
      const buf = runs.get(runId);
      if (!buf) return null;
      buf.running = true;
      buf.exitCode = null;
      buf.output += "\n[restarted from mobile]\n";
      const m = machines.find((x) => x.config.id === machineId);
      for (const p of m?.snapshot?.projects ?? []) {
        for (const r of p.runs) {
          if (r.id === runId) r.running = true;
        }
      }
      return structuredClone(buf);
    },
    getEditorBuffer: async (filePath) => structuredClone(editors.get(filePath) ?? null),
  };
}

export function createSshCompanionBackend(): SshCompanionBackend {
  return hasTauriMobileRuntime() ? tauriSshBackend : createBrowserSshDemoBackend();
}
