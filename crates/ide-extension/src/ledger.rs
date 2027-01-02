//! The grant ledger (plan 4.6): which capabilities the user granted to which
//! plugin, saved as `grants.json` next to the installed plugins.
//!
//! - Installed plugins are keyed by id and remember the version and package
//!   hash they were confirmed for. An update that needs no new capability is
//!   accepted silently; one that does must be confirmed again.
//! - Linked development plugins and project plugins (`.openidea/plugins/*`)
//!   are keyed by their directory, not by hash, so rebuilding does not ask
//!   again; new capabilities still do.
//! - `process:<program>` grants record the program's absolute path and file
//!   hash at grant time. Calls use that path, never a `PATH` lookup, and fail
//!   when the file changed (re-confirmation needed).
//! - `plugin:<api>` grants record what the API could do when it was granted: one that
//!   can do more since (the plugin exposing it was updated) must be granted again.
//! - `java.agent` grants record the agent jar's path and hash the same way;
//!   a launch adds the agent only while the jar still has that hash.

use crate::capability::{Capability, Risk};
use crate::plugin_api::ApiTerms;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

pub const LEDGER_FILE: &str = "grants.json";
const FORMAT: u32 = 1;

/// Whose grant an entry is.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Subject {
    /// Installed under the plugins directory, by plugin id.
    Installed(String),
    /// A linked development plugin or a project plugin, by package directory.
    Path(PathBuf),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryGrant {
    pub path: PathBuf,
    /// blake3 of the file when granted.
    pub hash: String,
    /// Display only. Grants written before executable reviews lack these details.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info: Option<BinaryInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryInfo {
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub approved_ms: u64,
}

impl BinaryGrant {
    pub fn same_file(&self, other: &Self) -> bool {
        self.path == other.path && self.hash == other.hash
    }
}

// Earlier ledgers stored one host per capability. Never split legacy strings:
// one old approval must not turn into several new approvals.
fn read_setting_hosts<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, BTreeSet<String>>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Hosts {
        One(String),
        Many(BTreeSet<String>),
    }
    let records = BTreeMap::<String, Hosts>::deserialize(deserializer)?;
    Ok(records
        .into_iter()
        .map(|(cap, hosts)| {
            (
                cap,
                match hosts {
                    Hosts::One(host) => BTreeSet::from([host]),
                    Hosts::Many(set) => set,
                },
            )
        })
        .collect())
}

/// The exact remote machine an SSH host grant belongs to (`ssh.sftp` / `ssh.exec`).
/// Storing `host`, `port`, and `user` alongside the configuration `id` ensures editing
/// a saved SSH configuration to point at a different machine invalidates prior approval.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHostGrant {
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub user: String,
}

impl SshHostGrant {
    pub fn new(host: &str, port: Option<u16>, user: &str) -> Self {
        Self { host: host.trim().to_owned(), port, user: user.trim().to_owned() }
    }

    pub fn matches(&self, host: &str, port: Option<u16>, user: &str) -> bool {
        self.host == host.trim() && self.port == port && self.user == user.trim()
    }

    /// `user@host:port` display label for the granted machine.
    pub fn label(&self) -> String {
        let mut s = String::new();
        if !self.user.is_empty() {
            s.push_str(&self.user);
            s.push('@');
        }
        s.push_str(&self.host);
        if let Some(p) = self.port {
            s.push_str(&format!(":{p}"));
        }
        s
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub plugin_id: String,
    /// The version and package hash the user confirmed (installed plugins).
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub package_hash: String,
    /// The user confirmed the plugin (the install page or the project-plugin prompt).
    #[serde(default)]
    pub confirmed: bool,
    /// Granted capabilities (`project.read`, `net:x`, …).
    #[serde(default)]
    pub granted: BTreeSet<String>,
    /// Exact hosts approved through `net:ask`, separate from manifest grants.
    #[serde(default)]
    pub net_hosts: BTreeSet<String>,
    /// Saved SSH configuration id → approved machine (`host`, `port`, `user`) for `ssh.sftp` / `ssh.exec`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ssh_hosts: BTreeMap<String, SshHostGrant>,
    /// Hosts approved for `net:setting:<key>` / `net.http:setting:<key>`
    /// grants, keyed by the grant: the user approved the value in Settings.
    #[serde(default, deserialize_with = "read_setting_hosts")]
    pub setting_hosts: BTreeMap<String, BTreeSet<String>>,
    /// Folder paths approved for `fs.read:setting:<key>` grants, keyed by the grant:
    /// the user approved the value in Settings.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub setting_fs_paths: BTreeMap<String, String>,
    /// Optional capabilities the user declined (not asked again until re-confirmed).
    #[serde(default)]
    pub declined: BTreeSet<String>,
    /// `process:<program>` → the program confirmed for it.
    #[serde(default)]
    pub binaries: BTreeMap<String, BinaryGrant>,
    /// Project root → process grant → the executable approved for that project.
    #[serde(default)]
    pub project_binaries: BTreeMap<PathBuf, BTreeMap<String, BinaryGrant>>,
    /// Explicit global executable choices, retained for the next re-approval.
    #[serde(default)]
    pub program_choices: BTreeMap<String, PathBuf>,
    /// API id → what the user agreed to for its `plugin:<api>` grant.
    #[serde(default)]
    pub apis: BTreeMap<String, ApiTerms>,
    /// Migrated from 0.1: capabilities not granted yet are asked for on first
    /// use instead of blocking the plugin from loading.
    #[serde(default)]
    pub ask_on_use: bool,
}

impl Grant {
    pub fn has(&self, cap: &Capability) -> bool {
        self.granted.iter().filter_map(|s| s.parse::<Capability>().ok()).any(|g| g.covers(cap))
    }

    /// [`has`](Self::has), and for `plugin:<api>` that the grant covers the API as it is now
    /// (`apis`: API id → its terms).
    pub fn allows(&self, cap: &Capability, apis: &BTreeMap<String, ApiTerms>) -> bool {
        self.has(cap)
            && match cap {
                Capability::PluginApi(id) => {
                    self.apis.get(id).zip(apis.get(id)).is_some_and(|(agreed, now)| agreed.cover(now))
                }
                _ => true,
            }
    }
}

/// What a plugin (in its current form) needs, to compare with its grant.
#[derive(Clone, Debug)]
pub struct Request<'a> {
    pub subject: Subject,
    pub plugin_id: &'a str,
    pub version: &'a str,
    pub package_hash: &'a str,
    pub required: Vec<Capability>,
    pub optional: Vec<Capability>,
    /// API id → its terms now, for the `plugin:<api>` ones among them.
    pub apis: BTreeMap<String, ApiTerms>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    /// Load with these capabilities. `pending` required ones are asked for when
    /// the plugin is first used (plugins migrated from 0.1 only).
    Allowed { granted: Vec<Capability>, pending: Vec<Capability> },
    /// Ask the user first. `new` lists what was never granted (all of it on first use).
    NeedsConfirmation { new: Vec<Capability>, first_time: bool },
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    #[serde(default)]
    format: u32,
    /// The one-time migration from 0.1 ("declared means granted") ran.
    #[serde(default)]
    migrated: bool,
    #[serde(default)]
    grants: Vec<(Subject, Grant)>,
}

