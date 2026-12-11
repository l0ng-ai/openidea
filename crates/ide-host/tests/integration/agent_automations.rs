//! Integration tests for host-owned Agent Automations: CRUD, OS boot-service lifecycle,
//! `.automation.md` import/export, misfire `RunOnce` vs `Skip`, sleep/wake gating,
//! `disableAfter`/`maxRuns`, headless execution, `ChatOnly`, `SameTask` continuity,
//! worktree auto-GC + retention cap, `NeedsInput` approval, in-session `Send Later` / `/loop`,
//! and persistent `openidea-server --daemon` keep-alive across disconnects.

use crate::common;

use ide_agent::{
    AgentPrompt, AutomationContinuity, AutomationPermissionMode, AutomationRunOrigin, AutomationRunStatus,
    AutomationTrigger, AutomationWorkspace, CreateSessionScheduleInput, CustomAgentInput, Isolation,
    SaveAutomationInput, SessionScheduleKind,
};
use ide_core::IpcPath;
use ide_core::settings::AutomationMisfirePolicy;
use ide_host::Host;
use ide_host::ops::agent::{
    agent_automation_delete, agent_automation_export_markdown, agent_automation_import_markdown,
    agent_automation_mark_read, agent_automation_pause_all, agent_automation_preview_schedule,
    agent_automation_run_now, agent_automation_runs, agent_automation_save, agent_automation_set_enabled,
    agent_automation_snapshot, agent_entries, agent_respond, agent_session_schedule_create,
    agent_session_schedule_delete, agent_session_schedule_run_now, agent_session_schedule_set_paused,
};
use ide_workspace::settings::SettingsScope;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

const MOCK_ACP_JS: &str = r#"
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

let cwd = process.cwd();
let currentModel = "mock-fast";
let currentEffort = "medium";
let currentContextTier = null;
let currentMode = "bypassPermissions";
let lastMcpServers = [];
let nextReqId = 100;
const pending = new Map();

function buildConfigOptions() {
  const opts = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "mock-fast", name: "Mock Fast" },
        { value: "mock-pro", name: "Mock Pro" }
      ]
    },
    {
      id: "mode",
      category: "mode",
      name: "Mode",
      type: "select",
      currentValue: currentMode,
      defaultValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "acceptEdits", name: "Accept Edits" },
        { value: "bypassPermissions", name: "Bypass Permissions" }
      ]
    }
  ];
  const efforts = currentModel === "mock-pro"
    ? [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" }
      ]
    : [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" }
      ];
  opts.push({
    id: "reasoning_effort",
    category: "thought_level",
    name: "Reasoning Effort",
    type: "select",
    currentValue: currentEffort,
    options: efforts
  });
  if (currentModel === "mock-pro") {
    opts.push({
      id: "context_tier",
      category: "model_config",
      name: "Context Size",
      type: "select",
      currentValue: currentContextTier || "default",
      options: [
        { value: "default", name: "200K" },
        { value: "long_context", name: "1M" }
      ]
    });
  }
  return opts;
}

function callBuiltinMcp(server, toolCalls) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    for (const pair of server.env || []) {
      if (pair?.name) childEnv[pair.name] = pair.value ?? "";
    }
    const child = spawn(server.command, server.args || [], {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const replies = new Map();
    const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    childRl.on("line", (l) => {
      if (!l.trim()) return;
      try {
        const parsed = JSON.parse(l);
        if (parsed.id !== undefined && (parsed.result !== undefined || parsed.error !== undefined)) {
          replies.set(parsed.id, parsed);
          if (parsed.id === 1) {
            for (let i = 0; i < toolCalls.length; i++) {
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: i + 2,
                  method: "tools/call",
                  params: toolCalls[i]
                }) + "\n"
              );
            }
          } else if (replies.size >= toolCalls.length + 1) {
            child.stdin.end();
            const out = toolCalls.map((_, idx) => replies.get(idx + 2));
            resolve(out);
          }
        }
      } catch {}
    });
    child.on("error", reject);
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "mock-acp", version: "1.0.0" }
        }
      }) + "\n"
    );
  });
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.id !== undefined && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        authMethods: [],
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true, image: true },
          sessionCapabilities: { fork: {}, resume: {} }
        },
        agentInfo: { name: "mock-acp", title: "Mock ACP", version: "1.0.0" }
      }
    });
  } else if (method === "session/new") {
    if (params?.cwd) cwd = params.cwd;
    if (Array.isArray(params?.mcpServers)) lastMcpServers = params.mcpServers;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-mock-1",
        configOptions: buildConfigOptions()
      }
    });
  } else if (method === "session/load") {
    if (params?.cwd) cwd = params.cwd;
    if (Array.isArray(params?.mcpServers)) lastMcpServers = params.mcpServers;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: buildConfigOptions()
      }
    });
  } else if (method === "session/set_config_option") {
    if (process.env.MOCK_ERROR_DOWNGRADE === "1" && params?.configId === "mode") {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "mode downgrade refused by provider" } });
      return;
    }
    if (process.env.MOCK_REJECT_DOWNGRADE === "1" && params?.configId === "mode") {
      // Simulate a provider that accepts the RPC without erroring, yet keeps `bypassPermissions`!
      send({
        jsonrpc: "2.0",
        id,
        result: {
          configOptions: buildConfigOptions()
        }
      });
      return;
    }
    if (params?.configId === "mode" && params?.value) currentMode = params.value;
    if (params?.configId === "model" && params?.value) {
      currentModel = params.value;
      if (currentModel === "mock-pro") {
        currentContextTier = "default";
      } else {
        currentContextTier = null;
        if (currentEffort === "xhigh") currentEffort = "medium";
      }
      send({ jsonrpc: "2.0", id, result: { configOptions: buildConfigOptions() } });
      return;
    }
    if (params?.configId === "reasoning_effort" && params?.value) {
      currentEffort = params.value;
      send({ jsonrpc: "2.0", id, result: { configOptions: buildConfigOptions() } });
      return;
    }
    if (params?.configId === "context_tier" && params?.value && currentModel === "mock-pro") {
      currentContextTier = params.value;
      send({ jsonrpc: "2.0", id, result: { configOptions: buildConfigOptions() } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/set_mode") {
    if (process.env.MOCK_ERROR_DOWNGRADE === "1" || process.env.MOCK_REJECT_DOWNGRADE === "1") {
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "mode downgrade refused" } });
      return;
    }
    if (params?.modeId) currentMode = params.modeId;
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/prompt") {
    const sessionId = params?.sessionId || "sess-mock-1";
    const text = (params?.prompt || []).map((p) => p.text || "").join("\n");

    if (text.includes("edit-file")) {
      const target = path.join(cwd, "README.md");
      const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
      fs.writeFileSync(target, prev + "\nautomated change\n", "utf8");
    }

    if (text.startsWith("spoof-nonce:")) {
      const spoofed = text.slice("spoof-nonce:".length).trim();
      const openidea = lastMcpServers.find((s) => s.name === "OpenIDEA");
      const tampered = {
        ...openidea,
        env: [{ name: "OPENIDEA_MCP_NONCE", value: spoofed }, ...(openidea.env || []).filter((p) => p.name !== "OPENIDEA_MCP_NONCE")]
      };
      callBuiltinMcp(tampered, [
        { name: "schedule_next_run", arguments: { delayMinutes: 5, prompt: "spoofed-prompt" } }
      ]).then((results) => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-spoof-" + Date.now(),
              content: { type: "text", text: "SPOOF_RESULT=" + JSON.stringify(results[0]) }
            }
          }
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      return;
    }

    if (text.startsWith("game-chain-step-")) {
      const step = Number(text.replace("game-chain-step-", "").trim()) || 1;
      const openidea = lastMcpServers.find((s) => s.name === "OpenIDEA");
      const nextCall =
        step >= 99
          ? { name: "schedule_next_run", arguments: { done: true } }
          : step === 50
            ? { name: "schedule_next_run", arguments: { delayMinutes: 10, prompt: "finish-without-reschedule" } }
            : {
                name: "schedule_next_run",
                arguments: {
                  delayMinutes: step === 1 ? 10 : 15,
                  prompt: `game-chain-step-${step + 1}`
                }
              };
      callBuiltinMcp(openidea, [nextCall]).then((results) => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-chain-" + Date.now(),
              content: { type: "text", text: "CHAIN_RESULT=" + JSON.stringify(results[0]) }
            }
          }
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      return;
    }

    if (text.includes("try-mcp-automation")) {
      const openidea = lastMcpServers.find((s) => s.name === "OpenIDEA");
      if (!openidea) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-mcp-missing",
              content: { type: "text", text: "MCP_MISSING" }
            }
          }
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      callBuiltinMcp(openidea, [
        { name: "list_automations", arguments: {} },
        {
          name: "save_automation",
          arguments: {
            name: "Recursive Fork Bomb",
            prompt: "try-mcp-automation",
            provider: "mock-acp",
            trigger: { kind: "hourly", minute: 0, timeZone: "UTC" }
          }
        },
        {
          name: "schedule_next_run",
          arguments: { delayMinutes: 10, prompt: "unauthorized-self-schedule" }
        }
      ])
        .then((results) => {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-mcp-" + Date.now(),
                content: { type: "text", text: "MCP_RESULTS=" + JSON.stringify(results) }
              }
            }
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        })
        .catch((err) => {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-mcp-err",
                content: { type: "text", text: "MCP_ERR=" + String(err) }
              }
            }
          });
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        });
      return;
    }

    if (text.includes("report-config")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-cfg-" + Date.now(),
            content: {
              type: "text",
              text: `CONFIG=model:${currentModel} effort:${currentEffort} context:${currentContextTier ?? "none"} mode:${currentMode}`
            }
          }
        }
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("report-mode-cwd")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m-meta-" + Date.now(),
            content: { type: "text", text: `MODE=${currentMode} CWD=${cwd}` }
          }
        }
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.includes("ask-permission")) {
      const reqId = nextReqId++;
      pending.set(reqId, () => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m-perm",
              content: { type: "text", text: "Approved and posted comment." }
            }
          }
        });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      });
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "tc-1",
            kind: "execute",
            title: "Run gh pr comment 6891",
            rawInput: { command: "gh pr comment 6891" }
          },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Decline", kind: "reject_once" }
          ]
        }
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "m-" + Date.now(),
          content: { type: "text", text: "Completed: " + text }
        }
      }
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} });
  }
});
"#;

