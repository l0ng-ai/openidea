//! Ratings and reviews of marketplace plugins. Reading them needs no account.

use crate::{Account, service, signed_out};
use ide_core::{IdeError, IdeResult};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::time::{Duration, Instant};

/// What a plugin's reviews add up to.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginRating {
    pub count: u32,
    /// `None` while there are too few reviews for one.
    #[specta(type = Option<specta_typescript::Number>)]
    pub average: Option<f64>,
    /// Reviews with 1, 2, 3, 4 and 5 stars.
    pub distribution: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewAuthor {
    pub display_name: String,
    pub avatar_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginReview {
    pub id: String,
    pub rating: u8,
    /// Plain text; empty for a rating alone.
    pub body: String,
    /// The plugin version it was written for.
    pub plugin_version: String,
    pub author: ReviewAuthor,
    /// Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub updated_at: u64,
    /// The publisher's answer.
    pub reply: Option<PublisherReply>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PublisherReply {
    pub body: String,
    pub author: ReviewAuthor,
    /// Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub updated_at: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewPage {
    pub rating: PluginRating,
    pub reviews: Vec<PluginReview>,
    /// Continues the list.
    pub next_cursor: Option<String>,
}

/// What the signed-in user is to a plugin.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OwnReview {
    pub review: Option<PluginReview>,
    /// Their review was taken down by a moderator.
    pub hidden: bool,
    /// They publish the plugin: they can reply to its reviews, but not write one.
    pub owner: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ReviewSort {
    Newest,
    Highest,
    Lowest,
}

/// What is reported: the review, or the publisher's reply to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ReportTarget {
    Review,
    Reply,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum ReportReason {
    Spam,
    Abuse,
    OffTopic,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ReviewNewsKind {
    /// Somebody reviewed a plugin the user publishes.
    Review,
    /// A publisher replied to the user's review.
    Reply,
}

/// Something about the user's plugins or reviews they haven't been told yet.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewNews {
    pub kind: ReviewNewsKind,
    /// The plugin's id.
    pub plugin: String,
    /// The name of whoever wrote it.
    pub from: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    #[serde(flatten)]
    news: ReviewNews,
    created_at: u64,
    read: bool,
}

#[derive(Deserialize)]
struct Notifications {
    notifications: Vec<Listed>,
}

/// When the news was last asked for, and up to when it was handed out.
#[derive(Default)]
pub(crate) struct News {
    asked: Option<Instant>,
    told: u64,
}

/// Every window asks; the service is asked for them all at most this often.
const NEWS_INTERVAL: Duration = Duration::from_secs(30 * 60);

/// An id that becomes part of an address.
fn segment(id: &str) -> IdeResult<&str> {
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    if id.is_empty() || id.starts_with('.') || !id.bytes().all(plain) {
        return Err(IdeError::invalid("not an id"));
    }
    Ok(id)
}

impl Account {
    /// A page of the reviews of `plugin`; `cursor` continues after the page before.
    pub async fn reviews(&self, plugin: &str, sort: ReviewSort, cursor: Option<&str>) -> IdeResult<ReviewPage> {
        let sort = match sort {
            ReviewSort::Newest => "newest",
            ReviewSort::Highest => "highest",
            ReviewSort::Lowest => "lowest",
        };
        let mut path = format!("/v1/plugins/{}/reviews?sort={sort}", segment(plugin)?);
        if let Some(cursor) = cursor {
            path.push_str("&cursor=");
            path.push_str(segment(cursor)?);
        }
        let response = self.service.send(Method::GET, &path, None, None).await.map_err(|refusal| refusal.error)?;
        service::camel_case(response).await
    }

    /// The signed-in user's own review of `plugin`; `None` when nobody is signed in.
    pub async fn own_review(&self, plugin: &str) -> IdeResult<Option<OwnReview>> {
        let Some(response) = self.send(Method::GET, &format!("/v1/plugins/{}/me", segment(plugin)?), None).await?
        else {
            return Ok(None);
        };
        let answer: serde_json::Value = service::camel_case(response).await?;
        let unexpected = |e: serde_json::Error| service::unexpected(&e);
        Ok(Some(OwnReview {
            hidden: answer["review"]["hidden"].as_bool().unwrap_or_default(),
            owner: answer["owner"].as_bool().unwrap_or_default(),
            review: serde_json::from_value(answer["review"].clone()).map_err(unexpected)?,
        }))
    }

    async fn change(&self, method: Method, path: &str, body: Option<serde_json::Value>) -> IdeResult<()> {
        self.send(method, path, body.as_ref()).await?.ok_or_else(signed_out).map(drop)
    }

    /// Writes or replaces the user's review of `plugin`, whose `version` they use.
    pub async fn save_review(
        &self,
        plugin: &str,
        rating: u8,
        body: &str,
        version: &str,
        language: Option<&str>,
    ) -> IdeResult<()> {
        let mut review = json!({
            "rating": rating,
            "body": body.trim(),
            "plugin_version": version,
            "ide_version": env!("CARGO_PKG_VERSION"),
        });
        if let Some(language) = language {
            review["language"] = language.into();
        }
        self.change(Method::PUT, &format!("/v1/plugins/{}/review", segment(plugin)?), Some(review)).await
    }

    pub async fn delete_review(&self, plugin: &str) -> IdeResult<()> {
        self.change(Method::DELETE, &format!("/v1/plugins/{}/review", segment(plugin)?), None).await
    }

    /// Answers `review` as the plugin's publisher; without a `body` the answer is deleted.
    pub async fn reply(&self, review: &str, body: Option<&str>) -> IdeResult<()> {
        let path = format!("/v1/reviews/{}/reply", segment(review)?);
        match body {
            Some(body) => self.change(Method::PUT, &path, Some(json!({ "body": body.trim() }))).await,
            None => self.change(Method::DELETE, &path, None).await,
        }
    }

    /// Reports `review`, or the reply to it, to the moderators.
    pub async fn report(
        &self,
        review: &str,
        target: ReportTarget,
        reason: ReportReason,
        details: &str,
    ) -> IdeResult<()> {
        let report = json!({ "target": target, "reason": reason, "details": details.trim() });
        self.change(Method::POST, &format!("/v1/reviews/{}/reports", segment(review)?), Some(report)).await
    }

    /// The unread news, newest first, marked read: each is handed out once, whichever window or
    /// computer asks first. Nothing is requested when nobody is signed in.
    pub async fn take_news(&self) -> IdeResult<Vec<ReviewNews>> {
        if !self.is_signed_in() {
            return Ok(Vec::new());
        }
        let mut state = self.news.lock().await;
        if state.asked.is_some_and(|at| at.elapsed() < NEWS_INTERVAL) {
            return Ok(Vec::new());
        }
        state.asked = Some(Instant::now());
        let Some(response) = self.send(Method::GET, "/v1/notifications", None).await? else { return Ok(Vec::new()) };
        let Notifications { notifications } = service::camel_case(response).await?;
        let told = state.told;
        let unread: Vec<Listed> = notifications.into_iter().filter(|n| !n.read && n.created_at > told).collect();
        if let Some(until) = unread.iter().map(|n| n.created_at).max() {
            self.change(Method::POST, "/v1/notifications/read", Some(json!({ "until": until }))).await?;
            state.told = until;
        }
        Ok(unread.into_iter().map(|n| n.news).collect())
    }
}
