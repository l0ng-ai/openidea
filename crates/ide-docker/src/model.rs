//! IPC types and parsers for the docker CLI's `--format '{{json .}}'` output
//! (one JSON object per line).

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Whether docker can be used, and why not.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DockerAvailability {
    Ready {
        client_version: String,
        server_version: String,
        /// Active docker context (`default`, `orbstack`, `desktop-linux`…).
        context: Option<String>,
    },
    /// No `docker` executable was found.
    NotInstalled,
    /// The program chosen in Settings, and why it cannot be used.
    Unusable { message: String },
    /// The CLI is there but cannot reach a daemon (not started, wrong context…).
    DaemonDown { message: String, context: Option<String> },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainer {
    pub id: String,
    pub name: String,
    pub image: String,
    pub command: String,
    /// `running`, `exited`, `paused`, `created`, `restarting`, `removing`, `dead`.
    pub state: String,
    /// Human status, e.g. `Up 2 hours (healthy)`.
    pub status: String,
    pub ports: String,
    pub created_at: String,
    /// `com.docker.compose.project` label.
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    /// `com.docker.compose.project.working_dir` label.
    pub compose_working_dir: Option<String>,
    /// `com.docker.compose.project.config_files` label (comma-separated in docker).
    pub compose_files: Vec<String>,
    /// Mounted volume names or host paths reported by `docker ps` (`Mounts`).
    #[serde(default)]
    pub mounts: Vec<String>,
    /// Connected network names reported by `docker ps` (`Networks`).
    #[serde(default)]
    pub networks: Vec<String>,
    /// User and tool labels assigned to the container.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
}

impl DockerContainer {
    pub fn running(&self) -> bool {
        matches!(self.state.as_str(), "running" | "restarting" | "paused")
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerImage {
    pub id: String,
    /// `<none>` for dangling images.
    pub repository: String,
    pub tag: String,
    pub size: String,
    pub created_since: String,
}

impl DockerImage {
    /// `repo:tag`, or the id for untagged images.
    pub fn reference(&self) -> String {
        if self.repository == "<none>" || self.repository.is_empty() {
            short_id(&self.id).to_owned()
        } else if self.tag == "<none>" || self.tag.is_empty() {
            self.repository.clone()
        } else {
            format!("{}:{}", self.repository, self.tag)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerVolume {
    pub name: String,
    pub driver: String,
    pub mountpoint: String,
    pub compose_project: Option<String>,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetwork {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub compose_project: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub ipv6: bool,
    #[serde(default)]
    pub internal: bool,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
}

/// One layer in `docker image history --no-trunc --format '{{json .}}'`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerImageLayer {
    pub id: String,
    pub created_by: String,
    pub size: String,
    pub created_since: String,
    pub created_at: String,
    pub comment: String,
}

/// Process table returned by `docker top <container>`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerProcessList {
    pub titles: Vec<String>,
    pub processes: Vec<Vec<String>>,
}

/// Live resource metrics returned by `docker stats --no-stream --no-trunc --format '{{json .}}'`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerStats {
    pub cpu_perc: String,
    pub mem_usage: String,
    pub mem_perc: String,
    pub net_io: String,
    pub block_io: String,
    pub pids: String,
}

/// One time-series resource sample for a running container (from Docker Engine
/// `GET /containers/{id}/stats?stream=true` or the `docker stats` CLI stream fallback).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerStatsSample {
    /// Sample timestamp as Unix epoch milliseconds.
    pub timestamp_ms: u64,
    /// CPU utilization percentage (may exceed 100.0 on multi-core containers).
    pub cpu_percent: f64,
    /// Number of CPUs visible to this container/daemon, if reported.
    pub online_cpus: Option<u32>,
    /// Working memory usage in bytes (excluding reclaimable page cache, matching `docker stats`).
    pub mem_used_bytes: u64,
    /// Effective memory limit in bytes (container cgroup limit or Docker VM memory).
    pub mem_limit_bytes: u64,
    /// Memory usage percentage (`0.0..=100.0`).
    pub mem_percent: f64,
    /// Cumulative network bytes received across all interfaces.
    pub net_rx_bytes: u64,
    /// Cumulative network bytes transmitted across all interfaces.
    pub net_tx_bytes: u64,
    /// Cumulative block device bytes read.
    pub disk_read_bytes: u64,
    /// Cumulative block device bytes written.
    pub disk_write_bytes: u64,
    /// Current PID count inside the container.
    pub pids: u64,
    /// True when I/O or memory counters came from rounded CLI strings rather than raw Engine API bytes.
    pub approximate_io: bool,
}

/// CPU and memory capacity of the Docker daemon / VM (`docker info`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerHostResources {
    pub cpus: Option<u32>,
    pub memory_bytes: Option<u64>,
    pub operating_system: Option<String>,
}

/// Effective cgroup resource limits on a Docker container (`HostConfig`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerLimits {
    /// CPU core limit (`NanoCpus / 1e9`, else `CpuQuota / CpuPeriod`), `None` if unlimited.
    pub cpus: Option<f64>,
    /// Memory limit in bytes (`HostConfig.Memory`), `None` if unlimited (`0`).
    pub memory_bytes: Option<u64>,
    /// Memory + swap limit in bytes (`HostConfig.MemorySwap`): positive for a total cap,
    /// `-1` for unlimited swap, or `None` when unset (`0`).
    pub memory_swap_bytes: Option<i64>,
}

/// Positive resource limit changes passed to `docker update` / `POST /containers/{id}/update`.
///
/// Docker cannot remove an existing CPU or memory limit on a running container (sending `0`
/// succeeds as a no-op and leaves the previous cap applied), so non-positive values are ignored.
/// Removing a limit requires recreating the container.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerUpdate {
    pub cpus: Option<f64>,
    pub memory_bytes: Option<u64>,
    pub memory_swap_bytes: Option<i64>,
}

impl DockerContainerUpdate {
    /// Returns `true` when there are no positive CPU or memory changes to send to Docker.
    pub fn is_empty(&self) -> bool {
        let has_cpus = self.cpus.is_some_and(|c| c.is_finite() && c > 0.0);
        let has_mem = self.memory_bytes.is_some_and(|m| m > 0);
        !has_cpus && !has_mem
    }
}

/// Exit / OOM state of a Docker container (`State`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerOomState {
    /// A stopped container whose `State.OOMKilled` flag is set.
    pub oom_killed: bool,
    /// Raw `State.OOMKilled` flag reported by Docker.
    pub oom_killed_flag: bool,
    pub exit_code: Option<i64>,
    pub running: bool,
    pub status: String,
    pub finished_at: Option<String>,
}