/// The ledger, loaded into memory; [`Ledger::save`] writes it atomically.
#[derive(Debug, Default)]
pub struct Ledger {
    path: Option<PathBuf>,
    migrated: bool,
    grants: BTreeMap<Subject, Grant>,
}

impl Ledger {
    /// Loads `<dir>/grants.json`; a missing or unreadable file gives an empty
    /// ledger with `needs_migration()` true.
    pub fn load(dir: &Path) -> Self {
        let path = dir.join(LEDGER_FILE);
        let file: Option<File> = std::fs::read_to_string(&path).ok().and_then(|s| match serde_json::from_str(&s) {
            Ok(f) => Some(f),
            Err(e) => {
                tracing::warn!("{}: {e}; starting with an empty grant ledger", path.display());
                None
            }
        });
        let existed = file.is_some();
        let file = file.unwrap_or_default();
        Self { path: Some(path), migrated: file.migrated || existed, grants: file.grants.into_iter().collect() }
    }

    pub fn in_memory() -> Self {
        Self { path: None, migrated: true, grants: BTreeMap::new() }
    }

    pub fn save(&self) -> std::io::Result<()> {
        let Some(path) = &self.path else { return Ok(()) };
        let file = File {
            format: FORMAT,
            migrated: self.migrated,
            grants: self.grants.iter().map(|(s, g)| (s.clone(), g.clone())).collect(),
        };
        let json = serde_json::to_string_pretty(&file).map_err(std::io::Error::other)?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, path)
    }

    pub fn get(&self, subject: &Subject) -> Option<&Grant> {
        self.grants.get(subject)
    }

    pub fn remove(&mut self, subject: &Subject) -> Option<Grant> {
        self.grants.remove(subject)
    }

    /// Puts back an earlier state of `subject`'s grant (`None`: none), e.g.
    /// after rolling back an update.
    pub fn restore(&mut self, subject: &Subject, grant: Option<Grant>) {
        match grant {
            Some(g) => {
                self.grants.insert(subject.clone(), g);
            }
            None => {
                self.grants.remove(subject);
            }
        }
    }

    /// The one-time migration of 0.1's "declared means granted" has not run yet.
    pub fn needs_migration(&self) -> bool {
        !self.migrated
    }

    /// Migrates plugins installed before the ledger existed: low-risk
    /// capabilities are granted, the rest are asked on first use.
    pub fn migrate(&mut self, installed: &[Request<'_>]) {
        for req in installed {
            let granted: BTreeSet<String> =
                req.required.iter().chain(&req.optional).filter(|c| c.auto_migrates()).map(|c| c.to_string()).collect();
            self.grants.entry(req.subject.clone()).or_insert_with(|| Grant {
                plugin_id: req.plugin_id.to_owned(),
                version: req.version.to_owned(),
                package_hash: req.package_hash.to_owned(),
                confirmed: true,
                granted,
                ask_on_use: true,
                ..Grant::default()
            });
        }
        self.migrated = true;
    }

    /// Compares what the plugin needs with what was granted.
    pub fn decide(&mut self, req: &Request<'_>) -> Decision {
        self.decide_with_change(req).0
    }

    /// Like [`decide`](Self::decide), also reporting whether the ledger was mutated.
    pub fn decide_with_change(&mut self, req: &Request<'_>) -> (Decision, bool) {
        let Some(grant) = self.grants.get_mut(&req.subject) else {
            return (Decision::NeedsConfirmation { new: req.required.clone(), first_time: true }, false);
        };
        let mut changed = false;
        if !grant.net_hosts.is_empty() && !req.required.iter().chain(&req.optional).any(|c| c == &Capability::NetAsk) {
            grant.net_hosts.clear();
            changed = true;
        }
        if !grant.ssh_hosts.is_empty()
            && !req.required.iter().chain(&req.optional).any(|c| matches!(c, Capability::SshSftp | Capability::SshExec))
        {
            grant.ssh_hosts.clear();
            changed = true;
        }
        if retain_setting_hosts(grant, req) {
            changed = true;
        }
        if retain_setting_fs_paths(grant, req) {
            changed = true;
        }
        if !grant.confirmed {
            return (Decision::NeedsConfirmation { new: req.required.clone(), first_time: true }, changed);
        }
        let new: Vec<Capability> = req.required.iter().filter(|c| !grant.allows(c, &req.apis)).cloned().collect();
        if !new.is_empty() && !grant.ask_on_use {
            return (Decision::NeedsConfirmation { new, first_time: false }, changed);
        }
        // Same or fewer needs: accept an update silently (plan 4.6).
        if grant.version != req.version || grant.package_hash != req.package_hash {
            grant.version = req.version.to_owned();
            grant.package_hash = req.package_hash.to_owned();
            changed = true;
        }
        let granted =
            req.required.iter().chain(&req.optional).filter(|c| grant.allows(c, &req.apis)).cloned().collect();
        (Decision::Allowed { granted, pending: new }, changed)
    }

    /// Records the user's confirmation: `required` plus the accepted optional capabilities.
    pub fn confirm(
        &mut self,
        req: &Request<'_>,
        accepted_optional: &[Capability],
        binaries: BTreeMap<String, BinaryGrant>,
    ) {
        let grant = self.grants.entry(req.subject.clone()).or_default();
        let had_ssh_exec = grant.has(&Capability::SshExec);
        if !req.required.iter().chain(&req.optional).any(|c| c == &Capability::NetAsk) {
            grant.net_hosts.clear();
        }
        if !req.required.iter().chain(&req.optional).any(|c| matches!(c, Capability::SshSftp | Capability::SshExec)) {
            grant.ssh_hosts.clear();
        }
        retain_setting_hosts(grant, req);
        retain_setting_fs_paths(grant, req);
        grant.plugin_id = req.plugin_id.to_owned();
        grant.version = req.version.to_owned();
        grant.package_hash = req.package_hash.to_owned();
        grant.confirmed = true;
        grant.ask_on_use = false;
        for cap in req.required.iter().chain(accepted_optional) {
            grant.granted.insert(cap.to_string());
            if let Capability::PluginApi(id) = cap
                && let Some(terms) = req.apis.get(id)
            {
                grant.apis.insert(id.clone(), terms.clone());
            }
        }
        // Newly granting `ssh.exec` must not inherit hosts previously approved only for SFTP.
        if !had_ssh_exec && grant.has(&Capability::SshExec) {
            grant.ssh_hosts.clear();
        }
        for cap in &req.optional {
            let s = cap.to_string();
            if accepted_optional.contains(cap) {
                grant.declined.remove(&s);
            } else if !req.required.contains(cap) {
                revoke_capability(grant, cap);
                grant.declined.insert(s);
            }
        }
        grant.binaries.extend(binaries);
    }

    /// Grants or revokes one capability (Settings › Plugins › permissions).
    pub fn set(&mut self, subject: &Subject, cap: &Capability, granted: bool) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        let s = cap.to_string();
        if granted {
            let had_ssh_exec = grant.has(&Capability::SshExec);
            grant.declined.remove(&s);
            let inserted = grant.granted.insert(s);
            // Newly enabling `ssh.exec` requires re-confirming each host.
            if !had_ssh_exec && cap == &Capability::SshExec {
                grant.ssh_hosts.clear();
            }
            inserted
        } else {
            if matches!(cap, Capability::PluginApi(_)) {
                // An answer: it is not asked for again.
                grant.declined.insert(s);
            }
            revoke_capability(grant, cap)
        }
    }

    /// Records what the user agreed to for a `plugin:<api>` grant.
    pub fn set_api_terms(&mut self, subject: &Subject, api: &str, terms: ApiTerms) {
        if let Some(grant) = self.grants.get_mut(subject) {
            grant.apis.insert(api.to_owned(), terms);
        }
    }

    /// Remembers one exact host without granting a manifest capability.
    pub fn remember_net_host(&mut self, subject: &Subject, host: &str) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        if !grant.confirmed || !grant.has(&Capability::NetAsk) || host.contains('*') {
            return false;
        }
        grant.net_hosts.insert(host.to_owned())
    }

    pub fn forget_net_host(&mut self, subject: &Subject, host: &str) -> bool {
        self.grants.get_mut(subject).is_some_and(|g| g.net_hosts.remove(host))
    }

    /// Remembers one saved SSH configuration approved for this plugin, bound to its
    /// `host`, `port`, and `user`.
    pub fn remember_ssh_host(&mut self, subject: &Subject, host_id: &str, target: SshHostGrant) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        if !grant.confirmed
            || host_id.is_empty()
            || !(grant.has(&Capability::SshSftp) || grant.has(&Capability::SshExec))
        {
            return false;
        }
        let prev = grant.ssh_hosts.insert(host_id.to_owned(), target.clone());
        prev.as_ref() != Some(&target)
    }

    pub fn forget_ssh_host(&mut self, subject: &Subject, host_id: &str) -> bool {
        self.grants.get_mut(subject).is_some_and(|g| g.ssh_hosts.remove(host_id).is_some())
    }

    /// Remembers the host the user approved for a `net:setting:` grant: it
    /// covers requests only while the setting still holds it.
    pub fn remember_setting_host(&mut self, subject: &Subject, cap: &Capability, host: &str) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        if !grant.confirmed || !grant.has(cap) || host.contains('*') {
            return false;
        }
        grant.setting_hosts.entry(cap.to_string()).or_default().insert(host.to_owned());
        true
    }

    pub fn retain_setting_hosts(&mut self, subject: &Subject, cap: &Capability, keep: &BTreeSet<String>) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        let key = cap.to_string();
        let Some(hosts) = grant.setting_hosts.get_mut(&key) else { return false };
        let before = hosts.len();
        hosts.retain(|host| keep.contains(host));
        let changed = before != hosts.len();
        if hosts.is_empty() {
            grant.setting_hosts.remove(&key);
        }
        changed
    }

    pub fn forget_setting_host(&mut self, subject: &Subject, cap: &Capability) -> bool {
        self.grants.get_mut(subject).is_some_and(|g| g.setting_hosts.remove(&cap.to_string()).is_some())
    }

    /// Remembers the folder path the user approved for a `fs.read:setting:` grant:
    /// it covers reads only while the setting still holds that exact path.
    pub fn remember_setting_fs_path(&mut self, subject: &Subject, cap: &Capability, path: &str) -> bool {
        let Some(grant) = self.grants.get_mut(subject) else { return false };
        if !grant.confirmed
            || !grant.has(cap)
            || !matches!(cap, Capability::FsReadSetting(_))
            || crate::valid_fs_setting_path(path).is_err()
        {
            return false;
        }
        grant.setting_fs_paths.insert(cap.to_string(), path.to_owned());
        true
    }

    pub fn forget_setting_fs_path(&mut self, subject: &Subject, cap: &Capability) -> bool {
        self.grants.get_mut(subject).is_some_and(|g| g.setting_fs_paths.remove(&cap.to_string()).is_some())
    }

    /// Records the program approved for a `process:` grant (or the jar of a `java.agent` one).
    pub fn set_binary(&mut self, subject: &Subject, cap: &Capability, binary: BinaryGrant) {
        if let Some(grant) = self.grants.get_mut(subject) {
            grant.binaries.insert(cap.to_string(), binary);
        }
    }

    /// The user's explicit global executable choice, if any.
    pub fn program_choice(&self, subject: &Subject, cap: &Capability) -> Option<&Path> {
        self.grants.get(subject)?.program_choices.get(&cap.to_string()).map(PathBuf::as_path)
    }
    /// Remembers or resets an explicit global executable choice after confirmation.
    pub fn set_program_choice(&mut self, subject: &Subject, cap: &Capability, path: Option<&Path>) {
        if let Some(grant) = self.grants.get_mut(subject) {
            if let Some(path) = path {
                grant.program_choices.insert(cap.to_string(), path.into());
            } else {
                grant.program_choices.remove(&cap.to_string());
            }
        }
    }

    /// Updates a project-specific program choice after user confirmation.
    pub fn set_project_binary(
        &mut self,
        subject: &Subject,
        cap: &Capability,
        root: &Path,
        binary: Option<BinaryGrant>,
    ) {
        if let Some(grant) = self.grants.get_mut(subject) {
            if let Some(binary) = binary {
                grant.project_binaries.entry(root.into()).or_default().insert(cap.to_string(), binary);
            } else if let Some(binaries) = grant.project_binaries.get_mut(root) {
                binaries.remove(&cap.to_string());
            }
        }
    }
    /// The project override when present, otherwise the global approved program.
    pub fn check_binary_in_project(
        &self,
        subject: &Subject,
        cap: &Capability,
        root: Option<&Path>,
    ) -> Result<PathBuf, String> {
        let grant = self.grants.get(subject).ok_or_else(|| format!("{cap} was not granted"))?;
        if !grant.has(cap) {
            return Err(format!("{cap} was not granted"));
        }
        if let Some(bin) = root.and_then(|root| grant.project_binaries.get(root)).and_then(|b| b.get(&cap.to_string()))
        {
            return match file_hash(&bin.path) {
                Ok(hash) if hash == bin.hash => Ok(bin.path.clone()),
                _ => Err(format!("{} changed or is missing; confirm {cap} again", bin.path.display())),
            };
        }
        self.check_binary(subject, cap)
    }

    /// Checks a `process:` grant at call time: the program confirmed for it,
    /// unchanged since. Errors name what to do.
    pub fn check_binary(&self, subject: &Subject, cap: &Capability) -> Result<PathBuf, String> {
        let Capability::Process(name) = cap else { return Err(format!("{cap} is not a process capability")) };
        let grant = self.grants.get(subject).ok_or_else(|| format!("{cap} was not granted"))?;
        let key = cap.to_string();
        if !grant.granted.contains(&key) {
            return Err(format!("{cap} was not granted"));
        }
        let bin = grant.binaries.get(&key).ok_or_else(|| format!("{cap}: no program was confirmed for {name}"))?;
        match file_hash(&bin.path) {
            Ok(hash) if hash == bin.hash => Ok(bin.path.clone()),
            Ok(_) => Err(format!(
                "{} changed since it was approved for {cap}; confirm the plugin's permissions again",
                bin.path.display()
            )),
            Err(e) => Err(format!("{}: {e}; confirm the plugin's permissions again", bin.path.display())),
        }
    }

    /// The program approved for a granted `process:` capability, without
    /// checking the file: whoever starts it verifies the hash then
    /// ([`check_binary`](Self::check_binary) or the pin's own check).
    pub fn pinned_binary(&self, subject: &Subject, cap: &Capability) -> Option<BinaryGrant> {
        let grant = self.grants.get(subject)?;
        let key = cap.to_string();
        if !grant.granted.contains(&key) {
            return None;
        }
        grant.binaries.get(&key).cloned()
    }
}

