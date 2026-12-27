//! Answering other plugins (API 1.27).

use crate::{Error, Project};

/// Answers calls to the plugin's `[[exports]]`: register with `register_plugin!(T, api)`.
///
/// While it answers, the plugin has only the capabilities the export lists under `uses`;
/// anything else is [`Error::Denied`]. There is no window, so nothing can be asked.
pub trait ApiProvider {
    /// `caller` is the calling plugin's id, set by the IDE. `api` and `method` are ones the
    /// manifest declares. `params` is JSON, and so must the answer be.
    fn call_api(
        &mut self,
        project: &Project,
        caller: &str,
        api: &str,
        method: &str,
        params: Option<&str>,
    ) -> Result<String, Error>;
}