/// Limits, OOM state and labels extracted from `docker inspect <container>`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerResourceInspect {
    pub limits: DockerContainerLimits,
    pub oom: DockerContainerOomState,
    pub labels: BTreeMap<String, String>,
}

/// Everything the Services tree shows, fetched in one go.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerSnapshot {
    pub availability: DockerAvailability,
    /// The docker executable in use, e.g. for `docker exec -it` in a terminal.
    pub executable: Option<String>,
    pub containers: Vec<DockerContainer>,
    pub images: Vec<DockerImage>,
    pub volumes: Vec<DockerVolume>,
    pub networks: Vec<DockerNetwork>,
    /// Lists that failed although the daemon answered (shown, not fatal).
    pub errors: Vec<String>,
    /// Global CLI options selecting the connection's daemon (for `docker exec` in a terminal).
    #[serde(default)]
    pub global_args: Vec<String>,
}

/// One relevant `docker events` entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerEvent {
    /// `container`, `image`, `volume`, `network`.
    pub object: String,
    pub action: String,
    pub id: String,
    pub name: Option<String>,
}

/// A line of `docker logs` output.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogLine {
    pub stderr: bool,
    pub text: String,
}

/// The first 12 hex digits of an id (`sha256:` prefix dropped), as docker prints them.
pub fn short_id(id: &str) -> &str {
    let id = id.strip_prefix("sha256:").unwrap_or(id);
    &id[..id.len().min(12)]
}

/// Parses docker's `Labels` column (`a=b,c=d`). Values may themselves contain
/// commas (compose's `config_files`), so a segment without `=` continues the
/// previous value.
pub fn parse_labels(raw: &str) -> BTreeMap<String, String> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    let mut last: Option<String> = None;
    for seg in raw.split(',') {
        match seg.split_once('=') {
            Some((k, v)) if !k.is_empty() && !k.contains(['/', ' ']) => {
                out.insert(k.to_owned(), v.to_owned());
                last = Some(k.to_owned());
            }
            _ => {
                if let Some(v) = last.as_ref().and_then(|k| out.get_mut(k)) {
                    v.push(',');
                    v.push_str(seg);
                }
            }
        }
    }
    out
}

pub(crate) const COMPOSE_PROJECT: &str = "com.docker.compose.project";
pub(crate) const COMPOSE_SERVICE: &str = "com.docker.compose.service";
pub(crate) const COMPOSE_DIR: &str = "com.docker.compose.project.working_dir";
pub(crate) const COMPOSE_FILES: &str = "com.docker.compose.project.config_files";

fn lines<T: for<'de> Deserialize<'de>>(text: &str) -> impl Iterator<Item = T> + '_ {
    text.lines().filter(|l| l.trim_start().starts_with('{')).filter_map(|l| match serde_json::from_str::<T>(l) {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::debug!("skipping unparsable docker line: {e}");
            None
        }
    })
}

/// The `docker ps --format` template: only the fields [`RawContainer`] reads. `{{json .}}`
/// would also include `Size`, which makes the daemon compute every container's writable
/// layer and can take tens of seconds.
pub const PS_FORMAT: &str = concat!(
    r#"{"ID":{{json .ID}},"Names":{{json .Names}},"Image":{{json .Image}},"#,
    r#""Command":{{json .Command}},"State":{{json .State}},"Status":{{json .Status}},"#,
    r#""Ports":{{json .Ports}},"CreatedAt":{{json .CreatedAt}},"Labels":{{json .Labels}},"#,
    r#""Mounts":{{json .Mounts}},"Networks":{{json .Networks}}}"#,
);

/// Whether docker refused [`PS_FORMAT`] because it has no `State` field yet (before 20.10).
pub(crate) fn rejects_state_field(error: &str) -> bool {
    error.contains("can't evaluate field State ")
}

/// [`PS_FORMAT`] for those versions: the state is then read from `Status`.
pub(crate) fn ps_format_without_state() -> String {
    PS_FORMAT.replace(r#""State":{{json .State}},"#, "")
}

/// The state behind a status text such as `Up 2 hours (Paused)` or `Exited (0) 3 days ago`.
fn state_of_status(status: &str) -> &'static str {
    match status.split_whitespace().next().unwrap_or_default() {
        "Up" if status.ends_with("(Paused)") => "paused",
        "Up" => "running",
        "Restarting" => "restarting",
        "Created" => "created",
        "Removal" => "removing",
        "Dead" => "dead",
        _ => "exited",
    }
}

// Podman returns structured fields where Docker prints comma-separated columns.
#[derive(Deserialize)]
#[serde(untagged)]
enum Column<T> {
    Text(String),
    Structured(T),
}

