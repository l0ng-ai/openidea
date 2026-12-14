use super::{CURRENT, MockHost, State, current};
use crate::Error;
use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;

/// A stream opened by the plugin, retained even after close or drop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MockIpcConnection {
    pub id: u64,
    pub name: String,
    pub expanded_name: String,
    /// Successful writes, in order.
    pub writes: Vec<Vec<u8>>,
    /// Requested `(max_bytes, timeout_ms)` pairs, including empty reads.
    pub reads: Vec<(u32, u32)>,
    /// The plugin closed or dropped its handle.
    pub closed: bool,
}

type Handler = Rc<RefCell<dyn FnMut(u64, &[u8]) -> Result<Vec<u8>, Error>>>;

#[derive(Default)]
struct Stream {
    incoming: VecDeque<u8>,
    peer_closed: bool,
}

#[derive(Default)]
pub(super) struct Ipc {
    env: Env,
    peers: BTreeMap<String, Handler>,
    refuse_unserved: bool,
    open: BTreeMap<u64, Stream>,
    history: Vec<MockIpcConnection>,
}

impl Ipc {
    fn stream(&mut self, id: u64) -> Result<&mut Stream, Error> {
        self.open.get_mut(&id).ok_or_else(|| Error::NotFound("IPC connection".into()))
    }
}

impl MockHost {
    /// Sets the mock's HOME, TMPDIR and XDG_RUNTIME_DIR before registering peers.
    /// Defaults to /home/mock, /tmp and /run/user/1000, independent of the test process.
    pub fn set_ipc_env(&self, home: &str, tmpdir: Option<&str>, xdg_runtime_dir: Option<&str>) {
        self.state.borrow_mut().ipc.env =
            Env { home: home.into(), tmpdir: tmpdir.map(str::to_owned), runtime: xdg_runtime_dir.map(str::to_owned) };
    }

    /// Serves new connections to this socket or pipe. Each write calls the handler
    /// with the connection id and bytes. Its reply is queued, or its error fails the write.
    ///
    /// # Panics
    /// Panics if the peer name is invalid or cannot be expanded in the mock environment.
    pub fn on_ipc(&self, name: &str, handler: impl FnMut(u64, &[u8]) -> Result<Vec<u8>, Error> + 'static) {
        let ipc = &mut self.state.borrow_mut().ipc;
        let name = ipc.env.expand(name, false).expect("invalid mock IPC peer name");
        ipc.peers.insert(name, Rc::new(RefCell::new(handler)));
    }

    /// Makes connections without a registered peer fail. By default they echo writes.
    pub fn refuse_unserved_ipc(&self) {
        self.state.borrow_mut().ipc.refuse_unserved = true;
    }

    /// Queues unsolicited bytes for the plugin to read.
    pub fn push_ipc(&self, connection: u64, bytes: &[u8]) -> Result<(), Error> {
        let mut state = self.state.borrow_mut();
        let stream = state.ipc.stream(connection)?;
        if stream.peer_closed {
            return Err(Error::NotFound("IPC peer".into()));
        }
        stream.incoming.extend(bytes);
        Ok(())
    }

    /// Closes the peer. Reads drain queued bytes before returning EOF.
    pub fn close_ipc(&self, connection: u64) -> Result<(), Error> {
        self.state.borrow_mut().ipc.stream(connection)?.peer_closed = true;
        Ok(())
    }

    /// All connections in opening order.
    pub fn ipc_connections(&self) -> Vec<MockIpcConnection> {
        self.state.borrow().ipc.history.clone()
    }
}

pub struct ConnectionRes {
    index: usize,
    owner: Rc<RefCell<State>>,
    peer: Option<Handler>,
}

impl Drop for ConnectionRes {
    fn drop(&mut self) {
        let _ = ipc_close(self);
    }
}

pub fn ipc_connect(name: &str) -> Result<ConnectionRes, Error> {
    validate(name, false)?;
    current::with(|s| {
        let ipc = &mut s.ipc;
        let expanded = ipc.env.expand(name, false);
        let grants = s.capabilities.iter().filter_map(|g| g.trim().strip_prefix("ipc:"));
        let granted = grants.map(str::trim).any(|pattern| {
            // Capability::covers accepts identical strings even if expansion will fail.
            pattern == name || matches!((ipc.env.expand(pattern, true), &expanded), (Ok(p), Ok(n)) if covers(&p, n))
        });
        if !granted {
            return Err(Error::Denied(format!("ipc:{name}")));
        }
        let expanded_name = expanded?;
        if ipc.open.len() >= 8 {
            return Err(Error::Invalid("at most eight IPC connections".into()));
        }
        let peer = ipc.peers.get(&expanded_name).cloned();
        if peer.is_none() && ipc.refuse_unserved {
            return Err(Error::Failed(format!("no IPC peer listening at {expanded_name}")));
        }
        let index = ipc.history.len();
        let id = index as u64 + 1;
        ipc.open.insert(id, Stream::default());
        ipc.history.push(MockIpcConnection {
            id,
            name: name.into(),
            expanded_name,
            writes: Vec::new(),
            reads: Vec::new(),
            closed: false,
        });
        let owner = CURRENT.with(|c| c.borrow().as_ref().unwrap().clone());
        Ok(ConnectionRes { index, owner, peer })
    })
}

