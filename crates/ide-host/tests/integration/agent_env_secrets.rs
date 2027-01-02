//! Values of agents' environment variables live in the credential store; agent files keep only their names.

use crate::common;

use ide_host::Host;
use ide_ssh::secrets::testing::{files_containing, use_memory_store};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const VALUE: &str = "agent-env-value-5b2d81";

fn host(dir: &Path) -> Arc<Host> {
    Arc::new(Host::new(common::host_config(dir)))
}

fn open(host: &Host, tmp: &tempfile::TempDir) {
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    host.trust.decide(&root, true, false).unwrap();
    host.open_project("main", &root).unwrap();
}

async fn env_of(host: &Host, id: &str) -> BTreeMap<String, String> {
    let providers = ide_host::ops::agent::agent_providers(host, "main").await.unwrap();
    providers.into_iter().find(|p| p.id == id).unwrap_or_else(|| panic!("{id}")).env
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_environment_values_stay_out_of_agent_files() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let host = host(tmp.path());
    open(&host, &tmp);
    let env = BTreeMap::from([("ANTHROPIC_API_KEY".to_owned(), VALUE.to_owned())]);
    ide_host::ops::agent::agent_set_env(&host, "main", "claude".into(), env.clone()).unwrap();
    ide_host::ops::agent::agent_custom_save(
        &host,
        "main",
        ide_agent::CustomAgentInput {
            id: "mine".into(),
            name: "Mine".into(),
            base: None,
            command: "/opt/mine".into(),
            args: vec![],
            env: env.clone(),
            icon: None,
            icon_dark: None,
        },
    )
    .await
    .unwrap();
    host.close_project("main");
    assert_eq!(files_containing(tmp.path(), VALUE), Vec::<PathBuf>::new());

    let host = self::host(tmp.path());
    open(&host, &tmp);
    assert_eq!(env_of(&host, "claude").await, env);
    assert_eq!(env_of(&host, "mine").await, env);
    ide_host::ops::agent::agent_custom_remove(&host, "main", "mine".into()).await.unwrap();
    ide_host::ops::agent::agent_set_env(&host, "main", "claude".into(), BTreeMap::new()).unwrap();
    assert_eq!(host.agent_secrets.keys("agent/"), Vec::<String>::new());
    host.close_project("main");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn values_in_agent_files_move_to_the_credential_store() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("config/agents")).unwrap();
    std::fs::write(
        tmp.path().join("config/agents/mine.toml"),
        format!("command = \"/opt/mine\"\n[env]\nTOKEN = \"{VALUE}\"\n"),
    )
    .unwrap();
    let host = host(tmp.path());
    open(&host, &tmp);
    // Opening reads no credential: the values move once the agents' environment is first read.
    assert_eq!(env_of(&host, "mine").await, BTreeMap::from([("TOKEN".to_owned(), VALUE.to_owned())]));
    assert_eq!(files_containing(tmp.path(), VALUE), Vec::<PathBuf>::new());
    host.close_project("main");
}