fn labels(raw: Option<Column<BTreeMap<String, String>>>) -> BTreeMap<String, String> {
    match raw {
        Some(Column::Text(text)) => parse_labels(&text),
        Some(Column::Structured(map)) => map,
        None => BTreeMap::new(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawContainer {
    #[serde(rename = "ID")]
    id: String,
    names: String,
    image: String,
    command: String,
    state: String,
    status: String,
    ports: String,
    created_at: String,
    labels: Option<Column<BTreeMap<String, String>>>,
    mounts: Option<Column<Vec<String>>>,
    networks: String,
}

pub(crate) fn split_csv(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

/// `docker ps -a --no-trunc --format` [`PS_FORMAT`] (or `'{{json .}}'`).
pub fn parse_containers(text: &str) -> Vec<DockerContainer> {
    let mut out: Vec<DockerContainer> = lines::<RawContainer>(text)
        .map(|r| {
            let all_labels = labels(r.labels);
            let files = all_labels.get(COMPOSE_FILES).map(|f| split_csv(f)).unwrap_or_default();
            // Docker before 20.10 has no `State`: fall back on the status text.
            let state =
                if r.state.is_empty() { state_of_status(&r.status).into() } else { r.state.to_ascii_lowercase() };
            DockerContainer {
                name: r.names.split(',').next().unwrap_or_default().trim_start_matches('/').to_owned(),
                id: r.id,
                image: r.image,
                command: r.command.trim_matches('"').to_owned(),
                state,
                status: r.status,
                ports: r.ports,
                created_at: r.created_at,
                compose_project: all_labels.get(COMPOSE_PROJECT).filter(|s| !s.is_empty()).cloned(),
                compose_service: all_labels.get(COMPOSE_SERVICE).filter(|s| !s.is_empty()).cloned(),
                compose_working_dir: all_labels.get(COMPOSE_DIR).filter(|s| !s.is_empty()).cloned(),
                compose_files: files,
                mounts: match r.mounts {
                    Some(Column::Text(s)) => split_csv(&s),
                    Some(Column::Structured(paths)) => paths,
                    None => Vec::new(),
                },
                networks: split_csv(&r.networks),
                labels: all_labels,
            }
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawImage {
    #[serde(rename = "ID")]
    id: String,
    repository: String,
    tag: String,
    size: String,
    created_since: String,
}

/// `docker image ls --no-trunc --format '{{json .}}'`.
pub fn parse_images(text: &str) -> Vec<DockerImage> {
    let mut out: Vec<DockerImage> = lines::<RawImage>(text)
        .map(|r| DockerImage {
            id: r.id,
            repository: r.repository,
            tag: r.tag,
            size: r.size,
            created_since: r.created_since,
        })
        .collect();
    // Tagged images by name, dangling ones last.
    out.sort_by(|a, b| {
        (a.repository == "<none>", &a.repository, &a.tag).cmp(&(b.repository == "<none>", &b.repository, &b.tag))
    });
    out
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawVolume {
    name: String,
    driver: String,
    mountpoint: String,
    scope: String,
    labels: Option<Column<BTreeMap<String, String>>>,
}

/// `docker volume ls --format '{{json .}}'`.
pub fn parse_volumes(text: &str) -> Vec<DockerVolume> {
    let mut out: Vec<DockerVolume> = lines::<RawVolume>(text)
        .map(|r| {
            let labels = labels(r.labels);
            DockerVolume {
                compose_project: labels.get(COMPOSE_PROJECT).filter(|s| !s.is_empty()).cloned(),
                name: r.name,
                driver: r.driver,
                mountpoint: r.mountpoint,
                scope: r.scope,
                labels,
            }
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawNetwork {
    #[serde(rename = "ID")]
    id: String,
    name: String,
    driver: String,
    scope: String,
    created_at: String,
    #[serde(rename = "IPv6")]
    ipv6: String,
    internal: String,
    labels: String,
}

/// `docker network ls --no-trunc --format '{{json .}}'`.
pub fn parse_networks(text: &str) -> Vec<DockerNetwork> {
    let mut out: Vec<DockerNetwork> = lines::<RawNetwork>(text)
        .map(|r| {
            let labels = parse_labels(&r.labels);
            DockerNetwork {
                compose_project: labels.get(COMPOSE_PROJECT).filter(|s| !s.is_empty()).cloned(),
                id: r.id,
                name: r.name,
                driver: r.driver,
                scope: r.scope,
                created_at: r.created_at,
                ipv6: r.ipv6.eq_ignore_ascii_case("true"),
                internal: r.internal.eq_ignore_ascii_case("true"),
                labels,
            }
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawImageLayer {
    #[serde(rename = "ID")]
    id: String,
    created_by: String,
    size: String,
    created_since: String,
    created_at: String,
    comment: String,
}

/// `docker image history --no-trunc --format '{{json .}}'`.
pub fn parse_image_history(text: &str) -> Vec<DockerImageLayer> {
    lines::<RawImageLayer>(text)
        .map(|r| DockerImageLayer {
            id: r.id,
            created_by: r.created_by,
            size: r.size,
            created_since: r.created_since,
            created_at: r.created_at,
            comment: r.comment,
        })
        .collect()
}

/// `docker top <container>` tabular output.
pub fn parse_container_top(text: &str) -> DockerProcessList {
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let Some(header) = lines.next() else {
        return DockerProcessList::default();
    };
    let titles: Vec<String> = header.split_whitespace().map(str::to_owned).collect();
    if titles.is_empty() {
        return DockerProcessList::default();
    }
    let cols = titles.len();
    let processes = lines
        .map(|line| {
            let mut row = Vec::with_capacity(cols);
            let mut rest = line.trim_start();
            for _ in 0..cols.saturating_sub(1) {
                match rest.split_once(char::is_whitespace) {
                    Some((field, tail)) => {
                        row.push(field.to_owned());
                        rest = tail.trim_start();
                    }
                    None => break,
                }
            }
            if !rest.is_empty() || row.len() < cols {
                row.push(rest.to_owned());
            }
            row
        })
        .collect();
    DockerProcessList { titles, processes }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawStats {
    #[serde(rename = "CPUPerc")]
    cpu_perc: String,
    mem_usage: String,
    mem_perc: String,
    #[serde(rename = "NetIO")]
    net_io: String,
    #[serde(rename = "BlockIO")]
    block_io: String,
    #[serde(rename = "PIDs")]
    pids: String,
}

/// `docker stats --no-stream --no-trunc --format '{{json .}}'`.
pub fn parse_container_stats(text: &str) -> Option<DockerContainerStats> {
    lines::<RawStats>(text).next().map(|r| DockerContainerStats {
        cpu_perc: r.cpu_perc,
        mem_usage: r.mem_usage,
        mem_perc: r.mem_perc,
        net_io: r.net_io,
        block_io: r.block_io,
        pids: r.pids,
    })
}

/// Previous CPU counters retained across Engine API stats frames so CPU% stays
/// accurate even when the daemon omits `precpu_stats` on the first frame.
#[derive(Clone, Debug, Default)]
pub struct EngineStatsState {
    prev_cpu_total: Option<u64>,
    prev_system_cpu: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiStatsFrame {
    read: String,
    pids_stats: ApiPidsStats,
    blkio_stats: ApiBlkioStats,
    storage_stats: ApiStorageStats,
    cpu_stats: ApiCpuStats,
    precpu_stats: ApiCpuStats,
    memory_stats: ApiMemoryStats,
    networks: Option<BTreeMap<String, ApiNetworkStats>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiPidsStats {
    current: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiBlkioStats {
    io_service_bytes_recursive: Option<Vec<ApiBlkioEntry>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiBlkioEntry {
    op: String,
    value: u64,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiStorageStats {
    read_size_bytes: Option<u64>,
    write_size_bytes: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCpuStats {
    cpu_usage: ApiCpuUsage,
    system_cpu_usage: Option<u64>,
    online_cpus: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCpuUsage {
    total_usage: u64,
    percpu_usage: Option<Vec<u64>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiMemoryStats {
    usage: Option<u64>,
    limit: Option<u64>,
    privateworkingset: Option<u64>,
    stats: Option<BTreeMap<String, u64>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiNetworkStats {
    rx_bytes: u64,
    tx_bytes: u64,
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Parses an RFC3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|±HH:MM)`) into Unix
/// epoch milliseconds, rejecting Docker's zero timestamp (`0001-01-01…`).
pub fn parse_rfc3339_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-'
        || b[7] != b'-'
        || (b[10] != b'T' && b[10] != b't' && b[10] != b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u64 = s[11..13].parse().ok()?;
    let minute: u64 = s[14..16].parse().ok()?;
    let second: u64 = s[17..19].parse().ok()?;
    if year <= 1 || !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &s[19..];
    let mut millis: u64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        let frac = &after_dot[..digits_len];
        let mut scale = 100u64;
        for ch in frac.bytes().take(3) {
            millis += u64::from(ch - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[digits_len..];
    }
    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' {
        let sign = if rest.starts_with('-') { -1i64 } else { 1i64 };
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + (hour * 3600 + minute * 60 + second) as i64 - offset_secs;
    if secs < 0 {
        return None;
    }
    Some((secs as u64).saturating_mul(1000).saturating_add(millis))
}

/// Parses one newline-delimited JSON frame from Docker Engine `GET /containers/{id}/stats`.
/// Returns `None` for malformed lines or Docker's empty final frame after a container stops.
pub fn parse_engine_stats_frame(
    line: &str,
    state: &mut EngineStatsState,
    fallback_timestamp_ms: u64,
) -> Option<DockerContainerStatsSample> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let frame: ApiStatsFrame = serde_json::from_str(trimmed).ok()?;

    let mem_limit = frame.memory_stats.limit.unwrap_or(0);
    let sys_cpu = frame.cpu_stats.system_cpu_usage.unwrap_or(0);
    let raw_usage = frame.memory_stats.usage.unwrap_or(0);
    let private_ws = frame.memory_stats.privateworkingset.unwrap_or(0);

    // When a container stops mid-stream, Docker sends a final zeroed frame with read="0001-01-01…".
    if frame.read.starts_with("0001-01-01") && mem_limit == 0 && sys_cpu == 0 && raw_usage == 0 && private_ws == 0 {
        return None;
    }

    let timestamp_ms = parse_rfc3339_ms(&frame.read).unwrap_or(fallback_timestamp_ms);

    let online_cpus = frame
        .cpu_stats
        .online_cpus
        .filter(|&n| n > 0)
        .or_else(|| frame.cpu_stats.cpu_usage.percpu_usage.as_ref().map(|v| v.len() as u32).filter(|&n| n > 0));

    let cur_cpu = frame.cpu_stats.cpu_usage.total_usage;
    let (pre_cpu, pre_sys) = match frame.precpu_stats.system_cpu_usage.filter(|&s| s > 0) {
        Some(s) => (frame.precpu_stats.cpu_usage.total_usage, s),
        None => (state.prev_cpu_total.unwrap_or(0), state.prev_system_cpu.unwrap_or(0)),
    };
    state.prev_cpu_total = Some(cur_cpu);
    state.prev_system_cpu = Some(sys_cpu);

    let cpu_delta = cur_cpu.saturating_sub(pre_cpu);
    let system_delta = sys_cpu.saturating_sub(pre_sys);
    let cpu_percent = if system_delta > 0 && cpu_delta > 0 {
        (cpu_delta as f64 / system_delta as f64) * f64::from(online_cpus.unwrap_or(1)) * 100.0
    } else {
        0.0
    };

    // Match Docker CLI `calculateMemUsageUnixNoCache`: subtract inactive_file (cgroup v2)
    // or total_inactive_file (cgroup v1) when below raw usage; fall back to Windows privateworkingset.
    let mem_used_bytes = if raw_usage > 0 {
        let reclaimable = frame
            .memory_stats
            .stats
            .as_ref()
            .and_then(|s| s.get("total_inactive_file").or_else(|| s.get("inactive_file")).copied())
            .filter(|&v| v < raw_usage)
            .unwrap_or(0);
        raw_usage - reclaimable
    } else {
        private_ws
    };
    let mem_percent = if mem_limit > 0 { (mem_used_bytes as f64 / mem_limit as f64) * 100.0 } else { 0.0 };

    let (mut net_rx_bytes, mut net_tx_bytes) = (0u64, 0u64);
    if let Some(nets) = frame.networks {
        for net in nets.values() {
            net_rx_bytes = net_rx_bytes.saturating_add(net.rx_bytes);
            net_tx_bytes = net_tx_bytes.saturating_add(net.tx_bytes);
        }
    }

    let (mut disk_read_bytes, mut disk_write_bytes) = (0u64, 0u64);
    let mut saw_blkio = false;
    if let Some(entries) = frame.blkio_stats.io_service_bytes_recursive {
        for entry in entries {
            if entry.op.eq_ignore_ascii_case("read") {
                disk_read_bytes = disk_read_bytes.saturating_add(entry.value);
                saw_blkio = true;
            } else if entry.op.eq_ignore_ascii_case("write") {
                disk_write_bytes = disk_write_bytes.saturating_add(entry.value);
                saw_blkio = true;
            }
        }
    }
    if !saw_blkio {
        disk_read_bytes = frame.storage_stats.read_size_bytes.unwrap_or(0);
        disk_write_bytes = frame.storage_stats.write_size_bytes.unwrap_or(0);
    }

    Some(DockerContainerStatsSample {
        timestamp_ms,
        cpu_percent,
        online_cpus,
        mem_used_bytes,
        mem_limit_bytes: mem_limit,
        mem_percent,
        net_rx_bytes,
        net_tx_bytes,
        disk_read_bytes,
        disk_write_bytes,
        pids: frame.pids_stats.current.unwrap_or(0),
        approximate_io: false,
    })
}

fn parse_unit_bytes(raw: &str) -> u64 {
    let s = raw.trim();
    if s.is_empty() {
        return 0;
    }
    let split = s.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(s.len());
    let num = match s[..split].trim().parse::<f64>() {
        Ok(v) if v.is_finite() && v > 0.0 => v,
        _ => return 0,
    };
    let unit = s[split..].trim();
    let mult: f64 = match unit {
        "" | "B" => 1.0,
        "KiB" | "Ki" => 1024.0,
        "MiB" | "Mi" => 1024.0 * 1024.0,
        "GiB" | "Gi" => 1024.0 * 1024.0 * 1024.0,
        "TiB" | "Ti" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "PiB" | "Pi" => 1024.0 * 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "kB" | "KB" | "K" | "k" => 1000.0,
        "MB" | "M" => 1000.0 * 1000.0,
        "GB" | "G" => 1000.0 * 1000.0 * 1000.0,
        "TB" | "T" => 1000.0 * 1000.0 * 1000.0 * 1000.0,
        "PB" | "P" => 1000.0 * 1000.0 * 1000.0 * 1000.0 * 1000.0,
        _ => 1.0,
    };
    (num * mult).round().max(0.0) as u64
}

fn parse_pair_bytes(raw: &str) -> (u64, u64) {
    let mut parts = raw.split('/');
    let a = parts.next().map(parse_unit_bytes).unwrap_or(0);
    let b = parts.next().map(parse_unit_bytes).unwrap_or(0);
    (a, b)
}

/// Parses one line of `docker stats --no-trunc --format '{{json .}}'` (stripping any
/// leading ANSI screen-clear control codes Docker CLI emits before each JSON object).
pub fn parse_cli_stats_sample(line: &str, timestamp_ms: u64) -> Option<DockerContainerStatsSample> {
    let start = line.find('{')?;
    let end = line.rfind('}')?;
    if end < start {
        return None;
    }
    let raw: RawStats = serde_json::from_str(&line[start..=end]).ok()?;
    let cpu_percent = raw
        .cpu_perc
        .trim()
        .trim_end_matches('%')
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(0.0);
    let (mem_used_bytes, mem_limit_bytes) = parse_pair_bytes(&raw.mem_usage);
    let mem_percent = raw
        .mem_perc
        .trim()
        .trim_end_matches('%')
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(if mem_limit_bytes > 0 { (mem_used_bytes as f64 / mem_limit_bytes as f64) * 100.0 } else { 0.0 });
    let (net_rx_bytes, net_tx_bytes) = parse_pair_bytes(&raw.net_io);
    let (disk_read_bytes, disk_write_bytes) = parse_pair_bytes(&raw.block_io);
    let pids = raw.pids.trim().parse::<u64>().unwrap_or(0);
    Some(DockerContainerStatsSample {
        timestamp_ms,
        cpu_percent,
        online_cpus: None,
        mem_used_bytes,
        mem_limit_bytes,
        mem_percent,
        net_rx_bytes,
        net_tx_bytes,
        disk_read_bytes,
        disk_write_bytes,
        pids,
        approximate_io: true,
    })
}

/// `docker info --format` template for daemon / VM CPU and memory capacity.
pub const INFO_FORMAT: &str =
    r#"{"NCPU":{{json .NCPU}},"MemTotal":{{json .MemTotal}},"OperatingSystem":{{json .OperatingSystem}}}"#;

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawInfo {
    #[serde(rename = "NCPU")]
    ncpu: Option<u32>,
    #[serde(rename = "MemTotal")]
    mem_total: Option<u64>,
    #[serde(rename = "OperatingSystem")]
    operating_system: Option<String>,
}

/// Parses the current memory usage (left side of `used / limit`) from `docker stats` `MemUsage`
/// (e.g. `"512MiB / 4GiB"`, `"1.42GiB / 8GiB"`, `"256MB / 2GB"`).
pub fn parse_mem_usage_bytes(mem_usage: &str) -> Option<u64> {
    let used = mem_usage.split('/').next()?.trim();
    if used.is_empty() {
        return None;
    }
    let split = used.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(used.len());
    let (num_str, unit_raw) = used.split_at(split);
    let num: f64 = num_str.parse().ok()?;
    if !num.is_finite() || num < 0.0 {
        return None;
    }
    let mult: f64 = match unit_raw.trim() {
        "" | "B" | "b" => 1.0,
        "KiB" | "Ki" => 1024.0,
        "MiB" | "Mi" => 1024.0 * 1024.0,
        "GiB" | "Gi" => 1024.0 * 1024.0 * 1024.0,
        "TiB" | "Ti" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "kB" | "KB" | "K" | "k" => 1000.0,
        "MB" | "M" | "m" => 1000.0 * 1000.0,
        "GB" | "G" | "g" => 1000.0 * 1000.0 * 1000.0,
        "TB" | "T" | "t" => 1000.0 * 1000.0 * 1000.0 * 1000.0,
        _ => return None,
    };
    let bytes = (num * mult).round();
    (bytes.is_finite() && bytes >= 0.0 && bytes <= u64::MAX as f64).then_some(bytes as u64)
}

/// Parses `docker info --format` [`INFO_FORMAT`] or Engine API `GET /info` JSON.
pub fn parse_info(text: &str) -> Option<DockerHostResources> {
    let raw: RawInfo = text
        .lines()
        .find(|l| l.trim_start().starts_with('{'))
        .and_then(|l| serde_json::from_str(l).ok())
        .or_else(|| serde_json::from_str(text).ok())?;
    Some(DockerHostResources {
        cpus: raw.ncpu.filter(|&n| n > 0),
        memory_bytes: raw.mem_total.filter(|&m| m > 0),
        operating_system: raw.operating_system.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()),
    })
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawInspect {
    host_config: RawInspectHostConfig,
    state: RawInspectState,
    config: RawInspectConfig,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawInspectHostConfig {
    nano_cpus: i64,
    cpu_quota: i64,
    cpu_period: i64,
    memory: i64,
    memory_swap: i64,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawInspectState {
    status: String,
    running: bool,
    #[serde(rename = "OOMKilled")]
    oom_killed: bool,
    exit_code: Option<i64>,
    finished_at: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawInspectConfig {
    labels: Option<BTreeMap<String, String>>,
}

/// Parses resource limits (`HostConfig`), OOM/exit status (`State`) and labels from `docker inspect` JSON
/// (either a single container object or a 1-element array).
pub fn parse_container_resource_inspect(text: &str) -> Option<DockerContainerResourceInspect> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let obj = match value {
        serde_json::Value::Array(mut items) => items.drain(..).next()?,
        other => other,
    };
    let raw: RawInspect = serde_json::from_value(obj).ok()?;
    let cpus = if raw.host_config.nano_cpus > 0 {
        Some(raw.host_config.nano_cpus as f64 / 1_000_000_000.0)
    } else if raw.host_config.cpu_quota > 0 {
        let period = if raw.host_config.cpu_period > 0 { raw.host_config.cpu_period } else { 100_000 };
        Some(raw.host_config.cpu_quota as f64 / period as f64)
    } else {
        None
    };
    let memory_bytes = (raw.host_config.memory > 0).then_some(raw.host_config.memory as u64);
    let memory_swap_bytes = if raw.host_config.memory_swap > 0 {
        Some(raw.host_config.memory_swap)
    } else if raw.host_config.memory_swap == -1 {
        Some(-1)
    } else {
        None
    };
    let oom_killed_flag = raw.state.oom_killed;
    let oom_killed = !raw.state.running && oom_killed_flag;
    let finished_at = (!raw.state.finished_at.is_empty() && !raw.state.finished_at.starts_with("0001-01-01"))
        .then_some(raw.state.finished_at);
    Some(DockerContainerResourceInspect {
        limits: DockerContainerLimits { cpus, memory_bytes, memory_swap_bytes },
        oom: DockerContainerOomState {
            oom_killed,
            oom_killed_flag,
            exit_code: raw.state.exit_code,
            running: raw.state.running,
            status: raw.state.status,
            finished_at,
        },
        labels: raw.config.labels.unwrap_or_default(),
    })
}

fn normalize_label_path(path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() && normalized.starts_with('/') { "/".to_owned() } else { trimmed.to_owned() }
}

/// Finds the dev container matching `folder` (and optional `config_path`) among `containers`,
/// preferring running containers and exact config file matches.
pub fn find_devcontainer_in(
    containers: &[DockerContainer],
    folder: &std::path::Path,
    config_path: Option<&std::path::Path>,
) -> Option<DockerContainer> {
    let want_folder = normalize_label_path(&folder.to_string_lossy());
    let want_canon = std::fs::canonicalize(folder).ok().map(|p| normalize_label_path(&p.to_string_lossy()));
    let want_cfg = config_path.map(|p| normalize_label_path(&p.to_string_lossy()));
    let want_cfg_canon =
        config_path.and_then(|p| std::fs::canonicalize(p).ok()).map(|p| normalize_label_path(&p.to_string_lossy()));

    let mut matches: Vec<(u8, &DockerContainer)> = containers
        .iter()
        .filter_map(|c| {
            let label_folder = c
                .labels
                .get("devcontainer.local_folder")
                .or_else(|| c.labels.get("vsch.local.folder"))
                .map(|s| normalize_label_path(s))?;
            let folder_match = label_folder == want_folder
                || want_canon.as_deref() == Some(label_folder.as_str())
                || std::fs::canonicalize(&label_folder)
                    .ok()
                    .map(|p| normalize_label_path(&p.to_string_lossy()))
                    .is_some_and(|p| p == want_folder || want_canon.as_deref() == Some(p.as_str()));
            if !folder_match {
                return None;
            }
            let cfg_score: u8 = match (&want_cfg, c.labels.get("devcontainer.config_file")) {
                (Some(want), Some(actual)) => {
                    let norm = normalize_label_path(actual);
                    if norm == *want || want_cfg_canon.as_deref() == Some(norm.as_str()) {
                        2
                    } else {
                        return None;
                    }
                }
                (Some(_), None) => 1,
                (None, _) => 1,
            };
            let run_score: u8 = if c.running() { 4 } else { 0 };
            Some((run_score + cfg_score, c))
        })
        .collect();
    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
    matches.into_iter().next().map(|(_, c)| c.clone())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawVolumeUsage {
    name: String,
    size: String,
}

/// `docker system df -v --format '{{json .Volumes}}'` volume name → human size.
pub fn parse_volume_sizes(text: &str) -> BTreeMap<String, String> {
    let trimmed = text.trim();
    let items: Vec<RawVolumeUsage> = if trimmed.is_empty() || trimmed == "null" {
        Vec::new()
    } else if let Ok(parsed) = serde_json::from_str::<Option<Vec<RawVolumeUsage>>>(trimmed) {
        parsed.unwrap_or_default()
    } else {
        lines::<RawVolumeUsage>(text).collect()
    };
    items
        .into_iter()
        .filter(|v| {
            let size = v.size.trim();
            !v.name.is_empty() && !size.is_empty() && !size.eq_ignore_ascii_case("n/a")
        })
        .map(|v| (v.name, v.size.trim().to_owned()))
        .collect()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawVersion {
    #[serde(rename = "Client")]
    client: Option<RawVersionPart>,
    #[serde(rename = "Server")]
    server: Option<RawVersionPart>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawVersionPart {
    version: String,
    context: Option<String>,
}

/// Availability from `docker version --format '{{json .}}'` (stdout, stderr, exit status).
/// Without a daemon docker still prints the client half (with `"Server": null`)
/// and explains the problem on stderr.
pub fn parse_version(stdout: &str, stderr: &str, success: bool) -> DockerAvailability {
    let parsed: RawVersion = stdout
        .lines()
        .find(|l| l.trim_start().starts_with('{'))
        .and_then(|l| serde_json::from_str(l).ok())
        .unwrap_or_default();
    let context = parsed.client.as_ref().and_then(|c| c.context.clone()).filter(|c| !c.is_empty());
    match (&parsed.server, success) {
        (Some(server), true) if !server.version.is_empty() => DockerAvailability::Ready {
            client_version: parsed.client.map(|c| c.version).unwrap_or_default(),
            server_version: server.version.clone(),
            context,
        },
        _ => {
            let message = stderr
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("Cannot connect to the Docker daemon")
                .to_owned();
            DockerAvailability::DaemonDown { message, context }
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RawEvent {
    #[serde(rename = "Type")]
    kind: String,
    #[serde(rename = "Action")]
    action: String,
    #[serde(rename = "Actor")]
    actor: RawActor,
    /// Old-style field (`docker events` before API 1.22 had only these).
    id: String,
    #[serde(alias = "Status")]
    status: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct RawActor {
    #[serde(rename = "ID")]
    id: String,
    attributes: BTreeMap<String, String>,
}

/// One `docker events --format '{{json .}}'` line, or `None` for events that do
/// not change what the Services view shows (exec sessions, attach, resize…).
pub fn parse_event(line: &str) -> Option<DockerEvent> {
    let raw: RawEvent = serde_json::from_str(line.trim()).ok()?;
    let action = if raw.action.is_empty() { raw.status } else { raw.action };
    let object = if raw.kind.is_empty() { "container".to_owned() } else { raw.kind };
    if !matches!(object.as_str(), "container" | "image" | "volume" | "network") {
        return None;
    }
    let verb = action.split(':').next().unwrap_or_default().trim();
    let noisy = verb == "exec"
        || verb.starts_with("exec_")
        || matches!(
            verb,
            "attach" | "detach" | "resize" | "top" | "commit" | "copy" | "archive-path" | "extract-to-dir" | "export"
        );
    if noisy || verb.is_empty() {
        return None;
    }
    let id = if raw.actor.id.is_empty() { raw.id } else { raw.actor.id };
    Some(DockerEvent { name: raw.actor.attributes.get("name").cloned(), object, action: verb.to_owned(), id })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_keep_commas_inside_values() {
        let l = parse_labels(
            "com.docker.compose.project=demo,com.docker.compose.project.config_files=/a/x.yml,/a/y.yml,k=v",
        );
        assert_eq!(l["com.docker.compose.project"], "demo");
        assert_eq!(l["com.docker.compose.project.config_files"], "/a/x.yml,/a/y.yml");
        assert_eq!(l["k"], "v");
        assert!(parse_labels("").is_empty());
    }

    #[test]
    fn short_ids() {
        assert_eq!(short_id("sha256:0123456789abcdef"), "0123456789ab");
        assert_eq!(short_id("abc"), "abc");
    }

    #[test]
    fn image_reference() {
        let img = |repo: &str, tag: &str| DockerImage {
            id: "sha256:feedfacecafe0000".into(),
            repository: repo.into(),
            tag: tag.into(),
            size: String::new(),
            created_since: String::new(),
        };
        assert_eq!(img("postgres", "16").reference(), "postgres:16");
        assert_eq!(img("<none>", "<none>").reference(), "feedfacecafe");
        assert_eq!(img("local/app", "<none>").reference(), "local/app");
    }

    #[test]
    fn version_without_daemon() {
        let out = r#"{"Client":{"Version":"24.0.2","Context":"orbstack"},"Server":null}"#;
        let err = "Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?\n";
        assert_eq!(
            parse_version(out, err, false),
            DockerAvailability::DaemonDown {
                message: "Cannot connect to the Docker daemon at unix:///x.sock. Is the docker daemon running?".into(),
                context: Some("orbstack".into())
            }
        );
        let ok = r#"{"Client":{"Version":"27.1.1","Context":"default"},"Server":{"Version":"27.1.1"}}"#;
        assert!(
            matches!(parse_version(ok, "", true), DockerAvailability::Ready { ref server_version, .. } if server_version == "27.1.1")
        );
    }

    #[test]
    fn events_skip_exec_noise() {
        let start = r#"{"status":"start","id":"c1","from":"nginx","Type":"container","Action":"start","Actor":{"ID":"c1","Attributes":{"name":"web"}},"scope":"local","time":1}"#;
        assert_eq!(
            parse_event(start),
            Some(DockerEvent {
                object: "container".into(),
                action: "start".into(),
                id: "c1".into(),
                name: Some("web".into())
            })
        );
        let exec = r#"{"Type":"container","Action":"exec_start: sh","Actor":{"ID":"c1","Attributes":{}}}"#;
        assert_eq!(parse_event(exec), None);
        let health = r#"{"Type":"container","Action":"health_status: healthy","Actor":{"ID":"c1","Attributes":{}}}"#;
        assert_eq!(parse_event(health).map(|e| e.action), Some("health_status".into()));
        let daemon = r#"{"Type":"daemon","Action":"reload","Actor":{"ID":"d","Attributes":{}}}"#;
        assert_eq!(parse_event(daemon), None);
        assert_eq!(parse_event("not json"), None);
    }

    #[test]
    fn parses_docker_info_and_container_resource_inspect() {
        let info = parse_info(r#"{"NCPU":6,"MemTotal":8589934592,"OperatingSystem":"OrbStack"}"#).unwrap();
        assert_eq!(
            info,
            DockerHostResources {
                cpus: Some(6),
                memory_bytes: Some(8 * 1024 * 1024 * 1024),
                operating_system: Some("OrbStack".into()),
            }
        );

        let inspect_nano = r#"[{
            "HostConfig": { "NanoCpus": 2500000000, "Memory": 4294967296, "MemorySwap": 8589934592 },
            "State": { "Status": "exited", "Running": false, "OOMKilled": true, "ExitCode": 137, "FinishedAt": "2026-12-02T10:00:00Z" },
            "Config": { "Labels": { "devcontainer.local_folder": "/work/app" } }
        }]"#;
        let parsed = parse_container_resource_inspect(inspect_nano).unwrap();
        assert_eq!(parsed.limits.cpus, Some(2.5));
        assert_eq!(parsed.limits.memory_bytes, Some(4 * 1024 * 1024 * 1024));
        assert_eq!(parsed.limits.memory_swap_bytes, Some(8 * 1024 * 1024 * 1024));
        assert!(parsed.oom.oom_killed);
        assert!(parsed.oom.oom_killed_flag);
        assert_eq!(parsed.oom.exit_code, Some(137));

        // CpuQuota/CpuPeriod fallback. A SIGKILL alone does not identify an OOM exit.
        let inspect_quota = r#"{
            "HostConfig": { "NanoCpus": 0, "CpuQuota": 150000, "CpuPeriod": 100000, "Memory": 0, "MemorySwap": -1 },
            "State": { "Status": "exited", "Running": false, "OOMKilled": false, "ExitCode": 137, "FinishedAt": "0001-01-01T00:00:00Z" },
            "Config": {}
        }"#;
        let parsed_quota = parse_container_resource_inspect(inspect_quota).unwrap();
        assert_eq!(parsed_quota.limits.cpus, Some(1.5));
        assert_eq!(parsed_quota.limits.memory_bytes, None);
        assert_eq!(parsed_quota.limits.memory_swap_bytes, Some(-1));
        assert!(!parsed_quota.oom.oom_killed);
        assert!(!parsed_quota.oom.oom_killed_flag);
        assert_eq!(parsed_quota.oom.finished_at, None);

        let inspect_unset_swap = r#"{
            "HostConfig": { "NanoCpus": 0, "Memory": 0, "MemorySwap": 0 },
            "State": { "Status": "running", "Running": true, "OOMKilled": false },
            "Config": {}
        }"#;
        let parsed_unset = parse_container_resource_inspect(inspect_unset_swap).unwrap();
        assert_eq!(parsed_unset.limits.memory_swap_bytes, None);
    }

    #[test]
    fn parses_docker_stats_memory_usage_bytes() {
        assert_eq!(parse_mem_usage_bytes("512MiB / 4GiB"), Some(512 * 1024 * 1024));
        assert_eq!(parse_mem_usage_bytes("1.5GiB / 8GiB"), Some(1536 * 1024 * 1024));
        assert_eq!(parse_mem_usage_bytes("250MB / 2GB"), Some(250_000_000));
        assert_eq!(parse_mem_usage_bytes("0B / 0B"), Some(0));
        assert_eq!(parse_mem_usage_bytes("invalid"), None);
    }

    #[test]
    fn finds_matching_devcontainer_preferring_running() {
        let make = |id: &str, state: &str, folder: &str, cfg: &str| DockerContainer {
            id: id.into(),
            name: id.into(),
            image: "debian".into(),
            command: "sleep".into(),
            state: state.into(),
            status: state.into(),
            ports: String::new(),
            created_at: String::new(),
            compose_project: None,
            compose_service: None,
            compose_working_dir: None,
            compose_files: Vec::new(),
            mounts: Vec::new(),
            networks: Vec::new(),
            labels: BTreeMap::from([
                ("devcontainer.local_folder".into(), folder.into()),
                ("devcontainer.config_file".into(), cfg.into()),
            ]),
        };
        let list = vec![
            make("stopped-c", "exited", "/work/app", "/work/app/.devcontainer/devcontainer.json"),
            make("running-c", "running", "/work/app", "/work/app/.devcontainer/devcontainer.json"),
            make("other-c", "running", "/work/other", "/work/other/.devcontainer/devcontainer.json"),
        ];
        let found = find_devcontainer_in(
            &list,
            std::path::Path::new("/work/app"),
            Some(std::path::Path::new("/work/app/.devcontainer/devcontainer.json")),
        )
        .unwrap();
        assert_eq!(found.id, "running-c");
    }

    #[test]
    fn parses_rfc3339_timestamps() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("2026-12-04T18:12:06.250999999Z"), Some(1_796_407_926_250));
        assert_eq!(parse_rfc3339_ms("2026-12-04T10:12:06.5-08:00"), Some(1_796_407_926_500));
        assert_eq!(parse_rfc3339_ms("0001-01-01T00:00:00Z"), None);
    }

    #[test]
    fn parses_engine_stats_frames_for_cgroup_v1_v2_and_stopped_containers() {
        let mut state = EngineStatsState::default();
        // cgroup v2 frame with multi-core CPU (> 100%), multiple interfaces, and blkio.
        let frame = r#"{
            "read": "2026-12-04T18:12:06.500000000Z",
            "pids_stats": { "current": 17 },
            "blkio_stats": {
                "io_service_bytes_recursive": [
                    { "major": 259, "minor": 0, "op": "read", "value": 274000000 },
                    { "major": 259, "minor": 0, "op": "write", "value": 11400000000 },
                    { "major": 259, "minor": 0, "op": "sync", "value": 999 }
                ]
            },
            "cpu_stats": {
                "cpu_usage": { "total_usage": 250000000 },
                "system_cpu_usage": 2000000000,
                "online_cpus": 4
            },
            "precpu_stats": {
                "cpu_usage": { "total_usage": 100000000 },
                "system_cpu_usage": 1500000000,
                "online_cpus": 4
            },
            "memory_stats": {
                "usage": 1000000000,
                "stats": { "inactive_file": 100000000 },
                "limit": 4000000000
            },
            "networks": {
                "eth0": { "rx_bytes": 280000000, "tx_bytes": 1000000 },
                "eth1": { "rx_bytes": 1000000, "tx_bytes": 200000 }
            }
        }"#;
        let sample = parse_engine_stats_frame(frame, &mut state, 0).unwrap();
        assert_eq!(sample.timestamp_ms, 1_796_407_926_500);
        // (150M / 500M) * 4 * 100 = 120%
        assert!((sample.cpu_percent - 120.0).abs() < 1e-6);
        assert_eq!(sample.online_cpus, Some(4));
        assert_eq!(sample.mem_used_bytes, 900_000_000);
        assert_eq!(sample.mem_limit_bytes, 4_000_000_000);
        assert!((sample.mem_percent - 22.5).abs() < 1e-6);
        assert_eq!(sample.net_rx_bytes, 281_000_000);
        assert_eq!(sample.net_tx_bytes, 1_200_000);
        assert_eq!(sample.disk_read_bytes, 274_000_000);
        assert_eq!(sample.disk_write_bytes, 11_400_000_000);
        assert_eq!(sample.pids, 17);
        assert!(!sample.approximate_io);

        // Next frame omits `precpu_stats`: uses saved EngineStatsState from previous frame.
        let frame2 = r#"{
            "read": "2026-12-04T18:12:07.500000000Z",
            "cpu_stats": {
                "cpu_usage": { "total_usage": 300000000 },
                "system_cpu_usage": 2500000000,
                "online_cpus": 4
            },
            "memory_stats": {
                "usage": 500000000,
                "stats": { "total_inactive_file": 50000000 },
                "limit": 4000000000
            }
        }"#;
        let sample2 = parse_engine_stats_frame(frame2, &mut state, 0).unwrap();
        // (50M / 500M) * 4 * 100 = 40%
        assert!((sample2.cpu_percent - 40.0).abs() < 1e-6);
        assert_eq!(sample2.mem_used_bytes, 450_000_000);

        // Final stopped-container empty frame is ignored.
        let stopped = r#"{"read":"0001-01-01T00:00:00Z","cpu_stats":{},"memory_stats":{}}"#;
        assert_eq!(parse_engine_stats_frame(stopped, &mut state, 1234), None);
    }

    #[test]
    fn docker_without_a_state_field_reads_the_state_from_the_status() {
        let error = "Template parsing error: template: :1:110: executing \"\" at <.State>: \
                     can't evaluate field State in type *formatter.containerContext";
        assert!(rejects_state_field(error));
        assert!(!rejects_state_field("Cannot connect to the Docker daemon"));
        let format = ps_format_without_state();
        assert!(!format.contains("State") && format.contains(r#""Status":{{json .Status}}"#), "{format}");

        for (status, state) in [
            ("Up 2 hours (healthy)", "running"),
            ("Up 2 hours (Paused)", "paused"),
            ("Restarting (1) 5 seconds ago", "restarting"),
            ("Created", "created"),
            ("Exited (0) 3 days ago", "exited"),
            ("Removal In Progress", "removing"),
            ("Dead", "dead"),
        ] {
            let line = format!(r#"{{"ID":"a","Names":"web","Status":"{status}"}}"#);
            assert_eq!(parse_containers(&line)[0].state, state, "{status}");
        }
    }

    #[test]
    fn parses_cli_stats_stream_lines_with_ansi_screen_clear() {
        let line = "\x1b[2J\x1b[H{\"CPUPerc\":\"12.34%\",\"MemUsage\":\"891.8MiB / 114.3GiB\",\"MemPerc\":\"0.76%\",\"NetIO\":\"281MB / 1.2MB\",\"BlockIO\":\"274MB / 11.4GB\",\"PIDs\":\"17\"}";
        let sample = parse_cli_stats_sample(line, 42_000).unwrap();
        assert_eq!(sample.timestamp_ms, 42_000);
        assert!((sample.cpu_percent - 12.34).abs() < 1e-6);
        assert!(sample.mem_used_bytes > 930_000_000 && sample.mem_used_bytes < 940_000_000);
        assert_eq!(sample.net_rx_bytes, 281_000_000);
        assert_eq!(sample.net_tx_bytes, 1_200_000);
        assert_eq!(sample.disk_read_bytes, 274_000_000);
        assert_eq!(sample.disk_write_bytes, 11_400_000_000);
        assert_eq!(sample.pids, 17);
        assert!(sample.approximate_io);
    }
}
