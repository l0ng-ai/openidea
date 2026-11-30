use crate::RequestId;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Whether version `latest` is newer than `current`: `1.10.0` > `1.9.2`, `1.0.1` > `1.0`, and a
/// release is newer than its pre-releases. Versions that don't start with a number can't be
/// ordered, so any difference counts as newer.
pub fn is_newer(latest: &str, current: &str) -> bool {
    use std::cmp::Ordering;
    fn parts(v: &str) -> Vec<&str> {
        v.trim().trim_start_matches('v').split(['.', '-', '+']).collect()
    }
    let (a, b) = (parts(latest), parts(current));
    let numeric = |p: &[&str]| p.first().is_some_and(|x| x.parse::<u64>().is_ok());
    if !numeric(&a) || !numeric(&b) {
        return latest.trim() != current.trim();
    }
    for (x, y) in a.iter().zip(&b) {
        let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => Ordering::Greater,
            (Err(_), Ok(_)) => Ordering::Less,
            (Err(_), Err(_)) => x.cmp(y),
        };
        if ord != Ordering::Equal {
            return ord == Ordering::Greater;
        }
    }
    // One is the other plus more parts: a number (`1.0.1` vs `1.0`) makes it newer, a
    // pre-release tag (`1.0.0-beta` vs `1.0.0`) older.
    match (a.get(b.len()), b.get(a.len())) {
        (Some(extra), None) => extra.parse::<u64>().is_ok(),
        (None, Some(extra)) => extra.parse::<u64>().is_err(),
        _ => false,
    }
}

pub const CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum UpdateSource {
    #[default]
    Github,
    Cnb,
}

impl UpdateSource {
    pub fn resolve(preference: &str, locale: &str, system_locale: &str) -> Self {
        match preference {
            "github" => return Self::Github,
            "cnb" => return Self::Cnb,
            _ => {}
        }
        let locale = locale.trim();
        let locale = if matches!(locale, "" | "auto" | "system") { system_locale } else { locale };
        if locale.split(['-', '_']).next().is_some_and(|base| base.eq_ignore_ascii_case("zh")) {
            Self::Cnb
        } else {
            Self::Github
        }
    }
}

/// System Settings › Updates › Update channel: which release line updates come from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateChannel {
    /// `releases/latest`, never a prerelease, mirrored on CNB.
    Stable,
    /// The rolling `nightly` release (nightly.yml), on GitHub only.
    Nightly,
}

impl UpdateChannel {
    /// The channel a build of `version` updates from unless the setting says otherwise.
    pub fn of_version(version: &str) -> Self {
        if version.contains("-nightly.") { Self::Nightly } else { Self::Stable }
    }

    /// The `general.updateChannel` setting; anything else follows this build.
    pub fn resolve(preference: &str) -> Self {
        match preference {
            "stable" => Self::Stable,
            "nightly" => Self::Nightly,
            _ => Self::of_version(env!("CARGO_PKG_VERSION")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "nightly",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    pub enabled: bool,
    pub update: Option<UpdateInfo>,
}

/// Stage of an application-wide update installation, broadcast to every window.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UpdateInstallPhase {
    Downloading { downloaded: f64, total: Option<f64> },
    Installing,
    Installed,
    Cancelled,
    Failed { message: String },
}

/// Process-wide state of the active or most recent update installation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallState {
    pub version: String,
    pub source: UpdateSource,
    pub request_id: RequestId,
    pub phase: UpdateInstallPhase,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    /// Unix milliseconds of the last successful check in this process.
    pub last_checked: Option<f64>,
    pub checking: bool,
    /// Process-wide state of the active or most recent update installation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<UpdateInstallState>,
}

/// One schedule and announcement history for the desktop process, independent of its windows.
#[derive(Default)]
pub struct UpdatePolicy {
    attempted: Option<Instant>,
    pub status: UpdateStatus,
    /// Announced versions mapped to the window that received the automatic announcement (`None` for manual checks).
    announced: HashMap<String, Option<String>>,
}

impl UpdatePolicy {
    pub fn due_in(&self, now: Instant) -> Duration {
        self.attempted.map_or(Duration::ZERO, |at| CHECK_INTERVAL.saturating_sub(now.saturating_duration_since(at)))
    }

    pub fn begin(&mut self, now: Instant) {
        self.attempted = Some(now);
        self.status.checking = true;
    }

    pub fn finish(&mut self, checked_at: Option<f64>) {
        self.status.checking = false;
        if let Some(at) = checked_at {
            self.status.last_checked = Some(at);
        }
    }

    pub fn announced(&self, version: &str) -> bool {
        self.announced.contains_key(version)
    }

    /// Manual checks always show their result, but also count as an announcement.
    pub fn announce(&mut self, version: &str) -> bool {
        self.announce_for_window(version, None)
    }

    /// Records an announcement, tracking the owner window for automatic announcements so a
    /// surviving window can be notified if the original owner closes before installing.
    pub fn announce_for_window(&mut self, version: &str, owner: Option<&str>) -> bool {
        if self.announced.contains_key(version) {
            return false;
        }
        self.announced.insert(version.to_owned(), owner.map(str::to_owned));
        true
    }

    /// Releases automatic announcements owned by a closed window so another ready window can show them.
    /// Returns `true` if any announcement was released.
    pub fn release_window_announcements(&mut self, window: &str) -> bool {
        if self.install_in_progress() || self.install_completed() {
            return false;
        }
        let before = self.announced.len();
        self.announced.retain(|_, owner| owner.as_deref() != Some(window));
        self.announced.len() != before
    }