/// What a confirmation page shows: every capability with its risk, high risk first.
pub fn by_risk(caps: &[Capability]) -> Vec<(Risk, Vec<Capability>)> {
    let mut groups: BTreeMap<std::cmp::Reverse<Risk>, Vec<Capability>> = BTreeMap::new();
    for c in caps {
        groups.entry(std::cmp::Reverse(c.risk())).or_default().push(c.clone());
    }
    groups.into_iter().map(|(r, v)| (r.0, v)).collect()
}

/// Drops setting-derived hosts the manifest no longer asks for, like
/// `net_hosts` are dropped when `net:ask` is removed.
fn revoke_capability(grant: &mut Grant, cap: &Capability) -> bool {
    let s = cap.to_string();
    if let Capability::Net(host) = cap {
        return grant.net_hosts.remove(host) | grant.granted.remove(&s);
    }
    if cap == &Capability::NetAsk {
        grant.net_hosts.clear();
    }
    if matches!(cap, Capability::NetSetting { .. }) {
        grant.setting_hosts.remove(&s);
    }
    if matches!(cap, Capability::FsReadSetting(_)) {
        grant.setting_fs_paths.remove(&s);
    }
    if let Capability::PluginApi(id) = cap {
        grant.apis.remove(id);
    }
    if let Capability::Process(_) | Capability::JavaAgent = cap {
        grant.binaries.remove(&s);
        for binaries in grant.project_binaries.values_mut() {
            binaries.remove(&s);
        }
    }
    let removed = grant.granted.remove(&s);
    if matches!(cap, Capability::SshSftp | Capability::SshExec)
        && !grant.has(&Capability::SshSftp)
        && !grant.has(&Capability::SshExec)
    {
        grant.ssh_hosts.clear();
    }
    removed
}

