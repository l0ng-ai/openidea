//! Remote work over SSH: SFTP deployment ([`deploy`], [`mapping`]) and run
//! configurations on run targets ([`target`]; Docker and Compose ones in [`docker`], WSL
//! ones in [`wsl`]).

pub mod container_tunnel;
pub mod delve;
pub mod deploy;
pub mod devcontainer;
pub mod docker;
pub mod import;
pub mod local_writes;
pub mod mapping;
pub mod server_install;
pub mod service;
pub mod target;
pub mod upload;
mod versions;
pub mod wsl;

pub use deploy::{
    Deployment, DeploymentCoverage, SyncAction, SyncEntry, SyncStatus, SyncStep, TransferError, TransferReport,
    coverage,
};
pub use mapping::{Excludes, Mappings, ResolvedMapping};
pub use service::{DeployedPath, DeploymentRoot, RemoteService, default_targets};
pub use target::{RemoteDebug, RemoteRuns, RemoteStart};

pub mod plugin_target;