    pub fn install_in_progress(&self) -> bool {
        matches!(
            self.status.install.as_ref().map(|i| &i.phase),
            Some(UpdateInstallPhase::Downloading { .. } | UpdateInstallPhase::Installing)
        )
    }

    pub fn install_completed(&self) -> bool {
        matches!(self.status.install.as_ref().map(|i| &i.phase), Some(UpdateInstallPhase::Installed))
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn newer_versions() {
        assert!(is_newer("0.10.0", "0.9.2"));
        assert!(is_newer("v0.3.22", "0.3.21"));
        assert!(!is_newer("0.3.21", "0.3.22"));
        assert!(!is_newer("2.3.0", "v2.3.0"));
        assert!(is_newer("1.0.1", "1.0"));
        assert!(!is_newer("1.0", "1.0.1"));
        assert!(is_newer("1.0.0", "1.0.0-beta.1"));
        assert!(!is_newer("1.0.0-beta.1", "1.0.0"));
        assert!(is_newer("1.0.0-beta.2", "1.0.0-beta.1"));
        assert!(is_newer("1.40.0-202410011450", "1.40.0-202409261450"));
        assert!(is_newer("2026.10.22", "2026.9.30"));
        // Unordered formats: any difference is an update.
        assert!(is_newer("release-b", "release-a"));
        assert!(!is_newer("nightly", "nightly"));
    }

    use super::*;

    #[test]
    fn automatic_and_manual_checks_resolve_the_same_preferred_source() {
        for (preference, locale, system, expected) in [
            ("auto", "zh-CN", "en-US", UpdateSource::Cnb),
            ("auto", " ZH_CN ", "en-US", UpdateSource::Cnb),
            ("auto", "system", "zh-CN", UpdateSource::Cnb),
            ("auto", "auto", "zh-TW", UpdateSource::Cnb),
            ("auto", "", "zh", UpdateSource::Cnb),
            ("auto", "en", "zh-CN", UpdateSource::Github),
            ("github", "zh", "zh-CN", UpdateSource::Github),
            ("cnb", "en", "en-US", UpdateSource::Cnb),
        ] {
            assert_eq!(UpdateSource::resolve(preference, locale, system), expected);
        }
    }

    #[test]
    fn channel_follows_the_build_unless_chosen() {
        assert_eq!(UpdateChannel::of_version("0.1.57"), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::of_version("0.1.58-nightly.20261203"), UpdateChannel::Nightly);
        assert_eq!(UpdateChannel::of_version("0.1.58-nightly.20261203.2"), UpdateChannel::Nightly);
        assert_eq!(UpdateChannel::of_version("0.2.0-beta.1"), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::resolve("stable"), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::resolve("nightly"), UpdateChannel::Nightly);
        let build = UpdateChannel::of_version(env!("CARGO_PKG_VERSION"));
        for other in ["", "auto", "Nightly", "eap"] {
            assert_eq!(UpdateChannel::resolve(other), build);
        }
    }

    #[test]
    fn checks_at_startup_and_every_four_hours_even_after_failure() {
        let mut policy = UpdatePolicy::default();
        let now = Instant::now();
        assert_eq!(policy.due_in(now), Duration::ZERO);
        policy.begin(now);
        assert!(policy.status.checking);
        policy.finish(None);
        assert_eq!(policy.status.last_checked, None);
        assert_eq!(policy.due_in(now + CHECK_INTERVAL - Duration::from_secs(1)), Duration::from_secs(1));
        assert_eq!(policy.due_in(now + CHECK_INTERVAL), Duration::ZERO);
        policy.begin(now + CHECK_INTERVAL);
        policy.finish(Some(1234.0));
        assert_eq!(policy.status.last_checked, Some(1234.0));
        assert!(!policy.status.checking);
        assert_eq!(policy.due_in(now + CHECK_INTERVAL), CHECK_INTERVAL);
    }

    #[test]
    fn manual_checks_reset_the_schedule_without_losing_last_success_on_failure() {
        let mut policy = UpdatePolicy::default();
        let now = Instant::now();
        policy.begin(now);
        policy.finish(Some(1000.0));
        policy.begin(now + Duration::from_secs(60));
        policy.finish(None);
        assert_eq!(policy.status.last_checked, Some(1000.0));
        assert_eq!(policy.due_in(now + CHECK_INTERVAL), Duration::from_secs(60));
    }

    #[test]
    fn announcements_are_per_version_across_windows_sources_and_manual_checks() {
        let mut policy = UpdatePolicy::default();
        assert!(policy.announce("0.1.40"));
        assert!(!policy.announce("0.1.40"));
        assert!(policy.announce("0.1.41"));
        assert!(!policy.announce("0.1.40"));
        assert!(UpdatePolicy::default().announce("0.1.40"));
    }

    #[test]
    fn closing_announced_owner_releases_automatic_announcement_unless_installing_or_installed() {
        let mut policy = UpdatePolicy::default();
        assert!(policy.announce_for_window("0.1.56", Some("main")));
        assert!(!policy.release_window_announcements("project-2"));
        assert!(policy.announced("0.1.56"));

        assert!(policy.release_window_announcements("main"));
        assert!(!policy.announced("0.1.56"));

        assert!(policy.announce_for_window("0.1.56", Some("project-2")));
        policy.status.install = Some(UpdateInstallState {
            version: "0.1.56".into(),
            source: UpdateSource::Github,
            request_id: RequestId(1),
            phase: UpdateInstallPhase::Downloading { downloaded: 10.0, total: Some(100.0) },
        });
        assert!(!policy.release_window_announcements("project-2"));
        assert!(policy.announced("0.1.56"));
    }
}