fn retain_setting_hosts(grant: &mut Grant, req: &Request<'_>) -> bool {
    if grant.setting_hosts.is_empty() {
        return false;
    }
    let before = grant.setting_hosts.len();
    let declared: Vec<String> = req
        .required
        .iter()
        .chain(&req.optional)
        .filter(|c| matches!(c, Capability::NetSetting { .. }))
        .map(|c| c.to_string())
        .collect();
    grant.setting_hosts.retain(|cap, _| declared.contains(cap));
    grant.setting_hosts.len() != before
}

fn retain_setting_fs_paths(grant: &mut Grant, req: &Request<'_>) -> bool {
    if grant.setting_fs_paths.is_empty() {
        return false;
    }
    let before = grant.setting_fs_paths.len();
    let declared: Vec<String> = req
        .required
        .iter()
        .chain(&req.optional)
        .filter(|c| matches!(c, Capability::FsReadSetting(_)))
        .map(|c| c.to_string())
        .collect();
    grant.setting_fs_paths.retain(|cap, _| declared.contains(cap));
    grant.setting_fs_paths.len() != before
}

/// Pins an explicitly selected executable, retaining a multicall shim's filename.
pub fn approve_program(path: &Path) -> Result<BinaryGrant, String> {
    if !path.is_absolute() || !is_executable(path) {
        return Err("choose an absolute executable file".into());
    }
    let path = canonical_dir(path);
    let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    let hash = hash_file(file).map_err(|e| e.to_string())?;
    let millis =
        |time: std::time::SystemTime| time.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as u64);
    let info = Some(BinaryInfo {
        size: metadata.len(),
        modified_ms: metadata.modified().ok().and_then(millis),
        approved_ms: millis(std::time::SystemTime::now()).ok_or("invalid system clock")?,
    });
    Ok(BinaryGrant { path, hash, info })
}

/// Resolves a `process:` program to an absolute path once, at grant time:
/// absolute names are taken as is, others are looked up in `path_var`.
/// The directory is canonicalized but the file name kept as found: `cargo`,
/// `rustc` and friends are often links to a multicall shim (rustup, asdf,
/// mise) that picks the tool by the name it was invoked under — resolving the
/// link itself would start the shim with the tool's arguments. The grant
/// still pins the target's content: a hash read through a link reads the file
/// it points to, so relinking or replacing either still fails the
/// approved-file check.
pub fn resolve_program(name: &str, path_var: Option<&OsStr>) -> Result<PathBuf, String> {
    let candidate = Path::new(name);
    if candidate.is_absolute() {
        return if candidate.is_file() { Ok(candidate.to_path_buf()) } else { Err(format!("{name}: no such program")) };
    }
    let exts: Vec<String> = if cfg!(windows) {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into());
        let pathext: Vec<String> = pathext.split(';').filter(|e| !e.is_empty()).map(str::to_owned).collect();
        // A name given with its extension (`cargo.exe`) is looked up as written.
        let has_ext = candidate.extension().is_some_and(|e| {
            pathext.iter().any(|x| x.trim_start_matches('.').eq_ignore_ascii_case(&e.to_string_lossy()))
        });
        if has_ext { vec![String::new()] } else { pathext }
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(path_var.unwrap_or_default()) {
        if !dir.is_absolute() {
            continue; // `.` or relative entries could point into the project
        }
        for ext in &exts {
            let p = dir.join(format!("{name}{ext}"));
            if is_executable(&p) {
                return Ok(canonical_dir(&p));
            }
        }
    }
    Err(format!("{name} was not found on PATH"))
}

