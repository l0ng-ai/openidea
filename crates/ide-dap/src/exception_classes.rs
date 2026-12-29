//! Exception breakpoints on a chosen class. The manager keeps one list; a session given a backend
//! for them at start arms it before `configurationDone`, so a throw in the program's first line
//! stops, and again after each `setExceptionBreakpoints`, which drops them in java-debug.
//! java-analyzer takes the list itself, as the `exceptionOptions` of that request.

use crate::session::Session;
use crate::{DebugManager, adapter, jvm_memory};
use ide_jvm_inspect::ExceptionClassSpec;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::sync::Arc;
use std::sync::atomic::Ordering;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExceptionClassBreakpoint {
    pub id: String,
    /// Fully qualified binary name (`com.acme.Outer$Inner`); its subclasses stop too.
    pub class_name: String,
    pub caught: bool,
    pub uncaught: bool,
    pub enabled: bool,
    /// Patterns (`com.acme.*`, `*Test`, a full name) for the class whose code throws.
    pub class_filters: Vec<String>,
    pub class_exclusion_filters: Vec<String>,
}

/// What a session's exception class breakpoints can do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExceptionClassSupport {
    /// Whose class names the session takes: `java`.
    pub family: String,
    pub condition: bool,
    pub class_filters: bool,
    /// Filters on the class whose code catches the exception.
    pub catch_filters: bool,
}

/// The JVM backends stop through java-debug's own exception events, which a condition or a
/// catch-location filter cannot veto.
pub(crate) fn support(s: &Session) -> Option<ExceptionClassSupport> {
    s.exception_classes.is_some().then(|| ExceptionClassSupport {
        family: "java".into(),
        condition: false,
        class_filters: true,
        catch_filters: false,
    })
}

fn takes_options(s: &Session) -> bool {
    s.adapter == adapter::JAVA_ANALYZER && s.supports("supportsExceptionOptions")
}

/// The breakpoints java-analyzer can't honour as they are set, by what the Debug console says.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Unsupported {
    /// An adapter without `exceptionOptions`: does not stop.
    Class,
    /// Does not stop: without its filters it would stop all over the libraries.
    ClassFilters,
    /// DAP has no caught-only `breakMode`: stops at uncaught ones too.
    CaughtOnly,
}

/// java-analyzer's `exceptionOptions` for `list`, and what it can't honour that makes a difference
/// next to the all-exception filters `filters` and the other breakpoints on the same class.
fn options(
    list: &[ExceptionClassBreakpoint],
    filters: &[String],
    takes_options: bool,
) -> (Vec<Value>, Vec<(Unsupported, ExceptionClassBreakpoint)>) {
    let filtered = |b: &ExceptionClassBreakpoint| !b.class_filters.is_empty() || !b.class_exclusion_filters.is_empty();
    let all = |kind: &str| filters.iter().any(|f| f == kind);
    let (all_caught, all_uncaught) = (all("caught"), all("uncaught"));
    // Only what the filters leave out. A breakpoint on a superclass may cover it too: not known here.
    let needed = || {
        list.iter()
            .filter(|b| b.enabled)
            .map(|b| (b, b.caught && !all_caught, b.uncaught && !all_uncaught))
            .filter(|(_, caught, uncaught)| *caught || *uncaught)
    };
    let sent: Vec<_> = needed().filter(|(b, ..)| takes_options && !filtered(b)).collect();
    let mut unsupported = Vec::new();
    for (b, caught, uncaught) in needed() {
        let twins = || sent.iter().filter(|(o, ..)| o.class_name == b.class_name);
        let missed = (caught && !twins().any(|(_, caught, _)| *caught)) || (uncaught && twins().next().is_none());
        let kind = if !takes_options {
            missed.then_some(Unsupported::Class)
        } else if filtered(b) {
            missed.then_some(Unsupported::ClassFilters)
        } else {
            (!uncaught && !all_uncaught && !twins().any(|(_, _, uncaught)| *uncaught))
                .then_some(Unsupported::CaughtOnly)
        };
        unsupported.extend(kind.map(|kind| (kind, b.clone())));
    }
    let options = sent
        .iter()
        .map(|(b, caught, _)| {
            json!({
                "path": [{ "names": [b.class_name] }],
                "breakMode": if *caught { "always" } else { "unhandled" },
            })
        })
        .collect();
    (options, unsupported)
}

