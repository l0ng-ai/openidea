//! Private board endpoint, started on the first member session of a project.
//! Its bearer credentials belong to live agent peers and never enter IDE MCP discovery.

use crate::machines::SwarmForward;
use crate::{AgentManager, McpNonceOwner, McpSessionNonceGuard, Task, TaskRemote};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_jsonrpc::Peer;
use ide_mcp::{McpServer, SessionTools, Tool, ToolCallError};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, Weak};

pub(super) const NAME: &str = "OpenIDEASwarm";

#[derive(Default)]
pub(super) struct SwarmMcp {
    manager: OnceLock<Weak<AgentManager>>,
    listener: Mutex<Weak<McpServer>>,
    sessions: Arc<Mutex<HashMap<String, McpNonceOwner>>>,
}

impl SwarmMcp {
    pub(super) fn attach(&self, manager: &Arc<AgentManager>) {
        self.manager.get_or_init(|| Arc::downgrade(manager));
    }

    pub(super) fn manager(&self) -> Option<Arc<AgentManager>> {
        self.manager.get()?.upgrade()
    }

    pub(super) fn clear(&self) {
        self.sessions.lock().clear();
        *self.listener.lock() = Weak::new();
    }

    fn listener(&self, runtime: &tokio::runtime::Handle) -> IdeResult<Arc<McpServer>> {
        let mut listener = self.listener.lock();
        if let Some(server) = listener.upgrade() {
            return Ok(server);
        }
        let manager = self.manager.get().ok_or_else(|| IdeError::unavailable("Swarm is unavailable"))?;
        let registry = Arc::new(Board(manager.clone()));
        let server =
            Arc::new(McpServer::start_private(registry, runtime).map_err(|e| IdeError::unavailable(e.to_string()))?);
        *listener = Arc::downgrade(&server);
        Ok(server)
    }
}

struct Board(Weak<AgentManager>);

impl Board {
    fn member(&self, token: &str) -> Option<(Arc<AgentManager>, String)> {
        let manager = self.0.upgrade()?;
        let id = {
            let sessions = manager.shared.swarm_mcp.sessions.lock();
            let owner = sessions.get(token)?;
            if owner.peer.is_closed() {
                return None;
            }
            owner.task_id.clone()
        };
        manager.active_swarm_member(&id).then_some((manager, id))
    }
}

impl SessionTools for Board {
    fn name(&self) -> &'static str {
        NAME
    }

    fn accepts(&self, credential: &str) -> bool {
        self.member(credential).is_some()
    }

    fn tools(&self) -> Vec<Tool> {
        crate::swarm::tool_schemas()
            .into_iter()
            .map(|(name, desc, input_schema, read_only)| Tool {
                name: name.into(),
                description: desc.into(),
                input_schema,
                output_schema: None,
                read_only,
                destructive: false,
            })
            .collect()
    }

    fn call(&self, token: &str, name: &str, args: Value, cancel: CancellationToken) -> Result<String, ToolCallError> {
        let (manager, id) = self.member(token).ok_or_else(|| ToolCallError::Failed("Swarm session expired".into()))?;
        if cancel.is_cancelled() {
            return Err(ToolCallError::Failed(IdeError::cancelled().message));
        }
        manager
            .shared
            .runtime
            .block_on(manager.swarm_tool(&id, name, args))
            .map_err(|e| ToolCallError::Failed(e.message))
    }
}

pub(super) struct SwarmSession {
    _credential: Arc<McpSessionNonceGuard>,
    forward: Option<SwarmForward>,
    server: Arc<McpServer>,
}

impl Drop for SwarmSession {
    fn drop(&mut self) {
        if let Some(forward) = &self.forward {
            self.server.remove_forwarded_port(forward.port);
        }
    }
}

impl Task {
    pub(super) async fn open_swarm_mcp(
        &self,
        peer: &Peer,
        remote: Option<&TaskRemote>,
        init: &crate::acp::Negotiated,
        driver: crate::provider::Driver,
    ) -> IdeResult<(Value, SwarmSession)> {
        let private = &self.shared.swarm_mcp;
        let server = private.listener(&self.shared.runtime)?;
        let credential = McpSessionNonceGuard::issue(&private.sessions, &self.id, peer)
            .map_err(|e| IdeError::internal(e.to_string()))?;
        // Native Codex supports streamable HTTP in its thread configuration.
        let http = init.mcp("http") || driver == crate::provider::Driver::Codex;
        let forward = if let Some(remote) = remote {
            if !http {
                return Err(IdeError::unavailable("This agent needs HTTP MCP support to join a Swarm over SSH"));
            }
            let machines = self
                .shared
                .machines
                .read()
                .clone()
                .ok_or_else(|| IdeError::unavailable("SSH machines are unavailable"))?;
            let forward = machines.forward_swarm(&remote.machine, server.port()).await?;
            server.accept_forwarded_port(forward.port);
            Some(forward)
        } else {
            None
        };
        let port = forward.as_ref().map_or(server.port(), |f| f.port);
        let entry = if http {
            json!({
                "type": "http", "name": NAME, "url": format!("http://127.0.0.1:{port}/mcp"),
                "headers": [{ "name": "Authorization", "value": format!("Bearer {}", credential.nonce) }],
            })
        } else if init.mcp_stdio() {
            let exe = std::env::current_exe().map_err(|e| IdeError::internal(e.to_string()))?;
            json!({
                "name": NAME, "command": exe, "args": [ide_mcp::SWARM_STDIO_FLAG],
                "env": [
                    { "name": ide_mcp::SWARM_PORT_ENV, "value": port.to_string() },
                    { "name": ide_mcp::SWARM_TOKEN_ENV, "value": credential.nonce },
                ],
            })
        } else {
            return Err(IdeError::unavailable("This agent needs MCP support to join a Swarm"));
        };
        Ok((entry, SwarmSession { _credential: credential, forward, server }))
    }
}
