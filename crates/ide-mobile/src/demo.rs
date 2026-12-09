//! Built-in offline Demo Mode dataset matching OpenIDEA Mobile's real models so users
//! can explore Inbox triage, `project_name -> Agent / Terminal / Editor`, Open Project,
//! passive Terminal keybar, and Editor Code/Diff Quick Edit before pairing an SSH machine.

use ide_agent::AgentStatus;
use ide_core::{DocId, LanguageId, TerminalId};
use ide_host::mobile_hub::{
    AgentTaskSummary, DirEntry, DiscoveredHost, HubInfo, HubSnapshot, InboxItem, ProjectTabSnapshot, classify_urgency,
    sort_inbox,
};
use ide_terminal::TerminalSessionInfo;
use ide_workspace::{OpenDocumentSummary, RecentProject};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoAgentTurn {
    pub id: String,
    pub role: String,
    pub text: String,
    pub tool_summary: Option<String>,
    pub diff_summary: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoPermissionPrompt {
    pub id: String,
    pub command: String,
    pub scope: String,
    pub resolved: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoAgentDetail {
    pub task_id: String,
    pub turns: Vec<DemoAgentTurn>,
    pub permission: Option<DemoPermissionPrompt>,
    pub context_percent: u8,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoEditorBuffer {
    pub path: String,
    pub language: String,
    pub original_text: String,
    pub current_text: String,
    pub dirty: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DemoTerminalBuffer {
    pub id: TerminalId,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub output: String,
}

pub struct DemoCluster {
    machines: Mutex<HashMap<String, HubSnapshot>>,
    agent_details: Mutex<HashMap<String, DemoAgentDetail>>,
    editors: Mutex<HashMap<String, DemoEditorBuffer>>,
    terminals: Mutex<HashMap<TerminalId, DemoTerminalBuffer>>,
}

impl Default for DemoCluster {
    fn default() -> Self {
        Self::new()
    }
}

impl DemoCluster {
    pub fn new() -> Self {
        let mut machines = HashMap::new();
        let term_test = TerminalId::next();
        let term_zsh = TerminalId::next();
        let term_k8s = TerminalId::next();
        let doc_rpc = DocId::next();
        let doc_daemon = DocId::next();

        let openidea_agents = vec![
            AgentTaskSummary {
                id: "task-daemon-mux".into(),
                title: "fix-daemon-mux".into(),
                provider: "Claude Code".into(),
                model: Some("claude-sonnet-4".into()),
                status: AgentStatus::NeedsInput,
                branch: Some("wt/daemon-mux".into()),
                updated_ms: 1_765_200_500_000.0,
                error: None,
            },
            AgentTaskSummary {
                id: "task-qr-pair".into(),
                title: "mobile-qr-pair".into(),
                provider: "Codex".into(),
                model: Some("gpt-5-codex".into()),
                status: AgentStatus::Ready,
                branch: Some("wt/qr-pair".into()),
                updated_ms: 1_765_200_380_000.0,
                error: None,
            },
        ];

        let openidea_proj = ProjectTabSnapshot {
            path: "/home/dev/git/openidea".into(),
            name: "openidea".into(),
            branch: Some("main".into()),
            live: true,
            agents: openidea_agents.clone(),
            terminals: vec![
                TerminalSessionInfo {
                    id: term_test,
                    title: "cargo-nextest".into(),
                    pid: Some(42110),
                    cwd: "/home/dev/git/openidea".into(),
                    app_title: Some("cargo nextest".into()),
                    command_running: true,
                },
                TerminalSessionInfo {
                    id: term_zsh,
                    title: "zsh".into(),
                    pid: Some(42188),
                    cwd: "/home/dev/git/openidea".into(),
                    app_title: None,
                    command_running: false,
                },
            ],
            editors: vec![
                OpenDocumentSummary {
                    id: doc_rpc,
                    path: "/home/dev/git/openidea/crates/ide-host/src/rpc.rs".into(),
                    version: 4,
                    language: LanguageId::new("rust"),
                    dirty: true,
                    read_only: false,
                    untitled: false,
                    uri: None,
                },
                OpenDocumentSummary {
                    id: doc_daemon,
                    path: "/home/dev/git/openidea/crates/ide-host/src/daemon.rs".into(),
                    version: 2,
                    language: LanguageId::new("rust"),
                    dirty: false,
                    read_only: false,
                    untitled: false,
                    uri: None,
                },
            ],
        };

        let api_proj = ProjectTabSnapshot {
            path: "/home/dev/git/api-gateway".into(),
            name: "api-gateway".into(),
            branch: Some("feat/retry".into()),
            live: true,
            agents: vec![AgentTaskSummary {
                id: "task-rate-limit".into(),
                title: "rate-limiter-tests".into(),
                provider: "Copilot".into(),
                model: Some("gpt-5".into()),
                status: AgentStatus::Ready,
                branch: Some("feat/retry".into()),
                updated_ms: 1_765_200_100_000.0,
                error: None,
            }],
            terminals: vec![],
            editors: vec![],
        };

        let mut linux_inbox = Vec::new();
        for p in [&openidea_proj, &api_proj] {
            for a in &p.agents {
                linux_inbox.push(InboxItem {
                    project_path: p.path.clone(),
                    project_name: p.name.clone(),
                    task_id: a.id.clone(),
                    title: a.title.clone(),
                    provider: a.provider.clone(),
                    branch: a.branch.clone(),
                    status: a.status,
                    urgency: classify_urgency(a.status),
                    updated_ms: a.updated_ms,
                    error: a.error.clone(),
                });
            }
        }
        sort_inbox(&mut linux_inbox);

        machines.insert(
            "demo-linux-devbox".into(),
            HubSnapshot {
                info: HubInfo {
                    version: env!("CARGO_PKG_VERSION").into(),
                    protocol: 1,
                    hostname: "linux-devbox".into(),
                    os: "linux".into(),
                    arch: "x86_64".into(),
                    home: "/home/dev".into(),
                },
                projects: vec![openidea_proj, api_proj],
                recent: vec![
                    RecentProject {
                        path: "/home/dev/git/openidea-kubernetes".into(),
                        name: "openidea-kubernetes".into(),
                        opened_at_ms: 1_765_190_000_000.0,
                        branch: Some("release/0.4".into()),
                        missing: false,
                    },
                    RecentProject {
                        path: "/home/dev/git/ml-eval-bench".into(),
                        name: "ml-eval-bench".into(),
                        opened_at_ms: 1_765_180_000_000.0,
                        branch: Some("exp/kv-cache".into()),
                        missing: false,
                    },
                ],
                inbox: linux_inbox,
            },
        );

        let k8s_proj = ProjectTabSnapshot {
            path: "/Users/dev/git/k8s-plugin".into(),
            name: "k8s-plugin".into(),
            branch: Some("release/0.4".into()),
            live: true,
            agents: vec![AgentTaskSummary {
                id: "task-helm-diff".into(),
                title: "helm-dry-run-diff".into(),
                provider: "Codex".into(),
                model: Some("gpt-5-codex".into()),
                status: AgentStatus::Running,
                branch: Some("release/0.4".into()),
                updated_ms: 1_765_199_900_000.0,
                error: None,
            }],
            terminals: vec![TerminalSessionInfo {
                id: term_k8s,
                title: "pnpm test".into(),
                pid: Some(19201),
                cwd: "/Users/dev/git/k8s-plugin".into(),
                app_title: Some("vitest".into()),
                command_running: true,
            }],
            editors: vec![],
        };
        let mac_inbox = vec![InboxItem {
            project_path: k8s_proj.path.clone(),
            project_name: k8s_proj.name.clone(),
            task_id: "task-helm-diff".into(),
            title: "helm-dry-run-diff".into(),
            provider: "Codex".into(),
            branch: Some("release/0.4".into()),
            status: AgentStatus::Running,
            urgency: classify_urgency(AgentStatus::Running),
            updated_ms: 1_765_199_900_000.0,
            error: None,
        }];
        machines.insert(
            "demo-macbook-pro".into(),
            HubSnapshot {
                info: HubInfo {
                    version: env!("CARGO_PKG_VERSION").into(),
                    protocol: 1,
                    hostname: "macbook-pro".into(),
                    os: "macos".into(),
                    arch: "aarch64".into(),
                    home: "/Users/dev".into(),
                },
                projects: vec![k8s_proj],
                recent: vec![],
                inbox: mac_inbox,
            },
        );

        let mut agent_details = HashMap::new();
        agent_details.insert(
            "task-daemon-mux".into(),
            DemoAgentDetail {
                task_id: "task-daemon-mux".into(),
                context_percent: 38,
                turns: vec![
                    DemoAgentTurn {
                        id: "t1".into(),
                        role: "user".into(),
                        text: "Allow desktop and mobile clients to attach to openidea-server concurrently without evicting desktop with SESSION_REPLACED.".into(),
                        tool_summary: None,
                        diff_summary: None,
                    },
                    DemoAgentTurn {
                        id: "t2".into(),
                        role: "assistant".into(),
                        text: "Added companion peer fan-out with a 512-event replay buffer in PeerSlot, plus non-resizing passive terminal streaming so mobile never shrinks desktop PTYs.".into(),
                        tool_summary: Some("Edited rpc.rs, daemon.rs, ide-terminal/src/lib.rs · 3 files".into()),
                        diff_summary: Some("+94 −21 · 3 files".into()),
                    },
                ],
                permission: Some(DemoPermissionPrompt {
                    id: "perm-1".into(),
                    command: "cargo nextest run -p ide-host -- daemon".into(),
                    scope: "wt/daemon-mux".into(),
                    resolved: None,
                }),
            },
        );
        agent_details.insert(
            "task-qr-pair".into(),
            DemoAgentDetail {
                task_id: "task-qr-pair".into(),
                context_percent: 24,
                turns: vec![
                    DemoAgentTurn {
                        id: "q1".into(),
                        role: "user".into(),
                        text: "Implement 1-scan QR code SSH public key pairing with 120s TTL and atomic authorized_keys write.".into(),
                        tool_summary: None,
                        diff_summary: None,
                    },
                    DemoAgentTurn {
                        id: "q2".into(),
                        role: "assistant".into(),
                        text: "Implemented mobile_pair.rs with constant-time keyed BLAKE3 mutual authentication, out-of-band host fingerprint pinning, and immediate listener teardown.".into(),
                        tool_summary: Some("Created mobile_pair.rs, ops/mobile.rs · 4 files".into()),
                        diff_summary: Some("+118 −14 · 4 files".into()),
                    },
                ],
                permission: None,
            },
        );

        let mut editors = HashMap::new();
        editors.insert(
            "/home/dev/git/openidea/crates/ide-host/src/rpc.rs".into(),
            DemoEditorBuffer {
                path: "/home/dev/git/openidea/crates/ide-host/src/rpc.rs".into(),
                language: "rust".into(),
                original_text: "pub struct PeerSlot {\n    inner: RwLock<Option<(u64, Peer)>>,\n    seq: AtomicU64,\n}\n".into(),
                current_text: "pub struct PeerSlot {\n    inner: RwLock<Option<(u64, Peer)>>,\n    companions: RwLock<HashMap<u64, Peer>>,\n    replay: Mutex<VecDeque<SequencedEvent>>,\n    seq: AtomicU64,\n}\n".into(),
                dirty: true,
            },
        );
        editors.insert(
            "/home/dev/git/openidea/crates/ide-host/src/daemon.rs".into(),
            DemoEditorBuffer {
                path: "/home/dev/git/openidea/crates/ide-host/src/daemon.rs".into(),
                language: "rust".into(),
                original_text: "pub const COMPANION_MAGIC: BuildId = *b\"OPENIDEA_COMP_01\";\n".into(),
                current_text: "pub const COMPANION_MAGIC: BuildId = *b\"OPENIDEA_COMP_01\";\n".into(),
                dirty: false,
            },
        );

        let mut terminals = HashMap::new();
        terminals.insert(
            term_test,
            DemoTerminalBuffer {
                id: term_test,
                title: "cargo-nextest".into(),
                cols: 142,
                rows: 40,
                output: concat!(
                    "dev@linux-devbox ~/git/openidea main\n",
                    "$ cargo nextest run -p ide-host -- daemon\n",
                    "  PASS [0.04s] ide-host attach_reuses_socket\n",
                    "  PASS [0.05s] ide-host multi_peer_fanout\n",
                    "  PASS [0.06s] ide-host passive_term_no_resize\n",
                    "  PASS [0.03s] ide-host replay_cursor_resync\n",
                    "Summary [0.42s] 12 passed, 0 failed, 0 skipped\n",
                    "$ "
                )
                .into(),
            },
        );
        terminals.insert(
            term_zsh,
            DemoTerminalBuffer {
                id: term_zsh,
                title: "zsh".into(),
                cols: 142,
                rows: 40,
                output: "dev@linux-devbox ~/git/openidea main\n$ ".into(),
            },
        );
        terminals.insert(
            term_k8s,
            DemoTerminalBuffer {
                id: term_k8s,
                title: "pnpm test".into(),
                cols: 120,
                rows: 36,
                output: "vitest run — 42 passed (1.18s)\n$ ".into(),
            },
        );

        Self {
            machines: Mutex::new(machines),
            agent_details: Mutex::new(agent_details),
            editors: Mutex::new(editors),
            terminals: Mutex::new(terminals),
        }
    }

    pub fn snapshot(&self, machine_id: &str) -> Option<HubSnapshot> {
        self.machines.lock().get(machine_id).cloned()
    }

    pub fn all_snapshots(&self) -> Vec<(String, HubSnapshot)> {
        let mut out: Vec<_> = self.machines.lock().iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    pub fn open_project(&self, machine_id: &str, path: &str) -> Option<ProjectTabSnapshot> {
        let mut guard = self.machines.lock();
        let snap = guard.get_mut(machine_id)?;
        if let Some(existing) = snap.projects.iter().find(|p| p.path == path) {
            return Some(existing.clone());
        }
        let name = std::path::Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_owned());
        let branch = snap.recent.iter().find(|r| r.path.0.to_string_lossy() == path).and_then(|r| r.branch.clone());
        let proj = ProjectTabSnapshot {
            path: path.to_owned(),
            name,
            branch,
            live: true,
            agents: vec![],
            terminals: vec![],
            editors: vec![],
        };
        snap.projects.push(proj.clone());
        Some(proj)
    }

    pub fn list_dir(&self, _machine_id: &str, _path: &str) -> Vec<DirEntry> {
        vec![
            DirEntry {
                name: "openidea".into(),
                path: "/home/dev/git/openidea".into(),
                is_dir: true,
                is_git_repo: true,
            },
            DirEntry {
                name: "openidea-kubernetes".into(),
                path: "/home/dev/git/openidea-kubernetes".into(),
                is_dir: true,
                is_git_repo: true,
            },
            DirEntry {
                name: "ml-eval-bench".into(),
                path: "/home/dev/git/ml-eval-bench".into(),
                is_dir: true,
                is_git_repo: true,
            },
        ]
    }

    pub fn agent_detail(&self, task_id: &str) -> Option<DemoAgentDetail> {
        self.agent_details.lock().get(task_id).cloned()
    }

    pub fn respond_permission(&self, machine_id: &str, task_id: &str, decision: &str) -> Option<DemoAgentDetail> {
        let mut details = self.agent_details.lock();
        let detail = details.get_mut(task_id)?;
        if let Some(perm) = detail.permission.as_mut() {
            perm.resolved = Some(decision.to_owned());
        }
        detail.turns.push(DemoAgentTurn {
            id: format!("resp-{}", detail.turns.len() + 1),
            role: "assistant".into(),
            text: if decision == "deny" {
                "Command denied by user. Waiting for next instruction.".into()
            } else {
                "Permission approved — ran `cargo nextest run -p ide-host -- daemon`: 12 passed, 0 failed.".into()
            },
            tool_summary: Some(format!("Decision: {decision}")),
            diff_summary: None,
        });
        let updated = detail.clone();
        drop(details);

        if let Some(snap) = self.machines.lock().get_mut(machine_id) {
            for proj in &mut snap.projects {
                for task in &mut proj.agents {
                    if task.id == task_id {
                        task.status = AgentStatus::Ready;
                    }
                }
            }
            for item in &mut snap.inbox {
                if item.task_id == task_id {
                    item.status = AgentStatus::Ready;
                    item.urgency = classify_urgency(AgentStatus::Ready);
                }
            }
            sort_inbox(&mut snap.inbox);
        }
        Some(updated)
    }

    pub fn send_agent_message(&self, task_id: &str, text: &str) -> Option<DemoAgentDetail> {
        let mut details = self.agent_details.lock();
        let detail = details.get_mut(task_id)?;
        detail.turns.push(DemoAgentTurn {
            id: format!("u-{}", detail.turns.len() + 1),
            role: "user".into(),
            text: text.to_owned(),
            tool_summary: None,
            diff_summary: None,
        });
        Some(detail.clone())
    }

    pub fn terminal_buffer(&self, id: TerminalId) -> Option<DemoTerminalBuffer> {
        self.terminals.lock().get(&id).cloned()
    }

    pub fn write_terminal(&self, id: TerminalId, data: &str) -> Option<DemoTerminalBuffer> {
        let mut guard = self.terminals.lock();
        let buf = guard.get_mut(&id)?;
        if data == "\u{3}" {
            buf.output.push_str("^C\n$ ");
        } else {
            buf.output.push_str(data);
        }
        Some(buf.clone())
    }

    pub fn editor_buffer(&self, path: &str) -> Option<DemoEditorBuffer> {
        self.editors.lock().get(path).cloned()
    }

    pub fn save_editor(&self, machine_id: &str, path: &str, text: &str) -> Option<DemoEditorBuffer> {
        let mut editors = self.editors.lock();
        let buf = editors.get_mut(path)?;
        buf.current_text = text.to_owned();
        buf.dirty = false;
        let saved = buf.clone();
        drop(editors);

        if let Some(snap) = self.machines.lock().get_mut(machine_id) {
            for proj in &mut snap.projects {
                for ed in &mut proj.editors {
                    if ed.path.0.to_string_lossy() == path {
                        ed.dirty = false;
                    }
                }
            }
        }
        Some(saved)
    }

    pub fn discovered_hosts(&self) -> Vec<DiscoveredHost> {
        vec![DiscoveredHost {
            alias: "gpu-box-01".into(),
            host: "100.84.12.44".into(),
            user: Some("dev".into()),
            port: 22,
            source: "ssh_config".into(),
        }]
    }
}
