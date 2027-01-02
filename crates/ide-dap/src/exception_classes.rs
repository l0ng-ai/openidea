//! Exception breakpoints on a chosen class. The manager keeps one list for all windows; a session
//! given a backend for them at start arms it before `configurationDone`, so a throw in the program's
//! first line stops, and again after each `setExceptionBreakpoints`, which drops them in java-debug.
//! java-analyzer takes the list itself, as the `exceptionOptions` of that request, but those with
//! class filters only from the window that started the session.

use crate::session::Session;
use crate::{DebugManager, adapter, jvm_memory};
use ide_jvm_inspect::ExceptionClassSpec;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::HashMap;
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

/// The manager's exception class breakpoints, replaced as a whole.
#[derive(Default)]
pub(crate) struct ExceptionClasses {
    /// The last list any window sent.
    list: Vec<ExceptionClassBreakpoint>,
    /// Those with class filters, by owner, for java-analyzer. Kept when a window closes: a phone that
    /// reconnects does not send them again.
    filtered: HashMap<String, Vec<ExceptionClassBreakpoint>>,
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

/// java-analyzer's own additions to `exceptionOptions`: class filters and a caught-only `breakMode`.
/// An older one ignores the filters and would stop everywhere.
fn takes_extended_options(s: &Session) -> bool {
    takes_options(s) && s.supports("supportsExtendedExceptionOptions")
}

fn has_filters(b: &ExceptionClassBreakpoint) -> bool {
    !b.class_filters.is_empty() || !b.class_exclusion_filters.is_empty()
}

/// What the JVM can match: a full class name, or one `*` at the start or the end. Same rule as
/// java-analyzer's own check, which refuses the request otherwise.
pub(crate) fn is_class_pattern(pattern: &str) -> bool {
    !pattern.is_empty()
        && match pattern.matches('*').count() {
            0 => true,
            1 => pattern.starts_with('*') || pattern.ends_with('*'),
            _ => false,
        }
}

/// The breakpoints java-analyzer can't honour as they are set, by what the Debug console says.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Unsupported {
    /// An adapter without `exceptionOptions`: does not stop.
    Class,
    /// Does not stop: without its filters it would stop all over the libraries.
    ClassFilters,
    /// Does not stop: java-analyzer would refuse the whole request, with every other breakpoint.
    InvalidPattern,
    /// Standard DAP has no caught-only `breakMode`: stops at uncaught ones too.
    CaughtOnly,
}

/// java-analyzer's `exceptionOptions` for `list`, and what it can't honour that makes a difference
/// next to the all-exception filters `filters` and the other breakpoints on the same class.
fn options(
    list: &[ExceptionClassBreakpoint],
    filters: &[String],
    takes_options: bool,
    extended: bool,
) -> (Vec<Value>, Vec<(Unsupported, ExceptionClassBreakpoint)>) {
    let invalid = |b: &ExceptionClassBreakpoint| {
        b.class_filters.iter().chain(&b.class_exclusion_filters).any(|p| !is_class_pattern(p))
    };
    let all = |kind: &str| filters.iter().any(|f| f == kind);
    let (all_caught, all_uncaught) = (all("caught"), all("uncaught"));
    // Only what the filters leave out. A breakpoint on a superclass may cover it too: not known here.
    let needed = || {
        list.iter()
            .filter(|b| b.enabled)
            .map(|b| (b, b.caught && !all_caught, b.uncaught && !all_uncaught))
            .filter(|(_, caught, uncaught)| *caught || *uncaught)
    };
    let sent: Vec<_> =
        needed().filter(|(b, ..)| takes_options && (!has_filters(b) || (extended && !invalid(b)))).collect();
    let mut unsupported = Vec::new();
    for (b, caught, uncaught) in needed() {
        let twins = || sent.iter().filter(|(o, ..)| o.class_name == b.class_name && !has_filters(o));
        let missed = (caught && !twins().any(|(_, caught, _)| *caught))
            || (uncaught && !twins().any(|(_, _, uncaught)| !extended || *uncaught));
        let kind = if !takes_options {
            missed.then_some(Unsupported::Class)
        } else if has_filters(b) && !extended {
            missed.then_some(Unsupported::ClassFilters)
        } else if invalid(b) {
            missed.then_some(Unsupported::InvalidPattern)
        } else {
            (!extended && !uncaught && !all_uncaught && !twins().any(|(_, _, uncaught)| *uncaught))
                .then_some(Unsupported::CaughtOnly)
        };
        unsupported.extend(kind.map(|kind| (kind, b.clone())));
    }
    let options = sent
        .iter()
        .map(|(b, caught, uncaught)| {
            let mode = match (caught, uncaught) {
                (true, false) if extended => "caught",
                (true, _) => "always",
                _ => "unhandled",
            };
            let mut option = json!({ "path": [{ "names": [b.class_name] }], "breakMode": mode });
            if !b.class_filters.is_empty() {
                option["classFilters"] = json!(b.class_filters);
            }
            if !b.class_exclusion_filters.is_empty() {
                option["classExclusionFilters"] = json!(b.class_exclusion_filters);
            }
            option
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
        (
            Unsupported::ClassFilters,
            "Exception breakpoints with class filters do not stop: they need java-analyzer 0.3.41 or later",
        ),
        (
            Unsupported::InvalidPattern,
            "Exception breakpoints with an invalid class filter do not stop (use a full class name, or one * at the start or end)",
        ),
        (
            Unsupported::CaughtOnly,
            "Caught-only exception breakpoints stop at uncaught exceptions too: they need java-analyzer 0.3.41 or later",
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
        let list = {
            let classes = self.exception_classes.lock();
            let mut list = classes.filtered.get(&s.owner.key).cloned().unwrap_or_default();
            list.extend(classes.list.iter().filter(|b| !has_filters(b)).cloned());
            list
        };
        let (options, unsupported) = options(&list, filters, takes_options(s), takes_extended_options(s));
        if !options.is_empty() {
            arguments["exceptionOptions"] = options.into();
        }
        report(s, unsupported);
    }

    /// Arms the manager's list in `s`; the caller holds `s.exception_turn`. `clear`: also when the
    /// list is empty, to take down what an earlier list armed.
    pub(crate) async fn arm_exception_classes(&self, s: &Session, clear: bool) {
        let Some(backend) = &s.exception_classes else { return };
        let specs: Vec<_> = self.exception_classes.lock().list.iter().map(spec).collect();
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
    /// `owner` is the window that set them.
    pub async fn set_exception_class_breakpoints(&self, owner: &str, list: Vec<ExceptionClassBreakpoint>) {
        let filtered = list.iter().filter(|b| has_filters(b)).cloned().collect();
        {
            let mut classes = self.exception_classes.lock();
            classes.filtered.insert(owner.to_owned(), filtered);
            classes.list = list;
        }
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