/// Says in the Debug console what java-analyzer can't honour, once per session and setting.
fn report(s: &Session, unsupported: Vec<(Unsupported, ExceptionClassBreakpoint)>) {
    let mut said = s.exception_notes.lock();
    let new: Vec<_> = unsupported.into_iter().filter(|note| !said.contains(note)).collect();
    for (kind, text) in [
        (
            Unsupported::Class,
            "Exception breakpoints on a chosen class are not supported by this version of java-analyzer",
        ),
        (Unsupported::ClassFilters, "Exception breakpoints with class filters are not supported by java-analyzer"),
        (
            Unsupported::CaughtOnly,
            "Caught-only exception breakpoints are not supported by java-analyzer, which stops at uncaught exceptions too",
        ),
    ] {
        let mut names: Vec<&str> = Vec::new();
        for (_, b) in new.iter().filter(|(k, _)| *k == kind) {
            if !names.contains(&b.class_name.as_str()) {
                names.push(&b.class_name);
            }
        }
        if !names.is_empty() {
            let output = format!("{text}: {}\n", names.join(", "));
            s.emit(ide_core::event::DebugEvent::Output { category: "console".into(), output });
        }
    }
    said.extend(new);
}

fn spec(b: &ExceptionClassBreakpoint) -> ExceptionClassSpec {
    ExceptionClassSpec {
        id: b.id.clone(),
        class_name: b.class_name.clone(),
        caught: b.caught,
        uncaught: b.uncaught,
        enabled: b.enabled,
        class_filters: b.class_filters.clone(),
        class_exclusion_filters: b.class_exclusion_filters.clone(),
    }
}

impl DebugManager {
    /// Adds the manager's list to java-analyzer's `setExceptionBreakpoints` arguments, each of which
    /// replaces the last; the caller holds `s.exception_turn`.
    pub(crate) fn add_exception_options(&self, s: &Session, filters: &[String], arguments: &mut Value) {
        if s.adapter != adapter::JAVA_ANALYZER {
            return;
        }
        let (options, unsupported) = options(&self.exception_classes.lock(), filters, takes_options(s));
        if !options.is_empty() {
            arguments["exceptionOptions"] = options.into();
        }
        report(s, unsupported);
    }

    /// Arms the manager's list in `s`; the caller holds `s.exception_turn`. `clear`: also when the
    /// list is empty, to take down what an earlier list armed.
    pub(crate) async fn arm_exception_classes(&self, s: &Session, clear: bool) {
        let Some(backend) = &s.exception_classes else { return };
        let specs: Vec<_> = self.exception_classes.lock().iter().map(spec).collect();
        // Without either, no VM is known yet: `configure` arms once it is.
        let target = jvm_memory::vm_target(s);
        if (specs.is_empty() && !clear) || (target.pid.is_none() && target.attach_port.is_none()) {
            return;
        }
        match backend.set(&target, &specs).await {
            Ok(states) => tracing::debug!("exception class breakpoints of session {}: {states:?}", s.id.0),
            Err(e) => tracing::debug!("exception class breakpoints of session {} failed: {e}", s.id.0),
        }
    }

    /// Stores exception breakpoints on chosen classes (kept without a session, armed on start)
    /// and arms them in every session that takes them. Also in one still starting: one that has
    /// armed already would miss the list, and one that has not answers `vmNotFound` until then.
    pub async fn set_exception_class_breakpoints(&self, list: Vec<ExceptionClassBreakpoint>) {
        *self.exception_classes.lock() = list;
        for s in self.live_sessions() {
            if s.conn.is_closed() {
                continue;
            }
            if s.adapter == adapter::JAVA_ANALYZER {
                self.resend_exception_options(&s).await;
                continue;
            }
            if s.exception_classes.is_none() {
                continue;
            }
            let _turn = s.exception_turn.lock().await;
            self.arm_exception_classes(&s, true).await;
        }
    }

    /// One still starting that has not sent its exception breakpoints yet sends the new list then.
    async fn resend_exception_options(&self, s: &Arc<Session>) {
        let _turn = s.exception_turn.lock().await;
        if s.exceptions_sent.load(Ordering::Acquire)
            && let Err(e) = self.send_exception_breakpoints(s).await
        {
            tracing::debug!("setExceptionBreakpoints on session {} failed: {e}", s.id.0);
        }
    }
}
