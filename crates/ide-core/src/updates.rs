use crate::RequestId;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::time::{Duration, Instant};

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
