//! Integration tests for host-owned Agent Automations: CRUD, OS boot-service lifecycle,
//! `.automation.md` import/export, misfire `RunOnce` vs `Skip`, sleep/wake gating,
//! `disableAfter`/`maxRuns`, headless execution, `ChatOnly`, `SameTask` continuity,
//! worktree auto-GC + retention cap, `NeedsInput` approval, in-session `Send Later` / `/loop`,
//! and persistent `openidea-server --daemon` keep-alive across disconnects.

mod common;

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
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

let cwd = process.cwd();
let nextReqId = 100;
const pending = new Map();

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
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess-mock-1",
        configOptions: [
          {
            id: "model",
            category: "model",
            name: "Model",
            type: "select",
            currentValue: "mock-fast",
            options: [{ value: "mock-fast", name: "Mock Fast" }]
          }
        ]
      }
    });
  } else if (method === "session/load") {
    if (params?.cwd) cwd = params.cwd;
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/set_config_option" || method === "session/set_mode") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (method === "session/prompt") {
    const sessionId = params?.sessionId || "sess-mock-1";
    const text = (params?.prompt || []).map((p) => p.text || "").join("\n");

    if (text.includes("edit-file")) {
      const target = path.join(cwd, "README.md");
      const prev = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
      fs.writeFileSync(target, prev + "\nautomated change\n", "utf8");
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
            misfire_policy: None,
            disable_after_ms: None,
            max_runs: Some(50),
        },
    )
    .await
    .unwrap();

    let snap1 = agent_automation_snapshot(&host, "main", false).await.unwrap();
    assert_eq!(snap1.host.active_schedules, 1);
    assert!(snap1.host.boot_service_registered);
    let service_file = snap1.host.boot_service_path.as_ref().unwrap().0.clone();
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

    //Turning off autoStartService in settings unregisters the OS boot service immediately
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::AllowAll,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Hourly { minute: 0, time_zone: "UTC".into() },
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
                prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
                prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
                misfire_policy: None,
                disable_after_ms: None,
                max_runs: None,
            },
        )
        .unwrap();

    let r1 = agent_automation_run_now(&host, "main", same_task_auto.id.clone()).await.unwrap();
    wait_until("headless SameTask run 1 finished", || {
        host.automations
            .runs(Some(&root), Some(&same_task_auto.id), None, None)
            .runs
            .first()
            .is_some_and(|r| r.status == AutomationRunStatus::Completed)
    })
    .await;

    let r2 = agent_automation_run_now(&host, "main", same_task_auto.id.clone()).await.unwrap();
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "edit-file".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "edit-file".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "ask-permission".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "deferred follow-up".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "loop check".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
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
            prompt: AgentPrompt { text: "clean-run".into(), files: vec![], images: vec![] },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            provider: "mock-acp".into(),
            config: vec![],
            permissions: AutomationPermissionMode::Assisted,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Manual,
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

    let paths = ide_host::daemon::paths_for(&server_home, &home, &project.to_string_lossy()).unwrap();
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