pub fn ipc_write(c: &ConnectionRes, bytes: &[u8]) -> Result<(), Error> {
    if bytes.len() > 1 << 20 {
        return Err(Error::Invalid("at most 1 MiB".into()));
    }
    let id = {
        let ipc = &mut c.owner.borrow_mut().ipc;
        let id = ipc.history[c.index].id;
        if ipc.stream(id)?.peer_closed {
            return Err(Error::Failed("IPC peer closed".into()));
        }
        id
    };
    // A peer can call back into the SDK. Release the host borrow before invoking it.
    let reply = match &c.peer {
        Some(peer) => {
            let mut handle = peer.try_borrow_mut().map_err(|_| Error::Failed("IPC peer busy".into()))?;
            Some(handle(id, bytes)?)
        }
        None => None,
    };
    let ipc = &mut c.owner.borrow_mut().ipc;
    ipc.stream(id)?.incoming.extend(reply.as_deref().unwrap_or(bytes));
    ipc.history[c.index].writes.push(bytes.to_vec());
    Ok(())
}

pub fn ipc_read(c: &ConnectionRes, max: u32, timeout: u32) -> Result<Vec<u8>, Error> {
    let ipc = &mut c.owner.borrow_mut().ipc;
    let data = &mut ipc.stream(ipc.history[c.index].id)?.incoming;
    let count = data.len().min(max as usize).min(1 << 20);
    let bytes = data.drain(..count).collect();
    ipc.history[c.index].reads.push((max, timeout));
    Ok(bytes)
}

pub fn ipc_close(c: &ConnectionRes) -> Result<(), Error> {
    let ipc = &mut c.owner.borrow_mut().ipc;
    let record = &mut ipc.history[c.index];
    ipc.open.remove(&record.id);
    record.closed = true;
    Ok(())
}

// The SDK builds outside the IDE workspace. Mirror ide-extension's IPC rules
// with explicit mock values in place of the project machine's environment.
struct Env {
    home: String,
    tmpdir: Option<String>,
    runtime: Option<String>,
}

impl Default for Env {
    fn default() -> Self {
        Self { home: "/home/mock".into(), tmpdir: Some("/tmp".into()), runtime: Some("/run/user/1000".into()) }
    }
}

impl Env {
    fn expand(&self, name: &str, pattern: bool) -> Result<String, Error> {
        validate(name, pattern)?;
        for (key, base) in [
            ("~/", Some(self.home.as_str())),
            ("$TMPDIR/", self.tmpdir.as_deref()),
            ("$XDG_RUNTIME_DIR/", self.runtime.as_deref()),
        ] {
            if let Some(rest) = name.strip_prefix(key) {
                let base = base.ok_or_else(|| Error::Invalid(format!("{key} is not set")))?;
                let expanded = format!("{}/{rest}", base.trim_end_matches('/'));
                validate(&expanded, pattern)?;
                return Ok(expanded);
            }
        }
        Ok(name.into())
    }
}

const PIPE: &str = r"\\.\pipe\";

fn validate(name: &str, pattern: bool) -> Result<(), Error> {
    let pipe = name.strip_prefix(PIPE);
    let unix = ["/", "~/", "$TMPDIR/", "$XDG_RUNTIME_DIR/"].iter().any(|p| name.starts_with(p));
    let mut parts = pipe.unwrap_or(name).split(if pipe.is_some() { '\\' } else { '/' });
    let last = parts.next_back().unwrap_or_default();
    if !(pipe.is_some() || unix)
        || name.len() > 4096
        || name.contains(['\0', '?'])
        || matches!(last, "" | "." | "..")
        || parts.any(|p| matches!(p, "." | "..") || p.contains('*'))
        || (!pattern && last.contains('*'))
    {
        return Err(Error::Invalid("ipc: use an absolute socket path or named pipe".into()));
    }
    Ok(())
}

fn covers(pattern: &str, name: &str) -> bool {
    let separator = if pattern.starts_with(PIPE) { '\\' } else { '/' };
    let (Some((base, pattern)), Some((parent, name))) = (pattern.rsplit_once(separator), name.rsplit_once(separator))
    else {
        return false;
    };
    if base != parent {
        return false;
    }
    let Some((prefix, tail)) = pattern.split_once('*') else { return name == pattern };
    let Some(mut rest) = name.strip_prefix(prefix) else { return false };
    let mut pieces = tail.split('*');
    let suffix = pieces.next_back().unwrap_or_default();
    for piece in pieces {
        let Some((_, after)) = rest.split_once(piece) else { return false };
        rest = after;
    }
    rest.ends_with(suffix)
}