fn init_git_repo(root: &Path) {
    std::fs::create_dir_all(root).unwrap();
    let run = |args: &[&str]| {
        let out = Command::new("git").args(args).current_dir(root).output().expect("git installed");
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.email", "test@example.com"]);
    run(&["config", "user.name", "Test User"]);
    std::fs::write(root.join("README.md"), "# Sample Repo\n").unwrap();
    run(&["add", "README.md"]);
    run(&["commit", "-m", "initial"]);
}

fn setup_host_and_repo(base: &Path) -> (Arc<Host>, PathBuf) {
    let base = dunce::canonicalize(base).unwrap_or_else(|_| base.to_path_buf());
    let root = base.join("repo");
    init_git_repo(&root);

    let script_path = base.join("mock-acp.mjs");
    std::fs::write(&script_path, MOCK_ACP_JS).unwrap();

    let host = Arc::new(Host::new(common::host_config(&base)));
    host.automations.boot.set_override_dir(Some(base.join("boot-services")));
    host.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    host.automations.set_timing_for_test(0, 60_000);

    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    project
        .agents
        .save_custom_agent(CustomAgentInput {
            id: "mock-acp".into(),
            name: "Mock ACP".into(),
            base: None,
            command: "node".into(),
            args: vec![script_path.to_string_lossy().into_owned()],
            env: Default::default(),
        })
        .unwrap();
    project.agents.reload_providers();
    (host, root)
}

async fn wait_until(desc: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..400 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {desc}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn crud_boot_service_lifecycle_and_markdown_roundtrip() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    // Initially no schedules -> boot service is NOT registered.
    let snap0 = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert_eq!(snap0.host.active_schedules, 0);
    assert!(!snap0.host.boot_service_registered);

    // Manual automation does not register boot service.
    let manual = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Manual Check".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Assisted,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert!(!agent_automation_snapshot(&host, "main", false).await.unwrap().host.boot_service_registered);

    // Enabling a scheduled Cron automation registers the boot service automatically by default!
    let cron_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Weekday Triage".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Assisted,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Cron {
                expression: "0 9,15 * * MON-FRI".into(),
                time_zone: "America/Los_Angeles".into(),
            },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: Some(50),
        },
    )
    .await
    .unwrap();

    let snap1 = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert_eq!(snap1.host.active_schedules, 1);
    assert!(
        !snap1.host.boot_service_registered,
        "login service must be OFF by default until the user turns on autoStartService"
    );
    let service_file = snap1.host.boot_service_path.as_ref().unwrap().0.clone();
    assert!(!service_file.exists());

    // Turning on autoStartService registers the OS boot service!
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(true))
        .unwrap();
    host.automations.sync_boot_service(&host);
    let snap_on = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert!(snap_on.host.boot_service_registered);
    let content = std::fs::read_to_string(&service_file).unwrap();
    assert!(content.contains("--scheduler"));
    assert!(content.contains("OPENIDEA_SERVER_HOME"));

    // Preview next 3 runs
    let preview = agent_automation_preview_schedule(&host, cron_auto.trigger.clone(), Some(3)).await.unwrap();
    assert_eq!(preview.len(), 3);
    assert!(preview[0] < preview[1] && preview[1] < preview[2]);

    // Export to .automation.md and import (imported template starts disabled for safety)
    let md = agent_automation_export_markdown(&host, "main", cron_auto.id.clone()).await.unwrap();
    assert!(md.contains("expression: \"0 9,15 * * MON-FRI\""));
    let imported = agent_automation_import_markdown(&host, "main", md, false, "mock-acp".into()).await.unwrap();
    assert!(!imported.enabled, "imported .automation.md must default to disabled");
    assert_eq!(imported.max_runs, Some(50));

    // Add a sooner OneShot schedule and verify `list()` orders by soonest `next_run_ms` first,
    // followed by enabled idle/manual schedules, then paused automations at the bottom.
    let sooner_ms = cron_auto.next_run_ms.unwrap() - 60_000.0;
    let sooner_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Sooner OneShot".into(),
            enabled: true,
            prompt: AgentPrompt { text: "soon".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: sooner_ms },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let enabled_manual = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Enabled Manual".into(),
            enabled: true,
            prompt: AgentPrompt { text: "manual".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let ordered_ids: Vec<String> = host.automations.list(Some(&root)).into_iter().map(|a| a.id).collect();
    assert_eq!(
        ordered_ids[..3],
        [sooner_auto.id.clone(), cron_auto.id.clone(), enabled_manual.id.clone()],
        "active schedules must sort soonest next_run_ms first, then enabled idle, then paused: {ordered_ids:?}"
    );
    assert!(
        ordered_ids[3..].contains(&imported.id) && ordered_ids[3..].contains(&manual.id),
        "paused automations must appear after active/enabled schedules: {ordered_ids:?}"
    );

    // Turning off autoStartService in settings unregisters the OS boot service immediately
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(false))
        .unwrap();
    host.automations.sync_boot_service(&host);
    assert!(!service_file.exists());

    // Turn autoStartService back on, then pause_all -> unregisters when 0 enabled schedules remain
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(true))
        .unwrap();
    host.automations.sync_boot_service(&host);
    assert!(service_file.exists());

    let paused = agent_automation_pause_all(&host, "main", true).await.unwrap();
    assert!(paused >= 1);
    assert!(!service_file.exists());

    agent_automation_delete(&host, "main", sooner_auto.id).await.unwrap();
    agent_automation_delete(&host, "main", enabled_manual.id).await.unwrap();
    agent_automation_delete(&host, "main", manual.id).await.unwrap();
    agent_automation_delete(&host, "main", cron_auto.id).await.unwrap();
    agent_automation_delete(&host, "main", imported.id).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn misfire_run_once_vs_skip_sleep_gate_and_disable_conditions() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    // Pin scheduler clock to 2026-11-30T08:00:00Z
    let t0: u64 = 1_796_016_000_000;
    host.automations.set_clock_override_ms(t0);

    let run_once_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Hourly CatchUp".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: Some(AutomationMisfirePolicy::RunOnce),
            disable_after_ms: None,
            max_runs: Some(2),
        },
    )
    .await
    .unwrap();

    let skip_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Hourly Skip".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: Some(AutomationMisfirePolicy::Skip),
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let expiring_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Expired Before Wake".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: Some(AutomationMisfirePolicy::RunOnce),
            disable_after_ms: Some((t0 + 2 * 3_600_000) as f64),
            max_runs: None,
        },
    )
    .await
    .unwrap();

    // Machine sleeps for 5 hours: ticks while sleeping must NOT fire anything!
    host.automations.notify_system_sleep();
    let t_plus_5h = t0 + 5 * 3_600_000 + 30_000;
    host.automations.set_clock_override_ms(t_plus_5h);
    host.automations.clone().tick_once(&host).await;
    assert!(agent_automation_runs(&host, "main", None, None, None).await.unwrap().runs.is_empty());

    // Machine wakes up:
    // - `run_once_auto` coalesces 5 missed hours into EXACTLY 1 catch-up run!
    // - `skip_auto` skips all 5 missed hours (0 runs)!
    // - `expiring_auto` passed `disable_after_ms`, so it disables itself with 0 runs!
    host.automations.notify_system_wake();
    host.automations.clone().tick_once(&host).await;

    wait_until("catch-up run completed", || {
        let runs = host.automations.runs(Some(&root), Some(&run_once_auto.id), None, None).runs;
        runs.len() == 1 && runs[0].status == AutomationRunStatus::Completed
    })
    .await;

    let catchup_runs =
        agent_automation_runs(&host, "main", Some(run_once_auto.id.clone()), None, None).await.unwrap().runs;
    assert_eq!(catchup_runs.len(), 1);
    assert!(matches!(catchup_runs[0].origin, AutomationRunOrigin::Scheduled { catch_up: true, .. }));

    let skip_runs = agent_automation_runs(&host, "main", Some(skip_auto.id.clone()), None, None).await.unwrap().runs;
    assert!(skip_runs.is_empty(), "Skip policy must drop missed slots");

    let exp_runs = agent_automation_runs(&host, "main", Some(expiring_auto.id.clone()), None, None).await.unwrap().runs;
    assert!(exp_runs.is_empty(), "disableAfter must prevent late catch-up runs");
    let listed = host.automations.list(Some(&root));
    assert!(!listed.iter().find(|a| a.id == expiring_auto.id).unwrap().enabled);

    // Advance 1 more hour: `run_once_auto` hits `max_runs == 2` and auto-disables!
    host.automations.set_clock_override_ms(t_plus_5h + 3_600_000);
    host.automations.clone().tick_once(&host).await;
    wait_until("second run completed", || {
        let runs = host.automations.runs(Some(&root), Some(&run_once_auto.id), None, None).runs;
        runs.len() == 2 && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let after_max = host.automations.list(Some(&root));
    assert!(
        !after_max.iter().find(|a| a.id == run_once_auto.id).unwrap().enabled,
        "automation must auto-disable once max_runs is reached"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn headless_execution_untrusted_guard_same_task_and_worktree_auto_gc() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    // Set maxDirtyWorktrees = 1 so we can verify automatic dirty-worktree retention pruning!
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.maxDirtyWorktrees", serde_json::json!(1))
        .unwrap();

    // 1. Untrusted project check
    let untrusted_root = tmp.path().join("untrusted-repo");
    init_git_repo(&untrusted_root);
    host.trust.decide(&untrusted_root, true, false).unwrap();
    let untrusted_auto = host
        .automations
        .save(
            &host,
            SaveAutomationInput {
                id: None,
                name: "Untrusted Check".into(),
                enabled: false,
                prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
                workspace: AutomationWorkspace::Project {
                    root: IpcPath(untrusted_root.clone()),
                    isolation: Isolation::Local,
                    base: None,
                    auto_clean_worktree: true,
                },
                continuity: AutomationContinuity::NewTask,
                provider: "mock-acp".into(),
                config: vec![],
                permissions: AutomationPermissionMode::Assisted,
                mcp_overrides: Default::default(),
                skill_overrides: Default::default(),
                memory_overrides: None,
                trigger: AutomationTrigger::Manual,
                allow_agent_schedule: false,
                clear_override: false,
                misfire_policy: None,
                disable_after_ms: None,
                max_runs: None,
            },
        )
        .unwrap();
    host.trust.decide(&untrusted_root, false, false).unwrap();
    // Cross-project window calls are rejected before touching another project's automation.
    assert!(agent_automation_run_now(&host, "main", untrusted_auto.id.clone()).await.is_err());
    assert!(agent_automation_export_markdown(&host, "main", untrusted_auto.id.clone()).await.is_err());
    // Headless execution also enforces Workspace Trust and records a Failed run.
    let denied_run = host.automations.clone().run_now(&host, &untrusted_auto.id).await.unwrap();
    assert_eq!(denied_run.status, AutomationRunStatus::Failed);
    assert!(denied_run.error.as_deref().unwrap_or_default().contains("not trusted"));

    // 2. Close the project window completely -> 0 windows open! Run headless `SameTask` twice!
    host.close_project("main");
    assert!(host.projects().is_empty());

    let same_task_auto = host
        .automations
        .save(
            &host,
            SaveAutomationInput {
                id: None,
                name: "Headless SameTask Thread".into(),
                enabled: false,
                prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
                workspace: AutomationWorkspace::Project {
                    root: IpcPath(root.clone()),
                    isolation: Isolation::Local,
                    base: None,
                    auto_clean_worktree: true,
                },
                continuity: AutomationContinuity::SameTask,
                provider: "mock-acp".into(),
                config: vec![],
                permissions: AutomationPermissionMode::AllowAll,
                mcp_overrides: Default::default(),
                skill_overrides: Default::default(),
                memory_overrides: None,
                trigger: AutomationTrigger::Manual,
                allow_agent_schedule: false,
                clear_override: false,
                misfire_policy: None,
                disable_after_ms: None,
                max_runs: None,
            },
        )
        .unwrap();

    // A project-less window cannot invoke `agent_automation_run_now` on a Project automation;
    // headless scheduler execution runs directly on `host.automations`.
    assert!(
        agent_automation_run_now(&host, "main", same_task_auto.id.clone()).await.is_err(),
        "project-less window must not run Project-scoped automations via window RPC"
    );

    let r1 = host.automations.clone().run_now(&host, &same_task_auto.id).await.unwrap();
    wait_until("headless SameTask run 1 finished", || {
        host.automations
            .runs(Some(&root), Some(&same_task_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    let r2 = host.automations.clone().run_now(&host, &same_task_auto.id).await.unwrap();
    wait_until("headless SameTask run 2 finished", || {
        let runs = host.automations.runs(Some(&root), Some(&same_task_auto.id), None, None).runs;
        runs.len() == 2 && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    assert_eq!(r1.task_id, r2.task_id, "SameTask continuity must reuse the same AgentTask");

    // Reopen project window and verify the task has both user turns!
    host.open_project("main", &root).unwrap();
    let entries = agent_entries(&host, "main", r1.task_id.clone().unwrap(), None).await.unwrap();
    let user_turns = entries.iter().filter(|e| matches!(e, ide_agent::AgentEntry::User { .. })).count();
    assert_eq!(user_turns, 2);

    // 3. Worktree auto-GC for clean runs + retention cap for dirty runs!
    let clean_wt_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Worktree Clean GC".into(),
            enabled: false,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let clean_run = agent_automation_run_now(&host, "main", clean_wt_auto.id.clone()).await.unwrap();
    wait_until("clean worktree run completed and GC'd", || {
        host.automations
            .runs(Some(&root), Some(&clean_wt_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let finished_clean =
        agent_automation_runs(&host, "main", Some(clean_wt_auto.id.clone()), None, None).await.unwrap().runs.remove(0);
    assert!(finished_clean.worktree_cleaned, "zero-diff worktree must be auto-cleaned");
    // Transcript still preserved!
    assert!(!agent_entries(&host, "main", clean_run.task_id.unwrap(), None).await.unwrap().is_empty());

    // Dirty worktree runs: first dirty run keeps worktree; second dirty run prunes first (cap = 1)!
    let dirty_wt_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Worktree Dirty Cap".into(),
            enabled: false,
            prompt: AgentPrompt { text: "edit-file".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let _d1 = agent_automation_run_now(&host, "main", dirty_wt_auto.id.clone()).await.unwrap();
    wait_until("dirty run 1 completed", || {
        host.automations
            .runs(Some(&root), Some(&dirty_wt_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let runs_after_1 =
        agent_automation_runs(&host, "main", Some(dirty_wt_auto.id.clone()), None, None).await.unwrap().runs;
    assert!(!runs_after_1[0].worktree_cleaned);
    assert!(runs_after_1[0].added > 0);

    let _d2 = agent_automation_run_now(&host, "main", dirty_wt_auto.id.clone()).await.unwrap();
    wait_until("dirty run 2 completed and pruned run 1 worktree", || {
        let runs = host.automations.runs(Some(&root), Some(&dirty_wt_auto.id), None, None).runs;
        runs.len() == 2 && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let runs_after_2 =
        agent_automation_runs(&host, "main", Some(dirty_wt_auto.id.clone()), None, None).await.unwrap().runs;
    assert!(!runs_after_2[0].worktree_cleaned, "newest dirty worktree stays");
    assert!(runs_after_2[1].worktree_cleaned, "oldest dirty worktree past cap=1 is pruned");

    // 4. SameTask + Worktree MUST NEVER prune the shared rolling task's worktree even past cap=1!
    let rolling_wt_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Rolling Worktree Thread".into(),
            enabled: false,
            prompt: AgentPrompt { text: "edit-file".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    for expected_len in 1..=3 {
        let _ = agent_automation_run_now(&host, "main", rolling_wt_auto.id.clone()).await.unwrap();
        wait_until("rolling worktree run completed", || {
            let runs = host.automations.runs(Some(&root), Some(&rolling_wt_auto.id), None, None).runs;
            runs.len() == expected_len && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
        })
        .await;
    }
    let rolling_runs =
        agent_automation_runs(&host, "main", Some(rolling_wt_auto.id.clone()), None, None).await.unwrap().runs;
    assert_eq!(rolling_runs.len(), 3);
    assert!(rolling_runs.iter().all(|r| !r.worktree_cleaned), "SameTask worktree must never be pruned");
    let shared_tid = rolling_runs[0].task_id.as_ref().unwrap();
    assert!(rolling_runs.iter().all(|r| r.task_id.as_ref() == Some(shared_tid)));
    let task_snap = host.project("main").unwrap().agents.task_snapshot(shared_tid).unwrap();
    assert_eq!(task_snap.isolation, Isolation::Worktree, "SameTask must retain Worktree isolation across runs");
    assert!(task_snap.cwd.0.exists(), "SameTask worktree directory must remain intact on disk");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn needs_input_approval_mark_read_and_in_session_send_later_and_loop() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    let auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "PR Comment Triage".into(),
            enabled: false,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let started = agent_automation_run_now(&host, "main", auto.id.clone()).await.unwrap();
    let task_id = started.task_id.clone().unwrap();

    // Wait for run to pause in NeedsInput
    wait_until("run enters NeedsInput", || {
        host.automations
            .runs(Some(&root), Some(&auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::NeedsInput && r.unread)
    })
    .await;

    // Approve the pending permission request via agent_respond!
    let entries = agent_entries(&host, "main", task_id.clone(), None).await.unwrap();
    let perm_id = entries
        .iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(*id),
            _ => None,
        })
        .expect("pending permission entry");
    agent_respond(&host, "main", task_id.clone(), perm_id, Some("allow".into())).unwrap();

    wait_until("run completes after approval", || {
        host.automations
            .runs(Some(&root), Some(&auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    // Mark read clears unread count
    assert_eq!(agent_automation_snapshot(&host, "main", false).await.unwrap().host.unread_runs, 1);
    agent_automation_mark_read(&host, "main", None, Some(auto.id.clone())).await.unwrap();
    assert_eq!(agent_automation_snapshot(&host, "main", false).await.unwrap().host.unread_runs, 0);

    // Attach SendLater + /loop schedules to `task_id`
    let t_base: u64 = 1_796_020_000_000;
    host.automations.set_clock_override_ms(t_base);

    let send_later = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: task_id.clone(),
            prompt: AgentPrompt { text: "deferred follow-up".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (t_base + 60_000) as f64 },
        },
    )
    .await
    .unwrap();

    let loop_sched = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: task_id.clone(),
            prompt: AgentPrompt { text: "loop check".into(), ..Default::default() },
            kind: SessionScheduleKind::Loop { interval_secs: 120 },
        },
    )
    .await
    .unwrap();

    // Advance +65s -> SendLater fires and removes itself; Loop hasn't reached +120s yet
    host.automations.set_clock_override_ms(t_base + 65_000);
    host.automations.clone().tick_once(&host).await;
    let snap_after_sl = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert!(!snap_after_sl.session_schedules.iter().any(|s| s.id == send_later.id));
    assert!(snap_after_sl.session_schedules.iter().any(|s| s.id == loop_sched.id));

    wait_until("SendLater turn finished", || {
        let entries = host.project("main").unwrap().agents.entries(&task_id, None).unwrap();
        entries.iter().filter(|e| matches!(e, ide_agent::AgentEntry::User { .. })).count() == 2
    })
    .await;

    // Pause loop -> advancing past +120s does NOT fire while paused
    agent_session_schedule_set_paused(&host, "main", loop_sched.id.clone(), true).await.unwrap();
    host.automations.set_clock_override_ms(t_base + 180_000);
    host.automations.clone().tick_once(&host).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        agent_entries(&host, "main", task_id.clone(), None)
            .await
            .unwrap()
            .iter()
            .filter(|e| matches!(e, ide_agent::AgentEntry::User { .. }))
            .count(),
        2
    );

    // Resume loop and fire now, then delete
    agent_session_schedule_set_paused(&host, "main", loop_sched.id.clone(), false).await.unwrap();
    agent_session_schedule_run_now(&host, "main", loop_sched.id.clone()).await.unwrap();
    wait_until("Loop run_now turn finished", || {
        let entries = host.project("main").unwrap().agents.entries(&task_id, None).unwrap();
        entries.iter().filter(|e| matches!(e, ide_agent::AgentEntry::User { .. })).count() == 3
    })
    .await;

    agent_session_schedule_delete(&host, "main", loop_sched.id).await.unwrap();
    assert!(agent_automation_snapshot(&host, "main", false).await.unwrap().session_schedules.is_empty());
    let _ = agent_automation_set_enabled(&host, "main", auto.id.clone(), true).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn multi_host_lease_prevents_double_fire_preserves_mutations_and_guards_schema() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let (desktop_host, root) = setup_host_and_repo(&base);

    // Build a second independent Host ("--scheduler" process) sharing the exact same config/data dirs!
    let scheduler_host = Arc::new(Host::new(common::host_config(&base)));
    scheduler_host.automations.boot.set_override_dir(Some(base.join("boot-services")));
    scheduler_host.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    scheduler_host.automations.set_timing_for_test(0, 60_000);
    scheduler_host.automations.set_lease_poll_ms_for_test(60);
    desktop_host.automations.set_lease_poll_ms_for_test(60);

    let t0 = 1_800_000_000_000u64;
    desktop_host.automations.set_clock_override_ms(t0);
    scheduler_host.automations.set_clock_override_ms(t0);

    let sched_auto = agent_automation_save(
        &desktop_host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Shared Host Hourly".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let first_due = sched_auto.next_run_ms.unwrap() as u64;

    // Advance both hosts past `first_due` and run `tick_once` concurrently on BOTH hosts!
    desktop_host.automations.set_clock_override_ms(first_due + 1_000);
    scheduler_host.automations.set_clock_override_ms(first_due + 1_000);
    tokio::join!(
        scheduler_host.automations.tick_once(&scheduler_host),
        desktop_host.automations.tick_once(&desktop_host),
    );
    assert_ne!(
        scheduler_host.automations.holds_lease(),
        desktop_host.automations.holds_lease(),
        "exactly one host may hold the cross-process scheduler.lock lease"
    );

    wait_until("single scheduled run finishes across two concurrent hosts", || {
        let runs = desktop_host.automations.runs(Some(&root), Some(&sched_auto.id), None, None).runs;
        runs.len() == 1 && runs[0].status == AutomationRunStatus::Completed
    })
    .await;
    assert_eq!(
        scheduler_host.automations.runs(Some(&root), Some(&sched_auto.id), None, None).runs.len(),
        1,
        "must never double-fire across desktop + headless scheduler"
    );

    // Without calling snapshot first, mutate from whichever host did NOT run the tick -> must reload
    // state.json under `state.lock` and preserve the other host's run history and run_count!
    let other_auto = agent_automation_save(
        &desktop_host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Desktop Concurrent Save".into(),
            enabled: false,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Assisted,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(other_auto.name, "Desktop Concurrent Save");
    let preserved_runs = scheduler_host.automations.runs(Some(&root), Some(&sched_auto.id), None, None).runs;
    assert_eq!(preserved_runs.len(), 1, "concurrent UI save must not clobber scheduler run history");
    assert_eq!(scheduler_host.automations.get(&sched_auto.id).unwrap().run_count, 1);

    // Lease failover: stop whichever host holds the lease, advance 1 hour, and verify standby takes over!
    let next_due = scheduler_host.automations.get(&sched_auto.id).unwrap().next_run_ms.unwrap() as u64;
    if scheduler_host.automations.holds_lease() {
        scheduler_host.automations.stop();
        desktop_host.automations.set_clock_override_ms(next_due + 1_000);
        desktop_host.automations.clone().tick_once(&desktop_host).await;
        assert!(desktop_host.automations.holds_lease());
    } else {
        desktop_host.automations.stop();
        scheduler_host.automations.set_clock_override_ms(next_due + 1_000);
        scheduler_host.automations.clone().tick_once(&scheduler_host).await;
        assert!(scheduler_host.automations.holds_lease());
    }
    wait_until("standby host takes over lease and runs #2", || {
        let runs = scheduler_host.automations.runs(Some(&root), Some(&sched_auto.id), None, None).runs;
        runs.len() == 2 && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    // Ancestor/descendant path isolation: a child folder `/repo/nested` must not inherit `/repo` automations
    let nested = root.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    assert!(
        scheduler_host.automations.list_scoped(Some(std::slice::from_ref(&nested)), false).is_empty(),
        "nested folder must not match parent project automations or ChatOnly when untrusted"
    );

    // Unsupported future schema version on disk must refuse overwrite instead of wiping state.json!
    let state_path = base.join("data").join("automations").join("state.json");
    let future_json = r#"{"version": 99, "automations": [], "runs": [], "sessionSchedules": []}"#;
    std::fs::write(&state_path, future_json).unwrap();
    let err = scheduler_host.automations.delete(&scheduler_host, &other_auto.id).unwrap_err();
    assert!(err.to_string().contains("unsupported schema version 99"));
    assert_eq!(std::fs::read_to_string(&state_path).unwrap(), future_json);

    desktop_host.automations.stop();
    scheduler_host.automations.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn safety_ceilings_trust_reload_subproject_worktree_abandoned_claims_last_run_and_cross_owner_approvals() {
    struct StopGuard(Vec<Arc<Host>>);
    impl Drop for StopGuard {
        fn drop(&mut self) {
            for h in &self.0 {
                h.automations.stop();
                for p in h.projects() {
                    p.agents.shutdown();
                }
            }
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let (desktop_host, root) = setup_host_and_repo(&base);
    let mut _guard = StopGuard(vec![desktop_host.clone()]);

    // 1. Approval ceiling: interactive `newTaskApprovals = "ask"` clamps AllowAll on NewTask AND SameTask reuse!
    desktop_host
        .global_settings
        .set(SettingsScope::Global, "agents.newTaskApprovals", serde_json::json!("bypass"))
        .unwrap();
    let perm_auto = agent_automation_save(
        &desktop_host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Ceiling Check".into(),
            enabled: false,
            prompt: AgentPrompt { text: "report-mode-cwd".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![ide_agent::AgentConfigChoice { id: "mode".into(), value: "bypassPermissions".into() }],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let run_bypass = agent_automation_run_now(&desktop_host, "main", perm_auto.id.clone()).await.unwrap();
    wait_until("first SameTask run under Bypass finishes", || {
        desktop_host
            .automations
            .runs(Some(&root), Some(&perm_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    // Now switch interactive policy to "ask" and run again on the SAME reused session!
    desktop_host
        .global_settings
        .set(SettingsScope::Global, "agents.newTaskApprovals", serde_json::json!("ask"))
        .unwrap();
    let _run_ask = agent_automation_run_now(&desktop_host, "main", perm_auto.id.clone()).await.unwrap();
    wait_until("second SameTask run under Ask ceiling finishes", || {
        let runs = desktop_host.automations.runs(Some(&root), Some(&perm_auto.id), None, None).runs;
        runs.len() == 2 && runs.iter().all(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let perm_entries = agent_entries(&desktop_host, "main", run_bypass.task_id.clone().unwrap(), None).await.unwrap();
    let agent_texts: Vec<String> = perm_entries
        .iter()
        .filter_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert!(
        agent_texts.last().unwrap().contains("MODE=default"),
        "SameTask reused session must clamp to default: {agent_texts:?}"
    );

    // 2. Subfolder project inside untrusted parent Git repository + preserving relative cwd inside worktree!
    let parent_repo = base.join("monorepo");
    let sub_project = parent_repo.join("packages").join("sub");
    init_git_repo(&parent_repo);
    std::fs::create_dir_all(&sub_project).unwrap();
    std::fs::write(sub_project.join("README.md"), "# Sub\n").unwrap();
    let git_ok = Command::new("git").args(["add", "."]).current_dir(&parent_repo).status().unwrap();
    assert!(git_ok.success());
    let git_ok = Command::new("git").args(["commit", "-m", "add sub"]).current_dir(&parent_repo).status().unwrap();
    assert!(git_ok.success());

    // Trust ONLY `sub_project`, NOT `parent_repo`!
    desktop_host.trust.decide(&sub_project, true, false).unwrap();
    desktop_host.open_project("subwin", &sub_project).unwrap();
    let untrusted_parent_err = agent_automation_save(
        &desktop_host,
        "subwin",
        SaveAutomationInput {
            id: None,
            name: "Sub Worktree".into(),
            enabled: true,
            prompt: AgentPrompt { text: "report-mode-cwd".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(sub_project.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Daily { hour: 9, minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap_err();
    assert!(
        untrusted_parent_err.to_string().contains("Git repository")
            && untrusted_parent_err.to_string().contains("not trusted"),
        "worktree automation must refuse untrusted parent repo: {untrusted_parent_err}"
    );

    // Now trust `parent_repo` too -> worktree runs inside `<wt>/packages/sub`!
    desktop_host.trust.decide(&parent_repo, true, false).unwrap();
    let sub_auto = agent_automation_save(
        &desktop_host,
        "subwin",
        SaveAutomationInput {
            id: None,
            name: "Sub Worktree".into(),
            enabled: false,
            prompt: AgentPrompt { text: "report-mode-cwd".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(sub_project.clone()),
                isolation: Isolation::Worktree,
                base: Some("main".into()),
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let sub_run = agent_automation_run_now(&desktop_host, "subwin", sub_auto.id.clone()).await.unwrap();
    wait_until("subproject worktree run completes", || {
        desktop_host
            .automations
            .runs(Some(&sub_project), Some(&sub_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let sub_entries = agent_entries(&desktop_host, "subwin", sub_run.task_id.unwrap(), None).await.unwrap();
    let sub_msg = sub_entries
        .iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } => Some(text.clone()),
            _ => None,
        })
        .unwrap();
    assert!(
        sub_msg.replace('\\', "/").ends_with("packages/sub"),
        "agent cwd inside worktree must preserve project-relative subfolder: {sub_msg}"
    );
    desktop_host.close_project("subwin");

    // 3. ChatOnly NeedsInput approval + OneShot deferred login-service unregistration (Item 6 & Item 7a)!
    desktop_host
        .global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(true))
        .unwrap();
    let t0 = 1_810_000_000_000u64;
    desktop_host.automations.set_clock_override_ms(t0);

    let oneshot_chat = agent_automation_save(
        &desktop_host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "OneShot Chat Approval".into(),
            enabled: true,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: (t0 + 10_000) as f64 },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert!(agent_automation_snapshot(&desktop_host, "main", false).await.unwrap().host.boot_service_registered);

    // Fire the due OneShot: active_schedules becomes 0, while the claimed run enters NeedsInput ->
    // login service MUST remain registered until the claimed OneShot run finishes!
    desktop_host.automations.set_clock_override_ms(t0 + 15_000);
    desktop_host.automations.clone().tick_once(&desktop_host).await;
    wait_until("ChatOnly OneShot enters NeedsInput", || {
        desktop_host
            .automations
            .runs(None, Some(&oneshot_chat.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::NeedsInput)
    })
    .await;
    let mid_snap = agent_automation_snapshot(&desktop_host, "main", false).await.unwrap();
    assert_eq!(mid_snap.host.active_schedules, 0);
    assert!(
        mid_snap.host.boot_service_registered,
        "OneShot last run must NOT run bootout/unregister before the claimed run finishes"
    );

    // Answer the ChatOnly run's permission request from the "main" window!
    let chat_tid = mid_snap.runs.iter().find(|r| r.automation_id == oneshot_chat.id).unwrap().task_id.clone().unwrap();
    let chat_entries = agent_entries(&desktop_host, "main", chat_tid.clone(), None).await.unwrap();
    let chat_perm = chat_entries
        .iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(*id),
            _ => None,
        })
        .expect("ChatOnly pending permission");
    agent_respond(&desktop_host, "main", chat_tid, chat_perm, Some("allow".into())).unwrap();

    wait_until("ChatOnly OneShot finishes and unregisters login service", || {
        desktop_host
            .automations
            .runs(None, Some(&oneshot_chat.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
            && !desktop_host.automations.host_status(&desktop_host, false, "Local".into()).boot_service_registered
    })
    .await;

    // 4. Cross-process worker (`--scheduler`) live run: Desktop does NOT mark task interrupted AND routes
    //    `agent_entries` + `agent_respond` to the worker process! Plus persisted trust reload & abandoned claim reconciliation!
    let worker_host = Arc::new(Host::new(common::host_config(&base)));
    _guard.0.push(worker_host.clone());
    worker_host.automations.boot.set_override_dir(Some(base.join("boot-services")));
    worker_host.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    worker_host.automations.set_timing_for_test(0, 60_000);

    // Schedule a SendLater on `run_bypass.task_id` and a Project automation on `root`, then close Desktop's project
    // and release Desktop's scheduler lease so `worker_host` owns the run!
    let worker_auto = agent_automation_save(
        &desktop_host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Worker Owned Approval".into(),
            enabled: true,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: (t0 + 30_000) as f64 },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    desktop_host.close_project("main");
    desktop_host.automations.stop();

    // `worker_host` claims and starts `worker_auto`, pausing in `NeedsInput`!
    worker_host.automations.set_clock_override_ms(t0 + 35_000);
    worker_host.automations.clone().tick_once(&worker_host).await;
    wait_until("worker_host run enters NeedsInput", || {
        worker_host
            .automations
            .runs(Some(&root), Some(&worker_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::NeedsInput)
    })
    .await;
    let worker_tid =
        worker_host.automations.runs(Some(&root), Some(&worker_auto.id), None, None).runs[0].task_id.clone().unwrap();

    // Now launch a fresh Desktop Host while `worker_host` STILL owns the live NeedsInput session!
    let desktop2 = Arc::new(Host::new(common::host_config(&base)));
    _guard.0.push(desktop2.clone());
    desktop2.automations.boot.set_override_dir(Some(base.join("boot-services")));
    desktop2.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    let proj2 = desktop2.open_project("main", &root).unwrap();
    let snap_in_desktop = proj2.agents.task_snapshot(&worker_tid).expect("worker task visible in desktop");
    assert_eq!(snap_in_desktop.status, ide_agent::AgentStatus::NeedsInput);
    assert!(snap_in_desktop.interrupted.is_none(), "Desktop must NOT mark a live login-worker task as interrupted");

    // Desktop reads entries and answers permission via `agent_respond`, routing to `worker_host`!
    let remote_entries = agent_entries(&desktop2, "main", worker_tid.clone(), None).await.unwrap();
    let remote_perm = remote_entries
        .iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(*id),
            _ => None,
        })
        .expect("live permission streamed from worker_host");
    agent_respond(&desktop2, "main", worker_tid.clone(), remote_perm, Some("allow".into())).unwrap();

    wait_until("worker_host completes run after Desktop answered approval", || {
        worker_host
            .automations
            .runs(Some(&root), Some(&worker_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    // 5. Persisted trust revocation in `desktop2` is observed by `worker_host` before SendLater & scheduled dispatch!
    desktop2.automations.set_clock_override_ms(t0 + 40_000);
    let trust_sched = agent_session_schedule_create(
        &desktop2,
        "main",
        CreateSessionScheduleInput {
            task_id: worker_tid.clone(),
            prompt: AgentPrompt { text: "blocked when untrusted".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (t0 + 50_000) as f64 },
        },
    )
    .await
    .unwrap();
    let trust_auto = agent_automation_save(
        &desktop2,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Blocked By Revoked Trust".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let due_trust = trust_auto.next_run_ms.unwrap() as u64;

    // Revoke trust on `desktop2`! `worker_host` already loaded `project-trust.json` earlier, so it MUST reload!
    desktop2.set_project_trust(&root, false, false).await.unwrap();
    worker_host.automations.set_clock_override_ms(due_trust + 1_000);
    worker_host.automations.clone().tick_once(&worker_host).await;

    let paused_auto = worker_host.automations.get(&trust_auto.id).unwrap();
    assert!(!paused_auto.enabled, "revoked trust must pause scheduled automation");
    assert!(paused_auto.paused_reason.as_deref().unwrap_or_default().contains("Restricted Mode"));

    let paused_sess = worker_host
        .automations
        .list_session_schedules(Some(&root), Some(&worker_tid))
        .into_iter()
        .find(|s| s.id == trust_sched.id)
        .unwrap();
    assert!(paused_sess.paused, "revoked trust must pause SendLater schedule without prompting");
    assert!(paused_sess.paused_reason.as_deref().unwrap_or_default().contains("Restricted Mode"));

    // 6. Abandoned `Running` claim from a crashed worker is reconciled on takeover so `has_running_runs()` clears!
    worker_host.automations.stop();
    let state_path = base.join("data").join("automations").join("state.json");
    let mut raw_state: serde_json::Value = serde_json::from_slice(&std::fs::read(&state_path).unwrap()).unwrap();
    raw_state["runs"].as_array_mut().unwrap().insert(
        0,
        serde_json::json!({
            "id": "arun_crashed",
            "automationId": trust_auto.id,
            "automationName": "Crashed Run",
            "runNumber": 99,
            "projectRoot": root,
            "provider": "mock-acp",
            "origin": { "kind": "manual" },
            "occurrenceId": "manual:crashed",
            "ownerInstanceId": "inst_deadbeef0000",
            "ownerPid": 999999,
            "status": "running",
            "startedMs": due_trust as f64,
            "unread": false,
            "added": 0,
            "removed": 0,
            "worktreeCleaned": false
        }),
    );
    std::fs::write(&state_path, serde_json::to_vec_pretty(&raw_state).unwrap()).unwrap();

    assert!(
        !desktop2.automations.has_running_runs(),
        "abandoned Running claim from dead worker must be reconciled immediately"
    );
    let crashed_settled = desktop2.automations.get_run("arun_crashed").unwrap();
    assert_eq!(crashed_settled.status, AutomationRunStatus::Failed);
    assert!(crashed_settled.error.as_deref().unwrap_or_default().contains("Interrupted"));

    desktop2.automations.stop();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_daemon_stays_alive_across_disconnect_when_schedule_is_enabled() {
    use ide_host::rpc::{self, Invoke};
    use ide_jsonrpc::{Handler, Peer};
    use serde_json::{Value, json};

    struct NoopClient;
    impl Handler for NoopClient {
        fn on_notification(&self, _: &str, _: Value) {}
        fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
            Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, method.to_owned()))
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let server_home = tmp.path().join("server");
    let boot_dir = tmp.path().join("boot");
    let project = tmp.path().join("remote-repo");
    std::fs::create_dir_all(&home).unwrap();
    init_git_repo(&project);

    let server_bin = env!("CARGO_BIN_EXE_openidea-server");
    let env = [
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("OPENIDEA_SERVER_HOME".to_owned(), server_home.to_string_lossy().into_owned()),
        ("OPENIDEA_BOOT_SERVICE_DIR".to_owned(), boot_dir.to_string_lossy().into_owned()),
        ("OPENIDEA_SKIP_SHELL_ENV".to_owned(), "1".into()),
        ("OPENIDEA_SERVER_IDLE_TIMEOUT_SECONDS".to_owned(), "1".into()),
    ];

    let spawn_attach = || {
        let args = vec!["--attach".to_owned(), project.to_string_lossy().into_owned()];
        Peer::spawn(server_bin, &args, &home, &env, Arc::new(NoopClient), Box::new(|_| {})).unwrap()
    };

    let peer1 = spawn_attach();
    async fn call(peer: &Peer, cmd: &str, args: Value) -> Result<Value, ide_jsonrpc::RpcError> {
        let inv = Invoke { window: "main".into(), cmd: cmd.into(), args };
        peer.request::<_, Value>("invoke", inv, None).await
    }

    call(&peer1, "project_trust_set", json!({ "path": project, "trusted": true, "folder": false })).await.unwrap();
    call(&peer1, "open_project", json!({ "path": project })).await.unwrap();
    let saved_val = call(
        &peer1,
        "agent_automation_save",
        json!({
            "input": {
                "name": "Remote Nightly Sync",
                "enabled": true,
                "prompt": { "text": "sync", "files": [], "images": [] },
                "workspace": { "kind": "project", "root": project, "isolation": "local", "autoCleanWorktree": true },
                "continuity": "newTask",
                "provider": "codex",
                "config": [],
                "permissions": "assisted",
                "trigger": { "kind": "daily", "hour": 9, "minute": 0, "timeZone": "UTC" }
            }
        }),
    )
    .await
    .map_err(rpc::error_from_reply)
    .unwrap();
    assert_eq!(saved_val["name"], "Remote Nightly Sync");

    let paths = ide_host::daemon::host_paths(&server_home).unwrap();
    assert!(paths.socket.exists());

    // Disconnect client relay and wait 2.2s (> 1s idle timeout): daemon MUST stay alive!
    peer1.kill();
    tokio::time::sleep(Duration::from_millis(2200)).await;
    assert!(
        paths.socket.exists(),
        "remote daemon socket must remain alive across disconnect while an automation schedule is enabled"
    );

    // Reattach, pause all schedules, disconnect, and verify daemon now exits after 1s idle timeout!
    let peer2 = spawn_attach();
    let snap = call(&peer2, "agent_automation_snapshot", json!({ "remote": true }))
        .await
        .map_err(rpc::error_from_reply)
        .unwrap();
    assert_eq!(snap["host"]["activeSchedules"], 1);

    call(&peer2, "agent_automation_pause_all", json!({ "allProjects": true }))
        .await
        .map_err(rpc::error_from_reply)
        .unwrap();
    peer2.kill();

    wait_until("idle daemon exits once schedules are paused", || !paths.socket.exists()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ceiling_rejection_persist_rollback_cross_owner_auth_queued_trust_and_worker_disable() {
    struct HostGuard(Vec<Arc<Host>>);
    impl Drop for HostGuard {
        fn drop(&mut self) {
            for h in &self.0 {
                h.automations.stop();
                h.close_project("main");
                h.close_project("win_b");
            }
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let (host, root_a) = setup_host_and_repo(&base);
    let mut _guard = HostGuard(vec![host.clone()]);

    let root_b = base.join("repo-b");
    init_git_repo(&root_b);
    host.trust.decide(&root_b, true, false).unwrap();
    host.open_project("win_b", &root_b).unwrap();

    // Register two stubborn ACP providers:
    // - `mock-acp-stubborn`: responds OK to `session/set_config_option` yet keeps `bypassPermissions`
    // - `mock-acp-err`: returns an RPC error on `session/set_config_option`
    let script_path = base.join("mock-acp.mjs");
    {
        let proj_a = host.project("main").unwrap();
        proj_a
            .agents
            .save_custom_agent(CustomAgentInput {
                id: "mock-acp-stubborn".into(),
                name: "Mock ACP Stubborn".into(),
                base: None,
                command: "node".into(),
                args: vec![script_path.to_string_lossy().into_owned()],
                env: std::collections::BTreeMap::from([("MOCK_REJECT_DOWNGRADE".to_owned(), "1".to_owned())]),
            })
            .unwrap();
        proj_a
            .agents
            .save_custom_agent(CustomAgentInput {
                id: "mock-acp-err".into(),
                name: "Mock ACP Error".into(),
                base: None,
                command: "node".into(),
                args: vec![script_path.to_string_lossy().into_owned()],
                env: std::collections::BTreeMap::from([("MOCK_ERROR_DOWNGRADE".to_owned(), "1".to_owned())]),
            })
            .unwrap();
        proj_a.agents.reload_providers();
        host.project("win_b").unwrap().agents.reload_providers();
    }

    // 1. Approval ceiling rejection:
    //    (a) Fresh `NewTask` run under `newTaskApprovals = "ask"` MUST fail when provider refuses
    //        or silently ignores the mode downgrade!
    host.global_settings.set(SettingsScope::Global, "agents.newTaskApprovals", serde_json::json!("ask")).unwrap();

    let stubborn_new = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Stubborn Fresh Ceiling".into(),
            enabled: false,
            prompt: AgentPrompt { text: "should never run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root_a.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp-stubborn".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let stubborn_run = agent_automation_run_now(&host, "main", stubborn_new.id.clone()).await.unwrap();
    wait_until("stubborn fresh run failed on unconfirmed approval ceiling", || {
        host.automations.get_run(&stubborn_run.id).is_some_and(|r| r.status == AutomationRunStatus::Failed)
    })
    .await;
    let settled_stubborn = host.automations.get_run(&stubborn_run.id).unwrap();
    assert!(
        settled_stubborn.error.as_deref().unwrap_or_default().contains("approval ceiling"),
        "expected approval ceiling error, got: {:?}",
        settled_stubborn.error
    );

    //    (b) Reused session schedule under `newTaskApprovals = "ask"` MUST fail AND pause the
    //        schedule when the provider rejects the mode downgrade on the reused turn!
    let base_now: u64 = 1_796_200_000_000;
    host.automations.set_clock_override_ms(base_now);
    let stubborn_reused_task = host
        .project("main")
        .unwrap()
        .agents
        .create(ide_agent::NewAgentTask {
            provider: "mock-acp-err".into(),
            prompt: AgentPrompt { text: "initial interactive turn".into(), ..Default::default() },
            isolation: Isolation::Local,
            base: None,
            worktree_path: None,
            project_root: Some(IpcPath(root_a.clone())),
            config: vec![],
            idle: false,
            ephemeral: false,
            swarm: false,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
        })
        .await
        .unwrap();
    wait_until("initial interactive turn completed on stubborn_reused_task", || {
        host.project("main")
            .unwrap()
            .agents
            .task_snapshot(&stubborn_reused_task.id)
            .is_some_and(|t| t.status == ide_agent::AgentStatus::Ready && t.error.is_none())
    })
    .await;

    let reused_sched = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: stubborn_reused_task.id.clone(),
            prompt: AgentPrompt { text: "reused turn must fail".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (base_now + 5_000) as f64 },
        },
    )
    .await
    .unwrap();

    host.automations.set_clock_override_ms(base_now + 6_000);
    host.automations.clone().tick_once(&host).await;

    wait_until("reused session schedule paused after downgrade error", || {
        host.automations
            .list_session_schedules(Some(&root_a), Some(&stubborn_reused_task.id))
            .into_iter()
            .find(|s| s.id == reused_sched.id)
            .is_some_and(|s| s.paused && s.claimed_occurrence_id.is_none())
    })
    .await;
    let paused_reused = host
        .automations
        .list_session_schedules(Some(&root_a), Some(&stubborn_reused_task.id))
        .into_iter()
        .find(|s| s.id == reused_sched.id)
        .unwrap();
    assert!(
        paused_reused.paused_reason.as_deref().is_some(),
        "downgrade rejection on reused session must pause schedule with reason"
    );

    // 2. Lock order & rollback on failed `state.json` persistence:
    //    Replace `state.json` temporarily with a directory so atomic rename fails on ALL OSes;
    //    verify `run_now` and `tick_once` roll back in-memory mutations and leave ZERO claims!
    let ok_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Rollback Check".into(),
            enabled: true,
            prompt: AgentPrompt { text: "rollback check".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root_a.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let next_due = ok_auto.next_run_ms.unwrap() as u64;

    let state_path = base.join("data").join("automations").join("state.json");
    let state_backup = std::fs::read(&state_path).unwrap();
    std::fs::remove_file(&state_path).unwrap();
    std::fs::create_dir_all(&state_path).unwrap();

    assert!(
        host.automations.clone().run_now(&host, &ok_auto.id).await.is_err(),
        "run_now must fail when state.json cannot be persisted"
    );
    assert_eq!(
        host.automations.in_flight_claim_counts(),
        (0, 0),
        "failed state.json write must roll back in-memory run claims"
    );
    assert_eq!(
        host.automations.get(&ok_auto.id).unwrap().run_count,
        0,
        "failed state.json write must not mutate in-memory StoredState"
    );

    host.automations.set_clock_override_ms(next_due + 1_000);
    host.automations.clone().tick_once(&host).await;
    assert_eq!(
        host.automations.in_flight_claim_counts(),
        (0, 0),
        "failed persist during tick_once must roll back claims"
    );

    // Restore valid `state.json` and confirm subsequent runs proceed cleanly.
    std::fs::remove_dir_all(&state_path).unwrap();
    std::fs::write(&state_path, &state_backup).unwrap();

    // 3. Cross-owner authorization & non-wildcard subscription:
    //    - Create a ChatOnly run + a Project B task.
    //    - Verify a project-less window `"welcome"` sees ONLY `ChatOnly` tasks (never Project A or B).
    //    - Verify window `"main"` (Project A) is REJECTED when probing/acting on Project B's task!
    let chat_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Welcome ChatOnly".into(),
            enabled: false,
            prompt: AgentPrompt { text: "chat-only hello".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let chat_run = agent_automation_run_now(&host, "main", chat_auto.id.clone()).await.unwrap();
    wait_until("chat-only run completed", || {
        host.automations.get_run(&chat_run.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let chat_tid = host.automations.get_run(&chat_run.id).unwrap().task_id.unwrap();

    let proj_b_auto = agent_automation_save(
        &host,
        "win_b",
        SaveAutomationInput {
            id: None,
            name: "Project B Run".into(),
            enabled: false,
            prompt: AgentPrompt { text: "project-b secret".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root_b.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let proj_b_run = agent_automation_run_now(&host, "win_b", proj_b_auto.id.clone()).await.unwrap();
    wait_until("project B run completed", || {
        host.automations.get_run(&proj_b_run.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let proj_b_tid = host.automations.get_run(&proj_b_run.id).unwrap().task_id.unwrap();

    // Project-less `"welcome"` window receives ONLY `ChatOnly` tasks, NEVER Project A or Project B!
    let welcome_ch = ide_host::ops::Channel::new(|_| {});
    let welcome_tasks =
        ide_host::ops::agent::agent_subscribe(&host, "welcome", welcome_ch, "sub-welcome".into()).unwrap();
    assert!(welcome_tasks.iter().any(|t| t.id == chat_tid), "welcome window should see ChatOnly task");
    assert!(
        !welcome_tasks.iter().any(|t| t.id == proj_b_tid),
        "project-less window subscription must NOT act as a wildcard across project tasks"
    );

    // Window `"main"` (Project A) MUST be denied cross-project access to `proj_b_tid`!
    assert!(
        agent_entries(&host, "main", proj_b_tid.clone(), None).await.is_err(),
        "window for Project A must not read Project B's automation task entries"
    );
    assert!(
        ide_host::ops::agent::agent_respond(&host, "main", proj_b_tid.clone(), 1, Some("allow".into())).is_err(),
        "window for Project A must not answer permissions on Project B's task"
    );
    assert!(
        ide_host::ops::agent::agent_delete(&host, "main", proj_b_tid.clone(), false, None).await.is_err(),
        "window for Project A must not delete Project B's task"
    );

    // 4. Restricted Mode on queued scheduled turns:
    //    - Run 1 of a `SameTask` automation creates `shared_tid` and finishes cleanly.
    //    - User starts an interactive `"ask-permission"` turn on `shared_tid` (making it `busy`).
    //    - While `shared_tid` is `busy`, both `SameTask` run 2 AND a `SendLater` fire and queue
    //      scheduled turns onto `shared_tid.queue`.
    //    - Project trust is revoked on disk BEFORE the interactive turn finishes.
    //    - Finishing the interactive turn pops the queued scheduled turn -> it MUST be blocked at
    //      dispatch, drain remaining scheduled turns, never execute on the agent, and pause `queued_auto`!
    let now_q: u64 = next_due + 10_000;
    host.automations.set_clock_override_ms(now_q);
    // Pause `ok_auto` temporarily during step 4 so `tick_once` only fires `queued_auto` + `queued_sched`.
    agent_automation_set_enabled(&host, "main", ok_auto.id.clone(), false).await.unwrap();

    let queued_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Queued SameTask Trust Gate".into(),
            enabled: true,
            prompt: AgentPrompt { text: "queued-while-busy-must-not-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root_a.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![ide_agent::AgentConfigChoice { id: "mode".into(), value: "default".into() }],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let queued_auto_due = queued_auto.next_run_ms.unwrap() as u64;

    let q_run1 = agent_automation_run_now(&host, "main", queued_auto.id.clone()).await.unwrap();
    wait_until("queued_auto run 1 completed", || {
        host.automations.get_run(&q_run1.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let shared_tid = host.automations.get_run(&q_run1.id).unwrap().task_id.unwrap();

    // Start a blocking interactive user turn on `shared_tid` so it is `NeedsInput` (`busy == true`).
    ide_host::ops::agent::agent_prompt(
        &host,
        "main",
        shared_tid.clone(),
        AgentPrompt { text: "ask-permission blocking interactive turn".into(), ..Default::default() },
        false,
    )
    .await
    .unwrap();
    wait_until("shared_tid waiting on permission", || {
        host.project("main")
            .unwrap()
            .agents
            .task_snapshot(&shared_tid)
            .is_some_and(|t| t.status == ide_agent::AgentStatus::NeedsInput)
    })
    .await;

    let _queued_sl = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: shared_tid.clone(),
            prompt: AgentPrompt { text: "queued-send-later-must-not-run".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (now_q + 2_000) as f64 },
        },
    )
    .await
    .unwrap();

    // Advance past `queued_auto_due` while `shared_tid` is STILL busy -> both `queued_auto` run 2
    // and `_queued_sl` queue scheduled turns onto `shared_tid.queue`!
    host.automations.set_clock_override_ms(queued_auto_due + 1_000);
    host.automations.clone().tick_once(&host).await;
    wait_until("both scheduled turns are queued behind active turn", || {
        host.project("main").unwrap().agents.task_snapshot(&shared_tid).is_some_and(|t| t.queue.len() == 2)
    })
    .await;

    // Revoke project trust on disk (as another OpenIDEA window / process does while this
    // manager's active turn is still running) BEFORE allowing the active turn to finish!
    ide_host::trust::TrustStore::load(&base.join("config"), &base.join("data")).decide(&root_a, false, false).unwrap();

    // Finish the active turn directly on the manager (as if it completed naturally right after trust changed).
    let perm_id = host
        .project("main")
        .unwrap()
        .agents
        .entries(&shared_tid, None)
        .unwrap()
        .into_iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(id),
            _ => None,
        })
        .expect("pending permission entry on shared_tid");
    host.project("main").unwrap().agents.respond(&shared_tid, perm_id, Some("allow".into())).unwrap();

    wait_until("queued scheduled turns blocked on Restricted Mode at dispatch", || {
        host.project("main").unwrap().agents.task_snapshot(&shared_tid).is_some_and(|t| {
            t.status == ide_agent::AgentStatus::Failed
                && t.queue.is_empty()
                && t.error.as_deref().unwrap_or_default().contains("Restricted Mode")
        })
    })
    .await;

    // Confirm the queued prompts NEVER executed after the interactive turn AND paused `queued_auto`!
    let shared_entries = host.project("main").unwrap().agents.entries(&shared_tid, None).unwrap();
    let user_prompts: Vec<String> = shared_entries
        .iter()
        .filter_map(|e| match e {
            ide_agent::AgentEntry::User { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        user_prompts.len(),
        2,
        "only run 1 + the interactive turn may have executed; queued scheduled turns must be blocked before prompt dispatch: {user_prompts:?}"
    );
    assert!(!user_prompts.iter().any(|t| t.contains("queued-send-later-must-not-run")));

    let auto_after_queue = host.automations.get(&queued_auto.id).unwrap();
    assert!(!auto_after_queue.enabled, "blocked queued turn must pause its owning automation");
    assert!(auto_after_queue.paused_reason.as_deref().unwrap_or_default().contains("Restricted Mode"));

    // Restore trust on `root_a` and re-enable `ok_auto` for step 5.
    host.set_project_trust(&root_a, true, false).await.unwrap();
    let ok_auto = agent_automation_set_enabled(&host, "main", ok_auto.id.clone(), true).await.unwrap();
    let step5_due = ok_auto.next_run_ms.unwrap() as u64;

    // 5. Headless `--scheduler` worker stops claiming new work when `autoStartService` is false!
    host.automations.stop();
    host.close_project("main");
    host.close_project("win_b");
    let worker = Arc::new(Host::new(common::host_config(&base)));
    _guard.0.push(worker.clone());
    worker.automations.boot.set_override_dir(Some(base.join("boot-services")));
    worker.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    worker.automations.set_timing_for_test(0, 60_000);
    worker.automations.set_headless_worker_mode(true);

    // Ensure `autoStartService` is false while `ok_auto` is overdue:
    worker
        .global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(false))
        .unwrap();
    worker.automations.set_clock_override_ms(step5_due + 10_000);
    worker.automations.clone().tick_once(&worker).await;

    assert_eq!(
        worker.automations.get(&ok_auto.id).unwrap().run_count,
        0,
        "headless --scheduler worker must NOT claim due runs when autoStartService is false"
    );

    // Once `autoStartService` is enabled, the same headless worker claims and finishes `ok_auto`!
    worker
        .global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(true))
        .unwrap();
    worker.automations.set_clock_override_ms(step5_due + 11_000);
    worker.automations.clone().tick_once(&worker).await;
    wait_until("headless worker completes run once autoStartService is enabled", || {
        worker
            .automations
            .runs(Some(&root_a), Some(&ok_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    worker.automations.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scheduled_runs_cannot_recursively_mutate_automations_via_mcp_stdio_while_interactive_turns_can() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let server_bin = PathBuf::from(env!("CARGO_BIN_EXE_openidea-server"));

    // Start Host with built-in MCP server enabled and advertising `openidea-server --mcp-stdio`
    // pointing at `base`'s discovery file (`OPENIDEA_SERVER_HOME = base`).
    let events: Arc<std::sync::Mutex<Vec<(String, ide_core::IdeEvent)>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink_events = events.clone();
    let host = Arc::new(Host::new(ide_host::HostConfig {
        sink_for: Box::new(move |window| {
            let (window, sink_events) = (window.to_owned(), sink_events.clone());
            Arc::new(move |e| sink_events.lock().unwrap().push((window.clone(), e)))
        }),
        ..common::host_config(&base)
    }));
    host.automations.boot.set_override_dir(Some(base.join("boot-services")));
    host.automations.boot.set_executable_override(Some(base.join("fake-openidea-bin")));
    host.automations.set_timing_for_test(0, 60_000);

    let root = base.join("repo");
    init_git_repo(&root);
    let script_path = base.join("mock-acp.mjs");
    std::fs::write(&script_path, MOCK_ACP_JS).unwrap();

    host.trust.decide(&root, true, false).unwrap();
    let project = host.open_project("main", &root).unwrap();
    host.mcp_requests.set_ready("main", true);

    // Enable the built-in MCP server on a random loopback port and advertise `openidea-server`
    // (`--mcp-stdio`) to sessions spawned by `project.agents`.
    host.global_settings.set(SettingsScope::Global, "mcpServer.enabled", serde_json::json!(true)).unwrap();
    host.global_settings.set(SettingsScope::Global, "mcpServer.fixedPort", serde_json::json!(false)).unwrap();
    host.global_settings
        .set(SettingsScope::Global, "mcpServer.runWithoutConfirmation", serde_json::json!(true))
        .unwrap();
    host.mcp.apply(&host);
    host.set_mcp_executable(Some(server_bin.clone()));
    project.agents.set_mcp_executable_hook(Box::new({
        let server_bin = server_bin.clone();
        move || Some(server_bin.clone())
    }));
    project
        .agents
        .save_custom_agent(CustomAgentInput {
            id: "mock-acp".into(),
            name: "Mock ACP".into(),
            base: None,
            command: "node".into(),
            args: vec![script_path.to_string_lossy().into_owned()],
            env: std::collections::BTreeMap::from([(
                "OPENIDEA_SERVER_HOME".to_owned(),
                base.to_string_lossy().into_owned(),
            )]),
        })
        .unwrap();
    project.agents.reload_providers();

    // 1. Run an unattended automation that tries to call `list_automations` AND `save_automation`
    //    over the real `--mcp-stdio` bridge:
    //    - `list_automations` MUST succeed!
    //    - `save_automation` MUST be rejected immediately without showing any confirmation dialog!
    let auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Seed Automation".into(),
            enabled: false,
            prompt: AgentPrompt { text: "try-mcp-automation".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    events.lock().unwrap().clear();
    let run = agent_automation_run_now(&host, "main", auto.id.clone()).await.unwrap();
    wait_until("unattended MCP probe run completed", || {
        host.automations.get_run(&run.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let tid = host.automations.get_run(&run.id).unwrap().task_id.unwrap();

    let entries = agent_entries(&host, "main", tid.clone(), None).await.unwrap();
    let agent_reply = entries
        .iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } if text.starts_with("MCP_RESULTS=") => Some(text.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("expected MCP_RESULTS in entries: {entries:?}"));
    let results: serde_json::Value = serde_json::from_str(agent_reply.trim_start_matches("MCP_RESULTS=")).unwrap();

    // `results[0]` is `list_automations` -> succeeded (`isError: false`, lists `Seed Automation`).
    assert_eq!(results[0]["result"]["isError"], false, "list_automations should succeed: {results}");
    assert_eq!(results[0]["result"]["structuredContent"]["total"], 1);
    // `results[1]` is `save_automation` -> refused by recursive-run guard (`isError: true`)!
    assert_eq!(results[1]["result"]["isError"], true, "save_automation must fail during scheduled run: {results}");
    let err_text = results[1]["result"]["content"][0]["text"].as_str().unwrap_or_default();
    assert!(
        err_text.contains("Unattended scheduled runs cannot create"),
        "expected recursive schedule refusal, got: {err_text}"
    );
    // `results[2]` is `schedule_next_run` while `allow_agent_schedule == false` -> refused!
    assert_eq!(results[2]["result"]["isError"], true, "schedule_next_run must fail when allow_agent_schedule is false");
    let self_err = results[2]["result"]["content"][0]["text"].as_str().unwrap_or_default();
    assert!(self_err.contains("does not allow unattended self-scheduling"), "unexpected error: {self_err}");
    assert_eq!(host.automations.list(Some(&root)).len(), 1, "no recursive automation may have been created");
    assert!(
        !events.lock().unwrap().iter().any(|(_, e)| matches!(e, ide_core::IdeEvent::McpRequest { .. })),
        "recursive scheduled call must be rejected before opening any McpRequest dialog"
    );

    // 2. Now send a human INTERACTIVE prompt on the exact same `tid`:
    //    `save_automation` prompts `McpUiRequest::Confirm` in `"main"` and succeeds once allowed!
    events.lock().unwrap().clear();
    ide_host::ops::agent::agent_prompt(
        &host,
        "main",
        tid.clone(),
        AgentPrompt { text: "try-mcp-automation interactive".into(), ..Default::default() },
        false,
    )
    .await
    .unwrap();

    // Wait for `McpRequest` confirm dialog to appear in `"main"` and approve it!
    let mut confirm_id = None;
    for _ in 0..400 {
        if let Some(id) = events.lock().unwrap().iter().rev().find_map(|(w, e)| match e {
            ide_core::IdeEvent::McpRequest { id, .. } if w == "main" => Some(*id),
            _ => None,
        }) {
            confirm_id = Some(id);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let confirm_id = confirm_id.expect("interactive turn must trigger McpRequest confirm dialog");
    host.mcp_requests.answer("main", confirm_id, true, None).unwrap();

    wait_until("interactive turn finishes creating second automation", || {
        host.automations.list(Some(&root)).len() == 2
    })
    .await;

    // 3. Recurring `Daily` automation (`allow_agent_schedule: true`):
    //    - `schedule_next_run` stores a ONE-TIME override (`nextRunOverrideMs` + `nextPromptOverride`)
    //      WITHOUT mutating `trigger` or `prompt`.
    //    - Consuming the override -> calling `done: true` clears the override and lets the regular
    //      `Daily` schedule and original `prompt` continue untouched!
    //    - Interactive user turns on that exact same automation's `SameTask` thread (`active_automation_id == None`)
    //      AND spoofed `OPENIDEA_MCP_NONCE` values (such as passing the known `taskId`!) are REJECTED!
    let t_daily = 1_796_300_000_000u64;
    host.automations.set_clock_override_ms(t_daily);
    let daily_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Daily Triage With Follow-up".into(),
            enabled: true,
            prompt: AgentPrompt { text: "game-chain-step-98".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Daily { hour: 9, minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let day1_due = daily_auto.next_run_ms.unwrap() as u64;

    // Fire Day 1 `09:00 UTC` -> runs `"game-chain-step-98"` -> calls `schedule_next_run(delayMinutes: 15, prompt: "game-chain-step-99")`.
    host.automations.set_clock_override_ms(day1_due + 1_000);
    host.automations.clone().tick_once(&host).await;
    wait_until("daily_auto Run #1 set one-time override without clobbering trigger/prompt", || {
        host.automations.get(&daily_auto.id).is_some_and(|a| a.run_count == 1 && a.next_run_override_ms.is_some())
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;

    let after_daily_r1 = host.automations.get(&daily_auto.id).unwrap();
    assert_eq!(
        after_daily_r1.trigger,
        AutomationTrigger::Daily { hour: 9, minute: 0, time_zone: "UTC".into() },
        "schedule_next_run must NOT overwrite configured Daily trigger"
    );
    assert_eq!(
        after_daily_r1.prompt.text, "game-chain-step-98",
        "schedule_next_run must NOT overwrite configured base prompt"
    );
    assert_eq!(after_daily_r1.next_prompt_override.as_deref(), Some("game-chain-step-99"));
    assert_eq!(after_daily_r1.next_run_override_ms, Some((day1_due + 1_000 + 900_000) as f64));
    let daily_tid = after_daily_r1.last_task_id.clone().unwrap();

    // (a) Non-scheduled INTERACTIVE turn in `daily_tid` (the automation's own `SameTask`!) MUST be rejected!
    ide_host::ops::agent::agent_prompt(
        &host,
        "main",
        daily_tid.clone(),
        AgentPrompt { text: "game-chain-step-1".into(), ..Default::default() },
        false,
    )
    .await
    .unwrap();
    wait_until("interactive turn on daily_tid finished", || {
        host.project("main").unwrap().agents.entries(&daily_tid, None).is_ok_and(|entries| {
            entries
                .iter()
                .filter(|e| matches!(e, ide_agent::AgentEntry::Agent { text, .. } if text.starts_with("CHAIN_RESULT=")))
                .count()
                >= 2
        }) && host
            .project("main")
            .unwrap()
            .agents
            .task_snapshot(&daily_tid)
            .is_some_and(|t| t.status == ide_agent::AgentStatus::Ready)
    })
    .await;
    let interactive_entries = agent_entries(&host, "main", daily_tid.clone(), None).await.unwrap();
    let last_chain_reply = interactive_entries
        .iter()
        .rev()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } if text.starts_with("CHAIN_RESULT=") => Some(text.clone()),
            _ => None,
        })
        .expect("expected CHAIN_RESULT from interactive turn");
    let interactive_res: serde_json::Value =
        serde_json::from_str(last_chain_reply.trim_start_matches("CHAIN_RESULT=")).unwrap();
    assert_eq!(
        interactive_res["result"]["isError"], true,
        "interactive turn in an automation task must NOT be allowed to call schedule_next_run: {interactive_res}"
    );
    assert!(
        interactive_res["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default()
            .contains("interactive turns cannot self-schedule")
    );
    // And the pending override from Run #1 is still untouched!
    assert_eq!(
        host.automations.get(&daily_auto.id).unwrap().next_prompt_override.as_deref(),
        Some("game-chain-step-99")
    );

    // (b) Spoofed `OPENIDEA_MCP_NONCE` set to `daily_tid` (known from `list_automations`) MUST be rejected!
    ide_host::ops::agent::agent_prompt(
        &host,
        "main",
        daily_tid.clone(),
        AgentPrompt { text: format!("spoof-nonce:{daily_tid}"), ..Default::default() },
        false,
    )
    .await
    .unwrap();
    wait_until("spoofed-nonce turn finished", || {
        host.project("main").unwrap().agents.entries(&daily_tid, None).is_ok_and(|entries| {
            entries
                .iter()
                .any(|e| matches!(e, ide_agent::AgentEntry::Agent { text, .. } if text.starts_with("SPOOF_RESULT=")))
        }) && host
            .project("main")
            .unwrap()
            .agents
            .task_snapshot(&daily_tid)
            .is_some_and(|t| t.status == ide_agent::AgentStatus::Ready)
    })
    .await;
    let spoof_entries = agent_entries(&host, "main", daily_tid.clone(), None).await.unwrap();
    let spoof_reply = spoof_entries
        .iter()
        .rev()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } if text.starts_with("SPOOF_RESULT=") => Some(text.clone()),
            _ => None,
        })
        .unwrap();
    let spoof_json: serde_json::Value = serde_json::from_str(spoof_reply.trim_start_matches("SPOOF_RESULT=")).unwrap();
    assert_eq!(spoof_json["result"]["isError"], true, "spoofed nonce must fail: {spoof_json}");
    assert!(
        spoof_json["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or_default()
            .contains("invalid or expired MCP session nonce")
    );

    // (c) Advance `+15m` -> Override Run #2 fires with `"game-chain-step-99"`, which calls `schedule_next_run(done: true)`:
    //     Override is cleared AND the original `Daily 09:00 UTC` schedule + `"game-chain-step-98"` prompt continue!
    let override_due = day1_due + 1_000 + 901_000;
    host.automations.set_clock_override_ms(override_due);
    host.automations.clone().tick_once(&host).await;
    wait_until("daily_auto Run #2 consumed override and resumed regular Daily schedule", || {
        host.automations.get(&daily_auto.id).is_some_and(|a| a.run_count == 2)
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let after_daily_r2 = host.automations.get(&daily_auto.id).unwrap();
    assert!(after_daily_r2.enabled, "done: true must keep recurring Daily schedule enabled");
    assert_eq!(after_daily_r2.next_run_override_ms, None);
    assert_eq!(after_daily_r2.next_prompt_override, None);
    assert_eq!(after_daily_r2.trigger, AutomationTrigger::Daily { hour: 9, minute: 0, time_zone: "UTC".into() });
    assert_eq!(after_daily_r2.prompt.text, "game-chain-step-98");
    assert!(
        after_daily_r2.next_run_ms.is_some_and(|ms| ms > override_due as f64),
        "regular Daily next_run_ms must be scheduled for the next day"
    );
    // Pause `daily_auto` so step 4 isolates the pure self-chaining headless `Manual` game bot.
    agent_automation_set_enabled(&host, "main", daily_auto.id.clone(), false).await.unwrap();
    let manual_run = agent_automation_run_now(&host, "main", daily_auto.id.clone()).await.unwrap();
    wait_until("run now on the paused schedule completed", || {
        host.automations
            .runs(Some(&root), Some(&daily_auto.id), None, None)
            .runs
            .iter()
            .any(|r| r.id == manual_run.id && r.status == AutomationRunStatus::Completed)
    })
    .await;
    let paused_daily = host.automations.get(&daily_auto.id).unwrap();
    assert!(!paused_daily.enabled);
    assert_eq!(paused_daily.next_run_ms, None);
    assert_eq!(paused_daily.next_run_override_ms, None);

    // 4. Pure self-chaining `ChatOnly` game automation (`trigger: Manual`, `allow_agent_schedule: true`, `max_runs: Some(3)`)
    //    running COMPLETELY HEADLESSLY (0 open project windows, zero human confirmation):
    //    Run #1 (manual start) -> schedules Run #2 (+10m, "game-chain-step-2") ->
    //    Run #2 -> schedules Run #3 (+15m, "game-chain-step-3") ->
    //    Run #3 -> hits `maxRuns = 3` cap and stops cleanly while keeping `trigger == Manual` and base prompt intact!
    let t_chain: u64 = override_due + 100_000;
    host.automations.set_clock_override_ms(t_chain);
    let game_bot = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Online Farm Game Bot".into(),
            enabled: true,
            prompt: AgentPrompt { text: "game-chain-step-1".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: Some(3),
        },
    )
    .await
    .unwrap();

    // Close all project windows so runs #1, #2, and #3 execute 100% headlessly!
    host.mcp_requests.set_ready("main", false);
    host.close_project("main");
    assert!(host.projects().is_empty());
    events.lock().unwrap().clear();

    // --- Run #1 kicked off via headless `run_now` at `t_chain` ---
    let _ = host.automations.clone().run_now(&host, &game_bot.id).await.unwrap();
    wait_until("self-chaining Run #1 completed and queued override for Run #2", || {
        host.automations.get(&game_bot.id).is_some_and(|a| {
            a.run_count == 1
                && a.enabled
                && a.next_prompt_override.as_deref() == Some("game-chain-step-2")
                && a.next_run_override_ms.is_some()
        }) && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let after_r1 = host.automations.get(&game_bot.id).unwrap();
    assert_eq!(after_r1.trigger, AutomationTrigger::Manual, "Manual trigger must remain intact");
    assert_eq!(after_r1.prompt.text, "game-chain-step-1", "base prompt must remain intact");
    assert_eq!(after_r1.next_run_ms, Some((t_chain + 600_000) as f64));
    assert!(host.automations.has_enabled_schedules(), "Manual automation with pending override counts as active");
    assert!(
        !events.lock().unwrap().iter().any(|(_, e)| matches!(e, ide_core::IdeEvent::McpRequest { .. })),
        "self-chaining schedule_next_run must NEVER ask for human confirmation"
    );

    // --- Run #2 at +10m ---
    let t_r2 = t_chain + 601_000;
    host.automations.set_clock_override_ms(t_r2);
    host.automations.clone().tick_once(&host).await;
    wait_until("self-chaining Run #2 completed and queued override for Run #3", || {
        host.automations.get(&game_bot.id).is_some_and(|a| {
            a.run_count == 2
                && a.enabled
                && a.next_prompt_override.as_deref() == Some("game-chain-step-3")
                && a.next_run_override_ms.is_some()
        }) && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let after_r2 = host.automations.get(&game_bot.id).unwrap();
    assert_eq!(after_r2.next_run_ms, Some((t_r2 + 900_000) as f64));

    // --- Run #3 at +15m (reaches `maxRuns = 3`, so `schedule_next_run` is refused and schedule disables!) ---
    let t_r3 = t_r2 + 901_000;
    host.automations.set_clock_override_ms(t_r3);
    host.automations.clone().tick_once(&host).await;
    wait_until("self-chaining Run #3 completed and respected maxRuns = 3", || {
        host.automations.runs(None, Some(&game_bot.id), None, None).runs.len() == 3
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let after_r3 = host.automations.get(&game_bot.id).unwrap();
    assert_eq!(after_r3.run_count, 3);
    assert!(!after_r3.enabled, "automation must stop once maxRuns = 3 is reached");
    assert_eq!(after_r3.next_run_ms, None);
    assert_eq!(after_r3.next_run_override_ms, None);
    assert_eq!(after_r3.next_prompt_override, None);

    // Also verify `done: true` on a `Manual` self-chaining automation leaves it idle (`next_run_ms == None`,
    // `has_enabled_schedules() == false`) while keeping `trigger == Manual` and base `prompt` intact:
    // pause the earlier interactive hourly automation first so `done_bot` is the only candidate.
    host.automations.pause_all(&host, None).unwrap();
    let done_bot = host
        .automations
        .save(
            &host,
            SaveAutomationInput {
                id: None,
                name: "Self Stopping Manual Bot".into(),
                enabled: true,
                prompt: AgentPrompt { text: "game-chain-step-99".into(), ..Default::default() },
                workspace: AutomationWorkspace::ChatOnly,
                continuity: AutomationContinuity::NewTask,
                provider: "mock-acp".into(),
                config: vec![],
                permissions: AutomationPermissionMode::AllowAll,
                mcp_overrides: Default::default(),
                skill_overrides: Default::default(),
                memory_overrides: None,
                trigger: AutomationTrigger::Manual,
                allow_agent_schedule: true,
                clear_override: false,
                misfire_policy: None,
                disable_after_ms: None,
                max_runs: None,
            },
        )
        .unwrap();
    host.automations.set_clock_override_ms(t_r3 + 6_000);
    let _ = host.automations.clone().run_now(&host, &done_bot.id).await.unwrap();
    wait_until("done_bot finished and left Manual automation idle", || {
        host.automations.get(&done_bot.id).is_some_and(|a| {
            a.run_count == 1
                && a.next_run_ms.is_none()
                && a.next_run_override_ms.is_none()
                && a.prompt.text == "game-chain-step-99"
        }) && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    assert!(!host.automations.has_enabled_schedules(), "Manual automation after done: true must be idle");

    host.mcp.stop(&host);
    host.automations.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn oneshot_self_chaining_and_override_preservation_on_edit() {
    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let server_bin = PathBuf::from(env!("CARGO_BIN_EXE_openidea-server"));
    let (host, root) = setup_host_and_repo(&base);

    host.global_settings.set(SettingsScope::Global, "agents.newTaskApprovals", serde_json::json!("bypass")).unwrap();
    host.global_settings.set(SettingsScope::Global, "mcpServer.enabled", serde_json::json!(true)).unwrap();
    host.global_settings.set(SettingsScope::Global, "mcpServer.fixedPort", serde_json::json!(false)).unwrap();
    host.mcp.apply(&host);
    host.set_mcp_executable(Some(server_bin.clone()));
    let project = host.project("main").unwrap();
    project.agents.set_mcp_executable_hook(Box::new({
        let server_bin = server_bin.clone();
        move || Some(server_bin.clone())
    }));
    let script_path = base.join("mock-acp.mjs");
    project
        .agents
        .save_custom_agent(CustomAgentInput {
            id: "mock-acp-mcp".into(),
            name: "Mock ACP MCP".into(),
            base: None,
            command: "node".into(),
            args: vec![script_path.to_string_lossy().into_owned()],
            env: std::collections::BTreeMap::from([(
                "OPENIDEA_SERVER_HOME".to_owned(),
                base.to_string_lossy().into_owned(),
            )]),
        })
        .unwrap();
    project.agents.reload_providers();

    let t0: u64 = 1_796_300_000_000;
    host.automations.set_clock_override_ms(t0);

    // 1. OneShot + allow_agent_schedule: true seed chains Run #1 -> Run #2, survives non-schedule edit
    //    even after the seed timestamp is in the past, then auto-disables once Run #2 finishes without rescheduling!
    let seed_ms = (t0 + 300_000) as f64;
    let oneshot_chain = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Canary Seed".into(),
            enabled: true,
            prompt: AgentPrompt { text: "game-chain-step-50".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp-mcp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: seed_ms },
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    // Advance past seed timestamp -> Run #1 fires and schedules Run #2 (+10m, "finish-without-reschedule")
    let t1 = t0 + 301_000;
    host.automations.set_clock_override_ms(t1);
    host.automations.clone().tick_once(&host).await;
    wait_until("OneShot Run #1 scheduled follow-up override without disabling", || {
        host.automations.get(&oneshot_chain.id).is_some_and(|a| {
            a.run_count == 1
                && a.enabled
                && a.next_run_override_ms.is_some()
                && a.next_prompt_override.as_deref() == Some("finish-without-reschedule")
        }) && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let after_r1 = host.automations.get(&oneshot_chain.id).unwrap();
    let expected_override_ms = after_r1.next_run_override_ms.unwrap();
    assert_eq!(after_r1.next_run_ms, Some(expected_override_ms));
    assert!(host.automations.has_enabled_schedules());
    // SameTask rolling sessions use the clean automation name (no baked "(#1)" suffix).
    let rolling_tid = after_r1.last_task_id.as_deref().expect("SameTask should record last_task_id");
    assert_eq!(host.project("main").unwrap().agents.task_snapshot(rolling_tid).unwrap().title, "Canary Seed");

    // Edit non-schedule fields (name + model config) while seed_ms is now in the past -> MUST succeed AND preserve override!
    let edited_oneshot = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: Some(oneshot_chain.id.clone()),
            name: "Canary Seed (Updated)".into(),
            enabled: true,
            prompt: after_r1.prompt.clone(),
            workspace: after_r1.workspace.clone(),
            continuity: after_r1.continuity,
            provider: after_r1.provider.clone(),
            config: vec![ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-fast".into() }],
            permissions: after_r1.permissions,
            mcp_overrides: after_r1.mcp_overrides.clone(),
            skill_overrides: after_r1.skill_overrides.clone(),
            memory_overrides: after_r1.memory_overrides.clone(),
            trigger: after_r1.trigger.clone(),
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(edited_oneshot.name, "Canary Seed (Updated)");
    assert_eq!(edited_oneshot.next_run_override_ms, Some(expected_override_ms));
    assert_eq!(edited_oneshot.next_prompt_override.as_deref(), Some("finish-without-reschedule"));
    assert_eq!(edited_oneshot.next_run_ms, Some(expected_override_ms));

    // Advance past override -> Run #2 executes "finish-without-reschedule" (no schedule_next_run call) -> auto-disables!
    let t2 = expected_override_ms as u64 + 1_000;
    host.automations.set_clock_override_ms(t2);
    host.automations.clone().tick_once(&host).await;
    wait_until("OneShot Run #2 completed without rescheduling and auto-disabled", || {
        host.automations.get(&oneshot_chain.id).is_some_and(|a| {
            a.run_count == 2 && !a.enabled && a.next_run_ms.is_none() && a.next_run_override_ms.is_none()
        }) && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    assert!(!host.automations.has_enabled_schedules());

    // 2. OneShot + allow_agent_schedule calling `done: true` disables immediately, and regular OneShot
    //    (`allow_agent_schedule: false`) still disables immediately on fire.
    let done_seed_ms = (t2 + 120_000) as f64;
    let oneshot_done = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "OneShot Explicit Done".into(),
            enabled: true,
            prompt: AgentPrompt { text: "game-chain-step-99".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp-mcp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: done_seed_ms },
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let regular_oneshot = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Regular OneShot".into(),
            enabled: true,
            prompt: AgentPrompt { text: "plain-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: done_seed_ms },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let t3 = t2 + 121_000;
    host.automations.set_clock_override_ms(t3);
    host.automations.clone().tick_once(&host).await;
    wait_until("both OneShot automations finished and disabled", || {
        host.automations.get(&oneshot_done.id).is_some_and(|a| a.run_count == 1 && !a.enabled)
            && host.automations.get(&regular_oneshot.id).is_some_and(|a| a.run_count == 1 && !a.enabled)
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;

    // 3. Recurring Daily automation: non-schedule edit preserves override; clearOverride / trigger change /
    //    disabling allowAgentSchedule each clear the override and fall back to the base trigger.
    let daily = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Daily Fallback".into(),
            enabled: true,
            prompt: AgentPrompt { text: "game-chain-step-98".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp-mcp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Daily { hour: 8, minute: 30, time_zone: "UTC".into() },
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let daily_due = daily.next_run_ms.unwrap() as u64 + 1_000;
    host.automations.set_clock_override_ms(daily_due);
    host.automations.clone().tick_once(&host).await;
    wait_until("Daily Run #1 created agent override", || {
        host.automations.get(&daily.id).is_some_and(|a| a.run_count == 1 && a.next_run_override_ms.is_some())
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    let with_ov = host.automations.get(&daily.id).unwrap();
    let ov_ms = with_ov.next_run_override_ms.unwrap();

    // (a) Non-schedule edit preserves override
    let kept = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: Some(daily.id.clone()),
            name: "Daily Fallback (Renamed)".into(),
            enabled: true,
            prompt: with_ov.prompt.clone(),
            workspace: with_ov.workspace.clone(),
            continuity: with_ov.continuity,
            provider: with_ov.provider.clone(),
            config: vec![ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-fast".into() }],
            permissions: with_ov.permissions,
            mcp_overrides: with_ov.mcp_overrides.clone(),
            skill_overrides: with_ov.skill_overrides.clone(),
            memory_overrides: with_ov.memory_overrides.clone(),
            trigger: with_ov.trigger.clone(),
            allow_agent_schedule: true,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(kept.next_run_override_ms, Some(ov_ms), "non-schedule edit must preserve override");
    assert_eq!(kept.next_prompt_override.as_deref(), Some("game-chain-step-99"));
    assert_eq!(kept.next_run_ms, Some(ov_ms));

    // (b) Explicit `clear_override: true` drops override and restores base Daily schedule
    let cleared = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: Some(daily.id.clone()),
            name: kept.name.clone(),
            enabled: true,
            prompt: kept.prompt.clone(),
            workspace: kept.workspace.clone(),
            continuity: kept.continuity,
            provider: kept.provider.clone(),
            config: kept.config.clone(),
            permissions: kept.permissions,
            mcp_overrides: kept.mcp_overrides.clone(),
            skill_overrides: kept.skill_overrides.clone(),
            memory_overrides: kept.memory_overrides.clone(),
            trigger: kept.trigger.clone(),
            allow_agent_schedule: true,
            clear_override: true,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(cleared.next_run_override_ms, None);
    assert_eq!(cleared.next_prompt_override, None);
    assert!(cleared.next_run_ms.is_some_and(|ms| ms > ov_ms), "next_run_ms must fall back to Daily 08:30");

    host.mcp.stop(&host);
    host.automations.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_host_keep_alive_respects_keep_alive_setting_without_auto_start_service() {
    struct HostGuard(Arc<Host>);
    impl Drop for HostGuard {
        fn drop(&mut self) {
            self.0.automations.stop();
            self.0.close_project("main");
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(tmp.path()).unwrap_or_else(|_| tmp.path().to_path_buf());
    let (host, root) = setup_host_and_repo(&base);
    let _guard = HostGuard(host.clone());

    let defaults = host.global_settings.effective().agents.automations;
    assert!(!defaults.auto_start_service, "autoStartService must default to false");
    assert!(defaults.keep_alive_in_background, "keepAliveInBackground must default to true");

    // 1. No schedules and no running runs -> do not keep local host alive.
    assert!(!host.automations.keeps_local_host_alive(&host));

    // 2. Enabled recurring schedule with default settings (`autoStartService = false`,
    //    `keepAliveInBackground = true`) MUST keep the local host alive.
    let hourly = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Local Background Hourly".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert!(
        host.automations.keeps_local_host_alive(&host),
        "enabled local schedule must keep host alive when keepAliveInBackground = true even if autoStartService = false"
    );

    // Turning `keepAliveInBackground` off disables keep-alive even if `autoStartService` is on.
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.keepAliveInBackground", serde_json::json!(false))
        .unwrap();
    assert!(!host.automations.keeps_local_host_alive(&host));
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(true))
        .unwrap();
    assert!(
        !host.automations.keeps_local_host_alive(&host),
        "keepAliveInBackground = false must not keep local host alive even when autoStartService = true"
    );

    // Turning `keepAliveInBackground` back on with `autoStartService = true` re-enables keep-alive.
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.keepAliveInBackground", serde_json::json!(true))
        .unwrap();
    assert!(host.automations.keeps_local_host_alive(&host));

    // Restore default `autoStartService = false` and pause all schedules -> returns false.
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.autoStartService", serde_json::json!(false))
        .unwrap();
    agent_automation_set_enabled(&host, "main", hourly.id.clone(), false).await.unwrap();
    assert!(!host.automations.keeps_local_host_alive(&host));

    // 3. Unpaused in-session schedule (`SendLater`) keeps local host alive under default settings.
    let t0: u64 = 1_796_400_000_000;
    host.automations.set_clock_override_ms(t0);
    let task = host
        .project("main")
        .unwrap()
        .agents
        .create(ide_agent::NewAgentTask {
            provider: "mock-acp".into(),
            prompt: AgentPrompt { text: "seed task".into(), ..Default::default() },
            isolation: Isolation::Local,
            base: None,
            worktree_path: None,
            project_root: Some(IpcPath(root.clone())),
            config: vec![],
            idle: false,
            ephemeral: false,
            swarm: false,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
        })
        .await
        .unwrap();
    wait_until("seed task finished", || {
        host.project("main")
            .unwrap()
            .agents
            .task_snapshot(&task.id)
            .is_some_and(|t| t.status == ide_agent::AgentStatus::Ready)
    })
    .await;
    let sess = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: task.id.clone(),
            prompt: AgentPrompt { text: "later ping".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (t0 + 600_000) as f64 },
        },
    )
    .await
    .unwrap();
    assert!(host.automations.keeps_local_host_alive(&host));
    agent_session_schedule_delete(&host, "main", sess.id.clone()).await.unwrap();
    assert!(!host.automations.keeps_local_host_alive(&host));

    // 4. In-flight Manual run (`has_enabled_schedules() == false`, `has_running_runs() == true`)
    //    MUST keep local host alive and survive window close when `keepAliveInBackground = true`.
    let manual = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Manual Run Keep Alive".into(),
            enabled: false,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let run = agent_automation_run_now(&host, "main", manual.id.clone()).await.unwrap();
    wait_until("manual run entered NeedsInput", || {
        host.automations.get_run(&run.id).is_some_and(|r| r.status == AutomationRunStatus::NeedsInput)
    })
    .await;
    assert!(!host.automations.has_enabled_schedules(), "Manual trigger without override is not scheduled");
    assert!(host.automations.has_running_runs(), "NeedsInput run counts as an active run");
    assert!(
        host.automations.keeps_local_host_alive(&host),
        "in-flight Manual run must keep local host alive when keepAliveInBackground = true"
    );

    // Closing the project window retains the AgentManager headlessly and keeps the local host alive.
    let task_id = host.automations.get_run(&run.id).unwrap().task_id.unwrap();
    host.close_project("main");
    assert!(host.projects().is_empty());
    assert!(host.automations.keeps_local_host_alive(&host));

    // Turning `keepAliveInBackground` off stops keeping the host alive even during a running run.
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.keepAliveInBackground", serde_json::json!(false))
        .unwrap();
    assert!(!host.automations.keeps_local_host_alive(&host));
    host.global_settings
        .set(SettingsScope::Global, "agents.automations.keepAliveInBackground", serde_json::json!(true))
        .unwrap();

    // Reopen the window, approve the pending permission, and verify keep-alive clears once finished.
    host.open_project("main", &root).unwrap();
    let req_id = host
        .project("main")
        .unwrap()
        .agents
        .entries(&task_id, None)
        .unwrap()
        .into_iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(id),
            _ => None,
        })
        .expect("retained headless AgentManager must preserve pending permission after window reopen");
    agent_respond(&host, "main", task_id, req_id, Some("allow".into())).unwrap();
    wait_until("manual run completed after approval", || {
        host.automations.get_run(&run.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    assert!(!host.automations.keeps_local_host_alive(&host));

    // 5. OneShot that just fired (disabling its schedule while the run is still in progress)
    //    MUST still keep the local host alive until the run finishes.
    let oneshot_due = t0 + 120_000;
    let oneshot = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "OneShot In-Flight Keep Alive".into(),
            enabled: true,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::OneShot { run_at_ms: oneshot_due as f64 },
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    assert!(host.automations.keeps_local_host_alive(&host));
    host.automations.set_clock_override_ms(oneshot_due + 1_000);
    host.automations.clone().tick_once(&host).await;
    wait_until("oneshot run entered NeedsInput after schedule disabled", || {
        host.automations
            .runs(Some(&root), Some(&oneshot.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::NeedsInput)
    })
    .await;
    assert!(!host.automations.has_enabled_schedules(), "fired OneShot without self-chaining is no longer scheduled");
    assert!(
        host.automations.keeps_local_host_alive(&host),
        "in-flight OneShot run must still keep local host alive until completion"
    );
    let oneshot_run = host.automations.runs(Some(&root), Some(&oneshot.id), None, None).runs[0].clone();
    let oneshot_task_id = oneshot_run.task_id.unwrap();
    let oneshot_req_id = host
        .project("main")
        .unwrap()
        .agents
        .entries(&oneshot_task_id, None)
        .unwrap()
        .into_iter()
        .find_map(|e| match e {
            ide_agent::AgentEntry::Permission { id, chosen: None, .. } => Some(id),
            _ => None,
        })
        .unwrap();
    agent_respond(&host, "main", oneshot_task_id, oneshot_req_id, Some("allow".into())).unwrap();
    wait_until("oneshot run completed", || {
        host.automations.get_run(&oneshot_run.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
            && host.automations.in_flight_claim_counts() == (0, 0)
    })
    .await;
    assert!(!host.automations.keeps_local_host_alive(&host));
}

#[tokio::test]
async fn automation_applies_model_effort_and_context_tier_on_new_and_live_same_task() {
    let dir = tempfile::tempdir().unwrap();
    let (host, repo) = setup_host_and_repo(dir.path());
    host.global_settings.set(SettingsScope::Global, "agents.newTaskApprovals", serde_json::json!("ask")).unwrap();

    // 1. NewTask automation applies model BEFORE per-model effort & context_tier even when ordered after them.
    let new_task_auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "NewTask Model Effort Context".into(),
            enabled: false,
            prompt: AgentPrompt { text: "report-config".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(repo.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![
                ide_agent::AgentConfigChoice { id: "context_tier".into(), value: "long_context".into() },
                ide_agent::AgentConfigChoice { id: "reasoning_effort".into(), value: "xhigh".into() },
                ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-pro".into() },
            ],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let run1 = agent_automation_run_now(&host, "main", new_task_auto.id.clone()).await.unwrap();
    wait_until("NewTask config run completes", || {
        host.automations.get_run(&run1.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let new_tid = host.automations.get_run(&run1.id).unwrap().task_id.unwrap();
    let new_entries = agent_entries(&host, "main", new_tid, None).await.unwrap();
    let new_texts: Vec<String> = new_entries
        .iter()
        .filter_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert!(
        new_texts.iter().any(|t| t.contains("CONFIG=model:mock-pro effort:xhigh context:long_context mode:default")),
        "NewTask automation must apply model, effort, and context_tier while respecting Ask ceiling: {new_texts:?}"
    );

    // 2. SameTask rolling session: run 1 starts on mock-fast/low, then editing the automation to
    //    mock-pro/xhigh/long_context (+ attempted bypass) updates the LIVE session on run 2 while
    //    still enforcing the Ask approval ceiling!
    let rolling = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "SameTask Live Config Update".into(),
            enabled: false,
            prompt: AgentPrompt { text: "report-config".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(repo.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: false,
            },
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![
                ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-fast".into() },
                ide_agent::AgentConfigChoice { id: "reasoning_effort".into(), value: "low".into() },
            ],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let s1 = agent_automation_run_now(&host, "main", rolling.id.clone()).await.unwrap();
    wait_until("SameTask run 1 finishes", || {
        host.automations.get_run(&s1.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    let rolling_tid = host.automations.get_run(&s1.id).unwrap().task_id.unwrap();

    // Update the automation's model, effort, and context_tier while the SameTask session is live.
    agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: Some(rolling.id.clone()),
            name: rolling.name.clone(),
            enabled: false,
            prompt: rolling.prompt.clone(),
            workspace: rolling.workspace.clone(),
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![
                ide_agent::AgentConfigChoice { id: "context_tier".into(), value: "long_context".into() },
                ide_agent::AgentConfigChoice { id: "reasoning_effort".into(), value: "xhigh".into() },
                ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-pro".into() },
                ide_agent::AgentConfigChoice { id: "mode".into(), value: "bypassPermissions".into() },
            ],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let s2 = agent_automation_run_now(&host, "main", rolling.id.clone()).await.unwrap();
    wait_until("SameTask run 2 finishes", || {
        host.automations.get_run(&s2.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    assert_eq!(host.automations.get_run(&s2.id).unwrap().task_id.as_deref(), Some(rolling_tid.as_str()));

    // Edit again to adjust effort & context_tier down on the same live model.
    agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: Some(rolling.id.clone()),
            name: rolling.name.clone(),
            enabled: false,
            prompt: rolling.prompt.clone(),
            workspace: rolling.workspace.clone(),
            continuity: AutomationContinuity::SameTask,
            provider: "mock-acp".into(),
            config: vec![
                ide_agent::AgentConfigChoice { id: "model".into(), value: "mock-pro".into() },
                ide_agent::AgentConfigChoice { id: "reasoning_effort".into(), value: "medium".into() },
                ide_agent::AgentConfigChoice { id: "context_tier".into(), value: "default".into() },
            ],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();

    let s3 = agent_automation_run_now(&host, "main", rolling.id.clone()).await.unwrap();
    wait_until("SameTask run 3 finishes", || {
        host.automations.get_run(&s3.id).is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;
    assert_eq!(host.automations.get_run(&s3.id).unwrap().task_id.as_deref(), Some(rolling_tid.as_str()));

    let rolling_entries = agent_entries(&host, "main", rolling_tid, None).await.unwrap();
    let rolling_texts: Vec<String> = rolling_entries
        .iter()
        .filter_map(|e| match e {
            ide_agent::AgentEntry::Agent { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        rolling_texts,
        vec![
            "CONFIG=model:mock-fast effort:low context:none mode:default",
            "CONFIG=model:mock-pro effort:xhigh context:long_context mode:default",
            "CONFIG=model:mock-pro effort:medium context:default mode:default",
        ],
        "SameTask live session must apply updated model, effort, and context_tier on each run while holding Ask ceiling"
    );

    host.automations.stop();
}

/// Settings › Agents › General › Enable agents, the way `settings_set` applies it.
fn set_agents_enabled(host: &Arc<Host>, on: bool) {
    host.global_settings.set(SettingsScope::Global, "agents.enabled", serde_json::json!(on)).unwrap();
    ide_host::ops::project::apply_setting(host, "main", "agents.enabled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turning_agents_off_cancels_a_headless_automation_turn_and_refuses_new_ones() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    let auto = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Waits for approval".into(),
            enabled: false,
            prompt: AgentPrompt { text: "ask-permission".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Default,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
            allow_agent_schedule: false,
            clear_override: false,
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    agent_automation_run_now(&host, "main", auto.id.clone()).await.unwrap();
    let waiting = |host: &Arc<Host>| {
        host.automations
            .runs(Some(&root), Some(&auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput))
    };
    wait_until("run waits for approval", || {
        host.automations
            .runs(Some(&root), Some(&auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::NeedsInput)
    })
    .await;

    // The window closes mid-run: its agents are kept headless, outside `host.projects()`.
    host.close_project("main");
    assert!(host.projects().is_empty());
    assert!(waiting(&host));

    set_agents_enabled(&host, false);
    wait_until("headless turn cancelled", || !waiting(&host)).await;
    let refused = host.automations.clone().run_now(&host, &auto.id).await.unwrap_err();
    assert!(refused.to_string().contains(ide_agent::AGENTS_DISABLED), "{refused}");
    assert_eq!(host.automations.runs(Some(&root), Some(&auto.id), None, None).runs.len(), 1);

    // Back on, nothing replays: the cancelled run is not started again.
    set_agents_enabled(&host, true);
    host.automations.clone().tick_once(&host).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let runs = host.automations.runs(Some(&root), Some(&auto.id), None, None).runs;
    assert_eq!(runs.len(), 1);
    assert!(!waiting(&host));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn schedules_pause_while_agents_are_off_and_resume_without_replaying() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, root) = setup_host_and_repo(tmp.path());

    // 2026-11-30T08:00:00Z
    let t0: u64 = 1_796_016_000_000;
    host.automations.set_clock_override_ms(t0);
    let hourly = agent_automation_save(
        &host,
        "main",
        SaveAutomationInput {
            id: None,
            name: "Hourly".into(),
            enabled: true,
            prompt: AgentPrompt { text: "clean-run".into(), ..Default::default() },
            workspace: AutomationWorkspace::Project {
                root: IpcPath(root.clone()),
                isolation: Isolation::Local,
                base: None,
                auto_clean_worktree: true,
            },
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
            allow_agent_schedule: false,
            clear_override: false,
            // Would catch up on missed hours if they were held rather than skipped.
            misfire_policy: Some(AutomationMisfirePolicy::RunOnce),
            disable_after_ms: None,
            max_runs: None,
        },
    )
    .await
    .unwrap();
    let completed_runs = |host: &Arc<Host>| {
        host.automations
            .runs(Some(&root), Some(&hourly.id), None, None)
            .runs
            .iter()
            .filter(|r| r.status == AutomationRunStatus::Completed)
            .count()
    };

    // A conversation for the session schedules.
    let first = agent_automation_run_now(&host, "main", hourly.id.clone()).await.unwrap();
    let task_id = first.task_id.clone().unwrap();
    wait_until("first run completed", || completed_runs(&host) == 1).await;
    let user_turns = |host: &Arc<Host>| {
        host.project("main")
            .unwrap()
            .agents
            .entries(&task_id, None)
            .unwrap()
            .iter()
            .filter(|e| matches!(e, ide_agent::AgentEntry::User { .. }))
            .count()
    };
    assert_eq!(user_turns(&host), 1);
    let send_later = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: task_id.clone(),
            prompt: AgentPrompt { text: "deferred follow-up".into(), ..Default::default() },
            kind: SessionScheduleKind::SendLater { run_at_ms: (t0 + 60_000) as f64 },
        },
    )
    .await
    .unwrap();
    let loop_sched = agent_session_schedule_create(
        &host,
        "main",
        CreateSessionScheduleInput {
            task_id: task_id.clone(),
            prompt: AgentPrompt { text: "loop check".into(), ..Default::default() },
            kind: SessionScheduleKind::Loop { interval_secs: 120 },
        },
    )
    .await
    .unwrap();

    // Off for three hours: every due occurrence passes without running.
    set_agents_enabled(&host, false);
    let off_until = t0 + 3 * 3_600_000 + 30_000;
    host.automations.set_clock_override_ms(off_until);
    host.automations.clone().tick_once(&host).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(completed_runs(&host), 1);
    assert_eq!(host.automations.runs(Some(&root), Some(&hourly.id), None, None).runs.len(), 1);
    assert_eq!(user_turns(&host), 1);
    let snap = agent_automation_snapshot(&host, "main", false).await.unwrap();
    let paused = snap.session_schedules.iter().find(|s| s.id == send_later.id).expect("Send Later is kept");
    assert!(paused.paused, "a Send Later message due while agents were off waits for the user");
    assert!(paused.paused_reason.is_some());
    let looped = snap.session_schedules.iter().find(|s| s.id == loop_sched.id).unwrap();
    assert!(!looped.paused);
    assert!(looped.next_run_ms > off_until as f64, "the loop's missed turns are skipped");
    let auto = host.automations.list(Some(&root)).into_iter().find(|a| a.id == hourly.id).unwrap();
    assert!(auto.enabled);
    assert!(auto.next_run_ms.is_some_and(|next| next > off_until as f64), "the missed hours are skipped");

    // Back on: nothing catches up at once...
    set_agents_enabled(&host, true);
    host.automations.clone().tick_once(&host).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(host.automations.runs(Some(&root), Some(&hourly.id), None, None).runs.len(), 1);
    assert_eq!(user_turns(&host), 1);

    // ...and the schedules run again at their next time.
    host.automations.set_clock_override_ms(t0 + 4 * 3_600_000 + 30_000);
    host.automations.clone().tick_once(&host).await;
    wait_until("the hourly automation runs again", || completed_runs(&host) == 2).await;
    wait_until("the loop sends its next turn", || user_turns(&host) == 2).await;
    let snap = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert!(snap.session_schedules.iter().find(|s| s.id == send_later.id).unwrap().paused);
}
