//! Questions to the language servers. A server starts with the first document opened for it and
//! then loads the project, and until it has, its answers are empty or partial. The tools wait for
//! that as long as the call allows, and fail when it takes longer instead of answering early.

use super::tool::{Call, Param, ParamType};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, DocId, IdeError, IdeResult, RequestId};
use std::time::Duration;
use tokio::time::Instant;

/// How long a call without `timeout` waits; [`timeout_param`] says so too.
const DEFAULT_TIMEOUT_MS: usize = 60_000;
/// The pause before an answer the server withdrew is asked for again.
const RETRY_DELAY: Duration = Duration::from_millis(150);

pub(super) fn timeout_param() -> Param {
    Param::optional(
        "timeout",
        ParamType::Integer,
        "Milliseconds to wait for the language server to start, index and answer (default 60000); the call fails if \
         it is not ready by then",
    )
}

/// How long a call waits for the language servers in all, however often it asks them.
pub(super) struct Patience {
    started: Instant,
    deadline: Instant,
}

impl Patience {
    /// The call's `timeout`, from now on.
    pub(super) fn of(call: &Call) -> IdeResult<Self> {
        let started = Instant::now();
        Ok(Self { started, deadline: started + super::run::timeout(call, DEFAULT_TIMEOUT_MS)? })
    }

    /// The outcome of `work`, unless the time runs out first.
    pub(super) async fn within<T>(&self, work: impl Future<Output = T>) -> IdeResult<T> {
        tokio::time::timeout_at(self.deadline, work).await.map_err(|_| not_ready(&[], self.started.elapsed()))
    }
}

/// [`ask_within`] the call's `timeout`, for a call that asks once.
pub(super) async fn ask<T, Fut>(
    call: &Call,
    doc: DocId,
    capability: &str,
    empty: impl Fn(&T) -> bool,
    query: impl Fn(CancellationToken) -> Fut,
) -> IdeResult<T>
where
    Fut: Future<Output = IdeResult<T>>,
{
    ask_within(&Patience::of(call)?, call, doc, capability, empty, query).await
}

/// The final answer of `query` about the open document `doc`: asked once the servers with
/// `capability` have loaded the project, and again when one was still loading afterwards, withdrew
/// the answer, or gave one that is `empty` before it settled. Fails when `patience` runs out
/// first; the token given to `query` is then cancelled, as it is when the client cancels.
pub(super) async fn ask_within<T, Fut>(
    patience: &Patience,
    call: &Call,
    doc: DocId,
    capability: &str,
    empty: impl Fn(&T) -> bool,
    query: impl Fn(CancellationToken) -> Fut,
) -> IdeResult<T>
where
    Fut: Future<Output = IdeResult<T>>,
{
    let lsp = &call.project().lsp;
    let &Patience { started, deadline } = patience;
    let left = || deadline.saturating_duration_since(Instant::now());
    let mut settled = false;
    loop {
        let waiting = lsp.wait_loaded(doc, capability, settled, left(), &call.cancel).await?;
        if !waiting.is_empty() {
            return Err(not_ready(&waiting, started.elapsed()));
        }
        let stop = call.cancel.child_token();
        let work = query(stop.clone());
        tokio::pin!(work);
        let result = tokio::select! {
            result = &mut work => result,
            () = tokio::time::sleep_until(deadline) => {
                stop.cancel();
                let _ = work.await;
                let waiting = lsp.wait_loaded(doc, capability, true, Duration::ZERO, &call.cancel).await?;
                return Err(not_ready(&waiting, started.elapsed()));
            }
        };
        if call.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        // No server runs in Restricted Mode, which cancels the requests: nothing to wait for.
        if !call.project().is_trusted() {
            return result;
        }
        let withdrawn = result.as_ref().is_err_and(not_final);
        let nothing = match &result {
            Ok(found) => empty(found),
            Err(e) => e.kind == ErrorKind::NotFound,
        };
        if !withdrawn && lsp.wait_loaded(doc, capability, nothing, Duration::ZERO, &call.cancel).await?.is_empty() {
            return result;
        }
        settled = nothing;
        tokio::time::sleep(RETRY_DELAY.min(left())).await;
    }
}

/// Whether `error` is the server's "not now": it withdrew the request or took too long.
pub(super) fn not_final(error: &IdeError) -> bool {
    matches!(error.kind, ErrorKind::Cancelled | ErrorKind::TimedOut)
}

/// `work`, the IDE request `request`, until it ends; `stop` cancels it and waits for its end.
pub(super) async fn stoppable<T>(
    call: &Call,
    stop: &CancellationToken,
    request: RequestId,
    work: impl Future<Output = IdeResult<T>>,
) -> IdeResult<T> {
    tokio::pin!(work);
    tokio::select! {
        result = &mut work => result,
        () = stop.cancelled() => {
            call.host.cancel_request(request);
            let _ = work.await;
            Err(IdeError::cancelled())
        }
    }
}

/// `servers` are still starting or loading; none when a loaded server did not answer in time.
fn not_ready(servers: &[String], waited: Duration) -> IdeError {
    let what = match servers {
        [] => "The language server did not answer".to_owned(),
        servers => format!("{} is still starting or indexing", servers.join(", ")),
    };
    IdeError::new(
        ErrorKind::TimedOut,
        format!(
            "{what} after {:.1} s. There is no result yet, which does not mean there is nothing to find. Go on \
             without it: find the usages with search_text, edit them by hand, then verify with check_files or a \
             build. After 3 such timeouts in a row in this session (a success restarts the count), stop using the \
             language-server tools.",
            waited.as_secs_f32()
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_timeout_says_what_is_not_ready_and_how_to_go_on() {
        let loading = not_ready(&["rust-analyzer".into()], Duration::from_millis(1500));
        assert_eq!(loading.kind, ErrorKind::TimedOut);
        assert!(loading.message.starts_with("rust-analyzer is still starting or indexing after 1.5 s."), "{loading:?}");
        for hint in ["search_text", "check_files", "3 such timeouts in a row"] {
            assert!(loading.message.contains(hint), "{hint}: {}", loading.message);
        }
        let silent = not_ready(&[], Duration::from_secs(60)).message;
        assert!(silent.starts_with("The language server did not answer after 60.0 s."), "{silent}");
    }

    #[test]
    fn only_a_withdrawn_or_late_answer_is_asked_for_again() {
        assert!(not_final(&IdeError::cancelled()));
        assert!(not_final(&IdeError::new(ErrorKind::TimedOut, "slow")));
        assert!(!not_final(&IdeError::unavailable("no running language server supports rename")));
        assert!(!not_final(&IdeError::not_found("no symbol")));
    }
}