/// `p` with its parent canonicalized but the file name as found: PATH
/// entries like `/var` → `/private/var` (macOS) or `~` links collapse to
/// their real directory, while a linked program (`cargo` → rustup) keeps
/// its link name so the shim still dispatches on argv[0]. `dunce` keeps the
/// path in its usual form on Windows: a `\\?\`-prefixed pin would never
/// match the path the program was actually started with.
fn canonical_dir(p: &Path) -> PathBuf {
    let Some(dir) = p.parent() else { return p.to_path_buf() };
    let Some(name) = p.file_name() else { return p.to_path_buf() };
    dunce::canonicalize(dir).map(|d| d.join(name)).unwrap_or_else(|_| p.to_path_buf())
}

fn is_executable(p: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(p) else { return false };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

/// blake3 of a file, hex.
pub fn file_hash(path: &Path) -> std::io::Result<String> {
    hash_file(std::fs::File::open(path)?)
}

fn hash_file(file: std::fs::File) -> std::io::Result<String> {
    let mut hasher = blake3::Hasher::new();
    hasher.update_reader(file)?;
    Ok(hasher.finalize().to_hex().to_string())
}

/// blake3 over a package's files (sorted relative paths and contents).
pub fn package_hash(dir: &Path, files: &[PathBuf]) -> std::io::Result<String> {
    let mut sorted: Vec<&PathBuf> = files.iter().collect();
    sorted.sort();
    sorted.dedup();
    let mut hasher = blake3::Hasher::new();
    for rel in sorted {
        hasher.update(hashed_path(rel).as_bytes());
        hasher.update(&[0]);
        hasher.update_reader(std::fs::File::open(dir.join(rel))?)?;
        hasher.update(&[0]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// A package-relative path as hashed: `/`-separated on every OS, so a package has one digest
/// (a walked `web\index.html` on Windows is `web/index.html` everywhere else).
fn hashed_path(rel: &Path) -> String {
    rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caps(list: &[&str]) -> Vec<Capability> {
        list.iter().map(|s| s.parse().unwrap()).collect()
    }

    #[test]
    #[cfg(windows)]
    fn pinned_program_path_has_no_verbatim_prefix() {
        // std::fs::canonicalize returns \\?\-prefixed paths on Windows; a pin
        // stored in that form would never match the plain path the program is
        // started with. dunce keeps the usual form.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("cargo.exe"), b"").unwrap();
        let pinned = resolve_program("cargo.exe", Some(dir.path().as_os_str())).unwrap();
        let shown = pinned.to_string_lossy();
        assert!(!shown.starts_with(r"\\?\"), "verbatim prefix leaked into the pin: {shown}");
        assert!(pinned.is_absolute());
    }

    fn req<'a>(version: &'a str, hash: &'a str, required: &[&str], optional: &[&str]) -> Request<'a> {
        Request {
            subject: Subject::Installed("p".into()),
            plugin_id: "p",
            version,
            package_hash: hash,
            required: caps(required),
            optional: caps(optional),
            apis: BTreeMap::new(),
        }
    }

    #[test]
    fn an_api_is_asked_for_again_only_when_it_can_do_more() {
        let api = |risk, uses: &[&str]| ApiTerms { risk, uses: uses.iter().map(|u| (*u).to_owned()).collect() };
        let with = |required: &[&str], optional: &[&str], terms| Request {
            apis: BTreeMap::from([("acme.orm.entities".to_owned(), terms)]),
            ..req("1.0.0", "h", required, optional)
        };
        let cap = caps(&["plugin:acme.orm.entities"]);
        let agreed = api(Risk::Medium, &["project.read", "net:x.org"]);
        let mut l = Ledger::in_memory();
        l.confirm(&with(&["plugin:acme.orm.entities"], &[], agreed.clone()), &[], BTreeMap::new());
        for same_or_less in [agreed, api(Risk::Low, &["project.read"])] {
            let r = with(&["plugin:acme.orm.entities"], &[], same_or_less);
            assert_eq!(l.decide(&r), Decision::Allowed { granted: cap.clone(), pending: vec![] });
        }
        for more in [api(Risk::High, &["project.read"]), api(Risk::Medium, &["project.read", "vcs.read"])] {
            let r = with(&["plugin:acme.orm.entities"], &[], more.clone());
            assert_eq!(l.decide(&r), Decision::NeedsConfirmation { new: cap.clone(), first_time: false });
            // An optional one is only lost.
            let r = with(&[], &["plugin:acme.orm.entities"], more);
            assert_eq!(l.decide(&r), Decision::Allowed { granted: vec![], pending: vec![] });
        }

        let subject = Subject::Installed("p".into());
        l.set(&subject, &cap[0], false);
        let grant = l.get(&subject).unwrap();
        assert!(grant.apis.is_empty() && grant.declined.contains("plugin:acme.orm.entities"));
    }

    #[test]
    fn confirmation_then_silent_update_then_reconfirm_on_new_capability() {
        let mut l = Ledger::in_memory();
        let r1 = req("1.0.0", "h1", &["project.read"], &["net:crates.io"]);
        assert_eq!(l.decide(&r1), Decision::NeedsConfirmation { new: caps(&["project.read"]), first_time: true });
        l.confirm(&r1, &[], BTreeMap::new());
        assert_eq!(
            l.decide(&r1),
            Decision::Allowed { granted: caps(&["project.read"]), pending: vec![] },
            "declined optional"
        );
        assert!(l.get(&r1.subject).unwrap().declined.contains("net:crates.io"));

        // Same needs, new version: silent.
        let r2 = req("1.1.0", "h2", &["project.read"], &["net:crates.io"]);
        assert!(matches!(l.decide(&r2), Decision::Allowed { .. }));
        assert_eq!(l.get(&r2.subject).unwrap().version, "1.1.0");

        // A new required capability: ask again, only for it.
        let r3 = req("1.2.0", "h3", &["project.read", "editor.write"], &[]);
        assert_eq!(l.decide(&r3), Decision::NeedsConfirmation { new: caps(&["editor.write"]), first_time: false });
        l.confirm(&r3, &[], BTreeMap::new());
        assert!(matches!(l.decide(&r3), Decision::Allowed { .. }));

        // Revoking a required capability blocks loading again.
        assert!(l.set(&r3.subject, &Capability::EditorWrite, false));
        assert!(matches!(l.decide(&r3), Decision::NeedsConfirmation { .. }));
    }

    /// Startup saves the ledger only when a decision changed it.
    #[test]
    fn decide_reports_whether_the_grant_changed() {
        let mut l = Ledger::in_memory();
        let r = req("1.0.0", "h", &["net:ask"], &["net:setting:server"]);
        assert!(!l.decide_with_change(&r).1, "no grant yet");
        l.confirm(&r, &["net:setting:server".parse().unwrap()], BTreeMap::new());
        assert!(!l.decide_with_change(&r).1, "same package");
        assert!(l.decide_with_change(&req("1.1.0", "h2", &["net:ask"], &["net:setting:server"])).1, "update");

        l.remember_net_host(&r.subject, "api.example.com");
        l.remember_setting_host(&r.subject, &"net:setting:server".parse().unwrap(), "gitlab.example");
        let without_ask = req("1.1.0", "h2", &[], &["net:setting:server"]);
        assert!(l.decide_with_change(&without_ask).1, "net:ask hosts dropped");
        assert!(!l.decide_with_change(&without_ask).1);
        let without_setting = req("1.1.0", "h2", &[], &[]);
        assert!(l.decide_with_change(&without_setting).1, "setting host dropped");
        assert!(!l.decide_with_change(&without_setting).1);
    }

    #[test]
    fn net_ask_hosts_persist_revoke_and_drop_with_the_capability() {
        let tmp = tempfile::tempdir().unwrap();
        let mut l = Ledger::load(tmp.path());
        let r = req("1.0.0", "h", &["net:ask"], &[]);
        l.confirm(&r, &[], BTreeMap::new());
        let host = "api.example.com";
        assert!(l.remember_net_host(&r.subject, host));
        assert!(!l.remember_net_host(&r.subject, "*.example.com"));
        assert!(!l.get(&r.subject).unwrap().has(&Capability::Net(host.into())));
        l.save().unwrap();
        l = Ledger::load(tmp.path());
        assert!(l.get(&r.subject).unwrap().net_hosts.contains(host));
        l.confirm(&r, &[], BTreeMap::new());
        assert!(l.get(&r.subject).unwrap().net_hosts.contains(host));
        assert!(l.set(&r.subject, &Capability::Net(host.into()), false));
        assert!(l.get(&r.subject).unwrap().net_hosts.is_empty());

        for confirm in [false, true] {
            l.remember_net_host(&r.subject, host);
            // A newly declared host must not inherit an ask grant after net:ask is removed.
            let update = req("2.0.0", "h2", &["project.read", "net:api.example.com"], &[]);
            if confirm {
                l.confirm(&update, &[], BTreeMap::new());
            } else {
                assert!(matches!(l.decide(&update), Decision::NeedsConfirmation { .. }));
            }
            assert!(l.get(&r.subject).unwrap().net_hosts.is_empty());
        }
        l.remember_net_host(&r.subject, host);
        l.set(&r.subject, &Capability::NetAsk, false);
        assert!(l.get(&r.subject).unwrap().net_hosts.is_empty());
    }

    #[test]
    fn legacy_setting_host_survives_adding_and_removing_a_peer() {
        let mut ledger = Ledger::in_memory();
        let r = req("1.0.0", "h", &["net:setting:server"], &[]);
        ledger.confirm(&r, &[], BTreeMap::new());
        let cap: Capability = "net:setting:server".parse().unwrap();
        let mut old = serde_json::to_value(ledger.get(&r.subject).unwrap()).unwrap();
        old["settingHosts"] = serde_json::json!({"net:setting:server": "a.example"});
        ledger.restore(&r.subject, Some(serde_json::from_value(old).unwrap()));
        assert!(ledger.remember_setting_host(&r.subject, &cap, "b.example"));
        let saved = serde_json::to_vec(ledger.get(&r.subject).unwrap()).unwrap();
        let loaded: Grant = serde_json::from_slice(&saved).unwrap();
        assert_eq!(loaded.setting_hosts[&cap.to_string()].len(), 2);
        let keep = BTreeSet::from(["a.example".to_owned(), "pending.example".to_owned()]);
        assert!(ledger.retain_setting_hosts(&r.subject, &cap, &keep));
        assert_eq!(
            ledger.get(&r.subject).unwrap().setting_hosts[&cap.to_string()],
            BTreeSet::from(["a.example".to_owned()])
        );
    }

    /// A setting-derived host is approved per grant, survives re-confirmation,
    /// is replaced by the next approval, and goes when the grant or the
    /// manifest declaration goes (#3809).
    #[test]
    fn setting_hosts_are_approved_per_grant_and_drop_with_it() {
        let mut l = Ledger::in_memory();
        let r = req("1.0.0", "h", &["project.read"], &["net:setting:server", "net.http:setting:server"]);
        l.confirm(
            &r,
            &["net:setting:server".parse().unwrap(), "net.http:setting:server".parse().unwrap()],
            BTreeMap::new(),
        );
        let cap: Capability = "net:setting:server".parse().unwrap();
        let other: Capability = "net.http:setting:server".parse().unwrap();

        // Not granted (declined optional, or not confirmed): refused.
        let declined = req("1.0.0", "h", &["project.read"], &["net:setting:server"]);
        let mut l2 = Ledger::in_memory();
        l2.confirm(&declined, &[], BTreeMap::new());
        assert!(!l2.remember_setting_host(&declined.subject, &cap, "jira.corp.example"), "declined optional");
        let never = req("1.0.0", "h", &["project.read"], &[]);
        let mut l3 = Ledger::in_memory();
        assert!(!l3.remember_setting_host(&never.subject, &cap, "jira.corp.example"), "never confirmed");

        assert!(l.remember_setting_host(&r.subject, &cap, "gitlab.intranet.example"));
        assert!(!l.remember_setting_host(&r.subject, &cap, "*"), "a wildcard value is refused");
        assert_eq!(
            l.get(&r.subject)
                .unwrap()
                .setting_hosts
                .get("net:setting:server")
                .and_then(|set| set.first())
                .map(String::as_str),
            Some("gitlab.intranet.example")
        );
        // The other transport is its own record; the derived grant itself covers no host.
        assert!(l.remember_setting_host(&r.subject, &other, "jira.corp.example"));
        assert!(!l.get(&r.subject).unwrap().has(&Capability::Net("gitlab.intranet.example".into())));
        // Re-confirmation keeps the approval; a manifest that drops the grant drops the record.
        l.confirm(&r, &["net:setting:server".parse().unwrap()], BTreeMap::new());
        assert_eq!(
            l.get(&r.subject)
                .unwrap()
                .setting_hosts
                .get("net:setting:server")
                .and_then(|set| set.first())
                .map(String::as_str),
            Some("gitlab.intranet.example")
        );
        let without = req("2.0.0", "h2", &["project.read"], &[]);
        assert!(matches!(l.decide(&without), Decision::Allowed { .. }), "same or fewer needs: silent");
        assert!(l.get(&r.subject).unwrap().setting_hosts.is_empty(), "records follow the manifest");

        // Revoking the capability clears its record.
        l.confirm(&r, &["net:setting:server".parse().unwrap()], BTreeMap::new());
        l.remember_setting_host(&r.subject, &cap, "gitlab.intranet.example");
        assert!(l.set(&r.subject, &cap, false));
        assert!(l.get(&r.subject).unwrap().setting_hosts.is_empty());
        // Forgetting without a record is an error.
        assert!(!l.forget_setting_host(&r.subject, &cap));
    }

    #[test]
    fn setting_fs_paths_are_approved_per_grant_and_drop_with_it() {
        let tmp = tempfile::tempdir().unwrap();
        let mut l = Ledger::load(tmp.path());
        let r = req("1.0.0", "h", &["project.read"], &["fs.read:setting:uploadDir"]);
        let cap: Capability = "fs.read:setting:uploadDir".parse().unwrap();
        l.confirm(&r, std::slice::from_ref(&cap), BTreeMap::new());

        assert!(!l.remember_setting_fs_path(&r.subject, &cap, "/"), "filesystem root is refused");
        assert!(!l.remember_setting_fs_path(&r.subject, &cap, "relative/dir"), "relative path is refused");
        assert!(l.remember_setting_fs_path(&r.subject, &cap, "/Users/me/uploads"));
        assert_eq!(
            l.get(&r.subject).unwrap().setting_fs_paths.get("fs.read:setting:uploadDir").map(String::as_str),
            Some("/Users/me/uploads")
        );
        // The derived grant does not directly cover literal fs.read paths until materialized.
        assert!(!l.get(&r.subject).unwrap().has(&Capability::FsRead("/Users/me/uploads".into())));

        // Dropping the grant from the manifest clears its approved folder.
        let without = req("2.0.0", "h2", &["project.read"], &[]);
        assert!(matches!(l.decide(&without), Decision::Allowed { .. }));
        assert!(l.get(&r.subject).unwrap().setting_fs_paths.is_empty());

        // Revoking the capability also clears its approved folder.
        l.confirm(&r, std::slice::from_ref(&cap), BTreeMap::new());
        assert!(l.remember_setting_fs_path(&r.subject, &cap, "~/Downloads"));
        assert!(l.set(&r.subject, &cap, false));
        assert!(l.get(&r.subject).unwrap().setting_fs_paths.is_empty());
        assert!(!l.forget_setting_fs_path(&r.subject, &cap));
    }

    #[test]
    fn migration_grants_low_risk_only() {
        let tmp = tempfile::tempdir().unwrap();
        let mut l = Ledger::load(tmp.path());
        assert!(l.needs_migration());
        let r = req("0.1.0", "h", &["project.read", "editor.write"], &[]);
        l.migrate(std::slice::from_ref(&r));
        // Loads with the low-risk part; the rest is asked for on first use.
        assert_eq!(
            l.decide(&r),
            Decision::Allowed { granted: caps(&["project.read"]), pending: caps(&["editor.write"]) }
        );
        l.confirm(&r, &[], BTreeMap::new());
        assert_eq!(
            l.decide(&r),
            Decision::Allowed { granted: caps(&["project.read", "editor.write"]), pending: vec![] }
        );
        l.save().unwrap();
        let again = Ledger::load(tmp.path());
        assert!(!again.needs_migration());
        assert!(again.get(&r.subject).unwrap().has(&Capability::ProjectRead));
    }

    #[cfg(unix)]
    #[test]
    fn binaries_are_pinned_by_path_and_hash() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let bin_dir = tmp.path().join("bin");
        std::fs::create_dir(&bin_dir).unwrap();
        let tool = bin_dir.join("tool");
        std::fs::write(&tool, "#!/bin/sh\necho v1\n").unwrap();
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path_var = std::env::join_paths([PathBuf::from("relative"), bin_dir.clone()]).unwrap();
        let resolved = resolve_program("tool", Some(&path_var)).unwrap();
        assert!(resolved.is_absolute());
        assert!(resolve_program("missing", Some(&path_var)).is_err());

        let mut l = Ledger::in_memory();
        let r = req("1.0.0", "h", &["process:tool"], &[]);
        let cap: Capability = "process:tool".parse().unwrap();
        let bin = BinaryGrant { info: None, path: resolved.clone(), hash: file_hash(&resolved).unwrap() };
        l.confirm(&r, &[], [(cap.to_string(), bin)].into());
        assert_eq!(l.check_binary(&r.subject, &cap).unwrap(), resolved);
        std::fs::write(&tool, "#!/bin/sh\necho evil\n").unwrap();
        assert!(l.check_binary(&r.subject, &cap).unwrap_err().contains("changed"));
    }

    /// A program found as a link stays the link: multicall shims (rustup,
    /// asdf, mise) pick the tool by the name they were invoked under, so
    /// `Command::new` must see the link. The hash still covers the target —
    /// reading through the link reads it — so replacing either still trips
    /// the approved-file check.
    #[cfg(unix)]
    #[test]
    fn linked_programs_resolve_to_the_link() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let bin_dir = tmp.path().join("bin");
        let real_dir = tmp.path().join("real");
        std::fs::create_dir(&bin_dir).unwrap();
        std::fs::create_dir(&real_dir).unwrap();
        let target = real_dir.join("shim");
        std::fs::write(&target, "#!/bin/sh\necho v1\n").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&target, bin_dir.join("cargo")).unwrap();

        let path_var = std::env::join_paths([bin_dir.clone()]).unwrap();
        let resolved = resolve_program("cargo", Some(&path_var)).unwrap();
        // Directory canonicalized, file name kept — still the link.
        let want = std::fs::canonicalize(&bin_dir).unwrap().join("cargo");
        assert_eq!(resolved, want);
        assert!(resolved.symlink_metadata().unwrap().file_type().is_symlink());

        let mut l = Ledger::in_memory();
        let r = req("1.0.0", "h", &["process:cargo"], &[]);
        let cap: Capability = "process:cargo".parse().unwrap();
        let bin = BinaryGrant { info: None, path: resolved.clone(), hash: file_hash(&resolved).unwrap() };
        l.confirm(&r, &[], [(cap.to_string(), bin)].into());
        assert_eq!(l.check_binary(&r.subject, &cap).unwrap(), resolved);
        std::fs::write(&target, "#!/bin/sh\necho evil\n").unwrap();
        assert!(l.check_binary(&r.subject, &cap).unwrap_err().contains("changed"));
    }

    #[test]
    fn revoking_java_agent_forgets_its_jar() {
        let mut l = Ledger::in_memory();
        let r = req("1.0.0", "h", &[], &["java.agent"]);
        let cap = Capability::JavaAgent;
        let jar = BinaryGrant { info: None, path: "/plugins/p/agent.jar".into(), hash: "abc".into() };
        l.confirm(&r, std::slice::from_ref(&cap), [(cap.to_string(), jar.clone())].into());
        assert_eq!(l.pinned_binary(&r.subject, &cap), Some(jar.clone()));
        l.set(&r.subject, &cap, false);
        assert_eq!(l.pinned_binary(&r.subject, &cap), None);
        // Granting again without a new hash does not bring the old one back.
        l.set(&r.subject, &cap, true);
        assert_eq!(l.pinned_binary(&r.subject, &cap), None);
    }

    #[test]
    fn confirm_revokes_unchecked_optional_capabilities_and_clears_state() {
        let mut l = Ledger::in_memory();
        let net_ask = Capability::NetAsk;
        let setting_cap: Capability = "net:setting:server".parse().unwrap();
        let java_agent = Capability::JavaAgent;
        let r = req("1.0.0", "h1", &["project.read"], &["net:ask", "net:setting:server", "java.agent"]);
        let jar = BinaryGrant { info: None, path: "/plugins/p/agent.jar".into(), hash: "abc".into() };
        l.confirm(
            &r,
            &[net_ask.clone(), setting_cap.clone(), java_agent.clone()],
            [(java_agent.to_string(), jar)].into(),
        );
        assert!(l.remember_net_host(&r.subject, "api.example.com"));
        assert!(l.remember_setting_host(&r.subject, &setting_cap, "jira.example.com"));

        // On update/re-confirmation, unchecking all optional capabilities revokes them and clears pinned state.
        let r2 = req("2.0.0", "h2", &["project.read"], &["net:ask", "net:setting:server", "java.agent"]);
        l.confirm(&r2, &[], BTreeMap::new());
        let grant = l.get(&r2.subject).unwrap();
        assert!(grant.has(&Capability::ProjectRead));
        assert!(!grant.has(&net_ask));
        assert!(!grant.has(&setting_cap));
        assert!(!grant.has(&java_agent));
        assert!(grant.declined.contains("net:ask"));
        assert!(grant.declined.contains("net:setting:server"));
        assert!(grant.declined.contains("java.agent"));
        assert!(grant.net_hosts.is_empty());
        assert!(grant.setting_hosts.is_empty());
        assert!(grant.binaries.is_empty());
    }

    #[test]
    fn ssh_hosts_remember_revoke_and_clear_on_exec_escalation() {
        let mut l = Ledger::in_memory();
        let sftp = Capability::SshSftp;
        let exec = Capability::SshExec;
        let target = SshHostGrant::new("10.0.0.5", Some(22), "deploy");
        let r = req("1.0.0", "h1", &["ssh.sftp"], &["ssh.exec"]);
        l.confirm(&r, &[], BTreeMap::new());
        assert!(l.remember_ssh_host(&r.subject, "prod-1", target.clone()));
        let stored = l.get(&r.subject).unwrap().ssh_hosts.get("prod-1").unwrap();
        assert!(stored.matches("10.0.0.5", Some(22), "deploy"));
        assert!(!stored.matches("10.0.0.6", Some(22), "deploy"));
        assert!(!stored.matches("10.0.0.5", Some(2222), "deploy"));
        assert!(!stored.matches("10.0.0.5", Some(22), "root"));

        // Enabling `ssh.exec` on a plugin that previously only had `ssh.sftp` clears saved hosts
        // so the user must re-confirm each host for remote command execution.
        assert!(l.set(&r.subject, &exec, true));
        assert!(l.get(&r.subject).unwrap().ssh_hosts.is_empty());

        // Re-approving a host works when `ssh.exec` is granted; revoking one capability keeps
        // the host while the other remains granted, and revoking both clears it.
        assert!(l.remember_ssh_host(&r.subject, "prod-1", target.clone()));
        assert!(l.set(&r.subject, &sftp, false));
        assert_eq!(l.get(&r.subject).unwrap().ssh_hosts.get("prod-1"), Some(&target));
        assert!(l.set(&r.subject, &exec, false));
        assert!(l.get(&r.subject).unwrap().ssh_hosts.is_empty());

        // Cannot remember hosts without `ssh.sftp` or `ssh.exec`.
        assert!(!l.remember_ssh_host(&r.subject, "prod-1", target));
    }

    #[test]
    fn hashes_and_grouping() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("a"), "1").unwrap();
        std::fs::write(tmp.path().join("b"), "2").unwrap();
        let h1 = package_hash(tmp.path(), &["a".into(), "b".into()]).unwrap();
        assert_eq!(h1, package_hash(tmp.path(), &["b".into(), "a".into()]).unwrap());
        std::fs::write(tmp.path().join("b"), "3").unwrap();
        assert_ne!(h1, package_hash(tmp.path(), &["a".into(), "b".into()]).unwrap());
        let groups = by_risk(&caps(&["storage", "process:git", "net:x.io"]));
        assert_eq!(groups.iter().map(|g| g.0).collect::<Vec<_>>(), [Risk::High, Risk::Medium, Risk::Low]);
    }

    #[test]
    fn hashes_paths_with_forward_slashes_on_every_os() {
        assert_eq!(hashed_path(Path::new("web/index.html")), "web/index.html");
        assert_eq!(hashed_path(Path::new("plugin.wasm")), "plugin.wasm");
        #[cfg(windows)]
        assert_eq!(hashed_path(Path::new(r"web\index.html")), "web/index.html");
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("web")).unwrap();
        std::fs::write(tmp.path().join("web").join("index.html"), "<p>").unwrap();
        // A walked path (native separators) hashes like the manifest's `/` spelling.
        assert_eq!(
            package_hash(tmp.path(), &[Path::new("web").join("index.html")]).unwrap(),
            package_hash(tmp.path(), &["web/index.html".into()]).unwrap()
        );
    }
}
